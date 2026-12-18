// `ws resume <id>`: reopen the workstream's last session as it was, in the folder it was last
// working in, and say when a fresh `ws go` would serve better. Also `ws go --resume`, which
// shares the lookup.
import { test } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { mkTmp } from "./tmp.mjs"

const tmp = await mkTmp("ws-resume-")
process.env.WS_ROOT = path.join(tmp, "root")
process.env.WS_NO_SPAWN = "1"
const store = await import("../lib/store.mjs")
const { lastCwd, lastSession, resumePlan, resumeArgv, BIG_BYTES } = await import("../lib/resume.mjs")

const BIN = fileURLToPath(new URL("../bin/ws.mjs", import.meta.url))
const bin = path.join(tmp, "bin"), seen = path.join(tmp, "launched.json")
const SAFE = { PATH: `${bin}:/usr/bin:/bin`, EDITOR: "false", VISUAL: "", WS_ID: "" }
const ws = (args, opts = {}) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf-8", input: "", ...opts, env: { ...process.env, ...SAFE, ...(opts.env || {}) } })
const launched = async () => JSON.parse(await fs.readFile(seen, "utf-8"))

await fs.mkdir(bin, { recursive: true })
for (const tool of ["claude", "codex", "gemini"]) {
  await fs.writeFile(path.join(bin, tool), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, "record.mjs")}" ${tool} "$@"\n`, { mode: 0o755 })
}
await fs.writeFile(path.join(bin, "record.mjs"), `import fs from "node:fs"
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ tool: process.argv[2], argv: process.argv.slice(3), cwd: process.cwd(), wsId: process.env.WS_ID ?? null }))`)

const home = path.join(tmp, "site"), started = path.join(tmp, "started here"), moved = path.join(tmp, "moved here")
for (const d of [home, started, moved]) await fs.mkdir(d, { recursive: true })
const tr = path.join(tmp, "s1.jsonl")
// The session started in one folder and was working in another when it was parked.
await fs.writeFile(tr, [
  JSON.stringify({ type: "user", cwd: started }),
  JSON.stringify({ type: "assistant", cwd: moved }),
  JSON.stringify({ type: "user", cwd: path.join(tmp, "gone") }), // since deleted: skipped
].join("\n") + "\n")

await store.createWorkstream("site", { title: "Site", cwd: home })
const hoursAgo = (h) => new Date(Date.now() - h * 36e5).toISOString()
await store.appendLog("site", { session: "11111111-aaaa", tool: "claude", transcript: tr, cwd: home, ended: hoursAgo(2), summary: "Shipped the hero. Then more." })
await store.createWorkstream("old", { title: "Old", cwd: home })
await store.appendLog("old", { session: "22222222-bbbb", tool: "claude", cwd: started, ended: hoursAgo(30), summary: "Old work." })
await store.appendLog("old", { session: "33333333-cccc", tool: "codex", cwd: started, ended: hoursAgo(40), summary: "Codex work." })
await store.createWorkstream("none", { title: "None", cwd: home })
await store.appendLog("none", { summary: "A note with no session." })

test("lastCwd takes the last folder in the transcript that still exists", async () => {
  assert.equal(await lastCwd(tr), moved)
  assert.equal(await lastCwd(path.join(tmp, "missing.jsonl")), null)
  assert.equal(await lastCwd(undefined), null)
})

test("lastSession picks the newest session, by tool when asked", async () => {
  const w = await store.getWorkstream("old")
  assert.equal(lastSession(w.logs).session, "22222222-bbbb")
  assert.equal(lastSession(w.logs, "codex").session, "33333333-cccc")
  assert.equal(lastSession(w.logs, "gemini"), null)
})

test("resumePlan: folder from transcript, then log, then workstream; hints past 12h or a big transcript", async () => {
  const a = await resumePlan(await store.getWorkstream("site"))
  assert.equal(a.cwd, moved)
  assert.equal(a.cwdFrom, "transcript")
  assert.deepEqual(a.freshHint, [])
  const b = await resumePlan(await store.getWorkstream("old"))
  assert.equal(b.cwd, started)
  assert.equal(b.cwdFrom, "log")
  assert.match(b.freshHint.join(), /30h ago/)
  assert.ok(BIG_BYTES >= 50 * 1024 * 1024)
  assert.equal(await resumePlan(await store.getWorkstream("none")), null)
})

test("resumeArgv adds no prompt", () => {
  assert.deepEqual(resumeArgv("claude", "x"), ["--resume", "x"])
  assert.deepEqual(resumeArgv("codex", "x"), ["resume", "x"])
  assert.deepEqual(resumeArgv("gemini", "x"), ["--resume", "x"])
})

test("ws resume launches the session in its last folder with WS_ID set", async () => {
  const r = ws(["resume", "site"])
  assert.equal(r.status, 0, r.stderr)
  const l = await launched()
  assert.deepEqual(l, { tool: "claude", argv: ["--resume", "11111111-aaaa"], cwd: await fs.realpath(moved), wsId: "site" })
  assert.match(r.stderr, /last: Shipped the hero\./)
  assert.doesNotMatch(r.stderr, /starts fresh/)
})

test("ws resume resumes an old session (no TTY: no question) and says a fresh start may be better", async () => {
  const r = ws(["resume", "old"])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual((await launched()).argv, ["--resume", "22222222-bbbb"])
  assert.match(r.stderr, /`ws go old` starts fresh/)
  const c = ws(["resume", "old", "--codex"])
  assert.equal(c.status, 0, c.stderr)
  assert.deepEqual(await launched(), { tool: "codex", argv: ["resume", "33333333-cccc"], cwd: await fs.realpath(started), wsId: "old" })
})

test("ws resume --print shows the command and launches nothing", async () => {
  await fs.rm(seen, { force: true })
  const r = ws(["resume", "site", "--print"])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), `cd '${moved}' && WS_ID=site claude --resume 11111111-aaaa`)
  await assert.rejects(fs.readFile(seen))
})

test("ws resume refuses a workstream with no session and unknown options", () => {
  const r = ws(["resume", "none"])
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /no logged session to resume.*ws go none/)
  const g = ws(["resume", "site", "--gemini"])
  assert.match(g.stderr, /no logged gemini session/)
  const bad = ws(["resume", "site", "--dry-run"])
  assert.match(bad.stderr, /unknown option --dry-run/)
})

test("ws go --resume starts a recent session in its last folder, and names ws resume for an old one", async () => {
  const addLine = path.join(tmp, "add-line.mjs")
  await fs.writeFile(addLine, `import fs from "node:fs"; const f = process.argv.at(-1); fs.writeFileSync(f, fs.readFileSync(f, "utf-8") + "Carry on.\\n")`)
  const EDIT = { env: { EDITOR: `"${process.execPath}" "${addLine}"` } }
  let r = ws(["go", "site", "--resume"], EDIT)
  assert.equal(r.status, 0, r.stderr)
  let l = await launched()
  assert.deepEqual(l.argv.slice(0, 3), ["--resume", "11111111-aaaa", "--"])
  assert.equal(l.cwd, await fs.realpath(moved))
  r = ws(["go", "old", "--resume"], EDIT)
  assert.equal(r.status, 0, r.stderr)
  l = await launched()
  assert.equal(l.argv[0], "-n")
  assert.equal(l.cwd, await fs.realpath(home))
  assert.match(r.stderr, /`ws resume old` reopens the one from 30h ago/)
})
