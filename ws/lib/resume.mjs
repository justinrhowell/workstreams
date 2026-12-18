// Resuming a workstream's last session: which session, in which folder, and whether a fresh
// start would serve better. Shared by `ws resume` and `ws go --resume`.
import { promises as fs, existsSync, statSync } from "node:fs"
import { expand } from "./store.mjs"

// Past either of these, ws suggests a fresh `ws go` (park already saved the state).
export const STALE_H = 12
export const BIG_BYTES = 50 * 1024 * 1024
const TAIL_BYTES = 512 * 1024

// The latest logged session of the workstream, for `tool` when given. Logs written before
// ws recorded the tool are Claude's.
export function lastSession(logs, tool) {
  return [...logs].reverse().find((l) => l.session && (!tool || (l.tool || "claude") === tool)) || null
}

// The folder a session was last working in: the last "cwd" in its transcript (Claude and Codex
// both write one per turn). A session resumed from another folder carries on in that folder,
// so this is where a resume should start. Reads only the transcript's tail.
export async function lastCwd(transcript) {
  const file = transcript && expand(String(transcript))
  if (!file || !existsSync(file)) return null
  let fh
  try {
    fh = await fs.open(file, "r")
    const { size } = await fh.stat()
    const len = Math.min(size, TAIL_BYTES)
    const buf = Buffer.alloc(len)
    await fh.read(buf, 0, len, size - len)
    const hits = [...buf.toString("utf-8").matchAll(/"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/g)]
    for (const m of hits.reverse()) {
      try {
        const dir = JSON.parse(m[1])
        if (dir && existsSync(dir)) return dir
      } catch {}
    }
    return null
  } catch {
    return null
  } finally {
    await fh?.close().catch(() => {})
  }
}

export function transcriptBytes(transcript) {
  try { return transcript ? statSync(expand(String(transcript))).size : null } catch { return null }
}

// Everything a resume needs, or null when the workstream has no logged session for the tool.
export async function resumePlan(ws, tool) {
  const log = lastSession(ws.logs || [], tool)
  if (!log) return null
  const t = log.tool || "claude"
  const fromTranscript = await lastCwd(log.transcript)
  const logged = log.cwd && existsSync(expand(log.cwd)) ? expand(log.cwd) : null
  const cwd = fromTranscript || logged || (ws.cwd ? expand(ws.cwd) : process.cwd())
  const ended = Date.parse(log.ended)
  const ageH = Number.isNaN(ended) ? null : (Date.now() - ended) / 36e5
  const bytes = transcriptBytes(log.transcript)
  const why = []
  if (ageH != null && ageH >= STALE_H) why.push(`last worked on ${fmtAge(ageH)} ago`)
  if (bytes != null && bytes >= BIG_BYTES) why.push(`its transcript is ${fmtBytes(bytes)}`)
  return { session: log.session, tool: t, cwd, cwdFrom: fromTranscript ? "transcript" : logged ? "log" : "workstream", ageH, bytes, summary: log.summary || "", freshHint: why }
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
