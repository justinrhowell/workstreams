// Marks (next, idea), notes and short titles; drafts and inbox rows that lapse; `ws go` typed in
// a session; and MCP calls with guessed field names.
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { promises as fs, existsSync } from "node:fs"
import { spawnSync } from "node:child_process"
import path from "node:path"
import os from "node:os"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ws-next-")))
process.env.WS_ROOT = path.join(tmp, "root")
process.env.WS_NO_SPAWN = "1"
const store = await import("../lib/store.mjs")
const { compose } = await import("../lib/compose.mjs")
const { search } = await import("../lib/search.mjs")
const { waitingItems, markedItems } = await import("../lib/waiting.mjs")
const { mergeOpenText } = await import("../lib/merge.mjs")
const capture = await import("../lib/capture.mjs")
const summarize = await import("../lib/summarize.mjs")
const { fixToolInput } = await import("../lib/tool-input.mjs")
const { mergeHooks } = await import("../lib/setup.mjs")
const { validateConfig } = await import("../lib/config.mjs")

const BIN = fileURLToPath(new URL("../bin/ws.mjs", import.meta.url))
const ws = (args, { input, env } = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: "utf-8", input, env: { ...process.env, ...env } })
  return { code: r.status, out: r.stdout + r.stderr, stdout: r.stdout }
}
const site = path.join(tmp, "site")
for (const d of [site, path.join(tmp, "m"), path.join(tmp, "b")]) await fs.mkdir(d)
await store.createWorkstream("acme-site", { title: "Acme site", cwd: site, prefix: "AS" })
const LONG = `${"Publish the new pricing page. "}${"Dana checked the copy and wants the second table gone. ".repeat(6)}`.trim()

// ------------------------------------------------------------------ titles and notes
test("splitTitle: short text is untouched; a long one loses nothing", () => {
  assert.deepEqual(store.splitTitle("Fix the nav"), { title: "Fix the nav", rest: "" })
  const s = store.splitTitle(LONG)
  assert.ok(s.title.length <= store.TITLE_MAX)
  assert.equal(`${s.title} ${s.rest}`, LONG)
  const flat = "word ".repeat(80).trim()
  const f = store.splitTitle(flat)
  assert.ok(f.title.endsWith("…") && f.title.length <= store.TITLE_MAX)
  assert.equal(f.rest, flat)
  const one = "x".repeat(500)
  assert.ok(store.splitTitle(one).title.length <= store.TITLE_MAX)
  assert.equal(store.splitTitle(one).rest, one)
})

test("a long item is added as a title and a dated note; notes add up and are searchable", async () => {
  const i = await store.addItem("acme-site", LONG, { note: "Copy is in copy.md" })
  assert.ok(i.text.length <= store.TITLE_MAX)
  await store.editItem("acme-site", i.id, { note: "Table removed, waiting for zebrafish sign-off" })
  const back = (await store.readOpen("acme-site")).items.find((x) => x.id === i.id)
  assert.equal(back.text, i.text)
  assert.deepEqual(store.notesOf(back).map((n) => n.text.slice(0, 13)), [store.splitTitle(LONG).rest.slice(0, 13), "Copy is in co", "Table removed"])
  assert.equal(store.notesOf(back)[0].date, store.today())
  assert.equal((await search("zebrafish")).results[0].id, i.id)
})

test("rewording an item that was longer than a title keeps the old text as a note", async () => {
  const i = await store.addItem("acme-site", "placeholder")
  const file = path.join(store.wsDir("acme-site"), "open.md")
  await fs.writeFile(file, (await fs.readFile(file, "utf-8")).replace("placeholder", LONG)) // as an older ws wrote it
  const old = (await store.readOpen("acme-site")).items.find((x) => x.id === i.id)
  assert.equal(old.text, LONG, "reading never rewrites it")
  assert.ok(store.itemTitle(old).length <= store.TITLE_MAX + 2)
  assert.match(store.itemMore(old), /characters/)
  const e = await store.editItem("acme-site", i.id, { text: "Publish the pricing page" })
  assert.equal(e.text, "Publish the pricing page")
  assert.deepEqual(store.notesOf(e).map((n) => n.text), [`Earlier text: ${LONG}`])
  const short = await store.editItem("acme-site", i.id, { text: "Publish pricing" })
  assert.equal(store.notesOf(short).length, 1, "a short title that is reworded leaves no note")
})

// ------------------------------------------------------------------ next and ideas
test("marks: written as their own line, cleared on close, at most three next", async () => {
  await store.createWorkstream("marks", { title: "Marks", cwd: path.join(tmp, "m"), prefix: "MK" })
  for (const t of ["one", "two", "three", "four"]) await store.addItem("marks", t, { waiting: "Dana" })
  await store.markItems("marks", ["mk-1", "MK-2"], "next")
  await store.markItems("marks", ["MK-2"], "next") // again: still two
  await store.addItem("marks", "five", { mark: "next" })
  await assert.rejects(store.markItems("marks", ["MK-4"], "next"), /MK-1 \(one\).*MK-5/s)
  await assert.rejects(store.addItem("marks", "six", { mark: "next" }), /3 items marked next/)
  await assert.rejects(store.markItems("marks", ["MK-4"], "soon"), /mark must be/)
  await store.markItems("marks", ["MK-3"], "idea")
  assert.match(await fs.readFile(path.join(store.wsDir("marks"), "open.md"), "utf-8"), /MK-3 three @waiting:Dana\n {2}added: \S+\n {2}mark: idea/)
  await store.closeItem("marks", "MK-1", {})
  assert.deepEqual((await markedItems("next")).filter((i) => i.ws === "marks").map((i) => i.id), ["MK-2", "MK-5"])
  await assert.rejects(store.markItems("marks", ["MK-1"], "next"), /closed/)
  assert.equal((await store.readOpen("marks")).items.find((i) => i.id === "MK-1").mark, null)
})

test("an idea is kept and searchable, but is not open work anywhere", async () => {
  assert.ok(!(await waitingItems({ who: "Dana" }))[0].items.some((i) => i.id === "MK-3"))
  const prompt = (await compose("marks", {})).text
  assert.match(prompt, /Next \(marked by the user\):\n- MK-2 two[^\n]*\n- MK-5 five\n/)
  assert.match(prompt, /Still open:\n- MK-4 four/)
  assert.doesNotMatch(prompt, /MK-3/)
  assert.equal((await search("three")).results.find((r) => r.id === "MK-3").mark, "idea")
  assert.match(ws(["find", "three"]).out, /idea, not open work/)
  assert.match(ws(["ls"]).out, /marks/)
  await store.updateWorkstream("marks", { status: "done" })
  assert.deepEqual((await store.openLeft("marks")).open.map((i) => i.id), ["MK-2", "MK-4", "MK-5"])
  await store.updateWorkstream("marks", { status: "active" })
})

test("merge: both machines' notes stay, a mark changed on one side wins, also a removed one", () => {
  const file = (lines) => `# Open items: T\n<!-- next: 2 -->\n\n- [ ] T-1 first\n${lines.map((l) => `  ${l}\n`).join("")}`
  const base = file(["mark: next", "note: 2026-01-01 start"])
  const m = mergeOpenText(base, file(["note: 2026-01-01 start", "note: 2026-01-02 ours"]), file(["mark: next", "note: 2026-01-01 start", "note: 2026-01-02 theirs"])).text
  assert.doesNotMatch(m, /mark:/)
  for (const n of ["start", "ours", "theirs"]) assert.equal(m.split(`note: 2026-01-0${n === "start" ? 1 : 2} ${n}`).length, 2, n)
  assert.match(mergeOpenText(file([]), file([]), file(["mark: idea"])).text, /mark: idea/)
  // An older ws can leave both marks on an item: the first counts and the next write drops the other.
  assert.equal(store.parseOpen(file(["mark: next", "mark: idea"])).items[0].mark, "next")
})

test("CLI: next, ideas, item note/show/next/idea/open and the waiting limit", () => {
  assert.match(ws(["next"]).out, /marks.*\n {2}MK-2 +two/)
  assert.match(ws(["ideas", "marks"]).out, /MK-3 +three/)
  assert.match(ws(["item", "open", "marks", "MK-2", "MK-3"]).out, /MK-2 is a plain open item: two\nMK-3/)
  assert.match(ws(["item", "idea", "marks", "MK-3"]).out, /MK-3 marked idea: three/)
  assert.match(ws(["item", "note", "marks", "MK-4", "asked", "Dana"]).out, /Noted on MK-4: four/)
  assert.match(ws(["item", "show", "marks", "MK-4"]).out, new RegExp(`MK-4 four\\n.*waiting on Dana\\n.*\\n {2}${store.today()} asked Dana`))
  assert.match(ws(["item", "add", "marks", LONG, "--idea"]).out, /\(idea\): Publish[\s\S]*the rest is kept as a note/)
  assert.equal(ws(["item", "add", "marks", "x", "--idea", "--next"]).code, 1)
  const w = ws(["waiting", "Dana", "--limit", "1"]).out
  assert.match(w, /… 1 more/)
  assert.equal(JSON.parse(ws(["next", "marks", "--json"]).stdout).length, 1)
  assert.equal(ws(["next", "nope"]).code, 1)
})

// ------------------------------------------------------------------ drafts and inbox rows lapse
const draft = async (id, session, { created = "2026-01-01T00:00:00.000Z", summary = "Moved the site.", log = "(auto) no notes", data = {}, logData = {} } = {}) => {
  const name = `2026-01-01_${session}.md`
  await fs.mkdir(path.join(store.wsDir(id), "log"), { recursive: true })
  const logFile = path.join(store.wsDir(id), "log", name)
  await fs.writeFile(logFile, store.stringifyMd(`\n${log}\n`, { session, tool: "claude", ended: "2026-01-01T00:00:00.000Z", source: "hook", ...logData }))
  await fs.mkdir(store.proposalsDir(id), { recursive: true })
  const file = path.join(store.proposalsDir(id), `${store.sessionTag(session)}.md`)
  await fs.writeFile(file, store.stringifyMd(`\n${summary}\n`, { ws: id, session, tool: "claude", log: name, model: "m", created, close: [{ id: "MK-4", evidence: "done" }], add: [{ text: "Tell the walrus team", waiting: null }], unverified: [], decide: [], ...data }))
  return { file, logFile }
}

test("an old draft lapses: summary kept as unreviewed, nothing applied, never in a prompt", async () => {
  const old = await draft("marks", "aaaaaaaa-0000-4000-8000-000000000001", { summary: "Moved the site to the penguin host." })
  const fresh = await draft("marks", "aaaaaaaa-0000-4000-8000-000000000002", { created: new Date().toISOString() })
  const noted = await draft("marks", "aaaaaaaa-0000-4000-8000-000000000003", { log: "My own notes." })
  const off = await draft("marks", "aaaaaaaa-0000-4000-8000-000000000004", { summary: "Not this work.", data: { off_topic: true } })
  const before = await fs.readFile(old.logFile, "utf-8")
  assert.match(ws(["tidy", "--dry-run"]).out, /3 drafts over 14 days old would lapse/)
  assert.equal(await fs.readFile(old.logFile, "utf-8"), before, "--dry-run writes nothing")
  assert.deepEqual(await summarize.expireDrafts({ days: 0 }), [])
  assert.equal((await summarize.expireDrafts({ days: 14 })).filter((r) => r.kept).length, 1)
  assert.deepEqual([old, fresh, noted, off].map((d) => existsSync(d.file)), [false, true, false, false])
  const logs = await store.listLogs("marks")
  const by = (n) => logs.find((l) => l.session.endsWith(n))
  assert.equal(by("1").unreviewed_summary, "Moved the site to the penguin host.")
  assert.match(by("1").summary, /^\(auto\)/, "an older ws still sees no notes")
  assert.equal(by("1").source, "hook")
  assert.deepEqual(by("1").draft_expired, { close: ["MK-4"], add: ["Tell the walrus team"] })
  assert.equal(by("3").summary, "My own notes.")
  assert.equal(by("3").unreviewed_summary, undefined)
  assert.match(by("4").summary, /^\(auto\)/)
  const { items } = await store.readOpen("marks")
  assert.equal(items.find((i) => i.id === "MK-4").done, false)
  assert.ok(!items.some((i) => /walrus/.test(i.text)))
  assert.doesNotMatch((await compose("marks", {})).text, /penguin/)
  assert.ok((await search("walrus")).results.some((r) => r.kind === "log"), "what it proposed can still be found")
  assert.match(ws(["show", "marks"]).out, /not reviewed\).*penguin/)
})

test("what lapsing writes depends on the draft alone, and a synced machine keeps to its own sessions", async () => {
  const a = await draft("marks", "bbbbbbbb-0000-4000-8000-000000000001")
  const raw = [await fs.readFile(a.file, "utf-8"), await fs.readFile(a.logFile, "utf-8")]
  await summarize.expireDrafts({ days: 14 })
  const first = await fs.readFile(a.logFile, "utf-8")
  await fs.writeFile(a.file, raw[0]); await fs.writeFile(a.logFile, raw[1])
  await summarize.expireDrafts({ days: 20, now: Date.now() + 864e5 })
  assert.equal(await fs.readFile(a.logFile, "utf-8"), first)
})

test("inbox rows older than the limit leave the list, not the disk", async () => {
  const inbox = path.join(store.ROOT, "inbox")
  await fs.mkdir(inbox, { recursive: true })
  const row = (s, title, ended) => fs.writeFile(path.join(inbox, `${s}.md`), store.stringifyMd("\n", { session: s, tool: "claude", cwd: "/x", title, ended, files_touched: [] }))
  await row("old-session-1", "Ancient narwhal", "2026-01-01T00:00:00.000Z")
  await row("new-session-1", "Recent one", new Date().toISOString())
  assert.deepEqual((await capture.listInbox({ recent: true })).map((r) => r.title), ["Recent one"])
  assert.equal((await capture.listInbox()).length, 2)
  const out = ws(["inbox"]).out
  assert.ok(!/narwhal/.test(out) && /1 older session not listed/.test(out))
  assert.match(ws(["inbox", "--all"]).out, /narwhal/)
  assert.ok((await search("narwhal")).results.length)
  assert.match(ws(["inbox", "assign", "old-session", "marks"]).out, /Linked to marks/)
})

test("expireDays: 14 unless set, 0 turns it off, anything else is reported", () => {
  const days = (v) => validateConfig(v).config?.expireDays ?? validateConfig(v).expireDays
  assert.equal(days({}), 14)
  assert.equal(days({ expireDays: 0 }), 0)
  assert.equal(days({ expireDays: "soon" }), 14)
})

// ------------------------------------------------------------------ `ws go` typed in a session
const hook = (payload, event = "prompt", env) => ws(["hook", "claude", event], { input: JSON.stringify(payload), env })
test("the prompt hook answers only a whole `ws go <id>`", async () => {
  for (const prompt of ["fix the nav", "ws go", "run ws go acme-site please", "ws go acme-site --codex", "what does ws go acme-site do?", ""]) {
    const r = hook({ prompt, cwd: site, session_id: "s" })
    assert.deepEqual([r.code, r.out], [0, ""], prompt)
  }
  assert.equal(spawnSync(process.execPath, [BIN, "hook", "claude", "prompt"], { input: "not json", env: process.env }).status, 0)
  const r = hook({ prompt: " /ws go ACME-site\n", cwd: site, session_id: "cccccccc-0000-4000-8000-000000000001" })
  const o = JSON.parse(r.stdout).hookSpecificOutput
  assert.equal(o.hookEventName, "UserPromptSubmit")
  assert.match(o.additionalContext, /pick up workstream "acme-site"/)
  assert.match(o.additionalContext, /Still open:/)
  assert.doesNotMatch(o.additionalContext, /not this session's folder/)
  assert.match(await capture.promptContext({ prompt: "ws go acme-site", cwd: tmp, session_id: null }), /Its project folder is .*site/)
})

test("an unknown id names the close ones; a long prompt is fetched instead", async () => {
  assert.match(await capture.promptContext({ prompt: "ws go acme", cwd: tmp }), /no workstream with that id\. Close: acme-site/)
  await store.createWorkstream("big", { title: "Big", cwd: path.join(tmp, "b"), prefix: "BG" })
  for (let n = 0; n < 90; n++) await store.addItem("big", `${n} ${"something to do ".repeat(9)}`)
  const c = await capture.promptContext({ prompt: "ws go big", cwd: tmp })
  assert.ok(c.length < 2000)
  assert.match(c, /ws_compose with id "big"/)
})

test("a session where `ws go` was typed is filed there, whatever its folder says, also when resumed", async () => {
  const session = "dddddddd-0000-4000-8000-000000000001"
  const other = path.join(tmp, "other")
  await fs.mkdir(other, { recursive: true })
  await store.createWorkstream("other", { title: "Other", cwd: other, prefix: "OT" })
  const transcript = path.join(tmp, "t.jsonl")
  await fs.writeFile(transcript, [
    { type: "user", timestamp: "2099-01-01T10:00:00Z", entrypoint: "cli", message: { content: "ws go acme-site" } },
    { type: "assistant", timestamp: "2099-01-01T10:01:00Z", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: path.join(other, "a.css") } }] } },
    { type: "user", timestamp: "2099-01-01T10:02:00Z", message: { content: "and now the footer" } },
    { type: "user", timestamp: "2099-01-01T10:03:00Z", message: { content: "good" } },
  ].map((r) => JSON.stringify(r)).join("\n"))
  const ctx = { cwd: other, session_id: session, transcript_path: transcript }
  hook({ ...ctx }, "start")
  hook({ ...ctx, prompt: "ws go acme-site" })
  hook({ ...ctx }, "start") // resumed
  const e = hook({ ...ctx, reason: "exit" }, "end")
  assert.equal(e.code, 0, e.out)
  assert.ok((await store.listLogs("acme-site")).some((l) => l.session === session))
  assert.ok(!(await store.listLogs("other")).some((l) => l.session === session))
})

test("setup adds the prompt hook for Claude Code only", () => {
  const def = { wsPath: "/bin/ws", root: path.join(os.homedir(), ".local/share/ws") }
  assert.ok(mergeHooks({}, "claude", def).settings.hooks.UserPromptSubmit)
  assert.ok(!mergeHooks({}, "codex", def).settings.hooks.UserPromptSubmit)
})

// ------------------------------------------------------------------ guessed field names over MCP
test("fixToolInput: the calls that used to fail", () => {
  const f = fixToolInput
  assert.deepEqual(f("ws_show", { workstream: "acme" }), { id: "acme" })
  assert.deepEqual(f("ws_item_close", { workstream: "acme", id: "AS-4" }), { id: "acme", items: ["AS-4"] })
  assert.deepEqual(f("ws_item_close", { id: "acme", items: '["AS-4","AS-5"]' }), { id: "acme", items: ["AS-4", "AS-5"] })
  assert.deepEqual(f("ws_item_close", { id: "acme", item: "AS-4, AS-5" }), { id: "acme", items: ["AS-4", "AS-5"] })
  assert.deepEqual(f("ws_log", { slug: "acme", text: "Done.", tool: "claude-code" }), { id: "acme", summary: "Done.", tool: "claude" })
  assert.deepEqual(f("ws_decide", { id: "acme", decision: "Use A", rejected: "B" }), { id: "acme", text: "Use A", rejected: ["B"] })
  // A field given under its own name is never changed, and other tools keep their own fields.
  assert.deepEqual(f("ws_log", { id: "a", name: "b", summary: "s", text: "t" }), { id: "a", name: "b", summary: "s", text: "t" })
  assert.deepEqual(f("ws_library_get", { name: "x" }), { name: "x" })
  assert.deepEqual(f("ws_find", { ws: "x", query: "q" }), { ws: "x", query: "q" })
  assert.equal(f("ws_show", undefined), undefined)
})

const server = fileURLToPath(new URL("../mcp/server.mjs", import.meta.url))
const connect = async (cwd) => {
  const c = new Client({ name: "test", version: "0" })
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [server], cwd, env: { ...process.env } }))
  after(() => c.close())
  return async (name, args = {}) => { const r = await c.callTool({ name, arguments: args }); return { text: r.content.map((x) => x.text).join("\n"), isError: !!r.isError } }
}

test("MCP: guessed names work end to end, and an unclear call is still refused", async () => {
  const call = await connect(site)
  assert.match((await call("ws_show")).text, /^Acme site/, "no id: the workstream of this folder")
  assert.ok(!(await call("ws_log", { workstream: "other", text: "Checked the footer." })).isError)
  assert.ok((await call("ws_log", { id: "other" })).isError)
  const lost = await (await connect(tmp))("ws_show")
  assert.ok(lost.isError && /Pass id/.test(lost.text))
})

test("MCP: ws_show is short, items and full give the rest; next, mark, notes", async () => {
  const call = await connect(tmp)
  const long = (await store.readOpen("acme-site")).items[0]
  const short = (await call("ws_show", { id: "acme-site" })).text
  assert.match(short, new RegExp(`${long.id} .*\\[3 notes\\]`))
  assert.doesNotMatch(short, /zebrafish/)
  assert.match((await call("ws_show", { id: "acme-site", items: [long.id] })).text, /zebrafish/)
  assert.match((await call("ws_show", { id: "acme-site", full: true })).text, /zebrafish/)
  assert.ok((await call("ws_show", { id: "acme-site", items: ["AS-99"] })).isError)
  assert.match((await call("ws_item_mark", { id: "acme-site", items: [long.id], mark: "next" })).text, /marked next/)
  assert.match((await call("ws_next", { id: "acme-site" })).text, new RegExp(long.id))
  await call("ws_item_mark", { id: "acme-site", items: [long.id], mark: "none" })
  assert.match((await call("ws_next", { id: "acme-site" })).text, /Nothing is marked next\. \d+ open items/)
  assert.match((await call("ws_item_add", { id: "acme-site", text: "Maybe a dark theme", mark: "idea" })).text, /\(idea\)/)
  assert.match((await call("ws_next", { ideas: true })).text, /Maybe a dark theme/)
  assert.match((await call("ws_item_edit", { id: "acme-site", item: long.id, note: "Shipped the draft" })).text, /4 notes/)
  assert.ok((await call("ws_item_edit", { id: "acme-site", item: long.id })).isError)
  for (let n = 0; n < 20; n++) await store.addItem("big", `ask ${n}`, { waiting: "Lee" })
  assert.match((await call("ws_waiting", { who: "Lee" })).text, /Lee: 20 open[\s\S]*… 5 more/)
  assert.doesNotMatch((await call("ws_waiting", { who: "Lee", limit: 20 })).text, /more/)
})

// ------------------------------------------------------------------ from the review
test("resuming after a typed `ws go` announces that workstream, not the folder's", async () => {
  const cwd = path.join(tmp, "other"), session = "ffffffff-0000-4000-8000-000000000001"
  await capture.promptContext({ prompt: "ws go acme-site", cwd, session_id: session })
  assert.match(await capture.startContext({ cwd, session_id: session }), /pointed at \(ws go\) workstream "acme-site"/)
  assert.match(await capture.startContext({ cwd, session_id: "ffffffff-0000-4000-8000-000000000002" }), /belongs to workstream "other"/)
})

test("a session whose ws_log used a guessed name for the id is filed by it", async () => {
  const session = "77777777-0000-4000-8000-000000000003"
  const transcript = path.join(tmp, "g.jsonl")
  await fs.writeFile(transcript, [
    { type: "user", timestamp: "2099-01-01T10:00:00Z", entrypoint: "cli", message: { content: "fix it" } },
    { type: "assistant", timestamp: "2099-01-01T10:01:00Z", message: { content: [{ type: "tool_use", name: "mcp__ws__ws_log", input: { workstream: "acme-site", text: "Fixed." } }] } },
    { type: "user", timestamp: "2099-01-01T10:02:00Z", message: { content: "ok" } },
    { type: "user", timestamp: "2099-01-01T10:03:00Z", message: { content: "good" } },
  ].map((r) => JSON.stringify(r)).join("\n"))
  hook({ cwd: path.join(tmp, "other"), session_id: session, transcript_path: transcript, reason: "exit" }, "end")
  assert.ok((await store.listLogs("acme-site")).some((l) => l.session === session))
})

test("a lapsed summary gives way: to a newer lapsed draft, and when the session is refiled", async () => {
  const session = "99999999-0000-4000-8000-000000000001"
  const d = await draft("marks", session, { summary: "First guess." })
  await summarize.expireDrafts({ days: 14 })
  await fs.writeFile(d.file, store.stringifyMd("\nSecond guess.\n", { ws: "marks", session, tool: "claude", log: path.basename(d.logFile), model: "m", created: "2026-01-02T00:00:00.000Z", close: [], add: [], unverified: [], decide: [] }))
  await summarize.expireDrafts({ days: 14 })
  const find = async (id) => (await store.listLogs(id)).find((l) => l.session === session)
  assert.equal((await find("marks")).unreviewed_summary, "Second guess.")
  const r = ws(["refile", session, "acme-site"])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /lapsed draft left was dropped: Second guess/)
  const moved = await find("acme-site")
  assert.match(moved.summary, /^\(auto\)/)
  assert.deepEqual([moved.unreviewed_summary, moved.source, moved.summary_model], [undefined, "hook", undefined])
  const s2 = "88888888-0000-4000-8000-000000000002"
  await draft("marks", s2)
  await summarize.expireDrafts({ days: 14 })
  const r2 = ws(["refile", s2, "inbox"])
  assert.equal(r2.code, 0, r2.out)
})

test("moves and merges keep to three next items", async () => {
  const { moveItem, planItems } = await import("../lib/combine.mjs")
  for (const id of ["full", "more"]) {
    await store.createWorkstream(id, { title: id, cwd: path.join(tmp, "m"), prefix: id === "full" ? "FU" : "MO" })
    for (const n of [1, 2, 3]) await store.addItem(id, `${id} task ${n}`, { mark: "next" })
  }
  assert.equal((await moveItem("more", "MO-1", "full")).unmarked, true)
  assert.equal((await store.readOpen("full")).items.filter((i) => i.mark === "next").length, 3)
  const plan = planItems(await store.getWorkstream("more"), "FU", await store.readOpen("more"), await store.readOpen("full"))
  assert.equal(plan.state.items.filter((i) => !i.done && i.mark === "next").length, 3)
})

test("an item ID is never added as a new item, and edit refuses a mark it would ignore", () => {
  assert.equal(fixToolInput("ws_item_add", { id: "a", item: "AW-2", note: "n" }).text, undefined)
  const r = ws(["item", "edit", "marks", "MK-4", "--next"])
  assert.ok(r.code === 1 && /ws item next marks MK-4/.test(r.out), r.out)
})

test("notes written after a draft lapsed are what is shown", async () => {
  const session = "66666666-0000-4000-8000-000000000001"
  const d = await draft("big", session, { summary: "Guessed wombat." })
  await summarize.expireDrafts({ days: 14 })
  assert.match(ws(["show", "big"]).out, /not reviewed\).*wombat/)
  await fs.writeFile(d.logFile, (await fs.readFile(d.logFile, "utf-8")).replace("(auto) no notes", "What I really did."))
  const out = ws(["show", "big"]).out
  assert.match(out, /What I really did/)
  assert.doesNotMatch(out, /wombat/)
})

test("a refile after a typed `ws go` is the later word when the session resumes", async () => {
  const cwd = path.join(tmp, "other"), session = "77777777-0000-4000-8000-000000000003" // filed under acme-site above
  await capture.promptContext({ prompt: "ws go acme-site", cwd, session_id: session })
  assert.equal(ws(["refile", session, "big"]).code, 0)
  assert.doesNotMatch(await capture.startContext({ cwd, session_id: session }), /acme-site/)
})

test("typing `ws go` says where the session really is: filed by hand, or an archived target", async () => {
  const cwd = path.join(tmp, "other"), session = "77777777-0000-4000-8000-000000000003" // refiled to big above
  assert.match(await capture.promptContext({ prompt: "ws go acme-site", cwd, session_id: session }), /filed by hand \(big\) and stays there/)
  assert.doesNotMatch(await capture.startContext({ cwd, session_id: session }), /acme-site/)
  await store.createWorkstream("shelf", { title: "Shelf", cwd, prefix: "SH" })
  await store.archiveWorkstream("shelf")
  const c = await capture.promptContext({ prompt: "ws go shelf", cwd, session_id: "55555555-0000-4000-8000-000000000001" })
  assert.match(c, /not filed under it while it is archived/)
  assert.doesNotMatch(c, /now filed under it/)
})

test("a resumed session keeps its typed workstream past the monthly sweep", async () => {
  const session = "55555555-0000-4000-8000-000000000002", cwd = path.join(tmp, "other")
  await capture.promptContext({ prompt: "ws go acme-site", cwd, session_id: session })
  const dir = path.join(store.ROOT, "queue", "started")
  const file = path.join(dir, (await Promise.all((await fs.readdir(dir)).map(async (f) => [f, await fs.readFile(path.join(dir, f), "utf-8")]))).find(([, t]) => t.includes(session))[0])
  const old = new Date(Date.now() - 29 * 864e5)
  await fs.utimes(file, old, old)
  await capture.startContext({ cwd, session_id: session })
  assert.ok(Date.now() - (await fs.stat(file)).mtimeMs < 6e4)
})

test("long items that only start alike stay two tasks when moved", async () => {
  const start = "Publish the pricing page after the last check of the copy and figures. ".repeat(2).trim()
  await store.addItem("acme-site", `${start} ${"Then tell the wholesale customers about it by mail. ".repeat(3)}`)
  const b = await store.addItem("other", "Pricing", { note: "Started" }) // the long text comes later, after a note
  await store.editItem("other", b.id, { text: `${start} ${"Then remove the old shop pages and their redirects. ".repeat(3)}` })
  const { moveItem } = await import("../lib/combine.mjs")
  assert.equal((await moveItem("other", b.id, "acme-site")).joined, false)
})

test("sync: two machines marking three each settle on the same three", () => {
  const side = (w) => `# Open items: T\n<!-- next: 4 -->\n\n${[1, 2, 3].map((n) => `- [ ] T-${n} ${w} ${n}\n  mark: next\n`).join("")}`
  const { items } = store.parseOpen(mergeOpenText("# Open items: T\n<!-- next: 1 -->\n\n", side("ours"), side("theirs")).text)
  assert.equal(items.length, 6)
  assert.deepEqual(items.filter((i) => i.mark === "next").map((i) => i.id).sort(), ["T-1", "T-2", "T-3"])
})

test("a search hit that only a lapsed draft explains says so, and one unreadable log doesn't stop the rest", async () => {
  const hit = (await search("walrus")).results.find((r) => r.kind === "log")
  assert.equal(hit.unreviewed, true)
  assert.match(ws(["find", "walrus"]).out, /lapsed draft: not reviewed, not applied/)
  const bad = await draft("acme-site", "44444444-0000-4000-8000-000000000001")
  const good = await draft("other", "44444444-0000-4000-8000-000000000002")
  await fs.rm(bad.logFile); await fs.mkdir(bad.logFile)
  const out = await summarize.expireDrafts({ days: 14 })
  assert.ok(out.some((r) => r.error) && !existsSync(good.file) && existsSync(bad.file))
  await fs.rm(bad.logFile, { recursive: true })
  assert.equal(store.lapsedSummary({ summary: "", unreviewed_summary: "x" }), "x")
  assert.deepEqual(fixToolInput("ws_next", { workstream: "a" }), { id: "a" })
})

test("the same short task with different progress notes is still one task", async () => {
  await store.addItem("acme-site", "Check the footer links", { note: "Copy approved" })
  const b = await store.addItem("other", "Check the footer links", { note: "Waiting for deployment" })
  const { moveItem } = await import("../lib/combine.mjs")
  assert.equal((await moveItem("other", b.id, "acme-site")).joined, true)
})

test("sync: the same items stay next whichever side merges, also after a prefix change", () => {
  const base = "# Open items: T\n<!-- next: 3 -->\n\n- [ ] T-1 a\n  mark: next\n- [ ] T-2 b\n  mark: next\n"
  const side = (id) => `${base}- [ ] ${id} new\n  mark: next\n`.replace("next: 3 ", "next: 4 ")
  const marked = (x, y) => store.parseOpen(mergeOpenText(base, side(x), side(y)).text).items.filter((i) => i.mark === "next").map((i) => i.id).sort()
  assert.deepEqual(marked("T-3", "NEW-3"), marked("NEW-3", "T-3"))
  assert.equal(marked("T-3", "NEW-3").length, 3)
})

test("a session started with WS_ID and refiled by hand stays there after another `ws go`", async () => {
  const session = "77777777-0000-4000-8000-000000000003", cwd = path.join(tmp, "other")
  const said = await capture.promptContext({ prompt: "ws go acme-site", cwd, session_id: session })
  assert.match(said, /filed by hand \(big\)/)
  const transcript = path.join(tmp, "hand.jsonl"), at = new Date().toISOString()
  await fs.writeFile(transcript, [
    ...[1, 2, 3].map((n) => ({ type: "user", timestamp: at, sessionId: session, cwd, message: { role: "user", content: `Please look at part ${n} of the footer links` } })),
    { type: "assistant", timestamp: at, sessionId: session, cwd, message: { role: "assistant", content: [{ type: "tool_use", id: "e1", name: "Edit", input: { file_path: path.join(cwd, "a.txt") } }] } },
  ].map((l) => JSON.stringify(l)).join("\n") + "\n")
  const r = await capture.captureSession({ tool: "claude", session_id: session, cwd, transcript_path: transcript, reason: "exit", wsId: "other" })
  assert.equal(r.ws, "big", JSON.stringify(r))
  assert.ok(!(await store.getWorkstream("other")).logs.some((l) => l.session === session))
})
