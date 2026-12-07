// Prompt library: saved prompts in a SQLite database, $WS_ROOT/library/prompts.db.
//
// The library is this machine's own. Sync never carries it (sync.mjs keeps library/ out through
// the clone's .git/info/exclude and its own checks); `ws library export` / `import` move
// prompts between machines as markdown files.
//
// Tables (PRAGMA user_version is the schema version; migrations run in order on open):
//   prompts          one row per prompt: name (unique slug), title, description, body, tool,
//                    version, created/updated, archived_at, use_count, last_used_at
//   prompt_tags      (prompt_id, tag)
//   prompt_versions  every saved version of a prompt, in full, never edited
//   prompt_uses      when a prompt was used, how (cli, go, mcp, board), from which workstream
//
// node:sqlite is loaded only when the library is used: every hook starts the ws CLI, and
// none of them may depend on it. It needs Node 22.13 or later.
import { promises as fs, existsSync } from "node:fs"
import path from "node:path"
import * as store from "./store.mjs"

export const DIR = path.join(store.ROOT, "library")
export const DB_FILE = path.join(DIR, "prompts.db")
export const SCHEMA = 1
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,79}$/
export const TAG_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/
export const TOOLS = ["claude", "codex", "gemini"]
export const VIA = ["cli", "go", "mcp", "board"]
const MAX_BODY = 200_000
const MAX_TAGS = 20

const MIGRATIONS = [
  // 1: the first schema
  `CREATE TABLE prompts (
     id INTEGER PRIMARY KEY,
     name TEXT NOT NULL UNIQUE,
     title TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     body TEXT NOT NULL,
     tool TEXT,
     version INTEGER NOT NULL DEFAULT 1,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     archived_at TEXT,
     use_count INTEGER NOT NULL DEFAULT 0,
     last_used_at TEXT
   );
   CREATE TABLE prompt_tags (
     prompt_id INTEGER NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
     tag TEXT NOT NULL,
     PRIMARY KEY (prompt_id, tag)
   );
   CREATE INDEX prompt_tags_tag ON prompt_tags(tag);
   CREATE TABLE prompt_versions (
     prompt_id INTEGER NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
     version INTEGER NOT NULL,
     title TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     body TEXT NOT NULL,
     tool TEXT,
     tags TEXT NOT NULL DEFAULT '[]',
     created_at TEXT NOT NULL,
     PRIMARY KEY (prompt_id, version)
   );
   CREATE TABLE prompt_uses (
     id INTEGER PRIMARY KEY,
     prompt_id INTEGER NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
     version INTEGER NOT NULL,
     used_at TEXT NOT NULL,
     via TEXT NOT NULL,
     workstream TEXT,
     tool TEXT
   );
   CREATE INDEX prompt_uses_prompt ON prompt_uses(prompt_id, used_at);`,
]

// ------------------------------------------------------------------ opening

let sqlite = null
async function loadSqlite() {
  if (sqlite) return sqlite
  // node:sqlite prints an ExperimentalWarning when it loads. That line would land in every
  // command's output (and in an MCP client's stderr) and says nothing to act on, so only that
  // one warning is held back while the module loads.
  const emit = process.emitWarning
  process.emitWarning = function (warning, ...rest) {
    const msg = typeof warning === "string" ? warning : warning?.message
    const type = typeof rest[0] === "string" ? rest[0] : rest[0]?.type || warning?.name
    if (type === "ExperimentalWarning" && /sqlite/i.test(String(msg))) return
    return emit.call(process, warning, ...rest)
  }
  try {
    sqlite = await import("node:sqlite")
  } catch {
    throw new Error(`The prompt library needs Node 22.13 or later (node:sqlite); this is Node ${process.versions.node}.`)
  } finally {
    process.emitWarning = emit
  }
  return sqlite
}

let db = null
let opening = null
// The database, opened once per process (two first calls share one open). A file that exists
// but can't be opened, or was made by a newer ws, is refused with its path and not changed: it
// is never replaced by an empty one.
export function openLibrary() {
  if (db) return Promise.resolve(db)
  opening ??= open().finally(() => { opening = null })
  return opening
}

// When the data folder is a sync clone, keep library/ out of it before the database exists,
// whatever ws sync has or hasn't run here yet (a machine on an older ws would commit it).
// A clone whose exclude can't be written gets no database: it could be committed and pushed.
async function keepOutOfSync() {
  const info = path.join(store.ROOT, ".git", "info")
  if (!existsSync(path.join(store.ROOT, ".git"))) return
  const file = path.join(info, "exclude")
  try {
    await fs.mkdir(info, { recursive: true })
    const cur = (await store.readText(file)) || ""
    const lines = cur.split("\n")
    // An unanchored "library/" (an early build wrote it) also hid a workstream named library.
    const kept = lines.filter((l) => l.trim() !== "library/")
    if (kept.some((l) => l.trim() === "/library/") && kept.length === lines.length) return
    let next = kept.join("\n")
    if (!kept.some((l) => l.trim() === "/library/")) next += `${next && !next.endsWith("\n") ? "\n" : ""}# ws: this machine's own, never synced\n/library/\n`
    await store.writeFileAtomic(file, next)
  } catch (e) {
    throw new Error(`The prompt library can't keep itself out of sync: ${store.tildify(file)} can't be written (${e.message}). Fix that file's permissions, then try again.`)
  }
}

async function open() {
  const { DatabaseSync } = await loadSqlite()
  await keepOutOfSync()
  const fresh = !existsSync(DB_FILE)
  if (fresh) await fs.mkdir(DIR, { recursive: true, mode: 0o700 })
  let d
  try {
    d = new DatabaseSync(DB_FILE)
    d.exec("PRAGMA busy_timeout = 5000")
    d.exec("PRAGMA foreign_keys = ON")
    const v = d.prepare("PRAGMA user_version").get().user_version
    if (v > SCHEMA) throw Object.assign(new Error(`The prompt library ${store.tildify(DB_FILE)} was made by a newer ws (schema ${v}; this ws knows ${SCHEMA}). Update ws on this machine.`), { newer: true })
    // Switching to WAL takes a lock the busy timeout doesn't wait for, so a process that loses
    // the race on a new file tries again for a moment. Once it is WAL, it stays WAL.
    for (let i = 0; d.prepare("PRAGMA journal_mode").get().journal_mode !== "wal"; i++) {
      try { d.exec("PRAGMA journal_mode = WAL") } catch (e) {
        if (i >= 50 || !/locked|busy/i.test(e.message)) throw e
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40)
      }
    }
  } catch (e) {
    try { d?.close() } catch {}
    if (e.newer) throw e
    throw new Error(`The prompt library ${store.tildify(DB_FILE)} can't be opened: ${e.message}`)
  }
  if (fresh) await fs.chmod(DB_FILE, 0o600).catch(() => {})
  try {
    migrate(d)
  } catch (e) {
    try { d.close() } catch {}
    throw e
  }
  db = d
  return db
}

// The current version of a prompt, or null when there is none (any other failure throws).
export async function promptVersion(name) {
  const d = await openLibrary()
  checkName(name)
  return rowOf(d, name)?.version ?? null
}

// The version is read inside the write transaction: two processes opening a new database at
// once (a hook-started agent and the board) must not both run the first migration.
function migrate(d) {
  const newer = (v) => new Error(`The prompt library ${store.tildify(DB_FILE)} was made by a newer ws (schema ${v}; this ws knows ${SCHEMA}). Update ws on this machine.`)
  const first = d.prepare("PRAGMA user_version").get().user_version
  if (first > SCHEMA) throw newer(first)
  if (first === SCHEMA) return
  tx(d, () => {
    const have = d.prepare("PRAGMA user_version").get().user_version
    if (have > SCHEMA) throw newer(have)
    for (let v = have; v < SCHEMA; v++) d.exec(MIGRATIONS[v])
    d.exec(`PRAGMA user_version = ${SCHEMA}`)
  })
}

// Close the database (tests, and a process that wants its file released).
export function closeLibrary() {
  if (db) { try { db.close() } catch {} db = null }
}

function tx(d, fn) {
  d.exec("BEGIN IMMEDIATE")
  try {
    const out = fn()
    d.exec("COMMIT")
    return out
  } catch (e) {
    try { d.exec("ROLLBACK") } catch {}
    throw e
  }
}

// ---------------------------------------------------------------- validation

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim()
const now = () => new Date().toISOString()

export function checkName(name) {
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new Error(`"${name}" is not a prompt name: use lowercase letters, digits and dashes (up to 80), starting with a letter or digit`)
  return name
}

// "Code Review: TS" → "code-review-ts"
export function slugify(s) {
  return String(s ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80).replace(/-+$/, "")
}

export function parseTags(tags) {
  if (tags === undefined || tags === null) return undefined
  const list = (Array.isArray(tags) ? tags : String(tags).split(",")).map((t) => String(t).trim().toLowerCase()).filter(Boolean)
  const out = [...new Set(list)]
  for (const t of out) if (!TAG_RE.test(t)) throw new Error(`"${t}" is not a tag: use lowercase letters, digits, dots, dashes and underscores (up to 40)`)
  if (out.length > MAX_TAGS) throw new Error(`A prompt takes at most ${MAX_TAGS} tags`)
  return out.sort()
}

function checkFields({ title, description, body, tool }) {
  if (title !== undefined) {
    title = oneLine(title)
    if (!title) throw new Error("A prompt needs a title")
    if (title.length > 200) throw new Error("A title is at most 200 characters")
  }
  if (description !== undefined) {
    description = oneLine(description)
    if (description.length > 500) throw new Error("A description is at most 500 characters")
  }
  if (body !== undefined) {
    body = String(body).replace(/\r\n?/g, "\n").replace(/^\n+|\s+$/g, "")
    if (!body.trim()) throw new Error("A prompt can't be empty")
    if (body.length > MAX_BODY) throw new Error(`A prompt is at most ${MAX_BODY} characters`)
  }
  if (tool !== undefined && tool !== null && tool !== "") {
    if (!TOOLS.includes(tool)) throw new Error(`tool must be one of ${TOOLS.join(", ")}`)
  } else if (tool === "") tool = null
  return { title, description, body, tool }
}

// ------------------------------------------------------------------ reading

const TAGS_OF = "SELECT tag FROM prompt_tags WHERE prompt_id = ? ORDER BY tag"

// Several reads from one snapshot, so a prompt's row and its tags always come from the same save.
function snapshot(d, fn) {
  d.exec("BEGIN")
  try { return fn() } finally { try { d.exec("COMMIT") } catch {} }
}

// What a save names to change a prompt: its version, and which prompt it is. A prompt renamed away
// and another made under its name starts at version 1 again; the token tells the two apart.
// The row id is in it too: a renamed prompt keeps its id, so the one that took its name differs
// even when both were made in the same millisecond.
export const tokenOf = (row, version = row.version) => `${version}.${Date.parse(row.created_at).toString(36)}.${Number(row.id).toString(36)}`
export function parseToken(t) {
  if (typeof t === "number") return { version: t, created: null, id: null }
  const m = /^(\d+)(?:\.([0-9a-z]+)(?:\.([0-9a-z]+))?)?$/.exec(String(t ?? "").trim())
  if (!m) throw new Error(`"${t}" is not a version (a number, or the token a read returned, like 3.mf2k1x0.1)`)
  return { version: Number(m[1]), created: m[2] ? parseInt(m[2], 36) : null, id: m[3] ? parseInt(m[3], 36) : null }
}

function shape(d, row, { body = true } = {}) {
  if (!row) return null
  const tags = d.prepare(TAGS_OF).all(row.id).map((r) => r.tag)
  const out = {
    name: row.name, title: row.title, description: row.description, tags, tool: row.tool || null,
    version: row.version, token: tokenOf(row), vars: store.variablesIn(row.body),
    created: row.created_at, updated: row.updated_at, archived: row.archived_at || null,
    uses: row.use_count, last_used: row.last_used_at || null,
  }
  if (body) out.body = row.body
  return out
}

const rowOf = (d, name) => d.prepare("SELECT * FROM prompts WHERE name = ?").get(name)

// "name" or "name@3" (that version).
export function parseRef(ref) {
  const m = /^(.+?)@(\d+)$/.exec(String(ref ?? ""))
  return m ? { name: checkName(m[1]), version: Number(m[2]) } : { name: checkName(String(ref ?? "")), version: undefined }
}

function noPrompt(d, name) {
  const names = d.prepare("SELECT name FROM prompts WHERE archived_at IS NULL ORDER BY name").all().map((r) => r.name)
  const near = names.filter((n) => n.includes(name) || name.includes(n)).slice(0, 5)
  return new Error(`No prompt "${name}" in the library${near.length ? `. Did you mean: ${near.join(", ")}?` : names.length ? " (ws library ls lists them)" : " (it is empty; ws library add <name> saves one)"}`)
}

// One prompt, current or at a version. Archived prompts are found too (they say so).
export async function getPrompt(ref, { version } = {}) {
  const d = await openLibrary()
  const r = parseRef(ref)
  version ??= r.version
  return snapshot(d, () => {
    const row = rowOf(d, r.name)
    if (!row) throw noPrompt(d, r.name)
    const out = shape(d, row)
    out.id = row.id
    if (version !== undefined && version !== row.version) {
      const v = d.prepare("SELECT * FROM prompt_versions WHERE prompt_id = ? AND version = ?").get(row.id, version)
      if (!v) throw new Error(`"${r.name}" has no version ${version} (it is at version ${row.version}; ws library history ${r.name})`)
      // Its token names that version, so a save based on it is refused as stale.
      Object.assign(out, { token: tokenOf(row, v.version), title: v.title, description: v.description, body: v.body, tool: v.tool || null, tags: JSON.parse(v.tags), version: v.version, vars: store.variablesIn(v.body), updated: v.created_at, latest: row.version })
    }
    return out
  })
}

// Every prompt (without bodies), newest edit first. tag: only those with the tag.
export async function listPrompts({ tag, archived = false } = {}) {
  const d = await openLibrary()
  const where = [archived ? "p.archived_at IS NOT NULL" : "p.archived_at IS NULL"]
  const args = []
  if (tag) { where.push("EXISTS (SELECT 1 FROM prompt_tags t WHERE t.prompt_id = p.id AND t.tag = ?)"); args.push(String(tag).toLowerCase()) }
  return snapshot(d, () => d.prepare(`SELECT p.* FROM prompts p WHERE ${where.join(" AND ")} ORDER BY p.updated_at DESC, p.name`).all(...args).map((r) => shape(d, r, { body: false })))
}

// Tags in use, with how many current prompts carry each.
export async function listTags({ archived = false } = {}) {
  const d = await openLibrary()
  return d.prepare(`SELECT t.tag AS tag, COUNT(*) AS count FROM prompt_tags t JOIN prompts p ON p.id = t.prompt_id WHERE p.archived_at IS ${archived ? "NOT NULL" : "NULL"} GROUP BY t.tag ORDER BY t.tag`).all().map((r) => ({ tag: r.tag, count: r.count }))
}

// Search: every word must appear (any case) in the name, title, description, body or tags.
// "quoted phrases" stay together. Name and title hits rank first, then the most used.
export function words(q) {
  const out = []
  for (const m of String(q ?? "").matchAll(/"([^"]+)"|(\S+)/g)) out.push((m[1] ?? m[2]).toLowerCase())
  return out.filter(Boolean)
}
export async function findPrompts(query, { tag, archived = false, limit = 50 } = {}) {
  const d = await openLibrary()
  const ws = words(query)
  return snapshot(d, () => {
  const rows = d.prepare(`SELECT * FROM prompts WHERE ${archived ? "archived_at IS NOT NULL" : "archived_at IS NULL"}`).all()
  const hits = []
  for (const r of rows) {
    const tags = d.prepare(TAGS_OF).all(r.id).map((t) => t.tag)
    if (tag && !tags.includes(String(tag).toLowerCase())) continue
    const head = `${r.name} ${r.title}`.toLowerCase()
    const all = `${head} ${r.description} ${tags.join(" ")} ${r.body}`.toLowerCase()
    if (!ws.every((w) => all.includes(w))) continue
    const score = ws.filter((w) => head.includes(w)).length
    hits.push({ score, row: r })
  }
  hits.sort((a, b) => b.score - a.score || b.row.use_count - a.row.use_count || (a.row.updated_at < b.row.updated_at ? 1 : -1))
  return hits.slice(0, limit).map((h) => {
    const p = shape(d, h.row)
    p.excerpt = excerpt(h.row.body, ws)
    delete p.body
    return p
  })
  })
}

function excerpt(body, ws) {
  const flat = body.replace(/\s+/g, " ")
  const low = flat.toLowerCase()
  const at = ws.map((w) => low.indexOf(w)).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0
  const start = Math.max(0, at - 40)
  return `${start ? "…" : ""}${flat.slice(start, start + 160)}${start + 160 < flat.length ? "…" : ""}`
}

// Every version of a prompt, newest first, with what changed from the one before.
export async function promptHistory(name) {
  const d = await openLibrary()
  checkName(name)
  const row = rowOf(d, name)
  if (!row) throw noPrompt(d, name)
  const vs = d.prepare("SELECT * FROM prompt_versions WHERE prompt_id = ? ORDER BY version").all(row.id)
  const out = vs.map((v, i) => {
    const prev = vs[i - 1]
    const changed = !prev ? ["created"] : ["title", "description", "body", "tool", "tags"].filter((k) => prev[k] !== v[k])
    return { version: v.version, at: v.created_at, title: v.title, changed, chars: v.body.length }
  })
  const uses = d.prepare("SELECT used_at, via, workstream, tool, version FROM prompt_uses WHERE prompt_id = ? ORDER BY used_at DESC LIMIT 20").all(row.id)
  return { name, version: row.version, uses: row.use_count, versions: out.reverse(), recent_uses: uses.map((u) => ({ at: u.used_at, via: u.via, workstream: u.workstream || null, tool: u.tool || null, version: u.version })) }
}

// ------------------------------------------------------------------ writing

// Save a prompt. A new name creates it (title and body required). An existing one gets a new
// version, but only when something changed; fields left undefined keep their value.
//   create: true   refuse if the name exists;   false: refuse if it doesn't
//   expectVersion  refuse if the prompt is no longer at this version (someone saved since); a token
//                  from a read (tokenOf) also refuses a different prompt that now has the name
export async function savePrompt({ name, title, description, body, tags, tool }, { create, expectVersion } = {}) {
  const d = await openLibrary()
  checkName(name)
  const f = checkFields({ title, description, body, tool })
  const t = parseTags(tags)
  const expect = expectVersion === undefined || expectVersion === null ? null : parseToken(expectVersion)
  return tx(d, () => {
    const row = rowOf(d, name)
    const at = now()
    if (!row) {
      if (create === false) throw noPrompt(d, name)
      if (expect && expect.version !== 0) throw new Error(`No prompt "${name}" any more; it can't be at version ${expect.version}`)
      if (!f.body) throw new Error(`A new prompt needs a body`)
      const ttl = f.title || name
      const { lastInsertRowid: id } = d.prepare("INSERT INTO prompts (name, title, description, body, tool, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)")
        .run(name, ttl, f.description || "", f.body, f.tool || null, at, at)
      for (const tag of t || []) d.prepare("INSERT INTO prompt_tags (prompt_id, tag) VALUES (?, ?)").run(id, tag)
      d.prepare("INSERT INTO prompt_versions (prompt_id, version, title, description, body, tool, tags, created_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?)")
        .run(id, ttl, f.description || "", f.body, f.tool || null, JSON.stringify(t || []), at)
      return { name, version: 1, created: true, changed: true }
    }
    if (create === true) throw new Error(`A prompt named "${name}" already exists (ws library edit ${name} changes it)`)
    if (expect && ((expect.created !== null && expect.created !== Date.parse(row.created_at)) || (expect.id !== null && expect.id !== Number(row.id)))) {
      throw new Error(`"${name}" is a different prompt from the one you read (it was renamed or deleted, and another now has the name). Read it again, then save.`)
    }
    if (expect && expect.version !== row.version) {
      throw new Error(`"${name}" changed since you read it (now at version ${row.version}, not ${expect.version}). Read it again, then save.`)
    }
    const curTags = d.prepare(TAGS_OF).all(row.id).map((r) => r.tag)
    const next = {
      title: f.title ?? row.title, description: f.description ?? row.description, body: f.body ?? row.body,
      tool: f.tool === undefined ? row.tool : f.tool, tags: t ?? curTags,
    }
    const same = next.title === row.title && next.description === row.description && next.body === row.body && (next.tool || null) === (row.tool || null) && JSON.stringify(next.tags) === JSON.stringify(curTags)
    if (same && !row.archived_at) return { name, version: row.version, created: false, changed: false }
    const version = same ? row.version : row.version + 1
    d.prepare("UPDATE prompts SET title = ?, description = ?, body = ?, tool = ?, version = ?, updated_at = ?, archived_at = NULL WHERE id = ?")
      .run(next.title, next.description, next.body, next.tool || null, version, at, row.id)
    if (!same) {
      d.prepare("DELETE FROM prompt_tags WHERE prompt_id = ?").run(row.id)
      for (const tag of next.tags) d.prepare("INSERT INTO prompt_tags (prompt_id, tag) VALUES (?, ?)").run(row.id, tag)
      d.prepare("INSERT INTO prompt_versions (prompt_id, version, title, description, body, tool, tags, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(row.id, version, next.title, next.description, next.body, next.tool || null, JSON.stringify(next.tags), at)
    }
    return { name, version, created: false, changed: !same, restored: !!row.archived_at }
  })
}

export async function renamePrompt(from, to) {
  const d = await openLibrary()
  checkName(from); checkName(to)
  if (from === to) return { name: to }
  return tx(d, () => {
    const row = rowOf(d, from)
    if (!row) throw noPrompt(d, from)
    if (rowOf(d, to)) throw new Error(`A prompt named "${to}" already exists`)
    d.prepare("UPDATE prompts SET name = ?, updated_at = ? WHERE id = ?").run(to, now(), row.id)
    return { name: to, from }
  })
}

// Archiving hides a prompt from lists and search; it keeps every version. restore brings it back.
export async function archivePrompt(name, archived = true) {
  const d = await openLibrary()
  checkName(name)
  const row = rowOf(d, name)
  if (!row) throw noPrompt(d, name)
  if (!!row.archived_at === archived) return { name, archived, changed: false }
  d.prepare("UPDATE prompts SET archived_at = ? WHERE id = ?").run(archived ? now() : null, row.id)
  return { name, archived, changed: true }
}

// Deleting for good: only an archived prompt, with its versions and uses.
export async function purgePrompt(name) {
  const d = await openLibrary()
  checkName(name)
  return tx(d, () => {
    const row = rowOf(d, name)
    if (!row) throw noPrompt(d, name)
    if (!row.archived_at) throw new Error(`"${name}" isn't archived. Archive it first (ws library rm ${name}); purge deletes an archived prompt and all its versions for good.`)
    d.prepare("DELETE FROM prompts WHERE id = ?").run(row.id)
    return { name, purged: true }
  })
}

// The prompt's text with {{vars}} filled. Every {{var}} needs a value and every value given
// must be used, as with procedures, so a typo can't send a prompt with a hole in it.
export async function renderPrompt(ref, vars = {}, { version } = {}) {
  const p = await getPrompt(ref, { version })
  const extra = Object.keys(vars).filter((k) => !p.vars.includes(k))
  if (extra.length) throw new Error(`"${p.name}" has no {{${extra[0]}}}${p.vars.length ? `; it takes: ${p.vars.join(", ")}` : "; it takes no values"}`)
  const missing = p.vars.filter((k) => !Object.hasOwn(vars, k))
  if (missing.length) throw new Error(`"${p.name}" needs ${missing.map((k) => `${k}=…`).join(" ")}`)
  return { prompt: p, text: store.fillVars(p.body, vars) }
}

// A use is recorded against the prompt read (id, from getPrompt), so a rename meanwhile doesn't lose it.
// With created too, an id SQLite gave to a newer prompt after a purge doesn't take the use.
export async function recordUse(name, { via = "cli", workstream, tool, version, id, created } = {}) {
  const d = await openLibrary()
  if (!VIA.includes(via)) throw new Error(`via must be one of ${VIA.join(", ")}`)
  const row = id !== undefined
    ? d.prepare(`SELECT * FROM prompts WHERE id = ?${created ? " AND created_at = ?" : ""}`).get(...(created ? [id, created] : [id]))
    : rowOf(d, name)
  if (!row) throw noPrompt(d, name)
  const at = now()
  tx(d, () => {
    d.prepare("INSERT INTO prompt_uses (prompt_id, version, used_at, via, workstream, tool) VALUES (?, ?, ?, ?, ?, ?)").run(row.id, version ?? row.version, at, via, workstream || null, tool || null)
    d.prepare("UPDATE prompts SET use_count = use_count + 1, last_used_at = ? WHERE id = ?").run(at, row.id)
  })
}

// --------------------------------------------------------- markdown in and out

// One file per prompt, <name>.md: front matter holds the metadata, the body is the prompt.
export function toMarkdown(p) {
  // Empty fields are written too, so clearing one on this machine clears it where it's imported.
  const data = { name: p.name, title: p.title, description: p.description || "", tags: p.tags || [], tool: p.tool || null }
  data.version = p.version
  data.updated = p.updated
  return store.stringifyMd(`${p.body}\n`, data)
}

// Write every current prompt (archived ones too with all) into dir. A file there with other
// text is replaced only with force.
export async function exportLibrary(dir, { all = false, force = false } = {}) {
  const d = await openLibrary()
  await fs.mkdir(dir, { recursive: true })
  const rows = d.prepare(`SELECT name FROM prompts ${all ? "" : "WHERE archived_at IS NULL"} ORDER BY name`).all()
  const written = [], same = [], skipped = []
  for (const { name } of rows) {
    const file = path.join(dir, `${name}.md`)
    const text = toMarkdown(await getPrompt(name))
    const cur = await store.readText(file)
    if (cur === text) { same.push(name); continue }
    if (cur !== null && !force) { skipped.push(name); continue }
    await store.writeFileAtomic(file, text)
    written.push(name)
  }
  return { dir, written, same, skipped }
}

// Read prompts from a markdown file or every .md file in a folder. The name comes from the
// front matter's name, else the file name. An existing prompt gets a new version when the
// file differs; files that can't be read are reported, not fatal.
export async function importLibrary(target) {
  const st = await fs.stat(target)
  const files = st.isDirectory()
    ? (await fs.readdir(target)).filter((f) => f.endsWith(".md") && !f.startsWith(".")).sort().map((f) => path.join(target, f))
    : [target]
  const added = [], updated = [], same = [], errors = []
  for (const file of files) {
    try {
      const raw = await fs.readFile(file, "utf-8")
      const { data, content } = store.parseMd(raw)
      const name = typeof data.name === "string" && data.name ? data.name : slugify(path.basename(file, ".md"))
      checkName(name)
      const r = await savePrompt({
        name,
        title: typeof data.title === "string" ? data.title : undefined,
        // A field the file names replaces the prompt's, also when empty; one it leaves out is kept.
        description: typeof data.description === "string" ? data.description : data.description === null ? "" : undefined,
        tags: Array.isArray(data.tags) || typeof data.tags === "string" ? data.tags : data.tags === null ? [] : undefined,
        tool: typeof data.tool === "string" ? data.tool : Object.hasOwn(data, "tool") && data.tool === null ? null : undefined,
        body: content,
      })
      ;(r.created ? added : r.changed || r.restored ? updated : same).push(name)
    } catch (e) {
      errors.push({ file, error: oneLine(e.message) })
    }
  }
  return { added, updated, same, errors }
}
