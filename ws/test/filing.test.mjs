// Where a session is filed when folders overlap: a resting (parked or done) workstream keeps
// its own folder, a session's own notes beat the folder across one sync share only, and a
// folder that contains other workstreams' folders is pointed out when it is set. Also what
// `ws merge` says about folders, an empty brief and look-alike items.
import { test } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { mkTmp } from "./tmp.mjs"

const tmp = await mkTmp("ws-filing-")
process.env.WS_ROOT = path.join(tmp, "root")
process.env.WS_NO_SPAWN = "1"
// One share: ids starting "team-" live in their own repo folder and sync to other people.
await fs.mkdir(process.env.WS_ROOT, { recursive: true })
await fs.writeFile(path.join(process.env.WS_ROOT, "config.json"), JSON.stringify({ sync: { machine: "test", auto: false, shares: [{ name: "team", match: ["team-*"] }] } }))
const store = await import("../lib/store.mjs")
const cap = await import("../lib/capture.mjs")
const { planMerge, describeMerge } = await import("../lib/combine.mjs")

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
const end = (session, file, cwd) => cap.captureSession({ tool: "claude", session_id: session, transcript_path: file, cwd })
const start = (session, cwd) => cap.startContext({ tool: "claude", session_id: session, cwd })

test("a parked or done workstream keeps its folder: a session there is not handed to a live one further up", async () => {
  const studio = dir("studio"), site = dir("studio", "site"), other = dir("studio", "other")
  await mk("studio", studio)
  await mk("studio-site", site, { status: "parked" })
  await fs.mkdir(other, { recursive: true })

  // Told whose folder this is, and that neither workstream takes the session by itself.
  const note = await start("s-rest-0001", site)
  assert.match(note, /This folder belongs to workstream "studio-site" \(Title of studio-site\), which is parked/)
  assert.match(note, /nor under studio, whose folder contains this one/)
  assert.doesNotMatch(note, /Open items/)
  // It ends in the inbox, with the folder's owner named first.
  const r = await end("s-rest-0001", await transcript("rest1", [edit(site)]), site)
  assert.equal(r.action, "inbox")
  assert.equal(r.suggestions[0], "studio-site")
  assert.ok(!(await store.getWorkstream("studio")).logs.some((l) => l.session === "s-rest-0001"))

  // The live workstream still takes the rest of its folder.
  assert.equal((await end("s-rest-0002", await transcript("rest2", [edit(other)]), other)).ws, "studio")

  // Done rests the same way (and the inbox names it, though done workstreams are otherwise not suggested).
  await store.updateWorkstream("studio-site", { status: "done" })
  const d = await end("s-rest-0003", await transcript("rest3", [edit(site)]), site)
  assert.equal(d.action, "inbox")
  assert.equal(d.suggestions[0], "studio-site")

  // A session there that logs its notes to the resting workstream is that workstream's.
  await store.updateWorkstream("studio-site", { status: "parked" })
  await store.appendLog("studio-site", { summary: "Checked the redirects on the parked site.", via: "agent" })
  const logged = await end("s-rest-0004", await transcript("rest4", [mcpLog("studio-site", "Checked the redirects on the parked site.")]), site)
  assert.equal(logged.ws, "studio-site")
  assert.equal(logged.action, "adopted")

  // Archived holds nothing: the live workstream above takes the session, as it always did.
  await store.archiveWorkstream("studio-site")
  assert.equal((await end("s-rest-0005", await transcript("rest5", [edit(site)]), site)).ws, "studio")
  // And active again, it takes its own folder.
  await store.unarchiveWorkstream("studio-site")
  await store.updateWorkstream("studio-site", { status: "active" })
  assert.equal((await end("s-rest-0006", await transcript("rest6", [edit(site)]), site)).ws, "studio-site")

  // A resting workstream on the very same folder as a live one holds nothing back from it.
  await mk("studio-old", studio, { status: "parked" })
  assert.equal((await end("s-rest-0007", await transcript("rest7", [edit(other)]), other)).ws, "studio")
})

test("a note never moves a session from one sync share to another; inside one share it does", async () => {
  const docs = dir("team-docs"), api = dir("team-api"), solo = dir("solo"), solo2 = dir("solo2"), nowhere = dir("nowhere")
  await mk("team-docs", docs)
  await mk("team-api", api)
  await mk("solo", solo)
  await mk("solo-two", solo2)
  await fs.mkdir(nowhere, { recursive: true })
  assert.ok(store.wsDir("team-docs").includes(path.join("shares", "team")))
  const run = async (session, cwd, target) => {
    await pause()
    const summary = `Note for ${session}.`
    await store.appendLog(target, { summary, via: "agent" })
    return end(session, await transcript(session, [mcpLog(target, summary)]), cwd)
  }
  // Out of the share, and into it: the folder's workstream keeps the session.
  assert.equal((await run("s-share-0001", docs, "solo")).ws, "team-docs")
  assert.equal((await run("s-share-0002", solo, "team-docs")).ws, "solo")
  // Inside the share, and inside the main folder: the note decides.
  assert.equal((await run("s-share-0003", docs, "team-api")).ws, "team-api")
  assert.equal((await run("s-share-0004", solo, "solo-two")).ws, "solo-two")
  // A session no folder claims still goes where it logged, share or not (as before).
  assert.equal((await run("s-share-0005", nowhere, "team-docs")).ws, "team-docs")

  // A parked workstream that holds the folder takes no session, but the folder is still its
  // side of the line: a note must not carry the session into a share from there.
  await mk("solo-old", dir("solo", "old"), { status: "parked" })
  const held = await run("s-share-0006", dir("solo", "old"), "team-docs")
  assert.equal(held.action, "inbox")
  assert.equal(held.suggestions[0], "solo-old")
  assert.equal((await run("s-share-0007", dir("solo", "old"), "solo-two")).ws, "solo-two") // inside the main folder it does
  // Two workstreams of a share tied on one folder: neither takes the session, and a note
  // doesn't carry it out of their share either.
  await mk("team-api-two", api)
  const tied = await run("s-share-0009", api, "solo")
  assert.equal(tied.action, "inbox")
  assert.equal((await run("s-share-0010", api, "team-docs")).ws, "team-docs") // inside the share it does
  // A resting workstream in a share holds nothing: its sessions would leave the share for the
  // inbox, so the live workstream above keeps them, as before 0.7.
  await mk("team-docs-old", dir("team-docs", "old"), { status: "parked" })
  assert.equal((await end("s-share-0008", await transcript("s-share-0008", [edit(dir("team-docs", "old"))]), dir("team-docs", "old"))).ws, "team-docs")
})

test("ended without notes and filed by its folder, then resumed and logged elsewhere: it is in one workstream, not two", async () => {
  const hall = dir("hall"), shed = dir("shed")
  await mk("hall", hall)
  await mk("shed", shed)
  const sessionsOf = async (id) => (await store.getWorkstream(id)).logs.filter((l) => l.session).map((l) => l.session)
  // First end: no notes, so the folder files it.
  const first = await end("s-resume-0001", await transcript("s-resume-0001", [edit(hall)]), hall)
  assert.equal(first.ws, "hall")
  assert.equal((await store.getWorkstream("hall")).logs.find((l) => l.session === "s-resume-0001").filed_by, "folder")
  // Resumed, it logs to shed and ends again: shed's session now, and hall's placeholder is gone.
  await pause()
  await store.appendLog("shed", { summary: "Hung the tool rack.", via: "agent" })
  const second = await end("s-resume-0001", await transcript("s-resume-0001", [edit(hall), mcpLog("shed", "Hung the tool rack.")]), hall)
  assert.equal(second.ws, "shed")
  assert.deepEqual(await sessionsOf("hall"), [])
  assert.deepEqual(await sessionsOf("shed"), ["s-resume-0001"])

  // With a draft already written from the folder's entry, that entry stays for the person
  // (ws review move, ws refile --relink): a draft is not dropped where nobody sees it.
  await end("s-resume-0002", await transcript("s-resume-0002", [edit(hall)]), hall)
  const draft = path.join(store.proposalsDir("hall"), `${store.sessionTag("s-resume-0002")}.md`)
  await fs.mkdir(path.dirname(draft), { recursive: true })
  await fs.writeFile(draft, "---\nws: hall\nsession: s-resume-0002\n---\n\nA draft.\n")
  await pause()
  await store.appendLog("shed", { summary: "Oiled the hinges.", via: "agent" })
  assert.equal((await end("s-resume-0002", await transcript("s-resume-0002", [edit(hall), mcpLog("shed", "Oiled the hinges.")]), hall)).ws, "shed")
  assert.deepEqual(await sessionsOf("hall"), ["s-resume-0002"])
  await fs.access(draft)
  await fs.rm(draft)

  // Text someone added under the hook's line is theirs: that entry stays too.
  const third = await end("s-resume-0003", await transcript("s-resume-0003", [edit(hall)]), hall)
  await fs.appendFile(third.file, "\nRemember the spare key is with the neighbour.\n")
  await pause()
  await store.appendLog("shed", { summary: "Swept the floor.", via: "agent" })
  assert.equal((await end("s-resume-0003", await transcript("s-resume-0003", [edit(hall), mcpLog("shed", "Swept the floor.")]), hall)).ws, "shed")
  assert.ok((await sessionsOf("hall")).includes("s-resume-0003"))

  // Not across a sync share's edge: the folder was the share's when the session first ended
  // and is nobody's now, so the note files it, and the share's entry is left alone.
  const loft = dir("loft")
  await mk("team-loft", loft)
  await end("s-resume-0004", await transcript("s-resume-0004", [edit(loft)]), loft)
  await store.updateWorkstream("team-loft", { cwd: dir("loft-moved") })
  await pause()
  await store.appendLog("shed", { summary: "Fixed the latch.", via: "agent" })
  assert.equal((await end("s-resume-0004", await transcript("s-resume-0004", [edit(loft), mcpLog("shed", "Fixed the latch.")]), loft)).ws, "shed")
  assert.ok((await sessionsOf("team-loft")).includes("s-resume-0004"))

  // Started for a workstream (WS_ID), then ending again without it and without notes: still WS_ID's.
  const forHall = (extra) => cap.captureSession({ tool: "claude", session_id: "s-resume-0005", cwd: hall, ...extra })
  await forHall({ transcript_path: await transcript("s-resume-0005", [edit(hall)]), wsId: "hall" })
  await forHall({ transcript_path: await transcript("s-resume-0005", [edit(hall)]) })
  assert.equal((await store.getWorkstream("hall")).logs.find((l) => l.session === "s-resume-0005").filed_by, "ws_id")

  // Refiled by hand to shed, then ending once with WS_ID=shed: still a person's filing, so a
  // later end in hall's folder without WS_ID leaves it in shed and adds nothing to hall.
  const s6 = (extra) => cap.captureSession({ tool: "claude", session_id: "s-resume-0006", cwd: hall, ...extra })
  await s6({ transcript_path: await transcript("s-resume-0006", [edit(hall)]) })
  await cap.refileSession("s-resume-0006", "shed")
  await s6({ transcript_path: await transcript("s-resume-0006", [edit(hall)]), wsId: "shed" })
  assert.equal((await store.getWorkstream("shed")).logs.find((l) => l.session === "s-resume-0006").filed_by, "refiled")
  assert.equal((await s6({ transcript_path: await transcript("s-resume-0006", [edit(hall)]) })).ws, "shed")
  assert.ok(!(await sessionsOf("hall")).includes("s-resume-0006"))
})

test("a folder that contains other workstreams' folders is pointed out when it is set, and by doctor", async () => {
  await mk("acme", dir("clients", "acme"))
  await mk("bolt", dir("clients", "bolt"))
  const made = ws("new", "agency", "--title", "Agency", "--cwd", dir("clients"))
  assert.equal(made.status, 0, made.stderr)
  assert.match(made.stdout, /Note: .*clients contains 2 other workstreams' folders \(acme, bolt\)\. While agency is active or waiting, a session started anywhere under it/)
  assert.match(made.stdout, /ws set agency cwd=<folder>/)
  // A folder of its own: nothing to say.
  assert.doesNotMatch(ws("new", "cedar", "--title", "Cedar", "--cwd", dir("cedar")).stdout, /Note:/)
  // The same when a folder is changed later.
  await mk("yard-x", dir("yard", "x"))
  await mk("elm", dir("elm"))
  assert.match(ws("set", "elm", `cwd=${dir("yard")}`).stdout, /Updated elm: cwd\n\nNote: .*yard contains another workstream's folder \(yard-x\)/)
  // Onto a folder another live workstream already has: neither takes sessions by folder, so no note.
  assert.equal(ws("set", "cedar", `cwd=${dir("clients")}`).stdout, "Updated cedar: cwd\n")

  // Two live workstreams on one folder take no session by folder, so neither is warned about;
  // `ws doctor --overlap` lists the pair, and what the folder contains.
  let list = await store.listWorkstreams({ logs: false })
  assert.equal(cap.broadFolderNote(list, list.find((w) => w.id === "agency")), "")
  const over = JSON.parse(ws("doctor", "--overlap", "--json").stdout)
  assert.deepEqual(over.same_folder.find((x) => x.workstreams.includes("agency")).workstreams, ["agency", "cedar"])
  assert.deepEqual(over.folder_contains.find((x) => x.id === "agency").contains, ["acme", "bolt"])

  // Once one of the pair rests, the other gathers sessions again, and doctor says so without failing.
  await store.updateWorkstream("cedar", { status: "parked" })
  const doc = ws("doctor", "agency")
  assert.equal(doc.status, 0, doc.stdout + doc.stderr)
  assert.match(doc.stdout, /✓ agency\n\s+warn:.*contains 2 other workstreams' folders/)
  const text = ws("doctor", "--overlap")
  assert.equal(text.status, 0)
  assert.match(text.stdout, /Folder contains other workstreams' folders/)

  // `ws inbox new` makes a workstream from wherever a session happened to start: the same note.
  const depot = dir("depot")
  await mk("depot-a", dir("depot", "a"))
  const row = await end("s-hub-0001", await transcript("hub", [edit(depot)]), depot)
  assert.equal(row.action, "inbox")
  const fromRow = ws("inbox", "new", "s-hub-0001", "depot")
  assert.equal(fromRow.status, 0, fromRow.stderr)
  assert.match(fromRow.stdout, /Created depot; linked: .*\n\nNote: .*depot contains another workstream's folder \(depot-a\)/)
})

test("ws merge: no folder advice when the target's folder already takes those sessions; an empty brief and look-alike items are pointed out", async () => {
  await mk("cafe", dir("cafe"))
  await mk("cafe-social", dir("cafe", "social"))
  // The source has a brief, the target none.
  const f = (await store.getWorkstream("cafe-social")).file
  await fs.writeFile(f, (await fs.readFile(f, "utf-8")).trimEnd() + "\n\nScheduling and sending the newsletter.\n")
  await store.addItem("cafe", "Re-authenticate the mail account for the scheduler")
  await store.addItem("cafe-social", "Mail account needs signing in again before the scheduler sends")
  await store.addItem("cafe-social", "Order the new banner")

  const p = await planMerge("cafe-social", "cafe")
  const warnings = p.summary.warnings.join("\n")
  // cafe's folder contains cafe-social's and nothing sits between: sessions there file under cafe by themselves.
  assert.doesNotMatch(warnings, /were filed under cafe-social/)
  assert.match(warnings, /cafe had no brief, so its brief is now cafe-social's alone/)
  assert.ok(p.summary.settings.includes("its brief becomes this one's (it had none)"))
  assert.equal(p.summary.alike.length, 1)
  assert.equal(p.summary.alike[0].like, "CA-1")
  assert.match(warnings, /An open item moving in looks like one cafe already has open/)
  const shown = describeMerge({ ...p.summary, applied: false }).join("\n")
  assert.match(shown, /look alike CA-2 \(was CS-1\) and CA-1:/)

  // A third workstream between the two folders takes those sessions instead: the advice comes back, and names it.
  await mk("cafe-mid", dir("cafe", "social"))
  const q = await planMerge("cafe-social", "cafe")
  assert.match(q.summary.warnings.join("\n"), /no longer filed under it \(they go to cafe-mid, whose folder contains that one\)/)
})
