// Who open items are waiting on, across workstreams: `ws waiting`, the ws_waiting MCP tool
// and the board's Waiting tab all read through here, so they agree on what a name is.
import * as store from "./store.mjs"

// "Dana / Lee", "Dana (go-ahead)", "Ops team: go/no-go on the list" → the people named. Notes
// in brackets and after a colon say what is awaited, not who, so they go first.
export function waitingNames(waiting) {
  return String(waiting || "")
    .replace(/\([^)]*\)/g, " ")
    .split(":")[0]
    .split(/\s*(?:\/|,|;|&|\+|\band\b|\bor\b)\s*/i)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean)
}

const firstWord = (name) => name.split(" ")[0].replace(/['’]s$/i, "")
const lower = (s) => s.toLowerCase()

// Does this name mean the person whose data this is? Their configured name(s) as the leading
// word(s) ("Dana", "Dana to confirm"), or the words an agent uses for them ("user", "me").
export function isMe(name, me = store.LOCAL.me) {
  const n = lower(name)
  if (store.ME_WORDS.includes(n)) return true
  return me.some((m) => n === lower(m) || n.startsWith(lower(m) + " ") || lower(firstWord(name)) === lower(m))
}

// Open items that are waiting on someone, grouped by person, most items first (you first).
//   who   only people whose name starts with this (whole words, any case)
//   me    only items waiting on you
//   all   include parked workstreams (done and archived never)
// An item waiting on two people is listed under both.
export async function waitingItems({ who, me = false, all = false, broken } = {}) {
  const names = store.LOCAL.me
  const meLabel = names[0] || "you"
  const list = (await store.listWorkstreams({ broken, logs: false })).filter((w) => ["active", "waiting", ...(all ? ["parked"] : [])].includes(w.status))
  const rows = []
  for (const w of list) {
    for (const i of (await store.readOpen(w.id)).items) {
      if (!store.isLive(i) || !i.waiting) continue // closed means closed, and nobody has agreed to an idea yet
      for (const name of waitingNames(i.waiting)) {
        rows.push({ name, mine: isMe(name, names), ws: w.id, wsTitle: w.title, id: i.id, text: i.text, title: store.itemTitle(i), waiting: i.waiting, added: i.added || null })
      }
    }
  }
  // "Lee to confirm" files under "Lee" when someone is waiting on plain "Lee" too.
  const singles = new Map(rows.filter((r) => !r.mine && !r.name.includes(" ")).map((r) => [lower(r.name), r.name]))
  const groups = new Map()
  for (const r of rows) {
    const label = r.mine ? meLabel : singles.get(lower(firstWord(r.name))) || r.name
    const key = r.mine ? "\0me" : lower(label)
    if (!groups.has(key)) groups.set(key, { name: label, me: r.mine, items: [] })
    const g = groups.get(key)
    if (!g.items.some((x) => x.ws === r.ws && x.id === r.id)) g.items.push({ ws: r.ws, wsTitle: r.wsTitle, id: r.id, text: r.text, title: r.title, waiting: r.waiting, added: r.added })
  }
  let out = [...groups.values()]
  if (me) out = out.filter((g) => g.me)
  if (who) {
    const q = lower(String(who).trim())
    out = out.filter((g) => lower(g.name) === q || lower(g.name).startsWith(q + " ") || (g.me && (names.some((m) => lower(m) === q) || store.ME_WORDS.includes(q))))
  }
  // Oldest first inside a group (undated last: nothing says how old they are).
  for (const g of out) g.items.sort((a, b) => String(a.added || "9999").localeCompare(String(b.added || "9999")))
  return out.sort((a, b) => b.me - a.me || b.items.length - a.items.length || a.name.localeCompare(b.name))
}

// Items carrying one mark (next or idea), workstream by workstream. Parked workstreams are left
// out unless asked for: something put aside isn't next.
export async function markedItems(mark, { ws, all = false, broken } = {}) {
  const list = (await store.listWorkstreams({ broken, logs: false })).filter((w) => (ws ? w.id === ws : ["active", "waiting", ...(all ? ["parked"] : [])].includes(w.status)))
  if (ws && !list.length) throw new Error(`No workstream "${ws}"`)
  const out = []
  for (const w of list) {
    for (const i of (await store.readOpen(w.id)).items) {
      if (!i.done && i.mark === mark) out.push({ ws: w.id, wsTitle: w.title, group: w.group || "", id: i.id, text: i.text, title: store.itemTitle(i), more: store.itemMore(i), waiting: i.waiting, added: i.added || null })
    }
  }
  return out
}

// "12d" from an added date; "" when the item has none.
export function ageOf(added, now = Date.now()) {
  const t = Date.parse(`${added}T00:00:00`)
  if (!added || Number.isNaN(t)) return ""
  const d = Math.max(0, Math.floor((now - t) / 864e5))
  return d === 0 ? "today" : `${d}d`
}
