// Resuming a workstream's last session: which session, in which folder, and whether a fresh
// start would serve better. Shared by `ws resume` and `ws go --resume`.
import { promises as fs, existsSync, statSync } from "node:fs"
import path from "node:path"
import { expand } from "./store.mjs"
import { claudeProjectSlug } from "./compose.mjs"
import { resolveTranscript } from "./transcript.mjs"
import { findTranscript } from "./summarize.mjs"

// Past either of these, ws suggests a fresh `ws go` (park already saved the state).
export const STALE_H = 12
export const BIG_BYTES = 50 * 1024 * 1024
const TAIL_BYTES = 512 * 1024

// The latest logged session of the workstream, for `tool` when given. Logs written before
// ws recorded the tool are Claude's.
export function lastSession(logs, tool) {
  return [...logs].reverse().find((l) => l.session && (!tool || (l.tool || "claude") === tool)) || null
}

// The folder a session was last working in: the cwd of its last turn. Claude writes a top-level
// "cwd" on every record; Codex writes payload.cwd on turn_context and session_meta records.
// Only those count: a tool call's input may carry its own "cwd". A session resumed from another
// folder carries on in that folder, so this is where a resume should start. Reads the
// transcript backwards in steps, up to a cap. A folder that no longer exists, or a compressed
// transcript (.zst, .gz), gives null, and the caller falls back to the log's folder.
const MAX_SCAN = 8 * TAIL_BYTES
export function turnCwd(line) {
  let d
  try { d = JSON.parse(line) } catch { return null }
  if (!d || typeof d !== "object") return null
  if (typeof d.cwd === "string" && d.cwd.startsWith("/")) return d.cwd
  if ((d.type === "turn_context" || d.type === "session_meta") && typeof d.payload?.cwd === "string" && d.payload.cwd.startsWith("/")) return d.payload.cwd
  return null
}

export async function lastCwd(transcript) {
  const file = transcript && expand(String(transcript))
  if (!file || !/\.jsonl$/.test(file) || !existsSync(file)) return null
  let fh
  try {
    fh = await fs.open(file, "r")
    const { size } = await fh.stat()
    let end = size, carry = Buffer.alloc(0)
    while (end > 0 && size - end < MAX_SCAN) {
      const start = Math.max(0, end - TAIL_BYTES)
      const buf = Buffer.alloc(end - start)
      await fh.read(buf, 0, buf.length, start)
      let chunk = Buffer.concat([buf, carry])
      // The first line may be cut off unless this window starts the file: keep its bytes for
      // the next window (as bytes, so a character split across windows stays whole).
      if (start > 0) {
        const nl = chunk.indexOf(0x0a)
        carry = nl < 0 ? chunk : chunk.subarray(0, nl)
        chunk = nl < 0 ? Buffer.alloc(0) : chunk.subarray(nl + 1)
      } else carry = Buffer.alloc(0)
      for (const l of chunk.toString("utf-8").split("\n").reverse()) {
        const dir = l.trim() && turnCwd(l)
        if (dir) return existsSync(dir) ? dir : null
      }
      end = start
    }
    return null
  } catch {
    return null
  } finally {
    await fh?.close().catch(() => {})
  }
}

// Claude Code's shell wanders into subfolders, but the session belongs to the folder it was
// launched from, which names the transcript's project folder (~/.claude/projects/<slug>/).
// The nearest folder at or above `dir` with that name is the launch folder. null when none
// matches: the session was resumed somewhere else (it carries on there), or isn't Claude's.
export function launchDir(dir, transcript) {
  if (!dir || !transcript) return null
  const m = String(transcript).match(/\/projects\/([^/]+)\/[^/]+\.jsonl$/)
  if (!m) return null
  for (let d = dir; ; d = path.dirname(d)) {
    if (claudeProjectSlug(d) === m[1]) return d
    if (path.dirname(d) === d) return null
  }
}

export function transcriptBytes(transcript) {
  try { return transcript ? statSync(expand(String(transcript))).size : null } catch { return null }
}

// The session's transcript on this machine, or null: one logged on another machine, or cleaned
// up, can't be resumed here. Notes written mid-session (/park) don't record the path, so it is
// looked up by session id; a Codex transcript may since be compressed or archived.
export async function localTranscript(l) {
  if (l.transcript) {
    const f = await resolveTranscript(expand(String(l.transcript)))
    if (f) return f
  }
  return findTranscript(l.tool || "claude", l.session)
}

// Everything a resume needs, or null when the workstream has no logged session. `session` is
// null when none has a transcript here; `skipped` names the newest when it was passed over.
export async function resumePlan(ws, tool) {
  const logs = (ws.logs || []).filter((l) => l.session && (!tool || (l.tool || "claude") === tool))
  const newest = logs.at(-1)
  if (!newest) return null
  let log = null, transcript = null
  const seen = new Set()
  for (const l of [...logs].reverse()) {
    if (seen.has(l.session)) continue
    seen.add(l.session)
    if (seen.size > 10) break // older than that isn't worth the lookups
    if ((transcript = await localTranscript(l))) { log = l; break }
  }
  const skipped = log && log.session === newest.session ? null : { session: newest.session, host: newest.host || null, ended: newest.ended }
  if (!log) return { session: null, skipped }
  // The newest note of the chosen session (a session parked several times has several).
  log = logs.filter((l) => l.session === log.session).at(-1)
  const t = log.tool || "claude"
  const home = ws.cwd ? expand(ws.cwd) : null
  // The shell wanders into subfolders during a session; anywhere inside the workstream's folder
  // resumes from that folder, as `ws go` starts there. A folder outside it is where the session
  // really ran (started or resumed elsewhere), so it stays.
  const settle = (dir) => (dir && home && (dir === home || dir.startsWith(home.endsWith(path.sep) ? home : home + path.sep)) ? home : dir)
  const last = await lastCwd(transcript)
  const launched = launchDir(last, transcript)
  // A matched launch folder is exact; anything else (Codex, a session resumed elsewhere) settles.
  const fromTranscript = launched || settle(last)
  const logged = log.cwd && existsSync(expand(log.cwd)) ? settle(expand(log.cwd)) : null
  const cwd = fromTranscript || logged || home || process.cwd()
  const ended = Date.parse(log.ended)
  const ageH = Number.isNaN(ended) ? null : (Date.now() - ended) / 36e5
  const bytes = transcriptBytes(transcript)
  const why = []
  if (ageH != null && ageH >= STALE_H) why.push(`last worked on ${fmtAge(ageH)} ago`)
  if (bytes != null && bytes >= BIG_BYTES) why.push(`its transcript is ${fmtBytes(bytes)}`)
  return { session: log.session, tool: t, cwd, cwdFrom: fromTranscript ? "transcript" : logged ? "log" : "workstream", ageH, bytes, summary: log.summary || "", freshHint: why, skipped }
}

// The command line that reopens a session as it was, with no new prompt: the SessionStart hook
// still adds the workstream's current open items.
export function resumeArgv(tool, session) {
  if (tool === "codex") return ["resume", session]
  if (tool === "gemini") return ["--resume", session]
  if (tool === "claude") return ["--resume", session]
  throw new Error(`ws resume can't launch ${tool}`)
}

export function fmtAge(h) {
  if (h < 1) return `${Math.max(1, Math.round(h * 60))}m`
  if (h < 48) return `${Math.round(h)}h`
  return `${Math.round(h / 24)}d`
}

export function fmtBytes(b) {
  if (b < 1024 * 1024) return `${Math.max(1, Math.round(b / 1024))} KB`
  return `${Math.round(b / (1024 * 1024))} MB`
}
