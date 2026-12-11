// `ws merge <from> <into>`: fold one workstream into another, for when two turn out to be
// the same piece of work. (Not to be confused with merge.mjs, which merges two machines'
// copies of one file during sync.)
//
// What moves, and how:
// - Open and closed items and decisions are added to <into> under new IDs in its own
//   prefix. IDs are never reused, so nothing in <into> is renumbered. Each moved record
//   carries an indented "from: <from> <OLD-ID> (<when <from> was created>)" line: the old
//   ID still finds it in search, and a merge that is run again (after stopping partway, or
//   after <from> was restored from the trash) recognises by it what already moved.
// - An open item whose text <into> already has open is not added twice: the one in <into>
//   is kept and gets the "from:" line (and the other's waiting name and date if it had none).
//   The same goes for an active decision with the same text.
// - Session logs are copied, with the item IDs in their closed/added lists rewritten.
// - Summary drafts and queued summary jobs follow, rewritten the same way.
// - <into> keeps its own title, status, folder and settings; an empty group, folder or
//   "waiting on" is filled from <from>, read-first sources are joined, and <from>'s brief
//   is added under <into>'s. <into> records the merge in `merged_from`, so a session that
//   started in <from> is filed under <into>, and asking for <from> says where it went.
// - <from> itself is moved to the trash exactly as it was. Nothing is deleted:
//   `ws trash restore` brings the old workstream back (the copies in <into> stay).
//
// One map from old ID to new ID is built first and used for every rewrite. Closed stays
// closed and superseded stays superseded.
//
// `ws item move <id> <ITEM> <to>` (moveItem, below) moves one item the same way, for an
// item that was filed under the wrong workstream.
import { promises as fs, existsSync } from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import * as store from "./store.mjs"
import * as summarize from "./summarize.mjs"
import { matchWorkstream } from "./capture.mjs"

const REC_ID = "[A-Za-z][A-Za-z0-9]*-D?\\d+"
const FROM_RE = new RegExp(`^from: (${store.ID_RE.source.slice(1, -1)}) (${REC_ID})(?: \\((.+)\\))?$`)
// When a workstream was created tells one use of an id from the next: `ws new <id>` after a
// merge starts the same record IDs over, and those are other records. (Empty for a
// workstream made before ws recorded it.)
const lifeOf = (w) => {
  const c = w.data?.created
  if (!c) return ""
  // One spelling for one moment, however the front matter writes it (quoted or not, with or
  // without milliseconds).
  const t = c instanceof Date ? c.getTime() : Date.parse(String(c))
  return Number.isNaN(t) ? store.oneLine(String(c)).replace(/[()]/g, "") : new Date(t).toISOString()
}
// Under an item `ws item move` took to another workstream: the closed copy it leaves behind.
const MOVED_RE = new RegExp(`^moved: (${store.ID_RE.source.slice(1, -1)}) (${REC_ID})$`)
const movedTo = (item) => (item.extra || []).map((l) => l.match(MOVED_RE)).find(Boolean) || null
const fromLine = (from, recId) => `from: ${from.id} ${recId}${lifeOf(from) ? ` (${lifeOf(from)})` : ""}`
const sameText = (a, b) => store.oneLine(a).toLowerCase() === store.oneLine(b).toLowerCase()
// Two long items can have the same title and go on differently in their first note (where the
// rest of a long text goes): those are two tasks. A progress note on a short item is not that,
// so the note counts only when title and note together would be cut at the same place again.
const restOf = (i) => {
  const [n] = store.notesOf(i)
  return n && [n.text, `${i.text} ${n.text}`, `${i.text}; ${n.text}`].some((t) => { const c = store.splitTitle(t); return c.rest && c.title === i.text }) ? n.text : null
}
const sameStart = (a, b) => { const x = restOf(a), y = restOf(b); return !x || !y || sameText(x, y) }
const union = (a = [], b = []) => [...a, ...b.filter((x) => !a.includes(x))]
const key = (id) => String(id).toUpperCase()
// Oldest first, so new IDs are handed out in the order the records were made (the files
// list open before closed and active before superseded).
const byNumber = (records) => [...records].sort((a, b) => Number(a.id.split(/-D?/).pop()) - Number(b.id.split(/-D?/).pop()))

// Records of <into> that came from this <from> (this id, created at this time), by old ID.
// An ID is never reused within one workstream, so each names one record.
function claimed(records, from) {
  const by = new Map()
  for (const r of records) for (const l of r.extra || []) {
    const m = l.match(FROM_RE)
    if (m && m[1] === from.id && (m[3] || "") === lifeOf(from) && !by.has(key(m[2]))) by.set(key(m[2]), r)
  }
  return by
}

// Items: returns <into>'s new state and what happened to each of <from>'s items.
export function planItems(from, prefix, src, dst) {
  const items = dst.items.map((i) => ({ ...i, extra: [...(i.extra || [])] }))
  const here = claimed(items, from)
  let next = dst.next
  const map = new Map(), moved = [], dupes = [], updated = [], alike = [], unmarked = []
  // A workstream has only so many items marked next; one that arrives when they are taken
  // comes in as a plain open item.
  const full = () => items.filter((i) => !i.done && i.mark === "next").length >= store.NEXT_MAX
  for (const s of byNumber(src.items)) {
    const was = here.get(key(s.id))
    if (was) {
      // Already here, from an earlier run. What happened to it in <from> since still counts,
      // in one direction only: closed there closes it here, and nothing closed here reopens.
      // Except the closed copy `ws item move` left in <from> when it brought the item here:
      // that one is closed because it moved, which says nothing about the work.
      if (movedTo(s)) { map.set(key(s.id), was.id); continue }
      if (s.done && !was.done) {
        was.done = true
        was.closed = s.closed
        updated.push({ from: s.id, id: was.id, what: "closed", text: s.text })
      } else if (!s.done && was.done) updated.push({ from: s.id, id: was.id, what: "kept closed", text: s.text })
      map.set(key(s.id), was.id)
      continue
    }
    const twin = !s.done && items.find((i) => !i.done && sameText(i.text, s.text) && sameStart(i, s))
    if (twin) {
      twin.extra = union(union(twin.extra, s.extra), [fromLine(from, s.id)])
      if (!twin.waiting && s.waiting) twin.waiting = s.waiting
      // Open work in either place is open work here; marked next in either, it stays next.
      const wanted = s.mark === "next" && twin.mark !== "next"
      if (twin.mark === "idea" || (s.mark === "next" && !twin.mark)) twin.mark = s.mark === "next" && full() ? null : s.mark
      if (wanted && twin.mark !== "next") unmarked.push(twin.id)
      if (s.added && (!twin.added || s.added < twin.added)) twin.added = s.added
      map.set(key(s.id), twin.id)
      dupes.push({ from: s.id, into: twin.id, text: s.text })
      continue
    }
    const id = `${prefix}-${next++}`
    // Worded differently but perhaps the same task as one already open here: both stay
    // (only a person can tell), and the preview says so.
    const like = !s.done && dst.items.find((i) => !i.done && summarize.alike(i.text, s.text))
    if (like) alike.push({ from: s.id, id, like: like.id, text: s.text, likeText: like.text })
    items.push({ ...s, id, mark: s.mark === "next" && full() ? null : s.mark, extra: [...(s.extra || []), fromLine(from, s.id)] })
    if (s.mark === "next" && items.at(-1).mark !== "next") unmarked.push(id)
    map.set(key(s.id), id)
    moved.push({ from: s.id, id, done: s.done, text: s.text })
  }
  return { state: { next, items, notes: union(dst.notes, src.notes) }, map, moved, dupes, updated, alike, unmarked }
}

export function planDecisions(from, prefix, src, dst) {
  const decisions = dst.decisions.map((d) => ({ ...d, extra: [...(d.extra || [])] }))
  const here = claimed(decisions, from)
  let next = dst.next
  const map = new Map(), moved = [], dupes = [], updated = [], repoint = []
  for (const s of byNumber(src.decisions)) {
    const was = here.get(key(s.id))
    if (was) {
      // As for items: superseded there supersedes it here; superseded here stays so.
      if (!s.active && was.active) {
        was.active = false
        was.superseded_by = s.superseded_by
        repoint.push(was)
        updated.push({ from: s.id, id: was.id, what: "superseded", text: s.text })
      } else if (s.active && !was.active) updated.push({ from: s.id, id: was.id, what: "kept superseded", text: s.text })
      map.set(key(s.id), was.id)
      continue
    }
    const twin = s.active && decisions.find((d) => d.active && sameText(d.text, s.text))
    if (twin) {
      twin.extra = union(union(twin.extra, s.extra), [fromLine(from, s.id)])
      for (const k of ["why", "rejected", "evidence"]) if (!twin[k] && s[k]) twin[k] = s[k]
      map.set(key(s.id), twin.id)
      dupes.push({ from: s.id, into: twin.id, text: s.text })
      continue
    }
    const d = { ...s, id: `${prefix}-D${next++}`, extra: [...(s.extra || []), fromLine(from, s.id)] }
    decisions.push(d)
    repoint.push(d)
    map.set(key(s.id), d.id)
    moved.push({ from: s.id, id: d.id, active: s.active, text: s.text })
  }
  // "superseded by" pointed at one of <from>'s own decisions: follow it to its new ID.
  for (const d of repoint) if (d.superseded_by && map.has(key(d.superseded_by))) d.superseded_by = map.get(key(d.superseded_by))
  return { state: { next, decisions, notes: union(dst.notes, src.notes) }, map, moved, dupes, updated }
}

const mapIds = (list, map) => (Array.isArray(list) ? list.map((x) => map.get(key(x)) || x) : list)

async function names(dir, test) {
  try { return (await fs.readdir(dir)).filter(test).sort() } catch (e) { if (e.code === "ENOENT") return []; throw e }
}

// Where a file goes in `dir`: its own name, or name-2, name-3 … (the way `ws log` names a
// second note). A file already there with exactly this text is the same file from an earlier
// run: `exists` then, and the name is the one it has there.
async function placeFor(dir, name, text, taken) {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length)
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${base}-${n}${ext}`
    if (!taken.has(candidate)) { taken.add(candidate); return { name: candidate, exists: false } }
    const there = await store.readText(path.join(dir, candidate))
    if (there !== null && there === store.normalizeEol(text)) return { name: candidate, exists: true }
  }
}

// A session log as it is written in <into>: the IDs in its closed/added lists follow the
// map, and it says which workstream it was logged in.
function movedLogText(raw, fromId, map) {
  raw = store.normalizeEol(raw)
  try {
    const { data, content } = store.parseMd(raw)
    for (const k of ["closed", "added"]) if (data[k] !== undefined) data[k] = mapIds(data[k], map)
    if (!data.merged_from) data.merged_from = fromId
    return store.stringifyMd(`\n${content.trim()}\n`, data)
  } catch { return raw } // a log ws can't parse is carried over as it is
}

// Session logs in `srcDir` (<from>'s log folder, or its copy in the trash) and where each
// goes: { from, to, exists, text }.
async function planLogs(srcDir, fromId, into, map) {
  const dstDir = path.join(into.dir, "log")
  const taken = new Set(await names(dstDir, () => true))
  const out = []
  for (const f of await names(srcDir, (n) => n.endsWith(".md"))) {
    const text = movedLogText(await fs.readFile(path.join(srcDir, f), "utf-8"), fromId, map)
    const place = await placeFor(dstDir, f, text, taken)
    out.push({ from: f, to: place.name, exists: place.exists, text })
  }
  return out
}

const baseName = (p) => String(p).split(/[\\/]/).pop()

// Summary drafts waiting for review: the same draft, pointed at <into> and at the moved
// items. A draft <into> already has for the same session stays; the other goes to the trash
// with <from>.
async function planDrafts(srcDir, into, map, logNames) {
  const dstDir = store.proposalsDir(into.id)
  const there = new Set(await names(dstDir, () => true))
  const out = []
  for (const f of await names(srcDir, (n) => n.endsWith(".md"))) {
    const raw = store.normalizeEol(await fs.readFile(path.join(srcDir, f), "utf-8"))
    let text = null
    try {
      const { data, content } = store.parseMd(raw)
      data.ws = into.id
      for (const k of ["close", "unverified"]) {
        if (Array.isArray(data[k])) data[k] = data[k].map((c) => (c && typeof c.id === "string" ? { ...c, id: map.get(key(c.id)) || c.id } : c))
      }
      if (typeof data.log === "string" && data.log) data.log = logNames.get(baseName(data.log)) || baseName(data.log)
      text = store.stringifyMd(content, data)
    } catch {} // a draft ws can't read goes to the trash with <from>
    const clash = there.has(f) || there.has(`${f}.accepting`)
    const same = clash && text !== null && (await store.readText(path.join(dstDir, f))) === text
    out.push({ file: f, text, action: text === null ? "unreadable" : same ? "done" : clash ? "kept-theirs" : "move" })
  }
  return out
}

async function queuedJobs(fromId) {
  const files = [...(await summarize.listQueue()).map((j) => j.file), ...(await summarize.listFailed())]
  const out = []
  for (const file of files) {
    try { if (JSON.parse(await fs.readFile(file, "utf-8")).ws === fromId) out.push(file) } catch {}
  }
  return out
}

// A queued summary of <from>, pointed at <into>. A new token: a drain working on the old
// copy right now must not remove this one when it finishes.
function movedJob(job, into, logNames) {
  const out = { ...job, ws: into.id, token: Math.random().toString(36).slice(2) }
  if (job.log) out.log = path.join(into.dir, "log", logNames.get(baseName(job.log)) || baseName(job.log))
  return out
}

const readRecords = async (w) => {
  const open = await store.readOpen(w.id), decisions = await store.readDecisions(w.id)
  if (open.unparsed.length) throw new Error(`${store.tildify(path.join(w.dir, "open.md"))} has item lines ws can't read; fix them by hand:\n  ${open.unparsed.slice(0, 3).join("\n  ")}`)
  if (decisions.unparsed.length) throw new Error(`${store.tildify(path.join(w.dir, "decisions.md"))} has decision lines ws can't read; fix them by hand:\n  ${decisions.unparsed.slice(0, 3).join("\n  ")}`)
  return { open, decisions }
}

// What <into>'s WORKSTREAM.md gains. `data` is edited in place; returns the new brief and
// the list of what changed, in words.
function foldSettings(data, brief, from, at, skipSources = new Set()) {
  const changes = []
  for (const k of ["group", "cwd", "waiting_on"]) {
    if (!data[k] && from.data[k]) { data[k] = from.data[k]; changes.push(`${k.replace("_", " ")}: ${from.data[k]} (it had none)`) }
  }
  const have = new Set((data.sources || []).map((s) => JSON.stringify([s.path, s.section || ""])))
  const more = (from.data.sources || []).filter((s, i) => s && !skipSources.has(i) && !have.has(JSON.stringify([s.path, s.section || ""])))
  if (more.length) { data.sources = [...(data.sources || []), ...more]; changes.push(`${more.length} read-first source${more.length === 1 ? "" : "s"} added`) }
  const theirs = from.brief.trim()
  if (theirs && !brief.includes(theirs)) {
    changes.push(brief.trim() ? "its brief is added under this one" : "its brief becomes this one's (it had none)")
    brief = `${brief.trim()}${brief.trim() ? "\n\n" : ""}Merged from ${from.id} (${from.title}):\n\n${theirs}`
  }
  // Where <from> (and anything merged into it earlier) went, so its id still leads here.
  const earlier = Array.isArray(from.data.merged_from) ? from.data.merged_from.filter((m) => m && store.isId(m.id)) : []
  const list = Array.isArray(data.merged_from) ? data.merged_from.filter((m) => m && store.isId(m.id)) : []
  // The newest entry for an id wins when that id was merged somewhere, made again and merged
  // again, so each merge is stamped to the moment.
  let list2 = list
  for (const m of earlier) {
    const mine = list2.find((x) => x.id === m.id)
    if (!mine) list2 = [...list2, m]
    else if (String(m.at || "") > String(mine.at || "")) list2 = list2.map((x) => (x === mine ? m : x))
  }
  data.merged_from = [...list2.filter((x) => x.id !== from.id), { id: from.id, title: from.title, at }]
  return { brief, changes, sources: more.map((s) => [s.path, s.section || ""]) }
}

// Everything the merge would do, without doing it. Throws when it can't be done.
export async function planMerge(fromId, intoId, { acrossShares = false } = {}) {
  store.assertId(fromId); store.assertId(intoId)
  if (fromId === intoId) throw new Error("a workstream can't be merged into itself")
  const from = await store.getWorkstream(fromId), into = await store.getWorkstream(intoId)
  if (into.status === "archived") throw new Error(`${intoId} is archived; unarchive it first (ws unarchive ${intoId}), or merge the other way`)
  // A share is its own repo, synced to its own set of machines: merging across that line
  // would publish one side's notes to the other's readers.
  const shareName = (id) => store.shareOf(id)?.name || null
  const crossing = shareName(fromId) !== shareName(intoId)
  const where = (id) => (shareName(id) ? `the "${shareName(id)}" share` : "the main data folder")
  if (crossing && !acrossShares) {
    throw new Error(`${fromId} is in ${where(fromId)} and ${intoId} in ${where(intoId)}, which sync to different places: merging would put everything recorded in ${fromId} (items, decisions, session logs) in front of whoever ${where(intoId)} syncs to. If that is what you want, run it in a terminal with --across-shares.`)
  }
  const src = await readRecords(from), dst = await readRecords(into)
  const items = planItems(from, into.prefix, src.open, dst.open)
  const decisions = planDecisions(from, into.prefix, src.decisions, dst.decisions)
  const map = new Map([...items.map, ...decisions.map])
  const logs = await planLogs(path.join(from.dir, "log"), fromId, into, map)
  const logNames = new Map(logs.map((l) => [l.from, l.to]))
  const interrupted = await names(store.proposalsDir(fromId), (n) => n.endsWith(".md.accepting"))
  if (interrupted.length) throw new Error(`${fromId} has a draft whose accept was interrupted (${interrupted[0]}). Finish it or reject it first: ws review`)
  const drafts = await planDrafts(store.proposalsDir(fromId), into, map, logNames)
  const jobs = await queuedJobs(fromId)
  // A read-first source that isn't there any more would only break <into>'s resume prompt.
  // (With sync on, one whose folder isn't on this machine at all lives on another machine:
  // the prompt lists those instead of failing, as compose does, so it comes along.)
  const skipSources = new Set(), lost = []
  for (const [i, src1] of from.sources.entries()) {
    const away = store.LOCAL.enabled && !existsSync(path.dirname(src1.path))
    if (!away && (await fs.access(src1.path).then(() => false, () => true))) { skipSources.add(i); lost.push(store.tildify(src1.path)) }
  }
  const data = structuredClone(into.data)
  const settings = foldSettings(data, into.brief, from, new Date().toISOString(), skipSources)

  const warnings = []
  if (items.unmarked.length) warnings.push(`${intoId} can have ${store.NEXT_MAX} items marked next, so ${items.unmarked.join(", ")} come${items.unmarked.length === 1 ? "s" : ""} in as plain open work.`)
  const openMoving = items.moved.filter((i) => !i.done).length
  if (openMoving && !["active", "waiting"].includes(into.status)) warnings.push(`${intoId} is ${into.status}: the ${openMoving} open item${openMoving === 1 ? "" : "s"} moving into it won't show in ws ls or ws waiting until it is active again (ws set ${intoId} status=active).`)
  // Where a session started in <from>'s folder is filed once <from> is gone. When <into>'s
  // own folder takes it (it contains that folder and no other workstream sits between),
  // nothing needs changing, and moving <into>'s folder there would only narrow it.
  if (from.cwd && into.cwd && from.cwd !== into.cwd) {
    const after = matchWorkstream((await store.listWorkstreams({ logs: false })).filter((w) => w.id !== fromId), from.cwd)
    if (after.link !== intoId) warnings.push(`Sessions in ${store.tildify(from.cwd)} were filed under ${fromId}. ${intoId} keeps its own folder (${store.tildify(into.cwd)}), so new sessions there are no longer filed under it (they go to ${after.link ? `${after.link}, whose folder contains that one` : "the inbox"}) unless they log to ${intoId}; to move it: ws set ${intoId} cwd=${store.tildify(from.cwd)}`)
  }
  // <into> had no brief of its own: what it has now describes <from> alone.
  if (!into.brief.trim() && from.brief.trim()) warnings.push(`${intoId} had no brief, so its brief is now ${fromId}'s alone and reads as if that were the whole workstream. Rewrite it to cover both: it is the text under the front matter in ${store.tildify(into.file)}`)
  if (items.alike.length) warnings.push(`${items.alike.length === 1 ? "An open item" : `${items.alike.length} open items`} moving in look${items.alike.length === 1 ? "s" : ""} like one ${intoId} already has open (listed above). Both stay open: if they are one task, close one (ws item close ${intoId} <ITEM> --note "same as …").`)
  if (from.data.mirror) warnings.push(`${fromId} kept a generated open-items block in ${from.data.mirror}. It will no longer be updated: delete that block, and run \`ws mirror ${intoId} ${from.data.mirror}\` if ${intoId} should have one there.`)
  if (lost.length) warnings.push(`${lost.length === 1 ? "A read-first source" : `${lost.length} read-first sources`} of ${fromId} can't be found and ${lost.length === 1 ? "is" : "are"} not added to ${intoId}: ${lost.join(", ")}`)
  if (from.procedure && from.procedure !== into.procedure) warnings.push(`${fromId} used the procedure "${from.procedure}"; ${intoId} keeps ${into.procedure ? `"${into.procedure}"` : "none"}.`)
  const keptDrafts = drafts.filter((d) => d.action === "kept-theirs" || d.action === "unreadable").length
  if (keptDrafts) warnings.push(`${keptDrafts} draft${keptDrafts === 1 ? "" : "s"} of ${fromId} can't move (${intoId} has one for the same session, or the file can't be read) and go to the trash with it.`)
  if (crossing) warnings.push(`This crosses a sync boundary: everything recorded in ${fromId} moves from ${where(fromId)} to ${where(intoId)}.`)
  if (store.LOCAL.enabled) warnings.push(`Sync is on: run \`ws sync\` first so changes made to ${fromId} on other machines are here. One of them editing ${fromId} after the merge stops that repo's sync until it is settled (docs/SYNC.md).`)

  const summary = {
    from: { id: from.id, title: from.title, status: from.status },
    into: { id: into.id, title: into.title, status: into.status },
    items: items.moved, decisions: decisions.moved,
    duplicates: [...items.dupes, ...decisions.dupes],
    alike: items.alike,
    updated: [...items.updated, ...decisions.updated],
    logs: logs.filter((l) => !l.exists).map((l) => l.to), drafts: drafts.filter((d) => d.action === "move").map((d) => d.file),
    jobs: jobs.length, settings: settings.changes, warnings,
  }
  // Names what the person was shown and what would move with it (the records in full, the
  // text of each log and draft); an apply that carries it stops if any of that changed.
  const payload = [src.open.items, src.decisions.decisions, from.brief, logs.map((l) => l.text), drafts.map((d) => d.text), settings.sources]
  const fingerprint = createHash("sha256").update(JSON.stringify([summary, payload])).digest("hex").slice(0, 16)
  return { from, into, items, decisions, map, logs, logNames, drafts, jobs, data, skipSources, brief: settings.brief, summary, fingerprint }
}

// The preview as lines of plain text, shared by the CLI and the MCP tool.
export function describeMerge(s) {
  const n = (count, one, many = one + "s") => `${count} ${count === 1 ? one : many}`
  const openN = s.items.filter((i) => !i.done).length, closedN = s.items.length - openN
  const ids = (list) => (list.length > 3 ? `${list[0].id} … ${list.at(-1).id}` : list.map((x) => x.id).join(", "))
  const lines = [`Merge ${s.from.id} (${s.from.title}) [${s.from.status}] into ${s.into.id} (${s.into.title}) [${s.into.status}]`, ""]
  const row = (label, text) => lines.push(`  ${label.padEnd(11)}${text}`)
  row("items", s.items.length ? `${n(openN, "open item")} and ${closedN} closed move, as ${ids(s.items)}` : "none to move")
  if (s.duplicates.length) {
    row("already in", `${n(s.duplicates.length, "record")} with the same text ${s.duplicates.length === 1 ? "is" : "are"} kept once:`)
    for (const d of s.duplicates) lines.push(`${" ".repeat(13)}${d.from} = ${d.into}  ${d.text.length > 90 ? d.text.slice(0, 89) + "…" : d.text}`)
  }
  const short = (t) => (t.length > 70 ? t.slice(0, 69) + "…" : t)
  for (const a of s.alike || []) {
    row("look alike", `${a.id} (was ${a.from}) and ${a.like}:`)
    lines.push(`${" ".repeat(13)}${a.id}  ${short(a.text)}`, `${" ".repeat(13)}${a.like}  ${short(a.likeText)}`)
  }
  for (const u of s.updated || []) {
    if (u.what.startsWith("kept")) row("unchanged", `${u.id} stays ${u.what.slice(5)}: it was ${u.what.slice(5)} here, though ${u.from} in ${s.from.id} was not`)
    else row("updated", `${u.id} is ${u.what} here too, as ${u.from} is in ${s.from.id}`)
  }
  if (s.decisions.length) row("decisions", `${n(s.decisions.length, "decision")} ${s.decisions.length === 1 ? "moves" : "move"}, as ${ids(s.decisions)}`)
  row("sessions", s.logs.length ? n(s.logs.length, "session log") : "none to move")
  if (s.drafts.length) row("drafts", `${n(s.drafts.length, "summary draft")} to review`)
  if (s.jobs) row("queued", n(s.jobs, "summary", "summaries"))
  if (s.settings.length) row("settings", s.settings.join("; "))
  const late = s.late || {}
  if (late.logs || late.drafts || late.jobs) row("meanwhile", `${[late.logs && n(late.logs, "session log"), late.drafts && n(late.drafts, "draft"), late.jobs && n(late.jobs, "queued summary", "queued summaries")].filter(Boolean).join(", ")} changed in ${s.from.id} while the merge ran and came along`)
  if (s.lateError) lines.push("", `  ! The last check for notes written to ${s.from.id} while the merge ran failed (${s.lateError}). If something written just then is missing: ws trash restore ${s.trash}, then merge again.`)
  for (const w of s.warnings) lines.push("", `  ! ${w}`)
  lines.push("", s.applied
    ? `Done. ${s.from.id} is in the trash as it was: ws trash restore ${s.trash}`
    : `${s.from.id} then goes to the trash as it is (ws trash restore brings it back; the copies in ${s.into.id} would stay).`)
  return lines
}

// Locks nest in one order, the plain sort sync uses for the same files, so a merge can't
// wait on a sync (or another merge) that is waiting on it.
async function withLocks(files, fn) {
  const [first, ...rest] = [...new Set(files)].sort()
  return first === undefined ? fn() : store.withLock(first, () => withLocks(rest, fn))
}

// A draft for <into>, under the draft's own lock (the one accepting, rejecting and
// publishing take). False when <into> has one of that name by now.
async function putDraft(intoId, name, text) {
  const dir = store.proposalsDir(intoId)
  await fs.mkdir(dir, { recursive: true })
  return store.withLock(path.join(dir, name), async () => {
    try { await store.createFileAtomic(path.join(dir, name), text); return true } catch (e) { if (e.code !== "EEXIST") throw e; return false }
  })
}

// <from> is in the trash now and can't change any more. Whatever reached it while the merge
// ran (a session that ended, a note, a draft published or thrown away, a summary queued) is
// settled against that copy, so nothing a person or agent saved is left only in the trash.
// `wrote` is what this run put in <into>, by <from>'s file names.
async function carryLate(gone, fromId, into, plan, wrote) {
  const late = { logs: 0, drafts: 0, jobs: 0 }
  const logDir = path.join(into.dir, "log"), draftDir = store.proposalsDir(into.id)
  const logNames = new Map(plan.logNames)
  const srcLogs = path.join(gone, "ws", "log")
  const taken = new Set(await names(logDir, () => true))
  for (const f of await names(srcLogs, (n) => n.endsWith(".md"))) {
    const text = movedLogText(await fs.readFile(path.join(srcLogs, f), "utf-8"), fromId, plan.map)
    const had = wrote.logs.get(f)
    if (had?.text === text) continue
    // Rewritten since it was copied (a session end fills in its own note): the copy follows,
    // unless something changed the copy too.
    if (had && (await store.readText(path.join(logDir, had.to))) === had.text) {
      await store.writeFileAtomic(path.join(logDir, had.to), text)
      late.logs++
      continue
    }
    const place = await placeFor(logDir, f, text, taken)
    if (!place.exists) { await store.createFileAtomic(path.join(logDir, place.name), text); late.logs++ }
    logNames.set(f, place.name)
  }
  const srcDrafts = path.join(gone, "proposals")
  const still = new Set(await names(srcDrafts, () => true))
  const replace = (name, was, text) => store.withLock(path.join(draftDir, name), async () => {
    if ((await store.readText(path.join(draftDir, name))) !== was) return // changed here since: leave it
    if (text === null) await fs.rm(path.join(draftDir, name), { force: true })
    else await store.writeFileAtomic(path.join(draftDir, name), text)
    late.drafts++
  })
  // A draft this run copied that <from> no longer has was rejected or accepted meanwhile.
  for (const [f, text] of wrote.drafts) if (!still.has(f) && !still.has(`${f}.accepting`)) await replace(f, text, null)
  for (const d of await planDrafts(srcDrafts, into, plan.map, logNames)) {
    // One this run already carried and <into> no longer has was accepted or rejected there.
    // (Drafted again in <from> since, it is a newer draft, and that one moves.)
    if (d.action === "move") { if (wrote.drafts.get(d.file) !== d.text && (await putDraft(into.id, d.file, d.text))) late.drafts++ }
    // Drafted again since it was copied: the newer text replaces the copy.
    else if (d.action === "kept-theirs" && wrote.drafts.has(d.file)) await replace(d.file, wrote.drafts.get(d.file), d.text)
  }
  // Summaries queued for <from> after its jobs were moved went to the trash with it.
  for (const [sub, dir] of [["queue", summarize.QUEUE_DIR], ["queue-failed", path.join(summarize.QUEUE_DIR, "failed")]]) {
    for (const f of await names(path.join(gone, sub), (n) => n.endsWith(".json"))) {
      let job
      try { job = JSON.parse(await fs.readFile(path.join(gone, sub, f), "utf-8")) } catch { continue }
      await fs.mkdir(dir, { recursive: true })
      await store.withLock(path.join(dir, f), async () => {
        if ((await store.readText(path.join(dir, f))) !== null) return // queued again since
        await store.writeFileAtomic(path.join(dir, f), JSON.stringify(movedJob(job, into, logNames), null, 2))
        await fs.rm(path.join(gone, sub, f), { force: true })
        late.jobs++
      })
    }
  }
  return late
}

// The locks this merge held inside <from>'s folder went to the trash with it; left there,
// a restore would bring them back as locks nobody holds. Returns the newest trash entry.
async function unlockTrashed(fromId) {
  const entries = (await store.listTrash()).filter((x) => x.id === fromId)
  for (const x of entries) {
    for (const f of ["open.md.lock", "decisions.md.lock", path.join("log", ".capture.lock")]) await fs.rm(path.join(store.TRASH_DIR, x.name, "ws", f), { recursive: true, force: true }).catch(() => {})
  }
  return entries[0]?.name || null
}

// Every step up to the last can be repeated: a merge stopped partway (a crash, a full disk)
// leaves <from> in place, and running it again adds only what is still missing. The last
// step, after <from> is in the trash, only looks for what was written to it meanwhile; if
// that fails the merge stands and the result says so.
// `beforeTrash` is for tests: it stands in for another process writing to <from> while the
// merge runs.
export async function mergeWorkstream(fromId, intoId, { dryRun = false, acrossShares = false, expect, beforeTrash } = {}) {
  const preview = await planMerge(fromId, intoId, { acrossShares })
  const changed = () => store.conflict(`${fromId} or ${intoId} changed since the merge was shown; look at the new preview first`)
  if (expect && preview.fingerprint !== expect) throw changed()
  if (dryRun) return { ...preview.summary, fingerprint: preview.fingerprint, applied: false }
  const { from, into } = preview
  // Taken up front, so a lock that can't be had stops the merge before it has changed
  // anything: both workstreams' records, each log folder's capture lock (a session ending
  // in either finishes first, or waits), and <into>'s WORKSTREAM.md.
  for (const w of [from, into]) await fs.mkdir(path.join(w.dir, "log")).catch((e) => { if (e.code !== "EEXIST") throw e })
  const held = [...[from, into].flatMap((w) => [path.join(w.dir, "open.md"), path.join(w.dir, "decisions.md"), path.join(w.dir, "log", ".capture")]), into.file]
  let touched = false
  const result = await withLocks(held, async () => {
    // Planned again now that the records can't change under it.
    const plan = await planMerge(fromId, intoId, { acrossShares })
    if (expect && plan.fingerprint !== expect) throw changed()
    touched = true
    await store.writeFileAtomic(path.join(into.dir, "open.md"), store.renderOpen(plan.items.state, into.title))
    const d = plan.decisions.state
    if (d.decisions.length || d.notes.length) await store.writeFileAtomic(path.join(into.dir, "decisions.md"), store.renderDecisions(d, into.title))
    const wrote = { logs: new Map(), drafts: new Map() }
    for (const l of plan.logs) {
      if (!l.exists) await store.createFileAtomic(path.join(into.dir, "log", l.to), l.text)
      wrote.logs.set(l.from, l)
    }
    for (const dr of plan.drafts) if (dr.action === "move" && (await putDraft(intoId, dr.file, dr.text))) wrote.drafts.set(dr.file, dr.text)
    // Queued summaries now belong to <into>. Each under its own lock, as the drain takes it
    // (never while holding a draft's lock: the drain takes job, then draft).
    for (const file of plan.jobs) {
      await store.withLock(file, async () => {
        let job
        try { job = JSON.parse(await fs.readFile(file, "utf-8")) } catch { return } // finished meanwhile
        if (job.ws === fromId) await store.writeFileAtomic(file, JSON.stringify(movedJob(job, into, plan.logNames), null, 2))
      })
    }
    // Settings are folded into WORKSTREAM.md as it is now (its lock is ours).
    const { data, content } = store.parseMd(await store.readText(into.file))
    const { brief } = foldSettings(data, content.trim(), plan.from, new Date().toISOString(), plan.skipSources)
    await store.writeFileAtomic(into.file, store.stringifyMd(`\n${brief ? brief + "\n" : ""}`, data))
    if (beforeTrash) await beforeTrash()
    // Last: <from> leaves, whole. The locks held in its folder went with it.
    const { trash } = await store.deleteWorkstream(fromId)
    const gone = path.join(store.TRASH_DIR, trash)
    await unlockTrashed(fromId)
    const out = { ...plan.summary, fingerprint: plan.fingerprint, applied: true, trash }
    try { out.late = await carryLate(gone, fromId, into, plan, wrote) } catch (e) { out.lateError = e.message }
    return out
  }).catch(async (e) => {
    if (!touched) throw e
    // Whether <from> is still there decides what to do next, so look rather than assume.
    const still = await fs.access(from.file).then(() => true, () => false)
    const name = still ? null : await unlockTrashed(fromId).catch(() => null)
    e.message = still
      ? `The merge stopped partway: ${e.message}\n${fromId} is still in place and nothing is lost. Run the same merge again: it adds only what is missing.`
      : `The merge stopped at its last step: ${e.message}\n${fromId}'s records are in ${intoId} and ${fromId} is in the trash, but moving it there did not finish cleanly. If something is missing: ws trash restore ${name || "<name from ws trash>"}, then run the same merge again.`
    throw e
  })
  try { await store.syncMirror(intoId) } catch {} // best effort, as after any item change
  return result
}

// ------------------------------------------------------------------ one item

// `ws item move <id> <ITEM> <to>`: one item, open or closed, to another workstream, for an
// item recorded under the wrong one. It gets a new ID in <to>'s prefix and keeps its text,
// who it waits on, the day it was added and its notes, plus a "from:" line, so the old ID
// still finds it (ws find) and a later merge of the two workstreams knows it already moved.
// An open item <to> already has with the same text is kept once, as in a merge.
// In <from> the item stays as a closed line that says where it went ("moved: <to> <NEW-ID>").
// It is not deleted: with sync, a line one machine deletes comes back from another that
// still has it, while a closed one stays closed everywhere. A later merge of the two
// workstreams reads that line and leaves the moved item as it is (see planItems).
// <to> is written first, so a move stopped halfway leaves the item open in both, and running
// it again finishes it without adding a second copy.
export async function moveItem(fromId, itemId, toId, { acrossShares = false } = {}) {
  store.assertId(fromId); store.assertId(toId)
  if (fromId === toId) throw new Error(`${itemId} is already in ${toId}`)
  const from = await store.getWorkstream(fromId, { logs: false }), into = await store.getWorkstream(toId, { logs: false })
  if (into.status === "archived") throw new Error(`${toId} is archived; unarchive it first (ws unarchive ${toId})`)
  const shareName = (id) => store.shareOf(id)?.name || null
  const where = (id) => (shareName(id) ? `the "${shareName(id)}" share` : "the main data folder")
  if (shareName(fromId) !== shareName(toId) && !acrossShares) {
    throw new Error(`${fromId} is in ${where(fromId)} and ${toId} in ${where(toId)}, which sync to different places: moving the item would put it in front of whoever ${where(toId)} syncs to. If that is what you want, run it in a terminal with --across-shares.`)
  }
  const result = await withLocks([path.join(from.dir, "open.md"), path.join(into.dir, "open.md")], async () => {
    const src = await store.readOpen(fromId), dst = await store.readOpen(toId)
    for (const [w, st] of [[from, src], [into, dst]]) {
      if (st.unparsed.length) throw new Error(`${store.tildify(path.join(w.dir, "open.md"))} has item lines ws can't read; fix them by hand:\n  ${st.unparsed.slice(0, 3).join("\n  ")}`)
    }
    const item = src.items.find((i) => i.id.toUpperCase() === String(itemId).toUpperCase())
    if (!item) throw store.conflict(`${itemId} not found in ${fromId}`)
    const gone = movedTo(item)
    if (gone) throw store.conflict(`${item.id} was already moved to ${gone[1]}, as ${gone[2]}`)
    const plan = planItems(from, into.prefix, { items: [item], notes: [] }, dst)
    const newId = plan.map.get(key(item.id))
    await store.writeFileAtomic(path.join(into.dir, "open.md"), store.renderOpen({ ...plan.state, notes: dst.notes }, into.title))
    const wasDone = item.done
    item.extra = [...(item.extra || []), `moved: ${toId} ${newId}`]
    if (!item.done) { item.done = true; item.closed = `${store.today()}, moved to ${toId} as ${newId}`; item.mark = null }
    await store.writeFileAtomic(path.join(from.dir, "open.md"), store.renderOpen(src, from.title))
    return { from: { ws: fromId, id: item.id }, to: { ws: toId, id: newId }, text: item.text, done: wasDone, joined: plan.dupes.length > 0, alike: plan.alike[0] || null, unmarked: plan.unmarked.length > 0, status: into.status }
  })
  for (const id of [fromId, toId]) { try { await store.syncMirror(id) } catch {} } // best effort, as after any item change
  return result
}
