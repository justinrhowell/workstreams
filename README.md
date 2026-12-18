# ws

Workstream state for people who run many Claude Code, Codex and Gemini CLI sessions on the same piece of work.

A long piece of work (a client site, a migration, a research thread) spans dozens of sessions. What's still open tends to drift across memory notes, status docs and hand-written resume prompts. `ws` gives each workstream one place for:

- **open items** with stable IDs (`AB-3`), dated notes, who each is waiting on, and which come next
- **decisions**, with the reasons and the rejected options, superseded rather than edited
- **a session log**, one file per session, filled in automatically by hooks
- **pointers** to the project's own docs, which ws reads rather than copies

From those it builds a fresh resume prompt whenever you start a session. Everything is plain markdown on your machine. Nothing is sent anywhere unless you turn on the optional summarizer.

![The ws board: a Next list above workstreams in Active, Waiting, Parked and Done columns](docs/img/board.png)

## Quick start

Requires Node 22 or newer on the PATH that your agent CLIs see (hooks run `ws` through `#!/usr/bin/env node`), and at least one of Claude Code, Codex or Gemini CLI (0.26 or later, where hooks are on by default).

```bash
git clone https://github.com/justinrhowell/workstreams.git && cd workstreams
npm --prefix ws ci
node ws/bin/ws.mjs setup        # data folder, `ws` on PATH, hooks + MCP for each CLI it finds, /park for Claude Code
```

`ws setup` is safe to re-run: it only adds, updates or de-duplicates hook entries that are entirely ws's, keeps a timestamped backup of any settings file it changes, and updates the MCP registration if the repo or data folder moved. Custom hooks, including ones that call ws inside a larger command, are left alone. The `/park` skill is only ever created: a `/park` you already have is never replaced, and nothing is added when your skills folder is a link to another folder (`--no-skill` skips it). Use `--dry-run` to see what it would do, `--claude` / `--codex` / `--gemini` to set up one tool, and `ws setup --uninstall` to remove everything it added (your data stays). Codex asks you to approve new hooks once: run `/hooks` in Codex. For Gemini CLI, the hooks and the MCP server both go in `~/.gemini/settings.json`. It honours `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `GEMINI_CLI_HOME`.

Then create a workstream for a project folder and start working:

```bash
ws new site --title "Acme site rebuild" --cwd ~/code/acme-site
ws item add site "Fix the nav on mobile" --waiting "client: final copy"
ws go site            # edit the resume prompt, then launch Claude Code in that folder
ws resume site        # later: reopen the last session as it was, in the folder it was working in
```

Already in a Claude Code session? Type `ws go site` as a message: it loads the same resume prompt and files the session under that workstream.

Sessions that start in `~/code/acme-site` are told which workstream they're in and what's open. When they end, they're logged against it. Before you end or switch a session, `/park` (Claude Code) saves what it changed: it closes the items the session finished, adds what is left, and writes the note the next resume prompt shows. A session that logs its notes to one workstream is filed under that one, whichever folder it started in (a folder several projects share, your home folder, another project's folder). Three things come before its notes: a workstream it was started for with `ws go`, a filing you made by hand, and a sync share's edge, which a note never crosses. The rest go to `ws inbox`. Inbox sessions and summary drafts nobody looks at for 14 days leave their lists on their own; nothing a draft proposed is applied, and search still finds both.

To find something later, `ws find` searches every workstream's items, decisions and session logs, plus the inbox:

```bash
ws find vercel dns          # every word must match one record; "quoted phrase" matches exactly
ws find BG-3                # an item or decision ID finds that record first
ws find hosting --current   # leave out closed items, superseded decisions and finished workstreams
```

To decide what to work on, mark up to three items per workstream as next. Keep the maybes as ideas, which don't count as open work:

```bash
ws item next site S-1       # mark it; `ws item open` takes the mark off
ws next                     # everything marked next, across workstreams (also at the top of the board)
ws item idea site S-2       # keep it without counting it; `ws ideas` lists them
ws item note site S-1 "Copy approved"   # progress, dated, under the item
```

To see who everything is waiting on, across workstreams:

```bash
ws waiting --me             # what is waiting on you, oldest first
ws waiting Lee              # what you are waiting on from Lee
ws waiting                  # everyone, grouped by person
```

Each item records the day it was added, so the list shows how long it has waited. Tell ws your name once (`"me": "Your Name"` in `config.json`) so `--me` finds your items; an agent that writes "user" as the name is then stored under your name too.

Closed items and superseded decisions are listed after current ones and labelled as such. Agents get the same search as the `ws_find` MCP tool, so they can check whether something is already tracked or decided.

When the list gets long, put workstreams in groups, and fold the ones that turned out to be the same work into one:

```bash
ws ls                       # active and waiting workstreams, under their groups
ws ls --all                 # parked, done and archived ones too; `ws ls parked` lists one status
ws groups                   # each group: how many workstreams, in which status, how many open items
ws group set clients site shop     # put two workstreams in the group "clients" (this creates it)
ws ls --ungrouped           # what hasn't been sorted yet
ws merge shop-old shop --dry-run   # what would move from shop-old into shop
ws merge shop-old shop --yes
ws doctor --overlap         # folders inside folders, shared item prefixes, open items in finished workstreams
ws item move shop S-4 blog  # one item to the workstream it belongs to
ws refile 3f2a91c0 blog     # one session that was filed under the wrong workstream (ids: ws show shop)
ws refile --relink --dry-run       # every session that logged its notes to another workstream
```

A merge moves the open and closed items, decisions, session logs and summary drafts of the first workstream into the second under new IDs (`ws find` still finds them by the old ones) and puts the first in the trash as it was (`ws trash restore` brings it back). Two open items with the same text are kept once. A moved item gets a new ID in its new workstream and stays findable by the old one. [docs/procedures/consolidate.md](docs/procedures/consolidate.md) is a procedure for the whole review: copy it into `procedures/` in your data folder and run `ws go --procedure consolidate`.

Instructions you reuse across projects go in procedures: one Markdown file each, in the data folder, that any workstream can name and that also runs on its own:

```bash
ws procedures                                  # what there is, and which workstreams use each
ws go --procedure site-qa url=example.com env=staging   # start a session with it in this folder, tied to no workstream
```

## Prompt library

Prompts you reuse go in the prompt library: a SQLite database on this machine (`library/prompts.db` in the data folder). Every save keeps the earlier version, and each use is counted. `{{name}}` marks a value to fill in. Your agents reach it through the `ws_library_find`, `ws_library_get`, `ws_library_save` and `ws_library_rate` MCP tools, and the board has a Library tab.

```bash
ws library add code-review --title "Code review" --tag code --text "Review {{file}} for bugs and {{focus}}."
ws library                                     # list (also: ws lib); find <words>, tags, show <name>@2, history <name>
ws library use code-review file=src/app.ts focus=races   # print it filled in and copy it
ws library go code-review file=src/app.ts focus=races    # edit it, then start a session in this folder
ws library edit code-review --tag code,review  # a new version; with no options it opens $EDITOR
ws library export ~/prompts && ws library import ~/prompts   # move prompts between machines as Markdown
```

A prompt can also say what its output needs, and you can test and approve it before it is used:

```bash
ws library edit status-report --length "300-500 words" --require "table: Item | Status | Owner" --require "mention: risks"
ws library test status-report --input notes.md # run the draft on a sample with the model in config.json; checks the requirements
ws library diff status-report@2 status-report  # compare versions (or two test runs by id)
ws library approve status-report               # uses, `go`, agents and Copy now get this version; later edits are drafts
ws library rate status-report 3 --note "too long"   # rate the last use (or --run <id>); feedback lists the notes
```

- **Drafts and releases.** Once a prompt is approved, every use gets the approved text until you approve another version. Editing and testing work on the draft. A release is stored by a hash of its text, target length and requirements, and each use records the hash it got, so you can always tell which text produced an output. Approve on the CLI or the board: no MCP tool approves, and agents shouldn't run `ws library approve` for you.
- **Includes.** `{{> tone-formal}}` puts another saved prompt in place (its approved release, else its draft); `{{> tone-formal@3}}` pins a version. A release keeps the included text as it was when approved.
- **Requirements** go with the prompt: every use and test run gets them after the text, as a list headed "The output must meet these requirements". Test runs also check the output against them: `table: A | B` needs a Markdown table with those columns, `mention: x` needs the words, and anything else is listed to check by hand. A test run keeps its output and the checks, and stores the sources only by name and hash.
- **Export carries the latest text only.** Approvals, earlier versions, test runs and ratings stay on the machine, and an import starts at version 1, so approve again after importing; `export` names any pin to an older version, which won't mean the same on the other machine.
- `ws library suggest <name>` drafts a revision from the notes left on a prompt. It prints it and never saves it.

The database never syncs. Sync keeps it out through the clone's own `.git/info/exclude`. To share prompts between machines, export them on one and import them on the other. A prompt that already exists gets a new version only when the file differs. The library needs Node 22.13 or newer (`node:sqlite`). Nothing else in ws uses the database, so hooks and other commands keep working without it.

## The board (optional)

```bash
npm ci                # once, from the repo root
ws board              # http://127.0.0.1:3311
```

A local web view of every workstream: columns by status, staleness, the inbox, summarizer proposals, and per-workstream detail. With groups in use, a row of buttons above the columns shows one group at a time, and a workstream's panel has a field for its group. The search box (press `/`) runs the same search as `ws find`, lists the matches and narrows the columns to workstreams with a match. It binds to 127.0.0.1 and has no login. It refuses requests from other web pages (cross-origin, DNS rebinding) and requests a typical proxy marks as coming from elsewhere, but headers can be forged, so a program that can reach the port could still get in; so keep it local: never expose it through a tunnel, proxy or `0.0.0.0`. `ws board --install` keeps it running in the background: a launchd agent on macOS, a systemd user unit on Linux.

![A workstream opened on the board: copy the resume prompt, open items with notes and marks, ideas, decisions and sessions](docs/img/workstream.png)

## Parts

| Part | Where | What it does |
|---|---|---|
| CLI | `ws/bin/ws.mjs` | `setup`, `new`, `ls`, `go`, `prompt`, `find`, `item`, `decide`, `log`, `groups`, `merge`, `inbox`, `review`, `stale`, `doctor`, `board`, … (`ws help`) |
| Hooks | `ws hook claude\|codex\|gemini start\|end`, `ws hook claude prompt` | Start: tell the session what's open. End: log it, or put it in the inbox. Prompt (Claude Code): answer a typed `ws go <id>` |
| MCP server | `ws/mcp/server.mjs` | `ws_list`, `ws_show`, `ws_find`, `ws_next`, `ws_waiting`, `ws_compose`, `ws_item_*`, `ws_decide`, `ws_log`, `ws_set_status`, `ws_set_group`, `ws_merge`, `ws_inbox`, `ws_review`, `ws_review_act`, `ws_library_find`, `ws_library_get`, `ws_library_save`, `ws_library_rate` |
| Prompt library | `ws/lib/library.mjs` | Saved prompts with versions, approved releases, includes, requirement checks, test runs and ratings in a SQLite database on this machine: `ws library`, `ws_library_find`/`_get`/`_save`/`_rate`, the board's Library tab |
| `/park` skill | `ws/skills/park/SKILL.md` | Instructions an agent follows to save a session's changes to ws. `ws setup` adds it to Claude Code when it has none; point Codex or Gemini CLI at the file |
| Summarizer | `ws/lib/summarize.mjs` | Optional. Drafts notes for sessions that ended without any, using an OpenAI-compatible chat model (self-hosted, or hosted with `llm.model` and an API key). Nothing applies until you accept it. It also says when a session doesn't look like the workstream's work: `ws review` labels that draft, and `ws review move <n> <id>` refiles the session |
| Board | Next.js app in this folder | Local web view (above) |

## Several machines

`ws sync` keeps the data the same on a laptop, a workstation and a server you drive from your phone, through a git remote you control, merging items one by one so machines working at the same time don't collide. It can also sync only some workstreams to a machine. See [docs/SYNC.md](docs/SYNC.md).

## Configuration

Your data lives in `$WS_ROOT`, which defaults to `$XDG_DATA_HOME/ws` or `~/.local/share/ws`. It is never inside this repo. Optional settings go in `$WS_ROOT/config.json`. See [docs/CONFIGURATION.md](docs/CONFIGURATION.md) for every setting and environment variable.

## Platforms

macOS and Linux (CI runs the ws suite on both). The background board service (`ws board --install`) uses launchd on macOS and `systemctl --user` on Linux. On Windows, use WSL 2: see [docs/WINDOWS.md](docs/WINDOWS.md) for the exact setup. Native Windows isn't supported (hooks and paths assume a POSIX shell), and ws says so instead of half-working.

## More

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how it works, and the rules it keeps
- [docs/CONFIGURATION.md](docs/CONFIGURATION.md): settings, environment variables, manual hook setup
- [docs/TEAMS.md](docs/TEAMS.md): using ws on a team, beside a tracker and shared rules
- [docs/WINDOWS.md](docs/WINDOWS.md): running ws on Windows through WSL
- [CONTRIBUTING.md](CONTRIBUTING.md): development setup and how to send changes
- [TESTING.md](TESTING.md): the test suites
- [SECURITY.md](SECURITY.md): reporting a vulnerability, and the security boundary
- [CHANGELOG.md](CHANGELOG.md): what changed in each release

MIT licensed.
