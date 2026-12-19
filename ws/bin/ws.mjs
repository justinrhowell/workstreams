#!/usr/bin/env node
// ws: save and recall workstream state across Claude Code and Codex sessions.
import { spawn, spawnSync } from "node:child_process"
import { promises as fs, existsSync } from "node:fs"
import { parseArgs } from "node:util"
import readline from "node:readline/promises"
import path from "node:path"
import os from "node:os"
import * as store from "../lib/store.mjs"
import { compose, composeProcedure, checkSources, stalePathsIn, launchArgv } from "../lib/compose.mjs"
import * as capture from "../lib/capture.mjs"
import * as summarize from "../lib/summarize.mjs"
import { search, formatResult } from "../lib/search.mjs"
import { runEval } from "../lib/eval.mjs"
import { loadConfig } from "../lib/config.mjs"
import { renderUnit, systemdService } from "../lib/board-service.mjs"
import { fileURLToPath } from "node:url"
import { platformProblem, isWsl } from "../lib/platform.mjs"
import * as sync from "../lib/sync.mjs"
import { waitingItems, markedItems, ageOf } from "../lib/waiting.mjs"
import * as groups from "../lib/groups.mjs"
import { resumePlan, resumeArgv, fmtAge, fmtBytes } from "../lib/resume.mjs"
import { mergeWorkstream, describeMerge, moveItem } from "../lib/combine.mjs"
// The prompt library (lib/library.mjs) loads node:sqlite, so it is imported only by `ws library`.
const library = () => import("../lib/library.mjs")

const HELP = `ws: workstream state for Claude Code, Codex and Gemini CLI   (data: ${store.tildify(store.ROOT)})

  ws setup [--claude] [--codex] [--gemini] [--dry-run] [--no-link] [--no-hooks] [--no-mcp] [--no-skill]
                                   create the data folder, put ws on PATH, add hooks + MCP to Claude Code / Codex / Gemini CLI,
                                   and the /park skill to Claude Code when it has none
  ws setup --uninstall [--dry-run] remove ws's hooks, MCP entries, CLI link and its /park skill (your data is kept)
  ws                               pick a workstream, then \`go\`
  ws ls [STATUS…] [--all] [--group G | --ungrouped] [--flat] [--json]
                                   list workstreams under their groups (active + waiting; --all adds parked/done/archived;
                                   \`ws ls parked done\` lists those; --flat drops the group headings). Also: ws list
  ws groups [--all] [--json]       the groups, with how many workstreams each holds (--all counts archived ones)
  ws group set <group> <id…>       put workstreams in a group (the group exists once something is in it)
  ws group clear <id…>             take workstreams out of their group
  ws group rename <old> <new>      rename a group; onto another group's name, it joins the two
  ws show <id>                     brief, open items, recent sessions
  ws find <words…> [--ws ID] [--kind item,decision,log,workstream,inbox] [--current] [--limit N] [--json]
                                   search titles, items, decisions, session logs and the inbox ("quoted phrase"; BG-3 finds that ID)
  ws prompt <id> [--tool codex] [--inline] [--no-copy]
                                   print the resume prompt and copy it to the clipboard
  ws go <id> [--claude|--codex|--gemini] [--resume]
                                   edit the prompt (fill the input slot), then launch in cwd
                                   (--resume: the last session if it ended in the last 12h, with the prompt added)
  ws resume <id> [--claude|--codex|--gemini] [--print]
                                   reopen the workstream's last session as it was, however old, in the folder it
                                   runs from; says when a fresh ws go would serve better.
                                   --print shows the command instead of running it
  ws procedures [NAME] [--json]    the procedures (reusable instructions any workstream can name); NAME prints one
  ws go --procedure NAME [var=value…] [--claude|--codex|--gemini]
  ws prompt --procedure NAME [var=value…] [--no-copy]
                                   run a procedure on its own, in this folder, tied to no workstream: the session
                                   is filed like any other started here (in a workstream's folder, under it)
  ws library [ls] [--tag T] [--all] [--json]
                                   the prompt library: saved prompts in a SQLite database on this machine
                                   (also: ws lib). --all lists archived prompts
  ws library show <name>[@N] [--json] | find <words…> [--tag T] | tags | history <name>
  ws library add <name> [--title T] [--description D] [--tag a,b] [--tool claude|codex|gemini] [--text T | --file F]
                    [--length "300-500 words"] [--require "table: A | B" --require "mention: X" …]
  ws library edit <name> [same options]   save a new version (no --text/--file and nothing else: opens $EDITOR)
                                   {{> other-prompt}} includes another prompt; {{> other@3}} pins its version
  ws library approve <name>[@N] [--note T] [--hash H]   make a version the release that use, go and agents get
                                   (--hash: the draft hash show printed; refused if the text changed since)
  ws library use <name> [var=value…] [--no-copy] [--draft]   print the release with {{vars}} filled and copy it
  ws library go <name> [var=value…] [--claude|--codex|--gemini] [--draft]   edit it, then start a session here
  ws library test <name>[@N] [var=value…] [--input file …] [--release]   run the draft on sample inputs (llm in config.json)
  ws library runs <name> | run <id> | diff <name@2> <name@3> | diff <run id> <run id>
  ws library rate <name> <1-5> [--note T] [--run id | --use id] | feedback <name> | suggest <name>
  ws library rename <old> <new> | rm <name> | restore <name> | purge <name> --yes
  ws library export <dir> [--all] [--force] | import <file.md|dir>
                                   move prompts between machines as markdown (the database itself never syncs)
  ws new <id> --title T --cwd DIR [--group G] [--prefix P] [--tool claude|codex|gemini]
  ws merge <from> <into> [--dry-run] [--yes] [--across-shares] [--json]
                                   fold one workstream into another: items, decisions, session logs and drafts move
                                   (new IDs, old ones still found by ws find); <from> goes to the trash, restorable
  ws archive <id> | ws unarchive <id>   hide a finished workstream (kept; unarchive restores its status)
  ws delete <id> [--yes]           move it to the trash (restorable)
  ws trash [restore <name> | empty [<name>] --yes]
  ws set <id> key=value ...        e.g. status=waiting "waiting_on=client: next batch"
  ws next [<id>] [--all] [--json]  the items marked next, across workstreams: what to work on now
  ws ideas [<id>] [--all] [--json] the ideas kept for later (not counted as open work)
  ws item add <id> "title" [--waiting WHO] [--note N] [--next | --idea]
                                   a title over 200 characters is cut and the rest kept as a note
  ws item show <id> <ITEM…>        an item whole, with its notes
  ws item note <id> <ITEM> "text"  add a dated note under an item
  ws item next|idea|open <id> <ITEM…>   mark items next (at most 3 per workstream) or idea, or take the mark off
  ws item close <id> <ITEM> [--session S] [--note N]
  ws item edit <id> <ITEM> [--text T] [--waiting WHO] [--note N]
  ws item move <id> <ITEM> <to> [--across-shares]
                                   move one item to another workstream (new ID there; the old one still finds it)
  ws item dates [<id>]             date items added before ws recorded dates, from the session logs that added them
  ws waiting [WHO] [--me] [--all] [--limit N] [--json]
                                   open items that wait on someone, by person, oldest first (--me: on you; --all adds parked)
  ws decide <id> "decision" [--why W] [--rejected "A; B"] [--evidence E] [--supersedes ID]
  ws decisions <id> [--all]        settled choices (--all includes superseded)
  ws log <id> "summary" [--tool T] [--session S] [--closed A-1,A-2] [--added A-3]
  ws doctor [id]                   check every pointer resolves; flag dead paths inside sources, shared item prefixes,
                                   folders that contain other workstreams', and open items in done or archived workstreams
  ws doctor --overlap [--json]     only what overlaps: shared folders and prefixes, hidden open items, no group
  ws mirror <id> [file] [--force]  opt in: keep a generated open-items block in a project doc
  ws inbox [--all]                 sessions that ended outside any workstream in the last 14 days (--all: older ones too)
  ws inbox assign <n> <id> ["summary"] | ws inbox new <n> <id> | ws inbox ignore <n> [--cwd] | ws inbox clear
  ws inbox relink [--dry-run]      file rows whose session logged its notes to one workstream under that workstream
  ws refile <session> <id|inbox> [--from ID] [--dry-run] [--across-shares]
                                   move a session filed under the wrong workstream to the right one, or back to the inbox
  ws refile --relink [--dry-run] [--include-older]
                                   refile every session its folder filed that logged its notes to one other workstream;
                                   sessions from before 0.7 (how they were filed isn't recorded) only with --include-older
  ws review                        model-drafted proposals for sessions that ended without notes
  ws review show <n> | accept <n> [--no-close] [--no-add] [--no-decide] [--no-summary] [--confirm ID,…] [--confirm-decision K,…] | reject <n>
  ws review move <n> <id|inbox>    the session isn't that workstream's: refile it (its draft is dropped, a new one is drafted there)
  ws tidy [--dry-run] [--days N]   let drafts nobody reviewed in 14 days lapse: the summary stays in the session's log,
                                   marked unreviewed, and nothing it proposed is applied. Runs by itself once a day
                                   ("expireDays" in config.json; 0 turns it and the inbox's limit off)
  ws summarize --drain             process the summary queue now (needs llm.url in config.json)
  ws summarize --requeue           retry jobs that failed 5 times (bad model output)
  ws summarize <id> --session S    queue one linked session for a proposal
  ws eval [--runs N] [--case NAME]  score the summarizer on real sessions in $WS_ROOT/eval; fails below the floors
  ws stale [--days N]              active/waiting workstreams with no session in N days (default 7)
  ws board [--no-open]             open the board (starts the background service if installed, else a dev server)
  ws board --install | --uninstall install/remove the background service (starts at login; 127.0.0.1:3311)
  ws board --rebuild | --status    rebuild after updating ws, then restart; or show service state
  ws board --dev [--port N]        run a dev server in this terminal instead
  ws version                       the version of ws on this machine
  ws hook <claude|codex|gemini> <start|end|prompt>  hook entry point (reads the hook JSON on stdin; never fails)
  ws sync [--status] [--quiet]     share the data with your other machines through git (docs/SYNC.md); runs by
                                   itself after writes once sync is set up in config.json
  ws sync --install | --uninstall  also sync every 2 minutes in the background (launchd / systemd user timer)
`

const { values: opt, positionals: args } = parseArgs({
  allowPositionals: true,
  strict: false,
  options: {
    all: { type: "boolean" }, tool: { type: "string" }, inline: { type: "boolean" },
    "no-copy": { type: "boolean" }, codex: { type: "boolean" }, claude: { type: "boolean" }, gemini: { type: "boolean" },
    resume: { type: "boolean" }, title: { type: "string" }, cwd: { type: "string" },
    group: { type: "string" }, prefix: { type: "string" }, waiting: { type: "string" },
    session: { type: "string" }, force: { type: "boolean" }, drain: { type: "boolean" }, quiet: { type: "boolean" },
    port: { type: "string" }, install: { type: "boolean" }, uninstall: { type: "boolean" }, rebuild: { type: "boolean" }, status: { type: "boolean" }, dev: { type: "boolean" }, yes: { type: "boolean", short: "y" }, runs: { type: "string" }, case: { type: "string" }, "confirm-decision": { type: "string" }, "no-decide": { type: "boolean" }, why: { type: "string" }, rejected: { type: "string" }, evidence: { type: "string" }, supersedes: { type: "string" }, requeue: { type: "boolean" }, confirm: { type: "string" }, "no-open": { type: "boolean" }, "no-close": { type: "boolean" }, "no-add": { type: "boolean" }, add: { type: "boolean" }, "no-summary": { type: "boolean" }, days: { type: "string" }, note: { type: "string" }, text: { type: "string" },
    closed: { type: "string" }, added: { type: "string" }, ws: { type: "string" }, kind: { type: "string" }, current: { type: "boolean" }, limit: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
    "dry-run": { type: "boolean" }, "no-link": { type: "boolean" }, "no-hooks": { type: "boolean" }, "no-mcp": { type: "boolean" }, "no-skill": { type: "boolean" },
    wait: { type: "string" }, me: { type: "boolean" },
    ungrouped: { type: "boolean" }, flat: { type: "boolean" }, "across-shares": { type: "boolean" },
    procedure: { type: "string" }, print: { type: "boolean" },
    tag: { type: "string" }, description: { type: "string" }, file: { type: "string" },
    length: { type: "string" }, require: { type: "string", multiple: true }, input: { type: "string", multiple: true },
    draft: { type: "boolean" }, release: { type: "boolean" }, hash: { type: "string" }, run: { type: "string" }, use: { type: "string" },
    next: { type: "boolean" }, idea: { type: "boolean" },
    overlap: { type: "boolean" }, from: { type: "string" }, relink: { type: "boolean" }, "include-older": { type: "boolean" },
  },
})

// `ws ls | head` closes the pipe early; that is not an error.
process.stdout.on("error", (e) => { if (e.code === "EPIPE") process.exit(0); throw e })

const RESUME_WINDOW_H = 12
const dim = (s) => (process.stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s)
const bold = (s) => (process.stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s)
const need = (v, what) => { if (!v) die(`missing ${what}\n\n${HELP}`); return v }
function die(msg) { console.error(msg); process.exit(1) }
const ago = (ms) => {
  const h = (Date.now() - ms) / 36e5
  return h < 1 ? `${Math.round(h * 60)}m` : h < 48 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`
}

async function counts() {
  const broken = []
  const [inbox, props, queue, failed] = await Promise.all([capture.listInbox({ broken, recent: true }), summarize.listProposals(undefined, { broken }), summarize.listQueue(), summarize.listFailed()])
  reportBroken(broken)
  const bits = [inbox.length && `${inbox.length} in inbox (ws inbox)`, props.length && `${props.length} to review (ws review)`, queue.length && `${queue.length} queued`,
    failed.length && `${failed.length} summaries failed (ws summarize --requeue)`].filter(Boolean)
  return bits.length ? dim(bits.join(" · ")) : ""
}

// Workstreams that couldn't be read are skipped everywhere; say so wherever a person looks.
function reportBroken(broken) {
  for (const b of broken) console.error(`✗ ${b.id}: ${b.error} (skipped; fix the file or run ws doctor)`)
}

// --group needs a name: with none after it, the option parser hands back `true`.
function groupOpt() {
  if (opt.group === undefined) return undefined
  if (typeof opt.group !== "string" || !opt.group.trim()) die("--group needs a name (see `ws groups`)")
  return opt.group
}

const lsRow = (w, open) =>
  `${bold(w.id.padEnd(26))} ${w.status.padEnd(8)} ${String(open).padStart(2)} open  ${dim(ago(w.lastActivity).padStart(4))}  ${w.title}` +
  (w.waiting_on ? dim(`  — waiting on ${w.waiting_on}`) : "")

// Returns the workstreams in the order printed (the picker counts along that order).
async function cmdLs(statuses = []) {
  const broken = []
  const all = await store.listWorkstreams({ broken })
  reportBroken(broken)
  for (const s of statuses) if (!store.STATUSES.includes(s)) die(`ws ls: "${s}" isn't a status (${store.STATUSES.join(", ")}). To list one group: ws ls --group ${s}`)
  const group = groupOpt()
  if (group !== undefined && opt.ungrouped) die("--group and --ungrouped can't be used together")
  const inScope = (w) => (group === undefined || groups.groupKey(w.group) === groups.groupKey(group)) && (!opt.ungrouped || !w.group)
  const inStatus = (w) => (statuses.length ? statuses.includes(w.status) : opt.all || ["active", "waiting"].includes(w.status))
  const shown = all.filter((w) => inScope(w) && inStatus(w))
  const openOf = async (w) => (await store.readOpen(w.id)).items.filter(store.isLive).length
  // Group headings unless one group (or none) was asked for, or no workstream shown has one.
  const sections = groups.groupsOf(shown)
  const grouped = !opt.flat && group === undefined && !opt.ungrouped && sections.some((g) => g.key)
  const ordered = grouped ? sections.flatMap((g) => g.workstreams) : shown
  if (opt.json) {
    const rows = []
    for (const w of ordered) rows.push({ id: w.id, title: w.title, group: w.group, status: w.status, waiting_on: w.waiting_on, open: await openOf(w), last_activity: new Date(w.lastActivity).toISOString(), cwd: w.cwd ? store.tildify(w.cwd) : "" })
    console.log(JSON.stringify(rows, null, 2))
    return ordered
  }
  if (!all.length) return console.log(`No workstreams yet. Create one: ws new <id> --title "…" --cwd <dir>`)
  if (!shown.length) {
    const hidden = all.filter(inScope).length
    const what = group !== undefined ? ` in group "${group}"` : opt.ungrouped ? " without a group" : ""
    if (group !== undefined && !hidden) return console.log(`No group "${group}". See: ws groups`)
    let left = 0
    if (hidden && !statuses.length && !opt.all) for (const w of all.filter(inScope)) left += await openOf(w)
    return console.log(`No ${statuses.length ? statuses.join(" or ") : "active or waiting"} workstreams${what}.${hidden && !statuses.length && !opt.all ? ` ${hidden} parked, done or archived${left ? `, with ${left} open item${left === 1 ? "" : "s"}` : ""}: add --all` : ""}`)
  }
  for (const [n, g] of (grouped ? sections : [{ workstreams: shown }]).entries()) {
    if (grouped) console.log(`${n ? "\n" : ""}${bold(g.name || "(no group)")}  ${dim(String(g.workstreams.length))}`)
    for (const w of g.workstreams) console.log(lsRow(w, await openOf(w)))
  }
  // Open items in workstreams this listing leaves out would otherwise be out of sight.
  if (!statuses.length && !opt.all) {
    const hidden = []
    for (const w of all.filter((w) => inScope(w) && !inStatus(w))) { const n = await openOf(w); if (n) hidden.push({ status: w.status, n }) }
    if (hidden.length) {
      const by = store.STATUSES.map((st) => [st, hidden.filter((h) => h.status === st)]).filter(([, hs]) => hs.length)
        .map(([st, hs]) => `${hs.reduce((a, h) => a + h.n, 0)} in ${hs.length} ${st}`).join(", ")
      console.log(dim(`\nNot listed: ${hidden.reduce((a, h) => a + h.n, 0)} open item${hidden.reduce((a, h) => a + h.n, 0) === 1 ? "" : "s"} (${by}). ws ls --all`))
    }
  }
  const c = await counts()
  if (c) console.log(`\n${c}`)
  return ordered
}

async function cmdGroups() {
  const broken = []
  const all = await store.listWorkstreams({ broken })
  reportBroken(broken)
  const rows = await groups.groupSummary(all, { all: !!opt.all })
  if (opt.json) return console.log(JSON.stringify(rows.map((r) => ({ group: r.name, total: r.total, counts: r.counts, open: r.open, last_activity: new Date(r.lastActivity).toISOString(), workstreams: r.ids })), null, 2))
  if (!rows.some((r) => r.name)) {
    return console.log(`No groups yet${rows.length ? ` (${rows[0].total} workstream${rows[0].total === 1 ? "" : "s"} without one)` : ""}. Make one by putting workstreams in it: ws group set <group> <id…>`)
  }
  const width = Math.max(10, ...rows.map((r) => (r.name || "(no group)").length))
  for (const r of rows) {
    const by = store.STATUSES.filter((s) => r.counts[s]).map((s) => `${r.counts[s]} ${s}`).join(" · ")
    console.log(`${bold((r.name || "(no group)").padEnd(width))}  ${String(r.total).padStart(3)}  ${by.padEnd(44)} ${String(r.open).padStart(3)} open  ${dim(ago(r.lastActivity).padStart(4))}`)
  }
  console.log(dim(`\nws ls --group <group> · ws ls --ungrouped · ws group set <group> <id…> · ws group rename <old> <new>`))
}

async function cmdGroup(sub, rest) {
  if (sub === "set" || sub === "add") {
    const name = store.oneLine(need(rest[0], "<group>"))
    if (!name) die("group name is empty (to take workstreams out of their group: ws group clear <id…>)")
    const r = await groups.setGroup(need(rest.length > 1 && rest.slice(1), "<id…>"), name)
    console.log(`${bold(r.group)}: ${r.changed.length ? `added ${r.changed.join(", ")}` : "nothing to change"}${r.unchanged.length ? dim(`  (already there: ${r.unchanged.join(", ")})`) : ""}`)
    if (r.group !== name) console.log(dim(`Stored as "${r.group}", the spelling the group already uses. To change it: ws group rename ${JSON.stringify(r.group)} ${JSON.stringify(name)}`))
  } else if (sub === "clear" || sub === "remove" || sub === "rm") {
    const r = await groups.setGroup(need(rest.length && rest, "<id…>"), "")
    console.log(r.changed.length ? `No group now: ${r.changed.join(", ")}` : "None of them was in a group.")
  } else if (sub === "rename") {
    const r = await groups.renameGroup(need(rest[0], "<old>"), need(rest[1], "<new>"))
    console.log(r.changed.length ? `${bold(r.group)}: ${r.changed.length} workstream${r.changed.length === 1 ? "" : "s"} ${r.joined ? "now in one group" : "renamed"} (${r.changed.join(", ")})` : `Every workstream in it is already under "${r.group}".`)
  } else if (!sub || sub === "ls") {
    await cmdGroups()
  } else die(`unknown: ws group ${sub}. Use: ws group set <group> <id…> | clear <id…> | rename <old> <new>. To list one group: ws ls --group ${sub}`)
}

async function cmdShow(id) {
  const w = await store.getWorkstream(id)
  console.log(`${bold(w.title)}  ${dim(`[${w.status}] ${w.group}`)}`)
  if (w.waiting_on) console.log(`waiting on: ${w.waiting_on}`)
  if (w.cwd) console.log(`cwd: ${store.tildify(w.cwd)}`)
  if (w.brief) console.log(`\n${w.brief}`)
  const { items } = await store.readOpen(id)
  console.log(`\n${bold("Open")}`)
  const row = (i) => console.log(`  ${i.id.padEnd(6)} ${i.mark === "next" ? bold("[next] ") : ""}${store.itemTitle(i)}${i.waiting ? dim(`  @${i.waiting}`) : ""}${i.added ? dim(`  · ${ageOf(i.added)}`) : ""}${store.itemMore(i) ? dim(`  · ${store.itemMore(i)}`) : ""}`)
  const open = items.filter(store.isLive), ideas = items.filter(store.isIdea)
  for (const i of [...open.filter((i) => i.mark === "next"), ...open.filter((i) => i.mark !== "next")]) row(i)
  if (open.some(store.itemMore)) console.log(dim(`  (ws item show ${id} <ITEM> shows one whole)`))
  if (ideas.length) console.log(dim(`\n  ${ideas.length} idea${ideas.length === 1 ? "" : "s"}, not counted as open: ws ideas ${id}`))
  const decided = (await store.readDecisions(id)).decisions.filter((d) => d.active)
  if (decided.length) {
    console.log(`\n${bold("Decided")}`)
    for (const d of decided) console.log(`  ${d.id.padEnd(8)} ${d.text}${d.why ? dim(`  — ${d.why}`) : ""}`)
  }
  if (w.logs.length) {
    console.log(`\n${bold("Recent sessions")}`)
    for (const l of w.logs.slice(-5)) console.log(`  ${String(l.ended || "").slice(0, 10)} ${dim((l.tool || "").padEnd(6))} ${store.lapsedSummary(l) ? dim("(model summary, not reviewed) ") : ""}${String(store.lapsedSummary(l) || l.summary).split("\n")[0]}${l.session ? dim(`  ${store.sessionTag(l.session)}`) : ""}`)
  }
}

// Clipboard and browser helpers: macOS, Linux (Wayland or X11) and Windows.
function copy(text) {
  // Under WSL, Windows' clip.exe is the fallback when no Linux clipboard tool is set up.
  const tools = process.platform === "darwin" ? [["pbcopy"]]
    : [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"], ...(isWsl() ? [["clip.exe"]] : [])]
  for (const [cmd, ...a] of tools) {
    const r = spawnSync(cmd, a, { input: text })
    if (!r.error && r.status === 0) return true
  }
  return false
}

function openUrl(url) {
  if (opt["no-open"]) return
  // Under WSL, open in the Windows browser (wslview from wslu, else explorer.exe).
  const tools = process.platform === "darwin" ? [["open"]] : isWsl() ? [["wslview"], ["explorer.exe"]] : [["xdg-open"]]
  for (const [cmd, ...a] of tools) {
    const r = spawnSync(cmd, [...a, url], { stdio: "ignore" })
    // explorer.exe exits 1 even when it opened the page; only a missing command moves on.
    if (!r.error) return
  }
}

// --procedure NAME [var=value…]: a procedure on its own. Anything else after it is a mistake
// worth naming: a workstream id there would be dropped without a word.
function procedureArgs(cmd, rest) {
  // With nothing after it the parser hands back `true`, or the next option as if it were the
  // name. The name is the file's, letter for letter (its own spaces too); site-qa.md means site-qa.
  const name = typeof opt.procedure === "string" ? opt.procedure.replace(/\.md$/, "") : ""
  // A name may start with a dash (--procedure=-draft) when that file is there.
  const isOption = name.startsWith("-") && !existsSync(path.join(store.PROC_DIR, `${name}.md`))
  if (!name.trim() || isOption) die("--procedure needs a name (see `ws procedures`)")
  if (opt.resume) die(`ws ${cmd} --procedure starts a new session; --resume is for a workstream (ws go <id> --resume)`)
  // An option that would be dropped without a word is refused instead.
  const takes = cmd === "go" ? ["procedure", "claude", "codex", "gemini", "tool", "help"] : ["procedure", "no-copy", "help"]
  const bad = Object.keys(opt).filter((k) => !takes.includes(k))
  if (bad.length) die(`ws ${cmd} --procedure doesn't take ${bad.map((b) => `--${b}`).join(", ")}`)
  // Null-prototype: a value named like something every object has (constructor, __proto__) is just a value.
  const vars = Object.create(null)
  for (const a of rest) {
    const m = /^([\w.-]+)=([\s\S]*)$/.exec(a)
    if (!m) die(`ws ${cmd} --procedure runs the procedure on its own, for no workstream, and takes only var=value after it (got "${a}").\nFor a workstream: ws ${cmd} ${a}  (it uses the procedure its WORKSTREAM.md names)`)
    vars[m[1]] = m[2]
  }
  return { name, vars }
}

async function cmdProcedures(name) {
  const list = await store.listProcedures()
  const dir = store.tildify(store.PROC_DIR)
  if (name) {
    name = name.replace(/\.md$/, "")
    const p = list.find((x) => x.name === name)
    if (!p) die(`No procedure "${name}" in ${dir}${list.length ? `. There ${list.length === 1 ? "is" : "are"}: ${list.map((x) => x.name).join(", ")}` : ""}`)
    if (p.error) die(`${store.tildify(p.file)} can't be read: ${p.error}`)
    if (opt.json) return console.log(JSON.stringify(p, null, 2))
    console.log(dim(`${store.tildify(p.file)}${p.description ? `\n${p.description}` : ""}${p.vars.length ? `\nneeds: ${p.vars.join(", ")}` : ""}\n`))
    return console.log(p.body)
  }
  // A Map: a procedure may be named like something every object has (constructor, toString).
  const users = new Map(), broken = []
  for (const w of await store.listWorkstreams({ logs: false, broken })) {
    if (typeof w.procedure === "string" && w.status !== "archived") users.set(w.procedure, [...(users.get(w.procedure) || []), w.id])
  }
  for (const ids of users.values()) ids.sort() // by id, whatever order the workstreams were last touched in
  if (opt.json) return console.log(JSON.stringify(list.map(({ body, ...p }) => ({ ...p, used_by: users.get(p.name) || [] })), null, 2))
  reportBroken(broken) // their procedures aren't counted below
  if (!list.length) {
    return console.log(`No procedures yet. A procedure is a file of instructions for a kind of work, kept in ${dir}/<name>.md;\n{{name}} in it marks a value to fill in. A workstream uses one by naming it (procedure: <name> in its WORKSTREAM.md),\nand \`ws go --procedure <name>\` runs one on its own in any folder.`)
  }
  const wide = Math.max(...list.map((p) => p.name.length))
  for (const p of list) {
    if (p.error) { console.log(`${bold(p.name.padEnd(wide))}  ${dim(`can't be read: ${p.error}`)}`); continue }
    const by = users.get(p.name) || []
    const notes = [p.vars.length ? `needs ${p.vars.join(", ")}` : "", by.length ? `used by ${by.length > 3 ? `${by.length} workstreams` : by.join(", ")}` : ""].filter(Boolean)
    console.log(`${bold(p.name.padEnd(wide))}  ${p.description || dim("(no description)")}${notes.length ? dim(`  — ${notes.join("; ")}`) : ""}`)
  }
  console.log(dim(`\nws procedures <name> · ws go --procedure <name> [var=value…] · they are files in ${dir}`))
}

async function cmdPrompt(id) {
  const { text } = await compose(id, { tool: opt.tool, inline: opt.inline })
  process.stdout.write(text)
  if (!opt["no-copy"] && copy(text)) console.error(dim("\n(copied to clipboard)"))
}

async function ask(q) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try { return (await rl.question(q)).trim() } finally { rl.close() }
}

// Tools `ws go` can launch, with the argv shape each one takes.
const LAUNCHABLE = ["claude", "codex", "gemini"]
const TOOLS = LAUNCHABLE

const toolOpt = () => {
  const tool = opt.codex ? "codex" : opt.claude ? "claude" : opt.gemini ? "gemini" : opt.tool || undefined
  if (tool && !TOOLS.includes(tool)) die(`--tool must be one of ${TOOLS.join(", ")}`)
  return tool
}

// The prompt in the user's editor; returns what they left. `line` puts the cursor there
// where the editor supports +LINE.
async function editPrompt(name, text, line = 0, what = "launching") {
  // The prompt can hold inlined notes and sources: it goes in a folder only this user can
  // read (mkdtemp makes it 0700; the file is 0600), and the folder is removed however the
  // editor ends.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ws-go-"))
  const tmp = path.join(dir, `${name}.md`)
  let ed, edited = ""
  try {
    await fs.writeFile(tmp, text, { mode: 0o600, flag: "wx" })
    // $VISUAL, then $EDITOR, then nano. Run through the shell so quoted paths and
    // arguments in the variable ("code --wait", "/Applications/My Editor/bin/ed") work.
    const editor = process.env.VISUAL || process.env.EDITOR || "nano"
    const edArgs = /(^|\/)(nano|vim?|nvim|emacs|micro)['"]?$/.test(editor.trim().split(/\s+/)[0]) && line > 0 ? [`+${line}`, tmp] : [tmp]
    ed = spawnSync("sh", ["-c", `${editor} "$@"`, "ws-editor", ...edArgs], { stdio: "inherit" })
    if (ed.status === 0) edited = (await fs.readFile(tmp, "utf-8")).trim()
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
  if (ed.status !== 0) die(`editor exited with ${ed.status ?? ed.signal}; not ${what}`)
  if (!edited) die(`Prompt is empty; not ${what}.`)
  return edited
}

function launch(t, argv, cwd, env) {
  const r = spawnSync(t, argv, { stdio: "inherit", cwd, env })
  if (r.error) die(r.error.code === "ENOENT" ? `Couldn't start ${t}: it isn't on your PATH.` : `Couldn't start ${t}: ${r.error.message}`)
  // Killed by a signal: exit the way a shell reports it (128 + the signal's number).
  process.exit(r.status ?? 128 + (os.constants.signals[r.signal] || 0))
}

// A procedure on its own: edited, then started here, for no workstream. WS_ID is not passed
// on (also not one this shell inherited), so the session is filed as any session started
// in this folder is.
async function cmdGoProcedure(rest) {
  const { name, vars } = procedureArgs("go", rest)
  const t = toolOpt() || "claude"
  const { text } = await composeProcedure(name, vars)
  const edited = await editPrompt(name, text)
  const cwd = process.cwd()
  const env = { ...process.env }
  delete env.WS_ID
  // ws ties the session to nothing; the folder still decides, as for any session started here.
  const owner = capture.matchWorkstream(await store.listWorkstreams({ logs: false }), cwd).link
  console.error(dim(`→ ${t} in ${store.tildify(cwd)} (procedure ${name}; ${owner ? `this folder is ${owner}'s, so the session starts with its open items and is filed under it` : "tied to no workstream; the session is filed like any other started here"})`))
  launch(t, launchArgv(t, edited, { title: name }), cwd, env)
}

async function cmdPromptProcedure(rest) {
  const { name, vars } = procedureArgs("prompt", rest)
  const { text } = await composeProcedure(name, vars)
  process.stdout.write(text)
  if (!opt["no-copy"] && copy(text)) console.error(dim("\n(copied to clipboard)"))
}

async function cmdGo(id) {
  if (opt.print) die(`--print goes with \`ws resume\`, not \`ws go\`.`)
  const tool = toolOpt()
  const { ws, tool: t, text } = await compose(id, { tool, inline: opt.inline })
  if (!LAUNCHABLE.includes(t)) die(`ws go can't launch ${t} yet. Run \`ws prompt ${id} --tool ${t}\` and paste the prompt, or use --tool claude|codex|gemini.`)
  // Put the cursor on the input slot.
  const slotLine = text.split("\n").findIndex((l) => l.includes(store.fillVars(ws.input, { title: ws.title, ...ws.vars }).split("\n")[0])) + 1
  const edited = await editPrompt(id, text, slotLine)
  if (edited === text.trim() && /\[[^\]]*\]/.test(ws.input)) {
    const a = await ask("The input slot wasn't filled. Launch anyway? [y/N] ")
    if (!/^y/i.test(a)) die("Not launched.")
  }

  let resumeId = null
  let cwd = ws.cwd || process.cwd()
  if (opt.resume) {
    const plan = await resumePlan(ws, t)
    const fresh = plan?.session && !plan.skipped && plan.ageH != null && plan.ageH < RESUME_WINDOW_H
    // A session resumed from another folder carries on there, so start it where it was working.
    if (fresh) { resumeId = plan.session; cwd = plan.cwd }
    else if (plan && !plan.session) console.error(dim(`None of ${id}'s last ${plan.skipped.looked} ${t} sessions has a transcript on this machine; starting fresh.`))
    else if (plan?.skipped) console.error(dim(`The newest ${t} session ran elsewhere (no transcript here); starting fresh. (\`ws resume ${id}\` offers the older one from ${fmtAge(plan.ageH ?? 0)} ago.)`))
    else console.error(dim(`No ${t} session in the last ${RESUME_WINDOW_H}h; starting fresh.${plan?.session ? ` (\`ws resume ${id}\` reopens the one from ${fmtAge(plan.ageH ?? 0)} ago.)` : ""}`))
  }
  const argv = launchArgv(t, edited, { resumeId, title: ws.title })
  console.error(dim(`→ ${t}${resumeId ? ` (resume ${resumeId.slice(0, 8)})` : ""} in ${store.tildify(cwd)}`))
  launch(t, argv, cwd, { ...process.env, WS_ID: id })
}

// The workstream's last session, reopened as it was. No prompt is added: the SessionStart hook
// gives it the current open items, which other sessions may have changed since.
async function cmdResume(id) {
  const tool = toolOpt()
  const ws = await store.getWorkstream(id)
  const plan = await resumePlan(ws, tool)
  if (!plan) die(`${id} has no logged ${tool ? `${tool} ` : ""}session to resume. Start one with \`ws go ${id}\`.`)
  const where = (k) => `${k.session.slice(0, 8)}${k.host ? ` ran on ${k.host}` : ""}${k.ended ? ` (${fmtAge((Date.now() - Date.parse(k.ended)) / 36e5)} ago)` : ""}`
  if (!plan.session) {
    const k = plan.skipped
    die(`${k.looked === 1 ? `${id}'s last session ${where(k)} has no transcript` : `None of ${id}'s last ${k.looked} sessions (newest ${where(k)}) has a transcript`} on this machine, so it can't be resumed here. \`ws go ${id}\` starts fresh from its parked state.`)
  }
  if (plan.skipped) {
    const n = plan.skipped.count
    console.error(`  ${n === 1 ? `The newest session ${where(plan.skipped)} has` : `The newest ${n} sessions (latest ${where(plan.skipped)}) have`} no transcript here. ${plan.session.slice(0, 8)} can be resumed, without ${n === 1 ? "that session's" : "their"} work in its history.`)
    if (process.stdin.isTTY && !opt.print) {
      const a = await ask("  Resume the older one? [y/N] (no: start fresh with ws go) ")
      if (!/^y/i.test(a)) return cmdGo(id)
    }
  }
  if (!LAUNCHABLE.includes(plan.tool)) die(`ws resume can't launch ${plan.tool}.`)
  const argv = resumeArgv(plan.tool, plan.session)
  const first = String(plan.summary).split(/(?<=[.!?])\s/)[0]
  const facts = [plan.ageH != null ? `${fmtAge(plan.ageH)} ago` : null, plan.bytes != null ? fmtBytes(plan.bytes) : null].filter(Boolean).join(", ")
  if (opt.print) {
    console.log(`cd ${shq(plan.cwd)} && WS_ID=${id} ${plan.tool} ${argv.map(shq).join(" ")}`)
    return
  }
  if (parkedTab(plan.session)) return
  console.error(dim(`→ resume ${plan.tool} ${plan.session.slice(0, 8)}${facts ? ` (${facts})` : ""} in ${store.tildify(plan.cwd)}`))
  if (first) console.error(dim(`  last: ${first.length > 140 ? first.slice(0, 137) + "…" : first}`))
  if (plan.freshHint.length) {
    console.error(`  ${plan.freshHint.join(" and ")}: \`ws go ${id}\` starts fresh from the parked state, usually faster and cheaper.`)
    if (process.stdin.isTTY) {
      const a = await ask("  Resume anyway? [Y/n] ")
      if (/^n/i.test(a)) return cmdGo(id)
    }
  }
  launch(plan.tool, argv, plan.cwd, { ...process.env, WS_ID: id })
}

// In cmux, a session still open in a tab parked with /park is brought back instead of opened twice.
// Uses the park skill's cmux-tab script when it is installed; anything else falls through to a launch.
function parkedTab(session) {
  const script = path.join(os.homedir(), ".claude/skills/park/scripts/cmux-tab")
  if (!process.env.CMUX_SURFACE_ID || !existsSync(script)) return false
  const r = spawnSync(script, ["find", session, "--bring"], { encoding: "utf8", timeout: 15000 })
  if (r.status !== 0) return false
  console.error((r.stdout || "").trim())
  return true
}

// A shell word, quoted only when it needs to be.
const shq = (s) => (/^[\w@%+=:,./~-]+$/.test(s) ? s : `'${String(s).replace(/'/g, "'\\''")}'`)

async function cmdPick() {
  const shown = await cmdLs()
  if (!shown?.length) return
  const a = await ask(`\nPick (number or id, blank to quit): `)
  if (!a) return
  const w = /^\d+$/.test(a) ? shown[Number(a) - 1] : shown.find((w) => w.id.startsWith(a))
  if (!w) die("No match.")
  await cmdGo(w.id)
}

// --group on a new workstream: an existing group's own spelling when there is one.
async function newGroup() {
  const g = groupOpt()
  return g === undefined ? undefined : groups.canonicalGroup(g, await store.listWorkstreams({ logs: false }))
}

async function cmdNew(id) {
  if (opt.tool && !TOOLS.includes(opt.tool)) die(`--tool must be one of ${TOOLS.join(", ")}`)
  const w = await store.createWorkstream(need(id, "<id>"), {
    title: opt.title || id, group: await newGroup(), cwd: opt.cwd && store.tildify(path.resolve(store.expand(opt.cwd))),
    prefix: opt.prefix, tool: opt.tool,
  })
  console.log(`Created ${store.tildify(w.file)}\nAdd sources/procedure/vars there, then: ws prompt ${id}`)
  if (!opt.prefix && w.prefix !== store.defaultPrefix(id)) console.log(dim(`Its items are ${w.prefix}-1, ${w.prefix}-2 …: ${store.defaultPrefix(id)} is another workstream's prefix. (--prefix picks one yourself.)`))
  await folderNote(w.id)
}

// A folder that contains other workstreams' folders gathers their sessions: say so when it is set.
async function folderNote(id) {
  const list = await store.listWorkstreams({ logs: false })
  const note = capture.broadFolderNote(list, list.find((w) => w.id === id))
  if (note) console.log(`\nNote: ${note}`)
}

// Keys whose values are lists or maps, or that ws manages: a key=value string would
// break the workstream, so they are edited in WORKSTREAM.md by hand.
const SET_REFUSED = ["id", "sources", "vars", "archived_from", "archived_at", "created", "merged_from"]

async function cmdSet(id, pairs) {
  const patch = {}
  for (const p of pairs) {
    const i = p.indexOf("=")
    if (i < 1) die(`expected key=value, got "${p}"`)
    patch[p.slice(0, i)] = p.slice(i + 1)
  }
  for (const k of Object.keys(patch)) {
    if (SET_REFUSED.includes(k)) die(`${k} can't be set with ws set; edit it in WORKSTREAM.md (ws show ${id} prints the path)`)
  }
  if ("status" in patch && !store.STATUSES.includes(patch.status)) die(`status must be one of ${store.STATUSES.join(", ")}`)
  if ("tool" in patch && !TOOLS.includes(patch.tool)) die(`tool must be one of ${TOOLS.join(", ")}`)
  // Same as `ws new --cwd`: a relative folder would be resolved against each session's own
  // folder by the hooks, so `cwd=.` would claim every session on the machine.
  if (patch.cwd) patch.cwd = store.tildify(path.resolve(store.expand(patch.cwd)))
  // One spelling per group, as `ws group set` keeps it ("group=" still clears it).
  if (patch.group?.trim()) patch.group = groups.canonicalGroup(patch.group, await store.listWorkstreams({ logs: false }))
  await store.updateWorkstream(need(id, "<id>"), patch)
  console.log(`Updated ${id}: ${Object.keys(patch).join(", ")}`)
  if (patch.cwd) await folderNote(id)
  if (patch.status) { const note = store.openLeftNote(id, await store.openLeft(id)); if (note) console.log(`\nNote: ${note}`) }
}

async function cmdItem(sub, id, rest) {
  need(id, "<id>")
  if (sub === "add") {
    if (opt.next && opt.idea) die("--next or --idea, not both")
    const given = need(rest.join(" "), "text")
    const i = await store.addItem(id, given, { waiting: opt.waiting, note: opt.note, mark: opt.next ? "next" : opt.idea ? "idea" : null })
    console.log(`Added ${i.id}${i.mark ? ` (${i.mark})` : ""}: ${i.text}`)
    if (store.splitTitle(given).rest) console.log(dim(`The title was over ${store.TITLE_MAX} characters, so it was cut there; the rest is kept as a note (ws item show ${id} ${i.id}).`))
  } else if (sub === "close") {
    for (const itemId of need(rest.length && rest, "<ITEM>")) {
      const i = await store.closeItem(id, itemId, { session: opt.session, note: opt.note })
      console.log(`Closed ${i.id}: ${i.text}`)
    }
  } else if (sub === "edit") {
    if (opt.next || opt.idea) die(`To mark an item: ws item ${opt.next ? "next" : "idea"} ${id} ${rest[0] || "<ITEM>"}`)
    const i = await store.editItem(id, need(rest[0], "<ITEM>"), { text: opt.text, waiting: opt.waiting, note: opt.note })
    console.log(`Updated ${i.id}: ${i.text}${i.waiting ? ` @${i.waiting}` : ""}`)
  } else if (sub === "note") {
    const i = await store.editItem(id, need(rest[0], "<ITEM>"), { note: need(rest.slice(1).join(" "), "text") })
    console.log(`Noted on ${i.id}: ${store.itemTitle(i)}`)
  } else if (["next", "idea", "open"].includes(sub)) {
    for (const i of await store.markItems(id, need(rest.length && rest, "<ITEM>"), sub === "open" ? null : sub)) console.log(`${i.id} ${sub === "open" ? "is a plain open item" : `marked ${sub}`}: ${store.itemTitle(i)}`)
  } else if (sub === "show") {
    const { items } = await store.readOpen(id)
    for (const itemId of need(rest.length && rest, "<ITEM>")) {
      const i = items.find((i) => i.id.toUpperCase() === itemId.toUpperCase()) || die(`${itemId} not found in ${id}`)
      console.log(`${bold(i.id)} ${i.done ? dim(`[closed ${i.closed || ""}] `) : i.mark ? dim(`[${i.mark}] `) : ""}${i.text}`)
      if (i.waiting) console.log(dim(`  waiting on ${i.waiting}`))
      if (i.added) console.log(dim(`  added ${i.added}`))
      for (const n of store.notesOf(i)) console.log(`  ${dim(n.date)} ${n.text}`)
      for (const l of (i.extra || []).filter((l) => !/^note: \d{4}-/.test(l))) console.log(dim(`  ${l}`))
    }
  } else if (sub === "move") {
    // An option this command doesn't have must not be dropped silently: with --dry-run that would move the item.
    if (opt["dry-run"]) die("ws item move has no --dry-run: it moves one item, and says where it went")
    const r = await moveItem(id, need(rest[0], "<ITEM>"), need(rest[1], "<to>"), { acrossShares: !!opt["across-shares"] })
    console.log(describeMove(r))
  } else if (!sub || sub === "ls") {
    for (const i of (await store.readOpen(id)).items.filter(store.isLive)) console.log(`${i.id}\t${i.text}`)
  } else die(`unknown: ws item ${sub}`)
}

function describeMove(r) {
  return [
    r.joined ? `${r.from.id} is the same as ${r.to.id}, already open in ${r.to.ws}: kept once there, and closed in ${r.from.ws} as moved.` : `Moved ${r.from.id} to ${r.to.ws} as ${r.to.id}: ${r.text}`,
    r.unmarked ? `It was marked next; ${r.to.ws} already has ${store.NEXT_MAX} of those, so it is a plain open item there.` : "",
    r.alike ? `It looks like ${r.alike.like}, already open there (${r.alike.likeText}). Both stay open: if they are one task, close one.` : "",
    !r.done && !["active", "waiting"].includes(r.status) ? `${r.to.ws} is ${r.status}, so the item won't show in ws ls or ws waiting until it is active again.` : "",
  ].filter(Boolean).join("\n")
}

// Items from before dates were recorded: dated from the session log that added each one.
async function cmdItemDates(id) {
  const broken = []
  const ids = id ? [id] : (await store.listWorkstreams({ broken, logs: false })).map((w) => w.id)
  reportBroken(broken)
  let dated = 0, undated = 0
  for (const w of ids) {
    const got = await store.backfillItemDates(w)
    dated += got.length
    undated += (await store.readOpen(w)).items.filter((i) => !i.done && !i.added).length
    if (got.length) console.log(`${bold(w)}: dated ${got.join(", ")}`)
  }
  console.log(`${dated} item(s) dated from session logs.` + (undated ? ` ${undated} open item(s) have no log that says when they were added; they stay undated.` : ""))
}

async function cmdWaiting(who) {
  const broken = []
  const groups = await waitingItems({ who, me: !!opt.me, all: !!opt.all, broken })
  reportBroken(broken)
  if (opt.json) return console.log(JSON.stringify(groups, null, 2))
  if (!groups.length) {
    console.log(opt.me || who ? `Nothing open is waiting on ${who || "you"}.` : "No open item is waiting on anyone.")
    if (opt.me && !store.LOCAL.me.length) console.log(dim(`Tell ws your name so it can find your items: add "me": "Your Name" to ${store.tildify(path.join(store.ROOT, "config.json"))}`))
    return
  }
  const width = Math.max(60, (process.stdout.columns || 120) - 40)
  const limit = Math.max(0, Number(opt.limit) || 0)
  for (const g of groups) {
    console.log(`${bold(g.name)}${g.me && g.name !== "you" ? dim(" (you)") : ""}  ${dim(`${g.items.length} open`)}`)
    for (const i of limit ? g.items.slice(0, limit) : g.items) {
      const text = i.title.length > width ? i.title.slice(0, width - 1) + "…" : i.title
      console.log(`  ${dim(ageOf(i.added).padStart(5))}  ${i.ws.padEnd(24)} ${i.id.padEnd(7)} ${text}`)
    }
    if (limit && g.items.length > limit) console.log(dim(`         … ${g.items.length - limit} more`))
  }
  if (opt.me && !store.LOCAL.me.length) console.log(dim(`\nOnly items waiting on "user" or "me" are counted as yours. Add "me": "Your Name" to ${store.tildify(path.join(store.ROOT, "config.json"))} to include your name.`))
}

// `ws next` and `ws ideas`.
async function cmdMarked(mark, id) {
  const broken = []
  const rows = await markedItems(mark, { ws: id, all: !!opt.all, broken })
  reportBroken(broken)
  if (opt.json) return console.log(JSON.stringify(rows, null, 2))
  if (!rows.length) return console.log(mark === "next" ? `Nothing is marked next${id ? ` in ${id}` : ""}. Mark a few: ws item next ${id || "<id>"} <ITEM…>` : `No ideas kept${id ? ` in ${id}` : ""}. Keep one: ws item idea ${id || "<id>"} <ITEM>`)
  let last = null
  for (const i of rows) {
    if (i.ws !== last) console.log(`${last ? "\n" : ""}${bold(i.ws)}  ${dim(i.wsTitle)}`)
    last = i.ws
    console.log(`  ${i.id.padEnd(7)} ${i.title}${i.waiting ? dim(`  @${i.waiting}`) : ""}${i.more ? dim(`  · ${i.more}`) : ""}`)
  }
}

async function cmdTidy() {
  const days = opt.days === undefined ? CONFIG.expireDays : Number(opt.days)
  if (!Number.isInteger(days) || days < 0) die("--days must be a whole number")
  const dry = !!opt["dry-run"]
  const out = days ? await summarize.expireDrafts({ days, dryRun: dry }) : []
  if (opt.quiet) return
  for (const r of out) {
    if (r.error) { console.log(`${bold(r.ws)}: left alone (${r.error})`); continue }
    const left = Object.entries(r.left || {}).map(([k, v]) => `${v.length} ${k}`).join(", ")
    console.log(`${bold(r.ws)} ${dim(`${String(r.created).slice(0, 10)} ${store.sessionTag(r.session)}`)} ${r.kept ? `summary kept in the log: ${r.summary}` : "no summary kept (the session has notes, or the draft was off-topic)"}${left ? dim(`  · not applied: ${left}`) : ""}`)
  }
  const n = out.filter((r) => !r.error).length
  const old = CONFIG.expireDays ? (await capture.listInbox()).length - (await capture.listInbox({ recent: true })).length : 0
  console.log(dim(`${n} draft${n === 1 ? "" : "s"} over ${days} days old${dry ? " would lapse; run without --dry-run" : " lapsed"}.${old ? ` ${old} inbox session${old === 1 ? " is" : "s are"} older than ${CONFIG.expireDays} days and left out of \`ws inbox\` (--all lists ${old === 1 ? "it" : "them"}).` : ""}`))
}

async function cmdDecide(id, rest) {
  const r = await store.decide(need(id, "<id>"), need(rest.join(" "), "decision text"), {
    why: opt.why, rejected: opt.rejected, evidence: opt.evidence, session: opt.session, supersedes: opt.supersedes,
  })
  console.log(`Decided ${r.decision.id}: ${r.decision.text}${r.superseded ? ` (supersedes ${r.superseded})` : ""}`)
}

async function cmdDecisions(id) {
  const { decisions } = await store.readDecisions(need(id, "<id>"))
  const shown = decisions.filter((d) => opt.all || d.active)
  if (!shown.length) return console.log("No decisions recorded.")
  for (const d of shown) {
    console.log(`${bold(d.id.padEnd(8))} ${d.text}${d.active ? "" : dim(`  (superseded by ${d.superseded_by})`)}`)
    for (const k of ["why", "rejected", "evidence"]) if (d[k]) console.log(dim(`         ${k}: ${d[k]}`))
  }
}

async function cmdLog(id, rest) {
  const list = (s) => (s ? s.split(",").map((x) => x.trim()) : undefined)
  const file = await store.appendLog(need(id, "<id>"), {
    summary: need(rest.join(" "), "summary"), tool: opt.tool, session: opt.session,
    cwd: store.tildify(process.cwd()), closed: list(opt.closed), added: list(opt.added),
    // Run by an agent's shell tool? Then only that agent's session may adopt the note.
    via: process.env.CLAUDECODE || process.env.GEMINI_CLI === "1" || Object.keys(process.env).some((k) => k.startsWith("CODEX_") && k !== "CODEX_HOME") ? "agent" : "terminal",
  })
  console.log(`Logged ${store.tildify(file)}`)
}

// What overlaps between workstreams, for a look at whether some should be merged, moved or
// regrouped: the inputs of a consolidation review in one call. Findings, never failures.
async function overlapReport(list) {
  const open = new Map()
  for (const w of list) open.set(w.id, (await store.readOpen(w.id)).items.filter(store.isLive).length)
  const live = list.filter((w) => w.status !== "archived")
  const sameFolder = new Map()
  for (const w of live) if (w.cwd && path.isAbsolute(w.cwd)) sameFolder.set(capture.canon(w.cwd), [...(sameFolder.get(capture.canon(w.cwd)) || []), w.id])
  return {
    same_folder: [...sameFolder].filter(([, ids]) => ids.length > 1).map(([folder, ids]) => ({ folder: store.tildify(folder), workstreams: ids.sort() })),
    // `shared`: another live workstream has the very same folder, so neither takes sessions by folder.
    folder_contains: live.map((w) => { const f = capture.foldersInside(list, w); return { id: w.id, status: w.status, folder: w.cwd ? store.tildify(w.cwd) : "", contains: f.inside, shared: f.same.some((id) => ["active", "waiting"].includes(list.find((x) => x.id === id)?.status)) } }).filter((x) => x.contains.length),
    shared_prefix: store.prefixClashes(list).map((c) => ({ prefix: c.prefix, workstreams: c.ids })),
    hidden_open: list.filter((w) => store.HIDDEN_STATUSES.includes(w.status) && open.get(w.id)).map((w) => ({ id: w.id, status: w.status, open: open.get(w.id) })),
    no_group: list.filter((w) => ["active", "waiting"].includes(w.status) && !w.group).map((w) => w.id).sort(),
  }
}

async function cmdOverlap() {
  const broken = []
  const list = await store.listWorkstreams({ broken, logs: false })
  reportBroken(broken)
  const r = await overlapReport(list)
  if (opt.json) return console.log(JSON.stringify(r, null, 2))
  const section = (title, rows, hint) => { if (rows.length) console.log(`${bold(title)}${hint ? dim(`  ${hint}`) : ""}\n${rows.map((x) => `  ${x}`).join("\n")}\n`) }
  section("Same folder", r.same_folder.map((x) => `${x.folder}: ${x.workstreams.join(", ")}`), "sessions started there file under none of them unless they log to one")
  section("Folder contains other workstreams' folders", r.folder_contains.map((x) => `${x.id} [${x.status}]${x.shared ? " (shares its folder, so takes none by folder)" : ""} ${x.folder}: ${x.contains.join(", ")}`), "while active, it takes every session beneath that no deeper workstream holds")
  section("Shared item prefix", r.shared_prefix.map((x) => `${x.prefix}: ${x.workstreams.join(", ")}`), "an ID names two items; change one with ws set <id> prefix=…")
  section("Open items out of sight", r.hidden_open.map((x) => `${x.id} [${x.status}]: ${x.open} open`), "close them or move them: ws item move")
  section("No group", r.no_group.length ? [r.no_group.join(", ")] : [], "ws group set <group> <id…>")
  if (!Object.values(r).some((v) => v.length)) console.log("Nothing overlaps.")
}

async function cmdDoctor(id) {
  if (opt.overlap) return cmdOverlap()
  const broken = []
  const all = id ? [await store.getWorkstream(id)] : await store.listWorkstreams({ broken })
  let bad = broken.length
  for (const b of broken) console.log(`✗ ${b.id}\n    error: ${b.error}`)
  // Checked against every workstream, also when one id was asked for.
  const everyone = id ? await store.listWorkstreams({ logs: false }) : all
  const clashes = store.prefixClashes(everyone)
  for (const w of all) {
    const problems = await checkSources(w)
    const warnings = []
    for (const s of w.sources) {
      try { for (const p of await stalePathsIn(s.path)) warnings.push(`${path.basename(s.path)} mentions a path that doesn't exist: ${p}`) } catch {}
    }
    // Never errors: each is something to look at, and none stops a resume prompt.
    const clash = clashes.find((c) => c.ids.includes(w.id))
    if (clash) warnings.push(`item prefix ${clash.prefix} is also ${clash.ids.filter((x) => x !== w.id).join(", ")}'s, so an ID like ${clash.prefix}-1 can name two items (ws set ${w.id} prefix=… gives new items their own)`)
    if (["active", "waiting"].includes(w.status)) { const note = capture.broadFolderNote(everyone, w); if (note) warnings.push(note) }
    const left = store.openLeftNote(w.id, await store.openLeft(w.id))
    if (left) warnings.push(left)
    if (problems.length) bad++
    console.log(`${problems.length ? "✗" : "✓"} ${w.id}`)
    for (const p of problems) console.log(`    error: ${p}`)
    for (const p of warnings) console.log(dim(`    warn:  ${p}`))
  }
  if (bad) process.exit(1)
}

async function cmdInbox(sub, a, b, rest) {
  const every = await capture.listInbox() // a session named by its id can be an older one
  const rows = opt.all ? every : every.filter((r) => capture.isRecent(r, CONFIG.expireDays))
  const pickRow = (n) => {
    const r = /^\d+$/.test(n || "") ? rows[Number(n) - 1] : every.find((r) => r.session?.startsWith(n || "\0"))
    if (!r) die(`No inbox row "${n}". Run \`ws inbox\` to see numbers.`)
    return r
  }
  if (!sub || sub === "ls") {
    const older = every.length - rows.length
    const left = older ? dim(`${older} older session${older === 1 ? "" : "s"} not listed: ws inbox --all`) : ""
    if (!rows.length) return console.log(`Inbox empty.${left ? ` ${left}` : ""}`)
    rows.forEach((r, i) => console.log(
      `${String(i + 1).padStart(3)}. ${String(r.ended || "").slice(0, 10)} ${(r.tool || "").padEnd(6)} ${bold(r.title || "(untitled)")}\n` +
      dim(`     ${r.cwd}  ·  ${r.user_turns ?? "?"} turns, ${(r.files_touched || []).length} files`) +
      (r.suggestions?.length ? `\n     → ${r.suggestions.join(", ")}` : ""),
    ))
    console.log(dim(`\nws inbox assign <n> <id> | new <n> <id> | ignore <n> [--cwd] | relink | clear${opt.all && every.length ? "  (with --all the numbers differ: pass --all to these too)" : ""}`))
    if (left) console.log(left)
  } else if (sub === "assign") {
    const r = pickRow(a)
    const id = need(b || r.suggestions?.[0], "<id>")
    console.log(`Linked to ${id}: ${store.tildify(await capture.assignInbox(r, id, rest.join(" ")))}`)
  } else if (sub === "new") {
    const r = pickRow(a)
    await store.createWorkstream(need(b, "<id>"), { title: opt.title || r.title || b, cwd: r.cwd, group: await newGroup(), prefix: opt.prefix, tool: r.tool })
    console.log(`Created ${b}; ` + `linked: ${store.tildify(await capture.assignInbox(r, b))}`)
    await folderNote(b) // the row's folder is wherever that session happened to start
  } else if (sub === "ignore") {
    const r = pickRow(a)
    await capture.ignoreInbox(r, { cwd: opt.cwd !== undefined })
    console.log(`Ignored${opt.cwd !== undefined ? ` (and all future sessions in ${r.cwd})` : ""}.`)
  } else if (sub === "relink") {
    const moved = await capture.relinkInbox({ dryRun: !!opt["dry-run"] })
    for (const m of moved) console.log(`${opt["dry-run"] ? "would file" : "filed"} "${m.title || "untitled"}" under ${bold(m.ws)}: ${store.tildify(m.file)}`)
    console.log(moved.length ? dim(`${moved.length} of ${every.length} inbox row(s)${opt["dry-run"] ? " would move; run without --dry-run to file them" : " filed"}.`) : "No inbox row logged its notes to exactly one workstream.")
  } else if (sub === "clear") {
    for (const r of rows) await capture.ignoreInbox(r)
    console.log(`Cleared ${rows.length}.${every.length > rows.length ? ` ${every.length - rows.length} older not listed, not cleared: ws inbox clear --all` : ""}`)
  } else die(`unknown: ws inbox ${sub}`)
}

const draftLines = (d, dry, what = "its draft against that workstream's items") => [
  `  ${what} ${dry ? "would be" : "was"} dropped: ${d.summary.split("\n")[0]}`,
  ...d.add.map((a) => `    follow-up it proposed: ${a}`),
  ...(d.close.length ? [`    closes it proposed there (not applied): ${d.close.join(", ")}`] : []),
  ...d.decide.map((x) => `    decision it proposed: ${x}`),
]
function describeRefile(r, dry) {
  if (r.error) return `✗ ${store.sessionTag(r.session)} "${r.title || "untitled"}" (${r.from} → ${r.to}): ${r.error}`
  const head = `${dry ? "would refile" : "Refiled"} ${store.sessionTag(r.session)} "${r.title || "untitled"}": ${r.from} → ${bold(r.to)}${r.unrecorded ? " *" : ""}`
  const how = r.action === "inbox" ? "  back in the inbox (ws inbox)"
    : r.action === "adopted" ? `  its own note there becomes its entry${r.file ? `: ${store.tildify(r.file)}` : ""}`
    : `  its log moves over${r.file && !dry ? `: ${store.tildify(r.file)}` : ""}${r.queued ? "; a summary is queued against that workstream" : ""}`
  return [head, how, ...(r.queueError ? [`  a new summary could not be queued (${r.queueError}): ws summarize ${r.to} --session ${r.session} queues one`] : []), ...(r.draft ? draftLines(r.draft, dry) : []), ...(r.lapsed ? draftLines(r.lapsed, dry, "what its lapsed draft left") : []), ...(r.listed.length ? [`  its log lists ${r.listed.join(", ")}: those items stay in ${r.from} (ws item move moves one)`] : [])].join("\n")
}

async function cmdRefile(session, to) {
  const dry = !!opt["dry-run"]
  if (opt.relink) {
    const older = !!opt["include-older"]
    const moved = await capture.relinkFiled({ dryRun: dry, includeOlder: older })
    // Before 0.7 a log didn't say how its session was filed: it may have been started for that
    // workstream, or put there by hand. Those are shown, and moved only with --include-older.
    const waits = (r) => r.unrecorded && !older && !r.error
    for (const r of moved) console.log(describeRefile(r, dry || waits(r)))
    if (!moved.length) return console.log("No session its folder filed logged its notes to one other workstream.")
    const failed = moved.filter((r) => r.error).length, left = moved.filter(waits).length
    const n = moved.length - failed - left
    console.log(dim(`\n${n} session(s)${dry ? " would move; run without --dry-run to refile them" : " refiled"}${failed ? `; ${failed} failed (✗ above)` : ""}.`))
    if (left) console.log(dim(`* ${left} ${dry ? "would stay" : "left"} where ${left === 1 ? "it is" : "they are"}: filed before ws 0.7, which didn't record how, so ${left === 1 ? "it" : "one"} may have been started for its workstream (ws go <id>) or assigned there by hand. ws refile <session> <id> moves one; ws refile --relink --include-older moves all of them.`))
    else if (older && moved.some((r) => r.unrecorded && !r.error)) console.log(dim(`* filed before ws 0.7, which didn't record how${dry ? "" : ": ws refile <session> <id> --from <id> puts one back"}.`))
    if (failed) process.exitCode = 1
    return
  }
  const r = await capture.refileSession(need(session, "<session>"), need(to, "<id|inbox>"), { from: typeof opt.from === "string" ? opt.from : undefined, dryRun: dry, acrossShares: !!opt["across-shares"] })
  console.log(describeRefile(r, dry))
}

async function cmdMirror(id, file) {
  need(id, "<id>")
  if (file) await store.updateWorkstream(id, { mirror: store.tildify(path.resolve(store.expand(file))) })
  const r = await store.syncMirror(id, { force: opt.force || !!file, init: !!file })
  const where = r.file ? store.tildify(r.file) : ""
  const msg = {
    none: `${id} has no mirror. Opt in with: ws mirror ${id} <path/to/STATUS.md>`,
    written: `Updated the open-items block in ${where}`,
    unchanged: `Block in ${where} is already current`,
    deferred: `${where} changed in the last 2 minutes, so it was left alone. Re-run with --force, or it syncs on the next item change.`,
    "missing-block": `No ws block in ${where}. Re-run with the file argument to add one at the end.`,
  }[r.action]
  console.log(msg)
}

async function cmdEval() {
  const r = await runEval({ runs: Number(opt.runs || 3), only: opt.case, log: (m) => console.log(dim(m)) })
  const pct = (x) => `${Math.round(x * 100)}%`
  console.log(`\n${bold("Per case")}`)
  for (const c of r.perCase) console.log(`  ${c.name.padEnd(28)} precision ${pct(c.verified_precision).padStart(4)}  recall ${pct(c.recall_any).padStart(4)}  false ${c.false_verified}`)
  const m = r.metrics
  console.log(`\n${bold("Overall")}  verified precision ${pct(m.verified_precision)} · recall (verified + unverified) ${pct(m.recall_any)} · verified recall ${pct(m.recall_verified)} · false verified closes ${m.false_verified}`)
  console.log(dim(`report: ${store.tildify(r.file)}`))
  if (r.fails.length) { console.error(`\nBelow floor: ${r.fails.join("; ")}`); process.exit(1) }
  console.log("Floors met.")
}

async function cmdArchive(id, un) {
  if (un) { const r = await store.unarchiveWorkstream(need(id, "<id>")); return console.log(`Unarchived ${id} (status: ${r.to})`) }
  const r = await store.archiveWorkstream(need(id, "<id>"))
  console.log(`Archived ${id} (was ${r.from}). Hidden from the board, picker and session matching; \`ws unarchive ${id}\` brings it back.`)
  const note = store.openLeftNote(id, r)
  if (note) console.log(`\nNote: ${note}`)
}

// Shows what would move first; nothing changes until it is confirmed (--yes, or "y" at the prompt).
async function cmdMerge(fromId, intoId) {
  need(fromId, "<from>"); need(intoId, "<into>")
  const opts = { acrossShares: !!opt["across-shares"] }
  const preview = await mergeWorkstream(fromId, intoId, { ...opts, dryRun: true })
  if (opt["dry-run"]) return console.log(opt.json ? JSON.stringify(preview, null, 2) : describeMerge(preview).join("\n"))
  if (!opt.json) console.log(describeMerge(preview).join("\n"))
  if (!opt.yes) {
    if (opt.json) die(`Nothing was changed. With --json: --dry-run shows what would move, --yes merges.`)
    if (!process.stdin.isTTY) die(`\nNothing was changed. To merge: ws merge ${fromId} ${intoId} --yes`)
    const a = await ask(`\nMerge ${fromId} into ${intoId}? [y/N] `)
    if (!/^y/i.test(a)) die("Not merged.")
  }
  // Stops if anything in the preview changed between showing it and applying it.
  const r = await mergeWorkstream(fromId, intoId, { ...opts, expect: preview.fingerprint })
  if (opt.json) return console.log(JSON.stringify(r, null, 2))
  // What the preview couldn't know: writes that reached <from> while the merge ran.
  const extra = describeMerge(r).filter((l) => /^  (meanwhile|! The last check)/.test(l))
  if (extra.length) console.log(`\n${extra.join("\n")}`)
  console.log(`\nMerged. ${r.from.id} is in the trash as it was (ws trash restore ${r.trash}). Now: ws show ${r.into.id}`)
}

async function cmdDelete(id) {
  const w = await store.getWorkstream(need(id, "<id>"))
  if (!opt.yes) {
    if (!process.stdin.isTTY) die(`Refusing to delete ${id} without --yes`)
    const a = await ask(`Move "${w.title}" (${id}) to the trash? It can be restored with ws trash restore. [y/N] `)
    if (!/^y/i.test(a)) die("Not deleted.")
  }
  const r = await store.deleteWorkstream(id)
  console.log(`Moved ${id} to the trash (${r.trash}). Restore: ws trash restore ${r.trash}`)
}

async function cmdTrash(sub, name) {
  if (!sub || sub === "ls") {
    const t = await store.listTrash()
    if (!t.length) return console.log("Trash is empty.")
    for (const x of t) console.log(`${bold(x.name)}  ${x.title}${x.deleted_at ? dim(`  deleted ${x.deleted_at.slice(0, 10)}`) : ""}`)
    return console.log(dim(`\nws trash restore <name> | ws trash empty [<name>] --yes`))
  }
  if (sub === "restore") { const r = await store.restoreWorkstream(need(name, "<name>")); return console.log(`Restored ${r.id}`) }
  if (sub === "empty") {
    if (!opt.yes) die("This permanently deletes trashed workstreams. Re-run with --yes.")
    return console.log(`Permanently deleted ${await store.emptyTrash(name)} trashed workstream(s).`)
  }
  die(`unknown: ws trash ${sub}`)
}

async function cmdFind(words) {
  if (!words.length) die(`missing <words>\n\n${HELP}`)
  if (opt.limit !== undefined && !/^[1-9]\d*$/.test(String(opt.limit))) die("--limit must be a positive number")
  const r = await search(words.join(" "), { ws: opt.ws, kinds: opt.kind, current: opt.current, limit: Number(opt.limit || 30) })
  reportBroken(r.broken)
  if (opt.json) return console.log(JSON.stringify({ query: r.query, total: r.total, results: r.results }, null, 2))
  if (!r.total) return console.log(`No matches for ${JSON.stringify(r.query)}.${opt.current ? " (--current hides closed items, superseded decisions and done/archived workstreams)" : ""}`)
  for (const x of r.results) {
    const [first, ...more] = formatResult(x).split("\n")
    const closedLike = ["closed", "superseded"].includes(x.state)
    console.log(closedLike ? dim(first) : first)
    for (const m of more) console.log(dim(m))
  }
  if (r.total > r.results.length) console.log(dim(`… ${r.total - r.results.length} more (--limit ${r.total}, or narrow with --ws / --kind)`))
}

async function cmdStale() {
  const days = Number(opt.days || 7)
  const cutoff = Date.now() - days * 864e5
  const rows = (await store.listWorkstreams()).filter((w) => ["active", "waiting"].includes(w.status) && w.lastActivity < cutoff)
  if (!rows.length) return console.log(`Nothing active or waiting has gone ${days}+ days without a session.`)
  for (const w of rows.sort((a, b) => a.lastActivity - b.lastActivity)) {
    console.log(`${bold(w.id.padEnd(26))} ${ago(w.lastActivity).padStart(4)} since last session  ${w.status}${w.waiting_on ? ` (waiting on ${w.waiting_on})` : ""}`)
  }
  console.log(dim(`\nNudge: ws go <id> · park it: ws set <id> status=parked`))
}

async function cmdSummarize(id) {
  if (opt.requeue) return console.log(`Requeued ${await summarize.requeueFailed()} failed job(s). Run: ws summarize --drain`)
  if (opt.drain) {
    const r = await summarize.drain({ log: opt.quiet ? () => {} : (m) => console.log(m) })
    if (!opt.quiet) console.log(r.note || `${r.done} done, ${r.failed} failed`)
    return
  }
  const w = await store.getWorkstream(need(id, "<id>"))
  // The whole id, its start, or the short form ws prints (ws show, ws refile).
  const l = w.logs.find((x) => x.session && (x.session.startsWith(need(opt.session, "--session")) || store.sessionTag(x.session) === opt.session))
  if (!l) die(`No logged session ${opt.session} in ${id}`)
  if (!(await summarize.llmConfig())) die(`No model configured. Add {"llm":{"url":"http://host:port/v1"}} to ${store.tildify(path.join(store.ROOT, "config.json"))}`)
  await summarize.enqueue({ ws: id, session: l.session, tool: l.tool, transcript: l.transcript, log: l.file })
  console.log(`Queued. Run: ws summarize --drain`)
}

async function cmdReview(sub, n, to) {
  const broken = []
  const props = await summarize.listProposals(undefined, { broken })
  reportBroken(broken)
  const pick = () => props[Number(need(n, "<n>")) - 1] || die(`No proposal ${n}. Run \`ws review\`.`)
  if (!sub || sub === "ls") {
    if (!props.length) return console.log("Nothing to review.")
    const list = props.some((p) => p.off_topic) ? await store.listWorkstreams() : []
    props.forEach((raw, i) => { const p = { ...raw, ...summarize.reviewCloses(raw) }; console.log(
      `${String(i + 1).padStart(3)}. ${bold(p.ws)} ${dim(`${String(p.created).slice(0, 10)} ${p.tool} ${store.sessionTag(p.session)}`)}\n` +
      `     ${p.summary.split("\n")[0]}\n` +
      (p.off_topic ? `     off-topic: this session doesn't look like ${p.ws}'s work.${offTopicHint(list, p)}  → ws review move ${i + 1} <id|inbox>\n` : "") +
      (p.close || []).map((c) => `     close ${c.id}${c.item ? ` ${c.item}` : ""}  ${dim(c.evidence)}`).join("\n") + ((p.close || []).length ? "\n" : "") +
      (p.add || []).map((a) => `     add   ${a.text}${a.waiting ? dim(`  @${a.waiting}`) : ""}`).join("\n") + ((p.add || []).length ? "\n" : "") +
      (p.unverified || []).map((u) => dim(`     unverified close ${u.id} (${u.failed}): ${u.evidence}  → add --confirm ${u.id}`)).join("\n") + ((p.unverified || []).length ? "\n" : "") +
      (p.decide || []).map((d, k) => d.unverified
        ? dim(`     unverified decision [${k}] (${d.unverified}): ${d.text}  → add --confirm-decision ${k}`)
        : `     decide ${d.text}${d.why ? dim(`  — ${d.why}`) : ""}`).join("\n"),
    ) })
    console.log(dim(`\nws review accept <n> [--no-close] [--no-add] [--no-summary] | reject <n> | move <n> <id|inbox>`))
  } else if (sub === "show") {
    const p = pick(); console.log(JSON.stringify({ ...p, file: store.tildify(p.file) }, null, 2))
  } else if (sub === "accept") {
    const p = pick()
    const confirm = opt.confirm ? String(opt.confirm).split(",").map((x) => x.trim().toUpperCase()) : []
    const confirmDecisions = opt["confirm-decision"] ? String(opt["confirm-decision"]).split(",").map((x) => Number(x.trim())) : []
    // An off-topic session's follow-ups belong to some other workstream: added only when asked for (--add).
    const r = await summarize.acceptProposal(p, { close: !opt["no-close"], add: p.off_topic ? !!opt.add : !opt["no-add"], summary: !opt["no-summary"], unverified: confirm, decide: !opt["no-decide"], confirmDecisions })
    console.log(`Applied to ${p.ws}: closed ${r.closed.join(", ") || "none"}; added ${r.added.join(", ") || "none"}; decided ${r.decided.join(", ") || "none"}` + (r.skipped.length ? `\nSkipped: ${r.skipped.join("; ")}` : ""))
    if (p.off_topic && !opt.add && (p.add || []).length) console.log(dim(`Its ${p.add.length} follow-up(s) were not added: the session looks like another workstream's work (--add adds them here; ws review move refiles it).`))
  } else if (sub === "reject") {
    const p = pick(); await summarize.rejectProposal(p, { fingerprint: summarize.proposalFingerprint(p) }); console.log(`Rejected proposal for ${p.ws}.`)
  } else if (sub === "move") {
    const p = pick()
    const dry = !!opt["dry-run"]
    console.log(describeRefile(await capture.refileSession(p.session, need(to, "<id|inbox>"), { from: p.ws, dryRun: dry, acrossShares: !!opt["across-shares"] }), dry))
  } else die(`unknown: ws review ${sub}`)
}

// Where an off-topic session might belong instead, from its log entry (folder, title, files).
function offTopicHint(list, p) {
  const l = list.find((w) => w.id === p.ws)?.logs.findLast((x) => x.session === p.session)
  if (!l) return ""
  const ids = capture.suggest(list.filter((w) => w.id !== p.ws), { cwd: store.expand(l.cwd || ""), title: l.title, files: (l.files_touched || []).map(store.expand) })
  return ids.length ? ` Perhaps: ${ids.join(", ")}.` : ""
}

// ------------------------------------------------------------------ board service
// Overridable in $WS_ROOT/config.json: {"board": {"port": 3311, "label": "ws.board"}}
// Validated config; loadConfig never throws, so a broken config.json can't break `ws hook`.
const CONFIG = await loadConfig()
const envPort = Number(process.env.WS_BOARD_PORT)
const BOARD_LABEL = (process.env.WS_BOARD_LABEL && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(process.env.WS_BOARD_LABEL) ? process.env.WS_BOARD_LABEL : null) || CONFIG.board.label || "ws.board"
const BOARD_PORT = String(Number.isInteger(envPort) && envPort > 0 && envPort < 65536 ? envPort : CONFIG.board.port || 3311)
const BOARD_URL = `http://127.0.0.1:${BOARD_PORT}`
const BOARD_PLIST = path.join(os.homedir(), "Library", "LaunchAgents", `${BOARD_LABEL}.plist`)
const BOARD_LOG = path.join(os.homedir(), "Library", "Logs", "ws-board.log")
const BOARD_DIST = ".next-prod"
const boardApp = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const gui = () => `gui/${process.getuid()}`

async function boardUp(timeoutMs = 0, url = BOARD_URL) {
  const until = Date.now() + timeoutMs
  for (;;) {
    try { if ((await fetch(`${url}/api/ws`, { signal: AbortSignal.timeout(2000) })).ok) return true } catch {}
    if (Date.now() >= until) return false
    await new Promise((r) => setTimeout(r, 500))
  }
}

function stableNode() {
  // The Homebrew (or distro) symlink survives Node upgrades; the resolved Cellar path doesn't.
  const candidates = process.platform === "darwin" ? ["/opt/homebrew/bin/node", "/usr/local/bin/node"] : ["/usr/local/bin/node", "/usr/bin/node"]
  for (const p of candidates) { try { if (spawnSync(p, ["-v"]).status === 0) return p } catch {} }
  return process.execPath
}

// Without the board's dependencies, npx would try to download Next instead of saying so.
function needBoardDeps() {
  if (!existsSync(path.join(boardApp(), "node_modules", "next", "package.json"))) {
    die(`The board's dependencies aren't installed. Run: npm --prefix "${boardApp()}" ci`)
  }
}

function buildBoard() {
  needBoardDeps()
  console.log("Building the board (production)…")
  const r = spawnSync("npx", ["next", "build"], { cwd: boardApp(), stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, NEXT_DIST_DIR: BOARD_DIST } })
  if (r.status !== 0) die("Build failed; the service was not changed.")
}

// bootout returns before launchd has finished; wait until the job is really gone.
async function unloadBoard() {
  const loaded = () => spawnSync("launchctl", ["print", `${gui()}/${BOARD_LABEL}`]).status === 0
  if (!loaded()) return
  spawnSync("launchctl", ["bootout", `${gui()}/${BOARD_LABEL}`])
  for (let i = 0; i < 20 && loaded(); i++) await new Promise((ok) => setTimeout(ok, 500))
}

const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

// Linux: a systemd user unit. Logs go to the journal.
async function cmdBoardSystemd() {
  const svc = systemdService({ label: BOARD_LABEL })
  const installed = await svc.installed()
  const wantsService = opt.install || opt.uninstall || opt.rebuild || opt.status
  if (wantsService && !opt.uninstall && !svc.available()) {
    die("`systemctl --user` isn't available here, so the background service can't be installed. Use `ws board` (a dev server in this terminal).")
  }

  if (opt.install) {
    const node = stableNode()
    const unit = renderUnit({
      node, app: boardApp(), port: BOARD_PORT, root: store.ROOT, dist: BOARD_DIST,
      pathEnv: [...new Set([path.join(os.homedir(), ".local", "bin"), path.dirname(node), "/usr/local/bin", "/usr/bin", "/bin"])].join(":"),
    })
    buildBoard()
    await svc.install(unit)
    if (!(await boardUp(20_000))) die(`Service installed but not answering yet; check ${svc.log}`)
    console.log(`Board service running at ${BOARD_URL} (starts at login; logs: ${svc.log})`)
    console.log(dim("To keep it running after you log out: loginctl enable-linger"))
    openUrl(BOARD_URL)
    return
  }

  if (opt.uninstall) {
    if (!installed) return console.log("Board service isn't installed.")
    await svc.uninstall()
    return console.log("Board service removed. `ws board --dev` still runs it on demand.")
  }

  if (opt.rebuild) {
    if (!installed) die("Board service isn't installed (ws board --install).")
    buildBoard()
    svc.restart()
    if (!(await boardUp(20_000))) die(`Rebuilt, but the service isn't answering; check ${svc.log}`)
    return console.log(`Rebuilt and restarted: ${BOARD_URL}`)
  }

  if (opt.status) {
    const up = await boardUp()
    const pid = installed ? svc.pid() : null
    console.log(`service: ${installed ? `installed (${store.tildify(svc.file)})` : "not installed"}${pid ? ` (pid ${pid})` : ""}\nanswering: ${up ? `yes, ${BOARD_URL}` : "no"}\nlogs: ${svc.log}`)
    return
  }

  if (installed && !opt.dev) {
    if (!(await boardUp())) {
      try { svc.start() } catch {}
      if (!(await boardUp(15_000))) die(`The board service isn't answering; check ${svc.log} or run ws board --rebuild`)
    }
    console.log(BOARD_URL)
    openUrl(BOARD_URL)
    return
  }
  return devBoard()
}

// No service (or --dev): a dev server in this terminal. Started without blocking, so the
// page can be opened once the server answers.
async function devBoard() {
  needBoardDeps()
  const port = String(opt.port || BOARD_PORT)
  const url = `http://127.0.0.1:${port}`
  if (!opt.dev) console.log(dim("Tip: ws board --install keeps it running in the background."))
  console.log(`Board: ${url}  (data: ${store.tildify(store.ROOT)}; Ctrl-C to stop)`)
  const child = spawn("npx", ["next", "dev", "-H", "127.0.0.1", "-p", port], { cwd: boardApp(), stdio: "inherit", env: process.env })
  // Ctrl-C reaches the server too; wait for it to stop and pass on its exit code.
  process.on("SIGINT", () => {})
  const exited = new Promise((ok) => {
    child.on("error", (e) => { console.error(`Couldn't start the board: ${e.message}`); ok(1) })
    child.on("exit", (code, signal) => ok(code ?? (signal ? 128 + (os.constants.signals[signal] || 0) : 0)))
  })
  boardUp(120_000, url).then((up) => { if (up && child.exitCode === null) openUrl(url) })
  process.exit(await exited)
}

async function cmdBoard() {
  if (process.platform === "linux") return cmdBoardSystemd()
  const app = boardApp()
  const installed = process.platform === "darwin" && await fs.access(BOARD_PLIST).then(() => true, () => false)
  if ((opt.install || opt.rebuild) && process.platform !== "darwin") {
    die("The background service is available on macOS (launchd) and Linux (systemd). Use `ws board` (a dev server in this terminal).")
  }

  if (opt.install) {
    buildBoard()
    const node = stableNode()
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${BOARD_LABEL}</string>
  <key>ProgramArguments</key><array>
    <string>${xml(node)}</string>
    <string>${xml(path.join(app, "node_modules", "next", "dist", "bin", "next"))}</string>
    <string>start</string><string>-H</string><string>127.0.0.1</string><string>-p</string><string>${BOARD_PORT}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(app)}</string>
  <key>EnvironmentVariables</key><dict>
    <key>NEXT_DIST_DIR</key><string>${BOARD_DIST}</string>
    <key>NODE_ENV</key><string>production</string>
    <key>PATH</key><string>${xml(path.join(os.homedir(), ".local", "bin"))}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
    <key>WS_ROOT</key><string>${xml(store.ROOT)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Standard</string>
  <key>StandardOutPath</key><string>${xml(BOARD_LOG)}</string>
  <key>StandardErrorPath</key><string>${xml(BOARD_LOG)}</string>
</dict>
</plist>
`
    await unloadBoard()
    await fs.mkdir(path.dirname(BOARD_PLIST), { recursive: true })
    await fs.writeFile(BOARD_PLIST, plist)
    // launchd can still be tearing down the old job; retry the load briefly.
    let r
    for (let i = 0; i < 10; i++) {
      r = spawnSync("launchctl", ["bootstrap", gui(), BOARD_PLIST], { encoding: "utf-8" })
      if (r.status === 0) break
      await new Promise((ok) => setTimeout(ok, 1000))
    }
    if (r.status !== 0) die(`launchctl bootstrap failed: ${r.stderr || r.status}`)
    if (!(await boardUp(20_000))) die(`Service installed but not answering yet; check ${store.tildify(BOARD_LOG)}`)
    console.log(`Board service running at ${BOARD_URL} (starts at login; log: ${store.tildify(BOARD_LOG)})`)
    openUrl(BOARD_URL)
    return
  }

  if (opt.uninstall) {
    if (!installed) return console.log("Board service isn't installed.")
    await unloadBoard()
    await fs.rm(BOARD_PLIST, { force: true })
    return console.log("Board service removed. `ws board --dev` still runs it on demand.")
  }

  if (opt.rebuild) {
    if (!installed) die("Board service isn't installed (ws board --install).")
    buildBoard()
    spawnSync("launchctl", ["kickstart", "-k", `${gui()}/${BOARD_LABEL}`])
    if (!(await boardUp(20_000))) die(`Rebuilt, but the service isn't answering; check ${store.tildify(BOARD_LOG)}`)
    return console.log(`Rebuilt and restarted: ${BOARD_URL}`)
  }

  if (opt.status) {
    const up = await boardUp()
    const p = spawnSync("launchctl", ["print", `${gui()}/${BOARD_LABEL}`], { encoding: "utf-8" })
    const pid = p.stdout?.match(/\bpid = (\d+)/)?.[1]
    console.log(`service: ${installed ? "installed" : "not installed"}${pid ? ` (pid ${pid})` : ""}\nanswering: ${up ? `yes, ${BOARD_URL}` : "no"}\nlog: ${store.tildify(BOARD_LOG)}`)
    return
  }

  if (installed && !opt.dev) {
    if (!(await boardUp())) {
      spawnSync("launchctl", ["kickstart", `${gui()}/${BOARD_LABEL}`])
      if (!(await boardUp(15_000))) die(`The board service isn't answering; check ${store.tildify(BOARD_LOG)} or run ws board --rebuild`)
    }
    console.log(BOARD_URL)
    openUrl(BOARD_URL)
    return
  }

  return await devBoard()
}

async function cmdSetup() {
  // Loaded only here, so nothing in setup can affect hooks or other commands.
  const { runSetup, runUninstall, detectTools } = await import("../lib/setup.mjs")
  const tools = await detectTools({ claude: opt.claude, codex: opt.codex, gemini: opt.gemini })
  if (opt.uninstall) {
    const { problems } = await runUninstall({ tools, dryRun: opt["dry-run"] })
    if (problems.length) die(`\nNot everything was removed:\n  ${problems.join("\n  ")}`)
    return
  }
  if (!tools.length && !opt["no-hooks"]) console.log("No Claude Code, Codex or Gemini CLI found; setting up the data folder and CLI only. Re-run with --claude, --codex or --gemini later.")
  const { problems } = await runSetup({ tools, link: !opt["no-link"], hooks: !opt["no-hooks"], mcp: !opt["no-mcp"], skill: !opt["no-skill"], dryRun: opt["dry-run"] })
  if (problems.length) die(`\nSetup finished with problems:\n  ${problems.join("\n  ")}`)
  if (!opt["dry-run"]) console.log(`\nNext: ws new <id> --title "…" --cwd <project folder>, then start a session in that folder. \`ws board\` opens the board.`)
}

async function cmdHook(tool, event) {
  // Hooks must never break a session: swallow everything, log errors to a file.
  try {
    let raw = ""
    for await (const chunk of process.stdin) raw += chunk
    const p = raw.trim() ? JSON.parse(raw) : {}
    const ctx = { tool, session_id: p.session_id, transcript_path: p.transcript_path, cwd: p.cwd, reason: p.reason, wsId: process.env.WS_ID }
    if (event === "start") {
      // Structured output: Codex parses stdout that starts with "[" as JSON; Gemini requires JSON-only stdout. All three accept this form.
      // Retry any queued summaries while we're here (detached; never blocks startup).
      try { if (process.env.WS_NO_SPAWN !== "1" && (await summarize.listQueue()).length && (await summarize.llmConfig())) summarize.spawnDrain() } catch {}
      // Pick up other machines' changes in the background (never delays the session).
      try { sync.kick() } catch {}
      try { if (process.env.WS_NO_SPAWN !== "1" && CONFIG.expireDays && (await summarize.tidyDue())) summarize.spawnTidy() } catch {}
      const note = await capture.startContext(ctx)
      if (note) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: note } }) + "\n")
    } else if (event === "prompt") {
      const note = await capture.promptContext({ ...ctx, prompt: p.prompt })
      if (note) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: note } }) + "\n")
    } else if (event === "end") {
      const r = await capture.captureSession(ctx)
      if (process.env.WS_DEBUG) console.error(JSON.stringify(r))
      try { if (store.isDirty()) sync.kick() } catch {}
    }
  } catch (e) {
    try { await fs.appendFile(path.join(store.ROOT, "hook-errors.log"), `${new Date().toISOString()} ${tool} ${event}: ${e.stack || e}\n`) } catch {}
  }
  process.exit(0)
}

// ------------------------------------------------------------------ prompt library
// What each `ws library` subcommand takes; anything else is refused there.
const LIB_FIELDS = ["title", "description", "tag", "tool", "text", "file", "length", "require", "help"]
const LIB_OPTS = {
  ls: ["tag", "all", "json", "help"], list: ["tag", "all", "json", "help"],
  show: ["json", "help"], find: ["tag", "all", "limit", "json", "help"], search: ["tag", "all", "limit", "json", "help"],
  tags: ["json", "help"], history: ["json", "help"],
  add: LIB_FIELDS, new: LIB_FIELDS, edit: LIB_FIELDS,
  use: ["no-copy", "draft", "help"], go: ["claude", "codex", "gemini", "tool", "draft", "help"],
  approve: ["note", "hash", "json", "help"], test: ["input", "release", "json", "help"], runs: ["limit", "json", "help"], run: ["json", "help"],
  diff: ["json", "help"], rate: ["note", "run", "use", "help"], feedback: ["json", "help"], suggest: ["help"],
  rename: ["help"], rm: ["help"], archive: ["help"], restore: ["help"], purge: ["yes", "help"],
  export: ["all", "force", "help"], import: ["help"],
}

function libVars(sub, rest) {
  const vars = Object.create(null)
  for (const a of rest) {
    const m = /^([\w.-]+)=([\s\S]*)$/.exec(a)
    if (!m) die(`ws library ${sub} takes var=value after the name (got "${a}")`)
    vars[m[1]] = m[2]
  }
  return vars
}

async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  return Buffer.concat(chunks).toString("utf-8")
}

// The prompt text for add/edit: --text, --file (- is stdin), piped stdin (add), else $EDITOR.
async function libBody(name, current, { piped }) {
  if (opt.text !== undefined && opt.file !== undefined) die("Give --text or --file, not both")
  if (typeof opt.text === "string") return opt.text
  if (opt.text === true) die("--text needs the prompt text")
  if (typeof opt.file === "string") return opt.file === "-" ? readStdin() : fs.readFile(path.resolve(opt.file), "utf-8")
  if (opt.file === true) die("--file needs a path (or - for stdin)")
  if (piped && !process.stdin.isTTY) return readStdin()
  return editPrompt(name, current, 0, "saving")
}

// The workstream a use belongs to: WS_ID when set (a session ws started; one merged since counts
// for the workstream it went into, as the session hooks do), else this folder's.
async function libWhere() {
  try {
    const list = await store.listWorkstreams({ logs: false })
    const id = process.env.WS_ID
    if (id && store.ID_RE.test(id)) return store.mergedInto(list, id) || id
    return capture.matchWorkstream(list, process.cwd()).link || null
  } catch { return process.env.WS_ID && store.ID_RE.test(process.env.WS_ID) ? process.env.WS_ID : null }
}

// Text typed in the editor is never lost: a save that fails leaves it in a file to use again.
async function keepDraft(L, name, body, e, hint) {
  const keep = path.join(L.DIR, `unsaved-${name}-${Date.now()}.md`)
  await fs.mkdir(L.DIR, { recursive: true, mode: 0o700 })
  await fs.writeFile(keep, body, { mode: 0o600, flag: "wx" })
  die(`ws: ${e.message}\nYour text is in ${store.tildify(keep)}. ${hint}: ws library ${hint.startsWith("Under") ? "add <name>" : `edit ${name}`} --file ${JSON.stringify(keep)}`)
}

// --require can be given several times; "--require none" clears the list.
const requireOpt = () => {
  if (opt.require === undefined) return undefined
  const list = [].concat(opt.require)
  if (list.some((r) => r === true || r === "")) die('--require needs a requirement ("table: A | B", "mention: text", or plain words)')
  return list.length === 1 && list[0] === "none" ? [] : list
}

// "approved v3", "approved v3, draft changed", "not approved"
function relWord(rel, long = false) {
  if (!rel) return ""
  if (!rel.approved) return long ? "not approved (ws library approve)" : "draft"
  return `approved v${rel.approved.version}${rel.changed ? `, draft changed${long ? " since (ws library diff name@release name)" : ""}` : ""}${long ? ` · ${rel.approved.hash}` : ""}`
}

function printChecks(checks) {
  for (const c of checks) console.log(`${c.ok === true ? "✓" : c.ok === false ? "✗" : "·"} ${c.requirement}  ${dim(c.detail)}`)
}

const tagOpt = () => { if (opt.tag === true) die("--tag needs a value"); return typeof opt.tag === "string" ? opt.tag : undefined }

async function cmdLibrary(sub, rest) {
  const L = await library()
  sub ||= "ls"
  if (!LIB_OPTS[sub]) die(`ws library: unknown subcommand "${sub}" (ls, show, find, tags, history, add, edit, approve, use, go, test, runs, run, diff, rate, feedback, suggest, rename, rm, restore, purge, export, import)`)
  const bad = Object.keys(opt).filter((k) => !LIB_OPTS[sub].includes(k))
  if (bad.length) die(`ws library ${sub} doesn't take ${bad.map((b) => `--${b}`).join(", ")}`)
  const nameArg = () => need(rest[0], "<name>")

  if (sub === "ls" || sub === "list") {
    if (rest.length) die(`ws library ls takes no words (to search: ws library find ${rest.join(" ")})`)
    const list = await L.listPrompts({ tag: tagOpt(), archived: !!opt.all })
    if (opt.json) return console.log(JSON.stringify(list, null, 2))
    if (!list.length) {
      return console.log(opt.all ? "No archived prompts." : opt.tag ? `No prompts tagged "${opt.tag}".` : `The prompt library is empty. Save one:\n  ws library add <name> --title "What it's for" --text "The prompt…"\n  (or pipe it in, or leave out --text to write it in $EDITOR). {{name}} in a prompt marks a value to fill in.`)
    }
    const wide = Math.max(...list.map((p) => p.name.length))
    for (const p of list) {
      const meta = [p.tags.length ? p.tags.map((t) => `#${t}`).join(" ") : "", p.vars.length ? `needs ${p.vars.join(", ")}` : "", p.uses ? `used ${p.uses}×` : "", `v${p.version}`, relWord(p.release)].filter(Boolean)
      console.log(`${bold(p.name.padEnd(wide))}  ${p.title}${dim(`  — ${meta.join(" · ")}`)}`)
    }
    return console.log(dim(`\n${list.length} prompt${list.length === 1 ? "" : "s"}${opt.all ? " archived" : ""} · ws library show <name> · ws library use <name> · ${store.tildify(L.DB_FILE)}`))
  }
  if (sub === "show") {
    const p = await L.getPrompt(nameArg())
    if (opt.json) return console.log(JSON.stringify(p, null, 2))
    const head = [`${p.title}  (${p.name} v${p.version}${p.latest ? `, latest is v${p.latest}` : ""}${p.archived ? ", archived" : ""})`]
    if (p.description) head.push(p.description)
    const meta = [p.tags.length ? `tags: ${p.tags.join(", ")}` : "", p.tool ? `tool: ${p.tool}` : "", p.vars.length ? `needs: ${p.vars.join(", ")}` : "", `used ${p.uses}×`, relWord(p.release, true), !p.latest && p.release.hash ? `draft ${p.release.hash}` : ""].filter(Boolean)
    const req = [p.length ? `length: ${p.length}` : "", ...p.requires.map((r) => `requires: ${r}`), ...p.includes.map((i) => `includes: ${i.name}${i.version ? `@${i.version}` : ""}`)].filter(Boolean)
    console.log(dim(`${head.join("\n")}\n${meta.join(" · ")}${req.length ? `\n${req.join("\n")}` : ""}${p.release.error ? `\n✗ ${p.release.error}` : ""}\n`))
    return console.log(p.body)
  }
  if (sub === "find" || sub === "search") {
    if (!rest.length) die("ws library find needs words to look for")
    const limit = opt.limit === undefined ? 50 : typeof opt.limit === "string" && /^\d+$/.test(opt.limit) ? Number(opt.limit) : NaN
    if (!Number.isInteger(limit) || limit < 1) die("--limit must be a whole number above 0")
    const hits = await L.findPrompts(rest.join(" "), { tag: tagOpt(), archived: !!opt.all, limit })
    if (opt.json) return console.log(JSON.stringify(hits, null, 2))
    if (!hits.length) return console.log(`No prompts match "${rest.join(" ")}".`)
    for (const p of hits) console.log(`${bold(p.name)}  ${p.title}${p.tags.length ? dim(`  ${p.tags.map((t) => `#${t}`).join(" ")}`) : ""}\n  ${dim(p.excerpt)}`)
    return
  }
  if (sub === "tags") {
    const tags = await L.listTags()
    if (opt.json) return console.log(JSON.stringify(tags, null, 2))
    if (!tags.length) return console.log("No tags yet (ws library edit <name> --tag a,b).")
    for (const t of tags) console.log(`${bold(t.tag)}  ${dim(String(t.count))}`)
    return
  }
  if (sub === "history") {
    const h = await L.promptHistory(nameArg())
    if (opt.json) return console.log(JSON.stringify(h, null, 2))
    console.log(bold(`${h.name}: version ${h.version}, used ${h.uses}×`))
    console.log(dim(relWord(h.release, true)))
    for (const v of h.versions) console.log(`  v${String(v.version).padEnd(3)} ${v.at.slice(0, 16).replace("T", " ")}  ${v.changed.join(", ")}${v.approved ? "  ✓ approved" : ""}  ${dim(`(${v.chars} chars) ws library show ${h.name}@${v.version}`)}`)
    if (h.releases.length) {
      console.log(bold("Releases"))
      for (const r of h.releases) console.log(`  v${String(r.version).padEnd(3)} ${r.at.slice(0, 16).replace("T", " ")}  ${r.hash}${r.by ? `  by ${r.by}` : ""}${r.note ? `  — ${r.note}` : ""}`)
    }
    if (h.recent_uses.length) {
      console.log(bold("Recent uses"))
      for (const u of h.recent_uses) console.log(`  ${u.at.slice(0, 16).replace("T", " ")}  ${u.via}${u.workstream ? ` in ${u.workstream}` : ""}${u.tool ? ` (${u.tool})` : ""}  v${u.version}${u.hash ? ` ${u.hash}` : ""}${u.rating ? `  ${u.rating}/5` : ""}${u.note ? `  — ${u.note}` : ""}  ${dim(`use ${u.id}`)}`)
    }
    return
  }
  if (sub === "add" || sub === "new" || sub === "edit") {
    const name = nameArg()
    if (rest.length > 1) die(`ws library ${sub} takes one name; put the prompt in --text, --file or $EDITOR (got "${rest[1]}")`)
    L.checkName(name)
    const fields = { name, title: opt.title, description: opt.description, tags: opt.tag, tool: opt.tool, length: opt.length, requires: requireOpt() }
    for (const k of ["title", "description", "tag", "tool", "length"]) if (opt[k] === true) die(`--${k} needs a value`)
    if (sub === "edit") {
      const cur = await L.getPrompt(name)
      const metaOnly = ["title", "description", "tag", "tool", "length", "require"].some((k) => opt[k] !== undefined) && opt.text === undefined && opt.file === undefined
      if (!metaOnly) fields.body = await libBody(name, cur.body, { piped: false })
      let r
      try {
        r = await L.savePrompt(fields, { create: false, expectVersion: cur.token })
      } catch (e) {
        if (fields.body === undefined || opt.text !== undefined || (opt.file !== undefined && opt.file !== "-")) throw e
        await keepDraft(L, name, fields.body, e, /changed since|different prompt/.test(e.message) ? "After a look at the newer version" : "Once it is fixed")
      }
      const after = (await L.getPrompt(name)).release
      const rel = after.approved && after.changed ? ` Uses still get the approved version ${after.approved.version} until you run ws library approve ${name}.` : ""
      return console.log((r.changed ? `Saved ${name} as version ${r.version}.` : r.restored ? `Restored ${name} (no change to its text).` : `No change; ${name} stays at version ${r.version}.`) + rel)
    }
    // A name that is taken is refused before anyone types a prompt for it.
    if ((await L.promptVersion(name)) !== null) die(`ws: A prompt named "${name}" already exists (ws library edit ${name} changes it)`)
    const typed = opt.text === undefined && opt.file === undefined && process.stdin.isTTY
    fields.body = await libBody(name, "", { piped: true })
    let r
    try {
      r = await L.savePrompt(fields, { create: true })
    } catch (e) {
      if (!typed) throw e
      await keepDraft(L, name, fields.body, e, "Under a free name")
    }
    const p = await L.getPrompt(name)
    if (r.includedBy?.length) console.log(`Note: ${r.includedBy.join(", ")} include a prompt by this name, and now include this one.`)
    return console.log(`Saved ${name} (version ${r.version})${p.vars.length ? `; it needs ${p.vars.join(", ")}` : ""}. ws library use ${name}${p.vars.map((v) => ` ${v}=…`).join("")}`)
  }
  if (sub === "use") {
    const name = nameArg()
    const r = await L.renderPrompt(name, libVars(sub, rest.slice(1)), { draft: !!opt.draft })
    const { prompt, text } = r
    if (prompt.archived) console.error(dim(`(${prompt.name} is archived)`))
    if (L.servedNote(r)) console.error(dim(`(${L.servedNote(r)})`))
    process.stdout.write(`${text}\n`)
    await L.recordUse(prompt.name, { via: "cli", workstream: await libWhere(), version: prompt.version, id: prompt.id, created: prompt.created, hash: r.hash })
    if (!opt["no-copy"] && copy(text)) console.error(dim("\n(copied to clipboard)"))
    return
  }
  if (sub === "go") {
    const name = nameArg()
    const r = await L.renderPrompt(name, libVars(sub, rest.slice(1)), { draft: !!opt.draft })
    const { prompt, text } = r
    if (L.servedNote(r)) console.error(dim(`(${L.servedNote(r)})`))
    const t = toolOpt() || prompt.tool || "claude"
    if (!LAUNCHABLE.includes(t)) die(`ws library go can't launch ${t}`)
    const edited = await editPrompt(name, text)
    const cwd = process.cwd()
    const env = { ...process.env }
    delete env.WS_ID
    const owner = capture.matchWorkstream(await store.listWorkstreams({ logs: false }), cwd).link
    // Recording the use never stops the launch (the prompt may have been renamed meanwhile).
    try { await L.recordUse(prompt.name, { via: "go", workstream: owner || null, tool: t, version: prompt.version, id: prompt.id, created: prompt.created, hash: r.hash }) } catch (e) { console.error(dim(`(use not recorded: ${e.message})`)) }
    L.closeLibrary()
    console.error(dim(`→ ${t} in ${store.tildify(cwd)} (prompt ${name}${owner ? `; filed under ${owner}, this folder's workstream` : ""})`))
    return launch(t, launchArgv(t, edited, { title: prompt.title }), cwd, env)
  }
  if (sub === "approve") {
    if (opt.hash === true) die("--hash needs the hash ws library show printed")
    const r = await L.approvePrompt(nameArg(), { note: typeof opt.note === "string" ? opt.note : "", expectHash: typeof opt.hash === "string" ? opt.hash : undefined })
    if (opt.json) return console.log(JSON.stringify(r, null, 2))
    if (!r.changed) return console.log(`${r.name} version ${r.version} is already the approved release (${r.hash}).`)
    if (!opt.hash && r.includes?.length) console.log(dim(`With its includes as they read now: ${r.includes.map((i) => `${i.name} v${i.version}`).join(", ")} (--hash <hash from show> refuses it if they changed)`))
    console.log(`Approved ${r.name} version ${r.version} (${r.hash}). use, go and agents now get this text${r.latest !== r.version ? `; the draft is version ${r.latest}` : ""}.`)
    if (r.unapproved_includes.length) console.log(`It includes drafts that aren't approved themselves; their text as of now is frozen into this release: ${r.unapproved_includes.join(", ")}`)
    return
  }
  if (sub === "test") {
    const name = nameArg()
    if (opt.release && /@\d+$/.test(name)) die("ws library test runs the release or a version, not both: leave out --release or the @N")
    const inputs = []
    for (const f of opt.input || []) {
      if (f === "-" ) inputs.push({ name: "stdin", text: await readStdin() })
      else inputs.push({ name: path.basename(f), text: await fs.readFile(path.resolve(f), "utf-8") })
    }
    console.error(dim(`Running ${name}${opt.release ? " (release)" : ""}${inputs.length ? ` on ${inputs.map((i) => i.name).join(", ")}` : ""}…`))
    const run = await L.testPrompt(name, { vars: libVars(sub, rest.slice(1)), inputs, release: !!opt.release })
    if (opt.json) return console.log(JSON.stringify(run, null, 2))
    console.log(run.output)
    console.log(dim(`\n— run ${run.id} · ${run.name} v${run.version} ${run.hash} · ${run.model || "model"}`))
    printChecks(run.checks)
    return console.log(dim(`ws library rate ${run.name} <1-5> --run ${run.id} --note "…" · ws library diff <run id> ${run.id}`))
  }
  if (sub === "runs") {
    const limit = opt.limit === undefined ? 20 : /^\d+$/.test(String(opt.limit)) ? Number(opt.limit) : NaN
    if (!Number.isInteger(limit) || limit < 1) die("--limit must be a whole number above 0")
    const runs = await L.listRuns(nameArg(), { limit })
    if (opt.json) return console.log(JSON.stringify(runs, null, 2))
    if (!runs.length) return console.log(`No test runs of ${rest[0]} yet (ws library test ${rest[0]} --input file).`)
    for (const r of runs) {
      const ok = r.checks.filter((c) => c.ok === true).length, bad = r.checks.filter((c) => c.ok === false).length
      console.log(`${bold(`run ${r.id}`)}  v${r.version} ${r.hash}  ${r.at.slice(0, 16).replace("T", " ")}  ${r.inputs.map((i) => i.name).join(", ") || "no inputs"}${r.checks.length ? `  ✓${ok}${bad ? ` ✗${bad}` : ""}` : ""}${r.rating ? `  ${r.rating}/5` : ""}`)
      console.log(`  ${dim(r.excerpt)}`)
    }
    return
  }
  if (sub === "run") {
    const run = await L.getRun(need(rest[0], "<run id>"))
    if (opt.json) return console.log(JSON.stringify(run, null, 2))
    console.log(dim(`run ${run.id} · ${run.name} v${run.version} ${run.hash} · ${run.model || "model"} · ${run.at.slice(0, 16).replace("T", " ")} · inputs: ${run.inputs.map((i) => i.name).join(", ") || "none"}${run.rating ? ` · ${run.rating}/5` : ""}${run.note ? ` — ${run.note}` : ""}\n`))
    console.log(run.output)
    console.log("")
    return printChecks(run.checks)
  }
  if (sub === "diff") {
    const r = await L.comparePrompts(need(rest[0], "<name@N or run id>"), need(rest[1], "<name@N or run id>"))
    if (opt.json) return console.log(JSON.stringify(r, null, 2))
    const label = (x) => (typeof x === "string" ? x : `run ${x.id} (${x.name} v${x.version})`)
    console.log(bold(`--- ${label(r.a)}\n+++ ${label(r.b)}`))
    for (const f of r.fields || []) console.log(`${f.field}: ${JSON.stringify(f.a)} → ${JSON.stringify(f.b)}`)
    if (r.kind === "runs") {
      const sum = (x) => x.checks.map((c) => `${c.ok === true ? "✓" : c.ok === false ? "✗" : "·"} ${c.requirement}`).join("; ")
      if (r.a.checks.length || r.b.checks.length) console.log(dim(`checks: ${sum(r.a) || "none"}  →  ${sum(r.b) || "none"}`))
    }
    const color = process.stdout.isTTY
    for (const l of r.lines) {
      const line = `${l.op}${l.line}`
      console.log(!color || l.op === " " ? line : l.op === "-" ? `\x1b[31m${line}\x1b[0m` : `\x1b[32m${line}\x1b[0m`)
    }
    return
  }
  if (sub === "rate") {
    const name = nameArg()
    const id = (v, what) => (v === undefined ? undefined : /^\d+$/.test(String(v)) ? Number(v) : die(`--${what} needs an id`))
    const r = await L.ratePrompt(name, need(rest[1], "<1-5>"), { note: typeof opt.note === "string" ? opt.note : undefined, run: id(opt.run, "run"), use: id(opt.use, "use") })
    return console.log(`Rated ${r.run ? `run ${r.run}` : `use ${r.use} (v${r.version})`} of ${name}: ${r.rating}/5.`)
  }
  if (sub === "feedback") {
    const f = await L.promptFeedback(nameArg())
    if (opt.json) return console.log(JSON.stringify(f, null, 2))
    if (!f.items.length) return console.log(`No ratings or notes on ${f.name} yet (ws library rate ${f.name} <1-5> --note "…").`)
    for (const v of f.versions) console.log(`${bold(`v${v.version}`)}  ${v.average}/5 from ${v.ratings}`)
    for (const i of f.items) console.log(`  ${(i.at || "").slice(0, 16).replace("T", " ")}  ${i.kind} ${i.id} v${i.version}${i.rating ? `  ${i.rating}/5` : ""}${i.note ? `  — ${i.note}` : ""}`)
    return
  }
  if (sub === "suggest") {
    const r = await L.suggestRevision(nameArg())
    console.log(r.text)
    return console.error(dim(`\n(Drafted by ${r.model} from ${r.notes} note${r.notes === 1 ? "" : "s"} on v${r.version}. Nothing was saved: to keep it, ws library edit ${r.name} --file <file>.)`))
  }
  if (sub === "rename") {
    const r = await L.renamePrompt(nameArg(), need(rest[1], "<new name>"))
    console.log(`Renamed ${r.from || r.name} to ${r.name}.`)
    if (r.dependents?.length) console.log(`These include it as {{> ${r.from}}} and need editing before they can be used: ${r.dependents.map((p) => p.name).join(", ")}`)
    return
  }
  if (sub === "rm" || sub === "archive") {
    const r = await L.archivePrompt(nameArg(), true)
    console.log(r.changed ? `Archived ${r.name} (every version kept; ws library restore ${r.name} brings it back).` : `${r.name} is already archived.`)
    if (r.dependents?.length) console.log(`It is still filled in where it is included: ${r.dependents.map((p) => p.name).join(", ")}`)
    return
  }
  if (sub === "restore") {
    const r = await L.archivePrompt(nameArg(), false)
    return console.log(r.changed ? `Restored ${r.name}.` : `${r.name} isn't archived.`)
  }
  if (sub === "purge") {
    const name = nameArg()
    if (!opt.yes) die(`ws library purge deletes ${name} and every version of it for good; add --yes`)
    await L.purgePrompt(name)
    return console.log(`Deleted ${name} and its history.`)
  }
  if (sub === "export") {
    const dir = path.resolve(need(rest[0], "<dir>"))
    const r = await L.exportLibrary(dir, { all: !!opt.all, force: !!opt.force })
    console.log(`Wrote ${r.written.length} prompt${r.written.length === 1 ? "" : "s"} to ${store.tildify(dir)}${r.same.length ? ` (${r.same.length} already up to date)` : ""}.`)
    if (r.skipped.length) { console.log(`Not replaced (the file there differs; --force replaces it): ${r.skipped.join(", ")}`); process.exitCode = 1 }
    if (r.pinned.length) console.log(`Pinned includes, which won't mean the same after an import (only the latest text travels and versions start again at 1); edit them there: ${r.pinned.map((x) => `${x.name} → ${x.include}`).join(", ")}`)
    console.log(dim("Approvals, test runs, ratings and earlier versions stay on this machine; approve again after an import."))
    return
  }
  if (sub === "import") {
    const r = await L.importLibrary(path.resolve(need(rest[0], "<file.md|dir>")))
    const bits = [r.added.length && `${r.added.length} added`, r.updated.length && `${r.updated.length} updated (new version)`, r.same.length && `${r.same.length} unchanged`].filter(Boolean)
    console.log(bits.length ? `${bits.join(", ")}.` : "Nothing to import.")
    for (const e of r.errors) console.log(`  ${store.tildify(e.file)}: ${e.error}`)
    if (r.errors.length) process.exitCode = 1
  }
}

// Options that only mean something to one command; anything else is an error there,
// so `ws setup --unistall` (typo) or `ws board --dry-run` doesn't silently do the default.
const ONLY = {
  find: ["ws", "kind", "current", "limit", "json", "help"],
  search: ["ws", "kind", "current", "limit", "json", "help"],
  setup: ["claude", "codex", "gemini", "dry-run", "no-link", "no-hooks", "no-mcp", "no-skill", "uninstall", "help"],
  board: ["install", "uninstall", "rebuild", "status", "dev", "port", "no-open", "help"],
  sync: ["status", "quiet", "wait", "install", "uninstall", "json", "help"],
  waiting: ["me", "all", "limit", "json", "help"],
  next: ["all", "json", "help"],
  ideas: ["all", "json", "help"],
  tidy: ["dry-run", "days", "quiet", "help"],
  ls: ["all", "group", "ungrouped", "flat", "json", "help"],
  list: ["all", "group", "ungrouped", "flat", "json", "help"],
  groups: ["all", "json", "help"],
  group: ["all", "json", "help"],
  merge: ["yes", "dry-run", "across-shares", "json", "help"],
  procedures: ["json", "help"],
  procedure: ["json", "help"],
  library: [...new Set(Object.values(LIB_OPTS).flat())],
  lib: [...new Set(Object.values(LIB_OPTS).flat())],
  resume: ["claude", "codex", "gemini", "tool", "print", "help"],
  refile: ["from", "relink", "include-older", "dry-run", "across-shares", "help"],
}

async function cmdSync() {
  if (opt.install || opt.uninstall) return cmdSyncTimer()
  if (opt.status) {
    if (!sync.enabled()) return console.log("Sync isn't set up on this machine (see docs/SYNC.md).")
    const st = await sync.status()
    if (opt.json) return console.log(JSON.stringify(st, null, 2))
    for (const r of st) {
      console.log(`${bold(r.repo)}  ${store.tildify(r.dir)}  ${r.remote ? `→ ${r.remote}` : dim("(local only)")}`)
      if (r.state) { console.log(`  ${r.state}`); continue }
      console.log(`  ${r.pending ? `${r.pending} changed file(s) not yet committed` : "nothing uncommitted"}` +
        (r.ahead !== null ? ` · ${r.ahead} to push · ${r.behind} to pull` : "") + (r.last ? ` · remote last changed ${r.last}` : ""))
    }
    return
  }
  if (!sync.enabled()) {
    if (opt.quiet) return
    die("Sync isn't set up on this machine: add sync.remote (and optionally sync.shares) to config.json. See docs/SYNC.md.")
  }
  const wait = Number(opt.wait || 0)
  if (wait > 0) await new Promise((r) => setTimeout(r, Math.min(wait, 60) * 1000))
  const results = await sync.syncAll()
  const bad = results.filter((r) => sync.BAD.includes(r.status))
  if (bad.length || results.some((r) => r.renames?.length)) {
    const line = `${new Date().toISOString()} ${results.map((r) => `${r.repo}:${r.status}${r.detail ? ` (${r.detail})` : ""}${r.renames ? ` renamed ${r.renames.join("; ")}` : ""}`).join(" ")}\n`
    try {
      const log = path.join(store.ROOT, "sync-problems.log")
      try { if ((await fs.lstat(log)).isSymbolicLink()) await fs.rm(log) } catch {}
      await fs.appendFile(log, line.replace(/[^\x20-\x7e\n]/g, "?"))
    } catch {}
  }
  if (opt.quiet) { if (bad.length) process.exitCode = 1; return }
  if (opt.json) return console.log(JSON.stringify(results, null, 2))
  for (const r of results) {
    console.log(`${r.repo}: ${r.status}${r.detail ? ` (${r.detail})` : ""}`)
    for (const n of r.renames || []) console.log(`  renumbered ${n}`)
  }
  if (bad.length) die(`\nSync stopped for ${bad.map((b) => b.repo).join(", ")}. Nothing was pushed or merged for it, and your files on this machine are unchanged. Fix what's named above, then run ws sync again.`)
}

async function cmdSyncTimer() {
  const files = sync.timerFiles()
  const uid = process.getuid?.()
  if (opt.uninstall) {
    if (process.platform === "darwin") for (const d of [`gui/${uid}`, `user/${uid}`]) spawnSync("launchctl", ["bootout", `${d}/${sync.TIMER_LABEL}`], { stdio: "ignore" })
    else spawnSync("systemctl", ["--user", "disable", "--now", `${sync.TIMER_LABEL}.timer`], { stdio: "ignore" })
    for (const f of files) await fs.rm(f.file, { force: true })
    return console.log("Background sync removed.")
  }
  if (!sync.enabled()) die("Set up sync in config.json first (docs/SYNC.md).")
  for (const f of files) { await fs.mkdir(path.dirname(f.file), { recursive: true }); await store.writeFileAtomic(f.file, f.text) }
  if (process.platform === "darwin") {
    // The GUI session when someone is logged in at the screen, else the background user domain (an SSH-only account).
    let ok = false
    for (const d of [`gui/${uid}`, `user/${uid}`]) {
      spawnSync("launchctl", ["bootout", `${d}/${sync.TIMER_LABEL}`], { stdio: "ignore" })
      if (spawnSync("launchctl", ["bootstrap", d, files[0].file], { stdio: "ignore" }).status === 0) { ok = true; console.log(`Background sync every 2 minutes (launchd, ${d}).`); break }
    }
    if (!ok) die(`Couldn't load ${files[0].file} with launchctl.`)
  } else {
    spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" })
    const r = spawnSync("systemctl", ["--user", "enable", "--now", `${sync.TIMER_LABEL}.timer`], { stdio: "inherit" })
    if (r.status !== 0) die("Couldn't enable the systemd user timer (is systemctl --user available? loginctl enable-linger keeps it running after logout).")
    console.log("Background sync every 2 minutes (systemd user timer ws.sync.timer).")
  }
}

async function cmdMergeDriver(rest) {
  // Called by git with paths, never by people; any failure means "conflict" (exit 1), which
  // makes the sync abort the merge rather than write a half-merged file.
  try { process.exit(await sync.runMergeDriver(rest[0], rest[1], rest[2], rest[3] || "")) } catch (e) {
    console.error(`ws merge-driver: ${e.message}`)
    process.exit(1)
  }
}

try {
  const [cmd, ...rest] = args
  if (platformProblem()) {
    if (cmd === "hook") process.exit(0) // hooks never fail a session
    die(platformProblem())
  }
  if (store.ROOT_PROBLEM) {
    if (cmd === "hook") process.exit(0) // hooks never fail a session
    die(store.ROOT_PROBLEM)
  }
  if (ONLY[cmd]) {
    const bad = Object.keys(opt).filter((k) => !ONLY[cmd].includes(k))
    if (bad.length) die(`ws ${cmd}: unknown option ${bad.map((b) => `--${b}`).join(", ")}\n\n${HELP}`)
  }
  if (cmd !== "hook" && CONFIG.problems.length) console.error(dim(`config.json: ${CONFIG.problems.join("; ")}`))
  if (opt.help || cmd === "help") console.log(HELP)
  // Read only when asked: every hook starts this file, and none may fail on a file a pull is rewriting.
  else if (cmd === "version") console.log(JSON.parse(await fs.readFile(new URL("../package.json", import.meta.url), "utf-8")).version)
  else if (opt.procedure !== undefined && !["prompt", "go", "hook"].includes(cmd)) die(`--procedure goes with \`ws go\` or \`ws prompt\` (see \`ws procedures\`)`)
  else if (!cmd) await cmdPick()
  else if (cmd === "setup") await cmdSetup()
  else if (cmd === "ls" || cmd === "list") await cmdLs(rest)
  else if (cmd === "groups") await cmdGroups()
  else if (cmd === "group") await cmdGroup(rest[0], rest.slice(1))
  else if (cmd === "show") await cmdShow(need(rest[0], "<id>"))
  else if (cmd === "find" || cmd === "search") await cmdFind(rest)
  else if (cmd === "prompt") await (opt.procedure !== undefined ? cmdPromptProcedure(rest) : cmdPrompt(need(rest[0], "<id>")))
  else if (cmd === "resume") await cmdResume(need(rest[0], "<id>"))
  else if (cmd === "go") await (opt.procedure !== undefined ? cmdGoProcedure(rest) : cmdGo(need(rest[0], "<id>")))
  else if (cmd === "procedures" || cmd === "procedure") await cmdProcedures(rest[0])
  else if (cmd === "library" || cmd === "lib") await cmdLibrary(rest[0], rest.slice(1))
  else if (cmd === "new") await cmdNew(rest[0])
  else if (cmd === "set") await cmdSet(rest[0], rest.slice(1))
  else if (cmd === "item" && rest[0] === "dates") await cmdItemDates(rest[1])
  else if (cmd === "item") await cmdItem(rest[0], rest[1], rest.slice(2))
  else if (cmd === "next") await cmdMarked("next", rest[0])
  else if (cmd === "ideas" || cmd === "idea") await cmdMarked("idea", rest[0])
  else if (cmd === "tidy") await cmdTidy()
  else if (cmd === "waiting") await cmdWaiting(rest.join(" ") || undefined)
  else if (cmd === "decide") await cmdDecide(rest[0], rest.slice(1))
  else if (cmd === "decisions") await cmdDecisions(rest[0])
  else if (cmd === "log") await cmdLog(rest[0], rest.slice(1))
  else if (cmd === "doctor") await cmdDoctor(rest[0])
  else if (cmd === "board") await cmdBoard()
  else if (cmd === "review") await cmdReview(rest[0], rest[1], rest[2])
  else if (cmd === "refile") await cmdRefile(rest[0], rest[1])
  else if (cmd === "summarize") await cmdSummarize(rest[0])
  else if (cmd === "eval") await cmdEval()
  else if (cmd === "merge") await cmdMerge(rest[0], rest[1])
  else if (cmd === "archive") await cmdArchive(rest[0], false)
  else if (cmd === "unarchive") await cmdArchive(rest[0], true)
  else if (cmd === "delete") await cmdDelete(rest[0])
  else if (cmd === "trash") await cmdTrash(rest[0], rest[1])
  else if (cmd === "stale") await cmdStale()
  else if (cmd === "mirror") await cmdMirror(rest[0], rest[1])
  else if (cmd === "inbox") await cmdInbox(rest[0], rest[1], rest[2], rest.slice(3))
  else if (cmd === "hook") await cmdHook(need(rest[0], "claude|codex|gemini"), need(rest[1], "start|end|prompt"))
  else if (cmd === "sync") await cmdSync()
  else if (cmd === "merge-driver") await cmdMergeDriver(rest)
  else die(`unknown command "${cmd}"\n\n${HELP}`)
  // Share what this command wrote with the other machines (detached; only when sync is set up).
  if (cmd !== "sync" && store.isDirty()) sync.kick()
} catch (e) {
  die(`ws: ${e.message}`)
}
