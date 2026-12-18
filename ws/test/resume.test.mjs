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
const { lastCwd, lastSession, resumePlan, resumeArgv, launchDir, BIG_BYTES } = await import("../lib/resume.mjs")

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
].join("\n") + "\n")

await store.createWorkstream("site", { title: "Site", cwd: home })
const hoursAgo = (h) => new Date(Date.now() - h * 36e5).toISOString()
await store.appendLog("site", { session: "11111111-aaaa", tool: "claude", transcript: tr, cwd: home, ended: hoursAgo(2), summary: "Shipped the hero. Then more." })
// A transcript with no folder in it: the log's folder is used.
const plain = path.join(tmp, "plain.jsonl")
await fs.writeFile(plain, JSON.stringify({ type: "summary" }) + "\n")
await store.createWorkstream("old", { title: "Old", cwd: home })
await store.appendLog("old", { session: "22222222-bbbb", tool: "claude", transcript: plain, cwd: started, ended: hoursAgo(30), summary: "Old work." })
await store.appendLog("old", { session: "33333333-cccc", tool: "codex", transcript: plain, cwd: started, ended: hoursAgo(40), summary: "Codex work." })
await store.createWorkstream("none", { title: "None", cwd: home })
await store.appendLog("none", { summary: "A note with no session." })

test("lastCwd takes the last turn's folder, and only a turn's", async () => {
  assert.equal(await lastCwd(tr), moved)
  assert.equal(await lastCwd(path.join(tmp, "missing.jsonl")), null)
  assert.equal(await lastCwd(undefined), null)
  const t = async (name, lines) => { const f = path.join(tmp, name); await fs.writeFile(f, lines.join("\n") + "\n"); return lastCwd(f) }
  // A tool call's own cwd, last in the file, doesn't count.
  assert.equal(await t("tool.jsonl", [JSON.stringify({ type: "user", cwd: moved }), JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", input: { cwd: started } }] } })]), moved)
  // Codex: payload.cwd on turn_context; a command's cwd elsewhere doesn't count.
  assert.equal(await t("codex.jsonl", [JSON.stringify({ type: "session_meta", payload: { cwd: started } }), JSON.stringify({ type: "turn_context", payload: { cwd: moved } }), JSON.stringify({ type: "response_item", payload: { cwd: started } })]), moved)
  // The last turn's folder is gone: null (the caller uses the log's), not an earlier folder.
  assert.equal(await t("gone.jsonl", [JSON.stringify({ cwd: moved }), JSON.stringify({ cwd: path.join(tmp, "gone") })]), null)
  // A last record bigger than one read window, with multibyte text across the window's edge.
  assert.equal(await t("big.jsonl", [JSON.stringify({ cwd: started }), JSON.stringify({ type: "x", text: "é".repeat(400 * 1024) }), JSON.stringify({ cwd: moved, text: "ü".repeat(300 * 1024) })]), moved)
  // Compressed transcripts aren't read.
  const z = path.join(tmp, "s.jsonl.zst"); await fs.writeFile(z, "x")
  assert.equal(await lastCwd(z), null)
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

test("resumePlan: a subfolder of the workstream's folder resumes from the workstream's folder", async () => {
  const sub = path.join(home, "images", "boards"), sib = home + "-other"
  await fs.mkdir(sub, { recursive: true }); await fs.mkdir(sib, { recursive: true })
  const f = path.join(tmp, "sub.jsonl")
  await store.createWorkstream("subs", { title: "Subs", cwd: home })
  await store.appendLog("subs", { session: "44444444-dddd", tool: "claude", transcript: f, cwd: sub, ended: hoursAgo(1), summary: "x" })
  await fs.writeFile(f, JSON.stringify({ cwd: sub }) + "\n")
  assert.equal((await resumePlan(await store.getWorkstream("subs"))).cwd, home)
  // A folder whose name only starts with the workstream's is outside it.
  await fs.writeFile(f, JSON.stringify({ cwd: sib }) + "\n")
  assert.equal((await resumePlan(await store.getWorkstream("subs"))).cwd, sib)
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

test("launchDir walks up to the folder a Claude session was launched from", () => {
  const slug = (d) => d.replace(/[^A-Za-z0-9]/g, "-")
  const t = (launched) => `/Users/me/.claude/projects/${slug(launched)}/abc.jsonl`
  assert.equal(launchDir("/Users/me/Projects/Howell/images/boards", t("/Users/me/Projects/Howell")), "/Users/me/Projects/Howell")
  assert.equal(launchDir("/Users/me/Projects/Howell", t("/Users/me/Projects/Howell")), "/Users/me/Projects/Howell")
  // Resumed from an unrelated folder, or not a Claude transcript: no match.
  assert.equal(launchDir("/Users/me/elsewhere", t("/Users/me/Projects/Howell")), null)
  assert.equal(launchDir("/a/b", "/x/rollout-1.jsonl"), null)
  assert.equal(launchDir(null, t("/a")), null)
  // Projects-Howell and Projects/Howell share a slug: with the first folder known, only it matches.
  assert.equal(launchDir("/Users/me/Projects-Howell/app", t("/Users/me/Projects/Howell"), "/Users/me/Projects/Howell"), null)
  assert.equal(launchDir("/Users/me/Projects/Howell/app", t("/Users/me/Projects/Howell"), "/Users/me/Projects/Howell"), "/Users/me/Projects/Howell")
})

test("a session with no transcript on this machine is skipped, and named", async () => {
  await store.createWorkstream("away", { title: "Away", cwd: home })
  await store.appendLog("away", { session: "55555555-eeee", tool: "claude", transcript: tr, ended: hoursAgo(3), summary: "Here." })
  await store.appendLog("away", { session: "66666666-ffff", tool: "claude", transcript: path.join(tmp, "on-spark.jsonl"), host: "spark", ended: hoursAgo(1), summary: "There." })
  const p = await resumePlan(await store.getWorkstream("away"))
  assert.equal(p.session, "55555555-eeee")
  assert.equal(p.skipped.host, "spark")
  const r = ws(["resume", "away"])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stderr, /66666666 ran on spark .*no transcript here/)
  assert.deepEqual((await launched()).argv, ["--resume", "55555555-eeee"])
  // ws go --resume doesn't take the older one by itself.
  await store.createWorkstream("gone", { title: "Gone", cwd: home })
  await store.appendLog("gone", { session: "77777777-aaaa", tool: "claude", ended: hoursAgo(1), summary: "No transcript." })
  const g = ws(["resume", "gone"])
  assert.notEqual(g.status, 0)
  assert.match(g.stderr, /no transcript on this machine.*ws go gone/)
  assert.equal((await resumePlan(await store.getWorkstream("gone"))).session, null)
})

test("a note written mid-session (no transcript path) finds the transcript by session id", async () => {
  const launchedFrom = path.join(tmp, "launch")
  await fs.mkdir(path.join(launchedFrom, "deep"), { recursive: true })
  const proj = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", launchedFrom.replace(/[^A-Za-z0-9]/g, "-"))
  await fs.mkdir(proj, { recursive: true })
  await fs.writeFile(path.join(proj, "88888888-bbbb.jsonl"), JSON.stringify({ cwd: path.join(launchedFrom, "deep") }) + "\n")
  await store.createWorkstream("mid", { title: "Mid", cwd: home })
  await store.appendLog("mid", { session: "88888888-bbbb", tool: "claude", cwd: path.join(launchedFrom, "deep"), ended: hoursAgo(1), summary: "Parked mid-session." })
  const p = await resumePlan(await store.getWorkstream("mid"))
  assert.equal(p.session, "88888888-bbbb")
  assert.equal(p.cwd, launchedFrom) // the launch folder, not the subfolder the shell was in
})

test("Codex review r2: a session's older note with the path, Codex folders kept, counts in messages, compressed size", async () => {
  // F06: the newest note has no path; an older note of the same session does.
  await store.createWorkstream("r2a", { title: "R2a", cwd: home })
  await store.appendLog("r2a", { session: "99999999-1111", tool: "claude", transcript: tr, ended: hoursAgo(3), summary: "Early." })
  await store.appendLog("r2a", { session: "99999999-1111", tool: "claude", ended: hoursAgo(1), summary: "Parked later." })
  let p = await resumePlan(await store.getWorkstream("r2a"))
  assert.equal(p.session, "99999999-1111")
  assert.equal(p.skipped, null)
  assert.equal(p.summary, "Parked later.")
  // F04: a Codex session in a subfolder of the workstream keeps that subfolder.
  const sub = path.join(home, "pkg")
  await fs.mkdir(sub, { recursive: true })
  const cx = path.join(tmp, "cx.jsonl")
  await fs.writeFile(cx, JSON.stringify({ type: "turn_context", payload: { cwd: sub } }) + "\n")
  await store.createWorkstream("r2b", { title: "R2b", cwd: home })
  await store.appendLog("r2b", { session: "aaaaaaaa-2222", tool: "codex", transcript: cx, ended: hoursAgo(1), summary: "Codex." })
  assert.equal((await resumePlan(await store.getWorkstream("r2b"))).cwd, sub)
  // F05/F07/C1: two newer sessions elsewhere; the messages count them and don't contradict.
  await store.createWorkstream("r2c", { title: "R2c", cwd: home })
  await store.appendLog("r2c", { session: "bbbbbbbb-3333", tool: "claude", transcript: tr, ended: hoursAgo(3), summary: "Here." })
  for (const [s, h] of [["cccccccc-4444", 2], ["dddddddd-5555", 1]]) await store.appendLog("r2c", { session: s, tool: "claude", transcript: path.join(tmp, `${s}.jsonl`), host: "spark", ended: hoursAgo(h), summary: "There." })
  p = await resumePlan(await store.getWorkstream("r2c"))
  assert.equal(p.skipped.count, 2)
  const r = ws(["resume", "r2c", "--print"])
  assert.match(r.stderr, /The newest 2 sessions \(latest dddddddd ran on spark .*\) have no transcript here\. bbbbbbbb can be resumed/)
  const addLine = path.join(tmp, "add-line.mjs")
  const g = ws(["go", "r2c", "--resume"], { env: { EDITOR: `"${process.execPath}" "${addLine}"` } })
  assert.match(g.stderr, /newest claude session ran elsewhere .*starting fresh\. \(`ws resume r2c` offers the older one/)
  assert.doesNotMatch(g.stderr, /in the last 12h/)
  // C2: a compressed transcript's size isn't used for the size hint.
  const { transcriptBytes } = await import("../lib/resume.mjs")
  const z = path.join(tmp, "big.jsonl.zst"); await fs.writeFile(z, "x")
  assert.equal(transcriptBytes(z), null)
})

test("CodeRabbit on #52: --print only with resume, plural wording, a missing workstream folder", async () => {
  const g = ws(["go", "site", "--print"])
  assert.notEqual(g.status, 0)
  assert.match(g.stderr, /--print goes with `ws resume`/)
  await store.createWorkstream("many", { title: "Many", cwd: home })
  for (const s of ["e1", "e2"]) await store.appendLog("many", { session: `${s}eeeeee-0000`, tool: "claude", host: "spark", transcript: path.join(tmp, `${s}.jsonl`), ended: hoursAgo(1), summary: "x" })
  const r = ws(["resume", "many"])
  assert.match(r.stderr, /None of many's last 2 sessions \(newest .*\) has a transcript on this machine, so it can't/)
  // The workstream's folder is gone and nothing else names one: the current folder, not ENOENT.
  await store.createWorkstream("nohome", { title: "No home", cwd: path.join(tmp, "deleted") })
  await store.appendLog("nohome", { session: "f0f0f0f0-0000", tool: "claude", transcript: plain, ended: hoursAgo(1), summary: "x" })
  assert.equal((await resumePlan(await store.getWorkstream("nohome"))).cwd, process.cwd())
})
