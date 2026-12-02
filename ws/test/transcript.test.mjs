// Reading transcripts: as a stream (no size limit), from where the tool keeps the file now
// (Codex compresses old sessions to .jsonl.zst and moves them to archived_sessions/), and
// never silently empty when the file is there but can't be read.
import { test } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import path from "node:path"
import zlib from "node:zlib"
import { mkTmp } from "./tmp.mjs"

const tmp = await mkTmp("ws-transcript-")
process.env.WS_ROOT = path.join(tmp, "root")
process.env.WS_NO_SPAWN = "1"
const store = await import("../lib/store.mjs")
const cap = await import("../lib/capture.mjs")
const sum = await import("../lib/summarize.mjs")
const { resolveTranscript, lineBatches } = await import("../lib/transcript.mjs")

const hasZstd = typeof zlib.zstdCompressSync === "function"
const jl = (...rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n"
const at = (msAgo) => new Date(Date.now() - msAgo).toISOString()
const claudeRows = (text = "Moved the header into its own component and ran the tests.") => [
  { type: "user", timestamp: at(120_000), message: { content: "Please split the header out. " + "x".repeat(250) } },
  { type: "assistant", timestamp: at(90_000), message: { content: [{ type: "text", text }, { type: "tool_use", name: "Edit", input: { file_path: "/srv/site/header.tsx" } }] } },
  { type: "user", timestamp: at(60_000), message: { content: "Thanks, now the footer." } },
]
const allLines = async (file) => { const out = []; for await (const b of lineBatches(file)) out.push(...b); return out }

test("a line longer than a chunk, with characters split across chunks, comes back whole", async () => {
  const big = "é漢字🙂".repeat(400_000) // about 4 MB of multi-byte text on one line
  const file = path.join(tmp, "long.jsonl")
  await fs.writeFile(file, jl({ n: 1 }, { big }, { n: 3 }) + '{"n":4}') // and no newline at the end
  const lines = await allLines(file)
  assert.deepEqual(lines.filter(Boolean).map((l) => Object.keys(JSON.parse(l))[0]), ["n", "big", "n", "n"])
  assert.equal(JSON.parse(lines[1]).big, big)
  assert.equal(JSON.parse(lines.filter(Boolean).at(-1)).n, 4)
})

test("a missing transcript reads as an empty session, without an error", async () => {
  const t = await cap.readTranscript("claude", path.join(tmp, "nope.jsonl"), "s-none")
  assert.equal(t.userTurns, 0)
  assert.equal(t.unreadable, undefined)
  assert.equal(await resolveTranscript(path.join(tmp, "nope.jsonl")), null)
  await assert.rejects(sum.digestTranscript("claude", path.join(tmp, "nope.jsonl")), { code: "ENOENT" })
})

test("a compressed transcript is read under the name it was recorded with", { skip: !hasZstd && "this Node has no zstd" }, async () => {
  const recorded = path.join(tmp, "s-zst.jsonl")
  await fs.writeFile(`${recorded}.zst`, zlib.zstdCompressSync(Buffer.from(jl(...claudeRows()))))
  assert.equal(await resolveTranscript(recorded), `${recorded}.zst`)
  const t = await cap.readTranscript("claude", recorded, "s-zst")
  assert.equal(t.userTurns, 2)
  assert.deepEqual(t.files, ["/srv/site/header.tsx"])
  assert.match(await sum.digestTranscript("claude", recorded), /ASSISTANT: Moved the header into its own component/)
})

test("a Codex session moved to archived_sessions is still found by path and by id", { skip: !hasZstd && "this Node has no zstd" }, async () => {
  const id = "01a1c6cb-e166-76b2-9778-2dd795fd1757"
  const name = `rollout-2026-11-10T13-50-17-${id}.jsonl`
  const recorded = path.join(process.env.CODEX_HOME, "sessions", "2026", "11", "10", name)
  const archived = path.join(process.env.CODEX_HOME, "archived_sessions", `${name}.zst`)
  await fs.mkdir(path.dirname(archived), { recursive: true })
  await fs.writeFile(archived, zlib.zstdCompressSync(Buffer.from(jl(
    { timestamp: at(120_000), type: "session_meta", payload: { id } },
    { timestamp: at(110_000), payload: { type: "item_completed", item: { type: "UserMessage" } } },
    { timestamp: at(100_000), payload: { type: "message", role: "assistant", content: [{ text: "Renamed the export job and reran it." }] } },
    { timestamp: at(60_000), payload: { type: "item_completed", item: { type: "UserMessage" } } },
  ))))
  assert.equal(await resolveTranscript(recorded), archived)
  assert.equal((await cap.readTranscript("codex", recorded, id)).userTurns, 2)
  assert.equal(await sum.findTranscript("codex", id), archived)
  assert.match(await sum.digestTranscript("codex", recorded), /ASSISTANT: Renamed the export job/)
})

test("a transcript that is there but damaged says so, keeps what it read, and doesn't hang", async () => {
  const bad = path.join(tmp, "s-bad.jsonl.zst")
  await fs.writeFile(bad, Buffer.from("this is not zstd data at all, just text ".repeat(50)))
  const t = await cap.readTranscript("claude", path.join(tmp, "s-bad.jsonl"), "s-bad")
  assert.match(t.unreadable, /s-bad\.jsonl\.zst: /)
  assert.equal(t.userTurns, 0)
  await assert.rejects(sum.digestTranscript("claude", path.join(tmp, "s-bad.jsonl")))

  // At session end the reason goes where hook problems go, and the session is still filed.
  const site = path.join(tmp, "site")
  await fs.mkdir(site, { recursive: true })
  await store.createWorkstream("site", { title: "Site", cwd: site })
  const r = await cap.captureSession({ tool: "claude", session_id: "s-bad-0001", transcript_path: path.join(tmp, "s-bad.jsonl"), cwd: site })
  assert.ok(r.action)
  assert.match(await fs.readFile(path.join(process.env.WS_ROOT, "hook-errors.log"), "utf-8"), /claude end: transcript not read in full: .*s-bad\.jsonl\.zst/)
})

test("without zstd in Node the zstd program is used, and without either the error says what to install", async () => {
  const file = path.join(tmp, "s-prog.jsonl.zst")
  await fs.writeFile(file, "stand-in for compressed bytes")
  await fs.writeFile(path.join(tmp, "plain.jsonl"), jl(...claudeRows("Read through the zstd program.")))
  // A stand-in `zstd` that prints the plain file, whatever it is asked to decompress.
  const bin = path.join(tmp, "bin")
  await fs.mkdir(bin)
  await fs.writeFile(path.join(bin, "zstd"), `#!/bin/sh\ncat "${path.join(tmp, "plain.jsonl")}"\n`, { mode: 0o755 })
  const viaProgram = async () => { const out = []; for await (const b of lineBatches(file, { nativeZstd: false })) out.push(...b); return out }
  const saved = process.env.PATH
  try {
    process.env.PATH = `${bin}:/usr/bin:/bin`
    assert.match((await viaProgram()).join("\n"), /Read through the zstd program\./)
    // A zstd that fails (a damaged file) is an error, not an empty transcript.
    await fs.writeFile(path.join(bin, "zstd"), "#!/bin/sh\nexit 1\n", { mode: 0o755 })
    await assert.rejects(viaProgram(), /zstd could not read .*s-prog\.jsonl\.zst \(exit 1\)/)
    process.env.PATH = path.join(tmp, "empty")
    await assert.rejects(viaProgram(), /needs Node 22\.15 or later, or the zstd program on PATH/)
  } finally {
    process.env.PATH = saved
  }
})
