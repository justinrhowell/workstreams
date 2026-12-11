"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { api, itemAge, type Waiting } from "./api"
import { LoadError, errorText } from "./load-error"

// Open items that wait on someone, grouped by person: what you owe first, then what to chase.
// Reloads with the board's poll (`version`), like the inbox and review lists.
export function WaitingList({ version, onOpen }: { version: number; onOpen: (id: string) => void }) {
  const [data, setData] = useState<Waiting | null>(null)
  const [error, setError] = useState<string | null>(null)
  const seq = useRef(0) // only the newest request may set state
  const load = useCallback(async () => {
    const n = ++seq.current
    try {
      const d = await api.waiting()
      if (n === seq.current) { setData(d); setError(null) }
    } catch (e) {
      if (n === seq.current) setError(errorText(e))
    }
  }, [])
  useEffect(() => {
    const t = setTimeout(load, 0)
    return () => clearTimeout(t)
  }, [load, version])

  const failed = error && <LoadError what="waiting items" error={error} onRetry={load} />
  if (!data) return failed || <p role="status" className="text-sm text-muted-foreground">Loading…</p>
  return (
    <div className="space-y-5">
      {failed}
      {!data.meSet && (
        <p className="text-xs text-muted-foreground">
          To list your own items first, add your name to <code>{data.config}</code>: <code>&quot;me&quot;: &quot;Your Name&quot;</code>
        </p>
      )}
      {!data.groups.length && !error && <p className="text-sm text-muted-foreground">No open item is waiting on anyone.</p>}
      {data.groups.map((g) => (
        <section key={g.me ? "me" : g.name} aria-label={`Waiting on ${g.name}`}>
          <h2 className="mb-2 flex items-baseline gap-2 text-sm font-medium">
            {g.me ? `Waiting on you${g.name !== "you" ? ` (${g.name})` : ""}` : g.name}
            <span className="text-muted-foreground">{g.items.length}</span>
          </h2>
          <ul className="divide-y rounded-md border">
            {g.items.map((i) => (
              <li key={`${i.ws}/${i.id}`} className="flex items-start gap-3 p-2 text-sm">
                <span className="w-10 shrink-0 text-right text-xs tabular-nums text-muted-foreground" title={i.added ? `added ${i.added}` : "no added date"}>{itemAge(i.added)}</span>
                <button
                  className="w-40 shrink-0 truncate text-left text-xs text-muted-foreground underline decoration-muted-foreground/40 underline-offset-2 hover:decoration-current focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  aria-label={`Open ${i.wsTitle}`}
                  title={i.wsTitle}
                  onClick={() => onOpen(i.ws)}
                >
                  {i.ws}
                </button>
                <span className="w-14 shrink-0 font-mono text-xs text-muted-foreground">{i.id}</span>
                <span className="min-w-0 flex-1 break-words" title={i.title === i.text ? undefined : i.text}>{i.title}</span>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  )
}
