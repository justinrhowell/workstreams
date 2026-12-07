"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { api, type Library, type LibraryPrompt } from "./api"
import { LoadError, errorText } from "./load-error"

// The prompt library: saved prompts in this machine's SQLite database (ws library on the CLI,
// ws_library_* for agents). Search and tags narrow the list; a row opens to fill its {{vars}}
// and copy it, or to edit it as a new version.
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

function PromptDetail({ name, onChange, onClose }: { name: string; onChange: () => void; onClose: () => void }) {
  const [p, setP] = useState<LibraryPrompt | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [vars, setVars] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState(false)
  const read = useCallback(async () => {
    try { setP(await api.libraryPrompt(name)); setError(null) } catch (e) { setError(errorText(e)) }
  }, [name])
  useEffect(() => { const t = setTimeout(read, 0); return () => clearTimeout(t) }, [read])

  if (error) return <div className="p-3"><LoadError what={name} error={error} onRetry={read} /></div>
  if (!p) return <p role="status" className="p-3 text-xs text-muted-foreground">Loading…</p>
  if (editing) return <div className="border-t bg-muted/20 p-3"><PromptForm prompt={p} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); read(); onChange() }} /></div>

  // Only values the prompt shown asks for (a var removed in an edit is dropped), read as own
  // keys, so a var named like an object built-in ({{constructor}}) starts empty.
  const valueOf = (v: string) => (Object.hasOwn(vars, v) ? vars[v] : "")
  const missing = p.vars.filter((v) => !valueOf(v).length)
  async function copy() {
    try {
      const send = Object.fromEntries(p!.vars.map((v) => [v, valueOf(v)]))
      const r = await api.libraryAct<{ text: string }>({ action: "use", name, vars: send, version: p!.version })
      await navigator.clipboard.writeText(r.text)
      toast.success("Copied")
      onChange()
    } catch (e) { toast.error(errorText(e)) }
  }
  async function archive() {
    try {
      await api.libraryAct({ action: p!.archived ? "restore" : "archive", name })
      if (p!.archived) toast.success(`Restored ${name}`)
      else toast.success(`Archived ${name}`, { description: `Every version is kept; the Archived filter shows it` })
      onClose()
      onChange()
    } catch (e) { toast.error(errorText(e)) }
  }
  return (
    <div className="space-y-3 border-t bg-muted/20 p-3 text-sm">
      <div className="text-xs text-muted-foreground">
        v{p.version} · updated {p.updated.slice(0, 10)}{p.tool ? ` · for ${p.tool}` : ""}{p.last_used ? ` · last used ${p.last_used.slice(0, 10)}` : ""}
      </div>
      <pre className="max-h-80 overflow-auto whitespace-pre-wrap rounded-md border bg-background p-3 font-mono text-xs leading-relaxed">{p.body}</pre>
      {p.vars.length > 0 && (
        <div className="grid gap-2 sm:grid-cols-2">
          {p.vars.map((v) => (
            <label key={v} className="flex items-center gap-2 text-xs">
              <span className="w-24 shrink-0 truncate font-mono text-muted-foreground">{v}</span>
              <Input className="h-7" value={valueOf(v)} onChange={(e) => setVars({ ...vars, [v]: e.target.value })} />
            </label>
          ))}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={copy} disabled={missing.length > 0} title={missing.length ? `Fill in ${missing.join(", ")}` : "Fill in the values and copy"}>
          Copy{p.vars.length ? " filled in" : ""}
        </Button>
        <Button size="sm" variant="outline" onClick={() => setEditing(true)}>Edit</Button>
        <Button size="sm" variant="ghost" onClick={archive}>{p.archived ? "Restore" : "Archive"}</Button>
        <span className="ml-auto text-xs text-muted-foreground">
          Terminal: <code>ws library go {name}{p.vars.map((v) => ` ${v}=…`).join("")}</code>
        </span>
      </div>
    </div>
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
  const [busy, setBusy] = useState(false)
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80)

  async function save(e: React.FormEvent) {
    e.preventDefault()
    setBusy(true)
    try {
      const n = prompt ? prompt.name : name || slug(title)
      const r = await api.libraryAct<{ version: number; changed: boolean; restored?: boolean }>({
        action: "save", name: n, title, description, tags, tool, body,
        ...(prompt ? { token: prompt.token } : { create: true }),
      })
      // Saving an archived prompt restores it, changed or not.
      toast.success(prompt ? `${r.changed ? `Saved as version ${r.version}` : "No change to the text"}${r.restored ? "; restored from the archive" : ""}` : `Saved ${n}`)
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
        <span className="text-muted-foreground">Prompt. <code>{"{{name}}"}</code> marks a value to fill in when it&apos;s used.</span>
        <textarea className={`${FIELD} min-h-48 font-mono text-xs leading-relaxed`} value={body} onChange={(e) => setBody(e.target.value)} required />
      </label>
      <div className="flex gap-2">
        <Button size="sm" type="submit" disabled={busy || !title.trim() || !body.trim()}>{prompt ? "Save new version" : "Save"}</Button>
        <Button size="sm" type="button" variant="ghost" onClick={onCancel}>Cancel</Button>
      </div>
    </form>
  )
}
