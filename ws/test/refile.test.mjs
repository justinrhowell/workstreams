// A session filed under the wrong workstream: `ws refile` moves it to the right one or back
// to the inbox, `ws refile --relink` does it for every session that logged its notes
// elsewhere, and the summarizer's off-topic verdict keeps such a session from closing or
// deciding anything in the workstream it landed in.
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { mkTmp } from "./tmp.mjs"

const tmp = await mkTmp("ws-refile-")
process.env.WS_ROOT = path.join(tmp, "root")
process.env.WS_NO_SPAWN = "1"
await fs.mkdir(process.env.WS_ROOT, { recursive: true })
await fs.writeFile(path.join(process.env.WS_ROOT, "config.json"), JSON.stringify({ sync: { machine: "test", auto: false, shares: [{ name: "team", match: ["team-*"] }] } }))
const store = await import("../lib/store.mjs")
const cap = await import("../lib/capture.mjs")
const sum = await import("../lib/summarize.mjs")
const { scoreRun, aggregate, checkFloors } = await import("../lib/eval.mjs")

const BIN = fileURLToPath(new URL("../bin/ws.mjs", import.meta.url))
const ws = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf-8", env: { ...process.env } })
const dir = (...p) => path.join(tmp, ...p)
const mk = async (id, cwd, fields = {}) => { await fs.mkdir(cwd, { recursive: true }); return store.createWorkstream(id, { title: `Title of ${id}`, cwd, ...fields }) }
const at = (msAgo) => new Date(Date.now() - msAgo).toISOString()
const pause = () => new Promise((r) => setTimeout(r, 1100)) // manual log names are per second
async function transcript(name, tools = []) {
  const file = path.join(tmp, `${name}.jsonl`)
  await fs.writeFile(file, [
    { type: "ai-title", aiTitle: name },
    { type: "user", timestamp: at(120_000), message: { content: "prompt 0" } },
    { type: "assistant", timestamp: at(90_000), message: { content: tools.map((input) => ({ type: "tool_use", ...input })) } },
    { type: "user", timestamp: at(60_000), message: { content: "prompt 1" } },
  ].map((r) => JSON.stringify(r)).join("\n") + "\n")
  return file
}
const edit = (cwd) => ({ name: "Edit", input: { file_path: path.join(cwd, "index.html") } })
const mcpLog = (id, summary) => ({ name: "mcp__ws__ws_log", input: { id, summary } })
const logsOf = async (id) => (await store.getWorkstream(id)).logs
const sessionsOf = async (id) => (await logsOf(id)).map((l) => l.session).filter(Boolean)
const inboxSessions = async () => (await cap.listInbox()).map((r) => r.session)
// A session filed under `portal` whatever it logged: how ws 0.6 and earlier filed a session
// started in a folder that contains other projects.
// (0.6 did not record how a session was filed, so the mark this version writes is taken out.)
const misfile = async (session, tools) => {
  const r = await cap.captureSession({ tool: "claude", session_id: session, transcript_path: await transcript(session, tools), cwd: dir("projects"), wsId: "portal" })
  if (r.file) await fs.writeFile(r.file, (await fs.readFile(r.file, "utf-8")).replace(/^filed_by: .*\n/m, ""))
  return r
}
const draftFor = (id, session, extra = {}) => store.stringifyMd("\nDrafted from the wrong side.\n", { ws: id, session, tool: "claude", model: "m", created: "2026-01-01T00:00:00.000Z", close: [], add: [], unverified: [], decide: [], ...extra })

await mk("portal", dir("projects"))
await mk("site", dir("elsewhere", "site"))
await mk("books", dir("elsewhere", "books"))
await mk("team-wiki", dir("elsewhere", "wiki"))

test("refile to the workstream the session logged to: its own note there becomes its entry", async () => {
  await store.appendLog("site", { summary: "Rebuilt the home page as one page.", via: "agent" })
  const filed = await misfile("s-refile-0001", [mcpLog("site", "Rebuilt the home page as one page.")])
  assert.equal(filed.ws, "portal")
  assert.equal(filed.action, "linked")
  // What would happen, first: nothing changes.
  const dry = await cap.refileSession("s-refile-0001", "site", { dryRun: true })
  assert.equal(dry.action, "adopted")
  assert.equal(dry.applied, false)
  assert.ok((await sessionsOf("portal")).includes("s-refile-0001"))

  const r = await cap.refileSession("s-refile-0001", "site")
  assert.deepEqual([r.from, r.to, r.action], ["portal", "site", "adopted"])
  assert.ok(!(await sessionsOf("portal")).includes("s-refile-0001"))
  const mine = (await logsOf("site")).filter((l) => l.session === "s-refile-0001")
  assert.equal(mine.length, 1)
  assert.equal(mine[0].summary, "Rebuilt the home page as one page.")
  assert.equal(mine[0].source, "manual+hook")
  assert.equal(mine[0].cwd, store.tildify(dir("projects"))) // the folder it really ran in
  await assert.rejects(cap.refileSession("s-refile-0001", "site"), /already filed under site/)
})

test("refile a session with no note of its own: its log moves over, marked; its draft against the wrong items is dropped and shown", async () => {
  await misfile("s-refile-0002", [edit(dir("projects", "invoices"))])
  const tag = store.sessionTag("s-refile-0002")
  await fs.mkdir(store.proposalsDir("portal"), { recursive: true })
  const draft = path.join(store.proposalsDir("portal"), `${tag}.md`)
  await fs.writeFile(draft, draftFor("portal", "s-refile-0002", { add: [{ text: "Send the November invoice", waiting: null }], unverified: [{ id: "P-1", evidence: "x", failed: "quote is about something else" }] }))

  const r = await cap.refileSession("s-refile-0002", "books")
  assert.equal(r.action, "moved")
  assert.equal(r.queued, false) // no model is set up here
  assert.deepEqual(r.draft, { summary: "Drafted from the wrong side.", close: ["P-1"], add: ["Send the November invoice"], decide: [] })
  await assert.rejects(fs.access(draft))
  assert.ok(!(await sessionsOf("portal")).includes("s-refile-0002"))
  const mine = (await logsOf("books")).find((l) => l.session === "s-refile-0002")
  assert.equal(mine.refiled_from, "portal")
  assert.match(mine.summary, /^\(auto\) /)
  assert.equal(path.basename(mine.file), `${store.today()}_${tag}.md`)

  // A refile that stopped between copying and removing left the log in both workstreams.
  // Running it again (--from says which is the original) removes the original and copies nothing twice.
  await fs.copyFile(mine.file, path.join(store.wsDir("portal"), "log", path.basename(mine.file)))
  await assert.rejects(cap.refileSession("s-refile-0002", "books"), /matches 2 filed sessions/)
  const again = await cap.refileSession("s-refile-0002", "books", { from: "portal" })
  assert.equal(again.action, "moved")
  assert.equal(again.file, mine.file)
  assert.equal((await logsOf("books")).filter((l) => l.session === "s-refile-0002").length, 1)
  assert.ok(!(await sessionsOf("portal")).includes("s-refile-0002"))
})

test("refile to the inbox: a row again, with suggestions that leave out where it came from", async () => {
  await misfile("s-refile-0003", [edit(dir("elsewhere", "site"))])
  const r = await cap.refileSession("s-refile-0003", "inbox")
  assert.equal(r.action, "inbox")
  assert.ok((await inboxSessions()).includes("s-refile-0003"))
  assert.ok(!(await sessionsOf("portal")).includes("s-refile-0003"))
  const row = (await cap.listInbox()).find((x) => x.session === "s-refile-0003")
  assert.ok(row.suggestions.includes("site")) // it touched a file in site's folder
  assert.ok(!row.suggestions.includes("portal"))
  // From there it is assigned like any inbox row.
  await cap.assignInbox(row, "site")
  assert.ok((await sessionsOf("site")).includes("s-refile-0003"))
})

test("refused: no such session, an ambiguous id, an archived target, an interrupted accept, and across a share's edge", async () => {
  await misfile("s-refile-0004", [edit(dir("projects"))])
  await assert.rejects(cap.refileSession("s-re", "site"), /at least its first 6 characters/)
  await assert.rejects(cap.refileSession("s-nothing-here", "site"), /No session "s-nothing-here" is filed under any workstream/)
  await assert.rejects(cap.refileSession("s-refile-000", "site"), /matches \d+ filed sessions .* Give more of the id, or --from <id>/)
  await assert.rejects(cap.refileSession("s-refile-0004", "no-such"), /No workstream "no-such"/)
  // Where a log is filed decides which machines get it.
  await assert.rejects(cap.refileSession("s-refile-0004", "team-wiki"), /portal is in the main data folder and team-wiki in the "team" share, which sync to different places.*--across-shares/s)
  assert.ok((await sessionsOf("portal")).includes("s-refile-0004"))
  const accepting = path.join(store.proposalsDir("portal"), `${store.sessionTag("s-refile-0004")}.md.accepting`)
  await fs.writeFile(accepting, draftFor("portal", "s-refile-0004"))
  await assert.rejects(cap.refileSession("s-refile-0004", "site"), /an accept that was interrupted/)
  await fs.rm(accepting)
  assert.equal((await cap.refileSession("s-refile-0004", "team-wiki", { acrossShares: true })).action, "moved")
  assert.ok((await sessionsOf("team-wiki")).includes("s-refile-0004"))
})

test("ws refile --relink: every session filed by its folder that logged to one other workstream; the CLI shows what it would do first", async () => {
  await pause()
  await store.appendLog("books", { summary: "Reconciled the October statements.", via: "agent" })
  await misfile("s-relink-0001", [mcpLog("books", "Reconciled the October statements.")])
  // Logged to a share from the main folder: left where it is.
  await pause()
  await store.appendLog("team-wiki", { summary: "Added the onboarding page.", via: "agent" })
  await misfile("s-relink-0002", [mcpLog("team-wiki", "Added the onboarding page.")])
  // No note anywhere: nothing says where it belongs.
  await misfile("s-relink-0003", [edit(dir("projects"))])

  const dry = ws("refile", "--relink", "--dry-run")
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /would refile s-relink-0001 "s-relink-0001": portal → books \*\n {2}its own note there becomes its entry/)
  assert.doesNotMatch(dry.stdout, /s-relink-0002|s-relink-0003/)
  assert.ok((await sessionsOf("portal")).includes("s-relink-0001"))

  // These logs are as 0.6 wrote them (no record of how they were filed): listed, and left alone unless asked for.
  assert.match(dry.stdout, /0 session\(s\) would move[\s\S]*\* 1 would stay where it is: filed before ws 0\.7, which didn't record how/)
  const cautious = await cap.relinkFiled()
  assert.deepEqual(cautious.map((m) => [m.session, m.held, m.applied]), [["s-relink-0001", true, false]])
  assert.ok((await sessionsOf("portal")).includes("s-relink-0001"))
  const moved = await cap.relinkFiled({ includeOlder: true })
  assert.deepEqual(moved.map((m) => [m.session, m.to, m.action]), [["s-relink-0001", "books", "adopted"]])
  // Moved by its note, not by a person's choice.
  assert.equal((await logsOf("books")).find((l) => l.session === "s-relink-0001").filed_by, "note")
  assert.ok((await sessionsOf("books")).includes("s-relink-0001"))
  assert.deepEqual((await sessionsOf("portal")).filter((s) => s.startsWith("s-relink")).sort(), ["s-relink-0002", "s-relink-0003"])
  assert.match(ws("refile", "--relink").stdout, /No session its folder filed logged its notes to one other workstream\./)

  // One session by hand, from the CLI.
  const one = ws("refile", "s-relink-0003", "site")
  assert.equal(one.status, 0, one.stderr)
  assert.match(one.stdout, /Refiled s-relink-0003 "s-relink-0003": portal → site\n {2}its log moves over/)
})

test("relink leaves alone what a person or WS_ID filed, and a hand filing stands when the session ends again", async () => {
  const end = (session, file, cwd, wsId) => cap.captureSession({ tool: "claude", session_id: session, transcript_path: file, cwd, wsId })
  const filedBy = async (id, session) => (await logsOf(id)).find((l) => l.session === session)?.filed_by
  await mk("depot", dir("depot"))
  await mk("yard", dir("yard"))
  await fs.mkdir(dir("loose"), { recursive: true })
  const noteTo = async (target, text) => { await pause(); await store.appendLog(target, { summary: text, via: "agent" }); return mcpLog(target, text) }

  // Filed by its folder, logged nowhere: recorded as such.
  await end("s-how-folder1", await transcript("how-folder", [edit(dir("depot"))]), dir("depot"))
  assert.equal(await filedBy("depot", "s-how-folder1"), "folder")
  // Filed by its own note.
  await end("s-how-note001", await transcript("how-note", [await noteTo("yard", "Swept the yard.")]), dir("depot"))
  assert.equal(await filedBy("yard", "s-how-note001"), "note")

  // Started for depot (WS_ID), logged its only note to yard: it stays depot's, and relink doesn't list it.
  const forDepot = await end("s-how-wsid001", await transcript("how-wsid", [await noteTo("yard", "Counted the pallets in the yard.")]), dir("loose"), "depot")
  assert.equal(forDepot.ws, "depot")
  assert.equal(await filedBy("depot", "s-how-wsid001"), "ws_id")

  // Assigned from the inbox by hand to depot, though it logged to an archived workstream... no: it logged nowhere usable.
  const row = await end("s-how-assign1", await transcript("how-assign", [edit(dir("loose"))]), dir("loose"))
  assert.equal(row.action, "inbox")
  await cap.assignInbox((await cap.listInbox()).find((x) => x.session === "s-how-assign1"), "depot")
  assert.equal(await filedBy("depot", "s-how-assign1"), "assigned")

  // Refiled by hand to depot, away from the workstream it logged to.
  await end("s-how-hand001", await transcript("how-hand", [await noteTo("yard", "Fixed the yard gate.")]), dir("depot"))
  assert.ok((await sessionsOf("yard")).includes("s-how-hand001"))
  await cap.refileSession("s-how-hand001", "depot", { from: "yard" })
  assert.equal(await filedBy("depot", "s-how-hand001"), "refiled")

  const listed = (await cap.relinkFiled({ dryRun: true })).map((m) => m.session)
  for (const s of ["s-how-wsid001", "s-how-assign1", "s-how-hand001", "s-how-folder1"]) assert.ok(!listed.includes(s), s)

  // The hand-filed session is resumed and ends again in yard's folder, its note to yard still in
  // the transcript: it stays in depot, where the person put it, and gets no second entry.
  const again = await end("s-how-hand001", await transcript("how-hand", [mcpLog("yard", "Fixed the yard gate."), edit(dir("yard"))]), dir("yard"))
  assert.equal(again.ws, "depot")
  assert.ok(!(await sessionsOf("yard")).includes("s-how-hand001"))
  assert.equal((await logsOf("depot")).filter((l) => l.session === "s-how-hand001").length, 1)
  assert.equal(await filedBy("depot", "s-how-hand001"), "refiled")
  // Likewise the assigned one, resumed in a folder nobody claims: not back to the inbox.
  assert.equal((await end("s-how-assign1", await transcript("how-assign", [edit(dir("loose")), edit(dir("loose", "b"))]), dir("loose"))).ws, "depot")

  // A log from before 0.7 doesn't say how it was filed: relink lists it, marked.
  const old = (await logsOf("depot")).find((l) => l.session === "s-how-wsid001")
  await fs.writeFile(old.file, (await fs.readFile(old.file, "utf-8")).replace(/^filed_by: .*\n/m, ""))
  const unsure = (await cap.relinkFiled({ dryRun: true })).find((m) => m.session === "s-how-wsid001")
  assert.equal(unsure.to, "yard")
  assert.equal(unsure.unrecorded, true)
  assert.match(ws("refile", "--relink", "--dry-run").stdout, /would refile s-how-wsid001 "how-wsid": depot → yard \*\n[\s\S]*\* \d+ would stay where (it is|they are): filed before ws 0\.7, which didn't record how/)
})

test("a session with notes is not sent to the inbox; a refile that stopped partway copies no log twice and loses none", async () => {
  // A note written in portal by hand, adopted by the session: an inbox row has no place for it.
  await pause()
  await store.appendLog("portal", { summary: "Worked out the invoice totals by hand.", via: "agent" })
  await misfile("s-notes-0001", [mcpLog("portal", "Worked out the invoice totals by hand.")])
  assert.equal((await logsOf("portal")).find((l) => l.session === "s-notes-0001").summary, "Worked out the invoice totals by hand.")
  await assert.rejects(cap.refileSession("s-notes-0001", "inbox", { dryRun: true }), /has notes in portal, and an inbox row keeps none: they would be lost/)
  await assert.rejects(cap.refileSession("s-notes-0001", "inbox"), /they would be lost/)
  assert.ok((await sessionsOf("portal")).includes("s-notes-0001"))
  // To a workstream it goes with its notes.
  assert.equal((await cap.refileSession("s-notes-0001", "books")).action, "moved")
  assert.equal((await logsOf("books")).find((l) => l.session === "s-notes-0001").summary, "Worked out the invoice totals by hand.")

  // Two notes in one session; the refile stopped after copying the first. Run again: the
  // second is copied too, the first not twice, and only then are the originals removed.
  await pause()
  await store.appendLog("portal", { summary: "First note of two.", via: "agent" })
  await pause()
  await store.appendLog("portal", { summary: "Second note of two.", via: "agent" })
  await misfile("s-notes-0002", [mcpLog("portal", "First note of two."), mcpLog("portal", "Second note of two.")])
  const two = (await logsOf("portal")).filter((l) => l.session === "s-notes-0002")
  assert.equal(two.length, 2)
  const first = two[0]
  const raw = await fs.readFile(first.file, "utf-8")
  await fs.writeFile(path.join(store.wsDir("books"), "log", path.basename(first.file)), raw.replace(/^---\n/, "---\nfiled_by: refiled\nrefiled_from: portal\n"))
  const again = await cap.refileSession("s-notes-0002", "books", { from: "portal" })
  assert.equal(again.action, "moved")
  assert.deepEqual((await logsOf("books")).filter((l) => l.session === "s-notes-0002").map((l) => l.summary).sort(), ["First note of two.", "Second note of two."])
  assert.ok(!(await sessionsOf("portal")).includes("s-notes-0002"))
})

test("a session sent back to the inbox by hand stays there when it ends again", async () => {
  const file = await transcript("s-back-00001", [edit(dir("projects", "x"))])
  const end = () => cap.captureSession({ tool: "claude", session_id: "s-back-00001", transcript_path: file, cwd: dir("projects") })
  assert.equal((await end()).ws, "portal") // portal's folder takes it
  await cap.refileSession("s-back-00001", "inbox")
  const again = await end()
  assert.equal(again.action, "inbox")
  assert.ok(!(await sessionsOf("portal")).includes("s-back-00001"))
  const rows = (await cap.listInbox()).filter((r) => r.session === "s-back-00001")
  assert.equal(rows.length, 1)
  assert.equal(rows[0].refiled_from, "portal")
  assert.ok(!(rows[0].suggestions || []).includes("portal"))
  // Assigned from there, it is the person's filing like any other.
  await cap.assignInbox(rows[0], "site")
  assert.equal((await end()).ws, "site")
})

test("the off-topic verdict: nothing a misfiled session proposes to close or decide applies by itself", async () => {
  const open = [{ id: "PT-1", text: "Wire the approval emails to the portal" }]
  const digest = [
    "USER: please download the gallery photos and let us go with the bigger sizes from now on",
    "ASSISTANT: Wired the approval emails to the portal and confirmed delivery works end to end.",
  ].join("\n")
  const raw = (on_topic) => JSON.stringify({
    ...(on_topic === undefined ? {} : { on_topic }),
    summary: "Downloaded a photo gallery.",
    close: [{ id: "PT-1", quote: "Wired the approval emails to the portal and confirmed delivery works end to end.", why: "done" }],
    add: [{ text: "Back up the downloaded photos", waiting: null }],
    decide: [{ text: "Use the bigger sizes", why: "", rejected: [], quote: "let us go with the bigger sizes from now on" }],
  })
  // On topic (said or not): the close and the decision verify as before.
  for (const v of [true, undefined, "false", null]) {
    const p = sum.validateProposal(raw(v), open, digest)
    assert.deepEqual(p.close.map((c) => c.id), ["PT-1"])
    assert.equal(p.unverified.length, 0)
    assert.equal(p.decide[0].unverified, undefined)
    assert.equal("off_topic" in p, false)
  }
  // Off topic: the same close and decision are listed as unverified, with the reason.
  const off = sum.validateProposal(raw(false), open, digest)
  assert.equal(off.off_topic, true)
  assert.deepEqual(off.close, [])
  assert.deepEqual(off.unverified.map((u) => [u.id, u.failed]), [["PT-1", "the session looks like another workstream's work"]])
  assert.equal(off.decide[0].unverified, "the session looks like another workstream's work")
  assert.equal(off.add.length, 1) // the session's own follow-ups are still shown
  // An off-topic verdict with no summary still makes a draft (the label is the point); an
  // on-topic reply with none is still refused.
  assert.equal(sum.validateProposal(JSON.stringify({ on_topic: false, summary: " ", close: [], add: [] }), open, digest).summary, sum.OFF_TOPIC_SUMMARY)
  assert.throws(() => sum.validateProposal(JSON.stringify({ on_topic: true, summary: "", close: [], add: [] }), open, digest), /empty summary/)

  // The eval counts the verdict, and a wrong one can fail a run when a floor is set for it.
  const right = scoreRun({ expect: { close: [], off_topic: true } }, off)
  assert.equal(right.verdict, true)
  assert.deepEqual(right.fpVerified, [])
  const wrong = scoreRun({ expect: { close: ["PT-1"], off_topic: false } }, off)
  assert.equal(wrong.verdict, false)
  assert.equal("verdict" in scoreRun({ expect: { close: [] } }, off), false)
  const m = aggregate([right, wrong])
  assert.deepEqual([m.off_topic_right, m.off_topic_judged], [1, 2])
  assert.deepEqual(checkFloors(m, { verified_precision: 0, recall_any: 0, max_false_verified: 9 }), [])
  assert.match(checkFloors(m, { verified_precision: 0, recall_any: 0, max_false_verified: 9, off_topic_accuracy: 1 }).join(), /off-topic verdict right 1 of 2 < 1/)
  // A floor that no case can be judged against is not met.
  assert.match(checkFloors(aggregate([scoreRun({ expect: { close: [] } }, off)]), { verified_precision: 0, recall_any: 0, max_false_verified: 9, off_topic_accuracy: 1 }).join(), /no case says whether its session is off-topic/)
})

test("an off-topic draft in review: labelled, with where the session may belong, and `ws review move` refiles it", async () => {
  await misfile("s-review-0001", [edit(dir("elsewhere", "books"))])
  const tag = store.sessionTag("s-review-0001")
  const file = path.join(store.proposalsDir("portal"), `${tag}.md`)
  await fs.writeFile(file, draftFor("portal", "s-review-0001", { off_topic: true, log: `${store.today()}_${tag}.md`, add: [{ text: "File the quarterly return", waiting: null }] }))
  assert.equal((await sum.listProposals("portal")).find((p) => p.session === "s-review-0001").off_topic, true)
  // A draft whose flag isn't true or false is reported, not shown.
  const bad = path.join(store.proposalsDir("portal"), "bad-flag.md")
  await fs.writeFile(bad, draftFor("portal", "s-bad", { off_topic: "perhaps" }))
  const broken = []
  await sum.listProposals("portal", { broken })
  assert.match(broken.map((b) => b.error).join(), /off_topic must be true or false/)
  await fs.rm(bad)

  const list = ws("review")
  assert.equal(list.status, 0, list.stderr)
  const n = list.stdout.split("\n").find((l) => l.includes(tag)).trim().split(".")[0]
  assert.match(list.stdout, new RegExp(`off-topic: this session doesn't look like portal's work\\. Perhaps: books\\.  → ws review move ${n} <id\\|inbox>`))
  // --dry-run shows it and moves nothing.
  const dry = ws("review", "move", n, "books", "--dry-run")
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /would refile s-review-0001 "s-review-0001": portal → books/)
  await fs.access(file)
  assert.ok((await sessionsOf("portal")).includes("s-review-0001"))
  const moved = ws("review", "move", n, "books")
  assert.equal(moved.status, 0, moved.stderr)
  assert.match(moved.stdout, /Refiled s-review-0001 "s-review-0001": portal → books/)
  assert.match(moved.stdout, /its draft against that workstream's items was dropped: Drafted from the wrong side\.\n {4}follow-up it proposed: File the quarterly return/)
  await assert.rejects(fs.access(file))
  assert.ok((await sessionsOf("books")).includes("s-review-0001"))
  assert.ok(!(await sessionsOf("portal")).includes("s-review-0001"))
})

test("accepting an off-topic draft leaves its follow-ups out unless they are asked for", async () => {
  await misfile("s-accept-0001", [edit(dir("elsewhere", "books"))])
  const tag = store.sessionTag("s-accept-0001")
  await fs.writeFile(path.join(store.proposalsDir("portal"), `${tag}.md`), draftFor("portal", "s-accept-0001", { off_topic: true, log: `${store.today()}_${tag}.md`, add: [{ text: "Chase the supplier statement", waiting: null }] }))
  const n = ws("review").stdout.split("\n").find((l) => l.includes(tag)).trim().split(".")[0]
  const out = ws("review", "accept", n)
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /added none[\s\S]*Its 1 follow-up\(s\) were not added: the session looks like another workstream's work/)
  assert.equal((await store.readOpen("portal")).items.some((i) => i.text === "Chase the supplier statement"), false)
})

test("MCP: ws_review labels an off-topic draft, and ws_review_act moves the session only with the draft's fingerprint and a place to go", async () => {
  await misfile("s-mcp-00001", [edit(dir("elsewhere", "books"))])
  const tag = store.sessionTag("s-mcp-00001")
  const file = path.join(store.proposalsDir("portal"), `${tag}.md`)
  await fs.writeFile(file, draftFor("portal", "s-mcp-00001", { off_topic: true, log: `${store.today()}_${tag}.md`, add: [{ text: "Post the year-end entries", waiting: null }], unverified: [{ id: "P-1", evidence: "x", failed: "the session looks like another workstream's work" }] }))
  const client = new Client({ name: "test", version: "0" })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../mcp/server.mjs", import.meta.url))], env: { ...process.env } }))
  after(() => client.close())
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).content[0].text

  const shown = await call("ws_review", { id: "portal", session: tag })
  assert.match(shown, /off-topic: the summarizer judged that this session is not portal's work[^\n]* It may belong to: books\.[^\n]* ws_review_act with action "move" and to/)
  const fingerprint = /fingerprint: ([0-9a-f]{16})/.exec(shown)[1]
  const stillThere = async () => (await sessionsOf("portal")).includes("s-mcp-00001") && (await fs.access(file).then(() => true, () => false))

  // Not the draft that was shown, no destination, a destination that isn't one, another share: nothing moves.
  assert.match(await call("ws_review_act", { id: "portal", session: tag, fingerprint: "0".repeat(16), action: "move", to: "books" }), /This draft changed since it was shown/)
  assert.match(await call("ws_review_act", { id: "portal", session: tag, fingerprint, action: "move" }), /move needs `to`/)
  assert.match(await call("ws_review_act", { id: "portal", session: tag, fingerprint, action: "move", to: "../books" }), /move needs `to`/)
  assert.match(await call("ws_review_act", { id: "portal", session: tag, fingerprint, action: "move", to: "team-wiki" }), /sync to different places/)
  assert.ok(await stillThere())

  const moved = await call("ws_review_act", { id: "portal", session: tag, fingerprint, action: "move", to: "books" })
  assert.match(moved, new RegExp(`Refiled session ${tag}: portal → books\\.\\nIts log moved over\\.\\nThe draft against portal's items was dropped; nothing in it was applied\\. Follow-ups it proposed: Post the year-end entries`))
  assert.ok((await sessionsOf("books")).includes("s-mcp-00001"))
  assert.ok(!(await sessionsOf("portal")).includes("s-mcp-00001"))
  await assert.rejects(fs.access(file))
  assert.equal((await store.readOpen("portal")).items.some((i) => i.text === "Post the year-end entries"), false)
})
