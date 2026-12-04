"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { Button, buttonVariants } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { api, type Proposal } from "./api"
import { LoadError, errorText } from "./load-error"

// `version` changes whenever the board's poll succeeds, so the list follows the same refresh as
// the "Review (n)" count. Rows are kept across reloads (and across a failed one), so ticked boxes
// survive and focus can return to the workstream link that opened the panel.
export function ReviewList({ version, onChange, onOpen }: { version: number; onChange: () => void; onOpen: (id: string) => void }) {
  const [rows, setRows] = useState<Proposal[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const seq = useRef(0) // only the newest request may set state
  const load = useCallback(async () => {
    const n = ++seq.current
    try {
      const data = await api.review()
      if (n === seq.current) { setRows(data); setError(null) }
    } catch (e) {
      if (n === seq.current) setError(errorText(e))
    }
  }, [])
  useEffect(() => {
    const t = setTimeout(load, 0) // fetch after mount and on each board refresh, outside the effect body
    return () => clearTimeout(t)
  }, [load, version])

  const failed = error && <LoadError what="drafts to review" error={error} onRetry={load} />
  if (!rows) return failed || <p role="status" className="text-sm text-muted-foreground">Loading…</p>
  if (!rows.length) {
    return (
      <>
        {failed}
        {!error && (
          <p className="text-sm text-muted-foreground">
            Nothing to review. When a linked session ends without notes, the local model drafts a summary and item changes here. Nothing is applied until you accept it.
          </p>
        )}
      </>
    )
  }
  return (
    <>
      {failed}
      <div className="space-y-4">
        {rows.map((p) => (
          // Keyed by the draft's fingerprint too: a newer draft for the session starts with nothing ticked.
          <div key={p.ws + p.session + p.fingerprint}>
            <h2 className="mb-1 text-sm font-medium">
              <button className="underline decoration-muted-foreground/40 underline-offset-2 hover:decoration-current focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" onClick={() => onOpen(p.ws)}>{p.ws}</button>
            </h2>
            <ProposalCard p={p} onDone={() => { load(); onChange() }} />
          </div>
        ))}
      </div>
    </>
  )
}

export function ProposalCard({ p, onDone }: { p: Proposal; onDone: () => void }) {
  const [close, setClose] = useState(true)
  const [add, setAdd] = useState(!p.offTopic) // an unrelated session's follow-ups aren't this workstream's
  const [confirm, setConfirm] = useState<string[]>([]) // unverified closes: off until ticked
  const [decide, setDecide] = useState(true)
  const [confirmDec, setConfirmDec] = useState<number[]>([]) // unverified decisions: off until ticked
  const [busy, setBusy] = useState(false)

  async function act(action: "accept" | "reject") {
    setBusy(true)
    try {
      const r = await api.reviewAct({ action, ws: p.ws, session: p.session, fingerprint: p.fingerprint, close, add, unverified: confirm, decide, confirmDecisions: confirmDec }) as { skipped?: string[] }
      if (action === "reject") toast.success("Rejected")
      else if (r?.skipped?.length) toast.warning(`Applied; skipped: ${r.skipped.join("; ")}`)
      else toast.success("Applied")
      onDone()
    } catch (e) {
      toast.error(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="rounded-md border p-3 text-sm">
      <div className="text-xs text-muted-foreground">
        {p.created} · {p.tool} session {p.session.slice(0, 8)} · drafted by {p.model}
      </div>
      <p className="mt-1">{p.summary}</p>
      {p.offTopic && (
        <p className="mt-1 text-xs text-muted-foreground">
          This session doesn&apos;t look like {p.ws}&apos;s work (it was filed here by its folder). To move it to the workstream it belongs to, or back to the inbox: <span className="font-mono">ws refile {p.tag} &lt;id|inbox&gt;</span>
        </p>
      )}
      {p.close.length > 0 && (
        <label className="mt-2 flex items-start gap-2">
          <Checkbox checked={close} onCheckedChange={(v) => setClose(v === true)} className="mt-0.5" />
          <span>
            Close {p.close.map((c) => (
              <span key={c.id} className="block"><span className="font-mono text-xs text-muted-foreground">{c.id}</span> {c.item ? <>{c.item} </> : null}<span className="block text-xs text-muted-foreground">{c.evidence}</span></span>
            ))}
          </span>
        </label>
      )}
      {p.add.length > 0 && (
        <label className="mt-2 flex items-start gap-2">
          <Checkbox checked={add} onCheckedChange={(v) => setAdd(v === true)} className="mt-0.5" />
          <span>
            Add {p.add.map((a: { text: string; waiting: string | null }) => (
              <span key={a.text} className="block">{a.text}{a.waiting ? <span className="text-xs text-muted-foreground"> · waiting on {a.waiting}</span> : null}</span>
            ))}
          </span>
        </label>
      )}
      {p.unverified.map((u) => (
        <label key={u.id} className="mt-2 flex items-start gap-2">
          <Checkbox
            checked={confirm.includes(u.id)}
            onCheckedChange={(v) => setConfirm((c) => (v === true ? [...c, u.id] : c.filter((x) => x !== u.id)))}
            className="mt-0.5"
          />
          <span>
            Also close <span className="font-mono text-xs">{u.id}</span>{u.item ? ` (${u.item})` : ""}? <span className="block text-xs text-muted-foreground">Unverified ({u.failed}): {u.evidence}</span>
          </span>
        </label>
      ))}
      {p.decide.some((d) => !d.unverified) && (
        <label className="mt-2 flex items-start gap-2">
          <Checkbox checked={decide} onCheckedChange={(v) => setDecide(v === true)} className="mt-0.5" />
          <span>
            Record decision{p.decide.filter((d) => !d.unverified).length > 1 ? "s" : ""}{" "}
            {p.decide.filter((d) => !d.unverified).map((d) => (
              <span key={d.text} className="block">{d.text}{d.why ? <span className="block text-xs text-muted-foreground">{d.why}</span> : null}</span>
            ))}
          </span>
        </label>
      )}
      {p.decide.map((d, k) => d.unverified ? (
        <label key={`u${k}`} className="mt-2 flex items-start gap-2">
          <Checkbox
            checked={confirmDec.includes(k)}
            onCheckedChange={(v) => setConfirmDec((c) => (v === true ? [...c, k] : c.filter((x) => x !== k)))}
            className="mt-0.5"
          />
          <span>Also record decision? <span className="block text-xs text-muted-foreground">Unverified ({d.unverified}): {d.text}</span></span>
        </label>
      ) : null)}
      <div className="mt-3 flex gap-2">
        <Button size="sm" disabled={busy} aria-label={`Accept draft for ${p.ws}`} onClick={() => act("accept")}>Accept</Button>
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button size="sm" variant="ghost" disabled={busy} aria-label={`Reject draft for ${p.ws}`}>Reject…</Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Reject this draft for {p.ws}?</AlertDialogTitle>
              <AlertDialogDescription>
                Deletes the drafted summary, item changes and decisions for session {p.session.slice(0, 8)}. Nothing is applied to the
                workstream, and the session stays in its log without notes. This can&apos;t be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction className={buttonVariants({ variant: "destructive" })} onClick={() => act("reject")}>Reject draft</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </div>
  )
}
