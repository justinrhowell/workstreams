// `ws merge <from> <into>` (ws/lib/combine.mjs): what moves, under which IDs, what stays
// closed, what a second run does, what is refused, and where sessions of the merged
// workstream are filed afterwards.
import { test, before, after } from "node:test"
import http from "node:http"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { mkTmp } from "./tmp.mjs"

const tmp = await mkTmp("ws-combine-")
process.env.WS_ROOT = path.join(tmp, "root")
process.env.WS_NO_SPAWN = "1"
// One share, so a merge across its edge can be tested: ids starting "team-" live in their own repo folder.
await fs.mkdir(process.env.WS_ROOT, { recursive: true })
await fs.writeFile(path.join(process.env.WS_ROOT, "config.json"), JSON.stringify({ sync: { machine: "test", auto: false, shares: [{ name: "team", match: ["team-*"] }] } }))
const store = await import("../lib/store.mjs")
const cap = await import("../lib/capture.mjs")
const sum = await import("../lib/summarize.mjs")
const { compose } = await import("../lib/compose.mjs")
const { waitingItems } = await import("../lib/waiting.mjs")
const { search } = await import("../lib/search.mjs")
const { mergeWorkstream, planMerge, describeMerge } = await import("../lib/combine.mjs")

const BIN = fileURLToPath(new URL("../bin/ws.mjs", import.meta.url))
const ws = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf-8", env: { ...process.env } })
const dirOf = (name) => path.join(tmp, name)
// The tests name their prefixes, and some names repeat across tests that share this data
// folder. A prefix another workstream has is refused when given to `ws new` or `ws set`, so
// each is written into the file as data from before that rule has it.
const mk = async (id, { prefix, ...fields } = {}) => {
  await fs.mkdir(dirOf(id), { recursive: true })
  await store.createWorkstream(id, { title: `Title of ${id}`, cwd: dirOf(id), ...fields })
  if (prefix) await store.updateWorkstream(id, (data) => { data.prefix = prefix })
  return store.getWorkstream(id)
}
const itemsOf = async (id) => (await store.readOpen(id)).items
const item = async (id, itemId) => (await itemsOf(id)).find((i) => i.id === itemId)
const read = (...p) => fs.readFile(path.join(...p), "utf-8")

test("items and decisions move under new IDs in the order they were made; closed stays closed", async () => {
  await mk("old-a", { prefix: "OA" })
  await mk("new-a", { prefix: "NA" })
  await store.addItem("old-a", "First, closed long ago")
  await store.addItem("old-a", "Second, still open", { waiting: "Dana" })
  await store.addItem("old-a", "Third, still open")
  await store.closeItem("old-a", "OA-1", { note: "done in March" })
  const d1 = (await store.decide("old-a", "Use tabs", { why: "team habit" })).decision.id
  await store.decide("old-a", "Use spaces", { supersedes: d1 })
  await store.addItem("new-a", "Already here")
  await store.decide("new-a", "Ship on Fridays")

  const r = await mergeWorkstream("old-a", "new-a")
  assert.equal(r.applied, true)
  assert.deepEqual(r.items.map((i) => [i.from, i.id, i.done]), [["OA-1", "NA-2", true], ["OA-2", "NA-3", false], ["OA-3", "NA-4", false]])
  assert.deepEqual(r.decisions.map((d) => [d.from, d.id, d.active]), [["OA-D1", "NA-D2", false], ["OA-D2", "NA-D3", true]])

  const open = await store.readOpen("new-a")
  assert.equal(open.next, 5)
  assert.deepEqual(open.items.map((i) => i.id).sort(), ["NA-1", "NA-2", "NA-3", "NA-4"])
  const closed = await item("new-a", "NA-2")
  assert.equal(closed.done, true)
  assert.match(closed.closed, /done in March/)
  // Which workstream, which of its IDs, and when that workstream was created (an id can be used again).
  const made = store.parseMd(await read(store.TRASH_DIR, r.trash, "ws", "WORKSTREAM.md")).data.created
  assert.deepEqual(closed.extra, [`from: old-a OA-1 (${made})`])
  const moved = await item("new-a", "NA-3")
  assert.deepEqual([moved.done, moved.text, moved.waiting, moved.added], [false, "Second, still open", "Dana", store.today()])
  assert.equal((await item("new-a", "NA-1")).text, "Already here") // nothing of new-a's own is renumbered

  const dec = (await store.readDecisions("new-a")).decisions
  const tabs = dec.find((d) => d.text === "Use tabs"), spaces = dec.find((d) => d.text === "Use spaces")
  assert.deepEqual([tabs.id, tabs.active, tabs.superseded_by, tabs.why], ["NA-D2", false, "NA-D3", "team habit"]) // the pointer follows the new ID
  assert.deepEqual([spaces.id, spaces.active], ["NA-D3", true])

  // Closed and superseded records reach no one as current in the workstream they moved to.
  const prompt = (await compose("new-a", { tool: "codex" })).text
  assert.match(prompt, /NA-3 Second, still open/)
  assert.doesNotMatch(prompt, /closed long ago|Use tabs/)
  const note = await cap.startContext({ cwd: dirOf("new-a") })
  assert.match(note, /NA-4 Third, still open/)
  assert.doesNotMatch(note, /closed long ago|Use tabs/)
  const waiting = (await waitingItems()).flatMap((g) => g.items.map((i) => `${i.ws} ${i.id}`))
  assert.deepEqual(waiting, ["new-a NA-3"])

  // The old ID still finds the record, and the old workstream says where it went.
  const hit = (await search("OA-2")).results.find((x) => x.kind === "item")
  assert.deepEqual([hit.ws, hit.id], ["new-a", "NA-3"])
  await assert.rejects(store.getWorkstream("old-a"), /No workstream "old-a": it was merged into "new-a"/)
  await assert.rejects(store.addItem("old-a", "x"), /merged into "new-a"/) // a write is never redirected
  const [went] = (await store.getWorkstream("new-a")).data.merged_from
  assert.deepEqual([went.id, went.title], ["old-a", "Title of old-a"])
  assert.match(went.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/) // to the moment: the latest merge of an id is where it went
})

test("an open item or active decision both have is kept once", async () => {
  await mk("old-b", { prefix: "OB" })
  await mk("new-b", { prefix: "NB" })
  await store.addItem("new-b", "Ship the pricing page")
  await store.addItem("old-b", "ship the  PRICING page", { waiting: "Lee" })
  await store.addItem("old-b", "Ship the pricing page for Japan")
  await store.addItem("new-b", "Renew the domain")
  await store.closeItem("new-b", "NB-2")
  await store.addItem("old-b", "Renew the domain") // closed there, open here: not the same record
  await store.decide("new-b", "Brand blue is #1A4FD6")
  await store.decide("old-b", "Brand blue is #1a4fd6", { why: "the guide says so" })

  const r = await mergeWorkstream("old-b", "new-b")
  assert.deepEqual(r.duplicates.map((d) => [d.from, d.into]), [["OB-1", "NB-1"], ["OB-D1", "NB-D1"]])
  assert.deepEqual(r.items.map((i) => i.from), ["OB-2", "OB-3"])
  const kept = await item("new-b", "NB-1")
  assert.equal(kept.text, "Ship the pricing page") // the wording already here stays
  assert.equal(kept.waiting, "Lee") // what only the other copy knew is carried over
  assert.equal(kept.extra.length, 1)
  assert.match(kept.extra[0], /^from: old-b OB-1 \(\d{4}-\d\d-\d\dT[\d:.]+Z\)$/)
  assert.equal((await itemsOf("new-b")).filter((i) => !i.done && /Renew the domain/.test(i.text)).length, 1)
  const d = (await store.readDecisions("new-b")).decisions
  assert.equal(d.length, 1)
  assert.equal(d[0].why, "the guide says so")
})

test("session logs come along with their item IDs rewritten; a name both have gets a suffix", async () => {
  await mk("old-c", { prefix: "OC" })
  await mk("new-c", { prefix: "NC" })
  await store.addItem("new-c", "Own item")
  await store.addItem("old-c", "Fix the footer")
  await store.addItem("old-c", "Fix the header")
  await store.closeItem("old-c", "OC-1")
  const session = "11111111-2222-3333-4444-555555555555"
  const a = await store.appendLog("old-c", { summary: "Fixed the footer.", tool: "claude", session, closed: ["OC-1"], added: ["OC-2", "ZZ-9"] })
  const b = await store.appendLog("new-c", { summary: "A note in the target with the same file name.", tool: "claude", session })
  assert.equal(path.basename(a), path.basename(b))

  const r = await mergeWorkstream("old-c", "new-c")
  assert.equal(r.logs.length, 1)
  assert.match(r.logs[0], /-2\.md$/)
  const logs = (await store.getWorkstream("new-c")).logs
  assert.equal(logs.length, 2)
  const moved = logs.find((l) => l.summary === "Fixed the footer.")
  assert.deepEqual(moved.closed, ["NC-2"])
  assert.deepEqual(moved.added, ["NC-3", "ZZ-9"]) // an ID the merge doesn't know is left alone
  assert.equal(moved.merged_from, "old-c")
  assert.equal(moved.session, session)
  assert.equal(await read(b), await read(path.join(store.wsDir("new-c"), "log", path.basename(b)))) // the target's own log is untouched
})

test("drafts and queued summaries follow, pointed at the new workstream and IDs", async () => {
  await mk("old-d", { prefix: "OD" })
  await mk("new-d", { prefix: "ND" })
  await store.addItem("new-d", "Own item")
  await store.addItem("old-d", "Send the invoice")
  const session = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", tag = store.sessionTag(session)
  const log = await store.appendLog("old-d", { summary: "(auto) session ended without notes", session, tool: "claude" })
  const draft = (ws, extra = "") => store.stringifyMd("\nSent the invoice to the client.\n", {
    ws, session, tool: "claude", log: path.basename(log), model: "m", created: new Date().toISOString(),
    close: [{ id: "OD-1", item: "Send the invoice", evidence: `"invoice sent" — the mail tool returned ok${extra}` }], add: [{ text: "Check it was paid", waiting: null }], unverified: [], decide: [],
  })
  await fs.mkdir(store.proposalsDir("old-d"), { recursive: true })
  await fs.writeFile(path.join(store.proposalsDir("old-d"), `${tag}.md`), draft("old-d"))
  // A queued and a failed job for the source, and one that belongs to someone else.
  await fs.mkdir(path.join(sum.QUEUE_DIR, "failed"), { recursive: true })
  const job = (ws, s) => JSON.stringify({ ws, session: s, tool: "claude", transcript: "/nowhere.jsonl", log, attempts: 0, token: "old-token" })
  await fs.writeFile(path.join(sum.QUEUE_DIR, "q1.json"), job("old-d", "s-queued"))
  await fs.writeFile(path.join(sum.QUEUE_DIR, "failed", "q2.json"), job("old-d", "s-failed"))
  await fs.writeFile(path.join(sum.QUEUE_DIR, "q3.json"), job("new-d", "s-other"))

  const r = await mergeWorkstream("old-d", "new-d")
  assert.deepEqual(r.drafts, [`${tag}.md`])
  assert.equal(r.jobs, 2)
  const [p] = await sum.listProposals("new-d")
  assert.equal(p.ws, "new-d")
  assert.deepEqual(p.close.map((c) => c.id), ["ND-2"])
  assert.equal(p.log, path.basename(log))
  const q1 = JSON.parse(await read(sum.QUEUE_DIR, "q1.json")), q2 = JSON.parse(await read(sum.QUEUE_DIR, "failed", "q2.json")), q3 = JSON.parse(await read(sum.QUEUE_DIR, "q3.json"))
  assert.deepEqual([q1.ws, q2.ws, q3.ws], ["new-d", "new-d", "new-d"])
  assert.equal(q1.log, path.join(store.wsDir("new-d"), "log", path.basename(log)))
  assert.notEqual(q1.token, "old-token") // a drain holding the old copy must not remove this one
  assert.equal(q3.token, "old-token")

  // The moved draft is a working draft: accepting it closes the moved item and fills the moved log.
  const done = await sum.acceptProposal(p)
  assert.deepEqual(done.closed, ["ND-2"])
  assert.equal((await item("new-d", "ND-2")).done, true)
  assert.equal((await store.getWorkstream("new-d")).logs.at(-1).summary, "Sent the invoice to the client.")
})

test("a draft the target already has for the session stays; an interrupted accept stops the merge", async () => {
  await mk("old-e", { prefix: "OE" })
  await mk("new-e", { prefix: "NE" })
  const data = (ws) => store.stringifyMd(`\nDraft written for ${ws}.\n`, { ws, session: "s-1", tool: "claude", model: "m", created: "2026-01-01T00:00:00.000Z", close: [], add: [], unverified: [], decide: [] })
  for (const id of ["old-e", "new-e"]) {
    await fs.mkdir(store.proposalsDir(id), { recursive: true })
    await fs.writeFile(path.join(store.proposalsDir(id), "s-1.md"), data(id))
  }
  await fs.writeFile(path.join(store.proposalsDir("old-e"), "s-2.md.accepting"), data("old-e"))
  await assert.rejects(mergeWorkstream("old-e", "new-e"), /accept was interrupted.*ws review/)
  await store.getWorkstream("old-e") // still there, untouched
  await fs.rm(path.join(store.proposalsDir("old-e"), "s-2.md.accepting"))

  const r = await mergeWorkstream("old-e", "new-e")
  assert.deepEqual(r.drafts, [])
  assert.match(r.warnings.join("\n"), /1 draft of old-e can't move/)
  assert.match((await sum.listProposals("new-e"))[0].summary, /written for new-e/)
  assert.match(await read(store.TRASH_DIR, r.trash, "proposals", "s-1.md"), /written for old-e/) // not lost: in the trash with the rest
})

test("the target keeps its settings and gains what it lacked; merges chain", async () => {
  const docs = dirOf("docs")
  await fs.mkdir(docs, { recursive: true })
  for (const f of ["a.md", "b.md"]) await fs.writeFile(path.join(docs, f), "# doc\n")
  await mk("old-f", { prefix: "OF", group: "clients", waiting_on: "Dana: sign-off" })
  await mk("new-f", { prefix: "NF" })
  await store.updateWorkstream("new-f", (d) => { delete d.cwd; d.sources = [{ path: path.join(docs, "a.md") }] })
  await store.updateWorkstream("old-f", { sources: [{ path: path.join(docs, "a.md") }, { path: path.join(docs, "b.md") }], status: "parked" })
  const file = (id) => path.join(store.wsDir(id), "WORKSTREAM.md")
  await fs.writeFile(file("old-f"), (await read(file("old-f"))).trimEnd() + "\n\nThe brief of the old one.\n")
  await fs.writeFile(file("new-f"), (await read(file("new-f"))).trimEnd() + "\n\nThe brief of the new one.\n")

  const r = await mergeWorkstream("old-f", "new-f")
  assert.equal(r.settings.length, 5)
  let w = await store.getWorkstream("new-f")
  assert.deepEqual([w.title, w.status, w.prefix], ["Title of new-f", "active", "NF"]) // its own
  assert.deepEqual([w.group, w.waiting_on, w.cwd], ["clients", "Dana: sign-off", dirOf("old-f")]) // filled in
  assert.deepEqual(w.sources.map((s) => path.basename(s.path)), ["a.md", "b.md"])
  assert.equal(w.brief, "The brief of the new one.\n\nMerged from old-f (Title of old-f):\n\nThe brief of the old one.")

  // new-f itself is merged on: both old ids now lead to the last one.
  await mk("last-f", { prefix: "LF", group: "internal" })
  await mergeWorkstream("new-f", "last-f")
  w = await store.getWorkstream("last-f")
  assert.equal(w.group, "internal") // what it had is not replaced
  assert.deepEqual(w.data.merged_from.map((m) => m.id), ["old-f", "new-f"])
  const list = await store.listWorkstreams({ logs: false })
  assert.equal(store.mergedInto(list, "old-f"), "last-f")
  assert.equal(store.mergedInto(list, "new-f"), "last-f")
  assert.equal(store.mergedInto(list, "last-f"), null) // a live id means itself
  // The id is free again: a new workstream under it is itself, not a pointer.
  await mk("old-f")
  assert.equal(store.mergedInto(await store.listWorkstreams({ logs: false }), "old-f"), null)
  assert.equal((await store.getWorkstream("old-f")).title, "Title of old-f")
})

test("the old workstream goes to the trash exactly as it was and can be restored", async () => {
  await mk("old-g", { prefix: "OG" })
  await mk("new-g", { prefix: "NG" })
  await store.addItem("old-g", "Something open")
  await store.appendLog("old-g", { summary: "A note." })
  const before = {}
  for (const f of ["open.md", "WORKSTREAM.md"]) before[f] = await read(store.wsDir("old-g"), f)
  const r = await mergeWorkstream("old-g", "new-g")
  const kept = path.join(store.TRASH_DIR, r.trash, "ws")
  for (const f of ["open.md", "WORKSTREAM.md"]) assert.equal(await read(kept, f), before[f])
  assert.deepEqual((await fs.readdir(kept)).filter((n) => n.endsWith(".lock")), []) // no lock left behind
  assert.equal((await fs.readdir(path.join(kept, "log"))).length, 1)
  await store.restoreWorkstream(r.trash)
  assert.equal((await item("old-g", "OG-1")).text, "Something open")
  assert.equal((await item("new-g", "NG-1")).text, "Something open") // the copy stays
})

test("a preview changes nothing; an apply stops when the preview no longer holds", async () => {
  await mk("old-h", { prefix: "OH" })
  await mk("new-h", { prefix: "NH" })
  await store.addItem("old-h", "One")
  const p = await mergeWorkstream("old-h", "new-h", { dryRun: true })
  assert.equal(p.applied, false)
  assert.match(p.fingerprint, /^[0-9a-f]{16}$/)
  assert.equal((await itemsOf("new-h")).length, 0)
  await store.getWorkstream("old-h")
  assert.equal((await mergeWorkstream("old-h", "new-h", { dryRun: true })).fingerprint, p.fingerprint)
  await store.addItem("old-h", "Two, added after the preview")
  await assert.rejects(mergeWorkstream("old-h", "new-h", { expect: p.fingerprint }), (e) => e.conflict === true && /changed since the merge was shown/.test(e.message))
  assert.equal((await itemsOf("new-h")).length, 0)
  const again = await mergeWorkstream("old-h", "new-h", { dryRun: true })
  const r = await mergeWorkstream("old-h", "new-h", { expect: again.fingerprint })
  assert.equal(r.items.length, 2)
})

test("a merge that stopped partway finishes on a second run without adding anything twice", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root ignores folder permissions")
  await mk("old-i", { prefix: "OI" })
  await mk("new-i", { prefix: "NI" })
  await store.addItem("old-i", "Open one")
  await store.addItem("old-i", "Closed one")
  await store.closeItem("old-i", "OI-2")
  await store.decide("old-i", "A choice")
  await store.appendLog("old-i", { summary: "First note.", closed: ["OI-2"] })
  await fs.mkdir(store.proposalsDir("old-i"), { recursive: true })
  await fs.writeFile(path.join(store.proposalsDir("old-i"), "d.md"), store.stringifyMd("\nA draft.\n", { ws: "old-i", session: "s", tool: "claude", model: "m", created: "2026-01-01T00:00:00.000Z", close: [], add: [], unverified: [], decide: [] }))
  // The drafts folder can't be written: items, decisions and logs land, then the merge fails.
  const drafts = store.proposalsDir("new-i")
  await fs.mkdir(drafts, { recursive: true })
  await fs.chmod(drafts, 0o555)
  try {
    await assert.rejects(mergeWorkstream("old-i", "new-i"), (e) => /EACCES|EPERM/.test(e.message) && /stopped partway.*\n.*old-i is still in place and nothing is lost\. Run the same merge again/.test(e.message))
  } finally { await fs.chmod(drafts, 0o755) }
  assert.equal((await itemsOf("new-i")).length, 2) // half done
  await store.getWorkstream("old-i") // and the source is still in place
  assert.equal((await store.listTrash()).filter((x) => x.id === "old-i").length, 0)

  const r = await mergeWorkstream("old-i", "new-i")
  assert.deepEqual([r.items.length, r.decisions.length, r.logs.length, r.drafts.length], [0, 0, 0, 1]) // only what was missing
  assert.deepEqual((await itemsOf("new-i")).map((i) => [i.id, i.done]), [["NI-1", false], ["NI-2", true]])
  assert.equal((await store.readDecisions("new-i")).decisions.length, 1)
  const logs = (await store.getWorkstream("new-i")).logs
  assert.equal(logs.length, 1)
  assert.deepEqual(logs[0].closed, ["NI-2"])
  assert.equal((await store.getWorkstream("new-i")).data.merged_from.length, 1)
})

test("a lock that can't be had stops the merge before anything has changed; a session ending in either workstream is waited for", async () => {
  await mk("old-jl", { prefix: "OJ" })
  await mk("new-jl", { prefix: "NJ" })
  await store.addItem("old-jl", "One")
  // A session-end hook holds the source's capture lock (as it does while it writes its log).
  let release, holding
  const held = new Promise((r) => { holding = r })
  const hook = store.withLock(path.join(store.wsDir("old-jl"), "log", ".capture"), () => new Promise((r) => { release = r; holding() }))
  await held
  const merge = mergeWorkstream("old-jl", "new-jl")
  await sleep(300)
  await store.getWorkstream("old-jl") // still there: the merge is waiting
  assert.equal((await itemsOf("new-jl")).length, 0)
  await store.appendLog("old-jl", { summary: "What the ending session wrote." })
  release()
  await hook
  const r = await merge
  assert.equal(r.applied, true)
  assert.deepEqual((await store.getWorkstream("new-jl")).logs.map((l) => l.summary), ["What the ending session wrote."])
  const kept = path.join(store.TRASH_DIR, r.trash, "ws")
  assert.deepEqual([...(await fs.readdir(kept)), ...(await fs.readdir(path.join(kept, "log")))].filter((n) => n.endsWith(".lock")), [])
})

test("refused: itself, a missing or archived workstream, unreadable records, across a share's edge", async () => {
  await mk("old-j", { prefix: "OJ" })
  await mk("new-j", { prefix: "NJ" })
  await assert.rejects(mergeWorkstream("old-j", "old-j"), /into itself/)
  await assert.rejects(mergeWorkstream("old-j", "nope"), /No workstream "nope"/)
  await assert.rejects(mergeWorkstream("../x", "new-j"), /No workstream/)
  await store.archiveWorkstream("new-j")
  await assert.rejects(mergeWorkstream("old-j", "new-j"), /new-j is archived; unarchive it first/)
  await store.unarchiveWorkstream("new-j")
  const open = path.join(store.wsDir("old-j"), "open.md")
  const good = await read(open)
  await fs.writeFile(open, good + "\n* [ ] a line typed by hand\n")
  await assert.rejects(mergeWorkstream("old-j", "new-j"), /item lines ws can't read/)
  await fs.writeFile(open, good)

  // "team-*" ids live in the share: it syncs to other people, so nothing crosses unasked.
  await mk("team-j", { prefix: "TJ" })
  assert.ok(store.wsDir("team-j").includes(path.join("shares", "team")))
  await store.addItem("old-j", "Private note")
  await assert.rejects(mergeWorkstream("old-j", "team-j"), /sync to different places.*--across-shares/s)
  await assert.rejects(mergeWorkstream("team-j", "old-j"), /sync to different places/)
  await assert.rejects(mergeWorkstream("old-j", "team-j", { dryRun: true }), /sync to different places/)
  assert.equal((await itemsOf("team-j")).length, 0)
  const r = await mergeWorkstream("old-j", "team-j", { acrossShares: true })
  assert.match(r.warnings.join("\n"), /crosses a sync boundary/)
  assert.equal((await item("team-j", "TJ-1")).text, "Private note")
})

test("inside a share, and into one: everything lands in the share's folders, and the source can be restored to where it was", async () => {
  const draft = (ws) => store.stringifyMd("\nA draft.\n", { ws, session: "s", tool: "claude", model: "m", created: "2026-01-01T00:00:00.000Z", close: [], add: [], unverified: [], decide: [] })
  const inShare = (p) => p.includes(path.join("shares", "team"))
  // 1. Two workstreams of one share: no flag needed.
  await mk("team-a", { prefix: "TA" })
  await mk("team-b", { prefix: "TB" })
  await store.addItem("team-a", "Shared item")
  await store.decide("team-a", "Shared choice")
  await store.appendLog("team-a", { summary: "Shared note.", added: ["TA-1"] })
  await fs.mkdir(store.proposalsDir("team-a"), { recursive: true })
  await fs.writeFile(path.join(store.proposalsDir("team-a"), "d.md"), draft("team-a"))
  assert.ok(inShare(store.proposalsDir("team-a")))
  let r = await mergeWorkstream("team-a", "team-b")
  assert.deepEqual([r.items.length, r.decisions.length, r.logs.length, r.drafts.length, r.warnings.some((w) => /sync boundary/.test(w))], [1, 1, 1, 1, false])
  assert.equal((await item("team-b", "TB-1")).text, "Shared item")
  const b = await store.getWorkstream("team-b")
  assert.ok(inShare(b.logs[0].file))
  assert.deepEqual(b.logs[0].added, ["TB-1"])
  assert.equal((await sum.listProposals("team-b"))[0].ws, "team-b")
  assert.deepEqual(await fs.readdir(store.proposalsDir("team-b")).then((n) => n.filter((x) => !x.endsWith(".lock"))), ["d.md"])
  await assert.rejects(store.getWorkstream("team-a"), /merged into "team-b"/)
  await store.restoreWorkstream(r.trash)
  assert.ok(inShare((await store.getWorkstream("team-a")).dir))
  assert.equal((await sum.listProposals("team-a")).length, 1)
  assert.deepEqual((await mergeWorkstream("team-a", "team-b")).items, []) // and merged again: nothing twice
  // 2. From the main folder into the share, asked for.
  await mk("old-sh", { prefix: "OS" })
  await store.addItem("old-sh", "Was private")
  await store.appendLog("old-sh", { summary: "Private note." })
  await fs.mkdir(store.proposalsDir("old-sh"), { recursive: true })
  await fs.writeFile(path.join(store.proposalsDir("old-sh"), "p.md"), draft("old-sh"))
  r = await mergeWorkstream("old-sh", "team-b", { acrossShares: true })
  assert.match(r.warnings.join("\n"), /crosses a sync boundary: everything recorded in old-sh moves from the main data folder to the "team" share/)
  assert.ok((await store.getWorkstream("team-b")).logs.every((l) => inShare(l.file)))
  assert.deepEqual((await sum.listProposals("team-b")).map((p) => p.ws), ["team-b", "team-b"])
  await store.restoreWorkstream(r.trash)
  assert.ok(!inShare((await store.getWorkstream("old-sh")).dir)) // back in the main folder
  // 3. And out of the share.
  r = await mergeWorkstream("team-b", "old-sh", { acrossShares: true })
  assert.equal(r.applied, true)
  assert.ok((await store.getWorkstream("old-sh")).logs.every((l) => !inShare(l.file)))
  assert.deepEqual((await sum.listProposals("old-sh")).map((p) => p.ws).sort(), ["old-sh", "old-sh"])
})

test("a warning says when open items move into a workstream that isn't live", async () => {
  await mk("old-k", { prefix: "OK" })
  await mk("new-k", { prefix: "NK", status: "parked" })
  await store.addItem("old-k", "Still to do")
  const p = await planMerge("old-k", "new-k")
  assert.match(p.summary.warnings.join("\n"), /new-k is parked: the 1 open item moving into it won't show/)
  assert.match(p.summary.warnings.join("\n"), /new sessions there are no longer filed under it \(they go to the inbox\) unless they log to new-k; to move it: ws set new-k cwd=/)
})

// ------------------------------------------------------------ sessions under way
const at = (msAgo) => new Date(Date.now() - msAgo).toISOString()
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

test("a session that started in the merged workstream is filed under the one it was merged into", async () => {
  await mk("old-s", { prefix: "OS" })
  await mk("new-s", { prefix: "NS" })
  const hub = dirOf("hub")
  await fs.mkdir(hub, { recursive: true })
  // 1. Claimed by old-s's folder at its start.
  assert.match(await cap.startContext({ tool: "claude", session_id: "sess-folder", cwd: dirOf("old-s") }), /workstream "old-s"/)
  // 2. Logged its note to old-s from a folder nobody claims.
  await store.appendLog("old-s", { summary: "Wrote the first draft of the plan.", via: "agent" })
  await mergeWorkstream("old-s", "new-s")

  let r = await cap.captureSession({ tool: "claude", session_id: "sess-folder", transcript_path: await transcript("folder", [{ name: "Edit", input: { file_path: path.join(dirOf("old-s"), "x.md") } }]), cwd: dirOf("old-s") })
  assert.equal(r.ws, "new-s")
  r = await cap.captureSession({ tool: "claude", session_id: "sess-noted", cwd: hub,
    transcript_path: await transcript("noted", [{ name: "mcp__ws__ws_log", input: { id: "old-s", summary: "Wrote the first draft of the plan." } }]) })
  assert.equal(r.ws, "new-s")
  const noted = (await store.getWorkstream("new-s")).logs.find((l) => l.session === "sess-noted")
  assert.equal(noted.summary, "Wrote the first draft of the plan.") // it took the note the merge carried over
  // 3. Started with WS_ID naming the old id.
  const list = await store.listWorkstreams({ logs: false })
  assert.equal(cap.matchWorkstream(list, hub, "old-s").link, "new-s")
  r = await cap.captureSession({ tool: "claude", session_id: "sess-env", transcript_path: await transcript("env"), cwd: hub, wsId: "old-s" })
  assert.equal(r.ws, "new-s")
  assert.equal((await cap.listInbox()).length, 0)
})

// ------------------------------------------------- run again, ids used again, late writers
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const decisionsOf = async (id) => (await store.readDecisions(id)).decisions

test("an id made again after its merge is a new workstream: its records move, whatever earlier `from:` lines say", async () => {
  await mk("old-ka", { prefix: "OK" })
  await mk("new-ka", { prefix: "NK" })
  await store.addItem("old-ka", "First life")
  await store.addItem("old-ka", "Same words in both lives")
  await store.decide("old-ka", "First life's choice")
  await mergeWorkstream("old-ka", "new-ka") // OK-1 → NK-1, OK-2 → NK-2, OK-D1 → NK-D1
  await store.closeItem("new-ka", "NK-2")
  // The id is used again for something else, the same day. Its IDs start over.
  await sleep(5)
  await mk("old-ka", { prefix: "OK" })
  await store.addItem("old-ka", "Second life, another job entirely") // OK-1 again
  await store.addItem("old-ka", "Same words in both lives") // OK-2 again, open, while the first one's copy is closed
  await store.decide("old-ka", "Second life's choice") // OK-D1 again

  const r = await mergeWorkstream("old-ka", "new-ka")
  assert.deepEqual(r.items.map((i) => [i.from, i.id, i.done]), [["OK-1", "NK-3", false], ["OK-2", "NK-4", false]])
  assert.deepEqual(r.decisions.map((d) => [d.from, d.id]), [["OK-D1", "NK-D2"]])
  assert.deepEqual((await itemsOf("new-ka")).map((i) => [i.id, i.done, i.text]).sort(), [
    ["NK-1", false, "First life"], ["NK-2", true, "Same words in both lives"],
    ["NK-3", false, "Second life, another job entirely"], ["NK-4", false, "Same words in both lives"],
  ])
  assert.deepEqual((await decisionsOf("new-ka")).map((d) => d.text).sort(), ["First life's choice", "Second life's choice"])
  // A third use, stopped partway and run again: its own records are recognised, the earlier lives' are not.
  await sleep(5)
  await mk("old-ka", { prefix: "OK" })
  await store.addItem("old-ka", "Same words in both lives") // OK-1 this time; NK-4 is open with these words
  await store.addItem("old-ka", "Third life")
  const again = await mergeWorkstream("old-ka", "new-ka")
  assert.deepEqual(again.duplicates.map((d) => [d.from, d.into]), [["OK-1", "NK-4"]])
  assert.deepEqual(again.items.map((i) => [i.from, i.id]), [["OK-2", "NK-5"]])
  await store.restoreWorkstream(again.trash)
  const rerun = await mergeWorkstream("old-ka", "new-ka")
  assert.deepEqual([rerun.items.length, rerun.duplicates.length], [0, 0])
  assert.equal((await itemsOf("new-ka")).length, 5)
})

test("merged again after a restore: what was closed or superseded in the source since is closed here, and nothing reopens", async () => {
  await mk("old-l", { prefix: "OL" })
  await mk("new-l", { prefix: "NL" })
  await store.addItem("old-l", "Finish the report")
  await store.addItem("old-l", "Book the room")
  const d1 = (await store.decide("old-l", "Print it")).decision.id
  const first = await mergeWorkstream("old-l", "new-l")
  await store.closeItem("new-l", "NL-2", { note: "booked" }) // closed in the target since
  await store.restoreWorkstream(first.trash)
  await store.closeItem("old-l", "OL-1", { note: "sent on Friday" })
  await store.decide("old-l", "Email it", { supersedes: d1 })
  await store.addItem("old-l", "A later item")

  const p = await mergeWorkstream("old-l", "new-l", { dryRun: true })
  assert.match(describeMerge(p).join("\n"), /updated +NL-1 is closed here too, as OL-1 is in old-l/)
  assert.match(describeMerge(p).join("\n"), /unchanged +NL-2 stays closed: it was closed here, though OL-2 in old-l was not/)
  const r = await mergeWorkstream("old-l", "new-l")
  assert.deepEqual(r.updated.map((u) => [u.from, u.id, u.what]), [["OL-1", "NL-1", "closed"], ["OL-2", "NL-2", "kept closed"], ["OL-D1", "NL-D1", "superseded"]])
  assert.deepEqual(r.items.map((i) => [i.from, i.id]), [["OL-3", "NL-3"]])
  assert.deepEqual(r.decisions.map((d) => [d.from, d.id]), [["OL-D2", "NL-D2"]])
  const one = await item("new-l", "NL-1")
  assert.equal(one.done, true)
  assert.match(one.closed, /sent on Friday/)
  assert.equal((await item("new-l", "NL-2")).done, true) // open in the source, closed here: closed means closed
  assert.equal((await itemsOf("new-l")).length, 3)
  const old = (await decisionsOf("new-l")).find((d) => d.id === "NL-D1")
  assert.deepEqual([old.active, old.superseded_by], [false, "NL-D2"])
})

test("a second run after a stop keeps the name a log was copied under: its draft and queued summary point at it", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root ignores folder permissions")
  await mk("old-ma", { prefix: "OM" })
  await mk("new-ma", { prefix: "NM" })
  const session = "22222222-3333-4444-5555-666666666666", tag = store.sessionTag(session)
  const a = await store.appendLog("old-ma", { summary: "(auto) session ended without notes", tool: "claude", session })
  const b = await store.appendLog("new-ma", { summary: "The target's own note, written by a person.", tool: "claude", session })
  assert.equal(path.basename(a), path.basename(b))
  await fs.mkdir(store.proposalsDir("old-ma"), { recursive: true })
  await fs.writeFile(path.join(store.proposalsDir("old-ma"), `${tag}.md`), store.stringifyMd("\nWhat the session did.\n", { ws: "old-ma", session, tool: "claude", log: a, model: "m", created: new Date().toISOString(), close: [], add: [], unverified: [], decide: [] }))
  await fs.mkdir(sum.QUEUE_DIR, { recursive: true })
  await fs.writeFile(path.join(sum.QUEUE_DIR, "q-m.json"), JSON.stringify({ ws: "old-ma", session, tool: "claude", transcript: "/nowhere.jsonl", log: a, attempts: 0, token: "t" }))
  // The first run copies the log (as …-2.md), then can't write the draft.
  const drafts = store.proposalsDir("new-ma")
  await fs.mkdir(drafts, { recursive: true })
  await fs.chmod(drafts, 0o555)
  try { await assert.rejects(mergeWorkstream("old-ma", "new-ma"), /EACCES|EPERM/) } finally { await fs.chmod(drafts, 0o755) }
  const copy = path.basename(a).replace(/\.md$/, "-2.md")
  await fs.access(path.join(store.wsDir("new-ma"), "log", copy))

  const r = await mergeWorkstream("old-ma", "new-ma")
  assert.deepEqual(r.logs, []) // already there
  const [p] = await sum.listProposals("new-ma")
  assert.equal(p.log, copy)
  assert.equal(JSON.parse(await read(sum.QUEUE_DIR, "q-m.json")).log, path.join(store.wsDir("new-ma"), "log", copy))
  await sum.acceptProposal(p)
  assert.match(await read(store.wsDir("new-ma"), "log", copy), /What the session did\./)
  assert.match(await read(b), /The target's own note, written by a person\./) // not overwritten
})

test("what reaches the source while the merge runs comes along: notes, a rewritten log, drafts made or thrown away, a queued summary", async () => {
  await mk("old-n", { prefix: "ON" })
  await mk("new-n", { prefix: "NN" })
  await store.addItem("new-n", "Own item")
  await store.addItem("old-n", "Ship it")
  const session = "33333333-4444-5555-6666-777777777777"
  const log = await store.appendLog("old-n", { summary: "(auto) session ended without notes", tool: "claude", session })
  const draft = (text) => store.stringifyMd(`\n${text}\n`, { ws: "old-n", session: "s", tool: "claude", model: "m", created: "2026-01-01T00:00:00.000Z", close: [{ id: "ON-1", item: "Ship it", evidence: "shipped" }], add: [], unverified: [], decide: [] })
  const from = store.proposalsDir("old-n")
  await fs.mkdir(from, { recursive: true })
  for (const n of ["keep", "reject", "redraft", "rejected-there", "both"]) await fs.writeFile(path.join(from, `${n}.md`), draft(`Draft ${n}.`))

  const r = await mergeWorkstream("old-n", "new-n", { beforeTrash: async () => {
    // Other processes, after the merge copied what it found and before the source left:
    await store.appendLog("old-n", { summary: "A note saved during the merge.", closed: ["ON-1"] })
    await fs.writeFile(log, (await read(log)).replace("(auto) session ended without notes", "Filled in when the session ended."))
    await fs.rm(path.join(from, "reject.md"))
    await fs.rm(path.join(store.proposalsDir("new-n"), "rejected-there.md")) // thrown away in the target: not brought back
    await fs.rm(path.join(store.proposalsDir("new-n"), "both.md")) // thrown away in the target, and drafted again in the source: the new one moves
    await fs.writeFile(path.join(from, "both.md"), draft("Draft both, drafted again."))
    await fs.writeFile(path.join(from, "redraft.md"), draft("Draft redraft, drafted again."))
    await fs.writeFile(path.join(from, "new.md"), draft("Draft new."))
    await fs.writeFile(path.join(sum.QUEUE_DIR, "q-late.json"), JSON.stringify({ ws: "old-n", session: "s-late", tool: "claude", transcript: "/nowhere.jsonl", log, attempts: 0, token: "t" }))
  } })
  assert.deepEqual(r.late, { logs: 2, drafts: 4, jobs: 1 })
  assert.match(describeMerge(r).join("\n"), /meanwhile +2 session logs, 4 drafts, 1 queued summary changed in old-n while the merge ran and came along/)
  const logs = (await store.getWorkstream("new-n")).logs
  assert.deepEqual(logs.map((l) => l.summary).sort(), ["A note saved during the merge.", "Filled in when the session ended."])
  assert.deepEqual(logs.find((l) => /during the merge/.test(l.summary)).closed, ["NN-2"])
  const drafts = await sum.listProposals("new-n")
  assert.deepEqual(drafts.map((p) => p.summary).sort(), ["Draft both, drafted again.", "Draft keep.", "Draft new.", "Draft redraft, drafted again."])
  assert.ok(drafts.every((p) => p.ws === "new-n" && p.close[0].id === "NN-2"))
  const late = JSON.parse(await read(sum.QUEUE_DIR, "q-late.json"))
  assert.deepEqual([late.ws, late.log], ["new-n", path.join(store.wsDir("new-n"), "log", path.basename(log))])
  assert.notEqual(late.token, "t")
})

test("an item both had, closed in the target after a stopped run, stays closed when the merge is run again", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root ignores folder permissions")
  await mk("old-v", { prefix: "OV" })
  await mk("new-v", { prefix: "NV" })
  await store.addItem("new-v", "Send the contract")
  // The target's copy is older than the source's.
  const file = path.join(store.wsDir("new-v"), "open.md")
  await fs.writeFile(file, (await read(file)).replace(`added: ${store.today()}`, "added: 2026-01-05"))
  await store.addItem("old-v", "Send the contract")
  await fs.mkdir(store.proposalsDir("old-v"), { recursive: true })
  await fs.writeFile(path.join(store.proposalsDir("old-v"), "d.md"), store.stringifyMd("\nA draft.\n", { ws: "old-v", session: "s", tool: "claude", model: "m", created: "2026-01-01T00:00:00.000Z", close: [], add: [], unverified: [], decide: [] }))
  const drafts = store.proposalsDir("new-v")
  await fs.mkdir(drafts, { recursive: true })
  await fs.chmod(drafts, 0o555)
  try { await assert.rejects(mergeWorkstream("old-v", "new-v"), /stopped partway/) } finally { await fs.chmod(drafts, 0o755) }
  await store.closeItem("new-v", "NV-1", { note: "sent" })

  const r = await mergeWorkstream("old-v", "new-v")
  assert.deepEqual(r.items, [])
  assert.deepEqual(r.updated.map((u) => [u.from, u.id, u.what]), [["OV-1", "NV-1", "kept closed"]])
  assert.deepEqual((await itemsOf("new-v")).map((i) => [i.id, i.done]), [["NV-1", true]])
})

test("when the last check after the trash fails, the merge stands, says so, and a restore and second merge recover the rest", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root ignores folder permissions")
  await mk("old-w", { prefix: "OW" })
  await mk("new-w", { prefix: "NW" })
  await store.addItem("old-w", "One")
  const drafts = store.proposalsDir("new-w")
  await fs.mkdir(drafts, { recursive: true })
  let r
  try {
    r = await mergeWorkstream("old-w", "new-w", { beforeTrash: async () => {
      await store.appendLog("old-w", { summary: "Written while the merge ran." })
      await fs.mkdir(store.proposalsDir("old-w"), { recursive: true })
      await fs.writeFile(path.join(store.proposalsDir("old-w"), "late.md"), store.stringifyMd("\nDrafted while the merge ran.\n", { ws: "old-w", session: "s", tool: "claude", model: "m", created: "2026-01-01T00:00:00.000Z", close: [], add: [], unverified: [], decide: [] }))
      await fs.chmod(drafts, 0o555) // that draft can't be carried over
    } })
  } finally { await fs.chmod(drafts, 0o755) }
  assert.equal(r.applied, true)
  assert.match(r.lateError, /EACCES|EPERM/)
  assert.match(describeMerge(r).join("\n"), new RegExp(`The last check for notes written to old-w while the merge ran failed .*ws trash restore ${r.trash}, then merge again`))
  assert.equal((await item("new-w", "NW-1")).text, "One")
  assert.equal((await sum.listProposals("new-w")).length, 0)
  await store.restoreWorkstream(r.trash)
  const again = await mergeWorkstream("old-w", "new-w")
  assert.deepEqual([again.items.length, again.logs.length, again.drafts.length], [0, 0, 1])
  assert.deepEqual((await store.getWorkstream("new-w")).logs.map((l) => l.summary), ["Written while the merge ran."])
  assert.deepEqual((await sum.listProposals("new-w")).map((p) => p.summary), ["Drafted while the merge ran."])
})

test("a read-first source of the merged workstream that no longer exists is left behind, with a warning", async () => {
  const real = path.join(tmp, "real-notes.md")
  await fs.writeFile(real, "# Notes\n")
  // With sync on, a source whose folder isn't on this machine at all is on another one: it comes along.
  const away = path.join(tmp, "only-on-the-other-machine", "notes.md")
  await mk("old-x", { sources: [{ path: real }, { path: path.join(tmp, "deleted-long-ago.md") }, { path: away }] })
  await mk("new-x")
  const r = await mergeWorkstream("old-x", "new-x")
  assert.match(r.warnings.join("\n"), /A read-first source of old-x can't be found and is not added to new-x: .*deleted-long-ago\.md/)
  assert.deepEqual((await store.getWorkstream("new-x")).sources.map((s) => s.path), [real, away])
})

test("a stop after the source reached the trash says so, instead of saying it is still in place", async (t) => {
  await mk("old-y2", { prefix: "OY" })
  await mk("new-y2", { prefix: "NY" })
  await store.addItem("old-y2", "One")
  await fs.mkdir(store.proposalsDir("old-y2"), { recursive: true })
  // The drafts folder can't follow the workstream into the trash.
  const real = fs.rename
  t.mock.method(fs, "rename", async function (a, b) {
    if (String(a) === store.proposalsDir("old-y2")) throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" })
    return real.call(fs, a, b)
  })
  let said
  await assert.rejects(mergeWorkstream("old-y2", "new-y2"), (e) => { said = e.message; return /stopped at its last step: EBUSY/.test(said) && /is in the trash/.test(said) && !/still in place/.test(said) })
  t.mock.restoreAll()
  assert.equal((await item("new-y2", "NY-1")).text, "One")
  // The way out the message gives works, and no lock of the merge comes back with the folder.
  const entry = (await store.listTrash()).find((x) => x.id === "old-y2")
  assert.ok(said.includes(`ws trash restore ${entry.name}`))
  await store.restoreWorkstream(entry.name) // with the drafts folder that stayed behind still there
  assert.deepEqual((await fs.readdir(store.wsDir("old-y2"))).filter((n) => n.endsWith(".lock")), [])
  const r = await mergeWorkstream("old-y2", "new-y2")
  assert.deepEqual([r.applied, r.items.length], [true, 0])
})

test("a note that arrives just as its workstream leaves fails, says where it went, and leaves no empty folder behind", async (t) => {
  await mk("old-o", { prefix: "OO" })
  await mk("new-o", { prefix: "NO" })
  await mk("old-p", { prefix: "OP" })
  await mk("new-p", { prefix: "NP" })
  // The merge lands between a writer looking the workstream up and making its log folder.
  const real = fs.mkdir
  const racing = new Map([[path.join(store.wsDir("old-o"), "log"), "new-o"], [path.join(store.wsDir("old-p"), "log"), "new-p"]])
  t.mock.method(fs, "mkdir", async function (dir, ...rest) {
    const into = racing.get(String(dir))
    if (into) { racing.delete(String(dir)); await mergeWorkstream(path.basename(path.dirname(String(dir))), into) }
    return real.call(fs, dir, ...rest)
  })
  await assert.rejects(store.appendLog("old-o", { summary: "Too late." }), /No workstream "old-o": it was merged into "new-o"/)
  // A session ending at that moment is matched again, and filed where the workstream went.
  const r = await cap.captureSession({ tool: "claude", session_id: "sess-race", transcript_path: await transcript("race"), cwd: dirOf("hub"), wsId: "old-p" })
  t.mock.restoreAll()
  assert.equal(r.ws, "new-p")
  for (const id of ["old-o", "old-p"]) await assert.rejects(fs.access(store.wsDir(id)), /ENOENT/)
  const trashed = (await store.listTrash()).find((x) => x.id === "old-o")
  await store.restoreWorkstream(trashed.name) // nothing in the way
  await store.getWorkstream("old-o")
})

test("a workstream deleted while a session-end hook holds its log: the session is matched again, not lost to an error", async (t) => {
  await mk("gone-z")
  const owner = path.join(store.wsDir("gone-z"), "log", ".capture.lock", "owner")
  const real = fs.writeFile
  let fired = false
  t.mock.method(fs, "writeFile", async function (file, ...rest) {
    const out = await real.call(fs, file, ...rest)
    if (!fired && String(file) === owner) { fired = true; await store.deleteWorkstream("gone-z") }
    return out
  })
  const r = await cap.captureSession({ tool: "claude", session_id: "sess-gone", transcript_path: await transcript("gone", [{ name: "Edit", input: { file_path: path.join(dirOf("gone-z"), "x.md") } }]), cwd: dirOf("gone-z"), wsId: "gone-z" })
  t.mock.restoreAll()
  assert.equal(fired, true)
  assert.notEqual(r.ws, "gone-z")
  await assert.rejects(fs.access(store.wsDir("gone-z")), /ENOENT/)
})

test("an id merged, made again and merged somewhere else leads to the latest place", async () => {
  for (const [first, second] of [["aaa-q", "zzz-q"], ["zzz-r", "aaa-r"]]) {
    const old = `old-${first.slice(-1)}`
    await mk(old); await mk(first); await mk(second)
    await mergeWorkstream(old, first)
    await sleep(5)
    await mk(old)
    await mergeWorkstream(old, second)
    const list = await store.listWorkstreams({ logs: false })
    assert.equal(store.mergedInto(list, old), second)
    assert.equal(store.mergedInto([...list].reverse(), old), second) // not a matter of which is listed first
    await assert.rejects(store.getWorkstream(old), new RegExp(`merged into "${second}"`))
  }
})

test("ancestry carried along by a later merge keeps the newest entry for an id", async () => {
  for (const id of ["anc", "first-y", "second-y", "third-y"]) await mk(id)
  await mergeWorkstream("anc", "first-y")
  await sleep(5); await mk("anc"); await mergeWorkstream("anc", "second-y")
  await sleep(5); await mk("anc"); await mergeWorkstream("anc", "third-y")
  await sleep(5)
  await mergeWorkstream("third-y", "first-y") // first-y had an entry for anc already: the older one
  const list = await store.listWorkstreams({ logs: false })
  assert.equal(store.mergedInto(list, "anc"), "first-y")
  assert.equal(store.mergedInto([...list].reverse(), "anc"), "first-y")
})

test("a summary queued for a workstream merged elsewhere (another machine's queue) is drafted for where it went", async () => {
  const server = http.createServer((req, res) => {
    req.resume()
    req.on("end", () => {
      res.setHeader("content-type", "application/json")
      if (req.url.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "fake-model" }] }))
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: "Did the work.", close: [], add: [] }) }, finish_reason: "stop" }] }))
    })
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  try {
    await mk("old-t", { prefix: "OT" })
    await mk("new-t", { prefix: "NT" })
    const session = "44444444-5555-6666-7777-888888888888"
    const log = await store.appendLog("old-t", { summary: "(auto) session ended without notes", tool: "claude", session })
    await store.appendLog("new-t", { summary: "The target's own note under the same name.", tool: "claude", session: "44444444-5555-6666-7777-000000888888" })
    await mergeWorkstream("old-t", "new-t")
    const t = path.join(tmp, "queued.jsonl")
    await fs.writeFile(t, [
      { type: "user", timestamp: "2099-01-01T10:00:00Z", message: { content: "please do the thing " + "x".repeat(250) } },
      { type: "assistant", timestamp: "2099-01-01T10:01:00Z", message: { content: [{ type: "text", text: "Done and verified." }] } },
    ].map((r) => JSON.stringify(r)).join("\n") + "\n")
    const cfg = { url: `http://127.0.0.1:${server.address().port}/v1`, model: "fake-model", timeoutMs: 10_000, apiKey: null, extraBody: {} }
    const r = await sum.processJob({ ws: "old-t", session, tool: "claude", transcript: t, log }, cfg)
    assert.equal(path.dirname(r.file), store.proposalsDir("new-t"))
    const [p] = await sum.listProposals("new-t")
    assert.equal(p.ws, "new-t")
    const moved = (await store.getWorkstream("new-t")).logs.find((l) => l.session === session)
    assert.equal(path.basename(p.log), path.basename(moved.file))
    assert.equal(moved.merged_from, "old-t")
    // The same session left a log in both, under one file name: the copy the merge made gets
    // another name, and it is the one the summary belongs to, not the target's own.
    await mk("old-t2", { prefix: "OTT" })
    await mk("new-t2", { prefix: "NTT" })
    const s2 = "55555555-5555-6666-7777-999999999999"
    const theirs = await store.appendLog("old-t2", { summary: "(auto) session ended without notes", tool: "claude", session: s2 })
    const own = await store.appendLog("new-t2", { summary: "What the session noted in the target itself.", tool: "claude", session: s2 })
    assert.equal(path.basename(own), path.basename(theirs))
    await mergeWorkstream("old-t2", "new-t2")
    await sum.processJob({ ws: "old-t2", session: s2, tool: "claude", transcript: t, log: theirs }, cfg)
    const [p2] = await sum.listProposals("new-t2")
    const copy = (await store.getWorkstream("new-t2")).logs.find((l) => l.session === s2 && l.merged_from === "old-t2")
    assert.notEqual(path.basename(copy.file), path.basename(own))
    assert.equal(path.basename(p2.log), path.basename(copy.file))
    // Still dropped when the workstream is simply gone.
    assert.deepEqual(await sum.processJob({ ws: "never-was", session, tool: "claude", transcript: t }, cfg), { skipped: "workstream no longer exists" })
  } finally { server.close() }
})

test("the fingerprint covers what moves, not only what the preview prints", async () => {
  await mk("old-u", { prefix: "OU" })
  await mk("new-u", { prefix: "NU" })
  await store.addItem("new-u", "The target's own")
  await store.addItem("old-u", "One")
  const log = await store.appendLog("old-u", { summary: "The note as previewed." })
  const p = await mergeWorkstream("old-u", "new-u", { dryRun: true })
  await fs.writeFile(log, (await read(log)).replace("as previewed", "rewritten since"))
  const q = await mergeWorkstream("old-u", "new-u", { dryRun: true })
  assert.deepEqual(describeMerge(q), describeMerge(p)) // the same preview on screen
  assert.notEqual(q.fingerprint, p.fingerprint)
  await assert.rejects(mergeWorkstream("old-u", "new-u", { expect: p.fingerprint }), /changed since the merge was shown/)
  // A change to the target that doesn't touch what moves leaves the approval standing.
  await store.closeItem("new-u", "NU-1")
  assert.equal((await mergeWorkstream("old-u", "new-u", { expect: q.fingerprint })).applied, true)
})

test("a session of a merged workstream whose folder lies inside another workstream's follows the merge, not the folder", async () => {
  await mk("nest-a", { prefix: "NA" })
  const sub = path.join(dirOf("nest-a"), "sub")
  await fs.mkdir(sub, { recursive: true })
  await store.createWorkstream("nest-b", { title: "Nested", cwd: sub })
  await store.updateWorkstream("nest-b", (data) => { data.prefix = "NB" })
  await mk("nest-c", { prefix: "NC" })
  assert.match(await cap.startContext({ tool: "claude", session_id: "sess-nested", cwd: sub }), /workstream "nest-b"/)
  await mergeWorkstream("nest-b", "nest-c")
  // With nest-b gone, nest-a's folder contains the session's: the start record still decides.
  let r = await cap.captureSession({ tool: "claude", session_id: "sess-nested", cwd: sub,
    transcript_path: await transcript("nested", [{ name: "Edit", input: { file_path: path.join(sub, "x.md") } }]) })
  assert.equal(r.ws, "nest-c")
  // A session that starts there after the merge is the folder's.
  assert.match(await cap.startContext({ tool: "claude", session_id: "sess-nested-later", cwd: sub }), /workstream "nest-a"/)
  r = await cap.captureSession({ tool: "claude", session_id: "sess-nested-later", cwd: sub,
    transcript_path: await transcript("nested-later", [{ name: "Edit", input: { file_path: path.join(sub, "y.md") } }]) })
  assert.equal(r.ws, "nest-a")
})

test("the fingerprint covers which read-first sources would be added, not only how many", async () => {
  const one = path.join(tmp, "fp-one.md"), two = path.join(tmp, "fp-two.md")
  await fs.writeFile(one, "# One\n")
  await fs.writeFile(two, "# Two\n")
  await mk("fp-a", { sources: [{ path: one }] })
  await mk("fp-b")
  const p = await mergeWorkstream("fp-a", "fp-b", { dryRun: true })
  await store.updateWorkstream("fp-a", (data) => { data.sources = [{ path: two }] })
  const q = await mergeWorkstream("fp-a", "fp-b", { dryRun: true })
  assert.deepEqual(describeMerge(q), describeMerge(p)) // "1 read-first source added" both times
  assert.notEqual(q.fingerprint, p.fingerprint)
  await assert.rejects(mergeWorkstream("fp-a", "fp-b", { expect: p.fingerprint }), /changed since the merge was shown/)
  assert.deepEqual((await store.getWorkstream("fp-b")).sources || [], [])
})

test("an id whose workstream is there but can't be read still means itself", async () => {
  await mk("unr-a", { prefix: "UA" })
  await mk("unr-b", { prefix: "UB" })
  await mergeWorkstream("unr-a", "unr-b")
  assert.equal(store.mergedInto(await store.listWorkstreams({ logs: false }), "unr-a"), "unr-b")
  // Made again, then its WORKSTREAM.md damaged: it drops out of the list, but it is not gone.
  await mk("unr-a", { prefix: "UA" })
  const file = path.join(store.wsDir("unr-a"), "WORKSTREAM.md")
  await fs.writeFile(file, "---\ntitle: [not closed\n---\n")
  const list = await store.listWorkstreams({ logs: false, broken: [] })
  assert.equal(list.some((w) => w.id === "unr-a"), false)
  assert.equal(store.mergedInto(list, "unr-a"), null)
  await fs.rm(store.wsDir("unr-a"), { recursive: true })
})

// ------------------------------------------------------------ CLI and MCP
test("ws merge --json never asks: without --yes it stops and prints nothing to stdout", async () => {
  await mk("jq-a", { prefix: "JA" })
  await mk("jq-b", { prefix: "JB" })
  const r = ws("merge", "jq-a", "jq-b", "--json")
  assert.notEqual(r.status, 0)
  assert.equal(r.stdout, "")
  assert.match(r.stderr, /Nothing was changed\. With --json: --dry-run shows what would move, --yes merges\./)
  assert.equal((await store.getWorkstream("jq-a")).id, "jq-a")
  assert.equal(JSON.parse(ws("merge", "jq-a", "jq-b", "--json", "--dry-run").stdout).applied, false)
  assert.equal(JSON.parse(ws("merge", "jq-a", "jq-b", "--json", "--yes").stdout).applied, true)
})

test("ws merge: shows the preview, changes nothing without --yes, then merges", async () => {
  await mk("old-z", { prefix: "OZ" })
  await mk("new-z", { prefix: "NZ" })
  await store.addItem("old-z", "From the old one")
  let r = ws("merge", "old-z", "new-z", "--dry-run")
  assert.equal(r.status, 0)
  assert.match(r.stdout, /Merge old-z \(Title of old-z\) \[active\] into new-z/)
  assert.match(r.stdout, /items +1 open item and 0 closed move, as NZ-1/)
  assert.match(r.stdout, /old-z then goes to the trash as it is/)
  r = ws("merge", "old-z", "new-z") // no terminal to answer the question
  assert.equal(r.status, 1)
  assert.match(r.stderr, /Nothing was changed\. To merge: ws merge old-z new-z --yes/)
  assert.equal((await itemsOf("new-z")).length, 0)
  assert.equal(ws("merge", "old-z").status, 1)
  assert.match(ws("merge", "old-z", "new-z", "--force").stderr, /unknown option --force/)
  assert.equal(JSON.parse(ws("merge", "old-z", "new-z", "--dry-run", "--json").stdout).applied, false)

  r = ws("merge", "old-z", "new-z", "--yes")
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /Merged\. old-z is in the trash as it was \(ws trash restore old-z__/)
  assert.equal((await item("new-z", "NZ-1")).text, "From the old one")
  assert.match(ws("show", "old-z").stderr, /merged into "new-z"/)
  assert.equal(ws("set", "new-z", "merged_from=x").status, 1)
})

test("ws_merge (MCP): a preview first, and only the previewed merge is applied", async () => {
  await mk("old-m", { prefix: "OM" })
  await mk("new-m", { prefix: "NM" })
  await mk("team-m", { prefix: "TM" })
  await store.addItem("old-m", "Carried over")
  const client = new Client({ name: "test", version: "0" })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../mcp/server.mjs", import.meta.url))], env: { ...process.env } }))
  after(() => client.close())
  const call = async (args) => {
    const r = await client.callTool({ name: "ws_merge", arguments: args })
    return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError }
  }
  const p = await call({ from: "old-m", into: "new-m" })
  assert.equal(p.isError, false, p.text)
  assert.match(p.text, /^Preview; nothing has changed\./)
  const fingerprint = p.text.match(/fingerprint: ([0-9a-f]{16})/)[1]
  assert.equal((await itemsOf("new-m")).length, 0)

  const wrong = await call({ from: "old-m", into: "new-m", fingerprint: "0".repeat(16) })
  assert.equal(wrong.isError, true)
  assert.match(wrong.text, /changed since the merge was shown/)
  const shared = await call({ from: "old-m", into: "team-m" }) // no way to cross a share from here
  assert.equal(shared.isError, true)
  assert.match(shared.text, /sync to different places/)

  const done = await call({ from: "old-m", into: "new-m", fingerprint })
  assert.equal(done.isError, false, done.text)
  assert.match(done.text, /Done\. old-m is in the trash as it was: ws trash restore old-m__/)
  assert.equal((await item("new-m", "NM-1")).text, "Carried over")
})
