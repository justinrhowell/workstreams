// Groups (the optional `group` of a workstream) and the grouped listing: `ws ls`, `ws groups`,
// `ws group set|clear|rename`, and the same through the library the MCP tools and board use.
import { test, before } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { mkTmp } from "./tmp.mjs"

const tmp = await mkTmp("ws-groups-")
process.env.WS_ROOT = path.join(tmp, "root")
process.env.WS_NO_SPAWN = "1"
const store = await import("../lib/store.mjs")
const groups = await import("../lib/groups.mjs")

const BIN = fileURLToPath(new URL("../bin/ws.mjs", import.meta.url))
const ws = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf-8", env: { ...process.env } })
const groupOf = async (id) => (await store.getWorkstream(id)).group
const names = (list) => groups.groupsOf(list).map((g) => g.name)

before(async () => {
  const mk = (id, fields) => store.createWorkstream(id, { title: id, cwd: path.join(tmp, id), ...fields })
  await mk("site", { group: "clients" })
  await mk("ads", { group: "clients" })
  await mk("shop", { group: "Clients" }) // typed by hand in another case: still the same group
  await mk("notes", { group: "writing" })
  await mk("nas", {})
  await mk("book", { group: "writing", status: "parked" })
  await store.addItem("site", "Ship the pricing page")
})

test("a group is its name in any case, shown with the spelling most members use", async () => {
  const list = await store.listWorkstreams()
  const got = groups.groupsOf(list)
  assert.deepEqual(got.map((g) => [g.name, g.workstreams.map((w) => w.id).sort()]), [
    ["clients", ["ads", "shop", "site"]],
    ["writing", ["book", "notes"]],
    ["", ["nas"]], // no group: last
  ])
  assert.equal(groups.canonicalGroup("CLIENTS", list), "clients")
  assert.equal(groups.canonicalGroup("Research", list), "Research") // a new group keeps what was typed
})

test("group names are checked", () => {
  assert.throws(() => groups.cleanGroup("  "), /empty/)
  assert.throws(() => groups.cleanGroup("x".repeat(41)), /too long/)
  assert.throws(() => groups.cleanGroup("--all"), /can't start with "-"/)
  assert.equal(groups.cleanGroup(" side\n quests "), "side quests")
})

test("setGroup: existing spelling, nothing written when an id is wrong, an empty name clears", async () => {
  await assert.rejects(groups.setGroup(["nas", "nope"], "Writing"), /No workstream "nope"; nothing was changed/)
  assert.equal(await groupOf("nas"), "")
  const r = await groups.setGroup(["nas", "notes"], "Writing")
  assert.deepEqual(r, { group: "writing", changed: ["nas"], unchanged: ["notes"] })
  assert.equal(await groupOf("nas"), "writing")
  const c = await groups.setGroup(["nas"], "")
  assert.deepEqual(c.changed, ["nas"])
  assert.equal(await groupOf("nas"), "")
  assert.equal("group" in (await store.getWorkstream("nas")).data, false) // the key is removed, not left empty
})

test("renameGroup: one spelling for every member, joining two groups, an unknown group", async () => {
  await assert.rejects(groups.renameGroup("nope", "x"), /No group "nope"/)
  // Same name in another case: every member (parked ones too) takes it.
  let r = await groups.renameGroup("clients", "Clients")
  assert.deepEqual(r.changed.sort(), ["ads", "site"])
  assert.equal(r.joined, false)
  assert.deepEqual(names(await store.listWorkstreams()), ["Clients", "writing", ""])
  // Onto another group's name: the two become one, under the name as typed.
  await groups.setGroup(["nas"], "home")
  r = await groups.renameGroup("home", "WRITING")
  assert.equal(r.joined, true)
  assert.deepEqual(r.changed.sort(), ["book", "nas", "notes"])
  assert.deepEqual(names(await store.listWorkstreams()), ["Clients", "WRITING"])
  await groups.renameGroup("writing", "writing")
  await groups.setGroup(["nas"], "")
})

test("ws ls: group headings by name, the same rows as before, filters and --flat", () => {
  const out = ws("ls").stdout
  assert.match(out, /^Clients {2}3\n(ads|shop|site) /m)
  assert.match(out, /\nwriting {2}1\nnotes /)
  assert.match(out, /\n\(no group\) {2}1\nnas /)
  assert.ok(out.indexOf("Clients") < out.indexOf("writing") && out.indexOf("writing") < out.indexOf("(no group)"))
  assert.match(out, /site +active +1 open/)
  assert.doesNotMatch(out, /book/) // parked: not in the default list

  const flat = ws("ls", "--flat").stdout
  assert.doesNotMatch(flat, /Clients|no group/)
  assert.equal(flat.trim().split("\n").length, 5)

  assert.deepEqual(ws("ls", "--group", "CLIENTS").stdout.trim().split("\n").map((l) => l.split(" ")[0]).sort(), ["ads", "shop", "site"])
  assert.match(ws("ls", "--ungrouped").stdout, /^nas /)
  assert.match(ws("ls", "--all").stdout, /writing {2}2\n/)
  assert.match(ws("ls", "parked").stdout, /^writing {2}1\nbook +parked/)
  assert.equal(ws("list").stdout, out) // `ws list` is the same command
})

test("ws ls: says what is hidden or wrong instead of printing nothing", () => {
  assert.match(ws("ls", "--group", "nope").stdout, /No group "nope"/)
  let r = ws("ls", "bogus")
  assert.equal(r.status, 1)
  assert.match(r.stderr, /"bogus" isn't a status/)
  r = ws("ls", "--bogus")
  assert.equal(r.status, 1)
  assert.match(r.stderr, /unknown option --bogus/)
  r = ws("ls", "--group")
  assert.equal(r.status, 1)
  assert.match(r.stderr, /--group needs a name/)
  r = ws("ls", "--group", "writing", "--ungrouped")
  assert.equal(r.status, 1)
  assert.match(ws("ls", "done").stdout, /No done workstreams/)
})

test("ws ls --json: one object per workstream, in the order printed", () => {
  const rows = JSON.parse(ws("ls", "--json", "--all").stdout)
  assert.equal(rows.length, 6)
  assert.deepEqual(Object.keys(rows[0]), ["id", "title", "group", "status", "waiting_on", "open", "last_activity", "cwd"])
  assert.equal(rows.find((r) => r.id === "site").open, 1)
  assert.deepEqual([...new Set(rows.map((r) => r.group))], ["Clients", "writing", ""])
})

test("ws groups and ws group set|clear|rename", async () => {
  let out = ws("groups").stdout
  assert.match(out, /Clients +3 +3 active +1 open/)
  assert.match(out, /writing +2 +1 active · 1 parked +0 open/)
  assert.match(out, /\(no group\) +1 +1 active/)
  const j = JSON.parse(ws("groups", "--json").stdout)
  assert.deepEqual(j.map((g) => [g.group, g.total]), [["Clients", 3], ["writing", 2], ["", 1]])

  out = ws("group", "set", "Writing", "nas").stdout
  assert.match(out, /writing: added nas/)
  assert.match(out, /Stored as "writing"/)
  assert.equal(await groupOf("nas"), "writing")
  const bad = ws("group", "set", "writing", "nas", "nope")
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /No workstream "nope"/)
  assert.match(ws("group", "clear", "nas").stdout, /No group now: nas/)
  assert.equal(await groupOf("nas"), "")
  assert.match(ws("group", "rename", "writing", "Writing").stdout, /Writing: 2 workstreams renamed/)
  assert.equal(await groupOf("book"), "Writing")
  assert.equal(ws("group", "frobnicate").status, 1)
  assert.equal(ws("group", "set", "x").status, 1) // no ids
})

test("ws new --group and ws set group= keep one spelling per group", async () => {
  assert.equal(ws("new", "essay", "--title", "Essay", "--cwd", path.join(tmp, "essay"), "--group", "WRITING").status, 0)
  assert.equal(await groupOf("essay"), "Writing")
  assert.equal(ws("set", "nas", "group=clients").status, 0)
  assert.equal(await groupOf("nas"), "Clients")
  assert.equal(ws("set", "nas", "group=").status, 0)
  assert.equal(await groupOf("nas"), "")
})

test("with no groups at all, ws ls is the plain list and ws groups says how to start", async () => {
  const root = path.join(tmp, "plain")
  const env = { ...process.env, WS_ROOT: root }
  const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf-8", env })
  await fs.mkdir(root, { recursive: true })
  assert.match(run("ls").stdout, /No workstreams yet/)
  run("new", "one", "--title", "One", "--cwd", tmp)
  assert.match(run("ls").stdout, /^one +active +0 open/)
  assert.match(run("groups").stdout, /No groups yet \(1 workstream without one\).*ws group set/)
})

test("a group named before names were checked can still be joined and renamed; a tie in spelling doesn't flip", async () => {
  const long = "A group name typed by hand long before there was a limit on it"
  await store.createWorkstream("legacy", { title: "legacy", cwd: tmp, group: long })
  await store.createWorkstream("joiner", { title: "joiner", cwd: tmp })
  assert.throws(() => groups.cleanGroup(long), /too long/) // not allowed as a new name
  assert.equal((await groups.setGroup(["joiner"], long.toUpperCase())).group, long)
  await groups.setGroup(["joiner"], "")
  assert.equal(ws("group", "set", long, "joiner").status, 0)
  assert.equal(await groupOf("joiner"), long)
  assert.equal(ws("group", "set", " ", "joiner").status, 1)
  const r = await groups.renameGroup(long, "Legacy")
  assert.deepEqual(r.changed.sort(), ["joiner", "legacy"])
  // One workstream each way: the same name whichever was touched last.
  await store.createWorkstream("tie-a", { title: "a", cwd: tmp, group: "ops" })
  await store.createWorkstream("tie-b", { title: "b", cwd: tmp, group: "Ops" })
  const list = await store.listWorkstreams()
  assert.equal(groups.groupsOf(list).find((g) => g.key === "ops").name, "Ops")
  assert.equal(groups.groupsOf([...list].reverse()).find((g) => g.key === "ops").name, "Ops")
})

test("renameGroup leaves alone a workstream that moved to another group while it ran", async (t) => {
  for (const id of ["race-a", "race-b"]) await store.createWorkstream(id, { title: id, cwd: path.join(tmp, id), group: "Racing" })
  const file = path.join(store.wsDir("race-b"), "WORKSTREAM.md")
  const mkdir = fs.mkdir.bind(fs)
  let moved = false
  // Another writer gets in just before renameGroup takes race-b's lock.
  t.mock.method(fs, "mkdir", async (p, ...rest) => {
    if (!moved && String(p) === file + ".lock") {
      moved = true
      await fs.writeFile(file, (await fs.readFile(file, "utf-8")).replace(/^group: .*$/m, "group: Elsewhere"))
    }
    return mkdir(p, ...rest)
  })
  const r = await groups.renameGroup("Racing", "Raced")
  assert.equal(moved, true)
  assert.deepEqual(r.changed, ["race-a"])
  assert.equal(await groupOf("race-a"), "Raced")
  assert.equal(await groupOf("race-b"), "Elsewhere")
})
