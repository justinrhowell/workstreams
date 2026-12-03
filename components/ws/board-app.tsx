"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { Badge } from "@/components/ui/badge"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { api, ago, isStale, type Board, type SearchResult, type TrashRow, type Workstream } from "./api"
import { SearchResults } from "./search-results"
import { WorkstreamSheet } from "./workstream-sheet"
import { InboxList } from "./inbox-list"
import { ReviewList } from "./review-list"
import { WaitingList } from "./waiting-list"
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
  const archived = board.workstreams.filter((w) => w.status === "archived")
  const columns = showArchived ? [...COLUMNS, { status: "archived", label: "Archived", hint: "hidden everywhere else" }] : COLUMNS
  // A group that was renamed or emptied since it was picked no longer filters anything, and
  // is forgotten, so the filter doesn't come back on its own if a group of that name is made later.
  if (groupFilter && !board.groups.includes(groupFilter)) setGroupFilter(null)
  const group = groupFilter && !board.groups.includes(groupFilter) ? null : groupFilter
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

  return (
    <div className="mx-auto max-w-7xl px-4 py-6">
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-xl font-semibold">Workstreams</h1>
        <p className="text-xs text-muted-foreground">
          {board.root}
          {board.counts.queued ? ` · ${board.counts.queued} summaries queued` : ""}
        </p>
      </div>

      {/* A failed background refresh doesn't hide the board; it says the data may be out of date. */}
      {error && (
        <div role="status" className="mb-4 flex flex-wrap items-center gap-3 rounded-md border border-amber-300 p-3 text-sm text-amber-800 dark:text-amber-300">
          <span className="min-w-0 flex-1">
            Couldn&apos;t refresh: {error}. Showing what was read at {new Date(loadedAt).toLocaleTimeString()}; retrying every 10 seconds.
          </span>
          <Button size="sm" variant="outline" onClick={refresh}>Retry now</Button>
        </div>
      )}

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="board">Board</TabsTrigger>
          <TabsTrigger value="inbox">Inbox{board.counts.inbox ? ` (${board.counts.inbox})` : ""}</TabsTrigger>
          <TabsTrigger value="review">Review{board.counts.review ? ` (${board.counts.review})` : ""}</TabsTrigger>
          <TabsTrigger value="waiting">Waiting on{board.counts.waitingOnMe ? ` (${board.counts.waitingOnMe} on you)` : ""}</TabsTrigger>
        </TabsList>

        <TabsContent value="board" className="mt-4">
          <div className="mb-4 max-w-xl">
            <label htmlFor="ws-search" className="sr-only">Search workstreams, items, decisions and sessions</label>
            <Input
              id="ws-search"
              ref={searchBox}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape" && query) { e.preventDefault(); setQuery("") } }}
              placeholder='Search items, decisions, sessions…  ("phrase", BG-3)   press /'
              maxLength={200}
              autoComplete="off"
              spellCheck={false}
            />
            {searchError && <p role="alert" className="mt-1 text-xs text-red-600">Search failed: {searchError}</p>}
          </div>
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
          {!searching && stale.length > 0 && (
            <p className="mb-3 text-sm text-amber-700 dark:text-amber-400">
              {stale.length} {stale.length === 1 ? "workstream has" : "workstreams have"} had no session in {board.staleDays}+ days:{" "}
              {stale.map((w, i) => (
                <button key={w.id} className="underline underline-offset-2 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" onClick={() => open(w.id)}>
                  {w.id}{i < stale.length - 1 ? ", " : ""}
                </button>
              ))}
            </p>
          )}
          {board.groups.length > 0 && (
            <div role="group" aria-label="Show one group" className="mb-3 flex flex-wrap items-center gap-1">
              <span className="mr-1 text-xs text-muted-foreground">Group</span>
              {groupChips.map((c) => (
                <Button key={c.value ?? "\u0000all"} size="sm" variant={group === c.value ? "secondary" : "ghost"} aria-pressed={group === c.value} onClick={() => setGroupFilter(c.value)}>
                  {c.label} <span className="ml-1 text-xs text-muted-foreground tabular-nums">{c.count}</span>
                </Button>
              ))}
            </div>
          )}
          <div className={`grid gap-4 md:grid-cols-2 ${showArchived ? "xl:grid-cols-5" : "xl:grid-cols-4"}`}>
            {columns.map((col) => {
              const cards = board.workstreams.filter((w) => w.status === col.status && (!matched || matched.has(w.id)) && (group === null || w.group === group))
              return (
                <section key={col.status} aria-labelledby={`col-${col.status}`}>
                  <h2 id={`col-${col.status}`} className="mb-2 flex items-baseline gap-2 text-sm font-medium">
                    {col.label} <span className="text-muted-foreground">{cards.length}</span>
                    {col.hint && <span className="text-xs font-normal text-muted-foreground">{col.hint}</span>}
                  </h2>
                  {cards.length ? (
                    <ul className="space-y-2">
                      {cards.map((w) => (
                        <li key={w.id}>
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

        <TabsContent value="inbox" className="mt-4">
          <InboxList workstreams={board.workstreams} version={loadedAt} onChange={refresh} />
        </TabsContent>

        <TabsContent value="review" className="mt-4">
          <ReviewList version={loadedAt} onChange={refresh} onOpen={open} />
        </TabsContent>

        <TabsContent value="waiting" className="mt-4">
          <WaitingList version={loadedAt} onOpen={open} />
        </TabsContent>
      </Tabs>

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
    </div>
  )
}

function Card({ w, stale, onOpen }: { w: Workstream; stale: boolean; onOpen: () => void }) {
  return (
    <button
      onClick={onOpen}
      className="block w-full rounded-md border bg-card p-3 text-left transition-colors hover:border-foreground/30 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <div className="flex items-start justify-between gap-2">
        <span className="text-sm font-medium leading-snug">{w.title}</span>
        <span className={`shrink-0 text-xs tabular-nums ${stale ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"}`}>
          {ago(w.lastActivity)}
        </span>
      </div>
      <div className="mt-1 text-xs text-muted-foreground">
        {w.id}
        {w.group ? ` · ${w.group}` : ""}
      </div>
      {w.waiting_on && <div className="mt-1 text-xs">Waiting on {w.waiting_on}</div>}
      <div className="mt-2 flex flex-wrap gap-1">
        <Badge variant="secondary">{w.open} open</Badge>
        {w.waitingItems > 0 && <Badge variant="outline">{w.waitingItems} waiting</Badge>}
        {w.proposals > 0 && <Badge>{w.proposals} to review</Badge>}
      </div>
      {w.lastSummary && <p className="mt-2 line-clamp-2 text-xs text-muted-foreground">{w.lastSummary.text}</p>}
    </button>
  )
}
