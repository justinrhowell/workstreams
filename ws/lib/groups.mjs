// Groups: a workstream's optional `group` (WORKSTREAM.md front matter) puts it under a
// heading in `ws ls` and behind a filter on the board. A group exists while at least one
// workstream names it; there is no second list to keep in step.
//
// Names match without regard to case ("Clients" and "clients" are one group), because the
// field was free text before these commands existed. A group is shown with the spelling most
// of its workstreams use, and new members take that spelling.
import * as store from "./store.mjs"

export const MAX_GROUP = 40
export const groupKey = (name) => store.oneLine(name).toLowerCase()

// A name a person typed: one line, not empty, short enough for a heading, and not something
// a shell would read as an option.
export function cleanGroup(name) {
  const g = store.oneLine(name)
  if (!g) throw new Error("group name is empty")
  if (g.length > MAX_GROUP) throw new Error(`group name is too long (over ${MAX_GROUP} characters)`)
  if (g.startsWith("-")) throw new Error(`group name can't start with "-"`)
  return g
}

// The groups among these workstreams, by name, so a group keeps its place from one listing to
// the next; workstreams without a group come last under the name "". Inside a group the
// order of the list given is kept (listWorkstreams sorts by latest session).
// Each: { name, key, workstreams }.
export function groupsOf(list) {
  const by = new Map()
  for (const w of list) {
    const key = groupKey(w.group)
    if (!by.has(key)) by.set(key, { key, workstreams: [], spellings: new Map() })
    const g = by.get(key)
    g.workstreams.push(w)
    const s = store.oneLine(w.group)
    g.spellings.set(s, (g.spellings.get(s) || 0) + 1)
  }
  const out = []
  for (const g of by.values()) {
    // The spelling most members use; on a tie the one that sorts first ("Clients" before
    // "clients"), so the name doesn't change with which workstream was touched last.
    const name = [...g.spellings].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0][0]
    out.push({ name, key: g.key, workstreams: g.workstreams })
  }
  return [...out.filter((g) => g.key).sort((a, b) => a.key.localeCompare(b.key)), ...out.filter((g) => !g.key)]
}

// The spelling to store for a name: the group's current one when it exists (whatever it
// looks like: the field was free text once), else the name as typed, checked.
export function canonicalGroup(name, list) {
  const existing = groupKey(name) && groupsOf(list).find((x) => x.key === groupKey(name))
  return existing ? existing.name : cleanGroup(name)
}

// Put workstreams in a group (an empty name takes them out of theirs). Every id is checked
// before anything is written, so a typo in a list changes nothing.
export async function setGroup(ids, name) {
  ids = [...new Set(ids)]
  if (!ids.length) throw new Error("no workstream named")
  const list = await store.listWorkstreams({ logs: false })
  const missing = ids.filter((id) => !list.some((w) => w.id === id))
  if (missing.length) throw new Error(`No workstream "${missing[0]}"${missing.length > 1 ? ` (nor ${missing.slice(1).join(", ")})` : ""}; nothing was changed`)
  const group = store.oneLine(name) ? canonicalGroup(name, list) : ""
  const changed = [], unchanged = []
  for (const id of ids) {
    const w = list.find((x) => x.id === id)
    if (store.oneLine(w.group) === group) { unchanged.push(id); continue }
    await store.updateWorkstream(id, (data) => { if (group) data.group = group; else delete data.group })
    changed.push(id)
  }
  return { group, changed, unchanged }
}

// Rename a group. Renaming onto another group's name joins the two, and renaming a group to
// its own name in another case gives every member that spelling: in each case the new name
// is stored exactly as typed.
export async function renameGroup(from, to) {
  const name = cleanGroup(to)
  // Only the new name is checked: an old one typed by hand may be longer than a new one can be.
  const fromKey = groupKey(from), toKey = groupKey(name)
  if (!fromKey) throw new Error("group name is empty")
  const list = await store.listWorkstreams({ logs: false })
  if (!list.some((w) => groupKey(w.group) === fromKey)) throw new Error(`No group "${store.oneLine(from)}" (see \`ws groups\`)`)
  const changed = []
  for (const w of list) {
    const mine = (g) => [fromKey, toKey].includes(groupKey(g)) && store.oneLine(g) !== name
    if (!mine(w.group)) continue
    // Looked at again under the lock: one moved to another group since the list was read stays there.
    let did = false
    await store.updateWorkstream(w.id, (data) => { if (mine(data.group)) { data.group = name; did = true } })
    if (did) changed.push(w.id)
  }
  return { group: name, changed, joined: fromKey !== toKey && list.some((w) => groupKey(w.group) === toKey) }
}

// One row per group for `ws groups`: how many workstreams in each status, their open items
// and the latest session. Archived workstreams are counted only when asked for.
export async function groupSummary(list, { all = false } = {}) {
  const rows = []
  for (const g of groupsOf(list.filter((w) => all || w.status !== "archived"))) {
    const counts = {}
    let open = 0
    for (const w of g.workstreams) {
      counts[w.status] = (counts[w.status] || 0) + 1
      if (["active", "waiting"].includes(w.status)) open += (await store.readOpen(w.id)).items.filter((i) => !i.done).length
    }
    rows.push({ name: g.name, total: g.workstreams.length, counts, open, lastActivity: Math.max(...g.workstreams.map((w) => w.lastActivity)), ids: g.workstreams.map((w) => w.id) })
  }
  return rows
}
