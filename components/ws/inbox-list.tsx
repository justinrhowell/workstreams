"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { api, type InboxRow, type Workstream } from "./api"
import { LoadError, errorText } from "./load-error"

// `version` changes whenever the board's poll succeeds, so the list follows the same 10s refresh
// as the tab counts. Rows are kept across reloads (and across a failed one), so a background
// refresh doesn't reset a picked workstream or move focus.
export function InboxList({ workstreams, version, onChange }: { workstreams: Workstream[]; version: number; onChange: () => void }) {
  const [rows, setRows] = useState<InboxRow[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const seq = useRef(0) // only the newest request may set state
  const load = useCallback(async () => {
    const n = ++seq.current
    try {
      const data = await api.inbox()
      if (n === seq.current) { setRows(data); setError(null) }
    } catch (e) {
      if (n === seq.current) setError(errorText(e))
    }
  }, [])
  useEffect(() => {
    const t = setTimeout(load, 0) // fetch after mount and on each board refresh, outside the effect body
    return () => clearTimeout(t)
  }, [load, version])

  async function act(body: Record<string, unknown>, done: string) {
    try {
      await api.inboxAct(body)
      toast.success(done)
      await load()
      onChange()
    } catch (e) {
      toast.error(errorText(e))
    }
  }

  const failed = error && <LoadError what="the inbox" error={error} onRetry={load} />
  if (!rows) return failed || <p role="status" className="text-sm text-muted-foreground">Loading…</p>
  if (!rows.length) {
    return (
      <>
        {failed}
        {!error && <p className="text-sm text-muted-foreground">Inbox empty. Sessions that end outside any workstream folder show up here.</p>}
      </>
    )
  }

  const live = workstreams.filter((w) => w.status !== "done")
  return (
    <>
      {failed}
      <ul className="divide-y rounded-md border">
        {rows.map((r) => <Row key={r.session} r={r} live={live} act={act} />)}
      </ul>
    </>
  )
}

function Row({ r, live, act }: { r: InboxRow; live: Workstream[]; act: (b: Record<string, unknown>, done: string) => Promise<void> }) {
  // Only a workstream the list offers: a finished one is never preselected, so Assign can't file
  // the session somewhere the picker doesn't show.
  const [target, setTarget] = useState(() => r.suggestions.find((s) => live.some((w) => w.id === s)) || "")
  const n = (count: number | null | undefined, word: string) => (count == null ? `? ${word}s` : `${count} ${word}${count === 1 ? "" : "s"}`)
  // One action per row at a time: a second click while the first is in flight would only fail.
  const [busy, setBusy] = useState(false)
  async function run(b: Record<string, unknown>, done: string) {
    setBusy(true)
    try { await act(b, done) } finally { setBusy(false) }
  }
  return (
    <li className="flex flex-wrap items-center gap-3 p-3 text-sm">
      <div className="min-w-0 flex-1">
        <div className="font-medium">{r.title || "(untitled session)"}</div>
        <div className="truncate text-xs text-muted-foreground" title={r.cwd}>
          {r.day} · {r.tool} · {r.cwd} · {n(r.turns, "prompt")}, {n(r.files, "file")}
        </div>
      </div>
      <Select value={target} onValueChange={setTarget}>
        <SelectTrigger className="w-56" aria-label={`Workstream for ${r.title || "untitled session"}`}><SelectValue placeholder="Assign to…" /></SelectTrigger>
        <SelectContent>
          {live.map((w) => (
            <SelectItem key={w.id} value={w.id}>{w.id}{r.suggestions.includes(w.id) ? " (suggested)" : ""}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button size="sm" variant="outline" disabled={!target || busy} aria-label={`Assign ${r.title || "untitled session"}`} onClick={() => run({ action: "assign", session: r.session, id: target }, `Linked to ${target}`)}>Assign</Button>
      <Button size="sm" variant="ghost" disabled={busy} aria-label={`Ignore ${r.title || "untitled session"}`} onClick={() => run({ action: "ignore", session: r.session }, "Ignored")}>Ignore</Button>
      <AlertDialog>
        <AlertDialogTrigger asChild>
          <Button size="sm" variant="ghost" disabled={busy} aria-label={`Ignore every future session in ${r.cwd}`} title={`Ignore every future session in ${r.cwd}`}>Ignore folder…</Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Ignore this folder?</AlertDialogTitle>
            <AlertDialogDescription>
              Sessions that end in <span className="break-all font-mono text-foreground">{r.cwd}</span> or below it, and that no workstream
              claims, will no longer show in the inbox, starting with this one. The folder is added to <code>ignore.txt</code> in the
              ws data folder; delete its line there to undo.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={() => run({ action: "ignore", session: r.session, cwd: true }, `Ignoring ${r.cwd}`)}>Ignore folder</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  )
}
