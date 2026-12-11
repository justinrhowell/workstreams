"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { Button, buttonVariants } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Badge } from "@/components/ui/badge"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { api, itemAge, ago, type Detail, type ItemView } from "./api"
import { ProposalCard } from "./review-list"
import { LoadError, errorText } from "./load-error"

type Props = { id: string | null; groups?: string[]; onClose: () => void; onCloseFocus?: () => void; onChange: () => void; onError: (m: string) => void }

export function WorkstreamSheet({ id, groups = [], onClose, onCloseFocus, onChange, onError }: Props) {
  const [d, setD] = useState<Detail | null>(null)
  const [newItem, setNewItem] = useState("")
  const [newWaiting, setNewWaiting] = useState("")
  const [waitingOn, setWaitingOn] = useState("")
  const [group, setGroup] = useState("")
  // null: the workstream's own tool (what plain `ws go <id>` launches).
  const [picked, setTool] = useState<"claude" | "codex" | "gemini" | null>(null)
  const [busy, setBusy] = useState(false)
  // A long history starts short; the latest sessions are what a resume needs.
  const [allSessions, setAllSessions] = useState(false)
  // A failed detail read (e.g. the workstream was deleted from the CLI) is shown in the panel
  // with Retry, instead of a toast and a "Loading…" that never ends.
  const [loadError, setLoadError] = useState<string | null>(null)
  const current = useRef(id) // ignore a response for a workstream that's no longer open
  useEffect(() => { current.current = id }, [id])

  const load = useCallback(async () => {
    if (!id) return
    try {
      const data = await api.detail(id)
      if (current.current !== id) return
      setD(data)
      setWaitingOn(data.waiting_on)
      setGroup(data.group)
      setLoadError(null)
    } catch (e) {
      if (current.current === id) setLoadError(errorText(e))
    }
  }, [id])

  // New workstream: clear the old detail and error, then fetch (after mount, outside the effect body).
  useEffect(() => {
    const t = setTimeout(() => { setD(null); setLoadError(null); setTool(null); setAllSessions(false); load() }, 0)
    return () => clearTimeout(t)
  }, [load])

  function retry() {
    setLoadError(null)
    load()
  }

  // Resolves true when the change was saved, so callers only clear input or close on success.
  async function act(body: Record<string, unknown>, done?: string): Promise<boolean> {
    if (!id) return false
    setBusy(true)
    try {
      const r = await api.act(id, body) as { note?: string } | undefined
      if (done) toast.success(done)
      // Marked done or archived with items still open: they no longer list anywhere.
      if (r?.note) toast.warning(r.note, { duration: 12000 })
      // A deleted workstream can't be read back, and the panel closes right after anyway.
      if (body.action !== "delete") await load()
      onChange()
      return true
    } catch (e) {
      onError(errorText(e))
      return false
    } finally {
      setBusy(false)
    }
  }

  function copy(text: string, what: string) {
    navigator.clipboard.writeText(text).then(() => toast.success(`${what} copied`), () => onError("Clipboard blocked"))
  }

  const tool = picked ?? d?.tool ?? "claude"
  const prompt = d?.prompt[tool]
  // A flag only when the tab isn't the workstream's own tool, so the command launches the prompt shown.
  const goCommand = d ? `ws go ${d.id}${tool !== d.tool ? ` --${tool}` : ""}` : ""

  return (
    <Sheet open={!!id} onOpenChange={(o) => !o && onClose()}>
      <SheetContent
        side="right"
        className="w-full overflow-y-auto sm:max-w-2xl"
        onCloseAutoFocus={(e) => {
          // The panel has no trigger element; return focus to the card that opened it.
          if (onCloseFocus) { e.preventDefault(); onCloseFocus() }
        }}
      >
        {!d ? (
          <>
            <SheetTitle className={loadError ? "mb-3 pr-6" : "sr-only"}>{loadError ? id : "Workstream"}</SheetTitle>
            <SheetDescription className="sr-only">{loadError ? "Workstream details couldn't be loaded" : "Loading workstream details"}</SheetDescription>
            {loadError
              ? <LoadError what="this workstream" error={loadError} onRetry={retry} />
              : <p role="status" className="text-sm text-muted-foreground">Loading…</p>}
          </>
        ) : (
          <div className="space-y-6">
            {loadError && <LoadError what="the latest changes" error={loadError} onRetry={retry} />}
            <SheetHeader>
              <SheetTitle className="pr-6 leading-snug">{d.title}</SheetTitle>
              <SheetDescription>
                {d.id}
                {d.group ? ` · ${d.group}` : ""}
                {d.cwd ? ` · ${d.cwd}` : ""} · last session {ago(d.lastActivity)} ago
              </SheetDescription>
            </SheetHeader>

            {/* What the panel is opened for most: the prompt that picks this work back up. */}
            <section aria-label="Resume prompt">
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" disabled={!!prompt?.error} onClick={() => copy(prompt?.text || "", "Prompt")}>Copy resume prompt</Button>
                <Button size="sm" variant="outline" onClick={() => copy(goCommand, "Command")}>
                  Copy <code className="ml-1">{goCommand}</code>
                </Button>
                <div role="group" aria-label="Tool the prompt is written for" className="ml-auto flex gap-1">
                  {(["claude", "codex", "gemini"] as const).map((t) => (
                    <Button key={t} size="sm" variant={tool === t ? "secondary" : "ghost"} className="h-7 px-2 text-xs font-normal" aria-pressed={tool === t} aria-label={`Resume prompt for ${t}`} onClick={() => setTool(t)}>{t}</Button>
                  ))}
                </div>
              </div>
              {prompt?.error ? (
                <p className="mt-2 rounded-md border border-red-300 p-2 text-sm text-red-700 dark:text-red-400">{prompt.error}</p>
              ) : (
                <details className="mt-2 text-xs">
                  <summary className="cursor-pointer text-muted-foreground hover:text-foreground">Show the prompt</summary>
                  <pre className="mt-2 max-h-72 overflow-auto overscroll-contain whitespace-pre-wrap rounded-md border bg-muted/40 p-3">{prompt?.text}</pre>
                </details>
              )}
            </section>

            <section className="flex flex-wrap items-end gap-2">
              <label className="text-xs">
                <span className="mb-1 block text-muted-foreground">Status</span>
                <Select value={d.status} onValueChange={(v) => act({ action: "status", status: v }, `Status: ${v}`)} disabled={busy}>
                  <SelectTrigger className="w-32" aria-label="Status"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {[...["active", "waiting", "parked", "done"], ...(d.status === "archived" ? ["archived"] : [])].map((s) => <SelectItem key={s} value={s}>{s[0].toUpperCase() + s.slice(1)}</SelectItem>)}
                  </SelectContent>
                </Select>
              </label>
              <form
                className="flex flex-1 items-end gap-2"
                onSubmit={(e) => { e.preventDefault(); act({ action: "status", waiting_on: waitingOn.trim() }, "Saved") }}
              >
                <label className="flex-1 text-xs">
                  <span className="mb-1 block text-muted-foreground">Waiting on</span>
                  <Input value={waitingOn} onChange={(e) => setWaitingOn(e.target.value)} placeholder="nobody" />
                </label>
                <Button type="submit" variant="outline" size="sm" disabled={busy || waitingOn === d.waiting_on}>Save</Button>
              </form>
              {/* An existing group can be picked from the list; a new name starts a group. */}
              <form
                className="flex basis-full items-end gap-2"
                onSubmit={(e) => { e.preventDefault(); act({ action: "group", group: group.trim() }, group.trim() ? `Group: ${group.trim()}` : "Removed from its group") }}
              >
                <label className="flex-1 text-xs">
                  <span className="mb-1 block text-muted-foreground">Group</span>
                  <Input value={group} onChange={(e) => setGroup(e.target.value)} placeholder="none" maxLength={200} list="ws-groups" autoComplete="off" />
                  <datalist id="ws-groups">{groups.map((g) => <option key={g} value={g} />)}</datalist>
                </label>
                <Button type="submit" variant="outline" size="sm" disabled={busy || group.trim() === d.group}>Save</Button>
              </form>
            </section>

            {d.proposals.length > 0 && (
              <section>
                <h3 className="mb-2 text-sm font-medium">To review</h3>
                <div className="space-y-2">
                  {d.proposals.map((p) => <ProposalCard key={p.session + p.fingerprint} p={p} onDone={() => { load(); onChange() }} />)}
                </div>
              </section>
            )}

            <section>
              <h3 className="mb-2 text-sm font-medium">Open items <span className="text-muted-foreground">{d.open.length}</span></h3>
              <ul className="divide-y rounded-md border">
                {d.open.map((i) => <ItemRow key={i.id} i={i} busy={busy} act={act} />)}
                {!d.open.length && <li className="p-2 text-sm text-muted-foreground">Nothing open.</li>}
              </ul>
              <form
                className="mt-2 flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (!newItem.trim()) return
                  act({ action: "add", text: newItem, waiting: newWaiting.trim() || undefined }, "Added").then((ok) => { if (ok) { setNewItem(""); setNewWaiting("") } })
                }}
              >
                <Input value={newItem} onChange={(e) => setNewItem(e.target.value)} placeholder="New open item" aria-label="New open item" />
                <Input className="w-36" value={newWaiting} onChange={(e) => setNewWaiting(e.target.value)} placeholder="waiting on" aria-label="Waiting on" />
                <Button type="submit" size="sm" variant="outline" disabled={busy || !newItem.trim()}>Add</Button>
              </form>
              {d.ideas.length > 0 && (
                <details className="mt-3">
                  <summary className="cursor-pointer text-sm text-muted-foreground hover:text-foreground">Ideas {d.ideas.length} <span className="text-xs">(not counted as open)</span></summary>
                  <ul className="mt-2 divide-y rounded-md border">
                    {d.ideas.map((i) => <ItemRow key={i.id} i={i} busy={busy} act={act} />)}
                  </ul>
                </details>
              )}
            </section>

            {d.decisions.length > 0 && (
              <section>
                <h3 className="mb-2 text-sm font-medium">Decided <span className="text-muted-foreground">{d.decisions.length}</span></h3>
                <ul className="divide-y rounded-md border">
                  {d.decisions.map((x) => (
                    <li key={x.id} className="flex items-start gap-3 p-2 text-sm">
                      <span className="w-14 shrink-0 font-mono text-xs text-muted-foreground">{x.id}</span>
                      <span className="flex-1">
                        {x.text}
                        {x.why && <span className="block text-xs text-muted-foreground">Why: {x.why}</span>}
                        {x.rejected && <span className="block text-xs text-muted-foreground">Rejected: {x.rejected}</span>}
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {d.sources.length > 0 && (
              <section>
                <h3 className="mb-2 text-sm font-medium">Sources</h3>
                <ul className="space-y-1 text-xs">
                  {d.sources.map((s) => (
                    <li key={s.path + s.section} className="break-all">
                      <Badge variant="outline" className="mr-2">{s.role || "file"}</Badge>
                      {s.section ? `"${s.section}" in ` : ""}{s.path}
                    </li>
                  ))}
                </ul>
                {d.procedure && <p className="mt-2 text-xs text-muted-foreground">Procedure: {d.procedure}{d.mirror ? ` · mirrored to ${d.mirror}` : ""}</p>}
              </section>
            )}

            <section>
              <h3 className="mb-2 text-sm font-medium">Sessions <span className="text-muted-foreground">{d.logs.length}</span></h3>
              <ol className="space-y-3">
                {(allSessions ? d.logs : d.logs.slice(0, 5)).map((l, n) => (
                  <li key={(l.session || "") + n} className="text-sm">
                    <div className="text-xs text-muted-foreground">
                      {l.day} · {l.tool || "?"}{l.title ? ` · ${l.title}` : ""}
                      {l.closed.length ? ` · closed ${l.closed.join(", ")}` : ""}
                      {l.added.length ? ` · added ${l.added.join(", ")}` : ""}
                      {l.unreviewed ? " · model summary (not reviewed)" : /model/.test(l.source) ? " · model summary (reviewed)" : ""}
                    </div>
                    <p className={/^\(auto\)/.test(l.summary) ? "text-muted-foreground italic" : ""}>
                      {/^\(auto\)/.test(l.summary) ? "No notes from this session." : l.summary}
                    </p>
                  </li>
                ))}
              </ol>
              {!allSessions && d.logs.length > 5 && (
                <Button size="sm" variant="ghost" className="mt-2 h-7 px-2 text-xs font-normal text-muted-foreground" onClick={() => setAllSessions(true)}>
                  Show all {d.logs.length} sessions
                </Button>
              )}
            </section>

            {d.closed.length > 0 && (
              <section>
                <h3 className="mb-2 text-sm font-medium">Recently closed</h3>
                <ul className="space-y-1 text-xs text-muted-foreground">
                  {d.closed.map((i) => <li key={i.id}><span className="font-mono">{i.id}</span> {i.title}{i.closed ? ` (${i.closed})` : ""}</li>)}
                </ul>
              </section>
            )}

            <section className="flex flex-wrap items-center gap-2 border-t pt-4">
              {d.status === "archived" ? (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => act({ action: "unarchive" }, "Unarchived")}>Unarchive</Button>
              ) : (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => act({ action: "archive" }, "Archived").then((ok) => ok && onClose())}>Archive</Button>
              )}
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button size="sm" variant="ghost" className="text-red-600 hover:text-red-700 dark:text-red-400" disabled={busy}>Delete…</Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Delete {d.title}?</AlertDialogTitle>
                    <AlertDialogDescription>
                      Moves the workstream, its log, decisions and pending drafts to the trash. You can restore it from Recently deleted on the board,
                      or with <code>ws trash restore</code>. Emptying the trash (CLI only) is permanent.
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction className={buttonVariants({ variant: "destructive" })} onClick={() => act({ action: "delete" }, "Moved to trash").then((ok) => ok && onClose())}>Move to trash</AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
              <span className="text-xs text-muted-foreground">Archive hides it but keeps it; delete moves it to the trash.</span>
            </section>
          </div>
        )}
      </SheetContent>
    </Sheet>
  )
}

// One open item or idea: its title, then its whole text and notes when there is more to read.
function ItemRow({ i, busy, act }: { i: ItemView; busy: boolean; act: (body: Record<string, unknown>, done?: string) => Promise<boolean> }) {
  const [note, setNote] = useState("")
  const cut = i.title !== i.text
  const more = [cut ? "full text" : "", i.notes.length ? `${i.notes.length} note${i.notes.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ")
  const mark = (to: "next" | "idea" | null, done: string) => act({ action: "mark", item: i.id, mark: to }, done)
  const SMALL = "h-7 px-2 text-xs font-normal"
  return (
    <li className="p-2 text-sm">
      <div className="flex items-start gap-3">
        <span className="w-12 shrink-0 pt-0.5 font-mono text-xs text-muted-foreground">{i.id}</span>
        <span className="min-w-0 flex-1 break-words">
          {i.mark === "next" && <span className="mr-1.5 rounded-full border border-foreground/40 px-1.5 text-xs font-medium">Next</span>}
          {i.title}
          {i.waiting && <span className="ml-1 text-xs text-muted-foreground">· waiting on {i.waiting}</span>}
          {i.added && <span className="ml-1 text-xs text-muted-foreground" title={`added ${i.added}`}>· {itemAge(i.added)}</span>}
        </span>
        <Button size="sm" variant="ghost" className={SMALL} disabled={busy} aria-label={`Close item ${i.id}: ${i.title}`} onClick={() => act({ action: "close", item: i.id }, `Closed ${i.id}`)}>Close</Button>
      </div>
      <details className="ml-[3.75rem] mt-0.5 text-xs">
        <summary className="cursor-pointer text-muted-foreground hover:text-foreground" aria-label={`More on ${i.id}${more ? `: ${more}` : ""}`}>{more || "More"}</summary>
        <div className="mt-1.5 space-y-2 pb-1">
          {cut && <p className="break-words">{i.text}</p>}
          {i.notes.length > 0 && (
            <ul className="space-y-1">
              {i.notes.map((n, k) => <li key={k} className="break-words"><span className="mr-1.5 tabular-nums text-muted-foreground">{n.date}</span>{n.text}</li>)}
            </ul>
          )}
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault()
              if (note.trim()) act({ action: "edit", item: i.id, note: note.trim() }, "Note added").then((ok) => { if (ok) setNote((now) => (now === note ? "" : now)) }) // keep what was typed meanwhile
            }}
          >
            <Input className="h-7 text-xs" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Add a note" aria-label={`Add a note to ${i.id}`} />
            <Button type="submit" size="sm" variant="outline" className={SMALL} disabled={busy || !note.trim()}>Add</Button>
          </form>
          <div className="flex gap-1">
            {i.mark === "next"
              ? <Button size="sm" variant="outline" className={SMALL} disabled={busy} onClick={() => mark(null, `${i.id} is no longer next`)}>Not next</Button>
              : <Button size="sm" variant="outline" className={SMALL} disabled={busy} onClick={() => mark("next", `${i.id} marked next`)}>Mark next</Button>}
            {i.mark === "idea"
              ? <Button size="sm" variant="outline" className={SMALL} disabled={busy} onClick={() => mark(null, `${i.id} is open work`)}>Make it open work</Button>
              : <Button size="sm" variant="outline" className={SMALL} disabled={busy} onClick={() => mark("idea", `${i.id} kept as an idea`)}>Keep as an idea</Button>}
          </div>
        </div>
      </details>
    </li>
  )
}
