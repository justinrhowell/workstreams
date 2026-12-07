"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { api, type Check, type Library, type LibraryCompare, type LibraryDetail, type LibraryPrompt, type LibraryRun } from "./api"
import { LoadError, errorText } from "./load-error"

// The prompt library: saved prompts in this machine's SQLite database (ws library on the CLI,
// ws_library_* for agents). Search and tags narrow the list; a row opens to fill its {{vars}}
// and copy it (the approved release), edit it as a new draft, approve a draft, run it on sample
// sources, compare versions and runs, and rate what it produced.
export function LibraryList() {
  const [data, setData] = useState<Library | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState("")
  const [tag, setTag] = useState("")
  const [openName, setOpenName] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [archived, setArchived] = useState(false)
  const seq = useRef(0) // only the newest request may set state
  const load = useCallback(async () => {
    const n = ++seq.current
    try {
      const d = await api.library(query.trim(), tag, archived)
      if (n === seq.current) { setData(d); setError(null) }
    } catch (e) {
      if (n === seq.current) setError(errorText(e))
    }
  }, [query, tag, archived])
  useEffect(() => {
    const t = setTimeout(load, query ? 200 : 0)
    return () => clearTimeout(t)
  }, [load, query])

  const failed = error && <LoadError what="the prompt library" error={error} onRetry={load} />
  if (!data) return failed || <p role="status" className="text-sm text-muted-foreground">Loading…</p>
  const CHIP = "h-7 rounded-full px-2.5 text-xs font-normal"
  return (
    <div className="space-y-4">
      {failed}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="w-full sm:w-80">
          <label htmlFor="lib-search" className="sr-only">Search saved prompts</label>
          <Input id="lib-search" type="search" className="h-8" value={query} maxLength={200} autoComplete="off" spellCheck={false}
            placeholder="Search saved prompts…" onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Escape" && query) { e.preventDefault(); setQuery("") } }} />
        </div>
        {(data.tags.length > 0 || tag !== "") && (
          <div role="group" aria-label="Show one tag" className="flex flex-wrap items-center gap-1">
            <Button size="sm" variant={tag === "" ? "secondary" : "ghost"} className={CHIP} aria-pressed={tag === ""} onClick={() => setTag("")}>All</Button>
            {data.tags.map((t) => (
              <Button key={t.tag} size="sm" variant={tag === t.tag ? "secondary" : "ghost"} className={CHIP} aria-pressed={tag === t.tag} onClick={() => setTag(t.tag)}>
                #{t.tag} <span className="ml-1 tabular-nums text-muted-foreground">{t.count}</span>
              </Button>
            ))}
          </div>
        )}
        <Button size="sm" variant={archived ? "secondary" : "ghost"} className={`${CHIP} ml-auto`} aria-pressed={archived} onClick={() => { setArchived((v) => !v); setOpenName(null) }}>
          Archived
        </Button>
        <Button size="sm" onClick={() => { setCreating(true); setOpenName(null) }} disabled={creating}>New prompt</Button>
      </div>

      {creating && (
        <PromptForm onCancel={() => setCreating(false)} onSaved={(name) => { setCreating(false); setOpenName(name); load() }} />
      )}

      {!data.prompts.length && !error && (
        <p className="text-sm text-muted-foreground">
          {archived ? "No archived prompts." : query || tag ? "No saved prompts match." : <>No saved prompts yet. Add one here, or from a terminal: <code>ws library add &lt;name&gt;</code>. Mark values to fill in with <code>{"{{name}}"}</code>.</>}
        </p>
      )}
      {data.prompts.length > 0 && (
        <ul className="divide-y rounded-md border">
          {data.prompts.map((p) => (
            <li key={p.name}>
              <button
                className="flex w-full items-baseline gap-3 p-2 text-left text-sm hover:bg-muted/50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring"
                aria-expanded={openName === p.name}
                onClick={() => setOpenName(openName === p.name ? null : p.name)}
              >
                <span className="w-44 shrink-0 truncate font-mono text-xs text-muted-foreground">{p.name}</span>
                <span className="min-w-0 flex-1">
                  <span className="font-medium">{p.title}</span>
                  {p.description && <span className="ml-2 text-xs text-muted-foreground">{p.description}</span>}
                  {p.excerpt && <span className="mt-0.5 block truncate text-xs text-muted-foreground">{p.excerpt}</span>}
                </span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {p.tags.map((t) => `#${t}`).join(" ")}{p.tags.length ? " · " : ""}{p.uses ? `used ${p.uses}× · ` : ""}v{p.version}
                  {statusOf(p) && <span className={`ml-1 ${statusOf(p)!.tone}`} title={statusOf(p)!.title}>· {statusOf(p)!.label}</span>}
                </span>
              </button>
              {openName === p.name && <PromptDetail name={p.name} onChange={load} onClose={() => setOpenName(null)} />}
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">Stored on this machine only, in <code>{data.db}</code>. <code>ws library export</code> / <code>import</code> move prompts between machines.</p>
    </div>
  )
}

// Approved vN / changed since / not approved, as a short label.
function statusOf(p: LibraryPrompt) {
  const r = p.release
  if (!r) return null
  if (!r.approved) return { label: "Not approved", tone: "text-muted-foreground", title: "Uses get the draft until it is approved" }
  if (r.changed) return { label: `Approved v${r.approved.version} · draft changed`, tone: "text-amber-700 dark:text-amber-400", title: `Uses get approved version ${r.approved.version}; the draft differs from it` }
  return { label: `Approved v${r.approved.version}`, tone: "text-emerald-700 dark:text-emerald-400", title: `Approved ${r.approved.at.slice(0, 10)}${r.approved.by ? ` by ${r.approved.by}` : ""} · ${r.approved.hash}` }
}

function PromptDetail({ name, onChange, onClose }: { name: string; onChange: () => void; onClose: () => void }) {
  const [p, setP] = useState<LibraryPrompt | null>(null)
  const [detail, setDetail] = useState<LibraryDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [vars, setVars] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState(false)
  const [useDraft, setUseDraft] = useState(false)
  const [section, setSection] = useState<"test" | "versions" | "feedback" | null>(null)
  const read = useCallback(async () => {
    try {
      const [a, b] = await Promise.all([api.libraryPrompt(name), api.libraryDetail(name)])
      setP(a); setDetail(b); setError(null)
    } catch (e) { setError(errorText(e)) }
  }, [name])
  useEffect(() => { const t = setTimeout(read, 0); return () => clearTimeout(t) }, [read])

  if (error) return <div className="p-3"><LoadError what={name} error={error} onRetry={read} /></div>
  if (!p || !detail) return <p role="status" className="p-3 text-xs text-muted-foreground">Loading…</p>
  if (editing) return <div className="border-t bg-muted/20 p-3"><PromptForm prompt={p} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); read(); onChange() }} /></div>

  // Only values the prompt shown asks for (a var removed in an edit is dropped), read as own
  // keys, so a var named like an object built-in ({{constructor}}) starts empty.
  // The draft and the release can take different {{vars}}: show both, send each the ones it takes.
  const valueOf = (v: string) => (Object.hasOwn(vars, v) ? vars[v] : "")
  const rel = p.release
  const status = statusOf(p)
  const draftDiffers = !!rel.approved && !!rel.changed
  const relVars = p.release_vars || p.vars
  const allVars = [...new Set([...p.vars, ...relVars])]
  const varsFor = (draft: boolean) => (draft || !rel.approved ? p.vars : relVars)
  const missingFor = (draft: boolean) => varsFor(draft).filter((v) => !valueOf(v).length)
  const filledFor = (draft: boolean) => Object.fromEntries(varsFor(draft).map((v) => [v, valueOf(v)]))
  const missing = missingFor(useDraft)
  async function copy() {
    try {
      const r = await api.libraryAct<{ text: string; version: number; note: string }>({ action: "use", name, vars: filledFor(useDraft), draft: useDraft })
      await navigator.clipboard.writeText(r.text)
      toast.success(`Copied version ${r.version}`, r.note ? { description: r.note } : undefined)
      read()
      onChange()
    } catch (e) { toast.error(errorText(e)) }
  }
  async function approve() {
    try {
      const r = await api.libraryAct<{ version: number; hash: string; changed: boolean; unapproved_includes: string[] }>({ action: "approve", name, token: p!.token, hash: p!.release.hash })
      toast.success(r.changed ? `Approved version ${r.version}` : `Version ${r.version} is already approved`, {
        description: r.unapproved_includes.length ? `Included drafts frozen into it: ${r.unapproved_includes.join(", ")}` : `Uses now get this text · ${r.hash}`,
      })
      setUseDraft(false)
      read()
      onChange()
    } catch (e) { toast.error(errorText(e)) }
  }
  async function archive() {
    try {
      const r = await api.libraryAct<{ dependents?: { name: string }[] }>({ action: p!.archived ? "restore" : "archive", name })
      if (p!.archived) toast.success(`Restored ${name}`)
      else toast.success(`Archived ${name}`, { description: r.dependents?.length ? `Still filled in where it is included: ${r.dependents.map((d) => d.name).join(", ")}` : "Every version is kept; the Archived filter shows it" })
      onClose()
      onChange()
    } catch (e) { toast.error(errorText(e)) }
  }
  const copyWhat = useDraft || !rel.approved ? `the draft (v${p.version})` : `approved v${rel.approved.version}`
  const TAB = "h-7 rounded-full px-2.5 text-xs font-normal"
  return (
    <div className="space-y-3 border-t bg-muted/20 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <span>v{p.version} · updated {p.updated.slice(0, 10)}{p.tool ? ` · for ${p.tool}` : ""}{p.last_used ? ` · last used ${p.last_used.slice(0, 10)}` : ""}</span>
        {status && <span className={`font-medium ${status.tone}`} title={status.title}>· {status.label}</span>}
      </div>
      {rel.error && <p role="alert" className="text-xs text-destructive">{rel.error}</p>}
      {(p.length || p.requires.length > 0 || p.includes.length > 0) && (
        <dl className="grid gap-x-3 gap-y-1 rounded-md border bg-background p-2 text-xs sm:grid-cols-[8rem_1fr]">
          {p.length && <><dt className="text-muted-foreground">Target length</dt><dd>{p.length}</dd></>}
          {p.requires.length > 0 && <><dt className="text-muted-foreground">Output must have</dt><dd><ul className="list-disc pl-4">{p.requires.map((r) => <li key={r}>{r}</li>)}</ul></dd></>}
          {p.includes.length > 0 && <><dt className="text-muted-foreground">Includes</dt><dd className="font-mono">{p.includes.map((i) => `${i.name}${i.version ? `@${i.version}` : ""}`).join(", ")}</dd></>}
        </dl>
      )}
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md border bg-background p-3 font-mono text-xs leading-relaxed" aria-label={`Draft, version ${p.version}`}>{p.body}</pre>
      {allVars.length > 0 && (
        <div className="grid gap-2 sm:grid-cols-2">
          {allVars.map((v) => (
            <label key={v} className="flex items-center gap-2 text-xs">
              <span className="w-24 shrink-0 truncate font-mono text-muted-foreground">{v}</span>
              <Input className="h-7" value={valueOf(v)} onChange={(e) => setVars({ ...vars, [v]: e.target.value })} />
            </label>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={copy} disabled={missing.length > 0} title={missing.length ? `Fill in ${missing.join(", ")}` : `Copies ${copyWhat}`}>
          Copy{p.vars.length ? " filled in" : ""}
        </Button>
        {(!rel.approved || rel.changed) && !p.archived && (
          <Button size="sm" variant="outline" onClick={approve} disabled={!!rel.error} title={`Make version ${p.version} the text that uses get`}>Approve v{p.version}</Button>
        )}
        <Button size="sm" variant="outline" onClick={() => setEditing(true)}>Edit</Button>
        <Button size="sm" variant="ghost" onClick={archive}>{p.archived ? "Restore" : "Archive"}</Button>
        <span className="text-xs text-muted-foreground">Copy gives {copyWhat}.</span>
        {draftDiffers && (
          <label className="flex items-center gap-1 text-xs text-muted-foreground">
            <input type="checkbox" checked={useDraft} onChange={(e) => setUseDraft(e.target.checked)} /> Use the draft instead
          </label>
        )}
      </div>
      <div role="group" aria-label="More about this prompt" className="flex flex-wrap gap-1 border-t pt-2">
        {([["test", `Test runs${detail.runs.length ? ` (${detail.runs.length})` : ""}`], ["versions", `Versions (${detail.history.versions.length})`], ["feedback", `Feedback${detail.feedback.items.length ? ` (${detail.feedback.items.length})` : ""}`]] as const).map(([k, label]) => (
          <Button key={k} size="sm" variant={section === k ? "secondary" : "ghost"} className={TAB} aria-pressed={section === k} onClick={() => setSection(section === k ? null : k)}>{label}</Button>
        ))}
        <span className="ml-auto self-center text-xs text-muted-foreground">Terminal: <code>ws library go {name}{p.vars.map((v) => ` ${v}=…`).join("")}</code></span>
      </div>
      {section === "test" && <TestPanel p={p} detail={detail} varsFor={filledFor} missingFor={missingFor} onRan={read} />}
      {section === "versions" && <VersionsPanel p={p} detail={detail} />}
      {section === "feedback" && <FeedbackPanel p={p} detail={detail} onRated={read} />}
    </div>
  )
}

const mark = (c: Check) => (c.ok === true ? "✓" : c.ok === false ? "✗" : "·")
const markTone = (c: Check) => (c.ok === true ? "text-emerald-700 dark:text-emerald-400" : c.ok === false ? "text-destructive" : "text-muted-foreground")

function Checks({ checks }: { checks: Check[] }) {
  if (!checks.length) return null
  return (
    <ul className="space-y-0.5 text-xs" aria-label="Requirement checks">
      {checks.map((c, i) => (
        <li key={i}><span className={`inline-block w-4 ${markTone(c)}`} aria-label={c.ok === true ? "met" : c.ok === false ? "not met" : "check by hand"}>{mark(c)}</span>{c.requirement} <span className="text-muted-foreground">— {c.detail}</span></li>
      ))}
    </ul>
  )
}

function Stars({ value, onRate, label }: { value: number | null; onRate: (n: number) => void; label: string }) {
  return (
    <span role="group" aria-label={label} className="inline-flex">
      {[1, 2, 3, 4, 5].map((n) => (
        <button key={n} type="button" className={`px-0.5 text-sm leading-none ${value && n <= value ? "text-amber-500" : "text-muted-foreground/50"} hover:text-amber-500`} aria-label={`${n} of 5`} aria-pressed={value === n} onClick={() => onRate(n)}>★</button>
      ))}
    </span>
  )
}

function Diff({ lines }: { lines: LibraryCompare["lines"] }) {
  return (
    <pre className="max-h-96 overflow-auto rounded-md border bg-background p-2 font-mono text-xs leading-relaxed">
      {lines.map((l, i) => (
        <div key={i} className={l.op === "-" ? "bg-red-500/10 text-red-800 dark:text-red-300" : l.op === "+" ? "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300" : ""}>
          <span className="select-none text-muted-foreground">{l.op === " " ? "  " : `${l.op} `}</span>{l.line || " "}
        </div>
      ))}
    </pre>
  )
}

// Run the draft (or the release) on pasted sources with the model in config.json; keep each run,
// rate it, and compare two side by side.
function TestPanel({ p, detail, varsFor, missingFor, onRan }: { p: LibraryPrompt; detail: LibraryDetail; varsFor: (draft: boolean) => Record<string, string>; missingFor: (draft: boolean) => string[]; onRan: () => void }) {
  const missing = missingFor(true), missingRel = missingFor(false)
  const [sources, setSources] = useState([{ name: "", text: "" }])
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState<LibraryRun | null>(null)
  const [picked, setPicked] = useState<number[]>([])
  const [cmp, setCmp] = useState<{ a: LibraryRun; b: LibraryRun; lines: LibraryCompare["lines"] } | null>(null)
  async function run(release: boolean) {
    setBusy(true)
    try {
      const r = await api.libraryAct<LibraryRun>({ action: "test", name: p.name, vars: varsFor(!release), inputs: sources, release })
      setOpen(r)
      onRan()
    } catch (e) { toast.error(errorText(e)) } finally { setBusy(false) }
  }
  async function show(id: number) {
    try { setOpen(open?.id === id ? null : await api.libraryRun(id)) } catch (e) { toast.error(errorText(e)) }
  }
  async function rate(id: number, n: number) {
    try { await api.libraryAct({ action: "rate", name: p.name, rating: n, run: id }); onRan(); if (open?.id === id) setOpen({ ...open, rating: n }) } catch (e) { toast.error(errorText(e)) }
  }
  async function compare() {
    try {
      const [a, b] = [...picked].sort((x, y) => x - y)
      const r = await api.libraryCompare(String(a), String(b))
      setCmp({ a: r.a as LibraryRun, b: r.b as LibraryRun, lines: r.lines })
    } catch (e) { toast.error(errorText(e)) }
  }
  const toggle = (id: number) => setPicked((x) => (x.includes(id) ? x.filter((y) => y !== id) : [...x.slice(-1), id]))
  return (
    <section aria-label="Test runs" className="space-y-3">
      {!detail.model && <p className="text-xs text-muted-foreground">Test runs need a model: set <code>llm.url</code> (and <code>llm.model</code>) in <code>config.json</code>, then reload.</p>}
      <div className="space-y-2">
        {sources.map((src, i) => (
          <div key={i} className="space-y-1">
            <Input className="h-7 text-xs" placeholder={`Source ${i + 1} name (e.g. notes.md)`} value={src.name} aria-label={`Source ${i + 1} name`}
              onChange={(e) => setSources(sources.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
            <textarea className={`${FIELD} min-h-24 font-mono text-xs`} placeholder="Paste a sample source. Only its name and a hash are kept with the run." value={src.text} aria-label={`Source ${i + 1} text`}
              onChange={(e) => setSources(sources.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))} />
          </div>
        ))}
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="ghost" onClick={() => setSources([...sources, { name: "", text: "" }])}>Add a source</Button>
          <Button size="sm" onClick={() => run(false)} disabled={busy || !detail.model || missing.length > 0} title={missing.length ? `Fill in ${missing.join(", ")} above` : `Run the draft (v${p.version})`}>
            {busy ? "Running…" : `Run draft v${p.version}`}
          </Button>
          {p.release.approved && p.release.changed && (
            <Button size="sm" variant="outline" onClick={() => run(true)} disabled={busy || !detail.model || missingRel.length > 0} title={missingRel.length ? `Fill in ${missingRel.join(", ")} above` : undefined}>Run approved v{p.release.approved.version}</Button>
          )}
        </div>
      </div>
      {detail.runs.length > 0 && (
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span>Pick two runs to compare.</span>
            <Button size="sm" variant="outline" className="h-6 px-2 text-xs" disabled={picked.length !== 2} onClick={compare}>Compare</Button>
          </div>
          <ul className="divide-y rounded-md border bg-background text-xs">
            {detail.runs.map((r) => {
              const ok = r.checks.filter((c) => c.ok === true).length, bad = r.checks.filter((c) => c.ok === false).length
              return (
                <li key={r.id} className="flex flex-wrap items-center gap-2 p-1.5">
                  <input type="checkbox" checked={picked.includes(r.id)} onChange={() => toggle(r.id)} aria-label={`Pick run ${r.id} to compare`} />
                  <button className="flex min-w-0 flex-1 items-baseline gap-2 text-left hover:underline" onClick={() => show(r.id)} aria-expanded={open?.id === r.id}>
                    <span className="font-mono">run {r.id}</span>
                    <span className="text-muted-foreground">v{r.version} · {r.at.slice(5, 16).replace("T", " ")} · {r.inputs.map((x) => x.name).join(", ") || "no sources"}</span>
                    {r.checks.length > 0 && <span><span className="text-emerald-700 dark:text-emerald-400">✓{ok}</span>{bad > 0 && <span className="ml-1 text-destructive">✗{bad}</span>}</span>}
                    <span className="min-w-0 flex-1 truncate text-muted-foreground">{r.excerpt}</span>
                  </button>
                  <Stars value={r.rating} onRate={(n) => rate(r.id, n)} label={`Rate run ${r.id}`} />
                </li>
              )
            })}
          </ul>
        </div>
      )}
      {open && (
        <div className="space-y-2 rounded-md border bg-background p-2">
          <div className="text-xs text-muted-foreground">run {open.id} · v{open.version} · {open.hash} · {open.model || "model"}</div>
          <Checks checks={open.checks} />
          <pre className="max-h-96 overflow-auto whitespace-pre-wrap font-mono text-xs leading-relaxed">{open.output}</pre>
        </div>
      )}
      {cmp && (
        <div className="space-y-2">
          <div className="grid gap-2 md:grid-cols-2">
            {[cmp.a, cmp.b].map((r) => (
              <div key={r.id} className="space-y-1 rounded-md border bg-background p-2">
                <div className="text-xs font-medium">run {r.id} · v{r.version} <span className="font-normal text-muted-foreground">{r.hash}</span></div>
                <Checks checks={r.checks} />
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap font-mono text-xs leading-relaxed">{r.output}</pre>
              </div>
            ))}
          </div>
          <Diff lines={cmp.lines} />
        </div>
      )}
    </section>
  )
}

// Every version, which were approved, and a line diff between any two (or the release and the draft).
function VersionsPanel({ p, detail }: { p: LibraryPrompt; detail: LibraryDetail }) {
  const h = detail.history
  const refs = [...(p.release.approved ? [{ ref: `${p.name}@release`, label: `Approved release (v${p.release.approved.version})` }] : []), ...h.versions.map((v) => ({ ref: `${p.name}@${v.version}`, label: `v${v.version}${v.approved ? " ✓" : ""} · ${v.at.slice(0, 10)}` }))]
  const initialA = p.release.approved && p.release.changed ? `${p.name}@release` : h.versions[1] ? `${p.name}@${h.versions[1].version}` : `${p.name}@${p.version}`
  const [pair, setPair] = useState<[string, string]>([initialA, `${p.name}@${p.version}`])
  const [res, setRes] = useState<LibraryCompare | null>(null)
  useEffect(() => {
    let live = true
    if (pair[0] === pair[1]) { const t = setTimeout(() => live && setRes(null), 0); return () => { live = false; clearTimeout(t) } }
    api.libraryCompare(pair[0], pair[1]).then((r) => live && setRes(r)).catch((e) => live && toast.error(errorText(e)))
    return () => { live = false }
  }, [pair])
  const pick = (i: 0 | 1, v: string) => setPair((x) => (i === 0 ? [v, x[1]] : [x[0], v]))
  return (
    <section aria-label="Versions" className="space-y-2">
      <ul className="space-y-0.5 text-xs">
        {h.versions.map((v) => (
          <li key={v.version}>
            <span className="font-mono">v{v.version}</span> <span className="text-muted-foreground">{v.at.slice(0, 16).replace("T", " ")} · {v.changed.join(", ")}</span>
            {v.approved && <span className="ml-1 text-emerald-700 dark:text-emerald-400">✓ approved</span>}
          </li>
        ))}
      </ul>
      {h.releases.length > 0 && (
        <p className="text-xs text-muted-foreground">Releases: {h.releases.map((r) => `v${r.version} ${r.at.slice(0, 10)}${r.by ? ` by ${r.by}` : ""} (${r.hash})${r.note ? ` “${r.note}”` : ""}`).join(" · ")}</p>
      )}
      {refs.length > 1 && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-muted-foreground">Compare</span>
          {([0, 1] as const).map((i) => (
            <select key={i} className="h-7 max-w-64 rounded-md border bg-background px-2 text-xs focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring" value={pair[i]} onChange={(e) => pick(i, e.target.value)} aria-label={i === 0 ? "From" : "To"}>
              {refs.map((r) => <option key={r.ref} value={r.ref}>{r.label}</option>)}
            </select>
          ))}
        </div>
      )}
      {res && (
        <div className="space-y-1">
          {(res.fields || []).map((f) => <p key={f.field} className="text-xs"><span className="text-muted-foreground">{f.field}:</span> {JSON.stringify(f.a)} → {JSON.stringify(f.b)}</p>)}
          <Diff lines={res.lines} />
        </div>
      )}
    </section>
  )
}

// Ratings and notes on uses and runs, averaged per version; rate the last use from here.
function FeedbackPanel({ p, detail, onRated }: { p: LibraryPrompt; detail: LibraryDetail; onRated: () => void }) {
  const [note, setNote] = useState("")
  const last = detail.history.recent_uses[0]
  async function rate(n: number) {
    try {
      await api.libraryAct({ action: "rate", name: p.name, rating: n, use: last.id, ...(note.trim() ? { note } : {}) })
      toast.success(`Rated the last use ${n}/5`)
      setNote("")
      onRated()
    } catch (e) { toast.error(errorText(e)) }
  }
  const fb = detail.feedback
  return (
    <section aria-label="Feedback" className="space-y-2 text-xs">
      {last ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">Last use: {last.at.slice(0, 16).replace("T", " ")} · {last.via} · v{last.version}</span>
          <Input className="h-7 w-72 text-xs" placeholder="What to change in the prompt (optional)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} aria-label="Note on the last use" />
          <Stars value={last.rating} onRate={rate} label="Rate the last use" />
        </div>
      ) : <p className="text-muted-foreground">Not used yet. Rate test runs under Test runs.</p>}
      {fb.versions.length > 0 && <p>{fb.versions.map((v) => `v${v.version}: ${v.average}/5 from ${v.ratings}`).join(" · ")}</p>}
      {fb.items.length > 0 && (
        <ul className="space-y-0.5">
          {fb.items.map((i) => <li key={`${i.kind}${i.id}`}><span className="text-muted-foreground">{(i.at || "").slice(0, 10)} · {i.kind} {i.id} · v{i.version}</span>{i.rating ? ` · ${i.rating}/5` : ""}{i.note ? ` — ${i.note}` : ""}</li>)}
        </ul>
      )}
      <p className="text-muted-foreground">A revision drafted from these notes: <code>ws library suggest {p.name}</code> (printed, never saved).</p>
    </section>
  )
}

const FIELD = "w-full rounded-md border bg-background px-2 py-1.5 text-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring"

// New prompt (no `prompt`) or a new version of one. A change names the version it started
// from; if someone saved since, the server refuses and nothing is lost from the form.
function PromptForm({ prompt, onCancel, onSaved }: { prompt?: LibraryPrompt; onCancel: () => void; onSaved: (name: string) => void }) {
  const [name, setName] = useState(prompt?.name || "")
  const [title, setTitle] = useState(prompt?.title || "")
  const [description, setDescription] = useState(prompt?.description || "")
  const [tags, setTags] = useState((prompt?.tags || []).join(", "))
  const [tool, setTool] = useState(prompt?.tool || "")
  const [body, setBody] = useState(prompt?.body || "")
  const [length, setLength] = useState(prompt?.length || "")
  const [requires, setRequires] = useState((prompt?.requires || []).join("\n"))
  const [busy, setBusy] = useState(false)
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80)

  async function save(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      const n = prompt ? prompt.name : name || slug(title)
      const r = await api.libraryAct<{ version: number; changed: boolean; restored?: boolean; includedBy?: string[] }>({
        action: "save", name: n, title, description, tags, tool, body, length, requires: requires.split("\n").map((r) => r.trim()).filter(Boolean),
        ...(prompt ? { token: prompt.token } : { create: true }),
      })
      // Saving an archived prompt restores it, changed or not.
      const kept = prompt?.release.approved && r.changed ? { description: `Uses still get approved version ${prompt.release.approved.version} until you approve this one` } : undefined
      const taken = r.includedBy?.length ? { description: `${r.includedBy.join(", ")} include a prompt by this name and now include this one` } : undefined
      toast.success(prompt ? `${r.changed ? `Saved as version ${r.version}` : "No change to the text"}${r.restored ? "; restored from the archive" : ""}` : `Saved ${n}`, kept || taken)
      onSaved(n)
    } catch (err) {
      toast.error(errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <form onSubmit={save} className="space-y-2 rounded-md border p-3" aria-label={prompt ? `Edit ${prompt.name}` : "New prompt"}>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">Title</span>
          <Input className="h-8" value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={200} />
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">Name {prompt ? "(rename with ws library rename)" : "(lowercase, dashes)"}</span>
          <Input className="h-8 font-mono" value={prompt ? prompt.name : name} placeholder={slug(title) || "code-review"} disabled={!!prompt}
            onChange={(e) => setName(e.target.value)} pattern="[a-z0-9][a-z0-9\-]{0,79}" maxLength={80} />
        </label>
        <label className="space-y-1 text-xs sm:col-span-2">
          <span className="text-muted-foreground">When to use it</span>
          <Input className="h-8" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} />
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">Tags (comma-separated)</span>
          <Input className="h-8" value={tags} onChange={(e) => setTags(e.target.value)} />
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">Written for</span>
          <select className={`${FIELD} h-8 py-0`} value={tool} onChange={(e) => setTool(e.target.value)}>
            <option value="">Any agent</option>
            <option value="claude">Claude Code</option>
            <option value="codex">Codex</option>
            <option value="gemini">Gemini CLI</option>
          </select>
        </label>
      </div>
      <label className="block space-y-1 text-xs">
        <span className="text-muted-foreground">Prompt. <code>{"{{name}}"}</code> marks a value to fill in when it&apos;s used; <code>{"{{> other-prompt}}"}</code> includes another saved prompt (<code>{"{{> other-prompt@3}}"}</code> pins a version).</span>
        <textarea className={`${FIELD} min-h-48 font-mono text-xs leading-relaxed`} value={body} onChange={(e) => setBody(e.target.value)} required />
      </label>
      <div className="grid gap-2 sm:grid-cols-[14rem_1fr]">
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">Target length</span>
          <Input className="h-8" value={length} onChange={(e) => setLength(e.target.value)} maxLength={80} placeholder="e.g. 300-500 words" />
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">The output must have (one per line: <code>table: Col A | Col B</code>, <code>mention: phrase</code>, or plain words to check by hand)</span>
          <textarea className={`${FIELD} min-h-16 font-mono text-xs`} value={requires} onChange={(e) => setRequires(e.target.value)} />
        </label>
      </div>
      <div className="flex gap-2">
        <Button size="sm" type="submit" disabled={busy || !title.trim() || !body.trim()}>{prompt ? "Save new version" : "Save"}</Button>
        <Button size="sm" type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  )
}
