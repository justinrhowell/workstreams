// Server-side bridge to ws/lib. The board reads and writes only through these
// functions so the open.md lock, ID allocation and mirror sync always apply.
import * as store from "@/ws/lib/store.mjs"
import * as capture from "@/ws/lib/capture.mjs"
import * as summarize from "@/ws/lib/summarize.mjs"
import { compose } from "@/ws/lib/compose.mjs"
import { search } from "@/ws/lib/search.mjs"
import { waitingItems, waitingNames, isMe } from "@/ws/lib/waiting.mjs"
import { groupsOf, setGroup } from "@/ws/lib/groups.mjs"
import * as libraryModule from "@/ws/lib/library.mjs"

export const STALE_DAYS = 7

export type Item = { id: string; done: boolean; text: string; waiting: string | null; closed: string | null; added: string | null; mark: "next" | "idea" | null }
// An item as the panel shows it: its title, the whole text when that is longer, and its notes.
export type ItemView = Item & { title: string; notes: { date: string; text: string }[] }
const itemView = (i: Item): ItemView => ({ ...i, title: store.itemTitle(i), notes: store.notesOf(i) })
export type NextItem = { ws: string; wsTitle: string; group: string; id: string; title: string; waiting: string | null }

const day = (v: unknown) => String(v ?? "").slice(0, 10)

export async function boardData() {
  const broken: { id: string; error: string }[] = []
  const [list, proposals, inbox, queue] = await Promise.all([
    store.listWorkstreams({ broken }),
    summarize.listProposals(undefined, { broken }),
    capture.listInbox({ broken, recent: true }),
    summarize.listQueue(),
  ])
  // One spelling per group ("Clients" and "clients" are one group): every card carries the
  // group's own name, and the filter above the columns lists each group once.
  const sections = groupsOf(list) as { name: string; key: string; workstreams: any[] }[]
  const groupName = new Map<string, string>()
  for (const g of sections) for (const w of g.workstreams) groupName.set(w.id, g.name)
  const next: NextItem[] = [] // marked next, across live workstreams
  const workstreams = await Promise.all(
    list.map(async (w: any) => {
      const items: Item[] = (await store.readOpen(w.id)).items
      const open = items.filter(store.isLive)
      if (["active", "waiting"].includes(w.status)) {
        for (const i of open) if (i.mark === "next") next.push({ ws: w.id, wsTitle: w.title, group: groupName.get(w.id) || "", id: i.id, title: store.itemTitle(i), waiting: i.waiting })
      }
      const lastReal = [...w.logs].reverse().find((l: any) => l.summary && !/^\(auto\)/.test(l.summary))
      return {
        id: w.id as string,
        title: w.title as string,
        group: groupName.get(w.id) || "",
        status: w.status as string,
        waiting_on: (w.waiting_on as string) || "",
        cwd: w.cwd ? store.tildify(w.cwd) : "",
        lastActivity: w.lastActivity as number,
        sessions: w.logs.length as number,
        open: open.length,
        waitingItems: open.filter((i) => i.waiting).length,
        // Open items waiting on the person whose board this is (counted for live workstreams only).
        waitingOnMe: ["active", "waiting"].includes(w.status) ? open.filter((i) => i.waiting && waitingNames(i.waiting).some((n: string) => isMe(n))).length : 0,
        proposals: proposals.filter((p: any) => p.ws === w.id).length,
        lastSummary: lastReal ? { day: day(lastReal.ended), tool: lastReal.tool || "", text: String(lastReal.summary).split("\n")[0] } : null,
      }
    }),
  )
  const trash = await store.listTrash()
  const waitingOnMe = workstreams.reduce((n, w) => n + w.waitingOnMe, 0)
  const groups = sections.filter((g) => g.key).map((g) => g.name)
  next.sort((a, b) => a.ws.localeCompare(b.ws) || a.id.localeCompare(b.id, undefined, { numeric: true }))
  return { workstreams, next, groups, counts: { inbox: inbox.length, review: proposals.length, queued: queue.length, trash: trash.length, waitingOnMe }, root: store.tildify(store.ROOT), staleDays: STALE_DAYS, broken }
}

export type Board = Awaited<ReturnType<typeof boardData>>

async function tryCompose(id: string, tool: string) {
  try {
    return { text: (await compose(id, { tool })).text as string, error: null }
  } catch (e) {
    return { text: "", error: e instanceof Error ? e.message : String(e) }
  }
}

export async function detailData(id: string) {
  const w: any = await store.getWorkstream(id)
  const items: Item[] = (await store.readOpen(id)).items
  const decisions = ((await store.readDecisions(id)).decisions as any[]).filter((d) => d.active).map((d) => ({
    id: d.id as string, text: d.text as string, why: (d.why || "") as string, rejected: (d.rejected || "") as string, date: (d.date || "") as string,
  }))
  const [claude, codex, gemini, proposals] = await Promise.all([tryCompose(id, "claude"), tryCompose(id, "codex"), tryCompose(id, "gemini"), summarize.listProposals(id)])
  return {
    id,
    title: w.title as string,
    group: (w.group as string) || "",
    status: w.status as string,
    waiting_on: (w.waiting_on as string) || "",
    cwd: w.cwd ? store.tildify(w.cwd) : "",
    // The tool `ws go <id>` launches without a flag.
    tool: (["claude", "codex", "gemini"].includes(w.tool) ? w.tool : "claude") as "claude" | "codex" | "gemini",
    brief: w.brief as string,
    procedure: (w.procedure as string) || null,
    mirror: w.data.mirror ? String(w.data.mirror) : null,
    sources: (w.sources as any[]).map((s) => ({ path: store.tildify(s.path) as string, role: (s.role || "") as string, section: (s.section || "") as string })),
    // Marked next first, as in the resume prompt.
    open: [...items.filter((i) => store.isLive(i) && i.mark === "next"), ...items.filter((i) => store.isLive(i) && i.mark !== "next")].map(itemView),
    ideas: items.filter(store.isIdea).map(itemView),
    decisions,
    closed: items.filter((i) => i.done).slice(-10).reverse().map(itemView),
    logs: ([...w.logs] as any[]).reverse().slice(0, 25).map((l) => ({
      day: day(l.ended), tool: l.tool || "", title: l.title || "", summary: String(store.lapsedSummary(l) || l.summary || ""), source: l.source || "", unreviewed: !!store.lapsedSummary(l),
      session: (l.session || "") as string, closed: (l.closed || []) as string[], added: (l.added || []) as string[], files: (l.files_touched || []).length as number,
    })),
    proposals: proposals.map(proposalView),
    prompt: { claude, codex, gemini },
    lastActivity: w.lastActivity as number,
  }
}

export type Detail = Awaited<ReturnType<typeof detailData>>

function proposalView(p: any) {
  // A close whose own reason says the work wasn't done is shown with the unverified ones.
  const seen = summarize.reviewCloses(p)
  return {
    ws: p.ws as string, session: p.session as string, tool: p.tool as string, created: day(p.created), model: p.model as string, summary: p.summary as string,
    // `item`: the item's text when the draft was made (older drafts don't have it).
    close: seen.close as { id: string; item?: string; evidence: string }[], add: (p.add || []) as { text: string; waiting: string | null }[],
    unverified: seen.unverified as { id: string; item?: string; evidence: string; failed: string }[],
    decide: (p.decide || []) as { text: string; why: string | null; rejected: string[]; quote: string; unverified?: string }[],
    // The summarizer judged the session isn't this workstream's work (it was filed here by its folder).
    offTopic: p.off_topic === true,
    // What `ws refile` takes: unlike the first characters of the id, the tag is unique for Codex sessions too.
    tag: store.sessionTag(p.session) as string,
    // Sent back with accept/reject: the server refuses if the draft on disk is no longer this one.
    fingerprint: summarize.proposalFingerprint(p) as string,
  }
}

export async function reviewData() {
  return (await summarize.listProposals()).map(proposalView)
}

export type SearchHit = {
  kind: "workstream" | "item" | "decision" | "log" | "inbox"
  ws: string | null; wsTitle: string | null; wsStatus: string | null
  id: string; state: string; mark?: "next" | "idea" | null; unreviewed?: boolean; text: string; snippet: string | null; date: string | null
  waiting?: string | null; superseded_by?: string | null; tool?: string
}

export async function searchData(req: Request) {
  const url = new URL(req.url)
  const q = (url.searchParams.get("q") || "").slice(0, 200)
  if (!q.trim()) return { query: "", total: 0, results: [] as SearchHit[], workstreams: [] as string[] }
  const r = await search(q, { current: url.searchParams.get("current") === "1", limit: 50 })
  return { query: r.query as string, total: r.total as number, results: r.results as SearchHit[], workstreams: r.workstreams as string[] }
}

export type SearchResult = Awaited<ReturnType<typeof searchData>>

// Open items that wait on someone, by person (you first). Closed items are never listed.
export async function waitingData() {
  const groups = (await waitingItems()) as { name: string; me: boolean; items: { ws: string; wsTitle: string; id: string; text: string; title: string; waiting: string; added: string | null }[] }[]
  return { groups, meSet: store.LOCAL.me.length > 0, config: store.tildify(`${store.ROOT}/config.json`) as string }
}

export type Waiting = Awaited<ReturnType<typeof waitingData>>

export async function inboxData() {
  return (await capture.listInbox({ recent: true })).map((r: any) => ({
    session: r.session as string, tool: r.tool as string, title: r.title || "", cwd: r.cwd || "", day: day(r.ended),
    turns: r.user_turns ?? null, files: (r.files_touched || []).length, suggestions: r.suggestions || [],
  }))
}

// ---------------------------------------------------------------- mutations
// Request bodies are checked here: ws/lib coerces values with String(), so a status
// outside the columns would hide a workstream from every view, and an object for
// waiting_on would be stored as YAML and break rendering.

const BOARD_STATUSES = ["active", "waiting", "parked", "done"] // archived: use archive/unarchive
const MAX_TEXT = 4000

function text(v: unknown, what: string): string
function text(v: unknown, what: string, optional: true): string | undefined
function text(v: unknown, what: string, optional = false): string | undefined {
  if (v === undefined || v === null || v === "") {
    if (optional) return undefined
    throw new Error(`${what} is required`)
  }
  if (typeof v !== "string") throw new Error(`${what} must be text`)
  if (v.length > MAX_TEXT) throw new Error(`${what} is too long (over ${MAX_TEXT} characters)`)
  return v
}

export async function workstreamAction(id: string, body: any) {
  switch (body?.action) {
    case "add":
      return store.addItem(id, text(body.text, "item text").trim(), { waiting: text(body.waiting, "waiting", true) })
    case "close":
      return store.closeItem(id, text(body.item, "item"), { note: text(body.note, "note", true) || "closed on the board" })
    case "edit":
      return store.editItem(id, text(body.item, "item"), {
        text: text(body.text, "item text", true),
        // null or "" clears who the item is waiting on; leaving it out keeps it
        waiting: body.waiting === null || body.waiting === "" ? null : text(body.waiting, "waiting", true),
        note: text(body.note, "note", true),
      })
    case "mark": {
      if (body.mark !== null && !store.MARKS.includes(body.mark)) throw new Error(`mark must be ${store.MARKS.join(", ")} or null`)
      return store.markItems(id, [text(body.item, "item")], body.mark)
    }
    case "status": {
      const patch: Record<string, string> = {}
      if (body.status !== undefined) {
        if (!BOARD_STATUSES.includes(body.status)) throw new Error(`status must be one of ${BOARD_STATUSES.join(", ")}`)
        patch.status = body.status
      }
      if (body.waiting_on !== undefined) patch.waiting_on = body.waiting_on === null ? "" : text(body.waiting_on, "waiting on", true) ?? ""
      if (!Object.keys(patch).length) throw new Error("nothing to change")
      await store.updateWorkstream(id, patch)
      // Marked done with items still open: they no longer list anywhere, so say so.
      return { note: patch.status ? store.openLeftNote(id, await store.openLeft(id)) : "" }
    }
    case "group": {
      // null or "" takes the workstream out of its group.
      const group = body.group === null || body.group === "" ? "" : text(body.group, "group")
      return setGroup([id], group)
    }
    case "log":
      return store.appendLog(id, { summary: text(body.summary, "summary").trim(), tool: "board" })
    case "archive": {
      const r = await store.archiveWorkstream(id)
      return { ...r, note: store.openLeftNote(id, r) }
    }
    case "unarchive":
      return store.unarchiveWorkstream(id)
    case "delete":
      return store.deleteWorkstream(id)
    default:
      throw new Error(`unknown action ${body?.action}`)
  }
}

export async function trashData() {
  return (await store.listTrash()) as { name: string; id: string; title: string; deleted_at: string }[]
}

export async function trashAction(body: any) {
  if (body?.action === "restore") return store.restoreWorkstream(text(body.name, "name"))
  throw new Error(`unknown action ${body?.action}`) // emptying the trash is CLI-only (ws trash empty --yes)
}

export async function inboxAction(body: any) {
  text(body?.session, "session")
  const rows = await capture.listInbox()
  const row = rows.find((r: any) => r.session === body?.session)
  if (!row) throw new Error("inbox row not found (already handled?)")
  if (body.action === "assign") return capture.assignInbox(row, text(body.id, "workstream"), text(body.summary, "summary", true))
  if (body.action === "ignore") return capture.ignoreInbox(row, { cwd: !!body.cwd })
  throw new Error(`unknown action ${body.action}`)
}

export async function reviewAction(body: any) {
  text(body?.ws, "workstream")
  text(body?.session, "session")
  const fingerprint = text(body?.fingerprint, "fingerprint")
  // The draft for a session is replaced when the session is summarized again, and an
  // interrupted accept can sit beside a newer draft for the same session: act only on the
  // one the reviewer was shown.
  const forSession = (await summarize.listProposals(body?.ws)).filter((x: any) => x.session === body?.session)
  if (!forSession.length) throw new Error("proposal not found (already handled?)")
  const p = forSession.find((x: any) => summarize.proposalFingerprint(x) === fingerprint)
  if (!p) throw new Error("This draft changed since the board showed it; review the new one")
  if (body.action === "accept") {
    const unverified = Array.isArray(body.unverified) ? body.unverified.map(String) : []
    const confirmDecisions = Array.isArray(body.confirmDecisions) ? body.confirmDecisions.map(Number) : []
    return summarize.acceptProposal(p, { close: body.close !== false, add: body.add !== false, summary: body.summary !== false, unverified, decide: body.decide !== false, confirmDecisions })
  }
  if (body.action === "reject") return summarize.rejectProposal(p, { fingerprint: body.fingerprint })
  throw new Error(`unknown action ${body.action}`)
}

// ------------------------------------------------------------------ prompt library
// ws/lib/library.mjs keeps saved prompts in a SQLite database on this machine. It never syncs,
// so a write here marks nothing dirty and starts no sync. Its option objects are typed from JS
// defaults, which TypeScript reads too narrowly; the shapes that leave here are typed below.
const library: any = libraryModule
export type ReleaseStatus = {
  approved: { version: number; hash: string; at: string; by: string | null; note: string } | null
  hash: string | null; changed: boolean | null; error: string | null
}
export type LibraryPrompt = {
  name: string; title: string; description: string; tags: string[]; tool: string | null; version: number
  token: string; vars: string[]; created: string; updated: string; archived: string | null; uses: number; last_used: string | null
  length: string; requires: string[]; includes: { name: string; version: number | null }[]; release: ReleaseStatus
  body?: string; excerpt?: string; latest?: number
  release_vars?: string[] // the approved release's {{vars}}, which a use fills in
}
export type Check = { requirement: string; kind: string; ok: boolean | null; detail: string }
export type LibraryRun = {
  id: number; name: string; version: number; hash: string; model: string | null; at: string
  inputs: { name: string; chars: number; sha256: string }[]; vars: Record<string, string>
  output?: string; excerpt?: string; finish: string | null; checks: Check[]; rating: number | null; note: string | null
}
export type LibraryDetail = {
  history: {
    name: string; version: number; uses: number; release: ReleaseStatus
    versions: { version: number; at: string; title: string; changed: string[]; chars: number; approved: boolean }[]
    releases: { version: number; hash: string; at: string; by: string | null; note: string }[]
    recent_uses: { id: number; at: string; via: string; workstream: string | null; tool: string | null; version: number; hash: string | null; rating: number | null; note: string | null }[]
  }
  runs: LibraryRun[]
  feedback: { versions: { version: number; ratings: number; average: number }[]; items: { kind: string; id: number; version: number; rating: number | null; note: string | null; at: string }[] }
  model: boolean
}
export type LibraryCompare = {
  kind: "versions" | "runs"; a: string | LibraryRun; b: string | LibraryRun
  fields?: { field: string; a: unknown; b: unknown }[]; lines: { op: " " | "-" | "+"; line: string }[]
}

export async function libraryData(q: string, tag: string, archived = false) {
  const query = q.trim().slice(0, 200)
  const t = tag.trim() || undefined
  const prompts = (query ? await library.findPrompts(query, { tag: t, archived }) : await library.listPrompts({ tag: t, archived })) as LibraryPrompt[]
  return { prompts, tags: (await library.listTags({ archived })) as { tag: string; count: number }[], db: store.tildify(library.DB_FILE) as string }
}

export type Library = Awaited<ReturnType<typeof libraryData>>

export async function libraryPrompt(name: string) {
  const p = (await library.getPrompt(text(name, "name"))) as LibraryPrompt
  if (p.release.approved) p.release_vars = (await library.resolvePrompt(p.name)).prompt.vars as string[]
  return p
}

// Versions, releases, uses, test runs and ratings of one prompt, for its panel.
export async function libraryDetail(name: string) {
  const n = text(name, "name")
  const [history, runs, feedback] = await Promise.all([library.promptHistory(n), library.listRuns(n, { limit: 30 }), library.promptFeedback(n)])
  return { history, runs, feedback, model: !!(await summarize.llmConfig()) } as LibraryDetail
}

export async function libraryRun(id: string) {
  if (!/^\d+$/.test(id)) throw new Error("run must be a number")
  return (await library.getRun(Number(id))) as LibraryRun
}

export async function libraryCompare(a: string, b: string) {
  return (await library.comparePrompts(text(a, "a"), text(b, "b"))) as LibraryCompare
}

export async function libraryAction(body: any) {
  const name = text(body?.name, "name")
  if (body.action === "save") {
    const fields = {
      name,
      title: typeof body.title === "string" ? body.title : undefined,
      description: typeof body.description === "string" ? body.description : undefined,
      body: typeof body.body === "string" ? body.body : undefined,
      tags: Array.isArray(body.tags) || typeof body.tags === "string" ? body.tags : undefined,
      tool: typeof body.tool === "string" ? body.tool : undefined,
      length: typeof body.length === "string" ? body.length : undefined,
      requires: Array.isArray(body.requires) ? body.requires.map(String) : typeof body.requires === "string" ? body.requires : undefined,
    }
    // A new prompt says so; a change names the version it was based on, so an edit made
    // meanwhile (from the CLI or an agent) is never overwritten unseen.
    if (body.create === true) return library.savePrompt(fields, { create: true })
    if (typeof body.token !== "string" && !Number.isInteger(body.version)) throw new Error("token (or version) is required to change a prompt")
    return library.savePrompt(fields, { create: false, expectVersion: typeof body.token === "string" ? body.token : body.version })
  }
  if (body.action === "use") {
    const vars = Object.create(null)
    for (const [k, v] of Object.entries(body.vars && typeof body.vars === "object" ? body.vars : {})) vars[k] = String(v)
    // A use gets the approved release (what the panel says Copy gives), or the draft when asked.
    const r = await library.renderPrompt(name, vars, { draft: body.draft === true })
    await library.recordUse(r.prompt.name, { via: "board", version: r.prompt.version, id: r.prompt.id, created: r.prompt.created, hash: r.hash })
    return { text: r.text as string, version: r.prompt.version as number, note: library.servedNote(r) as string }
  }
  if (body.action === "approve") {
    // The version the panel shows, named by its token, so what is approved is what was read.
    if (typeof body.token !== "string") throw new Error("token is required to approve")
    const note = typeof body.note === "string" ? body.note : ""
    // The hash the panel showed: if an included prompt changed since, the approval is refused.
    if (typeof body.hash !== "string") throw new Error("hash is required to approve (the draft hash the panel shows)")
    const expectHash = body.hash
    return library.approvePrompt(name, { expectVersion: body.token, expectHash, note }) as Promise<{ version: number; hash: string; changed: boolean; unapproved_includes: string[] }>
  }
  if (body.action === "test") {
    const vars = Object.create(null)
    for (const [k, v] of Object.entries(body.vars && typeof body.vars === "object" ? body.vars : {})) vars[k] = String(v)
    const inputs = (Array.isArray(body.inputs) ? body.inputs : [])
      .filter((i: any) => i && typeof i.text === "string" && i.text.trim())
      .map((i: any, n: number) => ({ name: typeof i.name === "string" && i.name.trim() ? i.name : `source ${n + 1}`, text: i.text }))
    return library.testPrompt(name, { vars, inputs, release: body.release === true }) as Promise<LibraryRun>
  }
  if (body.action === "rate") {
    const id = (v: unknown) => (Number.isInteger(v) ? (v as number) : undefined)
    return library.ratePrompt(name, body.rating, { note: typeof body.note === "string" ? body.note : undefined, run: id(body.run), use: id(body.use) })
  }
  if (body.action === "archive") return library.archivePrompt(name, true)
  if (body.action === "restore") return library.archivePrompt(name, false)
  throw new Error(`unknown action ${body.action}`)
}
