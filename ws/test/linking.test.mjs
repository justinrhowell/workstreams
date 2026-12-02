// How a session finds its workstream beyond the folder it ran in: by the workstream its own
// notes were logged to. Also: which note becomes the session's entry when it logged more than
// once, scripted runs inside a workstream's folder, what counts as a file a shell command
// wrote, and `ws inbox relink` for rows filed before any of this.
import { test, before } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { mkTmp } from "./tmp.mjs"

const tmp = await mkTmp("ws-link-")
process.env.WS_ROOT = path.join(tmp, "root")
process.env.WS_NO_SPAWN = "1"
const store = await import("../lib/store.mjs")
const cap = await import("../lib/capture.mjs")
const { compose } = await import("../lib/compose.mjs")

const BIN = fileURLToPath(new URL("../bin/ws.mjs", import.meta.url))
const hub = path.join(tmp, "hub") // a folder several projects are started from; no workstream claims it
const proj = path.join(tmp, "proj")
const at = (msAgo) => new Date(Date.now() - msAgo).toISOString()
const jl = (...rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n"
const pause = () => new Promise((r) => setTimeout(r, 1100)) // manual log names are per second

// A small interactive Claude transcript; `tools` are extra tool_use blocks.
async function transcript(name, tools = [], extra = {}) {
  const file = path.join(tmp, `${name}.jsonl`)
  await fs.writeFile(file, jl(
    { type: "ai-title", aiTitle: name, ...extra },
    { type: "user", timestamp: at(120_000), message: { content: "prompt 0" }, ...extra },
    { type: "assistant", timestamp: at(90_000), message: { content: tools.map((input) => ({ type: "tool_use", ...input })) }, ...extra },
    { type: "user", timestamp: at(60_000), message: { content: "prompt 1" }, ...extra },
  ))
  return file
}
const mcpLog = (id, summary) => ({ name: "mcp__ws__ws_log", input: { id, summary } })
const end = (session, file, cwd = hub) => cap.captureSession({ tool: "claude", session_id: session, transcript_path: file, cwd })
const logsOf = async (id) => (await store.getWorkstream(id)).logs
const inboxSessions = async () => (await cap.listInbox()).map((r) => r.session)

before(async () => {
  for (const d of [hub, proj]) await fs.mkdir(d, { recursive: true })
  await store.createWorkstream("alpha", { title: "Alpha", cwd: path.join(tmp, "elsewhere-a") })
  await store.createWorkstream("beta", { title: "Beta", cwd: path.join(tmp, "elsewhere-b") })
  await store.createWorkstream("proj", { title: "Proj", cwd: proj })
})

test("a session no folder claims is filed under the one workstream it logged its notes to", async () => {
  await store.appendLog("alpha", { summary: "Wired the export job.", via: "agent" })
  const r = await end("s-mcp-0001", await transcript("mcp", [mcpLog("alpha", "Wired the export job.")]))
  assert.equal(r.action, "adopted")
  assert.equal(r.ws, "alpha")
  const mine = (await logsOf("alpha")).find((l) => l.session === "s-mcp-0001")
  assert.equal(mine.summary, "Wired the export job.")
  assert.equal(mine.source, "manual+hook")
  assert.equal(mine.cwd, store.tildify(hub)) // filed with the folder it really ran in
  assert.ok(!(await inboxSessions()).includes("s-mcp-0001"))
})

test("`ws log <id>` run through the agent's shell counts the same way", async () => {
  await pause()
  await store.appendLog("beta", { summary: "Drafted the rate letter.", via: "agent" })
  const r = await end("s-cli-0001", await transcript("cli", [{ name: "Bash", input: { command: `cd /x && ws log beta "Drafted the rate letter." --tool claude` } }]))
  assert.equal(r.action, "adopted")
  assert.equal(r.ws, "beta")
})

test("notes logged to two workstreams, or only items added, still go to the inbox", async () => {
  await pause()
  await store.appendLog("alpha", { summary: "Two-way note A.", via: "agent" })
  await store.appendLog("beta", { summary: "Two-way note B.", via: "agent" })
  const two = await end("s-two-0001", await transcript("two", [mcpLog("alpha", "Two-way note A."), mcpLog("beta", "Two-way note B.")]))
  assert.equal(two.action, "inbox")
  // Adding an item to a workstream happens in passing; it doesn't say the session is that workstream's.
  const items = await end("s-item-0001", await transcript("items", [{ name: "mcp__ws__ws_item_add", input: { id: "alpha", text: "Follow up" } }, { name: "Bash", input: { command: "ls" } }, { name: "Bash", input: { command: "ls" } }]))
  assert.equal(items.action, "inbox")
  // A log call that names no real workstream is no evidence either.
  const ghost = await end("s-ghost-0001", await transcript("ghost", [mcpLog("no-such-ws", "x"), { name: "Bash", input: { command: "ls" } }, { name: "Bash", input: { command: "ls" } }]))
  assert.equal(ghost.action, "inbox")
})

test("the folder still decides first, and an archived workstream is never linked by a note", async () => {
  await pause()
  await store.appendLog("alpha", { summary: "Logged elsewhere from proj.", via: "agent" })
  const r = await end("s-folder-0001", await transcript("folder", [mcpLog("alpha", "Logged elsewhere from proj.")]), proj)
  assert.equal(r.ws, "proj")
  await store.createWorkstream("shelved", { title: "Shelved", cwd: path.join(tmp, "elsewhere-s") })
  await store.appendLog("shelved", { summary: "Note to a shelved one.", via: "agent" })
  await store.archiveWorkstream("shelved")
  const a = await end("s-arch-0001", await transcript("arch", [mcpLog("shelved", "Note to a shelved one."), { name: "Bash", input: { command: "ls" } }, { name: "Bash", input: { command: "ls" } }]))
  assert.equal(a.action, "inbox")
  // Done is not archived: a session that parks or finishes a workstream as its last act is still its session.
  await store.createWorkstream("wrapped", { title: "Wrapped", cwd: path.join(tmp, "elsewhere-w") })
  await store.appendLog("wrapped", { summary: "Finished and closed out.", via: "agent" })
  await store.updateWorkstream("wrapped", { status: "done" })
  const d = await end("s-done-0001", await transcript("done", [mcpLog("wrapped", "Finished and closed out.")]))
  assert.equal(d.ws, "wrapped")
})

test("a session that logged twice is filed under its newest note, and the resume prompt shows that one", async () => {
  await store.createWorkstream("twice", { title: "Twice", cwd: path.join(tmp, "twice") })
  await fs.mkdir(path.join(tmp, "twice"), { recursive: true })
  const first = "Built the sync and opened the pull request, which is not merged yet."
  const second = "Shipped the sync: the pull request is merged and all machines are updated."
  await store.appendLog("twice", { summary: first, via: "agent" })
  await pause()
  await store.appendLog("twice", { summary: second, via: "agent" })
  const file = await transcript("twice", [mcpLog("twice", first), mcpLog("twice", second)])
  const r = await end("s-twice-0001", file, path.join(tmp, "twice"))
  assert.equal(r.action, "adopted")
  let logs = await logsOf("twice")
  assert.deepEqual(logs.map((l) => l.summary), [first, second]) // oldest first: the newest note is last
  assert.equal(logs[1].user_turns, 2) // the newest carries the session's details
  assert.equal(logs[0].session, "s-twice-0001") // the older one is marked as this session's too
  assert.equal(logs[0].user_turns, undefined)
  assert.match((await compose("twice")).text, /Last session \([^)]*\): Shipped the sync/)
  // The session is resumed and ends again without a new note: nothing changes places.
  const again = await end("s-twice-0001", file, path.join(tmp, "twice"))
  assert.equal(again.action, "updated")
  logs = await logsOf("twice")
  assert.deepEqual(logs.map((l) => l.summary), [first, second])
  assert.match((await compose("twice")).text, /Last session \([^)]*\): Shipped the sync/)
})

test("two notes that start alike: each session still takes the one it wrote in full", async () => {
  await store.createWorkstream("alike", { title: "Alike", cwd: path.join(tmp, "alike") })
  await store.appendLog("alike", { summary: "Fixed the header", via: "agent" })
  await pause()
  await store.appendLog("alike", { summary: "Fixed the header and the footer", via: "agent" })
  // The longer note's session ends first: it must not also take the shorter note, which is
  // another session's (its text is a prefix of this call's).
  const b = await end("s-alike-b", await transcript("alike-b", [mcpLog("alike", "Fixed the header and the footer")]), path.join(tmp, "alike"))
  assert.equal(b.action, "adopted")
  const logs = await logsOf("alike")
  assert.equal(logs.find((l) => l.session === "s-alike-b").summary, "Fixed the header and the footer")
  assert.ok(logs.some((l) => !l.session && l.summary === "Fixed the header"))
})

test("a scripted run in a workstream's folder is logged only when it recorded something in ws", async () => {
  const sdk = { entrypoint: "sdk-cli" }
  const quiet = await transcript("scripted-quiet", [{ name: "Bash", input: { command: "npm test" } }, { name: "Edit", input: { file_path: path.join(proj, "a.js") } }], sdk)
  const r = await end("s-script-0001", quiet, proj)
  assert.equal(r.action, "skip")
  assert.equal(r.why, "non-interactive run that recorded nothing in ws")
  // One that logged its own notes is kept (and adopts them).
  await store.appendLog("proj", { summary: "Nightly export ran clean.", via: "agent" })
  const noted = await end("s-script-0002", await transcript("scripted-noted", [mcpLog("proj", "Nightly export ran clean.")], sdk), proj)
  assert.equal(noted.action, "adopted")
  // WS_CAPTURE=1 asks for a scripted run to be logged anyway.
  process.env.WS_CAPTURE = "1"
  try { assert.equal((await end("s-script-0003", quiet, proj)).action, "linked") } finally { delete process.env.WS_CAPTURE }
})

test("shell writes: redirects count; code and prose carried by the command don't", () => {
  const files = (cmd) => { const s = new Set(); cap.shellWrites(cmd, s); return [...s] }
  assert.deepEqual(files("echo hi > out.txt 2>&1 && cat out.txt >> log/all.txt | tee -a seen.txt"), ["out.txt", "log/all.txt", "seen.txt"])
  assert.deepEqual(files(`cat > "notes.md" <<'EOF'\n# details > summary\nif (count > 0) return\nEOF\necho done > flag`), ["notes.md", "flag"])
  assert.deepEqual(files("cat <<EOF > made.txt\nx > y\nEOF"), ["made.txt"])
  assert.deepEqual(files(`python3 -c "\nif n > 0:\n  print(n >= 1)\n" > result.txt`), ["result.txt"])
  assert.deepEqual(files(`node -e 'const ok = a > b\nconsole.log(ok)'`), [])
  assert.deepEqual(files("curl -s $URL > $OUT/page.html; test $n > 0; ls > *.tmp"), [])
  assert.deepEqual(files("awk '$3 >= 10' data.csv"), [])
  assert.deepEqual(files("cat <<< hello > here.txt"), ["here.txt"])
})

test("ws inbox relink files rows that logged to one workstream and leaves the rest", async () => {
  await store.createWorkstream("gamma", { title: "Gamma", cwd: path.join(tmp, "elsewhere-g") })
  // An inbox row as ws 0.2 wrote it: the session logged to gamma, but only folders were matched.
  const row = async (session, name, tools) => {
    const file = await transcript(name, tools)
    const t = await cap.readTranscript("claude", file, session)
    const meta = { session, tool: "claude", cwd: store.tildify(hub), title: name, started: t.started, ended: t.ended, user_turns: 2, tool_calls: tools.length, transcript: file }
    await fs.mkdir(cap.INBOX_DIR, { recursive: true })
    await store.writeFileAtomic(path.join(cap.INBOX_DIR, `2026-01-01_claude_${session}.md`), store.stringifyMd(`\n${name}\n`, meta))
  }
  await store.appendLog("gamma", { summary: "Relinked: built the importer.", via: "agent" })
  await row("s-relink-0001", "relink-me", [mcpLog("gamma", "Relinked: built the importer.")])
  await row("s-relink-0002", "no-note-left", [mcpLog("gamma", "This note was deleted since.")])
  await row("s-relink-0003", "no-log-call", [{ name: "Bash", input: { command: "ls" } }])

  const plan = await cap.relinkInbox({ dryRun: true })
  assert.deepEqual(plan.map((m) => [m.session, m.ws]), [["s-relink-0001", "gamma"]])
  assert.ok((await inboxSessions()).includes("s-relink-0001")) // a dry run changes nothing
  assert.ok((await logsOf("gamma")).every((l) => !l.session))

  const moved = await cap.relinkInbox()
  assert.deepEqual(moved.map((m) => m.session), ["s-relink-0001"])
  const left = await inboxSessions()
  assert.ok(!left.includes("s-relink-0001"))
  assert.ok(left.includes("s-relink-0002") && left.includes("s-relink-0003"))
  const logs = await logsOf("gamma")
  assert.equal(logs.length, 1) // the note was filled in place: no second, empty entry
  assert.equal(logs[0].session, "s-relink-0001")
  assert.equal(logs[0].summary, "Relinked: built the importer.")
  assert.equal(logs[0].title, "relink-me")

  // The CLI reports the same; with nothing left to move it says so.
  const cli = spawnSync(process.execPath, [BIN, "inbox", "relink", "--dry-run"], { encoding: "utf-8", env: process.env })
  assert.match(cli.stdout, /No inbox row logged its notes to exactly one workstream/)
})
