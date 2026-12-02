// The review queue: a close whose own reason says the work wasn't done is not verified;
// the session-start note counts drafts without quoting them; and the MCP review tools show
// drafts as unreviewed text and act only on the exact draft they showed.
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { mkTmp } from "./tmp.mjs"

const tmp = await mkTmp("ws-review-")
process.env.WS_ROOT = path.join(tmp, "root")
process.env.WS_NO_SPAWN = "1"
const store = await import("../lib/store.mjs")
const sum = await import("../lib/summarize.mjs")
const cap = await import("../lib/capture.mjs")

const site = path.join(tmp, "site")
await fs.mkdir(site, { recursive: true })
await store.createWorkstream("site", { title: "Site", cwd: site, prefix: "ST" })

const client = new Client({ name: "test", version: "0" })
await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../mcp/server.mjs", import.meta.url))], env: { ...process.env } }))
after(() => client.close())
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args })
  return { text: r.content.map((c) => c.text).join("\n"), isError: !!r.isError }
}

async function draft(session, fields, summary = "DRAFT-WORDING model summary.") {
  const log = await store.appendLog("site", { summary: "(auto) untitled", session, source: "hook" })
  const file = path.join(store.proposalsDir("site"), `${session}.md`)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, store.stringifyMd(`\n${summary}\n`, { ws: "site", session, tool: "claude", log, model: "m", created: new Date().toISOString(), close: [], add: [], unverified: [], decide: [], ...fields }))
  return (await sum.listProposals("site")).find((p) => p.session === session)
}
const fingerprintIn = (text) => text.match(/fingerprint: ([0-9a-f]{16})/)[1]

test("a close whose own reason says the work wasn't done is unverified", () => {
  const open = [{ id: "ST-1", text: "Email the caterer the menu and confirm the headcount with them" }]
  const quote = "The menu is attached to a new email to the caterer, saved in Drafts."
  const digest = `USER: please sort out the caterer\nASSISTANT: ${quote}\n`
  const propose = (why) => sum.validateProposal(JSON.stringify({ summary: "x", close: [{ id: "ST-1", quote, why }] }), open, digest)

  for (const why of [
    "The email was written, but the user did not send it, and the headcount was not confirmed.",
    "The email hasn't been sent yet.",
    "The email was drafted; the headcount still needs to be confirmed.",
    "Drafted only; the headcount was never confirmed.",
    "The menu email is written but not sent.",
    "The change is untested.",
  ]) {
    const p = propose(why)
    assert.deepEqual(p.close, [], why)
    assert.deepEqual(p.unverified.map((u) => [u.id, u.failed]), [["ST-1", "the model's own reason says part of the work wasn't done"]], why)
  }
  // Reasons that report success keep the close verified, including ones that say what was
  // wrong before or have a "not" in them.
  for (const why of [
    "The email to the caterer was sent with the menu, and the headcount was confirmed.",
    "The menu went out; the mailer does not send duplicates any more.",
    "Sent and confirmed; the earlier bounce was not reproduced afterwards.",
    "The attachment was broken at first; fixed, sent and confirmed.",
    "",
  ]) {
    const p = propose(why)
    assert.deepEqual(p.close.map((c) => c.id), ["ST-1"], why)
    assert.deepEqual(p.unverified, [], why)
  }
  // Only an action that wasn't carried out, or a defect in the present tense, counts.
  const notDone = ["Tests were not run.", "It could not be verified on staging.", "The deploy is still broken", "Not yet fixed", "the page still fails to load",
    "The form submits now, but the confirmation email was not sent.", "The email was not sent before the deadline",
    // A "now" or "initially" elsewhere in the clause excuses nothing.
    "The email is now drafted and was not sent.", "The deploy is still broken now.", "Initially drafted, and was not sent", "It used to fail and was not fixed",
    "The email was not sent and the draft is now in Drafts", "The script is not working any more", "The check is not passing now",
    "The fix described earlier was not deployed"]
  const done = ["0 failed, 12 passed.", "Fixed the failing test and deployed.", "The nav was broken at 375px; fixed and verified", "2 failing tests now pass",
    "The build did not work before; it does now", "The duplicate email is never sent now", "The link is no longer broken",
    "Previously the page was not tested on mobile; this session tested it at 375px and it passes.",
    "The tests that were not passing now pass", "The sync was not working and now works", "The job did not run at first; rerun and green", "The reminder is not sent any more"]
  for (const s of notDone) assert.equal(sum.reasonSaysNotDone(s), true, s)
  for (const s of done) assert.equal(sum.reasonSaysNotDone(s), false, s)
})

test("the session-start note says how many drafts wait, and never quotes one", async () => {
  assert.doesNotMatch(await cap.startContext({ cwd: site }), /drafted session/)
  await draft("note-1", { add: [{ text: "DRAFT-WORDING follow-up", waiting: null }] })
  const one = await cap.startContext({ cwd: site })
  assert.match(one, /1 drafted session summary waits for the user's review/)
  await draft("note-2", {})
  const two = await cap.startContext({ cwd: site })
  assert.match(two, /2 drafted session summaries wait for the user's review/)
  assert.doesNotMatch(two, /DRAFT-WORDING/)
  // A damaged draft still counts as a file to look at and never breaks the note.
  await fs.writeFile(path.join(store.proposalsDir("site"), "broken.md"), "---\nclose: {\n---\n")
  assert.match(await cap.startContext({ cwd: site }), /3 drafted session summaries/)
  await fs.rm(path.join(store.proposalsDir("site"), "broken.md"))
  for (const s of ["note-1", "note-2"]) await sum.rejectProposal((await sum.listProposals("site")).find((p) => p.session === s))
})

test("a draft written on another machine is accepted here: its log is found by name", async () => {
  const p = await draft("other-machine", {})
  // The drafting machine keeps its data somewhere else, so the stored path doesn't exist here.
  const { data, content } = store.parseMd(await fs.readFile(p.file, "utf-8"))
  const far = `/home/someone/data/ws/site/log/${path.basename(p.log)}`
  await fs.writeFile(p.file, store.stringifyMd(content, { ...data, log: far }))
  const moved = (await sum.listProposals("site")).find((x) => x.session === "other-machine")
  assert.equal(moved.log, far)
  const r = await sum.acceptProposal(moved)
  assert.deepEqual(r.skipped, [])
  assert.match(await fs.readFile(p.log, "utf-8"), /DRAFT-WORDING model summary\./)
  assert.equal((await sum.listProposals("site")).some((x) => x.session === "other-machine"), false)
})

test("rejecting a draft and ignoring an inbox row count as changes to sync", async () => {
  const p = await draft("to-reject", {})
  store.clearDirty()
  await sum.rejectProposal(p)
  assert.equal(store.isDirty(), true, "reject")
  await fs.mkdir(cap.INBOX_DIR, { recursive: true })
  const row = path.join(cap.INBOX_DIR, "2026-01-02_row.md")
  await fs.writeFile(row, store.stringifyMd("\n(auto) untitled\n", { session: "row", tool: "claude", cwd: path.join(tmp, "nowhere") }))
  store.clearDirty()
  await cap.ignoreInbox((await cap.listInbox()).find((e) => e.file === row))
  assert.equal(store.isDirty(), true, "ignore")
})

test("ws_review lists and shows drafts as unreviewed text", async () => {
  assert.match((await call("ws_review")).text, /Nothing to review/)
  const item = await store.addItem("site", "Compress the hero image")
  const gone = await store.addItem("site", "ALREADY-CLOSED-ITEM text")
  await draft("show-1", {
    close: [{ id: item.id, item: "Compress the hero image", evidence: '"hero.jpg is now 180 KB": compressed and checked' }, { id: gone.id, item: "ALREADY-CLOSED-ITEM text", evidence: "x" }],
    unverified: [{ id: gone.id, item: "ALREADY-CLOSED-ITEM text", evidence: "y", failed: "quote not found in the session" }],
    add: [{ text: "Add a sitemap", waiting: "Lee" }],
    decide: [{ text: "Use WebP everywhere", why: "smaller", rejected: [], quote: "yes, use WebP everywhere" }],
  })
  await store.closeItem("site", gone.id)

  const list = (await call("ws_review")).text
  assert.match(list, /1 draft\(s\) wait for the user's review/)
  assert.match(list, /- site: 1/)
  assert.doesNotMatch(list, /DRAFT-WORDING|Add a sitemap/, "the count never quotes a draft")

  const show = (await call("ws_review", { id: "site" })).text
  assert.match(show, /^Unreviewed draft written by a local model/)
  assert.match(show, /fingerprint: [0-9a-f]{16}/)
  assert.match(show, new RegExp(`close ${item.id} Compress the hero image\\n    evidence: "hero.jpg is now 180 KB"`))
  assert.match(show, /add: Add a sitemap \(waiting on Lee\)/)
  assert.match(show, /decide: Use WebP everywhere/)
  // Closed means closed: the item closed since the draft was made is not shown as work to close.
  assert.doesNotMatch(show, /ALREADY-CLOSED-ITEM/)
  assert.match(show, /2 suggested close\(s\) left out: those items are no longer open/)
  assert.match((await call("ws_review", { id: "site", session: "nope" })).text, /No draft for session nope/)
})

test("ws_review_act acts only on the draft that was shown", async () => {
  const show = (await call("ws_review", { id: "site", session: "show-1" })).text
  const fingerprint = fingerprintIn(show)
  // Without the fingerprint, or with a made-up one, nothing happens.
  assert.ok((await call("ws_review_act", { id: "site", session: "show-1", action: "accept" })).isError)
  const wrong = await call("ws_review_act", { id: "site", session: "show-1", action: "accept", fingerprint: "0".repeat(16) })
  assert.match(wrong.text, /This draft changed since it was shown/)
  // The draft is replaced (the session was summarized again): the old fingerprint is refused.
  const before = (await store.readOpen("site")).items.length
  await draft("show-1", { add: [{ text: "A different follow-up", waiting: null }] })
  const stale = await call("ws_review_act", { id: "site", session: "show-1", action: "accept", fingerprint })
  assert.match(stale.text, /This draft changed since it was shown/)
  assert.equal((await store.readOpen("site")).items.length, before, "nothing was applied")

  const fresh = fingerprintIn((await call("ws_review", { id: "site", session: "show-1" })).text)
  const ok = await call("ws_review_act", { id: "site", session: "show-1", action: "accept", fingerprint: fresh })
  assert.match(ok.text, /Applied to site: closed none; added ST-\d+; decided none/)
  assert.ok((await store.readOpen("site")).items.some((i) => i.text === "A different follow-up"))
  assert.match((await call("ws_review")).text, /Nothing to review/)
})

test("ws_review_act: unverified closes apply only when confirmed; reject deletes the draft", async () => {
  const a = await store.addItem("site", "Write the launch post")
  const b = await store.addItem("site", "Book the venue")
  const fields = {
    close: [{ id: a.id, item: "Write the launch post", evidence: '"the post is published": done' }],
    unverified: [{ id: b.id, item: "Book the venue", evidence: "venue booked by phone", failed: "quote not found in the session" }],
  }
  await draft("act-1", fields)
  let fp = fingerprintIn((await call("ws_review", { id: "site", session: "act-1" })).text)
  const plain = await call("ws_review_act", { id: "site", session: "act-1", action: "accept", fingerprint: fp })
  assert.match(plain.text, new RegExp(`closed ${a.id};`))
  let items = (await store.readOpen("site")).items
  assert.equal(items.find((i) => i.id === b.id).done, false, "an unverified close stays open unless confirmed")

  const c = await store.addItem("site", "Order the banners")
  await draft("act-2", { unverified: [{ id: c.id, item: "Order the banners", evidence: "ordered", failed: "quote too short" }] })
  fp = fingerprintIn((await call("ws_review", { id: "site", session: "act-2" })).text)
  const confirmed = await call("ws_review_act", { id: "site", session: "act-2", action: "accept", fingerprint: fp, confirm: [c.id.toLowerCase()] })
  assert.match(confirmed.text, new RegExp(`closed ${c.id};`))

  await draft("act-3", { add: [{ text: "NEVER-ADDED follow-up", waiting: null }] })
  fp = fingerprintIn((await call("ws_review", { id: "site", session: "act-3" })).text)
  assert.match((await call("ws_review_act", { id: "site", session: "act-3", action: "reject", fingerprint: fp })).text, /Rejected the draft/)
  assert.equal((await sum.listProposals("site")).length, 0)
  assert.ok(!(await store.readOpen("site")).items.some((i) => /NEVER-ADDED/.test(i.text)))
  assert.match((await call("ws_review_act", { id: "site", session: "act-3", action: "reject", fingerprint: fp })).text, /No draft for session act-3/)
})

test("a draft written before the reason was checked gets the same treatment when shown and accepted", async () => {
  const a = await store.addItem("site", "Email the caterer the menu")
  const b = await store.addItem("site", "Email the florist the colours")
  const evidence = '"The menu is attached to a new email, saved in Drafts.": The email was written, but the user did not send it.'
  for (const [session, item] of [["old-1", a], ["old-2", b]]) await draft(session, { close: [{ id: item.id, item: item.text, evidence }] })
  assert.equal(sum.closeDoubt({ evidence }), "the model's own reason says part of the work wasn't done")
  assert.equal(sum.closeDoubt({ evidence: '"the email went out at 10:02": sent and confirmed' }), null)
  assert.equal(sum.closeDoubt({ evidence: '"I did not send the old one, the new email went out"' }), null, "a quote alone was already checked when the draft was made")

  const show = (await call("ws_review", { id: "site", session: "old-1" })).text
  assert.match(show, new RegExp(`unverified close ${a.id} Email the caterer the menu\\n    failed check: the model's own reason says part of the work wasn't done`))
  assert.doesNotMatch(show, new RegExp(`^close ${a.id}`, "m"))

  // Accepted as it stands: the item stays open and the result says why.
  const plain = await call("ws_review_act", { id: "site", session: "old-1", action: "accept", fingerprint: fingerprintIn(show) })
  assert.match(plain.text, new RegExp(`closed none;[\\s\\S]*Skipped: ${a.id}: the model's own reason says part of the work wasn't done; left open`))
  assert.equal((await store.readOpen("site")).items.find((i) => i.id === a.id).done, false)
  // Confirmed by the reviewer: closed, and recorded as confirmed.
  const fp = fingerprintIn((await call("ws_review", { id: "site", session: "old-2" })).text)
  const ticked = await call("ws_review_act", { id: "site", session: "old-2", action: "accept", fingerprint: fp, confirm: [b.id] })
  assert.match(ticked.text, new RegExp(`closed ${b.id};`))
  assert.match((await store.readOpen("site")).items.find((i) => i.id === b.id).closed, /reviewer confirmed/)
})
