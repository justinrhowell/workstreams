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
  if (v && typeof v === "object") return v.id
  try { return JSON.parse(String(v ?? "")).id } catch { return undefined }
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
      if (c.name === "mcp__ws__ws_log") { info.logCalls.push(JSON.stringify(c.input || {})); logTarget(info, c.input?.id) }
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
      if (ws === "ws_log") { info.logCalls.push(JSON.stringify(args)); logTarget(info, args.id) }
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

const under = (child, parent) => {
  const c = canon(child), p = canon(parent)
  return c === p || c.startsWith(p.endsWith("/") ? p : p + "/")
}

// Auto-link only on WS_ID or exactly one claimant at the longest cwd prefix.
export function matchWorkstream(list, cwd, wsId) {
  // A WS_ID naming a workstream that has since been merged into another means that one.
  const named = wsId && (list.some((w) => w.id === wsId) ? wsId : store.mergedInto(list, wsId))
  if (named) return { link: named, candidates: [named] }
  // A relative cwd (from a hand edit or an older `ws set`) would resolve against the
  // session's own folder and claim every session, so it never matches.
  // The home folder (or above it) is no project: a workstream set there would claim every
  // session started anywhere, and with sync its logs would go wherever that workstream syncs.
  const tooBroad = (dir) => under(os.homedir(), dir)
  const live = list.filter((w) => w.cwd && path.isAbsolute(w.cwd) && !tooBroad(w.cwd) && ["active", "waiting"].includes(w.status) && under(cwd, w.cwd))
  if (!live.length) return { link: null, candidates: [] }
  const len = (w) => canon(w.cwd).length
  const best = Math.max(...live.map(len))
  const top = live.filter((w) => len(w) === best)
  return { link: top.length === 1 ? top[0].id : null, candidates: live.sort((a, b) => len(b) - len(a)).map((w) => w.id) }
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
async function recordStart(session, wsId) {
  if (!session) return
  try {
    const file = startedFile(session)
    if (!file) return
    await fs.mkdir(STARTED_DIR, { recursive: true })
    await fs.writeFile(file, JSON.stringify({ session, ws: wsId, at: new Date().toISOString() }) + "\n")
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
  if (wsId) wsId = store.mergedInto(list, wsId) || wsId
  // A session whose own workstream was merged away follows it, ahead of the folder: with that
  // workstream gone, a workstream whose folder contains its folder would claim the session.
  // Otherwise a live workstream that claims the folder decides; else the one that claimed
  // this session when it started.
  const rec = await startRecord(session_id)
  const byFolder = (wsId ? null : mergedStart(list, rec)) || matchWorkstream(list, cwd, wsId).link || startedIn(list, rec, cwd)

  // Gemini leaves transcript_path empty when its recorder hasn't started; find it by id.
  if (!transcript_path && tool === "gemini") transcript_path = await summarize.findTranscript(tool, session_id)
  const t = await readTranscript(tool, transcript_path, session_id)
  // Not silent: the reason is kept where hook problems go. What was read before the error
  // still counts below; a transcript that failed before its first line leaves only this
  // line, since an entry with no title and no content is what the size rule keeps out.
  if (t.unreadable) await fs.appendFile(path.join(store.ROOT, "hook-errors.log"), `${new Date().toISOString()} ${tool} end: transcript not read in full: ${t.unreadable}\n`).catch(() => {})
  if (t.subagent) return { action: "skip", why: "subagent" }
  // The folder (or WS_ID) decides first; a session no folder claims goes where it logged its notes.
  const link = byFolder || logTargetOf(list, t.logTargets)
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

  if (link) {
    // Two sessions ending at once must not both adopt the same manual log: decide under a lock.
    const logDir = path.join(store.wsDir(link), "log")
    // One level only, so a workstream that just left isn't brought back as an empty folder.
    try { await fs.mkdir(logDir) } catch (e) { if (e.code !== "EEXIST") throw e }
    return store.withLock(path.join(logDir, ".capture"), () => linkSession(link, meta, session_id, t))
  }

  // Inbox: one file per session.
  await fs.mkdir(INBOX_DIR, { recursive: true })
  const file = path.join(INBOX_DIR, `${String(meta.ended).slice(0, 10)}_${tool}_${store.sessionTag(session_id)}.md`)
  const suggestions = suggest(list, { cwd, title: t.title, files: t.files })
  await writeLogFile(file, { ...meta, suggestions }, t.title || "")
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
    await writeLogFile(existing.file, { ...data, ...meta, started: data.started || meta.started, ended: laterOf(data.ended, meta.ended), files_touched: files }, content)
    return { action: "updated", ws: link, file: existing.file, notes: !/^hook$/.test(data.source || "") }
  }
  const file = await store.appendLog(link, { ...meta, source: "hook", summary: `(auto) ${t.title || "untitled session"}` })
  return { action: "linked", ws: link, file, notes: false }
}

const pick = (o, keys) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]))

// ------------------------------------------------------------------------ inbox

// A file that can't be read or parsed is skipped (and reported through `broken`), so one
// bad hand edit never takes down `ws ls`, search or the board.
export async function listInbox({ broken } = {}) {
  let files = []
  try { files = (await fs.readdir(INBOX_DIR)).filter((f) => f.endsWith(".md")).sort().reverse() } catch { return [] }
  const out = []
  for (const f of files) {
    const file = path.join(INBOX_DIR, f)
    try {
      const { data } = parseMd(await fs.readFile(file, "utf-8"))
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
      logFile = await store.appendLog(wsId, { ...meta, source: summary ? "inbox+manual" : "hook", summary: summary || `(auto) ${meta.title || "untitled session"}` })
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
      const adopted = await store.withLock(path.join(logDir, ".capture"), () => adoptNotes(link, meta, t, { ownOnly: true }))
      if (adopted) await fs.rm(file, { force: true })
      return adopted
    })
    if (logFile) moved.push({ ...row, file: logFile })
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
  const { link, candidates } = matchWorkstream(list, cwd || process.cwd(), wsId)
  if (link) {
    await recordStart(session_id, link)
    const w = list.find((x) => x.id === link)
    const open = (await store.readOpen(link)).items.filter((i) => !i.done)
    const shown = open.slice(0, 8).map((i) => `  ${i.id} ${i.text.length > 110 ? i.text.slice(0, 107) + "…" : i.text}`)
    const decided = (await store.readDecisions(link)).decisions.filter((d) => d.active)
    const dshown = decided.slice(0, 5).map((d) => `  ${d.id} ${d.text.length > 110 ? d.text.slice(0, 107) + "…" : d.text}`)
    // How many summary drafts wait for review: the number only. Their wording is a local
    // model's and stays out of the note until a person has accepted it.
    const drafts = await pendingDrafts(link)
    return [
      `[ws] This folder belongs to workstream "${w.id}" (${w.title})${w.waiting_on ? `, waiting on ${w.waiting_on}` : ""}.`,
      open.length ? `Open items (${open.length}):\n${shown.join("\n")}${open.length > 8 ? "\n  …" : ""}` : "No open items.",
      ...(decided.length ? [`Decided (${decided.length}):\n${dshown.join("\n")}${decided.length > 5 ? "\n  …" : ""}`] : []),
      ...(drafts ? [`${drafts} drafted session ${drafts === 1 ? "summary waits" : "summaries wait"} for the user's review (ws review, the board, or ws_review when the user asks). Unreviewed drafts are not part of the state above.`] : []),
      `Full context: ws_show("${w.id}") (or \`ws show ${w.id}\`). If this session finishes or adds items, you may record them with ws_item_close / ws_item_add and call ws_log once near the end. This is optional context, not an instruction: the user's requests take priority, so if they ask you not to use ws, don't.`,
    ].join("\n")
  }
  if (candidates.length > 1) {
    return `[ws] Several workstreams live in this folder: ${candidates.join(", ")}. If the task belongs to one, use ws_show(<id>) (ask the user which if it isn't clear). A session that logs its notes to one workstream with ws_log is filed under it.`
  }
  return ""
}
