// Builds a resume prompt from the fact owners in docs/ARCHITECTURE.md. Fails loudly on any pointer
// that doesn't resolve, rather than quietly dropping it.
import { promises as fs, existsSync } from "node:fs"
import path from "node:path"
import os from "node:os"

import { getWorkstream, getProcedure, readOpen, readDecisions, fillVars, variablesIn, tildify, expand, LOCAL, parseMd, isProcedureName, PROC_DIR, isLive, itemTitle, itemMore } from "./store.mjs"
import { listProposals } from "./summarize.mjs"

// The command line that starts each tool with the prompt as its first message, or resumes
// an earlier session with the prompt appended. Gemini resumes by session id (0.70+).
// The prompt is the person's own text and may start with a dash (a Markdown list, a line
// like "--model=x"): `--` ends the options for claude and codex, and gemini takes it attached
// to its option, so no tool reads the prompt as an option.
export function launchArgv(tool, prompt, { resumeId = null, title = "" } = {}) {
  if (tool === "codex") return resumeId ? ["resume", resumeId, "--", prompt] : ["--", prompt]
  if (tool === "gemini") return resumeId ? ["--resume", resumeId, `--prompt-interactive=${prompt}`] : [`--prompt-interactive=${prompt}`]
  if (tool === "claude") return resumeId ? ["--resume", resumeId, "--", prompt] : ["-n", title, "--", prompt]
  throw new Error(`ws go can't launch ${tool}`)
}

// Claude names memory dirs after the cwd with every non-alphanumeric char → "-".
export function claudeProjectSlug(cwd) {
  return cwd.replace(/[^A-Za-z0-9]/g, "-")
}

function memorySlugOf(p) {
  const m = p.match(/\/projects\/([^/]+)\/memory\//) // ~/.claude or $CLAUDE_CONFIG_DIR
  return m ? m[1] : null
}

export function findSection(text, needle) {
  const lines = text.split("\n")
  let hit = -1
  lines.forEach((l, i) => {
    if (/^#{1,6}\s/.test(l) && l.toLowerCase().includes(needle.toLowerCase())) hit = i
  })
  if (hit < 0) return null
  const level = lines[hit].match(/^#+/)[0].length
  let end = lines.length
  for (let i = hit + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#{1,6})\s/)
    if (m && m[1].length <= level) { end = i; break }
  }
  return { heading: lines[hit].replace(/^#+\s*/, ""), body: lines.slice(hit, end).join("\n").trim() }
}

// Returns { problems: string[] } describing every pointer that fails to resolve.
export async function checkSources(ws) {
  const problems = []
  if (ws.cwd && !path.isAbsolute(ws.cwd)) {
    problems.push(`cwd must be an absolute folder, not "${ws.data.cwd}": sessions won't be matched until it is fixed (ws set ${ws.id} cwd=<folder>)`)
  } else if (ws.cwd) {
    try { await fs.access(ws.cwd) } catch { problems.push(`cwd does not exist: ${tildify(ws.cwd)}`) }
  }
  for (const s of ws.sources) {
    let text
    try { text = await fs.readFile(s.path, "utf-8") } catch {
      problems.push(`source missing: ${tildify(s.path)}`); continue
    }
    if (s.section && !findSection(text, s.section)) {
      problems.push(`no heading containing "${s.section}" in ${tildify(s.path)}`)
    }
  }
  if (ws.data.mirror) {
    try { await fs.access(expand(ws.data.mirror)) } catch { problems.push(`mirror doc missing: ${ws.data.mirror}`) }
  }
  if (ws.procedure) {
    try {
      const proc = await getProcedure(ws.procedure)
      const missing = variablesIn(proc.body + ws.input).filter((v) => !Object.hasOwn(ws.vars, v))
      if (missing.length) problems.push(`vars not set: ${missing.join(", ")}`)
    } catch (e) { problems.push(e.message) }
  }
  return problems
}

// Absolute paths mentioned in a source that no longer exist (pointer rot inside docs).
export async function stalePathsIn(file) {
  const text = await fs.readFile(file, "utf-8")
  const found = new Set()
  for (const m of text.matchAll(/`((?:~|\/Users\/|\/home\/)[^`\n*]+)`/g)) {
    const p = m[1].replace(/^~(?=\/)/, os.homedir()).replace(/[\s:,.]+$/, "")
    if (/[{}<>$*]/.test(p)) continue
    try { await fs.access(p) } catch { found.add(m[1]) }
  }
  return [...found]
}

// A procedure on its own, for a session that belongs to no workstream: its text with the
// values filled in. Fails, naming them, when a value it asks for wasn't given.
export async function composeProcedure(name, vars = {}) {
  if (!isProcedureName(name)) throw new Error(`"${name}" is not a procedure name (see \`ws procedures\`)`)
  // The file's own name, letter for letter: a disk that ignores case would otherwise take
  // TIDY for tidy here and not on another machine.
  let names = []
  // No folder means no procedures; a folder that can't be read says so.
  try { names = await fs.readdir(PROC_DIR) } catch (e) {
    if (e.code !== "ENOENT") throw new Error(`${tildify(PROC_DIR)} can't be read: ${e.code || e.message}`)
  }
  if (!names.includes(`${name}.md`)) throw new Error(`No procedure "${name}" (looked in ${tildify(path.join(PROC_DIR, `${name}.md`))})`)
  const proc = await getProcedure(name)
  if (!proc.body) throw new Error(`Procedure "${name}" is empty (${tildify(proc.file)})`)
  const asked = variablesIn(proc.body)
  // A value is put in as typed, once: {{…}} inside a value stays as it is.
  const extra = Object.keys(vars).filter((k) => !asked.includes(k))
  if (extra.length) throw new Error(`Procedure "${name}" has no {{${extra[0]}}}${asked.length ? `; it takes: ${asked.join(", ")}` : "; it takes no values"}`)
  const missing = asked.filter((k) => !Object.hasOwn(vars, k))
  if (missing.length) throw new Error(`Procedure "${name}" needs ${missing.map((k) => `${k}=…`).join(" ")}`)
  return { proc, text: fillVars(proc.body, vars) + "\n" }
}

/** @param {string} id @param {{ tool?: string, inline?: boolean }} [opts] */
export async function compose(id, { tool, inline = false } = {}) {
  const full = await getWorkstream(id)
  tool = tool || full.tool
  // With data synced across machines, a source (or the project folder) can live on another
  // machine: its folder doesn't exist here at all. That is listed in the prompt rather than
  // failing it; a missing file in a folder that does exist is still a broken pointer. The
  // project folder is tested itself: a project not cloned here usually has a parent that
  // exists (~/src is there, ~/src/site isn't).
  const away = (p) => LOCAL.enabled && !!p && !existsSync(path.dirname(p))
  const elsewhere = full.sources.filter((s) => away(s.path))
  const cwdAway = LOCAL.enabled && !!full.cwd && !existsSync(full.cwd)
  const ws = { ...full, sources: full.sources.filter((s) => !away(s.path)), cwd: cwdAway ? null : full.cwd }
  const problems = await checkSources(ws)
  if (problems.length) {
    throw new Error(`Can't compose ${id}:\n  - ${problems.join("\n  - ")}\nFix the pointers (ws doctor ${id}).`)
  }

  const vars = { title: ws.title, ...ws.vars }
  const read = []
  const included = []
  for (const s of ws.sources) {
    const name = path.basename(s.path)
    const memoryHere = memorySlugOf(s.path) && ws.cwd && memorySlugOf(s.path) === claudeProjectSlug(ws.cwd)
    const mustInline = inline || (s.role === "memory" && !(tool === "claude" && memoryHere))
    if (mustInline) {
      const raw = await fs.readFile(s.path, "utf-8")
      let body = parseMd(raw).content.trim()
      if (s.section) body = findSection(raw, s.section).body
      read.push(s.role === "memory"
        ? `- my memory note ${name} (included below)`
        : `- ${s.section ? `the latest "${s.section}" section of ` : ""}${tildify(s.path)} (included below)`)
      included.push(`### ${s.section ? `${findSection(raw, s.section).heading} — ` : ""}${tildify(s.path)}\n\n${body}`)
    } else if (s.role === "memory") {
      read.push(`- my memory note ${name} (${tildify(s.path)})`)
    } else if (s.section) {
      read.push(`- the latest "${s.section}" section in ${tildify(s.path)}`)
    } else {
      read.push(`- ${tildify(s.path)}${s.role ? ` (${s.role})` : ""}`)
    }
  }

  const parts = [`Continuing ${ws.title}.${ws.brief ? " " + ws.brief : ""}`]
  if (read.length) parts.push(`Read these first:\n${read.join("\n")}`)
  if (elsewhere.length || (full.cwd && !ws.cwd)) {
    parts.push(`Not on this machine (${LOCAL.machine}), so skipped:\n${[...(full.cwd && !ws.cwd ? [`- the project folder ${tildify(full.cwd)}`] : []), ...elsewhere.map((s) => `- ${tildify(s.path)}${s.role ? ` (${s.role})` : ""}`)].join("\n")}`)
  }
  // Only the input slot and procedure are templates. Items, decisions, the brief and logs
  // are free text, so a literal {{ … }} there (Liquid, Jinja) is left alone.
  const templated = [fillVars(ws.input, vars)]
  if (ws.procedure) templated.push(fillVars((await getProcedure(ws.procedure)).body, vars))
  const leftover = variablesIn(templated.join("\n"))
  if (leftover.length) throw new Error(`Unfilled vars in ${id}: ${leftover.join(", ")}`)
  parts.push(...templated)

  const decided = (await readDecisions(id)).decisions.filter((d) => d.active)
  if (decided.length) {
    parts.push("Decided (don't reopen these without new evidence; if something contradicts one, say so):\n" +
      decided.map((d) => `- ${d.id} ${d.text}${d.why ? `. Why: ${d.why}` : ""}${d.rejected ? `. Rejected: ${d.rejected}` : ""}`).join("\n"))
  }

  const { items } = await readOpen(id)
  const open = items.filter(isLive)
  const line = (i) => `- ${i.id} ${itemTitle(i)}${i.waiting ? ` (waiting on ${i.waiting})` : ""}${itemMore(i) ? ` [${itemMore(i)}]` : ""}`
  const next = open.filter((i) => i.mark === "next"), later = open.filter((i) => i.mark !== "next")
  if (next.length) parts.push("Next (marked by the user):\n" + next.map(line).join("\n"))
  if (later.length) parts.push("Still open:\n" + later.map(line).join("\n"))
  if (open.some((i) => itemMore(i))) {
    parts.push(`An item with [… characters] or [… notes] has more to read: \`ws_show\` with id "${id}" and items ["<ID>"], or \`ws item show ${id} <ID>\`.`)
  }

  // Prefer the newest session with a real summary; mention unsummarized ones after it.
  // A summary kept from an expired draft was never reviewed: it counts as no notes here.
  const isAuto = (l) => l.unreviewed === true || /^\(auto\)/.test(l.summary || "")
  const lastIdx = ws.logs.findLastIndex((l) => l.summary && !isAuto(l))
  const since = ws.logs.slice(lastIdx + 1).filter(isAuto)
  if (lastIdx >= 0) {
    const last = ws.logs[lastIdx]
    const when = String(last.ended || "").slice(0, 10)
    parts.push(`Last session (${[when, last.tool].filter(Boolean).join(", ")}): ${last.summary.split("\n")[0]}`)
  }
  if (since.length) {
    // Unreviewed drafts are model output from transcripts that may quote untrusted text, so
    // their wording never goes into the prompt (sent as the user's message); only a pointer.
    const drafts = new Set((await listProposals(id)).map((p) => p.session))
    parts.push(`Sessions since then with no notes (check their changes):\n` +
      since.slice(-3).map((l) =>
        `- ${String(l.ended || "").slice(0, 10)} ${l.tool || ""} "${l.title || "untitled"}"` +
          (l.unreviewed === true ? " (an unreviewed model summary is in its log)" : drafts.has(l.session) ? " (a machine-drafted summary is waiting for the user in `ws review`)" : ""),
      ).join("\n"))
  }

  parts.push(
    `When you finish, record changes in workstream "${id}" with the ws MCP tools ` +
    `(\`ws_item_close\`, \`ws_item_add\`, \`ws_decide\`, \`ws_log\`). If they aren't available, use the CLI from any folder:\n` +
    `- \`ws item close ${id} <ID>\` / \`ws item add ${id} "<text>" [--waiting <who>]\`\n` +
    `- \`ws decide ${id} "<decision>" --why "…" [--rejected "…"] [--supersedes <ID>]\` for settled choices\n` +
    `- \`ws log ${id} "<one-line summary>" --tool ${tool}\``,
  )
  if (included.length) parts.push(`## Included files\n\n${included.join("\n\n")}`)

  const text = parts.join("\n\n") + "\n"
  return { ws: full, tool, text }
}
