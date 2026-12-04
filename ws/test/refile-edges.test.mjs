// The edges of refiling and of the "what isn't listed" notes: a draft replaced since it was
// shown, a summary that can't be queued, a relink that fails partway, an off-topic draft
// accepted through MCP, and a list with nothing to show that still has open items behind it.
import { test, after } from "node:test"
import assert from "node:assert/strict"
import { promises as fs } from "node:fs"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { mkTmp } from "./tmp.mjs"

const tmp = await mkTmp("ws-refile-edges-")
process.env.WS_ROOT = path.join(tmp, "root")
process.env.WS_NO_SPAWN = "1"
delete process.env.WS_LLM_URL
await fs.mkdir(process.env.WS_ROOT, { recursive: true })
await fs.writeFile(path.join(process.env.WS_ROOT, "config.json"), JSON.stringify({ sync: { machine: "test", auto: false } }))
const store = await import("../lib/store.mjs")
const cap = await import("../lib/capture.mjs")
const sum = await import("../lib/summarize.mjs")

const BIN = fileURLToPath(new URL("../bin/ws.mjs", import.meta.url))
const ws = (args, env = {}) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf-8", env: { ...process.env, ...env } })
const dir = (...p) => path.join(tmp, ...p)
const mk = async (id, cwd, fields = {}) => { await fs.mkdir(cwd, { recursive: true }); return store.createWorkstream(id, { title: `Title of ${id}`, cwd, ...fields }) }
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
const edit = (cwd) => ({ name: "Edit", input: { file_path: path.join(cwd, "index.html") } })
const mcpLog = (id, summary) => ({ name: "mcp__ws__ws_log", input: { id, summary } })
const sessionsOf = async (id) => (await store.getWorkstream(id)).logs.map((l) => l.session).filter(Boolean)
// Filed under `portal` the way 0.6 did it: by the folder, with no record of how.
const misfile = async (session, tools) => {
  const r = await cap.captureSession({ tool: "claude", session_id: session, transcript_path: await transcript(session, tools), cwd: dir("projects"), wsId: "portal" })
  if (r.file) await fs.writeFile(r.file, (await fs.readFile(r.file, "utf-8")).replace(/^filed_by: .*\n/m, ""))
  return r
}
const draftFor = (id, session, extra = {}) => store.stringifyMd("\nDrafted from the wrong side.\n", { ws: id, session, tool: "claude", model: "m", created: "2026-01-01T00:00:00.000Z", close: [], add: [], unverified: [], decide: [], ...extra })
const mcp = async () => {
  const client = new Client({ name: "test", version: "0" })
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../mcp/server.mjs", import.meta.url))], env: { ...process.env } }))
  after(() => client.close())
  return async (name, args) => (await client.callTool({ name, arguments: args })).content[0].text
}

test("nothing to list, but open items behind it: ws ls and ws_list say how many", async () => {
  await mk("attic", dir("attic"), { status: "parked" })
  await store.addItem("attic", "Sort the boxes")
  await store.addItem("attic", "Label the shelves")
  const out = ws(["ls"])
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, /No active or waiting workstreams\. 1 parked, done or archived, with 2 open items: add --all/)
  const call = await mcp()
  assert.match(await call("ws_list", {}), /No active or waiting workstreams, but 2 open items in parked, done or archived ones; all: true shows them\./)
  assert.match(await call("ws_list", { all: true }), /attic/)
})

test("a refile told which draft was shown refuses another one, and drops the one it was shown", async () => {
  await mk("portal", dir("projects"))
  await mk("books", dir("elsewhere", "books"))
  await misfile("s-print-0001", [edit(dir("elsewhere", "books"))])
  const tag = store.sessionTag("s-print-0001")
  const file = path.join(store.proposalsDir("portal"), `${tag}.md`)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, draftFor("portal", "s-print-0001", { log: `${store.today()}_${tag}.md` }))
  await assert.rejects(cap.refileSession("s-print-0001", "books", { from: "portal", fingerprint: "0".repeat(16) }), /This draft changed since it was shown/)
  assert.ok((await sessionsOf("portal")).includes("s-print-0001"))
  await fs.access(file)
  const shown = (await sum.listProposals("portal")).find((p) => p.session === "s-print-0001")
  const r = await cap.refileSession("s-print-0001", "books", { from: "portal", fingerprint: sum.proposalFingerprint(shown) })
  assert.equal(r.action, "moved")
  assert.equal(r.draft.summary, "Drafted from the wrong side.")
  assert.ok((await sessionsOf("books")).includes("s-print-0001"))
  await assert.rejects(fs.access(file))
})

test("accepting an off-topic draft through MCP adds its follow-ups only when asked to", async () => {
  const call = await mcp()
  for (const [session, add] of [["s-offmcp-001", undefined], ["s-offmcp-002", true]]) {
    await misfile(session, [edit(dir("elsewhere", "books"))])
    const tag = store.sessionTag(session)
    const text = `Chase the statement ${session}`
    await fs.writeFile(path.join(store.proposalsDir("portal"), `${tag}.md`), draftFor("portal", session, { off_topic: true, log: `${store.today()}_${tag}.md`, add: [{ text, waiting: null }] }))
    const fingerprint = /fingerprint: ([0-9a-f]{16})/.exec(await call("ws_review", { id: "portal", session: tag }))[1]
    await call("ws_review_act", { id: "portal", session: tag, fingerprint, action: "accept", ...(add === undefined ? {} : { add }) })
    assert.equal((await store.readOpen("portal")).items.some((i) => i.text === text), add === true, session)
  }
})

test("a relink that fails on one session says so, moves the rest, and exits 1", async () => {
  await store.appendLog("books", { summary: "Closed the quarter.", via: "agent" })
  await misfile("s-fail-00001", [mcpLog("books", "Closed the quarter.")])
  await new Promise((r) => setTimeout(r, 1100))
  await mk("yard", dir("elsewhere", "yard"))
  await store.appendLog("yard", { summary: "Counted the pallets.", via: "agent" })
  await misfile("s-fine-00001", [mcpLog("yard", "Counted the pallets.")])
  // An accept of s-fail's draft stopped partway: refiling it now could apply the draft twice.
  await fs.writeFile(path.join(store.proposalsDir("portal"), `${store.sessionTag("s-fail-00001")}.md.accepting`), draftFor("portal", "s-fail-00001"))
  const out = ws(["refile", "--relink", "--include-older"])
  assert.equal(out.status, 1, out.stdout + out.stderr)
  assert.match(out.stdout, /✗ \S+ "s-fail-00001" \(portal → books\)/)
  assert.match(out.stdout, /Refiled \S+ "s-fine-00001": portal → yard/)
  assert.match(out.stdout, /1 session\(s\) refiled; 1 failed \(✗ above\)\./)
  assert.ok((await sessionsOf("yard")).includes("s-fine-00001"))
  assert.ok((await sessionsOf("portal")).includes("s-fail-00001"))
})

// (Not as root, which can write to a read-only folder.)
test("a refile whose new summary can't be queued still moves the session and says what to run", { skip: process.getuid?.() === 0 }, async () => {
  const sid = "5e55104e-0000-4000-8000-00000000c0de" // long enough that its short form differs from it
  await misfile(sid, [edit(dir("elsewhere", "books"))])
  // A model is configured, and the queue folder can't be written.
  await fs.mkdir(sum.QUEUE_DIR, { recursive: true })
  await fs.chmod(sum.QUEUE_DIR, 0o555)
  after(() => fs.chmod(sum.QUEUE_DIR, 0o755))
  const out = ws(["refile", store.sessionTag(sid), "books", "--from", "portal"], { WS_LLM_URL: "http://127.0.0.1:9/v1" })
  assert.equal(out.status, 0, out.stderr)
  assert.match(out.stdout, new RegExp(`Refiled \\S+ "[^"]*": portal → books\\n  its log moves over[^\\n]*\\n  a new summary could not be queued \\([^\\n]+\\): ws summarize books --session ${sid} queues one`))
  assert.doesNotMatch(out.stdout, /a summary is queued/)
  assert.ok((await sessionsOf("books")).includes(sid))
  // The command it names works once the queue can be written, also with the short form.
  await fs.chmod(sum.QUEUE_DIR, 0o755)
  for (const s of [sid, store.sessionTag(sid)]) {
    const q = ws(["summarize", "books", "--session", s], { WS_LLM_URL: "http://127.0.0.1:9/v1" })
    assert.equal(q.status, 0, q.stderr)
  }
})
