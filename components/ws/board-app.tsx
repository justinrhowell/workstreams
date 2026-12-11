"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { api, ago, isStale, type Board, type SearchResult, type TrashRow, type Workstream } from "./api"
import { SearchResults } from "./search-results"
import { WorkstreamSheet } from "./workstream-sheet"
import { InboxList } from "./inbox-list"
import { ReviewList } from "./review-list"
import { WaitingList } from "./waiting-list"
import { LibraryList } from "./library-list"
import { LoadError, errorText } from "./load-error"

const COLUMNS: { status: string; label: string; hint: string }[] = [
  { status: "active", label: "Active", hint: "next move is yours" },
  { status: "waiting", label: "Waiting", hint: "on someone else" },
  { status: "parked", label: "Parked", hint: "paused" },
  { status: "done", label: "Done", hint: "" },
]

export function BoardApp() {
  const [board, setBoard] = useState<Board | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  // When the board data was last read successfully. The inbox and review lists reload when it
  // changes, so they stay in step with the tab counts.
  const [loadedAt, setLoadedAt] = useState(0)
  const [showArchived, setShowArchived] = useState(false)
  const [trash, setTrash] = useState<TrashRow[]>([])
  const [tab, setTab] = useState("board")
  // Which group the columns show: null is every workstream, "" the ones without a group.
  const [groupFilter, setGroupFilter] = useState<string | null>(null)
  // Only the workstreams that have gone quiet (no session in `staleDays`).
  const [staleOnly, setStaleOnly] = useState(false)
  const [query, setQuery] = useState("")
  const [found, setFound] = useState<SearchResult | null>(null)
  const [searchError, setSearchError] = useState<string | null>(null)
  const searchBox = useRef<HTMLInputElement | null>(null)
  // Where focus was when a workstream was opened, so closing the panel puts it back there.
  const opener = useRef<HTMLElement | null>(null)
  const open = useCallback((id: string) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setSelected(id)
  }, [])

  const refresh = useCallback(async () => {
    try {
      const b = await api.board()
      setBoard(b)
      setTrash(b.counts.trash ? await api.trash() : [])
      setError(null)
      setLoadedAt(Date.now())
    } catch (e) {
      setError(errorText(e))
    }
  }, [])
  // Put focus back where the panel was opened from; if that element is gone (its row was
  // accepted or rejected meanwhile), fall back to the main region rather than <body>.
  const restoreFocus = useCallback(() => {
    const el = opener.current
    if (el?.isConnected) el.focus()
    else document.getElementById("main")?.focus()
  }, [])

  // Sessions end in other windows; keep the board current without a reload.
  // The first load runs from a timer too, so no state is set synchronously in the effect.
  useEffect(() => {
    const first = setTimeout(refresh, 0)
    const t = setInterval(refresh, 10_000)
    return () => { clearTimeout(first); clearInterval(t) }
  }, [refresh])

  // Search runs on the server (items, decisions and session logs aren't in the board data).
  // Debounced; a newer query aborts the older request. State is only set from the timer
  // or the response, never synchronously in the effect.
  useEffect(() => {
    const q = query.trim()
    const ctrl = new AbortController()
    const t = setTimeout(async () => {
      if (!q) { setFound(null); setSearchError(null); return }
      try {
        setFound(await api.search(q, ctrl.signal))
        setSearchError(null)
      } catch (e) {
        if (!ctrl.signal.aborted) setSearchError(e instanceof Error ? e.message : String(e))
      }
    }, q ? 200 : 0)
    return () => { clearTimeout(t); ctrl.abort() }
  }, [query])

  // "/" jumps to the search box from anywhere that isn't a text field.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return
      const el = e.target as HTMLElement | null
      if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return // a panel or dialog has focus
      e.preventDefault()
      // Focus now if the box is on screen; after switching tabs it mounts on the next tick.
      if (searchBox.current) searchBox.current.focus()
      else { setTab("board"); setTimeout(() => searchBox.current?.focus(), 0) }
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [])

  if (error && !board) return <div className="p-8"><LoadError what="workstreams" error={error} onRetry={refresh} /></div>
  if (!board) return <p role="status" className="p-8 text-sm text-muted-foreground">Loading…</p>

  // A result for an older query is ignored until the new one arrives.
  const searching = query.trim() !== "" && found?.query === query.trim() ? found : null
  const matched = searching ? new Set(searching.workstreams) : null
  const stale = board.workstreams.filter((w) => isStale(w, board.staleDays))
  const quiet = staleOnly && stale.length > 0 // nothing stale any more: the filter lets go
  const archived = board.workstreams.filter((w) => w.status === "archived")
  const columns = showArchived ? [...COLUMNS, { status: "archived", label: "Archived", hint: "hidden everywhere else" }] : COLUMNS
  // A group that was renamed or emptied since it was picked no longer filters anything, and
  // is forgotten, so the filter doesn't come back on its own if a group of that name is made later.
  if (groupFilter && !board.groups.includes(groupFilter)) setGroupFilter(null)
  const group = groupFilter && !board.groups.includes(groupFilter) ? null : groupFilter
  const nextItems = board.next.filter((i) => group === null || i.group === group)
  const inColumns = board.workstreams.filter((w) => columns.some((c) => c.status === w.status))
  const groupChips = [
    { value: null as string | null, label: "All", count: inColumns.length },
    ...board.groups.map((g) => ({ value: g as string | null, label: g, count: inColumns.filter((w) => w.group === g).length })),
    { value: "" as string | null, label: "No group", count: inColumns.filter((w) => !w.group).length },
  ]
  async function restore(name: string) {
    try {
      await api.trashAct({ action: "restore", name })
      toast.success("Restored")
      refresh()
    } catch (e) {
      toast.error(errorText(e))
    }
  }

  const TAB = "rounded-md px-2.5 py-1.5 text-sm font-normal text-muted-foreground data-[state=active]:bg-secondary data-[state=active]:font-medium data-[state=active]:text-foreground data-[state=active]:shadow-none"
  const count = (n: number, what = "") => (n ? <span className="ml-1.5 text-xs tabular-nums text-muted-foreground">{n}{what}</span> : null)
  const CHIP = "h-7 rounded-full px-2.5 text-xs font-normal"

  return (
    <Tabs value={tab} onValueChange={setTab}>
      {/* One row: what this is, where you are in it, and which data folder it reads. */}
      <header className="sticky top-0 z-20 border-b bg-background">
        <div className="flex min-h-12 flex-wrap items-center gap-x-5 gap-y-1 px-4 py-1.5 sm:px-6">
          <h1 className="text-sm font-semibold">ws<span className="sr-only"> workstreams</span></h1>
          <TabsList className="h-auto gap-0.5 bg-transparent p-0">
            <TabsTrigger value="board" className={TAB}>Board</TabsTrigger>
            <TabsTrigger value="inbox" className={TAB}>Inbox{count(board.counts.inbox)}</TabsTrigger>
            <TabsTrigger value="review" className={TAB}>Review{count(board.counts.review)}</TabsTrigger>
            <TabsTrigger value="waiting" className={TAB}>Waiting on{count(board.counts.waitingOnMe, " on you")}</TabsTrigger>
            <TabsTrigger value="library" className={TAB}>Library</TabsTrigger>
          </TabsList>
          <p className="ml-auto truncate text-xs text-muted-foreground" title="The data folder this board reads">
            {board.root}
            {board.counts.queued ? ` · ${board.counts.queued} summaries queued` : ""}
          </p>
        </div>
      </header>

      <div className="px-4 py-4 sm:px-6">
      {/* A failed background refresh doesn't hide the board; it says the data may be out of date. */}
      {error && (
        <div role="status" className="mb-4 flex flex-wrap items-center gap-3 rounded-md border border-amber-300 p-3 text-sm text-amber-800 dark:text-amber-300">
          <span className="min-w-0 flex-1">
            Couldn&apos;t refresh: {error}. Showing what was read at {new Date(loadedAt).toLocaleTimeString()}; retrying every 10 seconds.
          </span>
          <Button size="sm" variant="outline" onClick={refresh}>Retry now</Button>
        </div>
      )}

        <TabsContent value="board" className="mt-0">
          {/* Search, then the two ways to narrow the columns: one group, or only what has gone quiet. */}
          <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2">
            <div className="w-full sm:w-96">
              <label htmlFor="ws-search" className="sr-only">Search workstreams, items, decisions and sessions</label>
              <Input
                id="ws-search"
                ref={searchBox}
                type="search"
                className="h-8"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Escape" && query) { e.preventDefault(); setQuery("") } }}
                placeholder="Search items, decisions, sessions…  ( / )"
                title={'Every word must match. "A phrase" in quotes, or an ID such as BG-3. Press / to jump here.'}
                maxLength={200}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            {board.groups.length > 0 && (
              <div role="group" aria-label="Show one group" className="flex flex-wrap items-center gap-1">
                {groupChips.filter((c) => c.value !== "" || c.count > 0 || group === "").map((c) => (
                  <Button key={c.value ?? "\u0000all"} size="sm" variant={group === c.value ? "secondary" : "ghost"} className={CHIP} aria-pressed={group === c.value} onClick={() => setGroupFilter(c.value)}>
                    {c.label} <span className="ml-1 tabular-nums text-muted-foreground">{c.count}</span>
                  </Button>
                ))}
              </div>
            )}
            {/* Shown during a search too: the filter still narrows the columns then, so its off switch stays in reach. */}
            {stale.length > 0 && (
              <Button
                size="sm"
                variant={quiet ? "secondary" : "ghost"}
                className={`${CHIP} ml-auto text-amber-700 hover:text-amber-800 dark:text-amber-400 dark:hover:text-amber-300`}
                aria-pressed={quiet}
                title={stale.map((w) => w.id).join(", ")}
                onClick={() => setStaleOnly((v) => !v)}
              >
                No session in {board.staleDays}+ days <span className="ml-1 tabular-nums">{stale.length}</span>
              </Button>
            )}
          </div>
          {searchError && <p role="alert" className="-mt-2 mb-3 text-xs text-red-600">Search failed: {searchError}</p>}
          <div aria-live="polite" className="sr-only">{searching ? `${searching.total} ${searching.total === 1 ? "match" : "matches"}` : ""}</div>
          {searching && <SearchResults result={searching} query={query} onOpen={open} onInbox={() => setTab("inbox")} />}
          {board.broken.length > 0 && (
            <div role="alert" className="mb-3 rounded-md border border-red-300 p-3 text-sm text-red-700 dark:text-red-400">
              {board.broken.length === 1 ? "1 workstream couldn't be read and is hidden" : `${board.broken.length} workstreams couldn't be read and are hidden`} (run <code>ws doctor</code>):
              <ul className="mt-1 list-disc pl-5 text-xs">
                {board.broken.map((b) => <li key={b.id}><span className="font-mono">{b.id}</span>: {b.error}</li>)}
              </ul>
            </div>
          )}
          {/* The few items marked next, across workstreams. Nothing here until something is marked. */}
          {!searching && nextItems.length > 0 && (
            <section aria-labelledby="next-heading" className="mb-6">
              <h2 id="next-heading" className="mb-2 flex items-baseline gap-2 border-b pb-1.5 text-sm font-medium">
                Next <span className="font-normal tabular-nums text-muted-foreground">{nextItems.length}</span>
              </h2>
              <ul className="grid gap-x-6 gap-y-1 xl:grid-cols-2">
                {nextItems.map((i) => (
                  <li key={`${i.ws}/${i.id}`} className="min-w-0">
                    <button
                      className="flex w-full items-baseline gap-3 rounded-md px-1 py-1 text-left text-sm hover:bg-muted/60 focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"
                      onClick={() => open(i.ws)}
                    >
                      <span className="w-32 shrink-0 truncate text-xs text-muted-foreground" title={i.wsTitle}>{i.ws}</span>
                      <span className="w-12 shrink-0 font-mono text-xs text-muted-foreground">{i.id}</span>
                      <span className="min-w-0 flex-1">{i.title}{i.waiting && <span className="text-xs text-muted-foreground"> · waiting on {i.waiting}</span>}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {/* Active is where the work is, so it gets the room: its cards flow side by side, the other columns stay one card wide. */}
          <div className={`grid items-start gap-x-6 gap-y-6 md:grid-cols-2 ${showArchived ? "xl:grid-cols-[minmax(0,2fr)_repeat(4,minmax(0,1fr))] 2xl:grid-cols-[minmax(0,3fr)_repeat(4,minmax(0,1fr))]" : "xl:grid-cols-[minmax(0,2fr)_repeat(3,minmax(0,1fr))] 2xl:grid-cols-[minmax(0,3fr)_repeat(3,minmax(0,1fr))]"}`}>
            {columns.map((col) => {
              const cards = board.workstreams.filter((w) => w.status === col.status && (!matched || matched.has(w.id)) && (group === null || w.group === group) && (!quiet || isStale(w, board.staleDays)))
              return (
                <section key={col.status} aria-labelledby={`col-${col.status}`}>
                  <h2 id={`col-${col.status}`} className="mb-2 flex items-baseline gap-2 border-b pb-1.5 text-sm font-medium">
                    {col.label} <span className="font-normal tabular-nums text-muted-foreground">{cards.length}</span>
                    {col.hint && <span className="ml-auto text-xs font-normal text-muted-foreground">{col.hint}</span>}
                  </h2>
                  {cards.length ? (
                    <ul className={col.status === "active" ? "grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-2" : "space-y-2"}>
                      {cards.map((w) => (
                        <li key={w.id} className="min-w-0">
                          <Card w={w} stale={isStale(w, board.staleDays)} onOpen={() => open(w.id)} />
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-muted-foreground">None</p>
                  )}
                </section>
              )
            })}
          </div>

        {!searching && (archived.length > 0 || trash.length > 0) && (
          <div className="mt-6 space-y-3 border-t pt-4 text-sm">
            {archived.length > 0 && (
              <Button size="sm" variant="ghost" aria-pressed={showArchived} onClick={() => setShowArchived((v) => !v)}>
                {showArchived ? "Hide archived" : `Show archived (${archived.length})`}
              </Button>
            )}
            {trash.length > 0 && (
              <div>
                <h2 className="mb-2 text-sm font-medium">Recently deleted <span className="text-muted-foreground">{trash.length}</span></h2>
                <ul className="divide-y rounded-md border">
                  {trash.map((t) => (
                    <li key={t.name} className="flex items-center gap-3 p-2">
                      <span className="flex-1">{t.title || t.id} <span className="text-xs text-muted-foreground">{t.id} · deleted {t.deleted_at.slice(0, 10)}</span></span>
                      <Button size="sm" variant="outline" aria-label={`Restore ${t.title || t.id}`} onClick={() => restore(t.name)}>Restore</Button>
                    </li>
                  ))}
                </ul>
                <p className="mt-1 text-xs text-muted-foreground">Emptying the trash is permanent and CLI-only: <code>ws trash empty --yes</code></p>
              </div>
            )}
          </div>
        )}
        </TabsContent>

        <TabsContent value="inbox" className="mx-auto mt-0 max-w-4xl">
          <InboxList workstreams={board.workstreams} version={loadedAt} onChange={refresh} />
        </TabsContent>

        <TabsContent value="review" className="mx-auto mt-0 max-w-4xl">
          <ReviewList version={loadedAt} onChange={refresh} onOpen={open} />
        </TabsContent>

        <TabsContent value="waiting" className="mx-auto mt-0 max-w-4xl">
          <WaitingList version={loadedAt} onOpen={open} />
        </TabsContent>

        <TabsContent value="library" className="mx-auto mt-0 max-w-5xl">
          <LibraryList />
        </TabsContent>
      </div>

      <WorkstreamSheet
        id={selected}
        groups={board.groups}
        onClose={() => setSelected(null)}
        onCloseFocus={restoreFocus}
        onChange={() => {
          refresh()
        }}
        onError={(m) => toast.error(m)}
      />
    </Tabs>
  )
}

// Counts read as one quiet line. What is yours to do (items waiting on you, drafts to review)
// is the only part that stands out; a finished workstream that still has open items says so.
function Card({ w, stale, onOpen }: { w: Workstream; stale: boolean; onOpen: () => void }) {
  const live = w.status === "active" || w.status === "waiting"
  const finished = w.status === "done" || w.status === "archived"
  const onOthers = w.waitingItems - w.waitingOnMe
  const facts: { key: string; text: string; tone?: "strong" | "warn" }[] = []
  if (w.open > 0) facts.push(finished ? { key: "open", text: `${w.open} still open`, tone: "warn" } : { key: "open", text: `${w.open} open` })
  else if (live) facts.push({ key: "open", text: "nothing open" })
  if (w.waitingOnMe > 0) facts.push({ key: "me", text: `${w.waitingOnMe} on you`, tone: "strong" })
  if (onOthers > 0) facts.push({ key: "others", text: w.waitingOnMe > 0 ? `${onOthers} on others` : `${onOthers} waiting` })
  const summary = live && w.lastSummary ? w.lastSummary.text : ""
  return (
    <div className="relative h-full rounded-lg border bg-card px-3 py-2.5 transition-colors hover:border-foreground/40 has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring">
      <div className="flex items-baseline justify-between gap-3">
        {/* The button's hit area covers the whole card; its name is the title alone. */}
        <button
          onClick={onOpen}
          aria-describedby={summary ? `sum-${w.id}` : undefined}
          className="line-clamp-2 text-left text-sm font-medium leading-snug after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none focus-visible:ring-0 focus-visible:ring-offset-0"
        >
          {w.title}
        </button>
        <span
          className={`shrink-0 text-xs tabular-nums ${stale ? "font-medium text-amber-700 dark:text-amber-400" : "text-muted-foreground"}`}
          title={`Last session ${ago(w.lastActivity)} ago`}
        >
          {ago(w.lastActivity)}
          <span className="sr-only"> since the last session{stale ? ", gone quiet" : ""}</span>
        </span>
      </div>
      <div className="mt-0.5 truncate text-xs text-muted-foreground">
        {w.id}
        {w.group ? ` · ${w.group}` : ""}
      </div>
      {w.waiting_on && <div className="mt-1 line-clamp-1 text-xs">Waiting on {w.waiting_on}</div>}
      {(facts.length > 0 || w.proposals > 0) && (
        <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs tabular-nums text-muted-foreground">
          {facts.map((f, i) => (
            <span key={f.key} className={f.tone === "strong" ? "font-medium text-foreground" : f.tone === "warn" ? "text-amber-700 dark:text-amber-400" : ""}>
              {i > 0 && <span aria-hidden className="mr-1.5 font-normal text-muted-foreground">·</span>}
              {f.text}
            </span>
          ))}
          {w.proposals > 0 && <span className="ml-auto rounded-full border border-foreground/25 px-1.5 text-foreground">{w.proposals} to review</span>}
        </div>
      )}
      {summary && <p id={`sum-${w.id}`} className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">{summary}</p>}
    </div>
  )
}
