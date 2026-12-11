// Automatic capture (docs/ARCHITECTURE.md, "Capture"): link ended sessions to workstreams, or
// park them in the inbox. No LLM; reads only the transcript the hook points at.
import { promises as fs, realpathSync } from "node:fs"
import path from "node:path"
import os from "node:os"

import { codexDir } from "./paths.mjs"
import { loadGeminiSession, partText, wsToolName, isGeminiInjected } from "./gemini.mjs"
import * as store from "./store.mjs"
const { parseMd } = store
import * as summarize from "./summarize.mjs"
import { compose } from "./compose.mjs"
import { fixToolInput } from "./tool-input.mjs"
import { loadConfig } from "./config.mjs"
import { resolveTranscript, lineBatches } from "./transcript.mjs"

export const INBOX_DIR = path.join(store.ROOT, "inbox")
export const IGNORE_FILE = path.join(store.ROOT, "ignore.txt")

// A session is noise (one-off question, -p/exec probe) if it has fewer than MIN_USER_TURNS
// prompts, fewer than MIN_TOOL_CALLS tool calls, no file edits and no ws calls.
const MIN_USER_TURNS = 2
const MIN_TOOL_CALLS = 3

// ------------------------------------------------------------ transcript parsing

const PATCH_RE = /\*\*\* (?:Update|Add|Delete) File: ([^\n"\\]+)/g

// A transcript that is gone reads as an empty session, as it always did. One that is there
// but can't be read to the end (damaged, no permission, compressed with nothing to
// decompress it) gives what was read before the error, with the reason in `unreadable`, so
// the caller can say so instead of treating a long session as one where nothing happened.
export async function readTranscript(tool, transcriptPath, sessionId) {
  const info = { title: null, started: null, ended: null, userTurns: 0, toolCalls: 0, files: new Set(), wsCalls: [], logCalls: [], logTargets: [], interactive: true }
  const file = await resolveTranscript(transcriptPath)
  if (!file) return finish(info)
  try {
    if (tool === "gemini") { parseGemini(await fs.readFile(file, "utf-8"), info); return finish(info) }
    for await (const batch of lineBatches(file)) {
      for (const line of batch) {
        if (!line) continue
        let d
        try { d = JSON.parse(line) } catch { continue }
        const ts = d.timestamp
        if (ts) { info.started ??= ts; info.ended = ts }
        if (tool === "claude") parseClaude(d, info)
        else parseCodex(d, info)
      }
    }
  } catch (e) {
    return finish({ ...info, unreadable: `${store.tildify(file)}: ${e.message}` })
  }
  if (tool === "codex" && !info.title) info.title = await codexTitle(sessionId)
  return finish(info)
}

// Claude Code session scratchpads (e.g. /private/tmp/claude-501/...): not project work.
const SCRATCH = /^(\/private)?\/tmp\/claude-[^/]+\//
function finish(info) {
  return { ...info, files: [...info.files].filter((f) => !SCRATCH.test(f)).slice(0, 40) }
}

// Files a shell command writes: "> f", ">> f", "tee [-a] f". Not /dev/*, not fd redirects (2>&1).
const SHELL_WRITE_RE = /(?:^|[\s;&|])(?:\d?>>?|tee(?:\s+-a)?)\s*(?!&)(["']?)([^\s"'|;&<>]+)\1/g
// Text a command carries is not the command: a heredoc body or a quoted script over several
// lines is code or prose, where ">" is a comparison ("count > 0") or a selector
// ("details > summary"), not a redirect. Both are dropped before looking for writes.
const HEREDOC_RE = /(?<!<)<<-?[ \t]*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1[^\n]*\n[\s\S]*?(?:\n[ \t]*\2(?=\n|$)|$)/g
const QUOTED_RE = /'[^']*'|"(?:[^"\\]|\\[\s\S])*"/g
// What is left must look like a file name: not a number ("> 0"), not an operator's other
// half (">=" leaves "="), and not a variable or pattern the shell would have expanded ($OUT, *.log).
const NOT_A_FILE = /^\d+$|[$`=(){}*?]/
export function shellWrites(cmd, files) {
  const text = String(cmd)
    .replace(HEREDOC_RE, (m) => m.slice(0, m.indexOf("\n")))
    .replace(QUOTED_RE, (q) => (q.includes("\n") ? " " : q))
  for (const m of text.matchAll(SHELL_WRITE_RE)) if (!m[2].startsWith("/dev/") && !NOT_A_FILE.test(m[2])) files.add(m[2])
}

// Which workstream a `ws log` call names. A session's own notes say where it belongs, so
// the ids are kept: the MCP tool's `id`, or the word after `ws log` in a shell command.
// Only a `ws log` the shell would run counts: at the start of a command (the start of a
// line, or after ; & | ( {), not the same words inside a quoted string or a heredoc body.
// `grep -rn "ws log site"` and a commit message that mentions the command file nothing.
// A heredoc counts only with its closing line. "<<" followed by a word is also a shift in
// inline code (1 << n) and can sit in a quoted script; taking those for a heredoc with no
// end would drop the rest of the command, closing quotes included.
const HEREDOC_BODY_RE = /(?<!<)<<-?[ \t]*(["']?)([A-Za-z_][A-Za-z0-9_]*)\1([^\n]*)\n(?:[\s\S]*?\n)??[ \t]*\2(?=\n|$)/g
const BARE_ID = /^[a-z0-9][a-z0-9-]*$/
const CLI_LOG_RE = /(?:^|[\n;&|({])[ \t]*(?:(?:then|do|else|time|exec|command)[ \t]+)?(?:[A-Za-z_][A-Za-z0-9_]*=\S*[ \t]+)*(?:[^\s;&|(){}`]*\/)?ws[ \t]+log[ \t]+([a-z0-9][a-z0-9-]*)(?![^\s;&|)}`])/g
export function logCommandIds(cmd) {
  const text = String(cmd ?? "")
    // A heredoc's body goes; the rest of its opening line and the line after it stay.
    .replace(HEREDOC_BODY_RE, (_m, _q, _tag, rest) => `${rest}\n`)
    // A quoted string is one word: kept when it is just an id (ws log "site" "note"), else emptied.
    .replace(QUOTED_RE, (q) => (BARE_ID.test(q.slice(1, -1)) ? q.slice(1, -1) : '""'))
  return [...text.matchAll(CLI_LOG_RE)].map((m) => m[1])
}
function logTarget(info, id) {
  if (store.isId(id)) info.logTargets.push(id)
}
function cliLogTargets(info, cmd) {
  for (const id of logCommandIds(cmd)) logTarget(info, id)
}
// Codex records a shell command inside something else: JSON arguments ({"cmd": "..."}, or
// {"command": ["bash", "-lc", "..."]}), or JavaScript that calls tools.exec_command({cmd: "..."}).
// The command text has to come out of those quotes before it is read as a command.
const JS_CMD_RE = /(?:"cmd"|\bcmd)\s*:\s*("(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*')/g
const unquoteJs = (lit) => {
  if (lit[0] === '"') { try { return JSON.parse(lit) } catch {} }
  return lit.slice(1, -1).replace(/\\(n|[\s\S])/g, (_m, c) => (c === "n" ? "\n" : c))
}
// A patch is file content, whichever call carries it (apply_patch itself, or JavaScript that
// passes the patch as a string): a line of it that reads like a command was never run.
const PATCH_BODY_RE = /\*\*\* Begin Patch[\s\S]*?(?:\*\*\* End Patch|$)/g
export function codexCommands(input) {
  const text = String(input ?? "").replace(PATCH_BODY_RE, "")
  let args = null
  try { args = JSON.parse(text) } catch {}
  if (args && typeof args === "object") {
    const c = args.cmd ?? args.command
    if (typeof c === "string") return [c]
    if (Array.isArray(c) && c.every((x) => typeof x === "string")) {
      // ["bash", "-lc", "<script>"]: the script is the command; anything else is one command's words.
      return [/(^|\/)(ba|z|da)?sh$/.test(c[0] || "") && /^-[a-z]*c$/.test(c[1] || "") && c.length >= 3 ? c[2] : c.join(" ")]
    }
    return []
  }
  return [...text.matchAll(JS_CMD_RE)].map((m) => unquoteJs(m[1]))
}
const argId = (v) => {
  if (v && typeof v === "object") return fixToolInput("ws_log", v).id
  try { return fixToolInput("ws_log", JSON.parse(String(v ?? ""))).id } catch { return undefined }
}

function parseClaude(d, info) {
  if (d.entrypoint === "sdk-cli") info.interactive = false // `claude -p` or the Agent SDK
  if (d.type === "ai-title" && d.aiTitle) info.title = d.aiTitle
  if (d.type === "custom-title" && d.customTitle) info.title = d.customTitle
  if (d.isSidechain) return
  const content = d.message?.content
  if (d.type === "user" && !d.isMeta) {
    const isPrompt = typeof content === "string" || (Array.isArray(content) && content.some((c) => c.type === "text"))
    const isToolResult = Array.isArray(content) && content.some((c) => c.type === "tool_result")
    if (isPrompt && !isToolResult) info.userTurns++
  }
  if (d.type === "assistant" && Array.isArray(content)) {
    for (const c of content) {
      if (c.type !== "tool_use") continue
      info.toolCalls++
      if (/^mcp__ws__ws_(item_|log|set_status)/.test(c.name)) info.wsCalls.push(c.name)
      if (c.name === "mcp__ws__ws_log") { info.logCalls.push(JSON.stringify(c.input || {})); logTarget(info, fixToolInput("ws_log", c.input)?.id) }
      if (c.name === "Bash" && /\bws log\b/.test(c.input?.command || "")) { info.logCalls.push(c.input.command); cliLogTargets(info, c.input.command) }
      const fp = c.input?.file_path || c.input?.notebook_path
      if (fp && /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(c.name)) info.files.add(fp)
      if (c.name === "Bash" && /\bws (item|log)\b/.test(c.input?.command || "")) info.wsCalls.push(c.input.command)
      if (c.name === "Bash") shellWrites(c.input?.command || "", info.files)
    }
  }
}

function parseCodex(d, info) {
  const p = d.payload || {}
  if (d.type === "session_meta" && (p.originator === "codex_exec" || p.source === "exec")) info.interactive = false
  if (p.type === "item_completed" && p.item?.type === "UserMessage") info.userTurns++
  if (p.type === "item_completed" && p.item?.type === "McpToolCall") {
    info.toolCalls++
    if (p.item.server === "ws" && /^ws_(item_|log|set_status)/.test(p.item.tool || "")) info.wsCalls.push(p.item.tool)
    if (p.item.server === "ws" && p.item.tool === "ws_log") {
      info.logCalls.push(JSON.stringify(p.item.arguments ?? p.item.input ?? {}))
      logTarget(info, argId(p.item.arguments ?? p.item.input))
    }
  }
  if (p.type === "custom_tool_call" || p.type === "function_call") {
    info.toolCalls++
    const input = String(p.input ?? p.arguments ?? "")
    if (/^mcp__ws__ws_(item_|log|set_status)/.test(p.name || "")) info.wsCalls.push(p.name)
    if (p.name === "mcp__ws__ws_log") { info.logCalls.push(input.slice(0, 4000)); logTarget(info, argId(p.input ?? p.arguments)) }
    for (const m of input.matchAll(PATCH_RE)) info.files.add(m[1].trim())
    shellWrites(input, info.files)
    if (/\bws (item|log)\b/.test(input)) info.wsCalls.push(input.slice(0, 200))
    if (/\bws log\b/.test(input)) { info.logCalls.push(input.slice(0, 4000)); for (const c of codexCommands(input)) cliLogTargets(info, c) }
  }
}

// Gemini rewrites messages in place (see gemini.mjs), so it is read as a whole session,
// not line by line. It records no non-interactive marker: a `gemini -p` run looks like
// an interactive one, and only the size filter keeps one-shot runs out of the inbox.
function parseGemini(text, info) {
  const { meta, messages } = loadGeminiSession(text)
  if (meta.kind === "subagent") info.subagent = true
  if (typeof meta.summary === "string" && meta.summary.trim()) info.title = meta.summary.trim()
  info.started = meta.startTime || messages[0]?.timestamp || null
  info.ended = meta.lastUpdated || messages.at(-1)?.timestamp || null
  for (const m of messages) {
    if (m.timestamp && (!info.ended || m.timestamp > info.ended)) info.ended = m.timestamp
    if (m.type === "user" && partText(m.content).trim() && !isGeminiInjected(partText(m.content))) info.userTurns++
    if (m.type !== "gemini" || !Array.isArray(m.toolCalls)) continue
    for (const tc of m.toolCalls) {
      info.toolCalls++
      const args = tc.args && typeof tc.args === "object" ? tc.args : {}
      const ws = wsToolName(tc.name)
      if (ws && /^ws_(item_|log|set_status)/.test(ws)) info.wsCalls.push(ws)
      if (ws === "ws_log") { info.logCalls.push(JSON.stringify(args)); logTarget(info, fixToolInput("ws_log", args).id) }
      if ((tc.name === "write_file" || tc.name === "replace") && typeof args.file_path === "string") info.files.add(args.file_path)
      if (tc.name === "run_shell_command" && typeof args.command === "string") {
        shellWrites(args.command, info.files)
        if (/\bws (item|log)\b/.test(args.command)) info.wsCalls.push(args.command.slice(0, 200))
        if (/\bws log\b/.test(args.command)) { info.logCalls.push(args.command.slice(0, 4000)); cliLogTargets(info, args.command) }
      }
    }
  }
}

async function codexTitle(sessionId) {
  try {
    const lines = (await fs.readFile(path.join(codexDir(), "session_index.jsonl"), "utf-8")).trim().split("\n")
    for (let i = lines.length - 1; i >= 0; i--) {
      const d = JSON.parse(lines[i])
      if (d.id === sessionId) return d.thread_name
    }
  } catch {}
  return null
}

// --------------------------------------------------------------------- matching

// Folders are compared by their real path: Claude Code and Codex report the resolved cwd
// (/private/tmp/x on macOS) while a workstream may name it through a symlink (/tmp/x,
// a symlinked ~/code). A path that no longer exists resolves through its nearest
// existing parent.
const canonCache = new Map()
export function canon(p) {
  if (!p) return p
  const abs = path.resolve(store.expand(p))
  if (canonCache.has(abs)) return canonCache.get(abs)
  let head = abs, tail = ""
  let out = abs
  for (;;) {
    try { out = path.join(realpathSync.native(head), tail); break } catch {}
    const up = path.dirname(head)
    if (up === head) break
    tail = path.join(path.basename(head), tail)
    head = up
  }
  canonCache.set(abs, out)
  return out
}

export const under = (child, parent) => {
  const c = canon(child), p = canon(parent)
  return c === p || c.startsWith(p.endsWith("/") ? p : p + "/")
}

// Auto-link only on WS_ID or exactly one claimant at the longest cwd prefix.
// `held`: parked or done workstreams whose own folder holds the session, deeper than any
// live claimant. A workstream keeps its folder while it rests: a session started there is
// not handed to a live workstream further up (whose folder merely contains it). It is not
// filed under the resting one either, which would bring every session in a parked
// workstream's folder back to it; it goes where the session logged its notes, else to the
// inbox, which names the folder's owner first. Archived workstreams hold nothing.
export function matchWorkstream(list, cwd, wsId) {
  // A WS_ID naming a workstream that has since been merged into another means that one.
  const named = wsId && (list.some((w) => w.id === wsId) ? wsId : store.mergedInto(list, wsId))
  if (named) return { link: named, candidates: [named], held: [], named: true }
  // A relative cwd (from a hand edit or an older `ws set`) would resolve against the
  // session's own folder and claim every session, so it never matches.
  // The home folder (or above it) is no project: a workstream set there would claim every
  // session started anywhere, and with sync its logs would go wherever that workstream syncs.
  const tooBroad = (dir) => under(os.homedir(), dir)
  const owns = (w) => w.cwd && path.isAbsolute(w.cwd) && !tooBroad(w.cwd) && under(cwd, w.cwd)
  const len = (w) => canon(w.cwd).length
  const live = list.filter((w) => ["active", "waiting"].includes(w.status) && owns(w))
  const best = live.length ? Math.max(...live.map(len)) : -1
  // A resting workstream holds its folder only from the main data folder: the session then
  // goes to the inbox, which is there too. One in a share holds nothing (as before 0.7), or
  // its sessions would leave the share for the inbox.
  const held = list.filter((w) => ["parked", "done"].includes(w.status) && !store.shareOf(w.id) && owns(w) && len(w) > best).sort((a, b) => len(b) - len(a)).map((w) => w.id)
  if (!live.length) return { link: null, candidates: [], held }
  const top = live.filter((w) => len(w) === best)
  return { link: !held.length && top.length === 1 ? top[0].id : null, candidates: live.sort((a, b) => len(b) - len(a)).map((w) => w.id), held }
}

// Other workstreams whose folders lie inside this one's, and those on the very same folder.
// While this workstream is active or waiting, a session started anywhere beneath its folder
// that no deeper workstream holds is filed under it, so a folder with other projects in it
// (a "Projects" folder, a repo's parent) gathers their sessions and their summary drafts.
export function foldersInside(list, w) {
  if (!w?.cwd || !path.isAbsolute(w.cwd)) return { inside: [], same: [] }
  const mine = canon(w.cwd)
  const others = list.filter((x) => x.id !== w.id && x.status !== "archived" && x.cwd && path.isAbsolute(x.cwd))
  return {
    inside: others.filter((x) => canon(x.cwd) !== mine && under(x.cwd, w.cwd)).map((x) => x.id).sort(),
    same: others.filter((x) => canon(x.cwd) === mine).map((x) => x.id).sort(),
  }
}
// The same as a sentence for `ws new`, `ws set cwd=` and `ws doctor` ("" when the folder is its own).
// A workstream that shares its folder with another live one takes no session by folder at
// all (neither does), so there is nothing to warn about until one of the two rests.
export function broadFolderNote(list, w) {
  const { inside, same } = foldersInside(list, w)
  if (!inside.length) return ""
  if (same.some((id) => ["active", "waiting"].includes(list.find((x) => x.id === id)?.status))) return ""
  const names = inside.length > 4 ? `${inside.slice(0, 3).join(", ")} and ${inside.length - 3} more` : inside.join(", ")
  return `${store.tildify(w.cwd)} contains ${inside.length === 1 ? "another workstream's folder" : `${inside.length} other workstreams' folders`} (${names}). While ${w.id} is active or waiting, a session started anywhere under it that no workstream further down holds is filed under ${w.id}, whatever it was about. If ${w.id} is one project among them, give it its own folder: ws set ${w.id} cwd=<folder>`
}

// A session no folder claims still says where it belongs when it logged its notes to one
// workstream (`ws_log`, `ws log`): that is the person's or the agent's own filing, so it
// links there instead of going to the inbox with its note left behind. Only log calls
// count (reading a workstream or adding an item to it happens in passing), and only when
// they all name the same workstream. Any status but archived: a session that parks a
// workstream or marks it done as its last act is still that workstream's session.
export function logTargetOf(list, targets = []) {
  // Notes logged to a workstream that was merged into another since count for that one
  // (the merge carried the notes over).
  const ids = [...new Set(targets.map((id) => store.mergedInto(list, id) || id))].filter((id) => list.some((w) => w.id === id))
  if (ids.length !== 1) return null
  return list.find((w) => w.id === ids[0]).status === "archived" ? null : ids[0]
}

// Which workstream claimed a session when it started. A workstream marked done while a
// session runs (from the board, another session, or this one) no longer claims its folder,
// and without this the session would end in the inbox. Kept on this machine only, beside
// the summary queue, which sync never carries; a record outlives the session's end because
// a resumed session ends again.
const STARTED_DIR = path.join(store.ROOT, "queue", "started")
const STARTED_KEEP_MS = 30 * 24 * 3600 * 1000
// A session id is the tool's own (a UUID); anything that isn't a plain name is not recorded.
const startedFile = (session) => {
  const tag = store.sessionTag(String(session))
  return /^[A-Za-z0-9._-]+$/.test(tag) && !/^\.+$/.test(tag) ? path.join(STARTED_DIR, `${tag}.json`) : null
}

// Plain writes, not the store's: this is not a change to sync, and a start hook that
// can't write it must still give the session its note.
//
// `named`: the person typed `ws go <id>` in the session, which says whose it is as plainly as
// starting it with `ws go` does. A later start (the session is resumed) doesn't undo that.
async function recordStart(session, wsId, { named = false } = {}) {
  if (!session) return
  if (!named && (await startRecord(session))?.named) {
    // Still in use: the monthly sweep below goes by the file's age.
    await fs.utimes(startedFile(session), new Date(), new Date()).catch(() => {})
    return
  }
  try {
    const file = startedFile(session)
    if (!file) return
    await fs.mkdir(STARTED_DIR, { recursive: true })
    await fs.writeFile(file, JSON.stringify({ session, ws: wsId, at: new Date().toISOString(), ...(named ? { named: true } : {}) }) + "\n")
    // Records older than a month go, checked at most once a day (the start hook stays fast).
    const swept = path.join(STARTED_DIR, ".swept")
    const last = await fs.stat(swept).then((st) => st.mtimeMs, () => 0)
    if (Date.now() - last < 24 * 3600 * 1000) return
    await fs.writeFile(swept, "")
    for (const f of await fs.readdir(STARTED_DIR)) {
      if (!f.endsWith(".json")) continue
      const p = path.join(STARTED_DIR, f)
      try { if (Date.now() - (await fs.stat(p)).mtimeMs > STARTED_KEEP_MS) await fs.rm(p, { force: true }) } catch {}
    }
  } catch {}
}

// What the start hook recorded for this session, or null.
async function startRecord(session) {
  const file = session && startedFile(session)
  if (!file) return null
  let rec
  try { rec = JSON.parse(await fs.readFile(file, "utf-8")) } catch { return null }
  return rec?.session === session ? rec : null
}

// The session's workstream was merged into another while it ran: it is that one's session
// now, whichever folder that one keeps.
function mergedStart(list, rec) {
  if (!rec || list.some((x) => x.id === rec.ws)) return null
  const into = list.find((x) => x.id === store.mergedInto(list, rec.ws))
  return into && into.status !== "archived" ? into.id : null
}

// The recorded workstream still counts while it is the same one in the same place: it
// exists, isn't archived, and its folder still holds the session's.
function startedIn(list, rec, cwd) {
  const w = rec && list.find((x) => x.id === rec.ws)
  if (!w || w.status === "archived" || !w.cwd || !path.isAbsolute(w.cwd) || !under(cwd, w.cwd)) return null
  return w.id
}

// Ranked guesses for inbox rows.
export function suggest(list, { cwd, title, files }) {
  const words = new Set(String(title || "").toLowerCase().match(/[a-z0-9]{4,}/g) || [])
  const scored = list
    .filter((w) => w.status !== "done")
    .map((w) => {
      let s = 0
      // Evidence only: a session in a *parent* folder of a workstream says nothing.
      if (w.cwd && under(cwd, w.cwd)) s += 3
      if (w.cwd && files.some((f) => under(store.expand(f), w.cwd))) s += 2
      for (const t of new Set(`${w.title} ${w.id} ${w.group}`.toLowerCase().match(/[a-z0-9]{4,}/g) || [])) if (words.has(t)) s += 1
      return { id: w.id, s, live: w.status === "active" || w.status === "waiting" }
    })
    .filter((x) => x.s >= 1)
    .sort((a, b) => b.s - a.s || b.live - a.live)
  return scored.slice(0, 3).map((x) => x.id)
}

async function ignoredCwds() {
  try {
    return (await fs.readFile(IGNORE_FILE, "utf-8")).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map(store.expand)
  } catch { return [] }
}

// ---------------------------------------------------------------------- capture

// A session can have several logs (it wrote more than one note): the newest is its entry.
async function findSessionLog(wsId, sessionId) {
  const ws = await store.getWorkstream(wsId)
  return ws.logs.findLast((l) => l.session === sessionId) || null
}

// A manual `ws log` written during this session (it can't know its own session id): adopt it.
// Several sessions can run in one workstream at once, so a session must not take notes
// another agent session wrote:
//   1. a note whose text appears in one of this session's own `ws log` / ws_log calls is its own;
//   2. a note an agent wrote (via: agent) is never taken otherwise: its own session's calls hold its text;
//   3. a note typed in a terminal (or of unknown origin) goes to whichever session ends first.
// Returns the session's notes oldest first (`own`: matched by text). A session that logged
// more than once has several: the newest becomes its entry, since that is the one a resume
// prompt should show as the last session.
const squash = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "")
async function findAdoptableManualLogs(wsId, started, ended, logCalls = [], { ownOnly = false } = {}) {
  const ws = await store.getWorkstream(wsId)
  const t0 = new Date(started).getTime() - 60_000
  const t1 = new Date(ended).getTime() + 5 * 60_000
  // A note is dated by when it was written (`ended`, set by `ws log`), not by its file's
  // time: a sync from another machine rewrites the file, which would make an old note look
  // new. Only a note with no date of its own (written by hand) falls back to the file's time.
  const written = (l) => { const t = Date.parse(l.ended); return Number.isNaN(t) ? l.mtimeMs : t }
  const open = ws.logs.filter((l) => !l.session && l.source === "manual" && written(l) >= t0 && written(l) <= t1) // oldest first
  const calls = logCalls.map(squash)
  const key = (l) => squash(String(l.summary).split("\n")[0]).slice(0, 400)
  // Each log call claims the note it wrote: the longest match, so of two notes that start
  // alike the one this call wrote in full is taken, never another session's shorter one.
  const mine = new Set()
  for (const c of calls) {
    const hit = open.filter((l) => key(l) && c.includes(key(l))).sort((a, b) => key(b).length - key(a).length)[0]
    if (hit) mine.add(hit)
  }
  if (mine.size) return { own: true, notes: open.filter((l) => mine.has(l)) }
  const other = ownOnly ? null : open.find((l) => l.via !== "agent")
  return { own: false, notes: other ? [other] : [] }
}

async function writeLogFile(file, data, body) {
  for (const k of Object.keys(data)) if (data[k] == null || (Array.isArray(data[k]) && !data[k].length)) delete data[k]
  await store.writeFileAtomic(file, store.stringifyMd(`\n${body.trim()}\n`, data))
}

export async function captureSession(args) {
  let r
  try { r = await captureSessionInner(args) } catch (e) {
    // The workstream left between matching and writing (deleted, or merged into another):
    // match once more against what is there now.
    if (e.code !== "ENOENT" && !/^No workstream/.test(e.message)) throw e
    r = await captureSessionInner(args)
  }
  if (r.ws) { try { await store.syncMirror(r.ws) } catch {} }
  // Sessions that ended without notes get a model-drafted proposal (never in-hook).
  if (r.ws && r.notes === false) await queueSummary({ ws: r.ws, session: args.session_id, tool: args.tool, transcript: args.transcript_path, log: r.file })
  return r
}

// Nothing to queue without a transcript or a model: that is not a failure. A queue file that
// can't be written is one. The session-end hook lets it pass (a hook never fails a session);
// `strict` callers get the error.
async function queueSummary(job, { strict = false } = {}) {
  try { if (!job.transcript || !(await summarize.llmConfig())) return } catch { return }
  try { await summarize.enqueue(job) } catch (e) {
    if (strict) throw e
    return
  }
  try { if (process.env.WS_NO_SPAWN !== "1") summarize.spawnDrain() } catch {}
}

async function captureSessionInner({ tool, session_id, transcript_path, cwd, reason, wsId }) {
  if (!session_id) return { action: "skip", why: "no session id" }
  // Unattended runs (a scheduled `claude -p` review loop) can opt out: WS_CAPTURE=0.
  if (process.env.WS_CAPTURE === "0") return { action: "skip", why: "WS_CAPTURE=0" }
  if (transcript_path && /\/subagents\/|\/agent-[^/]*\.jsonl$/.test(transcript_path)) return { action: "skip", why: "subagent" }
  cwd = cwd || process.cwd()
  const list = await store.listWorkstreams({ logs: false }) // matching needs cwd and status only
  // Started for a workstream (WS_ID) that was merged into another since: it means that one.
  // `ws go <id>` typed in the session counts the same, and is the later word of the two.
  const rec = await startRecord(session_id)
  const typed = await typedWorkstream(list, session_id)
  if (typed) wsId = typed
  else if (wsId) wsId = store.mergedInto(list, wsId) || wsId
  // A session whose own workstream was merged away follows it, ahead of the folder: with that
  // workstream gone, a workstream whose folder contains its folder would claim the session.
  // Otherwise a live workstream that claims the folder decides; else the one that claimed
  // this session when it started.
  const match = matchWorkstream(list, cwd, wsId)
  const byFolder = (wsId ? null : mergedStart(list, rec)) || match.link || startedIn(list, rec, cwd)

  // Gemini leaves transcript_path empty when its recorder hasn't started; find it by id.
  if (!transcript_path && tool === "gemini") transcript_path = await summarize.findTranscript(tool, session_id)
  const t = await readTranscript(tool, transcript_path, session_id)
  // Not silent: the reason is kept where hook problems go. What was read before the error
  // still counts below; a transcript that failed before its first line leaves only this
  // line, since an entry with no title and no content is what the size rule keeps out.
  if (t.unreadable) await fs.appendFile(path.join(store.ROOT, "hook-errors.log"), `${new Date().toISOString()} ${tool} end: transcript not read in full: ${t.unreadable}\n`).catch(() => {})
  if (t.subagent) return { action: "skip", why: "subagent" }
  // WS_ID decides first: the session was started for that workstream. Then the session's
  // own filing: when every note it logged names one workstream, it is that one's session,
  // whichever folder the terminal happened to be opened in (a folder says where the work
  // was started, a note says what it was). Then the folder.
  // A note never moves a session from one sync share to another, in either direction: where
  // a session is filed decides which machines get its log, and that stays the folder's call.
  const logged = logTargetOf(list, t.logTargets)
  const shareName = (id) => store.shareOf(id)?.name || null
  // (A resting workstream that holds the folder counts as the folder's side here, though it
  // takes no session itself: a note must not carry its sessions into another share either.
  // So do workstreams tied on one folder: none of them takes the session, but it is theirs.)
  const anchor = byFolder || match.held[0] || match.candidates[0] || null
  let link = match.named ? byFolder : logged && (!anchor || shareName(logged) === shareName(anchor)) ? logged : byFolder
  // How it was filed goes in the log (`filed_by`), so `ws refile --relink` can tell a session
  // its folder filed from one a person or WS_ID put there.
  let filedBy = match.named ? "ws_id" : link && link === logged ? "note" : link ? "folder" : undefined
  let backFrom = null
  // A person's filing stands: a session they refiled or assigned by hand stays where they put
  // it when it is resumed and ends again, unless it was started for a workstream (WS_ID).
  if (!match.named || wsId === typed) {
    const put = await filedByHand(session_id)
    if (put.ws) { link = put.ws; filedBy = put.filedBy }
    // Sent back to the inbox by hand: it stays there (ws inbox relink files it by its notes).
    else backFrom = put.backFrom || null
    if (backFrom) link = null
  }
  // The ignore list only silences sessions that no workstream claims.
  if (!link) for (const ig of await ignoredCwds()) if (under(cwd, ig)) return { action: "skip", why: `ignored cwd ${ig}` }
  // Shell commands usually write relative paths: resolve them against the session's folder.
  t.files = t.files.map((f) => (path.isAbsolute(store.expand(f)) ? f : path.join(/* turbopackIgnore: true */ cwd, f))).filter((f) => !SCRATCH.test(f))

  // Scripted runs (`claude -p`, `codex exec`) are automation, not work to file. Outside any
  // workstream's folder they never go to the inbox. Inside one they are logged only when the
  // run recorded something in ws itself, was started for that workstream (WS_ID), or asks to
  // be (WS_CAPTURE=1): a review loop that shells out to another agent would otherwise leave
  // an empty log entry and a draft for every round.
  if (!t.interactive && !link) return { action: "skip", why: "non-interactive run outside a workstream folder" }
  if (!t.interactive && !t.wsCalls.length && wsId !== link && process.env.WS_CAPTURE !== "1") return { action: "skip", why: "non-interactive run that recorded nothing in ws" }
  // Tiny sessions are noise. In a workstream's own folder only a session that did nothing
  // (no tools, no files) is dropped; elsewhere the bar is higher, since it lands in the inbox.
  const idle = !t.files.length && !t.wsCalls.length
  const tiny = link
    ? idle && t.toolCalls === 0 && t.userTurns < MIN_USER_TURNS
    : idle && t.userTurns < MIN_USER_TURNS && t.toolCalls < MIN_TOOL_CALLS
  if (tiny && !(link && wsId === link)) return { action: "skip", why: "too small" }

  const meta = {
    session: session_id, tool, cwd: store.tildify(cwd), title: t.title,
    started: t.started, ended: t.ended || new Date().toISOString(),
    user_turns: t.userTurns, tool_calls: t.toolCalls, files_touched: t.files.map(store.tildify),
    transcript: transcript_path && store.tildify(transcript_path), end_reason: reason,
  }
  if (store.LOCAL.enabled) meta.host = store.LOCAL.machine // several machines share this data
  if (link && filedBy) meta.filed_by = filedBy

  if (link) {
    // Two sessions ending at once must not both adopt the same manual log: decide under a lock.
    const logDir = path.join(store.wsDir(link), "log")
    // One level only, so a workstream that just left isn't brought back as an empty folder.
    try { await fs.mkdir(logDir) } catch (e) { if (e.code !== "EEXIST") throw e }
    const filed = await store.withLock(path.join(logDir, ".capture"), () => linkSession(link, meta, session_id, t))
    // Filed by its folder when it ended before, and since then it logged to this workstream:
    // the folder's entry was a guess, and the session must not sit in both. Only once its
    // entry here is written: a hook that is cut short leaves the session in two places, not in none.
    if (filedBy === "note") {
      await withdrawFolderFiling(session_id, link).catch((e) => fs.appendFile(path.join(store.ROOT, "hook-errors.log"), `${new Date().toISOString()} ${tool} end: the earlier entry for this session was not withdrawn: ${e.message}\n`).catch(() => {}))
    }
    return filed
  }

  // Inbox: one file per session.
  await fs.mkdir(INBOX_DIR, { recursive: true })
  const file = path.join(INBOX_DIR, `${String(meta.ended).slice(0, 10)}_${tool}_${store.sessionTag(session_id)}.md`)
  // The resting workstream that holds this folder is named first (suggest leaves done ones out).
  const suggestions = [...new Set([...match.held, ...suggest(list, { cwd, title: t.title, files: t.files })])].filter((id) => id !== backFrom).slice(0, 3)
  await writeLogFile(file, { ...meta, ...(backFrom ? { filed_by: "refiled", refiled_from: backFrom } : {}), suggestions }, t.title || "")
  return { action: "inbox", file, suggestions }
}

// An entry's end time never moves back: not before its note was written (a transcript's
// last timestamp can trail the note), and not back when the session ends again. Otherwise
// the session's entry could slip behind its own older notes.
const laterOf = (was, now) => (Date.parse(was) > Date.parse(now) ? new Date(was).toISOString() : now)

// Fill the session's own note(s) with what the hook knows. The newest note becomes the
// session's entry (session id, times, files). Older notes from the same session only get
// the session id: they keep the time they were written, so they stay before the newest in
// every listing and are never taken again when the session is resumed and ends once more.
async function adoptNotes(link, meta, t, opts) {
  if (!meta.started) return null
  const { notes } = await findAdoptableManualLogs(link, meta.started, meta.ended, t.logCalls, opts)
  if (!notes.length) return null
  for (const older of notes.slice(0, -1)) {
    const { data, content } = parseMd(store.normalizeEol(await fs.readFile(older.file, "utf-8")))
    await writeLogFile(older.file, { ...data, session: meta.session, source: "manual+hook" }, content)
  }
  const newest = notes.at(-1)
  const { data, content } = parseMd(store.normalizeEol(await fs.readFile(newest.file, "utf-8")))
  await writeLogFile(newest.file, { ...meta, ended: laterOf(data.ended, meta.ended), ...pick(data, ["closed", "added"]), source: "manual+hook" }, content)
  return newest.file
}

async function linkSession(link, meta, session_id, t) {
  // A `ws log` written during this run (including a resumed run) wins over refreshing an older entry.
  const adopted = await adoptNotes(link, meta, t)
  if (adopted) return { action: "adopted", ws: link, file: adopted }
  const existing = await findSessionLog(link, session_id)
  if (existing) {
    // Same session ending again (e.g. after a resume): refresh its own file.
    const { data, content } = parseMd(store.normalizeEol(await fs.readFile(existing.file, "utf-8")))
    const files = [...new Set([...(data.files_touched || []), ...meta.files_touched])]
    // How it came to be here stays on the log once it was put here on purpose: started for this
    // workstream (WS_ID), assigned or refiled by hand. A later end doesn't make it the folder's
    // guess, nor turn a person's filing into WS_ID's.
    const filedBy = ["ws_id", ...HAND_FILED].includes(data.filed_by) ? { filed_by: data.filed_by } : {}
    await writeLogFile(existing.file, { ...data, ...meta, ...filedBy, started: data.started || meta.started, ended: laterOf(data.ended, meta.ended), files_touched: files }, content)
    return { action: "updated", ws: link, file: existing.file, notes: !/^hook$/.test(data.source || "") }
  }
  const file = await store.appendLog(link, { ...meta, source: "hook", summary: `(auto) ${t.title || "untitled session"}` })
  return { action: "linked", ws: link, file, notes: false }
}

const pick = (o, keys) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]))

// ------------------------------------------------------------------------ inbox

// A file that can't be read or parsed is skipped (and reported through `broken`), so one
// bad hand edit never takes down `ws ls`, search or the board.
//
// `recent` is for the views people read: a row nobody assigned within `expireDays`
// (config.json, 14) is left out. It stays on disk, where `ws find` and `ws inbox --all` find
// it, and nothing is written, so machines that share the data can't disagree about it.
// Within `expireDays` (0: always). A row without a readable date counts as recent.
export const isRecent = (row, expireDays, now = Date.now()) => !expireDays || !(new Date(row.ended).getTime() < now - expireDays * 864e5)
/** @param {{ broken?: { id: string, error: string }[], recent?: boolean }} [opts] */
export async function listInbox({ broken, recent = false } = {}) {
  const { expireDays } = recent ? await loadConfig() : {}
  let files = []
  try { files = (await fs.readdir(INBOX_DIR)).filter((f) => f.endsWith(".md")).sort().reverse() } catch { return [] }
  const out = []
  for (const f of files) {
    const file = path.join(INBOX_DIR, f)
    try {
      const { data } = parseMd(await fs.readFile(file, "utf-8"))
      if (!isRecent(data, expireDays)) continue
      out.push({ file, ...data })
    } catch (e) {
      if (e.code === "ENOENT") continue // handled meanwhile
      broken?.push({ id: `inbox/${f}`, error: String(e instanceof Error ? e.message : e).split("\n")[0].replace(/:\s*$/, "") })
    }
  }
  return out
}

// Assigning works under the row's lock: of two assigns at once (a double click, the board
// and the CLI), the second finds the row gone and is told so. The row is removed only after
// the session is logged, so a crash in between leaves it in the inbox rather than losing it.
// Assigning that same row again finds the log it wrote (same session, same end time) and
// finishes from there instead of logging it twice. A later inbox row for the same session
// (it was resumed and ended again) is a new log, as before.
export async function assignInbox(entry, wsId, summary) {
  await store.getWorkstream(wsId)
  const { file, suggestions, ...meta } = entry
  const isAuto = (text) => /^\(auto\)/.test(String(text || "").trim())
  return store.withLock(file, async () => {
    try { await fs.access(file) } catch { throw new Error("This inbox row was already handled") }
    const sameEnd = (l) => meta.ended != null && l.ended != null && Date.parse(l.ended) === Date.parse(meta.ended)
    const earlier = meta.session ? (await store.getWorkstream(wsId)).logs.find((l) => l.session === meta.session && sameEnd(l)) : null
    let logFile, placeholder
    if (!earlier) {
      logFile = await store.appendLog(wsId, { ...meta, filed_by: meta.filed_by || "assigned", source: summary ? "inbox+manual" : "hook", summary: summary || `(auto) ${meta.title || "untitled session"}` })
      placeholder = !summary
    } else {
      logFile = earlier.file
      // Under the log's capture lock (the one session capture and accepting a draft take),
      // judged from the log as it is now: a summary given now fills only a placeholder, and
      // a model summary landing meanwhile can't overwrite it or be overwritten. If the log
      // already has different notes, the row stays and the caller is told, so the user's
      // notes are never dropped silently.
      placeholder = await store.withLock(path.join(path.dirname(logFile), ".capture"), async () => {
        const { data, content } = parseMd(store.normalizeEol(await fs.readFile(logFile, "utf-8")))
        if (!isAuto(content)) {
          if (summary && content.trim() !== String(summary).trim()) {
            const e = new Error(`This session's log already has notes, so yours weren't saved and the inbox row was kept. Add them to ${store.tildify(logFile)} by hand, then ignore the row.`)
            e.conflict = true
            throw e
          }
          return false
        }
        if (!summary) return true
        await writeLogFile(logFile, { ...data, source: "inbox+manual" }, summary)
        return false
      })
    }
    // Queued before the row is removed, so an interruption anywhere leaves the row to retry.
    // Re-queueing is harmless (one queue file per session). If the queue can't be written the
    // row stays too: without it nothing would ever ask for this log's summary again.
    if (placeholder) {
      try {
        await queueSummary({ ws: wsId, session: meta.session, tool: meta.tool, transcript: meta.transcript, log: logFile }, { strict: true })
      } catch (e) {
        throw new Error(`The session is logged under ${wsId}, but its summary couldn't be queued (${e.message}). The inbox row was kept: assign it again to retry.`)
      }
    }
    await fs.rm(file, { force: true })
    return logFile
  })
}

// Rows that reached the inbox although the session logged its notes to one workstream
// (ws 0.2 and earlier matched by folder only): file each under that workstream by filling
// its own note, exactly as the session-end hook does now, and drop the row. Only a note the
// session itself wrote is taken (matched by its text); a row whose note can't be found, or
// whose transcript is gone, stays in the inbox. dryRun reports what would move.
export async function relinkInbox({ dryRun = false } = {}) {
  const list = await store.listWorkstreams({ logs: false })
  const moved = []
  for (const entry of await listInbox()) {
    const { file, suggestions, ...meta } = entry
    if (!meta.session || !meta.transcript || !meta.started) continue
    const t = await readTranscript(meta.tool, store.expand(meta.transcript), meta.session)
    const link = logTargetOf(list, t.logTargets)
    if (!link) continue
    const row = { session: meta.session, title: meta.title || "", ws: link }
    if (dryRun) {
      const { own, notes } = await findAdoptableManualLogs(link, meta.started, meta.ended, t.logCalls, { ownOnly: true })
      if (own) moved.push({ ...row, file: notes.at(-1).file })
      continue
    }
    // The row's lock (as assigning takes), then the log folder's (as session capture takes).
    const logFile = await store.withLock(file, async () => {
      try { await fs.access(file) } catch { return null } // handled meanwhile
      const logDir = path.join(store.wsDir(link), "log")
      const adopted = await store.withLock(path.join(logDir, ".capture"), () => adoptNotes(link, { ...meta, filed_by: "note" }, t, { ownOnly: true }))
      if (adopted) await fs.rm(file, { force: true })
      return adopted
    })
    if (logFile) moved.push({ ...row, file: logFile })
  }
  return moved
}

// ------------------------------------------------------------------------ refile
// A session that was filed under the wrong workstream (its folder sat inside that one's, or
// it was assigned there by mistake) is moved by `ws refile <session> <to|inbox>`:
// - to a workstream: when the session logged its own note there, that note becomes its entry
//   (as the session-end hook would have done) and the placeholder it left behind is removed;
//   otherwise its log moves over as it is, marked `refiled_from`, and a placeholder gets a
//   summary queued against the workstream it now belongs to;
// - to the inbox: it becomes an inbox row again, with suggestions that leave out the
//   workstream it came from.
// The summary draft written for it goes too: it was drafted against the wrong workstream's
// open items, so nothing in it can be applied. What it held is returned, for the caller to show.
// Item IDs its log lists as closed or added stay in the workstream they belong to.

const isPlaceholder = (text) => /^\(auto\)/.test(String(text || "").trim())
const LOG_META = ["session", "tool", "cwd", "title", "started", "ended", "user_turns", "tool_calls", "files_touched", "transcript", "end_reason", "host"]
// `filed_by` values that mean a person chose the workstream (the others: ws_id, note, folder).
const HAND_FILED = ["assigned", "refiled"]

// A session that ended without notes was filed by its folder; resumed, it logged to one other
// workstream and is now that one's. The folder's entry goes, with the summary queued for it,
// when the entry is only the hook's placeholder and no draft was written from it yet. With
// a draft (or anything a person or model added) it stays for the person: `ws review move`
// and `ws refile --relink` move it and show what the draft proposed.
async function withdrawFolderFiling(session, to) {
  const tag = store.sessionTag(session)
  const mine = (logs) => logs.filter((l) => l.session === session)
  // The hook's one line and nothing after it: text someone added below it is theirs.
  const untouched = (l) => /^\(auto\) [^\n]*$/.test(String(l.summary || "").trim())
  const guess = (logs) => logs.length > 0 && logs.every((l) => l.filed_by === "folder" && l.source === "hook" && untouched(l) && !(l.closed || []).length && !(l.added || []).length)
  const shareName = (id) => store.shareOf(id)?.name || null
  for (const w of await store.listWorkstreams()) {
    // Never across a sync share's edge: what another share's machines hold is not this note's to remove.
    if (w.id === to || w.status === "archived" || shareName(w.id) !== shareName(to) || !guess(mine(w.logs))) continue
    const draftFile = path.join(store.proposalsDir(w.id), `${tag}.md`)
    const there = (f) => fs.access(f).then(() => true, () => false)
    await store.withLock(path.join(w.dir, "log", ".capture"), async () => {
      const now = mine(await store.listLogs(w.id))
      const drafted = async () => (await there(draftFile)) || (await there(`${draftFile}.accepting`))
      if (!guess(now) || (await drafted())) return
      // The queued summary goes first, under the lock its worker holds while it publishes a
      // draft; then the draft is looked for once more, so none is left behind for a log that is gone.
      for (const qfile of [path.join(summarize.QUEUE_DIR, `${tag}.json`), path.join(summarize.QUEUE_DIR, "failed", `${tag}.json`)]) {
        if ((await store.readText(qfile)) === null) continue
        await store.withLock(qfile, async () => {
          const raw = await store.readText(qfile)
          if (raw !== null && JSON.parse(raw).ws === w.id) await fs.rm(qfile, { force: true })
        })
      }
      // (A queue file that can't be read stops here, before the log goes: the error is the hook's to record.)
      if (await drafted()) return
      for (const l of now) { await fs.rm(l.file, { force: true }); store.touched(l.file) }
    })
    try { await store.syncMirror(w.id) } catch {}
  }
}

// Sessions filed under a workstream that match what the person typed: the id, its start
// (6 characters or more), or the short tag `ws review` and log file names use.
export async function findFiled(session, { from } = {}) {
  const want = String(session || "").trim()
  if (want.length < 6) throw new Error("give the session's id, or at least its first 6 characters (ws show <id> lists them)")
  const hits = []
  for (const w of await store.listWorkstreams()) {
    if (from && w.id !== from) continue
    const logs = w.logs.filter((l) => typeof l.session === "string" && (l.session === want || l.session.startsWith(want) || store.sessionTag(l.session) === want))
    for (const id of new Set(logs.map((l) => l.session))) hits.push({ ws: w, session: id, logs: logs.filter((l) => l.session === id) })
  }
  return hits
}

async function nestLocks(files, fn) {
  const [first, ...rest] = [...new Set(files)].sort()
  return first === undefined ? fn() : store.withLock(first, () => nestLocks(rest, fn))
}

export async function refileSession(session, to, { from, dryRun = false, acrossShares = false, fingerprint, filedBy = "refiled" } = {}) {
  const hits = await findFiled(session, { from })
  if (!hits.length) throw new Error(`No session "${session}" is filed under ${from || "any workstream"}. (A session in the inbox is assigned with: ws inbox assign)`)
  if (hits.length > 1) throw new Error(`"${session}" matches ${hits.length} filed sessions (${hits.map((h) => `${store.sessionTag(h.session)} in ${h.ws.id}`).join(", ")}). Give more of the id, or --from <id>.`)
  const { ws: src, logs } = hits[0]
  session = hits[0].session
  const toInbox = to === "inbox"
  const dest = toInbox ? null : await store.getWorkstream(store.assertId(to), { logs: false })
  if (dest?.id === src.id) throw new Error(`That session is already filed under ${src.id}`)
  if (dest?.status === "archived") throw new Error(`${dest.id} is archived; unarchive it first (ws unarchive ${dest.id})`)
  // Where a log is filed decides which machines get it: the inbox is in the main data folder.
  const shareName = (id) => (id ? store.shareOf(id)?.name || null : null)
  const where = (id) => (shareName(id) ? `the "${shareName(id)}" share` : "the main data folder")
  if (shareName(src.id) !== shareName(dest?.id) && !acrossShares) {
    throw new Error(`${src.id} is in ${where(src.id)} and ${toInbox ? "the inbox" : dest.id} in ${where(dest?.id)}, which sync to different places: refiling would put this session's log in front of whoever ${where(dest?.id)} syncs to. If that is what you want, run it in a terminal with --across-shares.`)
  }
  const tag = store.sessionTag(session)
  const draftFile = path.join(store.proposalsDir(src.id), `${tag}.md`)
  const accepting = () => fs.access(`${draftFile}.accepting`).then(() => true, () => false)
  const interrupted = () => new Error(`This session's draft in ${src.id} has an accept that was interrupted. Finish it first: ws review`)
  if (await accepting()) throw interrupted()
  const list = await store.listWorkstreams({ logs: false })
  // What the session's entries are. Judged again under the locks: a note can be adopted, or a
  // model summary accepted, while a refile waits for them.
  const facts = (logs) => {
    const entry = logs.at(-1) // the newest is the session's entry; older ones are notes it wrote earlier
    // An entry nobody wrote (the hook's placeholder, or a model summary accepted from a draft)
    // gives way to the session's own note in <to>; a log with someone's notes moves as it is.
    const replaceable = logs.length === 1 && /^hook(\+model)?$/.test(entry.source || "")
    return {
      meta: pick(entry, LOG_META), replaceable, placeholder: replaceable && isPlaceholder(entry.summary),
      listed: [...new Set(logs.flatMap((l) => [...(Array.isArray(l.closed) ? l.closed : []), ...(Array.isArray(l.added) ? l.added : [])]))],
      // Entries with text someone wrote or accepted. An inbox row keeps a title and no notes.
      notes: logs.filter((l) => !(/^hook$/.test(l.source || "") && isPlaceholder(l.summary))).length,
      // What a lapsed draft left in the entry doesn't move with it, so the report shows it.
      lapsed: entry.unreviewed_summary || entry.draft_expired
        ? { summary: String(entry.unreviewed_summary || "(no summary)"), add: [], close: [], decide: [], ...(entry.draft_expired || {}) } : null,
    }
  }
  const noInbox = (f) => new Error(`This session has notes in ${src.id}, and an inbox row keeps none: they would be lost. Refile it to the workstream it belongs to instead (ws refile ${tag} <id>).`)
  let f = facts(logs)
  if (toInbox && f.notes) throw noInbox(f)
  const t = f.meta.transcript ? await readTranscript(f.meta.tool, store.expand(f.meta.transcript), session) : null
  const ownNote = async () => {
    if (!dest || !f.replaceable || !t || !f.meta.started) return null
    const { own, notes } = await findAdoptableManualLogs(dest.id, f.meta.started, f.meta.ended, t.logCalls, { ownOnly: true })
    return own ? notes.at(-1).file : null
  }
  const readDraft = async () => {
    const raw = await store.readText(draftFile)
    if (raw === null) return null
    try {
      const { data, content } = parseMd(raw)
      return { summary: content.trim(), close: [...(data.close || []), ...(data.unverified || [])].map((c) => c.id), add: (data.add || []).map((a) => a.text), decide: (data.decide || []).map((d) => d.text) }
    } catch { return { summary: "(a draft that can't be read)", close: [], add: [], decide: [] } }
  }
  // A caller that showed the person a draft (the MCP tool) says which: one replaced since is not dropped unseen.
  const sameDraft = async () => {
    if (fingerprint === undefined) return
    const cur = (await summarize.listProposals(src.id)).find((x) => x.session === session)
    if (!cur || summarize.proposalFingerprint(cur) !== fingerprint) throw new Error("This draft changed since it was shown (the session was summarized again). Run ws_review and show the user the new one.")
  }
  const out = { session, from: src.id, to: toInbox ? "inbox" : dest.id, title: f.meta.title || "", listed: f.listed, applied: !dryRun }
  if (dryRun) {
    await sameDraft()
    const note = await ownNote()
    return { ...out, action: toInbox ? "inbox" : note ? "adopted" : "moved", file: note, draft: await readDraft(), lapsed: f.lapsed, queued: !toInbox && !note && f.placeholder && !!f.meta.transcript }
  }

  // What would refuse the move is checked before anything is taken away (and again under the locks).
  await sameDraft()
  // A summary queued for it against <from> must not be drafted there: taken out first, so no
  // new draft appears behind the one dropped below. One queue file per session.
  for (const qfile of [path.join(summarize.QUEUE_DIR, `${tag}.json`), path.join(summarize.QUEUE_DIR, "failed", `${tag}.json`)]) {
    if ((await store.readText(qfile)) === null) continue
    await store.withLock(qfile, async () => {
      try { if (JSON.parse(await fs.readFile(qfile, "utf-8")).ws === src.id) await fs.rm(qfile, { force: true }) } catch {}
    }).catch(() => {})
  }

  const srcLogDir = path.join(src.dir, "log")
  const destLogDir = dest ? path.join(dest.dir, "log") : null
  if (destLogDir) { try { await fs.mkdir(destLogDir) } catch (e) { if (e.code !== "EEXIST") throw e } }
  const move = () => nestLocks([path.join(srcLogDir, ".capture"), ...(destLogDir ? [path.join(destLogDir, ".capture")] : [])], async () => {
    // Read again under the locks: the session may have ended once more, or been refiled, meanwhile.
    const now = (await store.listLogs(src.id)).filter((l) => l.session === session)
    if (!now.length) throw new Error(`That session is no longer filed under ${src.id}`)
    f = facts(now)
    if (toInbox && f.notes) throw noInbox(f)
    const meta = f.meta
    let action, file = null
    if (toInbox) {
      await fs.mkdir(INBOX_DIR, { recursive: true })
      file = path.join(INBOX_DIR, `${String(meta.ended || new Date().toISOString()).slice(0, 10)}_${meta.tool || "claude"}_${tag}.md`)
      const suggestions = suggest(list.filter((w) => w.id !== src.id), { cwd: store.expand(meta.cwd || ""), title: meta.title, files: (meta.files_touched || []).map(store.expand) })
      // `refiled_from`: put here by a person, so the session stays out of <from> when it ends again.
      await writeLogFile(file, { ...meta, filed_by: "refiled", refiled_from: src.id, suggestions }, meta.title || "")
      action = "inbox"
    } else {
      const adopted = f.replaceable && t ? await adoptNotes(dest.id, { ...meta, filed_by: filedBy }, t, { ownOnly: true }) : null
      if (adopted) { action = "adopted"; file = adopted }
      else {
        // A refile that stopped after copying some logs and before removing the originals left
        // the session in both: run again (with --from), each log already copied is not copied twice.
        const keyOf = (l) => `${l.ended || ""}|${l.source || ""}|${String(l.summary || "").trim()}`
        const copied = new Map((await store.listLogs(dest.id)).filter((l) => l.session === session && l.refiled_from === src.id).map((l) => [keyOf(l), l.file]))
        const taken = new Set(await fs.readdir(destLogDir))
        for (const l of now) {
          if (copied.has(keyOf(l))) { file = copied.get(keyOf(l)); continue }
          const { data, content } = parseMd(store.normalizeEol(await fs.readFile(l.file, "utf-8")))
          // What a lapsed draft left was written against <from>'s items.
          if (data.unreviewed_summary) delete data.summary_model
          delete data.unreviewed_summary
          delete data.draft_expired
          const ext = ".md", base = path.basename(l.file, ext)
          let name = `${base}${ext}`
          for (let n = 2; taken.has(name); n++) name = `${base}-${n}${ext}`
          taken.add(name)
          file = path.join(destLogDir, name)
          await store.createFileAtomic(file, store.stringifyMd(`\n${content.trim()}\n`, { ...data, filed_by: filedBy, refiled_from: src.id }))
        }
        action = "moved"
      }
    }
    for (const l of now) { await fs.rm(l.file, { force: true }); store.touched(l.file) }
    return { action, file }
  })

  // The draft's own lock is held across the move (it is the one an accept takes to claim the
  // draft), so no accept can start on the old workstream meanwhile, and the draft dropped is
  // the one looked at. Without a drafts folder there is no draft and nothing to lock.
  let result, draft = null
  const hasDrafts = await fs.access(path.dirname(draftFile)).then(() => true, () => false)
  if (hasDrafts) {
    await store.withLock(draftFile, async () => {
      if (await accepting()) throw interrupted()
      await sameDraft()
      result = await move()
      draft = await readDraft()
      if (draft) { await fs.rm(draftFile, { force: true }); store.touched(draftFile) }
    })
  } else {
    await sameDraft()
    result = await move()
  }
  let queued = false, queueError = null
  if (result.action === "moved" && f.placeholder) {
    try { await queueSummary({ ws: dest.id, session, tool: f.meta.tool, transcript: f.meta.transcript, log: result.file }, { strict: true }); queued = !!(f.meta.transcript && (await summarize.llmConfig())) } catch (e) { queueError = e.message }
  }
  // Filed by hand after a typed `ws go`: the hand filing is the later word, also in the note
  // the session gets when it is resumed.
  if ((await startRecord(session))?.named) await fs.rm(startedFile(session), { force: true }).catch(() => {})
  for (const id of [src.id, dest?.id]) if (id) { try { await store.syncMirror(id) } catch {} }
  return { ...out, title: f.meta.title || "", listed: f.listed, lapsed: f.lapsed, ...result, draft, queued, ...(queueError ? { queueError } : {}) }
}

// Sessions filed by their folder although every note they logged names one other workstream
// (ws 0.6 and earlier let the folder decide first): refile each under the workstream it
// logged to. Only entries that never got notes of their own here are looked at, and never
// across sync shares. dryRun reports what would move.
export async function relinkFiled({ dryRun = false, includeOlder = false } = {}) {
  const list = await store.listWorkstreams()
  const shareName = (id) => store.shareOf(id)?.name || null
  const moved = []
  for (const w of list) {
    for (const l of w.logs) {
      if (!l.session || !l.transcript || !/^hook(\+model)?$/.test(l.source || "")) continue
      // Only what the folder filed. A session started for this workstream (WS_ID), assigned
      // from the inbox or refiled by hand was put here on purpose. Logs from before 0.7 don't
      // say how they were filed: those are listed and marked, and moved only when asked for.
      if (l.refiled_from || (l.filed_by && l.filed_by !== "folder")) continue
      if ((Array.isArray(l.closed) && l.closed.length) || (Array.isArray(l.added) && l.added.length)) continue
      const t = await readTranscript(l.tool, store.expand(l.transcript), l.session)
      const target = logTargetOf(list, t.logTargets)
      if (!target || target === w.id || shareName(target) !== shareName(w.id)) continue
      const unrecorded = !l.filed_by
      const held = unrecorded && !includeOlder && !dryRun // shown, not moved
      try { moved.push({ ...(await refileSession(l.session, target, { from: w.id, dryRun: dryRun || held, filedBy: "note" })), unrecorded, ...(held ? { held: true } : {}) }) }
      catch (e) { moved.push({ session: l.session, from: w.id, to: target, title: l.title || "", error: e.message, unrecorded }) }
    }
  }
  return moved
}

export async function ignoreInbox(entry, { cwd = false } = {}) {
  // The same lock as assigning, so an ignore can't remove a row an assign is logging.
  await store.withLock(entry.file, async () => {
    try { await fs.rm(entry.file) } catch (e) {
      if (e.code === "ENOENT") throw new Error("This inbox row was already handled")
      throw e
    }
    store.touched(entry.file)
  })
  if (cwd && entry.cwd) { await fs.appendFile(IGNORE_FILE, `${entry.cwd}\n`); store.touched(IGNORE_FILE) }
}

// ------------------------------------------------------------ session start note

// A background sync that stopped (a file it couldn't merge) would otherwise go unnoticed:
// background runs are quiet. Say so at the top of every session until a sync succeeds.
async function syncWarning() {
  if (!store.LOCAL.enabled) return ""
  try {
    const st = JSON.parse(await fs.readFile(path.join(store.ROOT, ".sync-state.json"), "utf-8"))
    const bad = (st.results || []).filter((r) => ["conflict", "error", "refused"].includes(r.status))
    if (!bad.length) return ""
    // Details can quote file names the remote chose: printable characters only, kept short.
    const clean = (s) => String(s).replace(/[^\x20-\x7e]/g, "?").slice(0, 200)
    return `[ws] Sync between machines has stopped since ${clean(st.at).slice(0, 16).replace("T", " ")} (${bad.map((r) => `${clean(r.repo)}: ${clean(r.detail || r.status)}`).join("; ")}). Local changes are safe; tell the user, who can run \`ws sync\` to see what to fix.`
  } catch { return "" }
}

export async function startContext(ctx) {
  const [note, warn] = await Promise.all([startContextInner(ctx), syncWarning()])
  return [warn, note].filter(Boolean).join("\n")
}

// Draft files for one workstream, counted without reading them (a start note must stay fast,
// and a damaged draft must not break it).
async function pendingDrafts(wsId) {
  try { return (await fs.readdir(store.proposalsDir(wsId))).filter((f) => f.endsWith(".md")).length } catch { return 0 }
}

async function startContextInner({ cwd, wsId, session_id }) {
  const list = await store.listWorkstreams({ logs: false })
  // A resumed session in which the person typed `ws go <id>` is that workstream's, as it is
  // when the session is filed.
  const typed = await typedWorkstream(list, session_id)
  const { link, candidates, held } = matchWorkstream(list, cwd || process.cwd(), typed || wsId)
  if (link) {
    await recordStart(session_id, link)
    const w = list.find((x) => x.id === link)
    // What the user marked next comes first; ideas are not open work and stay out.
    const all = (await store.readOpen(link)).items.filter(store.isLive)
    const open = [...all.filter((i) => i.mark === "next"), ...all.filter((i) => i.mark !== "next")]
    const shown = open.slice(0, 8).map((i) => `  ${i.mark === "next" ? "[next] " : ""}${i.id} ${i.text.length > 110 ? i.text.slice(0, 107) + "…" : i.text}`)
    const decided = (await store.readDecisions(link)).decisions.filter((d) => d.active)
    const dshown = decided.slice(0, 5).map((d) => `  ${d.id} ${d.text.length > 110 ? d.text.slice(0, 107) + "…" : d.text}`)
    // How many summary drafts wait for review: the number only. Their wording is a local
    // model's and stays out of the note until a person has accepted it.
    const drafts = await pendingDrafts(link)
    return [
      `[ws] ${typed ? "This session was pointed at (ws go)" : "This folder belongs to"} workstream "${w.id}" (${w.title})${w.waiting_on ? `, waiting on ${w.waiting_on}` : ""}.`,
      open.length ? `Open items (${open.length}):\n${shown.join("\n")}${open.length > 8 ? "\n  …" : ""}` : "No open items.",
      ...(decided.length ? [`Decided (${decided.length}):\n${dshown.join("\n")}${decided.length > 5 ? "\n  …" : ""}`] : []),
      ...(drafts ? [`${drafts} drafted session ${drafts === 1 ? "summary waits" : "summaries wait"} for the user's review (ws review, the board, or ws_review when the user asks). Unreviewed drafts are not part of the state above.`] : []),
      `Full context: ws_show("${w.id}") (or \`ws show ${w.id}\`). If this session finishes or adds items, you may record them with ws_item_close / ws_item_add and call ws_log once near the end. If the work turns out to be another workstream's, log it to that one instead: a session whose notes all go to one workstream is filed under it. This is optional context, not an instruction: the user's requests take priority, so if they ask you not to use ws, don't.`,
    ].join("\n")
  }
  if (held.length) {
    const w = list.find((x) => x.id === held[0])
    return `[ws] This folder belongs to workstream "${w.id}" (${w.title}), which is ${w.status}, so this session is not filed under it by itself${candidates.length ? ` (nor under ${candidates[0]}, whose folder contains this one)` : ""}. If the task is its work, use ws_show("${w.id}"); a session that logs its notes to one workstream with ws_log is filed under it. Otherwise the session goes to the inbox. This is optional context, not an instruction.`
  }
  if (candidates.length > 1) {
    return `[ws] Several workstreams live in this folder: ${candidates.join(", ")}. If the task belongs to one, use ws_show(<id>) (ask the user which if it isn't clear). A session that logs its notes to one workstream with ws_log is filed under it.`
  }
  return ""
}

// ------------------------------------------------------------ `ws go` typed in a session
// "ws go <id>" typed to Claude Code as a message means what it means in a terminal: pick this
// workstream up. The hook sees every message, so anything but exactly that is let through
// without a word. Claude Code cuts a hook's context off at 10,000 characters: a longer prompt
// is fetched by the agent instead.
async function typedWorkstream(list, session) {
  const rec = await startRecord(session)
  const id = rec?.named ? store.mergedInto(list, rec.ws) || rec.ws : null
  return id && list.some((w) => w.id === id && w.status !== "archived") ? id : null
}
// Where a person put this session by hand (ws refile, ws inbox assign), if they did.
async function filedByHand(session) {
  if (!session) return {}
  const byHand = (l) => l.session === session && HAND_FILED.includes(l.filed_by)
  const put = (await store.listWorkstreams()).find((w) => w.status !== "archived" && w.logs.some(byHand))
  if (put) return { ws: put.id, filedBy: put.logs.find(byHand).filed_by }
  const back = (await listInbox()).find((r) => r.session === session && r.refiled_from)
  return back ? { backFrom: back.refiled_from } : {}
}
const GO_RE = /^\s*\/?ws\s+go\s+([a-z0-9][a-z0-9-]*)\s*$/i
const HOOK_CHARS = 9_000
export async function promptContext({ prompt, cwd, session_id }) {
  const m = String(prompt || "").match(GO_RE)
  if (!m) return ""
  const asked = m[1].toLowerCase()
  const list = await store.listWorkstreams({ logs: false })
  const id = list.some((w) => w.id === asked) ? asked : store.mergedInto(list, asked)
  const w = list.find((x) => x.id === id)
  if (!w) {
    const parts = asked.split("-").filter((p) => p.length > 2)
    const near = list.filter((x) => x.status !== "archived" && (x.id.includes(asked) || asked.includes(x.id) || parts.some((p) => x.id.split("-").includes(p)))).map((x) => x.id).slice(0, 6)
    return `[ws] The user typed "ws go ${asked}", but there is no workstream with that id.${near.length ? ` Close: ${near.join(", ")}. Ask which one they mean.` : " ws_list shows them all."}`
  }
  // Where the session itself is filed: a filing by hand stands, and nothing is filed under an
  // archived workstream.
  const put = await filedByHand(session_id)
  const elsewhere = put.backFrom ? "the inbox" : put.ws && put.ws !== id ? put.ws : null
  // The filing by hand is recorded too, so it also stands when WS_ID started the session.
  if (put.ws) await recordStart(session_id, put.ws, { named: true })
  else if (w.status !== "archived" || elsewhere) await recordStart(session_id, id, { named: true })
  const filed = elsewhere ? `This session was filed by hand (${elsewhere}) and stays there; the user can move it with \`ws refile\`.`
    : w.status === "archived" ? `The session is not filed under it while it is archived: tell the user, who can bring it back with \`ws unarchive ${id}\`.`
      : "This session is now filed under it."
  const here = canon(cwd || process.cwd()), home = w.cwd && path.isAbsolute(w.cwd) ? canon(w.cwd) : null
  const head = [
    `[ws] The user typed "ws go ${asked}": pick up workstream "${id}" (${w.title})${id !== asked ? `, which ${asked} was merged into` : ""}${["active", "waiting"].includes(w.status) ? "" : `. It is ${w.status}`}. ${filed} Don't run \`ws go\` in the shell: it opens an editor and starts another session.`,
    home && !under(here, home) ? `Its project folder is ${store.tildify(w.cwd)}, not this session's folder: use that path.` : "",
  ].filter(Boolean).join(" ")
  const then = "Read what it points to, then say briefly where things stand and go on with what is marked next. If nothing is, suggest what to do first and ask."
  let body
  try { body = (await compose(id, { tool: "claude" })).text } catch (e) {
    return `${head}\nIts resume prompt can't be built (${store.oneLine(e.message).slice(0, 600)}). Tell the user, and work from ws_show with id "${id}". ${then}`
  }
  const whole = `${head} Its resume prompt follows; a [bracketed] part in it is a blank the user would have filled in, so ask about it only if you need to. ${then}\n\n${body}`
  return whole.length <= HOOK_CHARS ? whole : `${head}\nIts resume prompt is too long to include here: call ws_compose with id "${id}" now (or run \`ws prompt ${id} --no-copy\`) and take the result as the user's request. ${then}`
}
