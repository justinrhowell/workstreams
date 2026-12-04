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

test("only a `ws log` the shell would run files a session; the same words in a search or a message don't", async () => {
  // Commands that mention the command without running it.
  for (const cmd of [
    'grep -rn "ws log alpha" docs/',
    'grep -rn "then run ws log alpha" docs/',
    "grep -n ws log alpha notes.md",
    'git commit -m "docs: say when to run ws log alpha"',
    'echo "next: ws log alpha"; ls',
    "cat > HOWTO.md <<EOF\nRun this when you stop:\nws log alpha \"what you did\"\nEOF",
    // Inline code that only looks like it opens a heredoc: the quoted script stays one word.
    "node -e 'const cmds = [\n  \"cat > f.md <<EOF\",\n  \"x; ws log alpha y\",\n]\nconsole.log(cmds)'",
    "python3 -c 'n = 3\nprint(1 << n)\nprint(\"then; ws log alpha\")'",
  ]) assert.deepEqual(cap.logCommandIds(cmd), [], cmd)
  // Commands that run it.
  for (const [cmd, ids] of [
    ['ws log alpha "Wired the export job."', ["alpha"]],
    ['cd /srv/site && ws log alpha "note" 2>&1 | tail -1', ["alpha"]],
    ['ws log "alpha" "note"', ["alpha"]],
    ['npm test; WS_ROOT=/data/ws ~/.local/bin/ws log alpha "note"', ["alpha"]],
    ["cat > notes.md <<EOF\nws log beta \"not this one\"\nEOF\nws log alpha \"after the heredoc\"", ["alpha"]],
    ["ws log alpha \"$(cat <<'EOF'\nThe note; it mentions ws log beta too.\nEOF\n)\"", ["alpha"]],
    ['for f in a b; do ws log alpha "$f"; done', ["alpha"]],
    // A shift in inline code is not a heredoc, so the real call after it still counts.
    ["node -e 'console.log(1 << n)'\nws log alpha \"after the script\"", ["alpha"]],
    ["cat <<EOF\nEOF\nws log alpha \"after an empty heredoc\"", ["alpha"]],
    ['ws log alpha "one" && ws log beta "two"', ["alpha", "beta"]],
  ]) assert.deepEqual(cap.logCommandIds(cmd), ids, cmd)

  // A session that only searched for the words goes to the inbox, not under alpha.
  const r = await end("s-grep-0001", await transcript("grep", [
    { name: "Bash", input: { command: 'grep -rn "then run ws log alpha" docs/ | head' } },
    { name: "Edit", input: { file_path: path.join(hub, "notes.md") } },
  ]))
  assert.equal(r.action, "inbox")
  assert.ok((await inboxSessions()).includes("s-grep-0001"))
  assert.ok(!(await logsOf("alpha")).some((l) => l.session === "s-grep-0001"))
})

test("a Codex command is read out of its JSON or JavaScript wrapping before it is checked", async () => {
  assert.deepEqual(cap.codexCommands(JSON.stringify({ cmd: 'ws log alpha "note"', workdir: "/srv/site" })), ['ws log alpha "note"'])
  assert.deepEqual(cap.codexCommands(JSON.stringify({ command: ["bash", "-lc", 'cd /srv/site && ws log alpha "note"'] })), ['cd /srv/site && ws log alpha "note"'])
  assert.deepEqual(cap.codexCommands(JSON.stringify({ command: ["ws", "log", "alpha", "note"] })), ["ws log alpha note"])
  const js = 'const r = await tools.exec_command({cmd:"rg \\"ws log beta\\" docs; ws log alpha \\"note\\"",max_output_tokens:200});\ntext(await tools.exec_command({"cmd":"ls"}))'
  assert.deepEqual(cap.codexCommands(js), ['rg "ws log beta" docs; ws log alpha "note"', "ls"])
  assert.deepEqual(cap.codexCommands('{"duration_ms":2000}'), [])
  // A patch is file content: a line of it that reads like a call was never run, whether the
  // patch is the whole input or a string inside JavaScript.
  const patch = '*** Begin Patch\n*** Add File: run.js\n+tools.exec_command({cmd:"ws log alpha \\"x\\""})\n*** End Patch'
  assert.deepEqual(cap.codexCommands(patch), [])
  assert.deepEqual(cap.codexCommands(`text(await tools.apply_patch(${JSON.stringify(patch)}));\ntext(await tools.exec_command({cmd:"ls"}))`), ["ls"])

  // End to end: one session ran it, the other only searched for it.
  const codex = async (name, input, callName = "exec") => {
    const file = path.join(tmp, `${name}.jsonl`)
    await fs.writeFile(file, jl(
      { timestamp: at(120_000), type: "session_meta", payload: { id: name } },
      { timestamp: at(110_000), payload: { type: "item_completed", item: { type: "UserMessage" } } },
      { timestamp: at(100_000), payload: { type: "custom_tool_call", name: "apply_patch", input: `*** Begin Patch\n*** Update File: ${path.join(hub, "notes.md")}\n@@\n+x\n*** End Patch` } },
      { timestamp: at(90_000), payload: { type: callName === "exec" ? "custom_tool_call" : "function_call", name: callName, [callName === "exec" ? "input" : "arguments"]: input } },
      { timestamp: at(60_000), payload: { type: "item_completed", item: { type: "UserMessage" } } },
    ))
    return file
  }
  const endCodex = (session, file) => cap.captureSession({ tool: "codex", session_id: session, transcript_path: file, cwd: hub })
  await store.appendLog("alpha", { summary: "Codex wired the import job.", via: "agent" })
  const ran = await endCodex("s-cx-ran-0001", await codex("cx-ran", 'text(await tools.exec_command({cmd:"ws log alpha \\"Codex wired the import job.\\"",max_output_tokens:200}));'))
  assert.equal(ran.ws, "alpha")
  const searched = await endCodex("s-cx-grep-0001", await codex("cx-grep", JSON.stringify({ cmd: 'rg -n "then run ws log alpha" docs' }), "exec_command"))
  assert.equal(searched.action, "inbox")
  const patched = await endCodex("s-cx-patch-0001", await codex("cx-patch", `text(await tools.apply_patch(${JSON.stringify(patch)}));`))
  assert.equal(patched.action, "inbox")
})

test("a session stays with the workstream it started in when that workstream is marked done before it ends", async () => {
  const dir = path.join(tmp, "launch")
  await fs.mkdir(dir, { recursive: true })
  await store.createWorkstream("launch", { title: "Launch", cwd: dir })
  const started = (session) => cap.startContext({ tool: "claude", session_id: session, cwd: dir })
  const edit = { name: "Edit", input: { file_path: path.join(dir, "index.html") } }

  // Started while the workstream was live; marked done (from the board, another session, or
  // this one) without a note; then the session ends.
  assert.match(await started("s-done-0001"), /belongs to workstream "launch"/)
  await store.updateWorkstream("launch", { status: "done" })
  const r = await end("s-done-0001", await transcript("done-mid", [edit]), dir)
  assert.equal(r.ws, "launch")
  assert.ok(!(await inboxSessions()).includes("s-done-0001"))

  // Resumed later and ended again: still the same workstream's session.
  await started("s-done-0001")
  const again = await end("s-done-0001", await transcript("done-mid", [edit, { name: "Edit", input: { file_path: path.join(dir, "about.html") } }]), dir)
  assert.equal(again.ws, "launch")

  // A session that starts after it was marked done is not claimed: it is told whose folder
  // this is, and goes to the inbox with that workstream named. One that started in it is let
  // go once the workstream is archived or moved to another folder.
  assert.match(await started("s-done-0002"), /This folder belongs to workstream "launch" \(Launch\), which is done, so this session is not filed under it by itself/)
  const after = await end("s-done-0002", await transcript("after-done", [edit]), dir)
  assert.equal(after.action, "inbox")
  assert.equal(after.suggestions[0], "launch")
  await store.updateWorkstream("launch", { status: "active" })
  await started("s-done-0003")
  await started("s-done-0004")
  await store.updateWorkstream("launch", { status: "archived" })
  assert.equal((await end("s-done-0003", await transcript("archived-mid", [edit]), dir)).action, "inbox")
  await store.updateWorkstream("launch", { status: "done", cwd: path.join(tmp, "moved") })
  assert.equal((await end("s-done-0004", await transcript("moved-mid", [edit]), dir)).action, "inbox")

  // The record is this machine's own: it sits with the queue (never synced), and writing it
  // is not a change that starts a sync.
  await store.updateWorkstream("launch", { status: "active", cwd: dir })
  store.clearDirty()
  await started("s-done-0005")
  assert.equal(store.isDirty(), false)
  assert.ok((await fs.readdir(path.join(process.env.WS_ROOT, "queue", "started"))).length > 0)
  assert.deepEqual(await (await import("../lib/summarize.mjs")).listQueue(), [])
  // A session id that isn't a plain name writes nothing anywhere.
  assert.match(await started("../../escape"), /belongs to workstream "launch"/)
  await assert.rejects(fs.access(path.join(process.env.WS_ROOT, "escape.json")))
  await assert.rejects(fs.access(path.join(process.env.WS_ROOT, "queue", "escape.json")))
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

test("a session's own note beats the folder it ran in; WS_ID beats both; an archived workstream is never linked by a note", async () => {
  // Started in proj's folder, but every note it logged went to alpha: it is alpha's session.
  await pause()
  await store.appendLog("alpha", { summary: "Logged elsewhere from proj.", via: "agent" })
  const r = await end("s-folder-0001", await transcript("folder", [mcpLog("alpha", "Logged elsewhere from proj.")]), proj)
  assert.equal(r.ws, "alpha")
  assert.equal(r.action, "adopted")
  assert.ok(!(await logsOf("proj")).some((l) => l.session === "s-folder-0001"), "no placeholder is left under the folder's workstream")
  // Notes to two workstreams say nothing: the folder decides, as before.
  await pause()
  await store.appendLog("alpha", { summary: "One note here.", via: "agent" })
  await store.appendLog("beta", { summary: "And one there.", via: "agent" })
  const two = await end("s-folder-0002", await transcript("folder2", [mcpLog("alpha", "One note here."), mcpLog("beta", "And one there.")]), proj)
  assert.equal(two.ws, "proj")
  // Reading another workstream, or adding an item to it, is not filing: the folder decides.
  const read = await end("s-folder-0003", await transcript("folder3", [{ name: "mcp__ws__ws_item_add", input: { id: "alpha", text: "Seen in passing" } }, { name: "Edit", input: { file_path: path.join(proj, "a.txt") } }]), proj)
  assert.equal(read.ws, "proj")
  // Started for a workstream (`ws go`, WS_ID): that one, whatever it logged and wherever it ran.
  await pause()
  await store.appendLog("alpha", { summary: "Logged to alpha from a beta session.", via: "agent" })
  const named = await cap.captureSession({ tool: "claude", session_id: "s-folder-0004", transcript_path: await transcript("folder4", [mcpLog("alpha", "Logged to alpha from a beta session.")]), cwd: proj, wsId: "beta" })
  assert.equal(named.ws, "beta")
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
