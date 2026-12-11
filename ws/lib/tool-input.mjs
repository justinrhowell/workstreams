// Agents often call a ws tool before they have read its schema, and then guess the field
// names: `workstream` for `id`, `item` for `items`, `text` for a log's `summary`. The server
// would refuse those calls although what they mean is plain. This puts the right names in
// before the schema is checked. The published schemas stay as they are, so a client that does
// read them sees one name per field. A field that was given under its own name is never
// changed, and a call that stays unclear is left for the schema to refuse.
const ITEM_ID = /^[A-Z][A-Z0-9]*-\d+$/ // workstream ids are lowercase, so the two can't be confused
const ID_NAMES = ["workstream", "workstream_id", "ws", "name", "slug"]

// Tools whose `id` is a workstream (ws_find has its own `ws`, the library tools their own `name`).
const TAKES_ID = new Set(["ws_show", "ws_next", "ws_compose", "ws_item_add", "ws_item_close", "ws_item_edit", "ws_item_mark", "ws_item_move", "ws_decide", "ws_log", "ws_set_status", "ws_review", "ws_review_act"])
const TAKES_ITEMS = new Set(["ws_show", "ws_item_close", "ws_item_mark"])
const TAKES_ITEM = new Set(["ws_item_edit", "ws_item_move"])
const OTHER_NAMES = {
  ws_log: { summary: ["text", "note", "message"] },
  ws_decide: { text: ["decision"] },
  ws_item_add: { text: ["item", "title"] },
}

const isText = (v) => typeof v === "string" && v.trim() !== ""

// "BA-3", "BA-3, BA-4" or a JSON list in a string → a list of IDs.
function idList(v) {
  if (!isText(v)) return v
  if (/^\s*\[/.test(v)) { try { const a = JSON.parse(v); if (Array.isArray(a)) return a } catch {} }
  return v.split(/[\s,]+/).filter(Boolean)
}

export function fixToolInput(name, input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input
  const a = { ...input }
  const take = (to, names) => {
    const from = a[to] === undefined && names.find((n) => isText(a[n]))
    if (from) { a[to] = a[from]; delete a[from] }
  }
  if (TAKES_ID.has(name)) {
    // { workstream: "acme-site", id: "AS-4" }: `id` holds the item.
    const other = ID_NAMES.find((n) => isText(a[n]))
    if (other && isText(a.id) && ITEM_ID.test(a.id) && a.item === undefined && a.items === undefined) { a.item = a.id; delete a.id }
    take("id", ID_NAMES)
  }
  if (TAKES_ITEMS.has(name)) { take("items", ["item"]); a.items = idList(a.items); if (a.items === undefined) delete a.items }
  if (TAKES_ITEM.has(name) && a.item === undefined) {
    const list = idList(a.items)
    if (Array.isArray(list) && list.length === 1) { a.item = list[0]; delete a.items }
  }
  // An item's ID is never the text of a new one: that call meant another tool, so let it fail.
  const newItemId = name === "ws_item_add" && [a.item, a.title].some((v) => isText(v) && idList(v).every((x) => typeof x === "string" && ITEM_ID.test(x.toUpperCase())))
  if (!newItemId) for (const [to, names] of Object.entries(OTHER_NAMES[name] || {})) take(to, names)
  if (name === "ws_decide" && isText(a.rejected)) a.rejected = [a.rejected]
  if (isText(a.tool) && /^(claude|codex|gemini)[- _](code|cli)$/i.test(a.tool)) a.tool = a.tool.toLowerCase().split(/[- _]/)[0]
  return a
}
