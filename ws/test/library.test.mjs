// The prompt library: saved prompts in $WS_ROOT/library/prompts.db (lib/library.mjs), the
// `ws library` command, the ws_library_* MCP tools, and sync keeping the database off the wire.
import { test } from "node:test"
import assert from "node:assert/strict"
import { promises as fs, existsSync } from "node:fs"
import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { mkTmp } from "./tmp.mjs"

const tmp = await mkTmp("ws-library-")
process.env.WS_ROOT = path.join(tmp, "root")
await fs.mkdir(process.env.WS_ROOT, { recursive: true })
const store = await import("../lib/store.mjs")
const L = await import("../lib/library.mjs")
const sync = await import("../lib/sync.mjs")

const BIN = fileURLToPath(new URL("../bin/ws.mjs", import.meta.url))
const SAFE = { PATH: "/usr/bin:/bin", EDITOR: "false", VISUAL: "", WS_ID: "" }
// For commands that call a server running in this process (spawnSync would block it).
const wsAsync = (args, opts = {}) => new Promise((ok) => {
  const c = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, ...SAFE, ...(opts.env || {}) } })
  let stdout = "", stderr = ""
  c.stdout.on("data", (b) => (stdout += b))
  c.stderr.on("data", (b) => (stderr += b))
  c.stdin.end()
  c.on("close", (status) => ok({ status, stdout, stderr }))
})
const ws = (args, opts = {}) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf-8", input: "", ...opts, env: { ...process.env, ...SAFE, ...(opts.env || {}) } })

test("nothing opens the database until the library is used", async () => {
  assert.equal(existsSync(L.DB_FILE), false)
  const r = ws(["ls"])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(existsSync(L.DB_FILE), false)
})

test("save, version, read back, render", async () => {
  const a = await L.savePrompt({ name: "code-review", title: "Code review", body: "Review {{file}} for bugs.\r\n", tags: "Code, review,code" })
  assert.deepEqual(a, { name: "code-review", version: 1, created: true, changed: true })
  const p1 = await L.getPrompt("code-review")
  assert.equal(p1.body, "Review {{file}} for bugs.")
  assert.deepEqual(p1.tags, ["code", "review"])
  assert.deepEqual(p1.vars, ["file"])

  // Same text again: no new version.
  assert.equal((await L.savePrompt({ name: "code-review", body: "Review {{file}} for bugs." })).changed, false)
  const b = await L.savePrompt({ name: "code-review", body: "Review {{file}} for {{focus}}." }, { expectVersion: 1 })
  assert.equal(b.version, 2)
  // Fields left out keep their values.
  const p2 = await L.getPrompt("code-review")
  assert.equal(p2.title, "Code review")
  assert.deepEqual(p2.tags, ["code", "review"])
  // Old versions stay readable, by option or by name@N.
  assert.equal((await L.getPrompt("code-review@1")).body, "Review {{file}} for bugs.")
  assert.equal((await L.getPrompt("code-review", { version: 1 })).latest, 2)
  await assert.rejects(L.getPrompt("code-review@9"), /has no version 9/)

  // A save based on a version that is no longer current is refused.
  await assert.rejects(L.savePrompt({ name: "code-review", body: "x" }, { expectVersion: 1 }), /changed since you read it/)
  await assert.rejects(L.savePrompt({ name: "code-review", body: "x" }, { create: true }), /already exists/)
  await assert.rejects(L.savePrompt({ name: "nope", body: "x" }, { create: false }), /No prompt "nope"/)

  const { text } = await L.renderPrompt("code-review", { file: "a.js", focus: "races" })
  assert.equal(text, "Review a.js for races.")
  await assert.rejects(L.renderPrompt("code-review", { file: "a.js" }), /needs focus=/)
  await assert.rejects(L.renderPrompt("code-review", { file: "a", focus: "b", fcus: "c" }), /has no {{fcus}}/)
})

test("names, tags, fields are checked", async () => {
  await assert.rejects(L.savePrompt({ name: "Bad Name", body: "x" }), /not a prompt name/)
  await assert.rejects(L.savePrompt({ name: "../etc", body: "x" }), /not a prompt name/)
  await assert.rejects(L.savePrompt({ name: "ok", body: "x", tags: "has space" }), /not a tag/)
  await assert.rejects(L.savePrompt({ name: "ok", body: "   \n" }), /can't be empty/)
  await assert.rejects(L.savePrompt({ name: "ok", body: "x", tool: "vim" }), /tool must be one of/)
  await assert.rejects(L.getPrompt("ok"), /No prompt "ok"/)
  assert.equal(L.slugify("Code Review: TS édition!"), "code-review-ts-edition")
})

test("find, tags, history, uses", async () => {
  await L.savePrompt({ name: "summarize", title: "Three-bullet summary", body: "Summarize {{topic}} in three bullets.", tags: ["writing"] })
  await L.savePrompt({ name: "bug-hunt", title: "Find bugs", body: "Look for race conditions in the code.", tags: ["code"] })
  // Every word must match; title hits rank first.
  const hits = await L.findPrompts("bugs")
  assert.deepEqual(hits.map((h) => h.name), ["bug-hunt", "code-review"].filter((n) => hits.some((h) => h.name === n)))
  assert.equal(hits[0].name, "bug-hunt")
  assert.deepEqual((await L.findPrompts("three bullets")).map((h) => h.name), ["summarize"])
  assert.deepEqual((await L.findPrompts('"race conditions"')).map((h) => h.name), ["bug-hunt"])
  assert.deepEqual((await L.findPrompts("bullets", { tag: "code" })).map((h) => h.name), [])
  assert.deepEqual(await L.listTags(), [{ tag: "code", count: 2 }, { tag: "review", count: 1 }, { tag: "writing", count: 1 }])

  await L.recordUse("summarize", { via: "cli", workstream: "demo" })
  await L.recordUse("summarize", { via: "mcp" })
  const h = await L.promptHistory("summarize")
  assert.equal(h.uses, 2)
  assert.equal(h.recent_uses.length, 2)
  assert.ok(h.recent_uses.some((u) => u.workstream === "demo"))
  await assert.rejects(L.recordUse("summarize", { via: "carrier-pigeon" }), /via must be/)

  const ch = await L.promptHistory("code-review")
  assert.deepEqual(ch.versions.map((v) => v.version), [2, 1])
  assert.deepEqual(ch.versions[0].changed, ["body"])
})

test("archive hides, restore returns, purge needs archived", async () => {
  await L.archivePrompt("bug-hunt")
  assert.ok(!(await L.listPrompts()).some((p) => p.name === "bug-hunt"))
  assert.ok((await L.listPrompts({ archived: true })).some((p) => p.name === "bug-hunt"))
  assert.equal((await L.findPrompts("race")).length, 0)
  await L.archivePrompt("bug-hunt", false)
  assert.ok((await L.listPrompts()).some((p) => p.name === "bug-hunt"))
  await assert.rejects(L.purgePrompt("bug-hunt"), /isn't archived/)
  await L.archivePrompt("bug-hunt")
  await L.purgePrompt("bug-hunt")
  await assert.rejects(L.getPrompt("bug-hunt"), /No prompt/)
  await L.renamePrompt("summarize", "summary")
  assert.equal((await L.promptHistory("summary")).uses, 2)
  await assert.rejects(L.renamePrompt("summary", "code-review"), /already exists/)
})

test("markdown export and import round-trip", async () => {
  const out = path.join(tmp, "export")
  const e = await L.exportLibrary(out)
  assert.deepEqual(e.written.sort(), ["code-review", "summary"])
  const md = await fs.readFile(path.join(out, "code-review.md"), "utf-8")
  assert.match(md, /^---\nname: code-review\ntitle: Code review\n/)
  // An edited file elsewhere is not replaced without force.
  await fs.writeFile(path.join(out, "summary.md"), "hand edit\n")
  assert.deepEqual((await L.exportLibrary(out)).skipped, ["summary"])
  assert.deepEqual((await L.exportLibrary(out, { force: true })).written, ["summary"])

  // Into a fresh library, as on another machine.
  L.closeLibrary()
  const db = L.DB_FILE
  await fs.rename(db, `${db}.away`)
  for (const s of ["-wal", "-shm"]) await fs.rm(`${db}${s}`, { force: true })
  await fs.writeFile(path.join(out, "Plain Note.md"), "No front matter, just text.\n")
  await fs.writeFile(path.join(out, "evil.md"), "---js\nrequire('child_process')\n---\nx\n")
  const r = await L.importLibrary(out)
  assert.deepEqual(r.added.sort(), ["code-review", "plain-note", "summary"])
  assert.equal(r.errors.length, 1)
  assert.match(r.errors[0].error, /bare "---"/)
  assert.equal((await L.getPrompt("plain-note")).title, "plain-note")
  assert.equal((await L.getPrompt("code-review")).body, "Review {{file}} for {{focus}}.")
  // Again: unchanged.
  assert.equal((await L.importLibrary(out)).same.length, 3)
  L.closeLibrary()
  await fs.rm(db, { force: true })
  for (const s of ["-wal", "-shm"]) await fs.rm(`${db}${s}`, { force: true })
  await fs.rename(`${db}.away`, db)
})

test("a database from a newer ws, or one that isn't a database, is refused and kept", async () => {
  L.closeLibrary()
  const { DatabaseSync } = await import("node:sqlite")
  const d = new DatabaseSync(L.DB_FILE)
  d.exec("PRAGMA user_version = 99")
  d.close()
  await assert.rejects(L.listPrompts(), /made by a newer ws/)
  const d2 = new DatabaseSync(L.DB_FILE)
  d2.exec(`PRAGMA user_version = ${L.SCHEMA}`)
  d2.close()
  assert.ok((await L.listPrompts()).length > 0)
  L.closeLibrary()

  const junk = path.join(tmp, "junk-root")
  await fs.mkdir(path.join(junk, "library"), { recursive: true })
  await fs.writeFile(path.join(junk, "library", "prompts.db"), "not a database at all, just text that is long enough to be read")
  const r = ws(["library"], { env: { WS_ROOT: junk } })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /can't be opened|not a database/)
  assert.equal(await fs.readFile(path.join(junk, "library", "prompts.db"), "utf-8"), "not a database at all, just text that is long enough to be read")
})

test("the CLI", async () => {
  const add = ws(["library", "add", "greet", "--title", "Greeting", "--tag", "misc"], { input: "Say hi to {{who}}.\n" })
  assert.equal(add.status, 0, add.stderr)
  assert.match(add.stdout, /Saved greet \(version 1\); it needs who/)
  assert.doesNotMatch(add.stderr, /ExperimentalWarning/)

  const ls = ws(["lib"])
  assert.equal(ls.status, 0, ls.stderr)
  assert.match(ls.stdout, /greet\s+Greeting/)
  assert.equal(JSON.parse(ws(["lib", "ls", "--json", "--tag", "misc"]).stdout).length, 1)

  const use = ws(["lib", "use", "greet", "who=Dana", "--no-copy"], { env: { WS_ID: "demo" } })
  assert.equal(use.status, 0, use.stderr)
  assert.equal(use.stdout, "Say hi to Dana.\n")
  assert.equal((await L.promptHistory("greet")).recent_uses[0].workstream, "demo")
  assert.match(ws(["lib", "use", "greet", "--no-copy"]).stderr, /needs who=/)
  assert.match(ws(["lib", "use", "greet", "oops"]).stderr, /takes var=value/)

  // Metadata alone: no editor, same text, new version.
  const ed = ws(["lib", "edit", "greet", "--tag", "misc,people"])
  assert.equal(ed.status, 0, ed.stderr)
  assert.match(ed.stdout, /version 2/)
  // Text by --text; the editor isn't opened (EDITOR=false would fail it).
  assert.match(ws(["lib", "edit", "greet", "--text", "Hello {{who}}!"]).stdout, /version 3/)
  // No text and no fields: the editor runs, and a failed editor saves nothing.
  const ed2 = ws(["lib", "edit", "greet"])
  assert.notEqual(ed2.status, 0)
  assert.match(ed2.stderr, /not saving/)
  assert.equal((await L.getPrompt("greet")).version, 3)

  assert.match(ws(["lib", "show", "greet@1"]).stdout, /Say hi to \{\{who\}\}\./)
  assert.match(ws(["lib", "history", "greet"]).stdout, /v3 .*body/)
  assert.match(ws(["lib", "find", "hello"]).stdout, /greet/)
  assert.match(ws(["lib", "tags"]).stdout, /people/)
  // Options a subcommand doesn't take are refused, not ignored.
  assert.match(ws(["lib", "use", "greet", "who=x", "--tag", "a"]).stderr, /doesn't take --tag/)
  assert.match(ws(["lib", "frobnicate"]).stderr, /unknown subcommand/)
  assert.match(ws(["lib", "purge", "greet"]).stderr, /add --yes/)
  assert.match(ws(["lib", "rm", "greet"]).stdout, /Archived greet/)
  assert.match(ws(["lib", "purge", "greet", "--yes"]).stdout, /Deleted greet/)
  // An unchanged ws prompt still means the resume prompt.
  assert.match(ws(["prompt", "nope"]).stderr, /nope/)
})

test("the MCP tools", async () => {
  const client = new Client({ name: "test", version: "0" })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../mcp/server.mjs", import.meta.url))], env: { ...process.env, WS_ROOT: process.env.WS_ROOT }, stderr: "pipe" }))
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args })
    return { text: r.content[0].text, error: !!r.isError }
  }
  try {
    assert.match((await call("ws_library_save", { name: "mcp-one", title: "From an agent", body: "Check {{url}}.", tags: ["web"] })).text, /Saved mcp-one \(version 1\)/)
    const refused = await call("ws_library_save", { name: "mcp-one", body: "Changed." })
    assert.equal(refused.error, true)
    assert.match(refused.text, /expect_version set to the token/)
    assert.match((await call("ws_library_save", { name: "mcp-one", body: "Check {{url}} twice.", expect_version: 1 })).text, /version 2/)
    assert.match((await call("ws_library_save", { name: "mcp-one", body: "x", expect_version: 1 })).text, /changed since you read it/)
    assert.match((await call("ws_library_find", { query: "twice" })).text, /^mcp-one \(v2\) From an agent \[web\] needs: url/)
    assert.match((await call("ws_library_find", {})).text, /code-review/)
    assert.match((await call("ws_library_get", { name: "mcp-one", vars: { url: "example.test" } })).text, /Check example\.test twice\./)
    assert.match((await call("ws_library_get", { name: "mcp-one", vars: { nope: "1" } })).text, /has no {{nope}}/)
    assert.match((await call("ws_library_get", { name: "mcp-one", version: 1 })).text, /current version is v2[\s\S]*Check \{\{url\}\}\./)
    assert.equal((await L.promptHistory("mcp-one")).recent_uses.filter((u) => u.via === "mcp").length, 2)
  } finally {
    await client.close()
  }
})

test("sync never carries the library", async () => {
  assert.equal(sync.forbidden("library", "main"), "this machine's prompt library")
  assert.equal(sync.forbiddenPath("library/prompts.db", "main"), "this machine's prompt library")
  assert.equal(sync.forbiddenPath("library/prompts.db-wal", "main"), "this machine's prompt library")
  assert.equal(sync.forbiddenPath("Library/prompts.db", "main"), "this machine's prompt library")
  // A workstream may still be called "library".
  assert.equal(sync.forbiddenPath("ws/library/open.md", "main"), null)

  // A real repo: the database is never committed, and the synced .gitignore gains no line an
  // older ws would refuse.
  const root = path.join(tmp, "sync-root")
  await fs.mkdir(path.join(root, "library"), { recursive: true })
  await fs.writeFile(path.join(root, "library", "prompts.db"), "db")
  const git = (...a) => spawnSync("git", ["-C", root, ...a], { encoding: "utf-8" })
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const sync = await import(${JSON.stringify(new URL("../lib/sync.mjs", import.meta.url).href)})
    const repo = sync.repos().find((r) => r.kind === "main")
    await sync.ensureRepo(repo)
  `], { encoding: "utf-8", env: { ...process.env, WS_ROOT: root } })
  assert.equal(r.status, 0, r.stderr)
  assert.match(await fs.readFile(path.join(root, ".git", "info", "exclude"), "utf-8"), /^\/library\/$/m)
  // Only the top folder: a workstream named "library" still syncs.
  await fs.mkdir(path.join(root, "ws", "library"), { recursive: true })
  await fs.writeFile(path.join(root, "ws", "library", "open.md"), "# open\n")
  assert.equal(git("check-ignore", "-q", "library/prompts.db").status, 0)
  assert.notEqual(git("check-ignore", "-q", "ws/library/open.md").status, 0)
  assert.doesNotMatch(await fs.readFile(path.join(root, ".gitignore"), "utf-8"), /library/)
  git("add", "-A")
  assert.doesNotMatch(git("ls-files").stdout, /^library\//m)
  assert.match(git("ls-files").stdout, /^ws\/library\/open\.md$/m)
})

test("a new database opened by several processes at once is set up once", async () => {
  const root = path.join(tmp, "race-root")
  await fs.mkdir(root, { recursive: true })
  const lib = new URL("../lib/library.mjs", import.meta.url).href
  const runs = Array.from({ length: 6 }, () => new Promise((resolve) => {
    const c = spawn(process.execPath, ["--input-type=module", "-e", `const L = await import(${JSON.stringify(lib)}); await L.listPrompts(); console.log("ok")`], { env: { ...process.env, WS_ROOT: root } })
    let out = "", err = ""
    c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (err += d))
    c.on("close", (code) => resolve({ code, out, err }))
  }))
  for (const r of await Promise.all(runs)) assert.equal(r.code, 0, r.err)
})

test("an edit refused for a newer version keeps the editor's text", async () => {
  await L.savePrompt({ name: "keep-me", title: "Keep", body: "One." })
  const bin = path.join(tmp, "edbin")
  await fs.mkdir(bin, { recursive: true })
  // An "editor" that writes new text, and meanwhile someone else saves a version.
  const lib = new URL("../lib/library.mjs", import.meta.url).href
  await fs.writeFile(path.join(bin, "ed"), `#!/bin/sh\nprintf 'Mine.' > "$1"\n"${process.execPath}" --input-type=module -e 'const L = await import(${JSON.stringify(lib)}); await L.savePrompt({ name: "keep-me", body: "Theirs." })'\n`, { mode: 0o755 })
  const r = ws(["lib", "edit", "keep-me"], { env: { EDITOR: path.join(bin, "ed") } })
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /changed since you read it[\s\S]*Your text is in/)
  const kept = (await fs.readdir(L.DIR)).find((f) => f.startsWith("unsaved-keep-me-"))
  assert.equal(await fs.readFile(path.join(L.DIR, kept), "utf-8"), "Mine.")
  assert.equal((await L.getPrompt("keep-me")).body, "Theirs.")
})

test("review fixes: cleared fields travel, purged prompts stay gone, any-agent, exclude before the first write", async () => {
  // A field cleared on one machine is cleared where the export is imported.
  await L.savePrompt({ name: "clear-me", title: "C", body: "Body.", description: "Old", tags: ["a"], tool: "codex" })
  const out = path.join(tmp, "export-clear")
  await L.exportLibrary(out)
  await L.savePrompt({ name: "clear-me", description: "", tags: [], tool: "" })
  const cleared = path.join(tmp, "export-cleared")
  await L.exportLibrary(cleared)
  await L.importLibrary(path.join(out, "clear-me.md"))
  assert.equal((await L.getPrompt("clear-me")).tool, "codex")
  await L.importLibrary(path.join(cleared, "clear-me.md"))
  const c = await L.getPrompt("clear-me")
  assert.deepEqual([c.description, c.tags, c.tool], ["", [], null])

  // A newer database is refused without being switched to WAL.
  const newer = path.join(tmp, "newer-root")
  await fs.mkdir(path.join(newer, "library"), { recursive: true })
  const { DatabaseSync } = await import("node:sqlite")
  const d = new DatabaseSync(path.join(newer, "library", "prompts.db"))
  d.exec("PRAGMA user_version = 99")
  d.close()
  const r = ws(["lib"], { env: { WS_ROOT: newer } })
  assert.match(r.stderr, /made by a newer ws/)
  const d2 = new DatabaseSync(path.join(newer, "library", "prompts.db"))
  assert.equal(d2.prepare("PRAGMA journal_mode").get().journal_mode, "delete")
  d2.close()

  // The library keeps itself out of a sync clone before ws sync has run there.
  const clone = path.join(tmp, "clone-root")
  await fs.mkdir(clone, { recursive: true })
  spawnSync("git", ["init", "-q", clone])
  assert.equal(ws(["lib", "add", "x", "--text", "y"], { env: { WS_ROOT: clone } }).status, 0)
  assert.match(await fs.readFile(path.join(clone, ".git", "info", "exclude"), "utf-8"), /^\/library\/$/m)
  spawnSync("git", ["-C", clone, "add", "-A"])
  assert.equal(spawnSync("git", ["-C", clone, "ls-files"], { encoding: "utf-8" }).stdout, "")
})

test("review fixes in the MCP tools", async () => {
  const client = new Client({ name: "test", version: "0" })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../mcp/server.mjs", import.meta.url))], env: { ...process.env, WS_ROOT: process.env.WS_ROOT }, stderr: "pipe" }))
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args })
    return { text: r.content[0].text, error: !!r.isError }
  }
  try {
    await call("ws_library_save", { name: "gone-soon", body: "Text.", tool: "codex" })
    const before = (await L.getPrompt("gone-soon")).uses
    await call("ws_library_get", { name: "gone-soon", use: false })
    assert.equal((await L.getPrompt("gone-soon")).uses, before)
    assert.match((await call("ws_library_save", { name: "gone-soon", tool: "any", expect_version: 1 })).text, /version 2/)
    assert.equal((await L.getPrompt("gone-soon")).tool, null)
    await L.archivePrompt("gone-soon")
    await L.purgePrompt("gone-soon")
    const back = await call("ws_library_save", { name: "gone-soon", body: "Old edit.", expect_version: 2 })
    assert.equal(back.error, true)
    assert.match(back.text, /deleted or renamed/)
    await assert.rejects(L.getPrompt("gone-soon"), /No prompt/)
  } finally {
    await client.close()
  }
})

test("round 2: an unwritable exclude stops the library; the old unanchored line is removed", async () => {
  const clone = path.join(tmp, "locked-clone")
  await fs.mkdir(clone, { recursive: true })
  spawnSync("git", ["init", "-q", clone])
  const info = path.join(clone, ".git", "info")
  await fs.writeFile(path.join(info, "exclude"), "library/\n")
  // The old line goes and the anchored one takes its place.
  assert.equal(ws(["lib", "add", "x", "--text", "y"], { env: { WS_ROOT: clone } }).status, 0)
  const ex = await fs.readFile(path.join(info, "exclude"), "utf-8")
  assert.match(ex, /^\/library\/$/m)
  assert.doesNotMatch(ex, /^library\/$/m)

  const locked = path.join(tmp, "locked-clone-2")
  await fs.mkdir(locked, { recursive: true })
  spawnSync("git", ["init", "-q", locked])
  await fs.chmod(path.join(locked, ".git", "info"), 0o500)
  const r = ws(["lib", "add", "x", "--text", "y"], { env: { WS_ROOT: locked } })
  await fs.chmod(path.join(locked, ".git", "info"), 0o700)
  assert.notEqual(r.status, 0)
  assert.match(r.stderr, /can't keep itself out of sync/)
  assert.equal(existsSync(path.join(locked, "library", "prompts.db")), false)

  // Tags in the archived view count archived prompts.
  await L.savePrompt({ name: "tagged-old", body: "x", tags: ["vintage"] })
  await L.archivePrompt("tagged-old")
  assert.ok(!(await L.listTags()).some((t) => t.tag === "vintage"))
  assert.deepEqual((await L.listTags({ archived: true })).find((t) => t.tag === "vintage"), { tag: "vintage", count: 1 })
})

test("CodeRabbit: identity tokens, uses across a rename, option values, a taken name before the editor", async () => {
  await L.savePrompt({ name: "ident", title: "First", body: "First body." })
  const first = await L.getPrompt("ident")
  assert.match(first.token, /^1\.[0-9a-z]+\.[0-9a-z]+$/)
  // Renamed away, and a new prompt takes the name at version 1: the old token is refused.
  await L.renamePrompt("ident", "ident-old")
  await new Promise((r) => setTimeout(r, 5))
  await L.savePrompt({ name: "ident", title: "Second", body: "Second body." })
  await assert.rejects(L.savePrompt({ name: "ident", body: "Stale edit." }, { expectVersion: first.token }), /different prompt/)
  assert.equal((await L.getPrompt("ident")).body, "Second body.")
  const second = await L.getPrompt("ident")
  assert.equal((await L.savePrompt({ name: "ident", body: "Fresh edit." }, { expectVersion: second.token })).version, 2)
  await assert.rejects(L.savePrompt({ name: "ident", body: "x" }, { expectVersion: "nonsense!" }), /is not a version/)

  // A use is recorded against the prompt read, even after a rename.
  await L.renamePrompt("ident-old", "ident-older")
  await L.recordUse("ident-old", { via: "cli", id: first.id })
  assert.equal((await L.getPrompt("ident-older")).uses, 1)

  assert.match(ws(["lib", "ls", "--tag"]).stderr, /--tag needs a value/)
  assert.match(ws(["lib", "find", "x", "--limit"]).stderr, /--limit must be/)
  // A taken name is refused before the editor runs (EDITOR=false would fail otherwise).
  const r = ws(["lib", "add", "ident"])
  assert.match(r.stderr, /already exists/)
  assert.doesNotMatch(r.stderr, /editor/)
})

test("round 3: an older version's token is stale; MCP replies say archived, older and restored", async () => {
  await L.savePrompt({ name: "hist", title: "H", body: "One {{x}}." })
  await L.savePrompt({ name: "hist", body: "Two {{x}}." })
  const old = await L.getPrompt("hist@1")
  assert.match(old.token, /^1\./)
  await assert.rejects(L.savePrompt({ name: "hist", body: "Over v2." }, { expectVersion: old.token }), /changed since you read it/)
  assert.equal((await L.getPrompt("hist")).body, "Two {{x}}.")

  const client = new Client({ name: "test", version: "0" })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../mcp/server.mjs", import.meta.url))], env: { ...process.env, WS_ROOT: process.env.WS_ROOT }, stderr: "pipe" }))
  const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).content[0].text
  try {
    assert.match(await call("ws_library_get", { name: "hist", version: 1, vars: { x: "a" }, use: false }), /older version; the current version is v2[\s\S]*One a\./)
    await L.archivePrompt("hist")
    assert.match(await call("ws_library_get", { name: "hist", vars: { x: "a" }, use: false }), /\(archived\)[\s\S]*Two a\./)
    const tok = (await L.getPrompt("hist")).token
    assert.match(await call("ws_library_save", { name: "hist", body: "Two {{x}}.", expect_version: tok }), /No change to its text.*archived and is restored/)
  } finally {
    await client.close()
  }
})

// ------------------------------------------------------------- releases, runs, feedback

// A stand-in for the model endpoint: answers every chat call with a fixed reply and keeps the requests.
async function stubModel(reply) {
  const http = await import("node:http")
  const seen = []
  const server = http.createServer((req, res) => {
    let b = ""
    req.on("data", (c) => (b += c))
    req.on("end", () => {
      res.setHeader("content-type", "application/json")
      if (req.url.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "stub" }] }))
      const body = JSON.parse(b)
      seen.push(body)
      const r = typeof reply === "function" ? reply(body) : reply
      res.end(JSON.stringify({ choices: [{ finish_reason: r.finish || "stop", message: { content: r.content } }] }))
    })
  })
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok))
  const url = `http://127.0.0.1:${server.address().port}/v1`
  return { url, seen, close: () => new Promise((ok) => server.close(ok)) }
}

test("a schema 1 library with data is upgraded in place", async () => {
  const root = path.join(tmp, "v1-root")
  await fs.mkdir(path.join(root, "library"), { recursive: true })
  const { DatabaseSync } = await import("node:sqlite")
  const d = new DatabaseSync(path.join(root, "library", "prompts.db"))
  d.exec(L.MIGRATIONS[0])
  const at = new Date().toISOString()
  d.prepare("INSERT INTO prompts (name, title, body, version, created_at, updated_at, use_count) VALUES ('old', 'Old', 'Old {{x}} body.', 2, ?, ?, 3)").run(at, at)
  d.prepare("INSERT INTO prompt_versions (prompt_id, version, title, body, tags, created_at) VALUES (1, 1, 'Old', 'First.', '[]', ?), (1, 2, 'Old', 'Old {{x}} body.', '[]', ?)").run(at, at)
  d.prepare("INSERT INTO prompt_uses (prompt_id, version, used_at, via) VALUES (1, 2, ?, 'cli')").run(at)
  d.prepare("INSERT INTO prompts (name, title, body, version, created_at, updated_at) VALUES ('lit', 'Lit', 'Keep {{> as-is}} here.', 1, ?, ?)").run(at, at)
  d.prepare("INSERT INTO prompt_versions (prompt_id, version, title, body, tags, created_at) VALUES (2, 1, 'Lit', 'Keep {{> as-is}} here.', '[]', ?)").run(at)
  d.exec("PRAGMA user_version = 1")
  d.close()
  const env = { WS_ROOT: root }
  const r = ws(["library", "show", "old", "--json"], { env })
  assert.equal(r.status, 0, r.stderr)
  const p = JSON.parse(r.stdout)
  assert.equal(p.version, 2)
  assert.equal(p.uses, 3)
  assert.deepEqual([p.length, p.requires, p.release.approved], ["", [], null])
  assert.equal(ws(["library", "approve", "old"], { env }).status, 0)
  // Text saved before includes existed keeps a "{{>" as written.
  const lit = ws(["library", "use", "lit", "--no-copy"], { env })
  assert.equal(lit.status, 0, lit.stderr)
  assert.match(lit.stdout, /Keep \{\{> as-is\}\} here\./)
  assert.match(ws(["library", "history", "old"], { env }).stdout, /v2 .*✓ approved/)
  const d2 = new DatabaseSync(path.join(root, "library", "prompts.db"))
  assert.equal(d2.prepare("PRAGMA user_version").get().user_version, 2)
  d2.close()
})

test("approval: uses get the release, edits stay drafts, the hash says what changed", async () => {
  await L.savePrompt({ name: "rel-a", title: "A", body: "Version one {{x}}.", tags: ["t"] })
  let r = await L.resolvePrompt("rel-a")
  assert.equal(r.state, "unapproved")
  const a1 = await L.approvePrompt("rel-a", { by: "tester", note: "ok" })
  assert.equal(a1.changed, true)
  assert.equal((await L.approvePrompt("rel-a")).changed, false)
  await L.savePrompt({ name: "rel-a", body: "Version two {{x}}." })
  r = await L.renderPrompt("rel-a", { x: "y" })
  assert.equal(r.text, "Version one y.")
  assert.equal(r.state, "changed")
  assert.match(L.servedNote(r), /approved release \(version 1\); the draft \(version 2\)/)
  assert.equal((await L.renderPrompt("rel-a", { x: "y" }, { draft: true })).text, "Version two y.")
  assert.equal((await L.getPrompt("rel-a")).body, "Version two {{x}}.") // editing reads the draft
  // A tag-only change isn't a change to what the prompt produces.
  await L.savePrompt({ name: "rel-b", title: "B", body: "Same." })
  await L.approvePrompt("rel-b")
  await L.savePrompt({ name: "rel-b", tags: ["new"] })
  assert.equal((await L.getPrompt("rel-b")).release.changed, false)
  // Requirements and length are part of it.
  await L.savePrompt({ name: "rel-b", length: "about 100 words" })
  assert.equal((await L.getPrompt("rel-b")).release.changed, true)
  // Approving an older version, or the version a token names; the record says who.
  const tok = (await L.getPrompt("rel-a@1")).token
  const back = await L.approvePrompt("rel-a", { expectVersion: tok })
  assert.equal(back.changed, false) // v1 is already the release
  await L.approvePrompt("rel-a@2")
  assert.equal((await L.renderPrompt("rel-a", { x: "y" })).text, "Version two y.")
  const h = await L.promptHistory("rel-a")
  assert.deepEqual(h.releases.map((x) => x.version), [2, 1])
  assert.equal(h.releases[1].by, "tester")
  // The use records the hash of what was used.
  const u = await L.renderPrompt("rel-a", { x: "y" })
  await L.recordUse("rel-a", { id: u.prompt.id, created: u.prompt.created, version: u.prompt.version, hash: u.hash })
  assert.equal((await L.promptHistory("rel-a")).recent_uses[0].hash, L.shortHash(u.hash))
  await L.archivePrompt("rel-b")
  await assert.rejects(L.approvePrompt("rel-b"), /archived/)
})

test("includes: filled in, pinned, frozen into a release, and checked on save", async () => {
  await L.savePrompt({ name: "inc-tone", title: "Tone", body: "Be formal." })
  await L.savePrompt({ name: "inc-main", title: "Main", body: "Write about {{topic}}.\n{{> inc-tone}}\n{{> inc-pin@1}}" }).catch((e) => assert.match(e.message, /inc-pin.*isn't in the library/))
  await L.savePrompt({ name: "inc-pin", title: "Pin", body: "Pinned one {{who}}." })
  await L.savePrompt({ name: "inc-pin", body: "Pinned two {{who}}." })
  await L.savePrompt({ name: "inc-main", title: "Main", body: "Write about {{topic}}.\n{{> inc-tone}}\n{{> inc-pin@1}}" })
  const p = await L.getPrompt("inc-main")
  assert.deepEqual(p.vars.sort(), ["topic", "who"])
  assert.deepEqual(p.includes, [{ name: "inc-tone", version: null }, { name: "inc-pin", version: 1 }])
  assert.equal((await L.renderPrompt("inc-main", { topic: "x", who: "y" })).text, "Write about x.\nBe formal.\nPinned one y.")
  // An approved include gives its release; the release of the includer is frozen.
  await L.approvePrompt("inc-tone")
  await L.savePrompt({ name: "inc-tone", body: "Be casual." })
  assert.match((await L.renderPrompt("inc-main", { topic: "x", who: "y" })).text, /Be formal\./)
  const a = await L.approvePrompt("inc-main")
  assert.deepEqual(a.unapproved_includes, [])
  await L.approvePrompt("inc-tone")
  const after = await L.renderPrompt("inc-main", { topic: "x", who: "y" })
  assert.match(after.text, /Be formal\./) // inc-main's release keeps the text it was approved with
  assert.equal(after.state, "changed")
  assert.match(L.servedNote(after), /a prompt it includes has changed/)
  // Loops, missing versions and depth are refused.
  await assert.rejects(L.savePrompt({ name: "inc-tone", body: "{{> inc-main}}" }), /includes itself/)
  await assert.rejects(L.savePrompt({ name: "inc-x", title: "X", body: "{{> inc-pin@9}}" }), /no version 9/)
  await assert.rejects(L.savePrompt({ name: "inc-self", title: "S", body: "{{> inc-self}}" }), /isn't in the library|includes itself/)
  // Renaming or archiving an included prompt says who includes it; purging it is refused.
  assert.deepEqual((await L.archivePrompt("inc-pin")).dependents.map((x) => x.name), ["inc-main"])
  await assert.rejects(L.purgePrompt("inc-pin"), /still filled in by inc-main/)
  await L.archivePrompt("inc-pin", false)
  const rn = await L.renamePrompt("inc-pin", "inc-pinned")
  assert.deepEqual(rn.dependents.map((x) => x.name), ["inc-main"])
  await assert.rejects(L.renderPrompt("inc-main", { topic: "x", who: "y" }, { draft: true }), /includes "inc-pin", which isn't in the library/)
  assert.match((await L.getPrompt("inc-main")).release.error, /isn't in the library/)
  await L.renamePrompt("inc-pinned", "inc-pin")
  // {{> x}} isn't a variable.
  assert.deepEqual(store.variablesIn("{{> a}} {{b}}"), ["b"])
  // Markdown carries length and requirements; a folder whose prompts include each other imports in any order.
  const dir = path.join(tmp, "inc-export")
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, "a-first.md"), "---\nname: inc-imp-a\ntitle: A\nlength: 10-20 words\nrequires:\n  - \"mention: zeta\"\n---\nUses {{> inc-imp-b}}\n")
  await fs.writeFile(path.join(dir, "b-second.md"), "---\nname: inc-imp-b\ntitle: B\n---\nthe second.\n")
  const imp = await L.importLibrary(dir)
  assert.deepEqual(imp.errors, [])
  assert.deepEqual(imp.added.sort(), ["inc-imp-a", "inc-imp-b"])
  const ia = await L.getPrompt("inc-imp-a")
  assert.equal(ia.length, "10-20 words")
  assert.deepEqual(ia.requires, ["mention: zeta"])
  assert.equal(ia.release.approved, null) // import never approves
  assert.match(L.toMarkdown(ia), /length: 10-20 words[\s\S]*mention: zeta/)
})

test("requirement checks", () => {
  assert.deepEqual(L.parseLength("300-500 words"), { min: 300, max: 500 })
  assert.deepEqual(L.parseLength("up to 50 words"), { min: 0, max: 50 })
  assert.deepEqual(L.parseLength("about 100 words"), { min: 80, max: 120 })
  assert.equal(L.parseLength("two paragraphs"), null)
  const out = "Intro text here.\n\n| Task | Owner | Due date |\n|---|:---:|---|\n| 1 | Sam | Friday |\n\nRisks are low."
  const c = L.checkOutput(out, { length: "10-30 words", requires: ["table: task | owner | due", "mention: risks", "table: Budget | Spend", "Formal tone"] })
  assert.deepEqual(c.map((x) => x.ok), [true, true, true, false, null])
  assert.match(c[3].detail, /no table with budget, spend/)
  assert.equal(L.checkOutput("no tables", { requires: ["table: A"] })[0].detail, "no markdown table in the output")
  assert.equal(L.checkOutput("x", { length: "two paragraphs" })[0].ok, null)
  assert.throws(() => L.parseRequires(Array(31).fill("x")), /at most 30/)
})

test("test runs: the draft runs on inputs, the output and checks are kept, inputs only by hash", async () => {
  const model = await stubModel((body) => ({ content: `| Item | Owner |\n|---|---|\n| a | b |\n(${body.messages.at(-1).content.length})`, finish: body.messages.at(-1).content.includes("LONG") ? "length" : "stop" }))
  process.env.WS_LLM_URL = model.url
  process.env.WS_LLM_MODEL = "stub"
  try {
    await L.savePrompt({ name: "run-p", title: "R", body: "Summarize for {{who}}.", requires: ["table: Item | Owner", "mention: risk"], length: "up to 20 words" })
    await L.approvePrompt("run-p")
    await L.savePrompt({ name: "run-p", body: "Summarize briefly for {{who}}." })
    const run = await L.testPrompt("run-p", { vars: { who: "the team" }, inputs: [{ name: "notes.txt", text: "SECRET source text" }] })
    const sent = model.seen.at(-1).messages.at(-1).content
    assert.match(sent, /^Summarize briefly for the team\.\n\nThe output must meet these requirements:\n- Length: up to 20 words\.\n- Include a Markdown table with these columns: Item, Owner\.\n- Mention "risk"\.\n\n---\nSource: notes\.txt\n\nSECRET source text$/)
    assert.equal(run.version, 2)
    assert.deepEqual(run.checks.map((c) => c.ok), [true, true, false])
    assert.equal(run.inputs[0].name, "notes.txt")
    assert.equal(run.inputs[0].sha256.length, 64)
    const { DatabaseSync } = await import("node:sqlite")
    const raw = new DatabaseSync(L.DB_FILE, { readOnly: true })
    assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM prompt_runs WHERE inputs LIKE '%SECRET%'").get().n, 0)
    raw.close()
    const rel = await L.testPrompt("run-p", { vars: { who: "x" }, release: true })
    assert.equal(rel.version, 1)
    const cut = await L.testPrompt("run-p", { vars: { who: "LONG" } })
    assert.equal(cut.checks[0].kind, "finish")
    assert.equal(cut.checks[0].ok, false)
    assert.deepEqual((await L.listRuns("run-p")).map((r) => r.id), [cut.id, rel.id, run.id])
    const cmp = await L.comparePrompts(run.id, rel.id)
    assert.equal(cmp.kind, "runs")
    assert.ok(cmp.lines.some((l) => l.op === "+"))
    const vs = await L.comparePrompts("run-p@1", "run-p@2")
    assert.deepEqual(vs.lines.filter((l) => l.op !== " ").map((l) => l.op + l.line), ["-Summarize for {{who}}.", "+Summarize briefly for {{who}}."])
    assert.match((await L.comparePrompts("run-p@release", "run-p")).a, /@release \(v1\)/)
    // Feedback: on runs and uses, averaged per version, and a suggestion that is never saved.
    await L.ratePrompt("run-p", 2, { run: run.id, note: "missing the risks" })
    await assert.rejects(L.ratePrompt("run-p", 4), /hasn't been used yet/)
    const u = await L.renderPrompt("run-p", { who: "x" })
    await L.recordUse("run-p", { id: u.prompt.id, created: u.prompt.created, version: u.prompt.version, hash: u.hash })
    await L.ratePrompt("run-p", 4, { note: "fine" })
    await assert.rejects(L.ratePrompt("run-p", 6), /1 to 5/)
    const fb = await L.promptFeedback("run-p")
    assert.deepEqual(fb.versions, [{ version: 2, ratings: 1, average: 2 }, { version: 1, ratings: 1, average: 4 }])
    const before = (await L.getPrompt("run-p")).version
    const sug = await L.suggestRevision("run-p")
    assert.equal(sug.notes, 2)
    assert.match(model.seen.at(-1).messages.at(-1).content, /missing the risks/)
    assert.equal((await L.getPrompt("run-p")).version, before)
    // The CLI, on the same stub.
    const env = { WS_LLM_URL: model.url, WS_LLM_MODEL: "stub" }
    const input = path.join(tmp, "in.txt")
    await fs.writeFile(input, "Some notes.")
    const t = await wsAsync(["library", "test", "run-p", "who=x", "--input", input], { env })
    assert.equal(t.status, 0, t.stderr)
    assert.match(t.stdout, /✓ table: Item \| Owner[\s\S]*✗ mention: risk/)
    assert.match(ws(["library", "runs", "run-p"]).stdout, /run \d+ +v2/)
    assert.match(ws(["library", "diff", "run-p@1", "run-p@2"]).stdout, /-Summarize for[\s\S]*\+Summarize briefly/)
    assert.match(ws(["library", "rate", "run-p", "5", "--run", String(run.id)]).stdout, /Rated run/)
    assert.match(ws(["library", "feedback", "run-p"]).stdout, /v2 +5\/5/)
    assert.match(ws(["library", "use", "run-p", "who=x", "--no-copy"]).stderr, /approved release \(version 1\)/)
    assert.match(ws(["library", "approve", "run-p"]).stdout, /Approved run-p version 2/)
    // No model set up: a clear refusal.
    delete process.env.WS_LLM_URL
    await assert.rejects(L.testPrompt("run-p", { vars: { who: "x" } }), /No model is set up/)
  } finally {
    delete process.env.WS_LLM_URL
    delete process.env.WS_LLM_MODEL
    await model.close()
  }
})

test("the MCP tools: uses get the release; saves are drafts; rate", async () => {
  await L.savePrompt({ name: "mcp-rel", title: "M", body: "Approved {{x}}.", requires: ["mention: alpha"], length: "about 50 words" })
  await L.approvePrompt("mcp-rel")
  await L.savePrompt({ name: "mcp-rel", body: "Draft {{x}}." })
  const client = new Client({ name: "test", version: "0" })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../mcp/server.mjs", import.meta.url))], env: { ...process.env, WS_ROOT: process.env.WS_ROOT }, stderr: "pipe" }))
  const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).content[0].text
  try {
    const got = await call("ws_library_get", { name: "mcp-rel", vars: { x: "a" } })
    assert.match(got, /approved release \(version 1\)[\s\S]*Approved a\.\n\nThe output must meet these requirements:\n- Length: about 50 words\.\n- Mention "alpha"\./)
    const edit = await call("ws_library_get", { name: "mcp-rel", use: false })
    assert.match(edit, /token 2\.[\s\S]*this draft has changed since[\s\S]*Draft \{\{x\}\}\./)
    const tok = /token (\S+)\)/.exec(edit)[1]
    assert.match(await call("ws_library_save", { name: "mcp-rel", body: "Draft three {{x}}.", requires: ["mention: beta"], expect_version: tok }), /version 3\. Uses still get the approved version 1/)
    assert.deepEqual((await L.getPrompt("mcp-rel")).requires, ["mention: beta"])
    assert.match(await call("ws_library_rate", { name: "mcp-rel", rating: 3, note: "too long" }), /Rated use \d+ \(v1\)/)
    assert.equal((await L.promptFeedback("mcp-rel")).items[0].note, "too long")
    const plain = await call("ws_library_get", { name: "mcp-rel" })
    assert.match(plain, /Approved \{\{x\}\}\./)
  } finally {
    await client.close()
  }
})

test("review round 1: approve by hash, size cap, include syntax, export pins, MCP edit reads", async () => {
  // An include that changed after the parent was read is refused at approval.
  await L.savePrompt({ name: "r1-inc", title: "I", body: "Reviewed text." })
  await L.savePrompt({ name: "r1-top", title: "T", body: "Top {{> r1-inc}}" })
  const seen = (await L.getPrompt("r1-top")).release.hash
  await L.savePrompt({ name: "r1-inc", body: "Changed after review." })
  await assert.rejects(L.approvePrompt("r1-top", { expectHash: seen }), /reads differently/)
  const now = (await L.getPrompt("r1-top")).release.hash
  assert.equal((await L.approvePrompt("r1-top", { expectHash: now })).changed, true)
  assert.match(ws(["library", "approve", "r1-top", "--hash", "short"]).stderr, /at least 12|reads differently/)
  // Filled-in size is capped.
  await L.savePrompt({ name: "r1-big", title: "B", body: "x".repeat(150_000) })
  await assert.rejects(L.savePrompt({ name: "r1-bigger", title: "B", body: "{{> r1-big}} {{> r1-big}} {{> r1-big}}" }), /more than 400000 characters/)
  // A malformed include is refused, not sent as text.
  await assert.rejects(L.savePrompt({ name: "r1-bad", title: "B", body: "{{> Tone}}" }), /isn't an include/)
  await assert.rejects(L.savePrompt({ name: "r1-bad", title: "B", body: "{{>x@v2}}" }), /isn't an include/)
  // Taking a name others include says so.
  await L.savePrompt({ name: "r1-dep", title: "D", body: "Uses {{> r1-gone}}" }).catch(() => {})
  await L.savePrompt({ name: "r1-old", title: "O", body: "Old." })
  await L.savePrompt({ name: "r1-dep", title: "D", body: "Uses {{> r1-old}}" })
  await L.renamePrompt("r1-old", "r1-older")
  assert.deepEqual((await L.savePrompt({ name: "r1-old", title: "N", body: "New." })).includedBy, ["r1-dep"])
  // Export names pins to older versions.
  await L.savePrompt({ name: "r1-pin", title: "P", body: "{{> r1-inc@1}}" })
  const ex = await L.exportLibrary(path.join(tmp, "r1-export"))
  assert.deepEqual(ex.pinned.filter((x) => x.name.startsWith("r1-")), [{ name: "r1-pin", include: "r1-inc@1" }])
  // MCP: use: false with values fills the draft; a use reply carries no token but a use id.
  await L.savePrompt({ name: "r1-m", title: "M", body: "Release {{x}} {{> r1-inc}}" })
  await L.approvePrompt("r1-m")
  await L.savePrompt({ name: "r1-m", body: "Draft {{x}} {{> r1-inc}}" })
  const client = new Client({ name: "test", version: "0" })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../mcp/server.mjs", import.meta.url))], env: { ...process.env, WS_ROOT: process.env.WS_ROOT }, stderr: "pipe" }))
  const call = async (name, args = {}) => (await client.callTool({ name, arguments: args })).content[0].text
  try {
    assert.match(await call("ws_library_get", { name: "r1-m", vars: { x: "a" }, use: false }), /Draft a Changed after review\./)
    const used = await call("ws_library_get", { name: "r1-m", vars: { x: "a" } })
    assert.match(used, /Release a/)
    assert.doesNotMatch(used, /token/)
    assert.doesNotMatch(used, /length:|Output requirements/)
    const id = Number(/use (\d+);/.exec(used)[1])
    assert.match(await call("ws_library_rate", { name: "r1-m", rating: 2, use: id }), new RegExp(`Rated use ${id} `))
  } finally {
    await client.close()
  }
})

test("review round 2: shared includes are filled once and counted once; pins all flagged; stricter include syntax", async () => {
  // 7 includes of a prompt that includes 40k characters: 280k real, under the cap.
  await L.savePrompt({ name: "r2-leaf", title: "L", body: "y".repeat(40_000) })
  await L.savePrompt({ name: "r2-mid", title: "M", body: "{{> r2-leaf}}" })
  const seven = Array(7).fill("{{> r2-mid}}").join("\n")
  await L.savePrompt({ name: "r2-seven", title: "S", body: seven })
  assert.equal((await L.resolvePrompt("r2-seven", { draft: true })).text.length, 280_006)
  // Wide fan-out is quick: each distinct include is filled in once.
  await L.savePrompt({ name: "r2-wide", title: "W", body: Array(60).fill("{{> r2-leaf}}").join("") }).catch((e) => assert.match(e.message, /more than 400000/))
  const t0 = Date.now()
  await L.savePrompt({ name: "r2-fan", title: "F", body: Array(60).fill("{{> r2-mid}}").join("") }).catch(() => {})
  await L.listPrompts()
  assert.ok(Date.now() - t0 < 3000, `took ${Date.now() - t0} ms`)
  // Every pin is named on export.
  await L.savePrompt({ name: "r2-pin-cur", title: "P", body: "{{> r2-leaf@1}}" })
  const ex = await L.exportLibrary(path.join(tmp, "r2-export"))
  assert.ok(ex.pinned.some((x) => x.name === "r2-pin-cur"))
  // A "{{>" that doesn't close is refused too.
  await assert.rejects(L.savePrompt({ name: "r2-bad", title: "B", body: "x {{> missing}" }), /isn't an include/)
  await assert.rejects(L.savePrompt({ name: "r2-bad", title: "B", body: "x {{> missing" }), /isn't an include/)
})

test("CodeRabbit on #47: purge checks paths through archived prompts; an older version brings its own title and tool", async () => {
  await L.savePrompt({ name: "cr-leaf", title: "Leaf", body: "Leaf." })
  await L.savePrompt({ name: "cr-mid", title: "Mid", body: "{{> cr-leaf}}" })
  await L.savePrompt({ name: "cr-top", title: "Top", body: "{{> cr-mid}}" })
  await L.archivePrompt("cr-mid")
  await L.archivePrompt("cr-leaf")
  await assert.rejects(L.purgePrompt("cr-leaf"), /still filled in by cr-top/)
  await L.approvePrompt("cr-top") // its release is frozen and doesn't need cr-leaf
  await L.archivePrompt("cr-top")
  assert.equal((await L.purgePrompt("cr-leaf")).purged, true)
  await L.savePrompt({ name: "cr-tool", title: "One", body: "One.", tool: "codex" })
  await L.savePrompt({ name: "cr-tool", title: "Two", body: "Two.", tool: "claude" })
  const r = await L.resolvePrompt("cr-tool@1")
  assert.deepEqual([r.prompt.title, r.prompt.tool], ["One", "codex"])
})

test("requirements go with the prompt to every use", async () => {
  assert.equal(L.requirementsBlock("", []), "")
  assert.equal(L.requirementsBlock("300-500 words", ["table: A | B", "mention: risks", "Ends with next steps", "Formal tone."]),
    "\n\nThe output must meet these requirements:\n- Length: 300-500 words.\n- Include a Markdown table with these columns: A, B.\n- Mention \"risks\".\n- Ends with next steps.\n- Formal tone.")
  await L.savePrompt({ name: "req-use", title: "R", body: "Write about {{x}}.", requires: ["mention: alpha"] })
  assert.equal((await L.renderPrompt("req-use", { x: "y" })).text, "Write about y.\n\nThe output must meet these requirements:\n- Mention \"alpha\".")
  await L.approvePrompt("req-use")
  await L.savePrompt({ name: "req-use", requires: ["mention: beta"] })
  // The release keeps the requirements it was approved with; the draft has its own.
  assert.match((await L.renderPrompt("req-use", { x: "y" })).text, /Mention "alpha"/)
  assert.match((await L.renderPrompt("req-use", { x: "y" }, { draft: true })).text, /Mention "beta"/)
  assert.match(ws(["library", "use", "req-use", "x=y", "--no-copy"]).stdout, /- Mention "alpha"\./)
  // Editing reads the text as written, without the block.
  assert.equal((await L.getPrompt("req-use")).body, "Write about {{x}}.")
})
