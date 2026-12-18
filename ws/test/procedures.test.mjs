// Procedures on their own: `ws procedures`, and `ws go|prompt --procedure NAME`, which runs
// one in the current folder for no workstream. Also what `ws go <id>` shares with it: the
// editor step and the launch.
import { test } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { mkTmp } from "./tmp.mjs"

const tmp = await mkTmp("ws-procedures-")
process.env.WS_ROOT = path.join(tmp, "root")
process.env.WS_NO_SPAWN = "1"
const store = await import("../lib/store.mjs")
const { composeProcedure } = await import("../lib/compose.mjs")

const BIN = fileURLToPath(new URL("../bin/ws.mjs", import.meta.url))
const bin = path.join(tmp, "bin"), here = path.join(tmp, "anywhere"), seen = path.join(tmp, "launched.json"), edSeen = path.join(tmp, "editor.json")
// No test here can reach a real editor or a real agent CLI: PATH holds the stand-ins and
// the system folders only, and the editor fails unless a test names one.
const SAFE = { PATH: `${bin}:/usr/bin:/bin`, EDITOR: "false", VISUAL: "", WS_ID: "" }
const ws = (args, opts = {}) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf-8", input: "", ...opts, env: { ...process.env, ...SAFE, ...(opts.env || {}) } })
const proc = (name, text) => fs.writeFile(path.join(store.PROC_DIR, `${name}.md`), text)
const launched = async () => JSON.parse(await fs.readFile(seen, "utf-8"))

// Before any procedure exists.
const emptyList = await store.listProcedures()
const emptyRun = ws(["procedures"])

await fs.mkdir(store.PROC_DIR, { recursive: true })
await fs.mkdir(bin, { recursive: true })
await fs.mkdir(here, { recursive: true })
await fs.mkdir(path.join(tmp, "shop"), { recursive: true })
await proc("site-qa", "---\ndescription: Check a site before it goes out.\nvars: [env]\n---\nOpen {{url}} on {{ env }} and check every page.\n")
await proc("tidy", "Leave the folder cleaner than you found it.\n")
await proc("broken", "---\ndescription: [not closed\n---\nText.\n")
await proc("bullets", "- Check every link\n- Check every form\n")
await proc("_draft", "A draft.\n")
await proc("site qa", "With a space in its name.\n")
await proc("-draft", "Named with a dash first.\n")
await proc("constructor", "Named like something every object has: {{toString}}.\n")
await fs.writeFile(path.join(store.PROC_DIR, "notes.txt"), "not a procedure")
await fs.writeFile(path.join(store.PROC_DIR, ".hidden.md"), "not listed")
await store.createWorkstream("shop", { title: "Shop", cwd: path.join(tmp, "shop"), procedure: "site-qa", vars: { url: "example.test", env: "live" }, input: "Goal: [what to do]" })
await store.createWorkstream("old-shop", { title: "Old shop", cwd: path.join(tmp, "old-shop"), procedure: "site-qa", status: "archived" })
await store.createWorkstream("shop-two", { title: "Second shop", cwd: path.join(tmp, "shop-two"), procedure: "site-qa", status: "parked" })
await store.createWorkstream("odd", { title: "Odd", cwd: path.join(tmp, "odd"), procedure: "constructor", vars: { toString: "x" } })
// Stand-ins for the agent CLIs: each records how it was started and exits with $STUB_EXIT.
for (const tool of ["claude", "codex", "gemini"]) {
  await fs.writeFile(path.join(bin, tool), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, "record.mjs")}" ${tool} "$@"\n`, { mode: 0o755 })
}
await fs.writeFile(path.join(bin, "record.mjs"), `import fs from "node:fs"
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ tool: process.argv[2], argv: process.argv.slice(3), cwd: process.cwd(), wsId: process.env.WS_ID ?? null }))
process.exit(Number(process.env.STUB_EXIT || 0))`)
// An editor that adds a line, as a person would; and one called vim, which takes +LINE.
const addLine = path.join(tmp, "add-line.mjs")
await fs.writeFile(addLine, `import fs from "node:fs"; const f = process.argv.at(-1); fs.writeFileSync(f, fs.readFileSync(f, "utf-8") + "Start with the pricing page.\\n")`)
const EDIT = { EDITOR: `"${process.execPath}" "${addLine}"` }
await fs.writeFile(path.join(bin, "vim"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(bin, "vim.mjs")}" "$@"\n`, { mode: 0o755 })
await fs.writeFile(path.join(bin, "vim.mjs"), `import fs from "node:fs"; import path from "node:path"
fs.writeFileSync(${JSON.stringify(edSeen)}, JSON.stringify({ args: process.argv.slice(2).map((a) => path.basename(a)) }))`)

test("with no procedures folder: an empty list, and how to start", () => {
  assert.deepEqual(emptyList, [])
  assert.equal(emptyRun.status, 0)
  assert.match(emptyRun.stdout, /No procedures yet\./)
  assert.match(emptyRun.stdout, /ws go --procedure <name>/)
})

test("the list: every file a workstream could name, with its description, the values its text asks for and who uses it", async () => {
  const list = await store.listProcedures()
  // Hidden files and other kinds of file are not procedures; odd but usable names are.
  assert.deepEqual(list.map((p) => p.name), ["-draft", "_draft", "broken", "bullets", "constructor", "site qa", "site-qa", "tidy"])
  assert.ok(list.find((p) => p.name === "broken").error) // one bad file doesn't hide the rest
  const qa = list.find((p) => p.name === "site-qa")
  assert.deepEqual(qa.vars, ["url", "env"]) // what the text asks for, not what the front matter lists
  assert.equal(qa.description, "Check a site before it goes out.")

  const r = ws(["procedures"])
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /site-qa\s+Check a site before it goes out\.\s+— needs url, env; used by shop, shop-two\n/)
  assert.match(r.stdout, /tidy\s+\(no description\)\n/)
  assert.match(r.stdout, /broken\s+can't be read: /)
  // A procedure, and a workstream's `procedure:`, named like something every object has.
  assert.match(r.stdout, /constructor\s+\(no description\)\s+— needs toString; used by odd\n/)
  const json = JSON.parse(ws(["procedures", "--json"]).stdout)
  assert.deepEqual(json.find((p) => p.name === "site-qa").used_by, ["shop", "shop-two"]) // not the archived one
  assert.deepEqual(json.find((p) => p.name === "tidy").used_by, [])
  assert.equal(json.some((p) => "body" in p), false)
})

test("a workstream ws can't read is named, since its procedure isn't counted", async () => {
  const dir = path.join(store.WS_DIR, "torn")
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, "WORKSTREAM.md"), "---\ntitle: [not closed\n---\n")
  try {
    const r = ws(["procedures"])
    assert.equal(r.status, 0)
    assert.match(r.stderr, /✗ torn: /)
    assert.match(r.stdout, /site-qa/)
  } finally { await fs.rm(dir, { recursive: true }) }
})

test("ws procedures NAME prints one (the file's name works too); an unknown name lists what there is", async () => {
  const r = ws(["procedures", "site-qa"])
  assert.equal(r.status, 0)
  assert.match(r.stdout, /needs: url, env/)
  assert.match(r.stdout, /\nOpen \{\{url\}\} on \{\{ env \}\} and check every page\.\n$/)
  assert.equal(ws(["procedures", "site-qa.md"]).stdout, r.stdout)
  assert.equal(JSON.parse(ws(["procedures", "site-qa", "--json"]).stdout).name, "site-qa")
  const none = ws(["procedures", "nope"])
  assert.equal(none.status, 1)
  assert.match(none.stderr, /No procedure "nope" in .*There are: .*site-qa, tidy/)
  // The name is the file's, letter for letter, whatever the disk makes of case.
  assert.match(ws(["procedures", "TIDY"]).stderr, /No procedure "TIDY"/)
  assert.match(ws(["prompt", "--procedure", "TIDY", "--no-copy"]).stderr, /No procedure "TIDY"/)
  assert.match(ws(["procedures", "broken"]).stderr, /can't be read/)
  assert.match(ws(["procedures", "--all"]).stderr, /unknown option --all/)
  // A file that is there but can't be opened says so, not "no procedure".
  if (process.getuid?.() !== 0) {
    await proc("locked", "Text.\n")
    await fs.chmod(path.join(store.PROC_DIR, "locked.md"), 0o000)
    try { assert.match(ws(["procedures", "locked"]).stderr, /locked\.md: EACCES/) } finally { await fs.rm(path.join(store.PROC_DIR, "locked.md"), { force: true }) }
  }
})

test("composeProcedure: fills the values once, names the ones missing, refuses ones the text doesn't have", async () => {
  assert.equal((await composeProcedure("site-qa", { url: "example.test", env: "staging" })).text, "Open example.test on staging and check every page.\n")
  await assert.rejects(composeProcedure("site-qa", { env: "staging" }), /Procedure "site-qa" needs url=…$/)
  await assert.rejects(composeProcedure("site-qa", {}), /needs url=… env=…$/)
  await assert.rejects(composeProcedure("site-qa", { url: "a", env: "b", page: "c" }), /has no \{\{page\}\}; it takes: url, env/)
  await assert.rejects(composeProcedure("tidy", { x: "1" }), /it takes no values/)
  // A value is text: {{…}} inside one stays as typed and is not filled a second time.
  assert.equal((await composeProcedure("site-qa", { url: "{{env}}", env: "{{url}}" })).text, "Open {{env}} on {{url}} and check every page.\n")
  // A value named like something every object has is asked for like any other.
  await assert.rejects(composeProcedure("constructor", {}), /needs toString=…$/)
  assert.equal((await composeProcedure("constructor", { toString: "x" })).text, "Named like something every object has: x.\n")
  assert.equal(store.fillVars("{{toString}} {{a}}", { a: "1" }), "{{toString}} 1")
  for (const bad of ["../site-qa", "a/b", ".hidden", "", "x\ny"]) await assert.rejects(composeProcedure(bad), /is not a procedure name/)
  await assert.rejects(composeProcedure("missing"), /No procedure "missing"/)
  // A procedures folder that can't be read says so, instead of "No procedure".
  if (process.getuid?.() !== 0) {
    await fs.chmod(store.PROC_DIR, 0o000)
    try { await assert.rejects(composeProcedure("tidy"), /procedures can't be read: EACCES/) } finally { await fs.chmod(store.PROC_DIR, 0o755) }
  }
  await proc("blank", "---\ndescription: Nothing yet\n---\n")
  try { await assert.rejects(composeProcedure("blank"), /is empty/) } finally { await fs.rm(path.join(store.PROC_DIR, "blank.md")) }
})

test("ws prompt --procedure prints the filled text and nothing of any workstream", () => {
  const r = ws(["prompt", "--procedure", "site-qa", "url=example.test", "env=a=b", "--no-copy"])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, "Open example.test on a=b and check every page.\n")
  assert.equal(ws(["prompt", "--procedure", "site qa", "--no-copy"]).stdout, "With a space in its name.\n")
  assert.equal(ws(["prompt", "--procedure", "_draft.md", "--no-copy"]).stdout, "A draft.\n")
  // A name that starts with a dash, given attached so it can't be taken for an option.
  assert.equal(ws(["prompt", "--procedure=-draft", "--no-copy"]).stdout, "Named with a dash first.\n")
  // Letter for letter: spaces around a name are part of it, not trimmed to another procedure's.
  const spaced = ws(["prompt", "--procedure", " tidy ", "--no-copy"])
  assert.equal(spaced.stdout, "")
  assert.match(spaced.stderr, /No procedure " tidy "/)
  const need = ws(["prompt", "--procedure", "site-qa", "--no-copy"])
  assert.equal(need.status, 1)
  assert.equal(need.stdout, "")
  assert.match(need.stderr, /Procedure "site-qa" needs url=… env=…/)
  // Not filled from what every object has, and such a name is a value like any other.
  assert.match(ws(["prompt", "--procedure", "constructor", "--no-copy"]).stderr, /needs toString=…/)
  assert.match(ws(["prompt", "--procedure", "tidy", "__proto__=x", "--no-copy"]).stderr, /has no \{\{__proto__\}\}/)
})

test("--procedure refuses what it would otherwise drop: a workstream id, --resume, another option, no name, another command", async () => {
  await fs.rm(seen, { force: true })
  const id = ws(["go", "--procedure", "tidy", "shop"], { env: EDIT })
  assert.equal(id.status, 1)
  assert.match(id.stderr, /takes only var=value after it \(got "shop"\)[\s\S]*For a workstream: ws go shop/)
  assert.match(ws(["go", "--procedure", "tidy", "--resume"], { env: EDIT }).stderr, /--resume is for a workstream/)
  assert.match(ws(["go", "--procedure", "tidy", "--json"], { env: EDIT }).stderr, /doesn't take --json/)
  assert.match(ws(["prompt", "--procedure", "tidy", "--inline", "--tool", "codex"]).stderr, /doesn't take --tool, --inline|doesn't take --inline, --tool/)
  assert.match(ws(["go", "--procedure", "tidy", "--tool", "cursor"], { env: EDIT }).stderr, /--tool must be one of/)
  assert.match(ws(["prompt", "--procedure"]).stderr, /--procedure needs a name/)
  assert.match(ws(["prompt", "--procedure", "--no-copy"]).stderr, /--procedure needs a name/)
  assert.match(ws(["go", "--procedure", "../tidy"], { env: EDIT }).stderr, /is not a procedure name/)
  assert.match(ws(["show", "shop", "--procedure", "tidy"]).stderr, /--procedure goes with `ws go` or `ws prompt`/)
  await assert.rejects(fs.access(seen)) // none of them started anything
})

test("ws go --procedure: edited, then started in this folder with no WS_ID, even an inherited one", async () => {
  const r = ws(["go", "--procedure", "site-qa", "url=example.test", "env=staging"], { cwd: here, env: { ...EDIT, WS_ID: "shop" } })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stderr, /→ claude in .*anywhere \(procedure site-qa; tied to no workstream; the session is filed like any other started here\)/)
  let got = await launched()
  assert.equal(got.tool, "claude")
  assert.deepEqual(got.argv, ["-n", "site-qa", "--", "Open example.test on staging and check every page.\nStart with the pricing page."])
  assert.equal(await fs.realpath(got.cwd), await fs.realpath(here))
  assert.equal(got.wsId, null)

  // Text that starts with a dash reaches each tool as the prompt, not as an option.
  assert.equal(ws(["go", "--procedure", "bullets", "--codex"], { cwd: here, env: EDIT }).status, 0)
  assert.deepEqual((await launched()).argv, ["--", "- Check every link\n- Check every form\nStart with the pricing page."])
  assert.equal(ws(["go", "--procedure", "bullets", "--gemini"], { cwd: here, env: EDIT }).status, 0)
  assert.deepEqual((await launched()).argv, ["--prompt-interactive=- Check every link\n- Check every form\nStart with the pricing page."])

  // In a folder a workstream claims, it says whose session this will be; ws still passes no id.
  const inShop = ws(["go", "--procedure", "tidy"], { cwd: path.join(tmp, "shop"), env: EDIT })
  assert.match(inShop.stderr, /this folder is shop's, so the session starts with its open items and is filed under it/)
  assert.equal((await launched()).wsId, null)

  // Nothing is started when a value is missing or the editor fails.
  await fs.rm(seen)
  const missing = ws(["go", "--procedure", "site-qa", "url=example.test"], { cwd: here, env: EDIT })
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /needs env=…/)
  assert.match(ws(["go", "--procedure", "tidy"], { cwd: here }).stderr, /editor exited/)
  await assert.rejects(fs.access(seen))
})

test("ws go <id>: the cursor on the input slot, the workstream's folder and id, the tool's exit status", async () => {
  const r = ws(["go", "shop"], { cwd: here, env: { EDITOR: "vim", STUB_EXIT: "7" }, input: "y\n" })
  assert.equal(r.status, 7, r.stderr) // the tool's own exit status
  const prompt = (await launched()).argv.at(-1)
  const slot = prompt.split("\n").findIndex((l) => l.startsWith("Goal: [what to do]")) + 1
  assert.ok(slot > 0)
  assert.deepEqual(JSON.parse(await fs.readFile(edSeen, "utf-8")).args, [`+${slot}`, "shop.md"])
  let got = await launched()
  assert.deepEqual(got.argv.slice(0, 3), ["-n", "Shop", "--"])
  assert.equal(got.wsId, "shop")
  assert.equal(await fs.realpath(got.cwd), await fs.realpath(path.join(tmp, "shop")))
  assert.match(prompt, /Open example\.test on live and check every page\./)

  // The slot left as it was: asked first, and "no" starts nothing.
  await fs.rm(seen)
  assert.match(r.stdout, /The input slot wasn't filled\. Launch anyway\?/)
  const no = ws(["go", "shop"], { cwd: here, env: { EDITOR: "vim" }, input: "n\n" })
  assert.equal(no.status, 1)
  assert.match(no.stderr, /Not launched\./)
  await assert.rejects(fs.access(seen))
  // Edited: not asked.
  const edited = ws(["go", "shop"], { cwd: here, env: EDIT })
  assert.equal(edited.status, 0, edited.stderr)
  assert.doesNotMatch(edited.stdout, /Launch anyway/)

  // --resume picks up the tool's last session of this workstream.
  await store.appendLog("shop", { summary: "Checked the home page.", tool: "codex", session: "11111111-2222-3333-4444-555555555555" })
  // Its transcript, found by session id (a note written mid-session records no path).
  const day = path.join(process.env.CODEX_HOME, "sessions", "2026", "12", "18")
  await fs.mkdir(day, { recursive: true })
  await fs.writeFile(path.join(day, "rollout-2026-12-18T10-00-00-11111111-2222-3333-4444-555555555555.jsonl"), "{}\n")
  assert.equal(ws(["go", "shop", "--codex", "--resume"], { cwd: here, env: EDIT }).status, 0)
  got = await launched()
  assert.equal(got.tool, "codex")
  assert.deepEqual(got.argv.slice(0, 3), ["resume", "11111111-2222-3333-4444-555555555555", "--"])
  const fresh = ws(["go", "shop", "--claude", "--resume"], { cwd: here, env: EDIT })
  assert.match(fresh.stderr, /No claude session in the last 12h; starting fresh\./)
  assert.deepEqual((await launched()).argv.slice(0, 3), ["-n", "Shop", "--"])
})
