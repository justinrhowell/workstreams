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
//   prompt_uses      when a prompt was used, how (cli, go, mcp, board), from which workstream,
//                    the hash of the text used, and a rating and note given afterwards
//   prompt_releases  approved releases: the version, its text with includes filled in (frozen),
//                    a hash of what makes the output (text, target length, requirements), who and when
//   prompt_runs      test runs: the version and hash, the model, the inputs' names and hashes (never
//                    their text), the output, the requirement checks, and a rating and note
//
// A prompt has a draft (its latest version) and, once approved, a release. Using a prompt (use,
// go, MCP fill-in, board Copy) gives the release; editing and testing work on the draft. A draft
// whose hash differs from the release's is "changed since approval" until it is approved again.
// {{> other-prompt}} includes another prompt (its release, else its draft); {{> other@3}} pins a version.
//
// node:sqlite is loaded only when the library is used: every hook starts the ws CLI, and
// none of them may depend on it. It needs Node 22.13 or later.
import { promises as fs, existsSync } from "node:fs"
import { createHash } from "node:crypto"
import os from "node:os"
import path from "node:path"
import * as store from "./store.mjs"

export const DIR = path.join(store.ROOT, "library")
export const DB_FILE = path.join(DIR, "prompts.db")
export const SCHEMA = 2
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,79}$/
export const TAG_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/
export const TOOLS = ["claude", "codex", "gemini"]
export const VIA = ["cli", "go", "mcp", "board"]
const MAX_BODY = 200_000
const MAX_TAGS = 20
const MAX_REQUIRES = 30
const MAX_DEPTH = 6
const MAX_INPUT = 400_000
const MAX_FILLED = 400_000 // a prompt with its includes filled in
const MAX_INCLUDES = 500 // includes followed in one fill-in (each distinct one is filled once)

export const MIGRATIONS = [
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
  // 2: requirement fields, approved releases, test runs, ratings
  `ALTER TABLE prompts ADD COLUMN length TEXT NOT NULL DEFAULT '';
   ALTER TABLE prompts ADD COLUMN requires TEXT NOT NULL DEFAULT '[]';
   ALTER TABLE prompt_versions ADD COLUMN length TEXT NOT NULL DEFAULT '';
   ALTER TABLE prompt_versions ADD COLUMN requires TEXT NOT NULL DEFAULT '[]';
   -- Text saved before includes existed keeps any "{{>" as written: it is never filled in.
   ALTER TABLE prompts ADD COLUMN literal INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE prompt_versions ADD COLUMN literal INTEGER NOT NULL DEFAULT 0;
   UPDATE prompts SET literal = 1 WHERE instr(body, '{{>') > 0;
   UPDATE prompt_versions SET literal = 1 WHERE instr(body, '{{>') > 0;
   ALTER TABLE prompt_uses ADD COLUMN hash TEXT;
   ALTER TABLE prompt_uses ADD COLUMN rating INTEGER;
   ALTER TABLE prompt_uses ADD COLUMN note TEXT;
   ALTER TABLE prompt_uses ADD COLUMN rated_at TEXT;
   CREATE TABLE prompt_releases (
     id INTEGER PRIMARY KEY,
     prompt_id INTEGER NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
     version INTEGER NOT NULL,
     hash TEXT NOT NULL,
     text TEXT NOT NULL,
     length TEXT NOT NULL DEFAULT '',
     requires TEXT NOT NULL DEFAULT '[]',
     includes TEXT NOT NULL DEFAULT '[]',
     approved_at TEXT NOT NULL,
     approved_by TEXT,
     note TEXT NOT NULL DEFAULT ''
   );
   CREATE INDEX prompt_releases_prompt ON prompt_releases(prompt_id, id);
   CREATE TABLE prompt_runs (
     id INTEGER PRIMARY KEY,
     prompt_id INTEGER NOT NULL REFERENCES prompts(id) ON DELETE CASCADE,
     version INTEGER NOT NULL,
     hash TEXT NOT NULL,
     model TEXT,
     inputs TEXT NOT NULL DEFAULT '[]',
     vars TEXT NOT NULL DEFAULT '{}',
     output TEXT NOT NULL,
     finish TEXT,
     checks TEXT NOT NULL DEFAULT '[]',
     created_at TEXT NOT NULL,
     rating INTEGER,
     note TEXT,
     rated_at TEXT
   );
   CREATE INDEX prompt_runs_prompt ON prompt_runs(prompt_id, id);`,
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

// Target length: free text, checked when it reads like "300-500 words", "about 200 words" or "up to 150 words".
export function parseLength(s) {
  const t = oneLine(s).toLowerCase()
  let m
  if ((m = /^(\d+)\s*(?:-|–|to)\s*(\d+)\s*words?$/.exec(t))) return { min: Number(m[1]), max: Number(m[2]) }
  if ((m = /^(?:up to|at most|max(?:imum)?|under|<=?|≤)\s*(\d+)\s*words?$/.exec(t))) return { min: 0, max: Number(m[1]) }
  if ((m = /^(?:at least|min(?:imum)?|over|>=?|≥)\s*(\d+)\s*words?$/.exec(t))) return { min: Number(m[1]), max: Infinity }
  if ((m = /^(?:about|around|~|approx(?:imately)?)?\s*(\d+)\s*words?$/.exec(t))) { const n = Number(m[1]); return { min: Math.floor(n * 0.8), max: Math.ceil(n * 1.2) } }
  return null
}

// Requirements: one per line. "table: A | B | C" needs a markdown table with those columns,
// "mention: text" needs the text in the output; anything else is listed to check by hand.
export function parseRequires(v) {
  if (v === undefined || v === null) return v === null ? [] : undefined
  const list = (Array.isArray(v) ? v : String(v).split("\n")).map(oneLine).filter(Boolean)
  if (list.length > MAX_REQUIRES) throw new Error(`A prompt takes at most ${MAX_REQUIRES} requirements`)
  for (const r of list) if (r.length > 300) throw new Error("A requirement is at most 300 characters")
  return list
}

export function requirementOf(r) {
  const m = /^(table|mention)\s*:\s*(.+)$/i.exec(r)
  if (!m) return { kind: "manual", text: r }
  if (m[1].toLowerCase() === "table") return { kind: "table", text: r, columns: m[2].split(/\s*[|,]\s*/).map((c) => c.trim()).filter(Boolean) }
  return { kind: "mention", text: r, phrase: m[2].trim() }
}

function checkFields({ title, description, body, tool, length, requires }) {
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
  if (length !== undefined && length !== null) {
    length = oneLine(length)
    if (length.length > 80) throw new Error("A target length is at most 80 characters")
  } else if (length === null) length = ""
  return { title, description, body, tool, length, requires: parseRequires(requires) }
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
  const res = tryResolve(d, row)
  const out = {
    name: row.name, title: row.title, description: row.description, tags, tool: row.tool || null,
    version: row.version, token: tokenOf(row), vars: varsOf(d, row.name, row.body, res),
    length: row.length || "", requires: JSON.parse(row.requires || "[]"), includes: includesIn(row.body, row.literal),
    created: row.created_at, updated: row.updated_at, archived: row.archived_at || null,
    uses: row.use_count, last_used: row.last_used_at || null,
    release: releaseStatus(d, row, res),
  }
  if (body) out.body = row.body
  return out
}

const rowOf = (d, name) => d.prepare("SELECT * FROM prompts WHERE name = ?").get(name)
const versionRow = (d, id, version) => d.prepare("SELECT * FROM prompt_versions WHERE prompt_id = ? AND version = ?").get(id, version)
const releaseRow = (d, id) => d.prepare("SELECT * FROM prompt_releases WHERE prompt_id = ? ORDER BY id DESC LIMIT 1").get(id)

// ------------------------------------------------------------- includes and hashes

// {{> name}} or {{> name@3}}. Names have no "/" (a prompt is exported as <name>.md).
const INCLUDE_RE = /{{>\s*([a-z0-9][a-z0-9-]{0,79})(?:@(\d+))?\s*}}/g
export const includesIn = (body, literal = false) => literal ? [] : [...String(body ?? "").matchAll(INCLUDE_RE)].map((m) => ({ name: m[1], version: m[2] ? Number(m[2]) : null }))

// The body with every include filled in. An unpinned include gives the included prompt's
// approved release (frozen text), else its draft; a pinned one gives that version.
// used collects what was included, for the release record.
function expand(d, body, stack, used) {
  // One fill-in shares a memo: each prompt (at a version, or its release) is filled in once, however
  // often it is included, and a budget caps the includes followed in all.
  used.memo ??= new Map()
  used.calls ??= 0
  const src = String(body)
  const parts = []
  let size = 0, last = 0
  const add = (t) => {
    if ((size += t.length) > MAX_FILLED) throw new Error(`"${stack[0]}" comes to more than ${MAX_FILLED} characters with its includes filled in`)
    parts.push(t)
  }
  for (const mm of src.matchAll(INCLUDE_RE)) {
    add(src.slice(last, mm.index))
    last = mm.index + mm[0].length
    add(fill(mm[1], mm[2]))
  }
  add(src.slice(last))
  return parts.join("")

  function fill(name, ver) {
    if (++used.calls > MAX_INCLUDES) throw new Error(`"${stack[0]}" follows more than ${MAX_INCLUDES} includes`)
    if (stack.includes(name)) throw new Error(`"${stack[0]}" includes itself: ${[...stack, name].join(" → ")}`)
    if (stack.length >= MAX_DEPTH) throw new Error(`Includes go more than ${MAX_DEPTH} deep at "${name}" (${stack.join(" → ")})`)
    const key = `${name}@${ver || ""}`
    const hit = used.memo.get(key)
    if (hit) {
      const loop = hit.names.find((n) => stack.includes(n))
      if (loop) throw new Error(`"${stack[0]}" includes itself through "${name}"`)
      for (const u of hit.used) used.push(u)
      return hit.text
    }
    const row = rowOf(d, name)
    if (!row) throw Object.assign(new Error(`"${stack.at(-1)}" includes "${name}", which isn't in the library`), { missingInclude: name })
    const mine = []
    let text
    if (ver) {
      const v = Number(ver) === row.version ? row : versionRow(d, row.id, Number(ver))
      if (!v) throw new Error(`"${stack.at(-1)}" includes "${name}@${ver}", but "${name}" has no version ${ver} (it is at version ${row.version})`)
      const sub = Object.assign([], { memo: used.memo, calls: used.calls })
      text = v.literal ? String(v.body) : expand(d, v.body, [...stack, name], sub)
      used.calls = sub.calls
      mine.push(...sub, { name, version: Number(ver), pinned: true, approved: false })
    } else {
      const rel = releaseRow(d, row.id)
      if (rel) {
        text = rel.text
        mine.push(...JSON.parse(rel.includes), { name, version: rel.version, pinned: false, approved: true, hash: rel.hash })
      } else {
        const sub = Object.assign([], { memo: used.memo, calls: used.calls })
        text = row.literal ? String(row.body) : expand(d, row.body, [...stack, name], sub)
        used.calls = sub.calls
        mine.push(...sub, { name, version: row.version, pinned: false, approved: false })
      }
    }
    used.memo.set(key, { text, used: mine, names: [...new Set(mine.map((u) => u.name))] })
    for (const u of mine) used.push(u)
    return text
  }
}

export const hashOf = ({ text, length, requires }) => createHash("sha256").update(JSON.stringify({ text, length: length || "", requires: requires || [] })).digest("hex")
export const shortHash = (h) => (h ? String(h).slice(0, 12) : null)

// What a version of a prompt resolves to: its text with includes filled in, and its hash.
function resolveVersion(d, name, v) {
  const used = []
  const text = v.literal ? String(v.body) : expand(d, v.body, [name], used)
  const requires = JSON.parse(v.requires || "[]")
  return { text, length: v.length || "", requires, includes: used, hash: hashOf({ text, length: v.length, requires }) }
}

// "{{>" that isn't a well-formed include would be sent as literal text: refuse it.
function checkIncludeSyntax(body) {
  const text = String(body)
  const one = new RegExp(`^${INCLUDE_RE.source}`)
  for (let at = text.indexOf("{{>"); at >= 0; at = text.indexOf("{{>", at + 3)) {
    if (!one.test(text.slice(at, at + 120))) {
      throw new Error(`${text.slice(at, at + 40).split("\n")[0]} isn't an include: write {{> prompt-name}} or {{> prompt-name@3}} (lowercase name, digits for the version)`)
    }
  }
}

// Includes are followed through drafts too (not only releases), so a loop that a release would hide
// today is still refused: it would break as soon as that release changed.
function checkLoops(d, name, body) {
  const done = new Set() // prompts (at a version) already walked without finding a loop
  const walk = (b, stack) => {
    for (const i of includesIn(b)) {
      if (i.name === name || stack.includes(i.name)) throw new Error(`"${name}" includes itself: ${[...stack, i.name].join(" → ")}`)
      if (stack.length >= MAX_DEPTH) throw new Error(`Includes go more than ${MAX_DEPTH} deep at "${i.name}" (${stack.join(" → ")})`)
      const key = `${i.name}@${i.version || ""}`
      if (done.has(key)) continue
      const row = rowOf(d, i.name)
      if (!row) continue
      const v = i.version && i.version !== row.version ? versionRow(d, row.id, i.version) : row
      if (v) walk(v.literal ? "" : v.body, [...stack, i.name])
      done.add(key)
    }
  }
  walk(body, [name])
}

// Variables across the prompt and what it includes. A broken include doesn't hide its own vars.
function varsOf(d, name, body, res) {
  if (res?.text !== undefined) return store.variablesIn(res.text)
  try { return store.variablesIn(resolveVersion(d, name, { body }).text) } catch { return store.variablesIn(body) }
}

// The draft filled in, or the error that stops it, so one read fills it in once.
function tryResolve(d, row) {
  try { return resolveVersion(d, row.name, row) } catch (e) { return { error: e.message } }
}

// Where a prompt stands: its approved release (if any), and whether the draft differs from it.
function releaseStatus(d, row, res = tryResolve(d, row)) {
  const rel = releaseRow(d, row.id)
  const hash = res.hash ?? null, error = res.error ?? null
  if (!rel) return { approved: null, hash: shortHash(hash), changed: null, error }
  return {
    approved: { version: rel.version, hash: shortHash(rel.hash), at: rel.approved_at, by: rel.approved_by || null, note: rel.note || "" },
    hash: shortHash(hash), changed: hash !== rel.hash, error,
  }
}

// Current prompts that would break without name: any path of includes to it, through archived prompts
// and pinned versions too. A prompt reached through its own release is frozen there and stops the path.
function needs(d, name) {
  const out = []
  for (const top of d.prepare("SELECT * FROM prompts WHERE archived_at IS NULL AND name != ?").all(name)) {
    const seen = new Set()
    const walk = (row, body, literal) => {
      for (const i of includesIn(body, literal)) {
        if (i.name === name) return true
        const key = `${i.name}@${i.version || ""}`
        if (seen.has(key)) continue
        seen.add(key)
        const r = rowOf(d, i.name)
        if (!r) continue
        if (!i.version && releaseRow(d, r.id)) continue
        const v = i.version && i.version !== r.version ? versionRow(d, r.id, i.version) : r
        if (v && walk(r, v.body, v.literal)) return true
      }
      return false
    }
    if (walk(top, top.body, top.literal)) out.push(top.name)
  }
  return out
}

const releaseOut = (r) => ({ version: r.version, hash: shortHash(r.hash), at: r.approved_at, by: r.approved_by || null, note: r.note || "", includes: JSON.parse(r.includes) })

// Prompts whose current text includes name (used when renaming, archiving or purging it).
function dependentsOf(d, name) {
  return d.prepare("SELECT name, archived_at, body, literal FROM prompts").all()
    .filter((r) => includesIn(r.body, r.literal).some((i) => i.name === name) && r.name !== name)
    .map((r) => ({ name: r.name, archived: !!r.archived_at }))
}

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
      const v = versionRow(d, row.id, version)
      if (!v) throw new Error(`"${r.name}" has no version ${version} (it is at version ${row.version}; ws library history ${r.name})`)
      // Its token names that version, so a save based on it is refused as stale.
      Object.assign(out, {
        token: tokenOf(row, v.version), title: v.title, description: v.description, body: v.body, tool: v.tool || null,
        tags: JSON.parse(v.tags), version: v.version, vars: varsOf(d, row.name, v.body), updated: v.created_at, latest: row.version,
        length: v.length || "", requires: JSON.parse(v.requires || "[]"), includes: includesIn(v.body, v.literal),
      })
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
    const all = `${head} ${r.description} ${tags.join(" ")} ${r.length} ${JSON.parse(r.requires || "[]").join(" ")} ${r.body}`.toLowerCase()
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
  const rels = d.prepare("SELECT * FROM prompt_releases WHERE prompt_id = ? ORDER BY id").all(row.id)
  const out = vs.map((v, i) => {
    const prev = vs[i - 1]
    const changed = !prev ? ["created"] : ["title", "description", "body", "tool", "tags", "length", "requires"].filter((k) => prev[k] !== v[k])
    return { version: v.version, at: v.created_at, title: v.title, changed, chars: v.body.length, approved: rels.some((r) => r.version === v.version) }
  })
  const uses = d.prepare("SELECT id, used_at, via, workstream, tool, version, hash, rating, note FROM prompt_uses WHERE prompt_id = ? ORDER BY used_at DESC, id DESC LIMIT 20").all(row.id)
  return {
    name, version: row.version, uses: row.use_count, release: releaseStatus(d, row), versions: out.reverse(),
    releases: rels.map(releaseOut).reverse(),
    recent_uses: uses.map((u) => ({ id: u.id, at: u.used_at, via: u.via, workstream: u.workstream || null, tool: u.tool || null, version: u.version, hash: shortHash(u.hash), rating: u.rating ?? null, note: u.note || null })),
  }
}

// ------------------------------------------------------------------ writing

// Save a prompt. A new name creates it (title and body required). An existing one gets a new
// version, but only when something changed; fields left undefined keep their value.
//   create: true   refuse if the name exists;   false: refuse if it doesn't
//   expectVersion  refuse if the prompt is no longer at this version (someone saved since); a token
//                  from a read (tokenOf) also refuses a different prompt that now has the name
export async function savePrompt({ name, title, description, body, tags, tool, length, requires }, { create, expectVersion } = {}) {
  const d = await openLibrary()
  checkName(name)
  const f = checkFields({ title, description, body, tool, length, requires })
  const t = parseTags(tags)
  const expect = expectVersion === undefined || expectVersion === null ? null : parseToken(expectVersion)
  return tx(d, () => {
    const row = rowOf(d, name)
    const at = now()
    if (!row) {
      if (create === false) throw noPrompt(d, name)
      if (expect && expect.version !== 0) throw new Error(`No prompt "${name}" any more; it can't be at version ${expect.version}`)
      if (!f.body) throw new Error(`A new prompt needs a body`)
      checkIncludeSyntax(f.body)
      checkLoops(d, name, f.body)
      resolveVersion(d, name, { body: f.body }) // an include that is missing, loops or names no version is refused
      const ttl = f.title || name
      const req = JSON.stringify(f.requires || [])
      const { lastInsertRowid: id } = d.prepare("INSERT INTO prompts (name, title, description, body, tool, version, created_at, updated_at, length, requires) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)")
        .run(name, ttl, f.description || "", f.body, f.tool || null, at, at, f.length || "", req)
      for (const tag of t || []) d.prepare("INSERT INTO prompt_tags (prompt_id, tag) VALUES (?, ?)").run(id, tag)
      d.prepare("INSERT INTO prompt_versions (prompt_id, version, title, description, body, tool, tags, created_at, length, requires) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, ttl, f.description || "", f.body, f.tool || null, JSON.stringify(t || []), at, f.length || "", req)
      // Prompts that included a prompt by this name (since renamed or purged) now include this one.
      const includedBy = dependentsOf(d, name).map((p) => p.name)
      return { name, version: 1, created: true, changed: true, ...(includedBy.length ? { includedBy } : {}) }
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
      length: f.length ?? row.length ?? "", requires: f.requires ? JSON.stringify(f.requires) : row.requires || "[]",
    }
    const same = next.title === row.title && next.description === row.description && next.body === row.body && (next.tool || null) === (row.tool || null) && JSON.stringify(next.tags) === JSON.stringify(curTags)
      && next.length === (row.length || "") && next.requires === (row.requires || "[]")
    if (next.body !== row.body || (!same && row.literal)) { checkIncludeSyntax(next.body); checkLoops(d, name, next.body); resolveVersion(d, name, { body: next.body }) }
    if (same && !row.archived_at) return { name, version: row.version, created: false, changed: false }
    const version = same ? row.version : row.version + 1
    // A new version is read with includes; an unchanged one keeps how it was saved.
    d.prepare("UPDATE prompts SET title = ?, description = ?, body = ?, tool = ?, version = ?, updated_at = ?, archived_at = NULL, length = ?, requires = ?, literal = ? WHERE id = ?")
      .run(next.title, next.description, next.body, next.tool || null, version, at, next.length, next.requires, same ? row.literal : 0, row.id)
    if (!same) {
      d.prepare("DELETE FROM prompt_tags WHERE prompt_id = ?").run(row.id)
      for (const tag of next.tags) d.prepare("INSERT INTO prompt_tags (prompt_id, tag) VALUES (?, ?)").run(row.id, tag)
      d.prepare("INSERT INTO prompt_versions (prompt_id, version, title, description, body, tool, tags, created_at, length, requires) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(row.id, version, next.title, next.description, next.body, next.tool || null, JSON.stringify(next.tags), at, next.length, next.requires)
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
    // Prompts that include it by the old name can't be used until they are edited.
    return { name: to, from, dependents: dependentsOf(d, from) }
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
  // An archived prompt still fills in where it is included; say where.
  return { name, archived, changed: true, dependents: archived ? dependentsOf(d, name).filter((p) => !p.archived) : [] }
}

// Deleting for good: only an archived prompt, with its versions and uses.
export async function purgePrompt(name) {
  const d = await openLibrary()
  checkName(name)
  return tx(d, () => {
    const row = rowOf(d, name)
    if (!row) throw noPrompt(d, name)
    if (!row.archived_at) throw new Error(`"${name}" isn't archived. Archive it first (ws library rm ${name}); purge deletes an archived prompt and all its versions for good.`)
    const deps = needs(d, name)
    if (deps.length) throw new Error(`"${name}" is still filled in by ${deps.join(", ")} (directly or through other prompts). Take the include out of those first.`)
    d.prepare("DELETE FROM prompts WHERE id = ?").run(row.id)
    return { name, purged: true }
  })
}

// The requirements, written as instructions after the prompt, so the model sees what the output is
// checked against. Nothing is added when a prompt has none.
export function requirementsBlock(length = "", requires = []) {
  const lines = []
  if (length) lines.push(`Length: ${length}.`)
  for (const r of requires) {
    const q = requirementOf(r)
    if (q.kind === "table") lines.push(`Include a Markdown table with these columns: ${q.columns.join(", ")}.`)
    else if (q.kind === "mention") lines.push(`Mention "${q.phrase}".`)
    else lines.push(/[.!?]$/.test(r) ? r : `${r}.`)
  }
  return lines.length ? `\n\nThe output must meet these requirements:\n${lines.map((l) => `- ${l}`).join("\n")}` : ""
}

// The text a use gets, before {{vars}} are filled: the approved release when there is one,
// else the draft. version: that version (includes filled in as they are now); draft: the latest.
//   state  "approved"   the release, and the draft is the same
//          "changed"    the release, but the draft has changed since it was approved
//          "unapproved" the draft; the prompt has never been approved
//          "draft"      the draft or a version, asked for by name
export async function resolvePrompt(ref, { version, draft = false } = {}) {
  const d = await openLibrary()
  const r = parseRef(ref)
  version ??= r.version
  return snapshot(d, () => {
    const row = rowOf(d, r.name)
    if (!row) throw noPrompt(d, r.name)
    const p = shape(d, row, { body: false })
    p.id = row.id
    const rel = releaseRow(d, row.id)
    let out
    if (version === undefined && !draft && rel) {
      const cur = p.release.changed
      out = { text: rel.text, hash: rel.hash, version: rel.version, length: rel.length, requires: JSON.parse(rel.requires), includes: JSON.parse(rel.includes), state: cur ? "changed" : "approved" }
    } else {
      const v = version === undefined || version === row.version ? row : versionRow(d, row.id, version)
      if (!v) throw new Error(`"${r.name}" has no version ${version} (it is at version ${row.version}; ws library history ${r.name})`)
      const res = resolveVersion(d, row.name, v)
      out = { ...res, version: v.version, state: version === undefined && !draft && !rel ? "unapproved" : "draft" }
    }
    // Title, tool, tags and description of the version served, not the draft's.
    const vrow = out.version === row.version ? null : versionRow(d, row.id, out.version)
    const meta = vrow ? { title: vrow.title, description: vrow.description, tool: vrow.tool || null, tags: JSON.parse(vrow.tags) } : {}
    // Uses and test runs get the requirements with the prompt (the hash already covers them).
    const text = `${out.text}${requirementsBlock(out.length, out.requires)}`
    return {
      prompt: { ...p, ...meta, version: out.version, latest: row.version, length: out.length, requires: out.requires, vars: store.variablesIn(text) },
      text, hash: out.hash, state: out.state, includes: out.includes,
      release: rel ? { version: rel.version, hash: shortHash(rel.hash), at: rel.approved_at, by: rel.approved_by || null } : null,
    }
  })
}

// The prompt's text with {{vars}} filled. Every {{var}} needs a value and every value given
// must be used, as with procedures, so a typo can't send a prompt with a hole in it.
export async function renderPrompt(ref, vars = {}, opts = {}) {
  const r = await resolvePrompt(ref, opts)
  const p = r.prompt
  const extra = Object.keys(vars).filter((k) => !p.vars.includes(k))
  if (extra.length) throw new Error(`"${p.name}" has no {{${extra[0]}}}${p.vars.length ? `; it takes: ${p.vars.join(", ")}` : "; it takes no values"}`)
  const missing = p.vars.filter((k) => !Object.hasOwn(vars, k))
  if (missing.length) throw new Error(`"${p.name}" needs ${missing.map((k) => `${k}=…`).join(" ")}`)
  return { ...r, text: store.fillVars(r.text, vars) }
}

// One line on what a use was given, for replies: empty when it is the approved release and current.
export function servedNote(r) {
  const p = r.prompt
  if (r.state === "approved") return ""
  if (r.state === "changed") return p.latest === r.release.version
    ? `This is the approved release (version ${r.release.version}); a prompt it includes has changed since, and that isn't approved.`
    : `This is the approved release (version ${r.release.version}); the draft (version ${p.latest}) has changed since and isn't approved.`
  if (r.state === "unapproved") return `"${p.name}" has no approved release; this is its draft (version ${p.version}).`
  return p.version !== p.latest ? `This is version ${p.version}, not the latest (${p.latest}).` : r.release ? `This is the draft (version ${p.version}), not the approved release (version ${r.release.version}).` : ""
}

// A use is recorded against the prompt read (id, from getPrompt), so a rename meanwhile doesn't lose it.
// With created too, an id SQLite gave to a newer prompt after a purge doesn't take the use.
// hash: the hash of the text used, so any output can be traced to exactly what produced it.
export async function recordUse(name, { via = "cli", workstream, tool, version, id, created, hash } = {}) {
  const d = await openLibrary()
  if (!VIA.includes(via)) throw new Error(`via must be one of ${VIA.join(", ")}`)
  const row = id !== undefined
    ? d.prepare(`SELECT * FROM prompts WHERE id = ?${created ? " AND created_at = ?" : ""}`).get(...(created ? [id, created] : [id]))
    : rowOf(d, name)
  if (!row) throw noPrompt(d, name)
  const at = now()
  return tx(d, () => {
    const { lastInsertRowid } = d.prepare("INSERT INTO prompt_uses (prompt_id, version, used_at, via, workstream, tool, hash) VALUES (?, ?, ?, ?, ?, ?, ?)").run(row.id, version ?? row.version, at, via, workstream || null, tool || null, hash || null)
    d.prepare("UPDATE prompts SET use_count = use_count + 1, last_used_at = ? WHERE id = ?").run(at, row.id)
    return { use: Number(lastInsertRowid) }
  })
}

// ------------------------------------------------------------------ releases

// Who approves: config.json's "me" (the first name), else this machine's user name.
export function approver() {
  const me = store.LOCAL?.me
  const first = Array.isArray(me) ? me[0] : me
  if (typeof first === "string" && first.trim()) return first.trim()
  try { return os.userInfo().username } catch { return null }
}

// Approve a version (the current one, name@N, or the version a token names) as the release uses
// get. Its text is stored with includes filled in, so the release reads the same however the
// included prompts change later. Approving what is already the release changes nothing.
// expectHash: the hash the person was shown (12 or more characters). Approval is refused when the
// text it resolves to now differs, e.g. an included prompt changed after it was read or tested.
export async function approvePrompt(ref, { expectVersion, expectHash, by = approver(), note = "" } = {}) {
  const d = await openLibrary()
  const r = parseRef(ref)
  const expect = expectVersion === undefined || expectVersion === null ? null : parseToken(expectVersion)
  note = oneLine(note)
  if (note.length > 500) throw new Error("A note is at most 500 characters")
  return tx(d, () => {
    const row = rowOf(d, r.name)
    if (!row) throw noPrompt(d, r.name)
    if (expect && ((expect.created !== null && expect.created !== Date.parse(row.created_at)) || (expect.id !== null && expect.id !== Number(row.id)))) {
      throw new Error(`"${r.name}" is a different prompt from the one you read. Read it again, then approve.`)
    }
    const version = r.version ?? expect?.version ?? row.version
    if (r.version !== undefined && expect && expect.version !== r.version) throw new Error(`You named version ${r.version} but read version ${expect.version}`)
    if (row.archived_at) throw new Error(`"${r.name}" is archived; restore it before approving`)
    const v = version === row.version ? row : versionRow(d, row.id, version)
    if (!v) throw new Error(`"${r.name}" has no version ${version} (it is at version ${row.version})`)
    const res = resolveVersion(d, row.name, v)
    if (expectHash && !res.hash.startsWith(String(expectHash).toLowerCase())) {
      throw new Error(`"${r.name}" version ${version} now reads differently from what you were shown (hash ${shortHash(res.hash)}, not ${String(expectHash).slice(0, 12)})${res.includes.length ? "; a prompt it includes may have changed" : ""}. Look at it again, then approve.`)
    }
    if (expectHash !== undefined && expectHash !== null && String(expectHash).length < 12) throw new Error("A hash to approve against is at least 12 characters")
    const cur = releaseRow(d, row.id)
    if (cur && cur.hash === res.hash && cur.version === version) return { name: r.name, version, hash: shortHash(res.hash), changed: false, unapproved_includes: [] }
    d.prepare("INSERT INTO prompt_releases (prompt_id, version, hash, text, length, requires, includes, approved_at, approved_by, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.id, version, res.hash, res.text, res.length, JSON.stringify(res.requires), JSON.stringify(res.includes), now(), by || null, note)
    return {
      name: r.name, version, hash: shortHash(res.hash), changed: true, latest: row.version,
      includes: res.includes.filter((i, n, all) => all.findIndex((j) => j.name === i.name) === n).map((i) => ({ name: i.name, version: i.version })),
      unapproved_includes: res.includes.filter((i) => !i.approved && !i.pinned).map((i) => i.name),
    }
  })
}

// ------------------------------------------------------------------ test runs

const sha = (t) => createHash("sha256").update(t).digest("hex")

// Mechanical checks of an output against a target length and requirements.
export function checkOutput(output, { length = "", requires = [] } = {}) {
  const out = []
  const text = String(output ?? "")
  if (length) {
    const want = parseLength(length)
    const n = text.split(/\s+/).filter(Boolean).length
    out.push(want ? { requirement: `length: ${length}`, kind: "length", ok: n >= want.min && n <= want.max, detail: `${n} words` } : { requirement: `length: ${length}`, kind: "length", ok: null, detail: `${n} words; check by hand` })
  }
  const lines = text.split("\n")
  const headers = []
  for (let i = 0; i + 1 < lines.length; i++) {
    if (lines[i].includes("|") && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      headers.push(lines[i].split("|").map((c) => c.trim().toLowerCase()).filter(Boolean))
    }
  }
  const low = text.toLowerCase()
  for (const r of requires) {
    const q = requirementOf(r)
    if (q.kind === "table") {
      const want = q.columns.map((c) => c.toLowerCase())
      const hit = headers.find((h) => want.every((c) => h.some((cell) => cell.includes(c))))
      const best = headers.map((h) => want.filter((c) => !h.some((cell) => cell.includes(c)))).sort((a, b) => a.length - b.length)[0]
      out.push({ requirement: r, kind: "table", ok: !!hit, detail: hit ? "table found" : headers.length ? `no table with ${best.join(", ")}` : "no markdown table in the output" })
    } else if (q.kind === "mention") {
      out.push({ requirement: r, kind: "mention", ok: low.includes(q.phrase.toLowerCase()), detail: low.includes(q.phrase.toLowerCase()) ? "found" : "not found" })
    } else out.push({ requirement: r, kind: "manual", ok: null, detail: "check by hand" })
  }
  return out
}

// Run a version of a prompt (the draft unless name@N, or the release with release: true)
// against sample inputs with the model in config.json, and keep the output with it.
// inputs: [{ name, text }]; only their names, sizes and hashes are stored.
export async function testPrompt(ref, { vars = {}, inputs = [], release = false } = {}) {
  const { llmConfig, chatText } = await import("./summarize.mjs")
  const cfg = await llmConfig()
  if (!cfg) throw new Error("No model is set up for test runs: set llm.url (and llm.model) in config.json, or WS_LLM_URL")
  const total = inputs.reduce((n, i) => n + String(i.text).length, 0)
  if (total > MAX_INPUT) throw new Error(`The inputs come to ${total} characters; a test run takes at most ${MAX_INPUT}`)
  const r = await renderPrompt(ref, vars, release ? {} : { draft: parseRef(ref).version === undefined })
  const user = inputs.length ? `${r.text}\n\n${inputs.map((i) => `---\nSource: ${i.name}\n\n${String(i.text).trim()}`).join("\n\n")}` : r.text
  const res = await chatText(cfg, null, user)
  const checks = checkOutput(res.content, { length: r.prompt.length, requires: r.prompt.requires })
  if (res.finish && res.finish !== "stop") checks.unshift({ requirement: "complete output", kind: "finish", ok: false, detail: `the model stopped early (finish_reason ${res.finish})` })
  const d = await openLibrary()
  const meta = inputs.map((i) => ({ name: oneLine(i.name).slice(0, 200), chars: String(i.text).length, sha256: sha(String(i.text)) }))
  const row = d.prepare("SELECT * FROM prompts WHERE id = ? AND created_at = ?").get(r.prompt.id, r.prompt.created)
  if (!row) throw new Error(`"${r.prompt.name}" was deleted while it ran`)
  const { lastInsertRowid } = d.prepare("INSERT INTO prompt_runs (prompt_id, version, hash, model, inputs, vars, output, finish, checks, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(row.id, r.prompt.version, r.hash, res.model, JSON.stringify(meta), JSON.stringify(vars), res.content.trim(), res.finish, JSON.stringify(checks), now())
  return getRun(Number(lastInsertRowid))
}

const runOut = (x, name) => ({
  id: x.id, name, version: x.version, hash: shortHash(x.hash), model: x.model || null, at: x.created_at,
  inputs: JSON.parse(x.inputs), vars: JSON.parse(x.vars), output: x.output, finish: x.finish || null, checks: JSON.parse(x.checks),
  rating: x.rating ?? null, note: x.note || null,
})

export async function getRun(id) {
  const d = await openLibrary()
  const x = d.prepare("SELECT r.*, p.name AS pname FROM prompt_runs r JOIN prompts p ON p.id = r.prompt_id WHERE r.id = ?").get(Number(id))
  if (!x) throw new Error(`No test run ${id}`)
  return runOut(x, x.pname)
}

// A prompt's test runs, newest first (without their outputs unless full).
export async function listRuns(name, { limit = 20, full = false } = {}) {
  const d = await openLibrary()
  checkName(name)
  const row = rowOf(d, name)
  if (!row) throw noPrompt(d, name)
  return d.prepare("SELECT * FROM prompt_runs WHERE prompt_id = ? ORDER BY id DESC LIMIT ?").all(row.id, limit).map((x) => {
    const o = runOut(x, name)
    if (!full) { o.excerpt = o.output.replace(/\s+/g, " ").slice(0, 140); delete o.output }
    return o
  })
}

// ------------------------------------------------------------------ comparing

// A line diff (longest common subsequence): [{ op: " " | "-" | "+", line }].
export function diffLines(a, b) {
  const x = String(a ?? "").split("\n"), y = String(b ?? "").split("\n")
  let pre = 0
  while (pre < x.length && pre < y.length && x[pre] === y[pre]) pre++
  let suf = 0
  while (suf < x.length - pre && suf < y.length - pre && x[x.length - 1 - suf] === y[y.length - 1 - suf]) suf++
  const xs = x.slice(pre, x.length - suf), ys = y.slice(pre, y.length - suf)
  if (xs.length * ys.length > 25_000_000) throw new Error("Those texts are too different to compare line by line")
  const n = xs.length, m = ys.length
  const L = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = xs[i] === ys[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
  const mid = []
  let i = 0, j = 0
  while (i < n && j < m) {
    if (xs[i] === ys[j]) { mid.push({ op: " ", line: xs[i] }); i++; j++ }
    else if (L[i + 1][j] >= L[i][j + 1]) mid.push({ op: "-", line: xs[i++] })
    else mid.push({ op: "+", line: ys[j++] })
  }
  while (i < n) mid.push({ op: "-", line: xs[i++] })
  while (j < m) mid.push({ op: "+", line: ys[j++] })
  return [...x.slice(0, pre).map((line) => ({ op: " ", line })), ...mid, ...x.slice(x.length - suf).map((line) => ({ op: " ", line }))]
}

// Two versions of prompts ("name@2", "name@3", "name" for the draft, "name@release" for the
// approved release), or two test runs (run ids as numbers): what differs.
export async function comparePrompts(a, b) {
  if (typeof a === "number" || /^\d+$/.test(String(a))) {
    const [x, y] = [await getRun(a), await getRun(b)]
    return { kind: "runs", a: x, b: y, lines: diffLines(x.output, y.output) }
  }
  // A release is stored with its includes filled in, so when one side is a release both sides are
  // compared that way; otherwise the texts are compared as written.
  const filled = /@release$/.test(String(a)) || /@release$/.test(String(b))
  const side = async (ref) => {
    const m = /^(.+)@release$/.exec(ref)
    if (m) {
      const r = await resolvePrompt(m[1])
      if (!r.release) throw new Error(`"${m[1]}" has no approved release`)
      return { label: `${m[1]}@release (v${r.release.version})`, body: r.text, length: r.prompt.length, requires: r.prompt.requires, title: r.prompt.title }
    }
    const p = await getPrompt(ref)
    const body = filled ? (await resolvePrompt(ref, { draft: true })).text : p.body
    return { label: `${p.name}@${p.version}${filled ? " (includes filled in)" : ""}`, body, length: p.length, requires: p.requires, title: p.title }
  }
  const [x, y] = [await side(String(a)), await side(String(b))]
  const fields = ["title", "length"].filter((k) => x[k] !== y[k]).map((k) => ({ field: k, a: x[k], b: y[k] }))
  if (JSON.stringify(x.requires) !== JSON.stringify(y.requires)) fields.push({ field: "requires", a: x.requires, b: y.requires })
  return { kind: "versions", a: x.label, b: y.label, fields, lines: diffLines(x.body, y.body) }
}

// ------------------------------------------------------------------ feedback

// Rate a use (the latest, or use: id) or a test run (run: id) from 1 to 5, with an optional note.
export async function ratePrompt(name, rating, { note, run, use } = {}) {
  const d = await openLibrary()
  checkName(name)
  const n = Number(rating)
  if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error("A rating is a whole number from 1 to 5")
  note = note === undefined ? undefined : oneLine(note)
  if (note && note.length > 1000) throw new Error("A note is at most 1000 characters")
  const row = rowOf(d, name)
  if (!row) throw noPrompt(d, name)
  const at = now()
  if (run !== undefined) {
    const x = d.prepare("SELECT id FROM prompt_runs WHERE id = ? AND prompt_id = ?").get(Number(run), row.id)
    if (!x) throw new Error(`"${name}" has no test run ${run} (ws library runs ${name})`)
    d.prepare("UPDATE prompt_runs SET rating = ?, note = COALESCE(?, note), rated_at = ? WHERE id = ?").run(n, note ?? null, at, x.id)
    return { name, run: x.id, rating: n }
  }
  const u = use !== undefined
    ? d.prepare("SELECT id, version FROM prompt_uses WHERE id = ? AND prompt_id = ?").get(Number(use), row.id)
    : d.prepare("SELECT id, version FROM prompt_uses WHERE prompt_id = ? ORDER BY used_at DESC, id DESC LIMIT 1").get(row.id)
  if (!u) throw new Error(use !== undefined ? `"${name}" has no use ${use}` : `"${name}" hasn't been used yet; rate a test run with --run, or use it first`)
  d.prepare("UPDATE prompt_uses SET rating = ?, note = COALESCE(?, note), rated_at = ? WHERE id = ?").run(n, note ?? null, at, u.id)
  return { name, use: u.id, version: u.version, rating: n }
}

// Ratings and notes on a prompt's uses and runs, newest first, with the average per version.
export async function promptFeedback(name) {
  const d = await openLibrary()
  checkName(name)
  const row = rowOf(d, name)
  if (!row) throw noPrompt(d, name)
  const items = [
    ...d.prepare("SELECT id, version, hash, rating, note, rated_at, via FROM prompt_uses WHERE prompt_id = ? AND (rating IS NOT NULL OR note IS NOT NULL)").all(row.id).map((u) => ({ kind: "use", id: u.id, version: u.version, hash: shortHash(u.hash), rating: u.rating, note: u.note || null, at: u.rated_at, via: u.via })),
    ...d.prepare("SELECT id, version, hash, rating, note, rated_at FROM prompt_runs WHERE prompt_id = ? AND (rating IS NOT NULL OR note IS NOT NULL)").all(row.id).map((r) => ({ kind: "run", id: r.id, version: r.version, hash: shortHash(r.hash), rating: r.rating, note: r.note || null, at: r.rated_at })),
  ].sort((a, b) => (a.at < b.at ? 1 : -1))
  const by = {}
  for (const i of items) if (i.rating) (by[i.version] ??= []).push(i.rating)
  const versions = Object.entries(by).map(([v, rs]) => ({ version: Number(v), ratings: rs.length, average: Math.round((rs.reduce((a, b) => a + b, 0) / rs.length) * 10) / 10 })).sort((a, b) => b.version - a.version)
  return { name, version: row.version, versions, items }
}

// A revision drafted by the model from the notes given so far. It is only returned, never saved:
// a person reads it and saves what they want with ws library edit.
export async function suggestRevision(name) {
  const { llmConfig, chatText } = await import("./summarize.mjs")
  const cfg = await llmConfig()
  if (!cfg) throw new Error("No model is set up: set llm.url (and llm.model) in config.json, or WS_LLM_URL")
  const p = await getPrompt(name)
  const fb = await promptFeedback(name)
  const notes = fb.items.filter((i) => i.note || (i.rating && i.rating <= 3))
  if (!notes.length) throw new Error(`"${name}" has no notes or low ratings to work from (ws library rate ${name} <1-5> --note "…")`)
  const system = "You revise prompts. You are given a prompt and the notes and ratings people left on its outputs. Return only the revised prompt text, keeping its {{variables}} and {{> includes}} exactly, and changing only what the notes call for."
  const user = [
    `PROMPT (version ${p.version}):\n${p.body}`,
    p.length ? `TARGET LENGTH: ${p.length}` : "",
    p.requires.length ? `REQUIREMENTS:\n${p.requires.map((r) => `- ${r}`).join("\n")}` : "",
    `NOTES ON OUTPUTS:\n${notes.map((i) => `- v${i.version} ${i.kind}${i.rating ? `, rated ${i.rating}/5` : ""}: ${i.note || "(no note)"}`).join("\n")}`,
  ].filter(Boolean).join("\n\n")
  const res = await chatText(cfg, system, user)
  return { name, version: p.version, model: res.model, text: res.content.trim(), finish: res.finish, notes: notes.length }
}

// --------------------------------------------------------- markdown in and out

// One file per prompt, <name>.md: front matter holds the metadata, the body is the prompt.
export function toMarkdown(p) {
  // Empty fields are written too, so clearing one on this machine clears it where it's imported.
  const data = { name: p.name, title: p.title, description: p.description || "", tags: p.tags || [], tool: p.tool || null, length: p.length || "", requires: p.requires || [] }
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
  const written = [], same = [], skipped = [], pinned = []
  for (const { name } of rows) {
    const file = path.join(dir, `${name}.md`)
    const p = await getPrompt(name)
    // Only the latest text travels, and an import numbers versions from 1: a pin to any other
    // version would point at different text (or nothing) on the other machine.
    for (const i of p.includes) if (i.version) pinned.push({ name, include: `${i.name}@${i.version}` })
    const text = toMarkdown(p)
    const cur = await store.readText(file)
    if (cur === text) { same.push(name); continue }
    if (cur !== null && !force) { skipped.push(name); continue }
    await store.writeFileAtomic(file, text)
    written.push(name)
  }
  return { dir, written, same, skipped, pinned }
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
  // A prompt that includes one later in the folder is tried again once the rest are in.
  let pending = files
  for (let round = 0; pending.length; round++) {
    const waiting = []
    for (const file of pending) {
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
        length: typeof data.length === "string" ? data.length : data.length === null ? "" : undefined,
        requires: Array.isArray(data.requires) || typeof data.requires === "string" ? data.requires : data.requires === null ? [] : undefined,
        body: content,
      })
      ;(r.created ? added : r.changed || r.restored ? updated : same).push(name)
    } catch (e) {
      if (e.missingInclude && round < files.length) waiting.push({ file, e })
      else errors.push({ file, error: oneLine(e.message) })
    }
    }
    if (waiting.length === pending.length) { for (const w of waiting) errors.push({ file: w.file, error: oneLine(w.e.message) }); break }
    pending = waiting.map((w) => w.file)
  }
  return { added, updated, same, errors }
}
