# Architecture

`ws` keeps the state of long-running work (a **workstream**) that spans many Claude Code, Codex and Gemini CLI sessions. From that state it builds a fresh resume prompt whenever a session starts.

## Each fact has one owner

The same "what's still open" list tends to drift across memory notes, status docs and pasted prompts. `ws` gives each kind of fact exactly one owner; everything else links to it or shows a generated copy.

| Fact | Owner |
|---|---|
| Open items (what's left, who it's waiting on) | `open.md` in the workstream, with stable IDs |
| Decisions (what was settled, why, what was rejected) | `decisions.md`, IDs like `AB-D2`, superseded rather than edited |
| What each session did | `log/`, one file per session (filled in when the session is adopted, resumed or summarized; never shared between sessions) |
| How this kind of work is done | `procedures/*.md`, with `{{vars}}`; a workstream names one, or `ws go --procedure` runs one on its own |
| Narrative and decisions | The project's own status doc, which ws points to |
| Rules about people and process | Claude memory notes, which ws points to (and inlines for Codex) |

## Storage

```
$WS_ROOT (default $XDG_DATA_HOME/ws or ~/.local/share/ws; never inside this repo)
├── ws/<id>/WORKSTREAM.md   frontmatter: title, status, group, waiting_on, cwd, sources, procedure, vars, input
├── ws/<id>/open.md         "- [ ] AB-3 text @waiting:Name", then indented lines under it ("  added: 2026-01-31"
│                           and any notes typed by hand); written only through ws/lib, under a lock
├── ws/<id>/decisions.md    "- [active] AB-D2 text (date)" + why / rejected / evidence; superseded, never edited
├── ws/<id>/log/*.md        one per session: session id, tool, times, files touched, summary
├── eval/                   private summarizer eval: cases, transcript copies, floors, reports
├── .trash/<id>__<time>/    deleted workstreams with their drafts and queued jobs; `ws trash restore`
├── procedures/*.md
├── inbox/                  sessions that ended outside any workstream
├── queue/, proposals/      summarizer work and its drafts
├── config.json             optional settings: summarizer model, board port (docs/CONFIGURATION.md)
└── ignore.txt              folders whose unclaimed sessions are dropped
```

## Components

```mermaid
graph LR
  CLI[ws CLI] --> LIB[ws/lib]
  HOOKS[SessionStart / SessionEnd hooks<br/>Claude Code, Codex, Gemini CLI] --> LIB
  MCP[ws MCP server] --> LIB
  BOARD[Board: Next app, 127.0.0.1] --> LIB
  LIB --> FS[(WS_ROOT markdown)]
  LIB -. detached drain .-> LLM[OpenAI-compatible model<br/>local or hosted, optional]
```

All writers go through `ws/lib`. That way item IDs are allocated once, the `open.md` lock is always taken, and the opt-in mirror block stays in sync.

- **Writes are atomic:** workstream files, logs, proposals, queue jobs and the settings files `ws setup` edits are written to a temp file and renamed (new files: hard-linked, or created exclusively where the filesystem has no hard links) into place, so a crash leaves the old version or the new one, never half a file. Symlinked files are written through to their target, and file permissions are kept.
- **Damage is refused, not overwritten:** a missing `open.md` is empty, but an unreadable one, or one with item lines ws can't parse, stops the command with an error instead of being rewritten without them. Other text a person adds to `open.md` or `decisions.md` is kept: indented lines stay under the item or decision above them (for example `owner: Dana`), and anything else moves under a `## Notes` heading.
- **Record text is one line:** newlines in item and decision text are collapsed, so text can't forge another record. Line endings are normalized, so files edited on Windows still parse.
- **Locks:** `open.md`, `decisions.md` and `WORKSTREAM.md` changes, session-log adoption and the summary drain each take a lock. A lock is taken over when it has gone 30s without a heartbeat, or at once if its owner process on this machine has exited (a hook killed by its timeout).

- **`store.mjs`** handles workstreams, open items (lock, IDs that are never reused), logs, the mirror block, and staleness. Staleness counts from the newest session end, not from file edits.
- **`compose.mjs`** builds the resume prompt: read-first sources, the input slot, the procedure, open items, the last real session summary, and recent sessions without notes. It inlines Claude memory notes when the target is Codex, and fails loudly when a path or section doesn't resolve.
- **`capture.mjs`** runs from the hooks.
  - **Matching:** a session links to a workstream when `WS_ID` is set, or when exactly one active workstream has the longest matching cwd prefix. A workstream marked done or parked while a session runs still gets that session: the start hook records which workstream claimed it (in `queue/started/`, on this machine only), and the record counts while that workstream still exists in the same folder and isn't archived. A session no folder claims links to the workstream it logged its notes to (`ws_log` or `ws log`), when every such call names the same one and it isn't archived; reading a workstream or adding an item to it is not enough, and neither is a command that only mentions `ws log` (in a search, a message or a heredoc). Everything else goes to the inbox, with ranked suggestions. `ws inbox relink` applies the notes rule to rows already in the inbox.
  - **Filtering:** tiny sessions (one prompt, few tool calls, no edits, no ws calls) are skipped. Scripted runs (`claude -p`, `codex exec`) are skipped outside a workstream's folder, and inside one unless the run recorded something in ws, was started with `WS_ID`, or sets `WS_CAPTURE=1`. A `ws log` written during the session is adopted rather than duplicated. A session that logged more than once is filed under its newest note; its older notes keep the time they were written and are marked with the session, so the newest stays last. With several sessions in one workstream, a session adopts a note whose text appears in its own `ws log`/`ws_log` call; a note an agent wrote (`via: agent`, from MCP or an agent's shell) is never taken by a session that logged nothing; a note typed in a terminal goes to the session that ends first.
  - **Start note:** returned as `hookSpecificOutput.additionalContext`, and it defers to the user.
  - **Transcripts:** Claude Code and Codex write one event per line. Gemini CLI writes an append-only log that re-appends a message whenever it changes and records rewinds and patches, so `gemini.mjs` folds it into the final message list before anything is counted.
- **`summarize.mjs`** drafts proposals for sessions that ended without notes. The hook only enqueues; a detached `ws summarize --drain` does the work.
  - **Model input:** a digest of the session (your prompts, assistant text, tool names with the first 140 characters of each tool's main argument; no tool output), with common credential shapes redacted first, sent in JSON mode. Server-specific fields (for example turning thinking off on vLLM) come from `llm.extraBody` in config. The reply must finish with `stop`.
  - **Validation:** a close must quote an assistant or tool line verbatim (never the user's request), must not copy the item text, and must share words with the item. The model's own reason is checked too: one that says an action was not carried out ("a draft was prepared but not sent", "untested") or that a defect is still there makes the close unverified whatever the quote says (checked again when a draft is shown or accepted, so older drafts are held to it). A decision must quote the user. Anything that fails becomes an *unverified* suggestion, off by default. New items that restate open ones are dropped. Accepting is exclusive: the first accept claims the proposal, a second one is refused, and if a newer draft replaced it since the board showed it (the board sends back the draft's fingerprint), the accept or reject stops so you can review the new one. Each step (decision, close, add, summary) is recorded right after it lands, so an accept interrupted by a crash or an error shows up again in `ws review`, and accepting it again skips the recorded steps. A crash in the instant between a step and its record can repeat that one step. A step made moot meanwhile (closing an item someone already closed, removed or reworded since the draft, filling a log that's gone) is reported in the result and counted as done; any other failure (a file ws can't parse, a lock timeout, a full disk) stops the accept and keeps the draft, so accepting again retries it.
  - **Failures:** endpoint outages, bad keys and rate limits never use up a job's attempts and stop the drain until later. A timeout or server error while the endpoint is otherwise up moves on to the next job; after 10 of those, the job goes to `queue/failed`.
  - **Review:** proposals apply only through `ws review accept`, the board, or the `ws_review_act` MCP tool when the person asks an agent to. Accepting never overwrites notes someone wrote. Draft wording is kept out of resume prompts and session-start notes; the start note only says how many drafts wait. `ws_review` shows an agent a draft labelled as unreviewed model text, with a fingerprint; `ws_review_act` refuses without the fingerprint of the draft that was shown, so a draft replaced since is never applied or deleted unseen. A suggested close for an item that has been closed since is left out of what `ws_review` shows.

## Quality gates

- **State correctness** (`ws/test/state-correctness.test.mjs`): once an item is closed or a decision superseded, it must not appear as current in any surface. That covers the resume prompt (Claude, Codex, inline), the session-start note, the mirror block, the MCP `ws_show` and `ws_compose`, and the summarizer's input (the request it actually sends, captured at a fake endpoint). The test was checked by deliberately breaking the filters.
- **Summarizer eval** (`ws eval`): scores proposals on your own real sessions with known correct closes, kept in `$WS_ROOT/eval` (your data, never in this repo), and fails below the floors (defaults: verified precision 100%, recall 50%, no false verified closes; override them in `eval/floors.json`). Run it before changing the prompt, model or validator. The case format is documented at the top of `ws/lib/eval.mjs`.

## Recall

- `ws go <id>` opens the composed prompt in `$VISUAL`, else `$EDITOR`, else `nano` (run through `sh`, so `code --wait` works), with the cursor on the input slot when the editor supports `+LINE` (nano, vim, nvim, emacs, micro). On save it launches `claude -n "<title>" -- <prompt>`, `codex -- <prompt>` or `gemini --prompt-interactive=<prompt>` in the workstream's cwd with `WS_ID` set; the `--` and the attached form keep a prompt that starts with a dash from being read as an option. `ws go --procedure <name>` does the same with a procedure's text alone, in the current folder and with no `WS_ID`. `--resume` reuses a session from the last 12 hours (Gemini resumes by session id, 0.70+).
- `ws prompt <id>` copies the prompt for desktop or web apps.
- The MCP tools (`ws_show`, `ws_compose`, `ws_item_*`, `ws_log`, …) give Claude Code, Codex and Gemini CLI a native way to read and write.
- `ws find`, the `ws_find` MCP tool and the board's search box share `ws/lib/search.mjs`. It scans the files on each query; there is no index to keep in sync, and at this size a scan takes milliseconds. Every word must match within one record (a workstream, an item, a decision, a session log or an inbox entry). An ID-shaped word like `BG-3` matches whole IDs only, so it doesn't find `BG-30`. Closed items and superseded decisions are included, because finding history is the point, but they rank after current records and every surface labels them (`[closed item]`, `[superseded decision → …]`, a struck-through row on the board). `--current` / `current: true` leaves them out.
- `ws waiting`, the `ws_waiting` MCP tool and the board's "Waiting on" tab share `ws/lib/waiting.mjs`: open items in active and waiting workstreams, grouped by the person named in `@waiting:`. Notes in brackets or after a colon ("Lee (go-ahead)", "client: final copy") say what is awaited and are not part of the name; "Lee / Sam" lists the item under both. Names are stored with one spelling: trailing punctuation is dropped, and "user" or "me" becomes the name in `me` (config.json) when it is set.
- **Groups** (`ws/lib/groups.mjs`): a workstream's optional `group` is its heading in `ws ls` and its filter on the board. There is no list of groups to keep in step: a group exists while a workstream names it, and `ws groups`, `ws group set|clear|rename`, the `ws_set_group` MCP tool and the board's group field only read and write that one field. Names match in any case, since the field was free text first; a group is shown with the spelling most of its workstreams use, and a new member takes it.
- **Merging two workstreams** (`ws merge <from> <into>`, the `ws_merge` MCP tool; `ws/lib/combine.mjs`, not to be confused with `merge.mjs`, which merges two machines' copies of one file):
  - **What moves:** `<from>`'s open and closed items and its decisions are added to `<into>` under new IDs in `<into>`'s prefix, oldest first. IDs are never reused, so nothing `<into>` already has is renumbered. Closed stays closed and superseded stays superseded, and a "superseded by" pointer follows its decision to the new ID. Each moved record carries an indented `from: <from> <OLD-ID> (<when <from> was created>)` line, which is how search still finds it by the old ID. Session logs are copied with the IDs in their `closed`/`added` lists rewritten (a file name both have gets `-2`); summary drafts and queued summary jobs are pointed at `<into>` and the new IDs. One map from old ID to new is built first and used for all of it.
  - **What is kept once:** an open item whose text `<into>` already has open, and an active decision with the same text. The record in `<into>` stays and gains the `from:` line.
  - **`<into>`'s own settings stay.** An empty group, folder or "waiting on" is filled from `<from>`, read-first sources are joined (one whose file is gone is left behind, with a warning, since it would only break `<into>`'s resume prompt; with sync on, one whose folder isn't on this machine at all is on another machine and comes along), and `<from>`'s brief is added under `<into>`'s.
  - **Nothing is deleted.** `<from>` is moved to the trash exactly as it was, after everything else has landed. `ws trash restore` brings it back; the copies in `<into>` stay.
  - **Locks.** Both workstreams' `open.md` and `decisions.md`, each log folder's capture lock (the one a session-end hook holds while it writes) and `<into>`'s `WORKSTREAM.md` are taken before anything is written, in the plain sorted order sync uses for the same files. A lock that can't be had stops the merge with nothing changed, and a session ending in either workstream finishes first or waits. A merge takes a fraction of a second; if one is itself held up waiting for a lock, a session-end hook waiting behind it can run into its tool's hook timeout (3 s for Codex, 5 s for Gemini) and that session is then not filed. `ws log`, drafts and queued summaries are not locked. Instead, once `<from>` is in the trash and can no longer change, the merge compares that copy with what it carried over and settles the difference: a note written meanwhile is copied, a log rewritten since replaces its copy, a draft published meanwhile moves, the copy of a draft rejected or accepted meanwhile is removed (and one rejected in `<into>` meanwhile is not brought back), and a summary queued meanwhile goes back in the queue for `<into>`. If this last check fails, or the move to the trash itself stops halfway, the merge stands and the message says so and names the trash entry: `ws trash restore`, then the same merge again, picks up the rest. The locks the merge held inside `<from>` are removed from the trashed copy either way.
  - **A late writer fails instead of leaving a shell.** `ws log` and the session-end hook make a workstream's log folder one level deep, never its parents. A write that looked `<from>` up just before it left gets "No workstream …: it was merged into …"; the hook then matches the session once more and files it under `<into>`. `ws/<from>/` is not recreated empty, which would block `ws trash restore` and `ws new`.
  - **A merge can be run again**, after stopping partway (`<from>` is still in place then, and the error says so) or after `<from>` was restored from the trash. A record of `<from>` is already in `<into>` when a record there carries its `from:` line: the same workstream id, created at the same time, and the same old ID. The creation time is what tells `<from>` from a new workstream made later under its id (`ws new <from>` starts the same record IDs over; those are other records, and they move). For a record already there, what happened in `<from>` since moves in one direction only: closed there closes it here, superseded there supersedes it here, and nothing closed or superseded here reopens (the preview lists each of these). Its text here is left as it is. A log already copied is recognized by its text and keeps the name it was copied under. Known gap: after a restore, a log or draft whose copy in `<into>` changed since (a draft accepted there fills its log) is copied a second time, beside the first.
  - **Where the old id leads.** `<into>` lists what was merged into it in `merged_from`, each with the moment of the merge; an id merged, made again and merged elsewhere leads to the latest. Asking for the old id fails with "it was merged into …"; a write is never redirected, and `ws new <old-id>` makes the id mean itself again. Sessions are the exception, because they can't know: one started with `WS_ID` naming `<from>`, one whose start record names it, or one that logged its notes there before the merge is filed under `<into>`. The start record comes ahead of the folder here: with `<from>` gone, a workstream whose folder contains `<from>`'s would otherwise claim the session. A session that starts after the merge is the folder's, as any session is. An id whose workstream exists is never redirected, also when its `WORKSTREAM.md` can't be read just then. A summary queued for `<from>` on another machine (queues are not synced) is drafted for `<into>` when that machine gets to it.
  - **Refused:** merging into an archived workstream, a workstream with record lines ws can't read, one with a draft whose accept was interrupted, and a merge across a sync boundary (the main data folder and a share, or two shares) without `--across-shares`. The MCP tool never crosses that boundary.
  - **Confirmed twice over:** the CLI shows what would move and asks (or takes `--yes`; with `--json` it never asks, so it needs `--dry-run` or `--yes`); the MCP tool returns that preview with a fingerprint and applies only when called again with it, so an agent can only carry out the merge a person was shown. The fingerprint covers the preview and what moves with it (each record in full, the text of each log and draft, each read-first source that would be added), so either way the merge stops if any of that changed in between; a change to `<into>` that the preview doesn't show does not stop it.
- Each item records the day it was added on an indented `added:` line. Indented lines under an item have always belonged to it, so a machine running an older version keeps and merges the line without reading it. `ws item dates` dates older items from the session log that first lists them under `added:`; items no log lists stay undated.
- A "park" or handoff skill in your agent setup can call the same MCP tools to record what a session changed before you switch away.

## Board

The board is the Next app at `/`. Its API routes import `ws/lib` directly.

- **Security boundary:** the board is for this machine only and has no login. It binds to `127.0.0.1`. Every API request, read or write, needs a local `Host`, a same-origin `Origin` if one is sent, and no proxy headers; writes also need JSON. That blocks cross-site requests and DNS rebinding from web pages. It does not authenticate a local process, so never expose the board through a proxy, tunnel or `0.0.0.0`.

## Platforms

- **macOS:** everything, including `ws board --install` (a launchd agent).
- **Linux:** everything. `ws board --install` writes a systemd user unit to `~/.config/systemd/user/<label>.service` (honouring `XDG_CONFIG_HOME`) and enables it with `systemctl --user`; logs go to the journal (`journalctl --user -u ws.board.service`). User services stop when you log out unless you run `loginctl enable-linger`. Without `systemctl --user` (some containers, WSL without systemd), run `ws board` in a terminal. Clipboard copy uses `wl-copy`, `xclip` or `xsel`.
- **Windows:** through WSL 2, which behaves like Linux; [WINDOWS.md](WINDOWS.md) has the setup and its pitfalls (a Windows `node.exe` on PATH, files under `/mnt/c`, agent CLIs installed on the Windows side). Under WSL, ws copies with `clip.exe` and opens pages with `wslview` or `explorer.exe` when no Linux tool is set up. Native Windows is refused by every entry point; hooks exit 0. A `windows-latest` CI job checks that.

## History

`ws` grew out of GoPrompt, a markdown prompt library. The prompt library was removed when ws was published; only the board's Next.js shell remains from it.
