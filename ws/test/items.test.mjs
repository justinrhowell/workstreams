// Item IDs that name one item (unique prefixes), open items that don't drop out of sight when
// a workstream is finished, and `ws item move`: one item to another workstream, safely for a
// later merge of the two and for sync.
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { mkTmp } from "./tmp.mjs"

const tmp = await mkTmp("ws-items-")
process.env.WS_ROOT = path.join(tmp, "root")
process.env.WS_NO_SPAWN = "1"
await fs.mkdir(process.env.WS_ROOT, { recursive: true })
await fs.writeFile(path.join(process.env.WS_ROOT, "config.json"), JSON.stringify({ sync: { machine: "test", auto: false, shares: [{ name: "team", match: ["team-*"] }] } }))
const store = await import("../lib/store.mjs")
const { moveItem, mergeWorkstream } = await import("../lib/combine.mjs")
const { mergeOpenText } = await import("../lib/merge.mjs")
const { search, formatResult } = await import("../lib/search.mjs")

const BIN = fileURLToPath(new URL("../bin/ws.mjs", import.meta.url))
const ws = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf-8", env: { ...process.env } })
const mk = async (id, fields = {}) => { await fs.mkdir(path.join(tmp, id), { recursive: true }); return store.createWorkstream(id, { title: `Title of ${id}`, cwd: path.join(tmp, id), ...fields }) }
const itemsOf = async (id) => (await store.readOpen(id)).items
const item = async (id, itemId) => (await itemsOf(id)).find((i) => i.id === itemId)

test("a new workstream gets a prefix no other has; one that is taken is refused, on create and on change", async () => {
  assert.equal((await mk("north-star")).prefix, "NS")
  // Same initials: more letters of the last word, written into the file so every machine reads the same.
  const second = await mk("night-shift")
  assert.equal(second.prefix, "NSH")
  assert.equal(second.data.prefix, "NSH")
  assert.equal((await store.addItem("night-shift", "First")).id, "NSH-1")
  assert.equal((await mk("nice-shoes")).prefix, "NSHO")
  assert.equal((await mk("n-s")).prefix, "NS2") // nothing left to spell out: a number
  assert.equal((await mk("north-star-two")).data.prefix, undefined) // NST is free: nothing to write down

  await assert.rejects(mk("new-site", { prefix: "ns" }), /prefix NS is north-star's: its items are NS-1, NS-2/)
  await assert.rejects(store.getWorkstream("new-site"), /No workstream/) // nothing was created
  await assert.rejects(store.updateWorkstream("night-shift", { prefix: "NS" }), /prefix NS is north-star's/)
  await store.updateWorkstream("night-shift", { prefix: "nsh" }) // its own: fine
  await store.updateWorkstream("north-star", { prefix: "NS" })
  const cli = ws("set", "nice-shoes", "prefix=NS2")
  assert.notEqual(cli.status, 0)
  assert.match(cli.stderr, /prefix NS2 is n-s's/)
  // An archived workstream's IDs are still in logs and notes: its prefix stays its own.
  await store.archiveWorkstream("n-s")
  await assert.rejects(mk("nova-sun", { prefix: "NS2" }), /prefix NS2 is n-s's/)
})

test("workstreams that already share a prefix keep working; doctor lists them without failing", async () => {
  // Data from before the rule: two workstreams on one prefix.
  await mk("big-boat")
  await mk("blue-bird")
  await store.updateWorkstream("blue-bird", (data) => { data.prefix = "BB" })
  assert.deepEqual(store.prefixClashes(await store.listWorkstreams({ logs: false })), [{ prefix: "BB", ids: ["big-boat", "blue-bird"] }])
  // Every other change still saves, also one that repeats the prefix it has.
  await store.updateWorkstream("blue-bird", { title: "Blue Bird", prefix: "BB" })
  assert.equal((await store.addItem("blue-bird", "Still works")).id, "BB-1")
  const doc = ws("doctor", "blue-bird")
  assert.equal(doc.status, 0, doc.stdout + doc.stderr)
  assert.match(doc.stdout, /✓ blue-bird\n\s+warn:\s+item prefix BB is also big-boat's, so an ID like BB-1 can name two items/)
  assert.deepEqual(JSON.parse(ws("doctor", "--overlap", "--json").stdout).shared_prefix, [{ prefix: "BB", workstreams: ["big-boat", "blue-bird"] }])
  // Moving one of them off it is the fix; new items then get their own IDs.
  await store.updateWorkstream("blue-bird", { prefix: "BLB" })
  assert.equal((await store.addItem("blue-bird", "After the change")).id, "BLB-2")
  assert.deepEqual(store.prefixClashes(await store.listWorkstreams({ logs: false })), [])
  // blue-bird's first item is still BB-1, so... that one is big-boat's prefix anyway. A prefix
  // that is nobody's setting any more but still in old item IDs is not free either.
  await mk("green-gate")
  await store.addItem("green-gate", "Old numbering") // GG-1
  await store.updateWorkstream("green-gate", { prefix: "GGA" })
  await assert.rejects(mk("good-grief", { prefix: "GG" }), /prefix GG is still in green-gate's item IDs/)
  await assert.rejects(store.updateWorkstream("blue-bird", { prefix: "gg" }), /prefix GG is still in green-gate's item IDs/)
  assert.equal((await mk("grand-game")).prefix, "GGAM") // GG and GGA are both spoken for
})

test("open items left in a done or archived workstream are said when it is finished, and counted where they no longer list", async () => {
  await mk("old-launch")
  await store.addItem("old-launch", "Send the final invoice")
  await store.addItem("old-launch", "Hand over the logins", { waiting: "Dana" })
  await mk("tidy-up")
  await store.addItem("tidy-up", "Only one, and it gets closed")
  await store.closeItem("tidy-up", "TU-1")

  // Nothing to say while it is listed, or when nothing is open.
  assert.deepEqual((await store.openLeft("old-launch")).open, [])
  assert.equal(ws("set", "tidy-up", "status=done").stdout, "Updated tidy-up: status\n")
  const done = ws("set", "old-launch", "status=done")
  assert.equal(done.status, 0, done.stderr)
  assert.match(done.stdout, /Note: old-launch is done with 2 open items \(OL-1, OL-2\)\. They no longer show in ws ls or ws waiting: close them, or move each to the workstream that carries on \(ws item move old-launch <ITEM> <to>\)/)
  assert.deepEqual((await store.openLeft("old-launch")).open.map((i) => i.id), ["OL-1", "OL-2"])

  // `ws ls` says what its default listing leaves out; --json keeps its shape; --all needs no footer.
  const ls = ws("ls")
  assert.match(ls.stdout, /Not listed: \d+ open items? \(.*2 in 1 done.*\)\. ws ls --all/)
  assert.ok(Array.isArray(JSON.parse(ws("ls", "--json").stdout)))
  assert.doesNotMatch(ws("ls", "--all").stdout, /Not listed/)

  const arch = ws("archive", "old-launch")
  assert.match(arch.stdout, /Archived old-launch \(was done\)[\s\S]*Note: old-launch is archived with 2 open items/)
  const r = await store.unarchiveWorkstream("old-launch").then(() => store.archiveWorkstream("old-launch"))
  assert.equal(r.from, "done")
  assert.deepEqual(r.open.map((i) => i.id), ["OL-1", "OL-2"])
  const doc = ws("doctor", "old-launch")
  assert.equal(doc.status, 0, doc.stdout + doc.stderr)
  assert.match(doc.stdout, /warn:\s+old-launch is archived with 2 open items/)
  assert.deepEqual(JSON.parse(ws("doctor", "--overlap", "--json").stdout).hidden_open.find((x) => x.id === "old-launch"), { id: "old-launch", status: "archived", open: 2 })
})

test("ws item move: a new ID in the target, the old one still finds it, and a closed line stays behind", async () => {
  await mk("shop")
  await mk("blog")
  await store.addItem("blog", "Already here")
  await store.addItem("shop", "Write the launch post", { waiting: "Dana" })
  await store.addItem("shop", "Fix the checkout button")
  const before = await fs.readFile(path.join(store.wsDir("shop"), "open.md"), "utf-8")

  const r = await moveItem("shop", "s-1", "blog")
  assert.deepEqual(r.from, { ws: "shop", id: "S-1" })
  assert.deepEqual(r.to, { ws: "blog", id: "B-2" })
  const moved = await item("blog", "B-2")
  assert.equal(moved.text, "Write the launch post")
  assert.equal(moved.waiting, "Dana")
  assert.equal(moved.added, store.today())
  assert.equal(moved.done, false)
  assert.ok(moved.extra.some((l) => /^from: shop S-1( \(.+\))?$/.test(l)))
  // In the source it is closed as moved, not gone: sync would bring a deleted line back.
  const stub = await item("shop", "S-1")
  assert.equal(stub.done, true)
  assert.match(stub.closed, /moved to blog as B-2/)
  assert.ok(stub.extra.includes("moved: blog B-2"))
  assert.equal((await item("shop", "S-2")).done, false)
  // The old ID leads to it.
  const found = (await search("S-1")).results.filter((x) => x.kind === "item")
  assert.ok(found.some((x) => x.ws === "blog" && x.id === "B-2"))
  assert.match(formatResult(found.find((x) => x.ws === "shop" && x.id === "S-1")), /^\[item moved to blog as B-2 \d{4}-\d{2}-\d{2}\] shop · S-1 Write the launch post/)
  // Twice is refused, and says where it went.
  await assert.rejects(moveItem("shop", "S-1", "blog"), (e) => e.conflict === true && /S-1 was already moved to blog, as B-2/.test(e.message))
  // An item that was already closed keeps its closing note when it moves; find still says where it went.
  const done = await store.addItem("shop", "Archive the old banners")
  await store.closeItem("shop", done.id)
  const closedAs = (await item("shop", done.id)).closed
  const went = await moveItem("shop", done.id, "blog")
  assert.equal((await item("shop", done.id)).closed, closedAs)
  assert.doesNotMatch(closedAs, /moved to/)
  assert.match(formatResult((await search(done.id)).results.find((x) => x.kind === "item" && x.ws === "shop" && x.id === done.id)), new RegExp(`^\\[item moved to blog as ${went.to.id}`))
  await assert.rejects(moveItem("shop", "S-9", "blog"), /S-9 not found in shop/)
  await assert.rejects(moveItem("shop", "S-2", "shop"), /already in shop/)

  // Another machine added an item to the old file meanwhile: the merged file keeps S-1 closed as moved.
  const theirs = before.replace("<!-- next: 3 -->", "<!-- next: 4 -->").replace("\n\n## Closed", "\n- [ ] S-3 Added on the other machine\n\n## Closed")
  const merged = store.parseOpen(mergeOpenText(before, await fs.readFile(path.join(store.wsDir("shop"), "open.md"), "utf-8"), theirs).text)
  assert.equal(merged.items.find((i) => i.id === "S-1").done, true)
  assert.ok(merged.items.find((i) => i.id === "S-1").extra.includes("moved: blog B-2"))
  assert.equal(merged.items.find((i) => i.id === "S-3").done, false)

  // Merging the two workstreams later leaves the moved item open and doesn't add it a second time.
  const m = await mergeWorkstream("shop", "blog")
  assert.equal((await item("blog", "B-2")).done, false)
  assert.equal((await itemsOf("blog")).filter((i) => i.text === "Write the launch post").length, 1)
  assert.deepEqual(m.items.map((i) => i.from), ["S-2"])
})

test("ws item move: the same task already open there is kept once; closed items move closed; nothing crosses a share unasked", async () => {
  await mk("alpha-app")
  await mk("beta-app")
  await mk("team-app")
  await store.addItem("beta-app", "Renew the domain")
  await store.addItem("alpha-app", "Renew the domain")
  const same = await moveItem("alpha-app", "AA-1", "beta-app")
  assert.equal(same.joined, true)
  assert.equal(same.to.id, "BA-1")
  assert.equal((await itemsOf("beta-app")).length, 1)
  assert.ok((await item("beta-app", "BA-1")).extra.some((l) => l.startsWith("from: alpha-app AA-1")))

  await store.addItem("alpha-app", "Shipped long ago")
  await store.closeItem("alpha-app", "AA-2", { note: "done in March" })
  const closed = await moveItem("alpha-app", "AA-2", "beta-app")
  assert.equal(closed.done, true)
  assert.equal((await item("beta-app", closed.to.id)).done, true)
  assert.match((await item("alpha-app", "AA-2")).closed, /done in March/) // its own closing note stays

  // Worded differently but perhaps the same task: moved, and pointed out.
  await store.addItem("beta-app", "Re-authenticate the mail account for the scheduler")
  await store.addItem("alpha-app", "Mail account needs signing in again before the scheduler sends")
  const like = await moveItem("alpha-app", "AA-3", "beta-app")
  assert.equal(like.alike.like, "BA-3")

  await store.addItem("alpha-app", "Private to this machine")
  await assert.rejects(moveItem("alpha-app", "AA-4", "team-app"), /sync to different places.*--across-shares/s)
  assert.equal((await item("alpha-app", "AA-4")).done, false)
  assert.equal((await itemsOf("team-app")).length, 0)
  assert.equal((await moveItem("alpha-app", "AA-4", "team-app", { acrossShares: true })).to.id, "TA-1")
  await store.archiveWorkstream("team-app")
  await store.addItem("alpha-app", "One more")
  await assert.rejects(moveItem("alpha-app", "AA-5", "team-app", { acrossShares: true }), /team-app is archived/)
})

test("ws item move from the CLI and through MCP; ws_set_status says what is left open", async () => {
  await mk("cli-from")
  await mk("cli-to", { status: "parked" })
  await store.addItem("cli-from", "Moved by hand")
  await store.addItem("cli-from", "Moved by an agent")
  const out = ws("item", "move", "cli-from", "CF-1", "cli-to")
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /Moved CF-1 to cli-to as CT-1: Moved by hand\ncli-to is parked, so the item won't show in ws ls or ws waiting until it is active again\./)
  assert.match(ws("item", "move", "cli-from", "CF-1", "cli-to").stderr, /CF-1 was already moved to cli-to, as CT-1/)
  // An option the command doesn't have is refused, not dropped: --dry-run must never move anything.
  const dry = ws("item", "move", "cli-from", "CF-2", "cli-to", "--dry-run")
  assert.notEqual(dry.status, 0)
  assert.match(dry.stderr, /ws item move has no --dry-run/)
  assert.equal((await item("cli-from", "CF-2")).done, false)
  assert.match(ws("refile", "--relink", "--yes").stderr, /--yes/)

  const client = new Client({ name: "test", version: "0" })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../mcp/server.mjs", import.meta.url))], env: { ...process.env } }))
  after(() => client.close())
  const call = async (name, args) => (await client.callTool({ name, arguments: args })).content[0].text
  assert.match(await call("ws_item_move", { id: "cli-from", item: "CF-2", to: "cli-to" }), /Moved CF-2 to cli-to as CT-2: Moved by an agent/)
  assert.match(await call("ws_item_move", { id: "cli-from", item: "CF-2", to: "team-app" }), /Error: .*(archived|sync to different places)/s)
  await store.addItem("cli-from", "Left open on purpose")
  assert.match(await call("ws_set_status", { id: "cli-from", status: "done" }), /Updated cli-from: status=done\nNote: cli-from is done with 1 open item \(CF-3\)\. It no longer shows/)
  assert.match(await call("ws_list", {}), /\(Not listed: \d+ open items? in \d+ parked, done or archived workstreams?; all: true shows them\.\)/)
})
