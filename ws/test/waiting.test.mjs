// Item dates, one spelling per person in "waiting on", and the waiting view (`ws waiting`,
// the library behind the ws_waiting tool and the board's tab).
import { test, before } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { mkTmp } from "./tmp.mjs"

const tmp = await mkTmp("ws-waiting-")
process.env.WS_ROOT = path.join(tmp, "root")
process.env.WS_NO_SPAWN = "1"
// `me` is this machine's setting, read when the store loads.
await fs.mkdir(process.env.WS_ROOT, { recursive: true })
await fs.writeFile(path.join(process.env.WS_ROOT, "config.json"), JSON.stringify({ me: ["Dana", "DK"] }))
const store = await import("../lib/store.mjs")
const { waitingItems, waitingNames, isMe, ageOf } = await import("../lib/waiting.mjs")
const { mergeOpenText } = await import("../lib/merge.mjs")
const { validateConfig } = await import("../lib/config.mjs")

const BIN = fileURLToPath(new URL("../bin/ws.mjs", import.meta.url))
const ws = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf-8", env: { ...process.env } })
const openFile = (id) => path.join(store.ROOT, "ws", id, "open.md")
const DAY = /^\d{4}-\d\d-\d\d$/

before(async () => {
  await store.createWorkstream("alpha", { title: "Alpha", cwd: path.join(tmp, "alpha"), prefix: "AL" })
  await store.createWorkstream("beta", { title: "Beta", cwd: path.join(tmp, "beta"), prefix: "BE" })
})

test("a new item records the day it was added, on its own line under the item", async () => {
  const item = await store.addItem("alpha", "Send the draft", { waiting: "Lee" })
  assert.equal(item.added, store.today())
  const text = await fs.readFile(openFile("alpha"), "utf-8")
  assert.match(text, new RegExp(`- \\[ \\] ${item.id} Send the draft @waiting:Lee\\n  added: ${store.today()}\\n`))
  const read = (await store.readOpen("alpha")).items.find((i) => i.id === item.id)
  assert.equal(read.added, store.today())
  assert.deepEqual(read.extra, [])
  // Other indented lines are still the item's own free text; a date-shaped line that isn't a
  // real date line is kept as written.
  await fs.writeFile(openFile("alpha"), text.replace(`  added: ${store.today()}\n`, `  added: ${store.today()}\n  blocked by the review\n  added: yesterday-ish\n`))
  await store.editItem("alpha", item.id, { text: "Send the final draft" })
  const again = (await store.readOpen("alpha")).items.find((i) => i.id === item.id)
  assert.equal(again.added, store.today())
  assert.deepEqual(again.extra, ["blocked by the review", "added: yesterday-ish"])
  // Closing keeps the date.
  await store.closeItem("alpha", item.id)
  assert.match(await fs.readFile(openFile("alpha"), "utf-8"), new RegExp(`- \\[x\\] ${item.id} Send the final draft.*\\n  added: ${store.today()}\\n`))
})

test("waiting names get one spelling: no trailing punctuation, and \"user\" becomes the configured name", async () => {
  const a = await store.addItem("alpha", "Approve the copy", { waiting: "Dana:" })
  const b = await store.addItem("alpha", "Pick a date", { waiting: "user" })
  const c = await store.addItem("alpha", "Reply to the vendor", { waiting: "Lee," })
  assert.equal(a.waiting, "Dana")
  assert.equal(b.waiting, "Dana")
  assert.equal(c.waiting, "Lee")
  assert.equal((await store.editItem("alpha", c.id, { waiting: "The User" })).waiting, "Dana")
  assert.equal((await store.editItem("alpha", c.id, { waiting: "Lee (go-ahead)" })).waiting, "Lee (go-ahead)")
  // A spelling already on disk is read without its punctuation, and written back clean.
  const text = await fs.readFile(openFile("alpha"), "utf-8")
  await fs.writeFile(openFile("alpha"), text.replace(`${a.id} Approve the copy @waiting:Dana`, `${a.id} Approve the copy @waiting:Dana:`))
  assert.equal((await store.readOpen("alpha")).items.find((i) => i.id === a.id).waiting, "Dana")
  await store.addItem("alpha", "Unrelated")
  assert.doesNotMatch(await fs.readFile(openFile("alpha"), "utf-8"), /@waiting:Dana:/)
  assert.equal(store.normWaiting("  "), null)
})

test("who a waiting value names, and whether it means you", () => {
  assert.deepEqual(waitingNames("Dana / Lee"), ["Dana", "Lee"])
  assert.deepEqual(waitingNames("Dana (go-ahead)"), ["Dana"])
  assert.deepEqual(waitingNames("Ops team: go/no-go on the list"), ["Ops team"])
  assert.deepEqual(waitingNames("Lee and Sam, Kim"), ["Lee", "Sam", "Kim"])
  assert.deepEqual(waitingNames(""), [])
  for (const n of ["Dana", "dana", "DK", "user", "The user", "me", "Dana to confirm", "Dana's review"]) assert.ok(isMe(n, ["Dana", "DK"]), n)
  for (const n of ["Lee", "Danae", "Dan", "Ops team", "username"]) assert.ok(!isMe(n, ["Dana", "DK"]), n)
  assert.ok(isMe("user", []), "\"user\" means you even with no name configured")
  assert.ok(!isMe("Dana", []))
})

test("ws waiting groups open items by person, you first, and never lists a closed one", async () => {
  await store.addItem("beta", "Sign the form", { waiting: "DK" })
  await store.addItem("beta", "Send the invoice", { waiting: "Lee / Dana" })
  await store.addItem("beta", "Confirm the room", { waiting: "Lee to confirm" })
  const dead = await store.addItem("beta", "CLOSED-WAITING-ITEM", { waiting: "Dana" })
  await store.closeItem("beta", dead.id)
  await store.addItem("beta", "Nobody waits on this")

  const groups = await waitingItems()
  assert.equal(groups[0].me, true)
  assert.equal(groups[0].name, "Dana")
  const mine = groups[0].items.map((i) => i.text)
  for (const t of ["Approve the copy", "Pick a date", "Sign the form", "Send the invoice"]) assert.ok(mine.includes(t), t)
  const lee = groups.find((g) => g.name === "Lee")
  assert.deepEqual(lee.items.map((i) => i.text).sort(), ["Confirm the room", "Reply to the vendor", "Send the invoice"]) // "Lee to confirm" and "Lee (go-ahead)" file under Lee
  const all = JSON.stringify(groups)
  assert.doesNotMatch(all, /CLOSED-WAITING-ITEM/)
  assert.doesNotMatch(all, /Nobody waits on this/)

  assert.deepEqual((await waitingItems({ me: true })).map((g) => g.name), ["Dana"])
  assert.deepEqual((await waitingItems({ who: "lee" })).map((g) => g.name), ["Lee"])
  assert.deepEqual((await waitingItems({ who: "dk" })).map((g) => g.name), ["Dana"], "any of your names finds your group")
  assert.deepEqual(await waitingItems({ who: "Le" }), [], "a name is matched by whole words")

  // Parked workstreams are left out unless asked for; done and archived always are.
  await store.updateWorkstream("beta", { status: "parked" })
  assert.ok(!JSON.stringify(await waitingItems()).includes("Sign the form"))
  assert.ok(JSON.stringify(await waitingItems({ all: true })).includes("Sign the form"))
  await store.updateWorkstream("beta", { status: "done" })
  assert.ok(!JSON.stringify(await waitingItems({ all: true })).includes("Sign the form"))
  await store.updateWorkstream("beta", { status: "active" })
})

test("the ws waiting command", async () => {
  const mine = ws("waiting", "--me")
  assert.equal(mine.status, 0, mine.stderr)
  assert.match(mine.stdout, /Dana.*open/)
  assert.match(mine.stdout, /alpha\s+AL-\d+\s+Approve the copy/)
  assert.doesNotMatch(mine.stdout, /Reply to the vendor|CLOSED-WAITING-ITEM/)
  const lee = ws("waiting", "Lee")
  assert.match(lee.stdout, /Confirm the room/)
  assert.doesNotMatch(lee.stdout, /Approve the copy/)
  const json = JSON.parse(ws("waiting", "--json").stdout)
  assert.equal(json[0].me, true)
  assert.match(json[0].items[0].added, DAY)
  assert.match(ws("waiting", "Nobody").stdout, /Nothing open is waiting on Nobody/)
  assert.match(ws("help").stdout, /ws waiting \[WHO\]/)
})

test("items from before dates were recorded are dated from the log that added them, never guessed", async () => {
  await store.createWorkstream("gamma", { title: "Gamma", cwd: path.join(tmp, "gamma"), prefix: "GA" })
  // open.md as an earlier version wrote it: no date lines.
  await fs.writeFile(openFile("gamma"), "# Open items: Gamma\n<!-- managed by ws; change with `ws item` -->\n<!-- next: 4 -->\n\n- [ ] GA-1 Old one\n  a note under it\n- [ ] GA-2 Old two @waiting:Lee\n- [ ] GA-3 No log mentions this\n\n## Closed\n\n")
  const dir = path.join(store.ROOT, "ws", "gamma", "log")
  await fs.mkdir(dir, { recursive: true })
  const log = (name, ended, added) => fs.writeFile(path.join(dir, name), `---\ntool: claude\nsource: manual\nended: ${ended}\nadded:\n${added.map((a) => `  - ${a}`).join("\n")}\n---\n\nnotes\n`)
  await log("2026-01-10_a.md", "2026-01-10T15:00:00.000Z", ["GA-1"])
  await log("2026-01-20_b.md", "2026-01-20T15:00:00.000Z", ["GA-1", "GA-2"]) // GA-1 listed again later: the first log wins
  assert.deepEqual((await store.readOpen("gamma")).items.map((i) => i.added), [null, null, null])

  assert.deepEqual(await store.backfillItemDates("gamma"), ["GA-1", "GA-2"])
  const items = (await store.readOpen("gamma")).items
  assert.equal(items[0].added, store.dayOf(new Date("2026-01-10T15:00:00.000Z")))
  assert.equal(items[1].added, store.dayOf(new Date("2026-01-20T15:00:00.000Z")))
  assert.equal(items[2].added, null)
  assert.deepEqual(items[0].extra, ["a note under it"])
  assert.deepEqual(await store.backfillItemDates("gamma"), [], "running it again changes nothing")

  const out = ws("item", "dates")
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /0 item\(s\) dated from session logs\. \d+ open item\(s\) have no log/)
  assert.equal(ageOf("2026-01-10", Date.parse("2026-01-13T12:00:00")), "3d")
  assert.equal(ageOf(null), "")
})

test("merging with a machine that doesn't write dates keeps them", () => {
  const head = (n) => `# Open items: T\n<!-- managed by ws; change with \`ws item\` -->\n<!-- next: ${n} -->\n\n`
  const base = head(2) + "- [ ] T-1 one\n\n## Closed\n\n"
  const dated = head(2) + "- [ ] T-1 one\n  added: 2026-01-05\n\n## Closed\n\n"
  const edited = head(3) + "- [ ] T-1 one, reworded\n- [ ] T-2 two\n\n## Closed\n\n" // the other machine: no date lines
  for (const [ours, theirs] of [[dated, edited], [edited, dated]]) {
    const { text } = mergeOpenText(base, ours, theirs)
    assert.match(text, /- \[ \] T-1 one, reworded\n  added: 2026-01-05\n/)
    assert.match(text, /- \[ \] T-2 two\n/)
    assert.equal(text.match(/added:/g).length, 1)
  }
  // Both sides dated the item differently (each backfilled from its own logs): ours stays, once.
  const other = head(2) + "- [ ] T-1 one\n  added: 2026-01-07\n\n## Closed\n\n"
  const both = mergeOpenText(base, dated, other).text
  assert.match(both, /T-1 one\n  added: 2026-01-05\n/)
  assert.equal(both.match(/added:/g).length, 1)
})

test("config: me must be a name or a list of names", () => {
  assert.deepEqual(validateConfig({ me: "Dana" }).problems, [])
  assert.deepEqual(validateConfig({ me: ["Dana", "DK"] }).problems, [])
  for (const bad of [5, [], ["Dana", 3], "", "dana@example.com"]) assert.match(validateConfig({ me: bad }).problems.join(" "), /me must be/, JSON.stringify(bad))
})
