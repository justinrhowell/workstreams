---
name: park
description: Save where a workstream stands before ending or switching sessions, using the ws workstream tool. Closes finished open items by ID, adds new ones (with who they're waiting on), sets status, and writes the session log line that future resume prompts show. Use when the user says "park this", "save state", "wrap up", "checkpoint", "log this session", or is about to restart or switch sessions on ongoing work.
user-invocable: true
context: main
argument-hint: "[workstream-id] [--dry-run] [note]"
allowed-tools: Read, Grep, Glob, Edit, Bash(ws:*), Bash(echo $WS_ID), mcp__ws__ws_list, mcp__ws__ws_show, mcp__ws__ws_item_add, mcp__ws__ws_item_close, mcp__ws__ws_item_edit, mcp__ws__ws_item_mark, mcp__ws__ws_decide, mcp__ws__ws_log, mcp__ws__ws_set_status
---

# Park: save where this workstream stands

`ws` keeps one small record per workstream (a piece of work that spans many
sessions): open items with stable IDs, a session log, and pointers to the
project's own docs. Session hooks already record *that* a session happened. This
skill records *what it changed*, which only the session itself knows. Run it in
the main conversation, because the conversation is the source.

Each fact has one owner, so park writes each update in one place only:

| What | Where it goes |
|---|---|
| Open items (what's left, who it's waiting on) | ws items, by ID. Never as a list in a doc or memory note |
| Settled choices (what was decided, why, what was rejected) | `ws_decide`, superseding an earlier decision rather than editing it |
| What this session did, in 1–3 sentences | `ws_log` |
| Narrative and decisions worth keeping | The workstream's `status` source doc, appended (optional) |
| A durable rule the next session needs (how the code or a reviewer works) | Wherever the project keeps such rules. Park names it; see "Rules" in step 5 |

## 1. Preconditions

Use the `mcp__ws__*` tools if they're available. Otherwise use the `ws` CLI
(`ws help`). If neither exists, stop and say that ws isn't installed. Don't
improvise a status file.

## 2. Find the workstream

Try each of these in order:
1. The id in the arguments.
2. A `[ws] The user typed "ws go …"` note in your context (the latest one), or
   `echo $WS_ID`, which is set when `ws go` launched this session.
3. A `[ws] This folder belongs to workstream "…"` note in your context.
4. `ws_list`, matching the cwd: take the longest workstream cwd that contains it.

If that gives none, or several, ask the user which one. If the work is new,
offer `ws new <id> --title "…" --cwd <dir>`. Don't guess.

## 3. Read the current state

Call `ws_show(id)`. You need the exact open item IDs and their wording, so you
don't add duplicates. A line that ends in `[2280 characters, 3 notes]` is cut
short: read it with `items: ["<ID>"]` before you close or change it.

## 4. Work out the changes from this session only

Go back through this conversation. Closes come first: go down the whole list of
open items, not only the ones you worked on by name, and check each against what
happened. A list that only grows stops being read.
- **Close** an item only if this session finished it *and* verified it. If an
  item was attempted but not verified, leave it open.
- **Note** progress on an item that stays open (`ws_item_edit` with `note`): one
  sentence on what changed. Leave the title alone unless what is open has changed.
- **Add** anything left open: follow-ups, things deferred, problems found,
  replies drafted but not sent, and anything waiting on someone (`waiting`).
  Keep the title to one sentence under
  200 characters and put detail in `note`. Each item should be one line a stranger could act on, with file paths where
  they help. Before adding, check it isn't already an open item under other
  wording.
- **Ideas:** an offer you made that the user never took up, an optional extra, a
  "could also": nobody has agreed to it, so add it with `mark: "idea"`, or leave
  it out when it isn't worth keeping. Only work the user asked for or agreed to,
  or that something depends on, is an open item.
- **Next:** pick up to three open items that matter most and suggest them in the
  report. Mark them (`ws_item_mark`, `next`) only when the user has said so, in
  this session or in answer to the report.
- **Decide** only what the user actually settled or confirmed in this session, not suggestions or things still being weighed. Record why and the alternatives rejected. If it replaces an earlier decision from `ws_show`, pass `supersedes`. If the session went against an existing decision without the user changing it, flag that in the report instead of recording anything.
- **Status:** parking a *session* says nothing about the *workstream*. Keep it
  `active` while the next move is yours, even if part of the work waits on
  someone. Set `waiting` (with `waiting_on`) only when nothing can move until
  someone else acts. Set `parked` or `done` only when the user says the work
  itself is paused or finished.
- **Dates:** turn relative dates ("Monday", "next week") into absolute ones.
- **Log line:** future resume prompts show only the first sentence, so make it
  carry the main outcome ("Moved the site to the new host; DNS cut over and
  checked"). Follow it with up to two sentences of detail.

Leave out secrets, credentials and anything the user marked private.

## 5. Apply

If `--dry-run` was passed, show the plan in the format of step 6 and stop.

Otherwise apply in this order, so the log can cite the new IDs:
1. `ws_item_add` for each new item. Note the IDs it returns.
2. `ws_item_close` for the finished items, with a short `note` on how each was resolved.
3. `ws_item_edit` with `note` for progress, and with `text` only where what is open has changed.
3b. `ws_decide` for each settled choice, with `why`, `rejected` and `supersedes` where they apply.
4. `ws_set_status` if the status or `waiting_on` changed.
5. `ws_log` with `summary`, `tool` (`claude`, `codex` or `gemini`), and the `closed` and `added` IDs.

Optional, and only when it's warranted:
- **Narrative:** if the workstream has a `role: status` source and this session
  made decisions or deliverables worth a human-readable record, append a short
  dated entry to that doc's matching section. Follow the procedure's wording if
  it names a section. Never write an open-items list there.
- **Rules:** if a durable rule came up (a gotcha in the code, how a reviewer
  wants work delivered, a constraint that will apply again), it is knowledge,
  not state, and ws doesn't hold it.
  - If the project has a shared home for such rules (a rules folder checked
    into the repo, a team guide, an `AGENTS.md` section), don't write there
    from park: name the candidate rule in the report so the user can add it
    the way that project changes its rules (usually a pull request).
  - Otherwise, if the workstream lists a `role: memory` source, update that
    note. Never add a "Still open" list to it.

## 6. Report

Keep the report short:

```
Parked <id>  [<status>, waiting on …]
  closed  ST-3  Hero image compressed to under 200 KB
  noted   ST-5  Second table removed; Dana is checking again
  added   ST-7  Send the client the staging link  (waiting on —)
  ideas   ST-8  Dark theme
  next?   ST-5, ST-7: mark these as next?
  decided ST-D2 Host on the new provider (supersedes ST-D1)
  log     "<first sentence>"
  docs    STATUS.md: appended "Launch week"   (or: none)
  rule    "Run the image script before every deploy" → propose for the project's rules   (or: none)
Resume with: ws resume <id>   (this session, as it was)   or: ws go <id>   (fresh start)
```
