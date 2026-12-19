# Changelog

All notable changes to ws. Versions follow [semantic versioning](https://semver.org); until 1.0, minor versions may change behaviour.

## Unreleased

### Changed
- `ws resume` in cmux: when the session is still open in a tab parked with `/park`, it brings that tab back instead of starting a second copy. Uses the park skill's `cmux-tab find --bring`; without it nothing changes.

## 0.8.0 — 2026-12-18

Open items that say what to do next, sessions you can tie to a workstream by typing `ws go <id>` in chat, `ws resume` for parked sessions, and a prompt library.

**Upgrading:**
- Run `ws setup` once: it adds the hook behind typed `ws go`. Then run `ws board --rebuild` if you keep the board running, and restart open agent sessions.
- The first session start clears drafts and inbox sessions older than 14 days from their lists. `ws tidy --dry-run` shows which ones first; `"expireDays": 0` in config.json turns it off.
- With sync on, update every machine together: marks and notes are indented lines under an item, which older versions keep. Until every machine is updated, a mark you take off can come back when an older one merges.
- The library needs Node 22.13 or newer (`node:sqlite`). The first library command after this release upgrades `library/prompts.db` to schema 2, which an older ws refuses to open; copy the file first if you may roll back. Everything else still runs on any Node 22. Restart open agent sessions to load the new MCP tools, and rebuild the board (`ws board --rebuild`).

### Added
- **`ws resume <id>`** reopens the workstream's last session as it was, however long ago it ended, for the park, exit, resume way of working. It starts in the folder the session runs from (for Claude, the one it was launched from, read from its transcript), shows how old and how big it is with the first sentence of its last note, and when it is 12 hours old or its transcript is 50 MB or more, says `ws go <id>` would start fresh from the parked state and asks before resuming. Sessions whose transcript isn't on this machine (run on another machine, or cleaned up) are skipped and named. `--print` shows the command instead of running it.
- `/park` ends with both commands: `ws resume <id>` for this session and `ws go <id>` for a fresh start.
- **What to do next.** Mark up to three items per workstream `next`; `ws next`, the `ws_next` MCP tool and a list at the top of the board show them across workstreams. They come first in resume prompts and the start note.
- **Ideas.** `ws item idea` keeps an item without counting it as open work: it leaves the counts, `ws waiting`, resume prompts and the start note. `ws ideas` lists them and search finds them.
- **Notes on items.** `ws item note <id> <ITEM> "…"` adds a dated line under an item, and `ws item show` prints it whole. The board shows and adds notes too.
- **`ws go <id>` typed as a message in Claude Code** loads that workstream's resume prompt and files the session under it. Run `ws setup` once to add the hook (`UserPromptSubmit`); any other message passes through untouched.
- `ws tidy`, and an `expireDays` setting (14; 0 turns it off). See below.
- **Prompt library.** Reusable prompts are saved in a SQLite database on this machine (`library/prompts.db` in the data folder), with tags, `{{vars}}`, every earlier version and a record of each use.
  - **CLI:** `ws library` (also `ws lib`) with `add`, `edit`, `show <name>@N`, `find`, `tags`, `history`, `use`, `go`, `rename`, `rm`/`restore`/`purge`, `export` and `import`.
  - **MCP tools:** `ws_library_find`, `ws_library_get` and `ws_library_save`. Changing an existing prompt needs the version the agent read.
  - **Board:** a Library tab to search, filter by tag, fill in and copy, edit and create prompts, and to archive and restore them (the Archived filter lists archived ones).
- **Drafts, approved releases and test runs in the prompt library.**
  - `ws library approve <name>[@N]` makes a version the release that uses get; `--hash` (and the board) refuse it if the text changed since it was shown. Later edits are drafts until approved. Each use records the hash of the text it got.
  - `--length` and `--require` (`table: A | B`, `mention: x`, or words to check by hand) say what the output needs.
  - `ws library test` runs the draft on sample sources with the model in config.json, keeps the output and checks the requirements. Sources are kept only by name and hash. `runs`, `run` and `diff` compare versions and runs.
  - `{{> other-prompt}}` includes another prompt; `{{> other-prompt@3}}` pins a version.
  - `ws library rate`, `feedback` and `suggest` collect notes on outputs and draft a revision from them (printed, never saved). The `ws_library_rate` MCP tool lets an agent record the user's feedback.
  - The board's Library panel shows the approval state, approves, runs tests on pasted sources, compares versions and runs side by side, and rates uses and runs.
- `ws sync` keeps `library/` on each machine through the clone's `.git/info/exclude` and its own checks. The synced `.gitignore` is unchanged, so machines on 0.7 keep syncing. Use `ws library export`/`import` to move prompts between machines.

### Changed
- `ws go --resume` starts the session in the folder it runs from instead of always the workstream's folder, and when the last session is older than 12 hours, names `ws resume <id>` to reopen it.
- **Short titles.** An item's text is its title, up to 200 characters. A longer one is cut where a sentence ends and the rest is kept as a note. Items written before are not rewritten; lists show them cut short and say how much more there is.
- **Shorter tool answers.** `ws_show` lists titles, with `items: ["…"]` for some items whole and `full: true` for everything. `ws_waiting` lists 15 items per person unless `limit` says otherwise.
- **Old drafts and inbox sessions clear themselves.** A draft nobody reviewed in 14 days lapses: its summary goes into the session's log marked as not reviewed (it never reaches a resume prompt), and nothing it proposed is applied, though search still finds it. Inbox sessions older than that leave the list; `ws inbox --all` shows them.
- **MCP calls with a near-miss field name work**, for example `workstream` for `id`, `item` for `items` or `text` for a log's `summary`. `ws_show` without an id shows the workstream of the session's folder.
- `/park` checks every open item for something to close, adds offers nobody took up as ideas, and records progress as notes.
- **Prompt requirements are sent with the prompt.** A prompt's target length and requirements are added after its text in every use (`use`, `go`, the MCP tools, the board's Copy) and test run, so the model sees what the output is checked against. Editing still shows the text as written.
- **Board layout.** The board uses the full window width, with the title, tabs and data folder in one header row. Active workstreams flow as a grid of cards beside the Waiting, Parked and Done columns, so a long Active list no longer runs far down the page.
- **Cards.** Counts read as one line ("20 open · 3 on you · 1 on others"); only what waits on you stands out. A done workstream with open items says "8 still open". Parked and done cards drop the last-session summary.
- **Stale workstreams** are one filter chip ("No session in 7+ days") that narrows the columns, in place of a sentence listing their ids.
- **Detail panel.** "Copy resume prompt" and the `ws go` command are at the top, with the prompt text shown on demand. Sessions list the latest five with "Show all". The panel opens faster.
- **Review.** The items a draft would close, add or decide are full size; the evidence is the small print. Rejecting a draft and moving a workstream to the trash confirm with a red button.
- **Inbox.** "Ignore folder…" asks first and names the folder.
- Dark mode: inputs and dropdowns follow the theme.

### Fixed
- Inbox: a row whose first suggestion was a finished workstream showed an empty picker with Assign enabled, and Assign filed the session into that workstream. The picker now starts empty unless a suggestion is one it lists.
- A board card's button is named by its title alone (it was the whole card's text), and a stale card says so to a screen reader. Muted text passes contrast on grey backgrounds.

## 0.7.1 — 2026-12-04

Fixes to 0.7.0's handling of a session that ended without notes, was filed by its folder, and then logged to another workstream.

**Upgrading:** nothing to migrate.

### Fixed
- The folder's placeholder entry is withdrawn only after the session's entry in the other workstream is written. Before, a session-end hook that was cut short between the two could leave the session filed nowhere.
- It is not withdrawn across a sync share's edge, nor when someone added text under the hook's line.
- A queued summary for the old workstream is removed under the lock its worker holds, so no draft is left behind for an entry that is gone.
- A session started for a workstream (`WS_ID`, `ws go`) keeps that mark when it ends again without it, and one you filed by hand keeps yours when it ends once with `WS_ID`.
- When a refile can't queue the new summary, the command it names now works: it prints the whole session id, and `ws summarize <id> --session` also takes the short form `ws show` prints.

### Docs
- `TESTING.md` lists the new suites; `docs/SYNC.md` covers moved items, refiled sessions and mixed versions; `docs/CONFIGURATION.md` covers the off-topic eval fields and the `consolidate` procedure; the README names `ws review move` and `ws refile --relink`.

## 0.7.0 — 2026-12-04

Sessions land where the work was done, and an item or session that ended up under the wrong workstream can be moved.

**Upgrading:** nothing to migrate, but three things behave differently. A session whose notes all go to one workstream is filed under that one even when it started in another workstream's folder (`WS_ID` still beats both, and a note never moves a session from one sync share to another). A session started in the folder of a parked or done workstream goes to the inbox with that workstream suggested first, instead of to an active workstream further up. `ws new` picks another prefix when the id's initials are taken, and `ws new --prefix` and `ws set <id> prefix=` refuse one that another workstream has; workstreams that already share a prefix keep working and `ws doctor` lists them. Restart open agent sessions so they load the new MCP tool, and rebuild the board (`ws board --rebuild`). With sync, update every machine: one still on 0.6 keeps the new lines and fields without reading them, and files its own sessions by the old rules. Until all are on 0.7, don't run `ws merge` on a 0.6 machine between two workstreams an item was moved between: 0.6 reads the closed line the move left behind as "closed since" and closes the moved item.

### Added
- **`ws item move <id> <ITEM> <to>`** (and the `ws_item_move` MCP tool) moves one item to the workstream it belongs to. It gets a new ID there and keeps its text, who it waits on and the day it was added, with the old ID on a `from:` line so `ws find OLD-3` still finds it. The old line stays in the first workstream, closed, with a note of where it went: a line that was deleted would come back from another machine at the next sync. The same task already open in the target is kept once; one that only looks alike is moved and pointed out. A move across a sync share's edge needs `--across-shares` in a terminal.
- **`ws refile <session> <id|inbox>`** moves a session that was filed under the wrong workstream: to the right one, or back to the inbox. If the session wrote its own note in the workstream it goes to, that note becomes its entry; otherwise its log moves over (marked `refiled_from`) and a new summary is queued against the right open items. A draft written against the wrong workstream's items is dropped and printed, so a follow-up worth keeping isn't lost. `--dry-run` shows what would happen. A session with notes someone wrote is not sent to the inbox, where a row keeps a title and nothing else; it goes to a workstream. **`ws refile --relink`** does this for every session its folder filed that logged its notes to one other workstream; one started for a workstream (`WS_ID`, `ws go`), assigned from the inbox or refiled by hand is left where it is. Logs written before 0.7 don't say how their session was filed: relink lists those, marked, and moves them only with `--include-older`. The session ids to use are in `ws show <id>`.
- **The summarizer says when a session isn't the workstream's work.** It now answers that first. For a session it judges off-topic, every close and decision it proposes is listed as unverified (off until you tick it), `ws review`, the board and `ws_review` label the draft (`ws review` and `ws_review` also say where the session may belong), its follow-ups are no longer added by default when you accept it, and `ws review move <n> <id|inbox> [--dry-run]` (or `ws_review_act` with `move`, when you tell an agent to) refiles it. Nothing moves by itself.
- **`ws doctor --overlap [--json]`** lists what makes a long list hard to trust: workstreams on the same folder, folders that contain other workstreams' folders, item prefixes two workstreams share, done or archived workstreams that still have open items, and workstreams in no group. It reports; it never fails `ws doctor`.
- **Open items don't drop out of sight.** `ws archive` and `ws set <id> status=done` (and `ws_set_status`, and the board) say how many items are still open and name them. `ws ls` ends with a line counting the open items in workstreams it doesn't list, `ws_list` likewise, and `ws doctor` warns about done or archived workstreams that have some.
- **A folder that contains other workstreams' folders is pointed out** by `ws new`, `ws set <id> cwd=`, `ws inbox new` and `ws doctor`: while that workstream is active, every session started beneath it that no deeper workstream takes is filed under it.
- **`ws merge` previews** list open items that look like one the target already has (both stay open; you close one), and say when the target had no brief, so its brief is now the source's alone and wants a rewrite.
- **`ws eval`**: a case may say whether its session is the workstream's work (`"off_topic": true|false` under `expect`); the report counts the verdicts, and `off_topic_accuracy` in `floors.json` makes a wrong one fail the run.
- **`docs/procedures/consolidate.md`**: a procedure for reviewing a long list (what to merge, what only to group, which items and sessions are in the wrong place), to copy into your data folder.

### Changed
- **Where a session is filed.** Its own notes come before the folder: when every `ws_log` or `ws log` call of a session names one workstream that isn't archived, the session is filed there, even if it started in another workstream's folder. The folder used to decide first, so a session opened one level too high was filed under whatever workstream claimed that folder, next to the note it wrote somewhere else. `WS_ID` still wins over both. A note does not move a session between the main data folder and a share, or between two shares: there the folder's workstream keeps it. A session that ended without notes (and was filed by its folder), then was resumed and logged to another workstream, moves there: the folder's placeholder entry and the summary queued for it are removed, unless a draft was already written from it, which stays for you to look at (`ws review move`).
- **A parked or done workstream keeps its folder.** A session started in it is no longer handed to an active workstream whose folder contains it. It goes to the inbox with the resting workstream suggested first, and the session-start note says whose folder this is. Archived workstreams hold nothing, as before, and neither does a resting workstream in a share: its sessions would leave the share for the inbox, so there the workstream further up still takes them.
- **Item prefixes are unique.** `ws new` uses the id's initials when they are free, else spells out more of the id's last word (`night-shift` next to `north-star` becomes `NSH`), and says so. A prefix another workstream has is refused, also an archived one's, whose IDs are still in logs and notes. Existing clashes are left alone: changing one workstream's prefix (`ws set <id> prefix=…`) gives its new items their own IDs and leaves the old ones as they are.
- `ws merge` no longer advises `ws set <into> cwd=` when `<into>`'s folder already contains `<from>`'s and no other workstream sits between them; when one does, the warning names it.
- **A session's log records how it was filed** (`filed_by`: `ws_id`, `note`, `folder`, `assigned` or `refiled`). A session you assigned from the inbox or refiled by hand stays where you put it when it is resumed and ends again (one sent back to the inbox stays in the inbox); before, it was matched afresh, and an assigned session went back to the inbox.
- `ws show <id>` prints each session's id next to its log line.

## 0.6.0 — 2026-12-03

Procedures run on their own, and a prompt that starts with a dash reaches the tool.

**Upgrading:** nothing to migrate. `ws go` now passes the prompt after `--` (Claude Code, Codex) or attached to `--prompt-interactive=` (Gemini CLI 0.70+).

### Added
- **`ws procedures`** lists the procedures in the data folder: each one's description, the values its text asks for, and the workstreams that name it. `ws procedures <name>` prints one. A file ws can't read is listed with its error instead of hiding the rest.
- **`ws go --procedure <name> [var=value…]`** runs a procedure on its own: the text opens in your editor, then a session starts with it in the current folder, for no workstream. `ws prompt --procedure <name> [var=value…]` prints it instead. A value the text asks for and wasn't given stops it, by name. ws ties the session to no workstream (a `WS_ID` in the shell is not passed on), so it is filed like any other session started there: under the workstream that claims the folder, else usually in the inbox. `ws go` says which before it starts the tool.

### Fixed
- **A prompt that starts with a dash reaches the tool as the prompt.** `ws go` passed the edited prompt as a bare argument, so one beginning with `-` (a Markdown list, or a line like `--model=x`) was refused by Claude Code and Codex or read as an option, after the edit was already gone. The prompt now follows `--` for Claude Code and Codex and is attached to `--prompt-interactive=` for Gemini CLI.
- `{{constructor}}`, `{{toString}}` and the like in a procedure or input slot are values to fill in like any other; they were filled from JavaScript's own object properties.
- A procedure file that is there but can't be opened says why, instead of "No procedure".

## 0.5.0 — 2026-12-03

Groups, a grouped `ws ls`, and merging two workstreams into one: for when the list has grown past what you can keep in your head.

**Upgrading:** nothing to migrate. `ws ls` now prints group headings when any workstream shown has a group; `ws ls --flat` is the old list, and scripts should read `ws ls --json`. Restart open agent sessions so they load the new MCP tools, and rebuild the board (`ws board --rebuild`). With sync, a machine still on 0.4 keeps the new `from:` lines and `merged_from` field without reading them; only a machine that has this version files a session of a merged workstream under the one it was merged into.

### Added
- **`ws ls` lists workstreams under their groups**, groups by name and workstreams without one last. `ws ls --group <name>` lists one group, `--ungrouped` the ones not sorted yet, `ws ls parked done` the statuses named, `--flat` drops the headings, and `--json` prints one object per workstream. `ws list` is the same command. An option `ws ls` doesn't know is now an error instead of being ignored.
- **`ws groups`** shows each group with how many workstreams it holds in each status, their open items and the last session.
- **`ws group set <group> <id…>`, `ws group clear <id…>`, `ws group rename <old> <new>`.** A group exists once a workstream is in it; there is nothing else to create. Renaming a group onto another's name joins the two. Group names match in any case: the field was free text, so "Clients" and "clients" could both be in use; they are now one group, shown with the spelling most of its workstreams use, and `ws new --group`, `ws set <id> group=` and the commands above give a new member that spelling. `ws group rename clients Clients` settles the case for all of them.
- **The board** has a row of group buttons above the columns (all, each group, no group) and a Group field in a workstream's panel.
- **`ws merge <from> <into>`** folds one workstream into another. It first shows what would move and changes nothing until you answer yes (or pass `--yes`; `--dry-run` only shows; with `--json` one of the two is required). `<from>`'s open and closed items and decisions get new IDs in `<into>`, with the old ID on a `from:` line under each (with when `<from>` was created, since an id can be used again) so `ws find OLD-3` still finds it; session logs, summary drafts and queued summaries follow with their IDs rewritten. An open item both have with the same text is kept once. `<into>` keeps its title, status, folder and settings, and takes `<from>`'s group, folder or "waiting on" only where it had none. `<from>` goes to the trash as it was: `ws trash restore` brings it back. A merge that stops partway can be run again, and so can one after a restore: it adds what is missing and closes here what was closed there since.
- **The old id says where it went.** `ws show <from>` after a merge answers "it was merged into …". A session that started in the merged workstream, or logged its notes to it, is filed under the one it was merged into, and a summary still queued for it is drafted there.
- **MCP:** `ws_list` shows each workstream's group and takes `group` to list one; `ws_set_group` puts workstreams in a group; `ws_merge` returns a preview and a fingerprint, and merges only when called again with that fingerprint after you have seen the preview.

### Changed
- `ws log` and the session-end hook no longer recreate the folder of a workstream that was deleted or merged a moment before they wrote: the write fails with "No workstream …" (the hook then matches the session again). The empty folder this used to leave blocked `ws trash restore`.
- A merge between the main data folder and a share, or between two shares, is refused unless you pass `--across-shares` in a terminal: it would move one side's notes to wherever the other syncs.

## 0.4.1 — 2026-12-02

Fixes for changes that were recorded late, in the wrong place, or not at all. With sync, update every machine and rebuild the board (`ws board --rebuild`).

### Fixed
- **A change made on the board starts a sync**, like a change from the CLI or an agent. It used to wait for the next sync from another trigger.
- **A data folder reached through a link counts as changed.** With `$WS_ROOT` (or `~/.local/share/ws`) pointing at another disk through a symlink, adding, closing or editing an item and changing a status never started a sync; they went out only with the next session or the timer.
- **Only a `ws log` the shell would run files a session.** A session outside any workstream's folder is filed under the workstream it logged its notes to. The words `ws log <id>` inside a search, a commit message, an `echo` or a heredoc counted as such a note. They no longer do: the command has to stand where a command starts. Codex commands are read out of their JSON or JavaScript wrapping first.
- **A session stays with the workstream it started in** when that workstream is marked done or parked before the session ends (from the board, another session, or the session itself without a note). It used to land in the inbox. A session that starts after the change is not claimed, and an archived or moved workstream lets its sessions go.
- **Assigning an inbox row keeps the row when its summary can't be queued.** The row was removed anyway, and nothing asked for that log's summary again. Assigning the kept row again finishes from the log already written; no second log.
- **Long transcripts are read.** A transcript larger than about 512 MB read as an empty session and was dropped as one where nothing happened. Transcripts are now read a line at a time (Gemini sessions, which are single small documents, are still read whole).
- **Codex sessions are found after Codex compresses or archives them.** Codex renames older transcripts to `.jsonl.zst` and later moves them to `archived_sessions/`; a queued summary, `ws inbox relink` or a lookup by session id then found nothing. Reading `.zst` uses Node's zstd (22.15 or later) or the `zstd` program; with neither, the error says so.
- **A transcript that is there but can't be read to the end is reported** in `hook-errors.log`. What was read before the error still counts.

## 0.4.0 — 2026-12-02

### Added
- **`/park` ships with ws.** `ws/skills/park/SKILL.md` is the skill that saves what a session changed: it closes finished items by ID, adds what is left, records decisions the user made, sets the status and writes the log line the next resume prompt shows. `ws setup` adds it to Claude Code (`<config>/skills/park/`) only when nothing is there: a `/park` you already have is never replaced, nothing is written when your skills folder is a link to another folder, and `--no-skill` skips it. `ws setup --uninstall` removes only a copy identical to the one ws ships. Codex and Gemini CLI have no installed command; point the agent at the file.
- **A durable rule is named, not written, when the project has a shared home for rules.** `/park` saves state. When a session also learned something the next agent needs and the project keeps such rules in the repo, park lists it in its report for you to add the way that project changes its rules.
- **[docs/TEAMS.md](docs/TEAMS.md): using ws on a team.** What belongs in ws and what belongs in a tracker or a shared rules folder, why everyone runs their own copy, and what to decide about the drafting model.

## 0.3.1 — 2026-12-02

Fixes from a cross-model review of 0.3.0. With sync, update every machine.

### Fixed
- **A draft written on one machine can be accepted on another.** A draft stored its session log as the full path on the machine that wrote it; on a machine with a different data folder, accepting applied the items and then stopped at the summary every time. The log is now found by name in this machine's log folder.
- **A "now" elsewhere in the sentence no longer excuses an unfinished close.** "The email is now drafted and was not sent" and "the deploy is still broken now" passed the reason check added in 0.3.0. A phrase is let through only when the words beside it say the state is over ("previously not tested", "never sent now", "was not working and now works").
- **Merging decisions: a renumbered chain keeps its own pointers.** When both ends of a "superseded by" chain were renumbered, the pointer was left on the other machine's decision; when both machines wrote a chain under the same IDs, the other machine's pointer was rewritten too.
- **A project folder that isn't on this machine** is listed in the resume prompt as "not on this machine" when only its parent folder exists (the usual case for a project not cloned here). It failed with "cwd does not exist".
- **`paths` mappings whose target is a full path inside the home folder** now map back when this machine writes a path, like targets written with `~`.
- **Rejecting a draft and ignoring an inbox row start a background sync**, like every other change.
- `ws` reads its version only for `ws version`, so a hook can't fail on a `package.json` that a pull is rewriting.

### Known
- Changes made on the board don't start a sync themselves; they go out with the next sync from any other trigger (a CLI or MCP write, a session start or end, the timer).

## 0.3.0 — 2026-12-01

Sync across machines, and a round of changes from two weeks of daily use: sessions find their workstream by the notes they logged, a view of who everything is waiting on, item dates, and review from inside a session.

**Upgrading:** `git pull`, then `npm --prefix ws ci` (and `npm ci` plus `ws board --rebuild` if you run the board as a service). Restart open agent sessions so they load the new MCP tools. With sync, update every machine; one still on 0.2 keeps the new `added:` lines under items without reading them. Scripted runs (`claude -p`, `codex exec`) in a workstream's folder are no longer logged unless they record something in ws or set `WS_CAPTURE=1`. Optional, once: add `"me": "Your Name"` to `config.json` on each machine, run `ws item dates` to date older items, and `ws inbox relink --dry-run` (then without the flag) to file inbox rows whose session logged its notes to one workstream.

### Added
- `ws version` prints the version of ws on this machine, and the MCP server reports the same one.
- **Sessions are linked by their notes, not only their folder.** A session that no folder claims (started in a folder several projects share, or with two workstreams on the same folder) is filed under the workstream it logged its notes to with `ws_log` or `ws log`, when every such call names the same one. Before, it went to the inbox while its note sat in the workstream with no session attached. Reading a workstream or adding an item to it is not enough, and the folder (or `WS_ID`) still decides first.
- **`ws inbox relink [--dry-run]`** files rows already in the inbox the same way: each row whose session logged to one workstream is attached to its own note there and leaves the inbox. Rows whose note or transcript is gone stay.
- **Review from a session:** the `ws_review` MCP tool lists and shows summary drafts (labelled as unreviewed model text), and `ws_review_act` accepts or rejects one when you tell the agent to. It takes the fingerprint `ws_review` printed, so only the draft you were shown is applied or deleted.
- The session-start note says how many summary drafts wait for review in the workstream (a count; draft wording still stays out).
- **`ws waiting [WHO] [--me]`**, the `ws_waiting` MCP tool and a "Waiting on" tab on the board: open items across workstreams grouped by the person they wait on, oldest first. `"me"` in config.json (your name, or a list of names) says which of them are yours.
- **Items record the day they were added** (an indented `added:` line under the item, which older versions keep and merge untouched). `ws show`, `ws_show`, the board and `ws waiting` show how long an item has been open. `ws item dates` dates older items from the session log that first lists them; items no log lists stay undated.
- **`ws sync`: the same workstreams on several machines** ([docs/SYNC.md](docs/SYNC.md)). The data folder syncs through a git remote you control. Records (`open.md`, `decisions.md`, `WORKSTREAM.md`) merge item by item through a merge driver, so two machines adding items at once never leave conflict markers: the same new ID on both is renumbered and reported, and closes and supersedes are never undone. Syncs run in the background after writes and at session start; `ws sync --install` adds a 2-minute timer. Off until `config.json` sets `sync.remote` or `sync.shares`.
- **Shares:** workstreams whose ids match a share's patterns live in their own repo (`shares/<name>/`), so a machine can sync some workstreams without the rest.
- **`paths` in config.json** maps a folder stored by another machine to this machine's, for session matching and sources. A source whose folder doesn't exist on this machine is listed in the resume prompt as "not on this machine" (with sync set up) instead of failing it.
- With sync set up, logs and inbox entries record the machine (`host:`), and manual log names include it.
- `WS_CAPTURE=0` leaves a session out of capture (for scheduled, unattended agent runs).

### Changed
- **Waiting names are stored with one spelling.** Trailing punctuation is dropped ("Dana:" becomes "Dana"), and "user" or "me" becomes the name in `me` when it is set, so one person no longer appears under several names.
- **Scripted runs in a workstream's folder are no longer logged by default.** A `claude -p` or `codex exec` run there used to get an empty log entry and a summary draft every time (a review loop that shells out to another agent produced one per round). It is now logged only when the run recorded something in ws itself, was started with `WS_ID`, or sets `WS_CAPTURE=1`.

### Security
- Front matter is parsed as plain YAML only, everywhere ws reads it. gray-matter's other front-matter languages (`---js`, which it evaluates as code) are refused.
- A workstream whose folder is the home folder (or above it) never claims sessions automatically.

Fixes from a cross-model (Codex) end-to-end review of 0.2.1.

### Fixed
- **Review:** a suggested close is unverified when the model's own reason says part of the work wasn't done ("a draft was prepared, but it was not sent"), even if its quote passes every check. Drafts written before this are held to it too: such a close is shown with the unverified ones and applies only when ticked.
- **Resume prompts:** a session that logged more than once is filed under its newest note. Before, the hook took the first one and stamped it with the session's end time, so the older note sorted last and showed as "Last session". Older notes from the same session now keep the time they were written.
- **Notes:** a note is matched to a session by the time it was written, not its file's time. A sync from another machine rewrites the file, which could make an old note typed in a terminal look new to a session ending here.
- **Files touched:** text a shell command carries (a heredoc body, a quoted script over several lines) is no longer read for redirects, and a target has to look like a file name. Comparisons such as `count > 0`, `>=`, CSS selectors and unexpanded variables (`$OUT/x`) used to be listed as files, which also kept empty sessions from being dropped as too small.
- **Review:** the board acts only on the draft it showed. It sends the draft's fingerprint with accept and reject, and ws refuses when the draft on disk is a different one (the session was summarized again); ticked boxes reset for a new draft. Publishing a draft, claiming it for an accept and rejecting it take the draft's lock, and an accept that resumes an interrupted one checks the claimed draft too. `ws review accept|reject <n>` still picks by number from a fresh listing.
- **Review:** a draft records the text of each item it closes; if the item was reworded since, accepting leaves it open and says so. The board and `ws review` show that text next to the ID.
- **Review:** an accept step that fails for a real reason (a file ws can't parse, a lock timeout, a full disk) stops the accept and keeps the draft for another try, instead of being counted as "skipped" and deleted. Only steps made moot meanwhile (an item already closed, removed or reworded) are skipped, and the board now shows them. Moot conflicts are flagged by ws itself, never guessed from error text.
- **Review:** one damaged or misshapen draft file no longer breaks `ws review` or the whole board; it is reported and skipped. An empty claim left by an accept that died as it started (0.2.1 and earlier) no longer blocks accepting that draft.
- **Summaries:** a session queued while a drain is running (or just as it finishes) is drafted by that drain, instead of waiting for the next session to end.
- **Inbox:** assigning or ignoring a row works under that row's lock, so two at once (a double click, the board and the CLI) log the session once. An assign cut short leaves the row in the inbox, and assigning that row again finishes from the log it already wrote; a later row for the same session (resumed and ended again) is still logged in full. If notes you give on assign meet a log that already has different notes (a model summary landed first), nothing is overwritten: the row stays and the error says where to add yours. The board disables a row's buttons while it works.
- **Workstreams:** two `ws new` of the same id at once can no longer overwrite each other. A delete writes the trash entry's details first, and an interrupted restore finishes when you run it again, never replacing a draft or queued job that is newer.
- **`ws go`:** the prompt is written to a private temp folder (0700, file 0600) that is removed however the editor exits. A tool that can't be started is an error (exit 1) instead of a silent success.
- **Board:** the copied `ws go` command matches the prompt tab you're on, and there is a Gemini tab. `ws board` without a service opens the page once the dev server answers (it never did before).
- **MCP:** `ws_compose` accepts `tool: "gemini"`.
- **Tests:** a preload (`ws/test/env.mjs`) keeps tests away from your own model endpoint (`WS_LLM_*`), tool homes and background drains. The state-correctness gate now checks the request the summarizer actually sends.

## 0.2.1 — 2026-11-20

Gemini CLI support is complete: checked against a live session, and `ws go` can launch it.

### Added
- **`ws go --gemini`** (or `tool: gemini`): launches Gemini CLI with the resume prompt (`gemini -i`), and `--resume` continues the last Gemini session by id. Checked against a live Gemini CLI 0.70 session, which also confirmed the start note, the `ws` MCP tools and session logging.

### Fixed
- Gemini CLI's own `<session_context>` setup message is no longer counted as a user turn or sent to the summarizer as the user's words.

## 0.2.0 — 2026-11-20

Search, Gemini CLI support (preview), a Linux board service, WSL-only Windows, Node 22+, and fixes from an end-to-end review: input validation, safer resume prompts, broader and faster secret redaction, and board error states.

### Added
- **Gemini CLI support, preview** (#5): tested against recorded Gemini session files, not yet a live session; `ws go` can't launch Gemini yet (use `ws prompt --tool gemini`). `ws hook gemini start|end`, a reader for Gemini's session files (the current append-only `.jsonl` log and the older single-object `.json`), summarizer digests, and `ws setup --gemini`, which writes the hooks (millisecond timeouts) and the `ws` MCP server into `~/.gemini/settings.json` in one write. Honours `GEMINI_CLI_HOME`. When Gemini leaves `transcript_path` empty, the session file is found by its id.
- **Board service on Linux** (#4): `ws board --install / --uninstall / --rebuild / --status` now work on Linux through a systemd user unit (`~/.config/systemd/user/<board.label>.service`). It runs the production build in `.next-prod`, binds to 127.0.0.1 on `board.port`, pins `WS_ROOT`, restarts on failure, and logs to the journal. Paths are escaped for systemd (spaces, quotes, `%`, `$`).
- **Search**: `ws find <words>` (also `ws search`), the `ws_find` MCP tool, and a search box on the board (press `/`). It covers workstream titles, open and closed items, decisions (including their why and rejected options), session logs (summaries and files touched) and the inbox. Every word must match one record; `"quoted phrases"` match exactly; an ID like `BG-3` finds that record first and doesn't match `BG-30`. Closed items and superseded decisions are labelled and ranked after current records; `--current` leaves them out. Filters: `--ws`, `--kind`, `--limit`, `--json`. On the board, the columns narrow to workstreams with a match.

### Fixed
- A malformed inbox file no longer breaks `ws ls`, search and the board; it is skipped and reported (#27).
- Notes logged in the same second no longer fail with "file already exists" (#27).
- `{{ … }}` in items, decisions, logs or the brief no longer fails `ws prompt`, `ws go` and `ws_compose` with "Unfilled vars" (#23).
- `ws setup` keeps other env vars on an existing `ws` MCP entry; only `WS_ROOT` is replaced (#27).
- Session hooks no longer read every session log of every workstream (#27).
- `ws board` without the board's dependencies says to run `npm ci` instead of letting `npx` download Next (#27).

### Changed
- **Breaking: Node 22 or newer is required.** Node 20 reached end of life in April 2026, so support for it is dropped: `engines.node` is `>=22` for both the CLI and the board, and CI tests on Node 22 and 24.
- **CI:** every third-party action is pinned to a full commit SHA (kept current by Dependabot), workflows get a read-only token by default, and a new push to a PR cancels that PR's older runs. The separate "MCP server starts" job is gone; `ws/test/mcp.test.mjs` already covers the server in the ws suite.
- **Resume prompts no longer quote unreviewed machine summaries** (#23). A session's draft summary is model output from a transcript that may quote untrusted pages, and `ws go` sends the prompt as your own message, so the prompt now only says a draft is waiting in `ws review`. The summarizer is also told that the digest is data, not instructions (#26).
- **Stricter input checks** (#23, #27): workstream ids are checked before any path is built (CLI, MCP and board), and board review/inbox actions require their `ws`/`session`. `ws set` refuses unknown statuses and tools and won't set `id`, `sources`, `vars` or other structured keys (edit those in WORKSTREAM.md). `ws go`, `ws new` and `ws set` accept `--tool claude|codex|gemini`; `ws go` can't launch Gemini yet and says so.
- **`ws_item_close` with several IDs is all or nothing** (#27): every ID is checked first, and an error names each bad one.
- **Redaction** (#26) catches more formats (PGP key blocks, `redis://:pw@`, passwords containing `@`, `DB_PASS`/`MYSQL_PWD`/`*_KEY=`, short quoted passwords, `docker login -p`, `sshpass -p`, `curl -ume:pw`, `--api-key`, `.netrc`, Hugging Face, SendGrid, Slack app tokens and webhooks, Azure SAS signatures), stops mangling prose ("basic authentication", `MAX_TOKENS=4096`), and runs in linear time with each text capped before redaction. A key header with no END redacts the key, not the rest of the text.
- **Board** (#25): load and refresh errors are shown with Retry instead of empty lists or stale data; Reject asks for confirmation; unused toast code is removed.
- **Windows is WSL-only, now explicitly** (#6): on native Windows every `ws` command and the MCP server stop with a message pointing to the new [docs/WINDOWS.md](docs/WINDOWS.md), and `ws hook …` exits 0 without output. Under WSL, `ws setup` warns about a Windows `node.exe` on PATH and about ws or its data on `/mnt/c`, `ws prompt` falls back to `clip.exe`, and `ws board` opens pages with `wslview` or `explorer.exe`. A `windows-latest` CI job checks the native-Windows behaviour.

## 0.1.0 — 2026-11-18

First public release.

### What ws does
- **Workstreams** with open items (stable IDs like `AS-3`, and who each waits on), decisions (superseded, never edited), a log with one file per session, and pointers to your project's own docs.
- **Resume prompts** built fresh from that state: `ws prompt`, or `ws go` to edit the prompt and launch Claude Code or Codex in the workstream's folder.
- **Automatic capture:** SessionStart/SessionEnd hooks tell each session which workstream it's in and log it when it ends. Sessions in unclaimed folders go to an inbox.
- **MCP server** so Claude Code and Codex can read and update workstreams directly.
- **Optional summarizer:** an OpenAI-compatible model (self-hosted or hosted) drafts notes for sessions that ended without any. Nothing applies until you accept it, and closes must quote the session's own result.
- **Board:** a local web view (Next.js, 127.0.0.1 only) with status columns, staleness, inbox and review.

### Setup and configuration
- `ws setup` adds the hooks and MCP registration for Claude Code and Codex, and `ws setup --uninstall` removes them. It's safe to re-run: it only changes entries that are entirely ws's own, keeps timestamped backups, and leaves equivalent hand-written hooks alone.
- Data lives in `$WS_ROOT` (default `$XDG_DATA_HOME/ws` or `~/.local/share/ws`), never in the repo. Settings are in `config.json`, validated, and documented in `docs/CONFIGURATION.md`.
- Supported on macOS and Linux. On Windows, use WSL.

### Safety
- Atomic writes that keep file permissions and follow symlinks. A file ws can't fully parse blocks writes (naming the line) instead of losing records.
- Locks with owner tokens and heartbeats; accepting a proposal is exclusive and can be resumed after an interruption.
- Secrets are redacted before anything is sent to a model. The board refuses cross-origin, DNS-rebinding and proxied requests.
- CI: tests on Ubuntu and macOS with Node 20 and 22, CodeQL, and an enforced audit of runtime dependencies.
