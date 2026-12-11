# Configuration

Everything that is yours (workstreams, logs, settings, eval cases) lives in the data folder, `$WS_ROOT`. The repo holds only code. You can delete and re-clone the repo without losing anything.

## Data folder

| | |
|---|---|
| Default | `$XDG_DATA_HOME/ws` if `XDG_DATA_HOME` is set to an absolute path, else `~/.local/share/ws` |
| Override | `WS_ROOT=/absolute/path` (a relative path is refused: hooks run in each project's folder, so it would mean a different folder every time) |

Hooks and the MCP server don't read your shell profile. If you set `WS_ROOT`, run `ws setup` with it set, and setup will pin it into the hook commands and MCP registrations. The background board service always pins the folder it was installed with. Another option is to leave `WS_ROOT` unset and symlink `~/.local/share/ws` to the folder you want.

To keep the data in a synced or backed-up folder, point `WS_ROOT` there or symlink it. Two machines writing the same folder at the same moment is not supported: item IDs are allocated under a local lock.

## config.json

`$WS_ROOT/config.json` is optional. Every key is optional.

```json
{
  "llm": {
    "url": "http://127.0.0.1:8000/v1",
    "model": "my-model",
    "apiKeyEnv": "OPENAI_API_KEY",
    "timeoutMs": 180000,
    "extraBody": { "chat_template_kwargs": { "enable_thinking": false } }
  },
  "board": {
    "port": 3311,
    "label": "ws.board"
  }
}
```

| Key | What it does |
|---|---|
| `llm.url` | Base URL of an OpenAI-compatible API (`…/v1`). Setting it turns the summarizer on. |
| `llm.model` | Model ID. If omitted, ws uses the first model listed at `/models`. |
| `llm.apiKeyEnv` | Name of the environment variable that holds the API key. The key itself never goes in this file. |
| `llm.timeoutMs` | Per-request timeout in milliseconds, an integer from 1000 to 1800000 (30 minutes). Default 180000. |
| `llm.extraBody` | Extra fields merged into each chat-completions request, for server-specific options. The example turns thinking off on vLLM-served Qwen models. `null` removes a default field; `model` and `messages` can't be set. |
| `board.port` | Port for `ws board` and the background service, 1 to 65535 (a number, or a string of digits). Default 3311. |
| `board.label` | Name of the background service: the launchd label on macOS, the unit name (`<label>.service`) on Linux. Letters, digits, `.`, `_` and `-`, starting with a letter or digit. Default `ws.board`. Uninstall the service before changing it. |

**Privacy:** for each session that ended without notes, the summarizer sends `llm.url`:

- your prompts and the assistant's replies (clipped),
- each tool call's name and the first 140 characters of its main argument: shell commands, file paths, URLs, search patterns,
- the workstream's title, open items and active decisions.

Tool output is never sent, including the output of `!` shell commands and slash commands. Text the harness injects (AGENTS.md, environment context, compaction summaries) is never treated as the user's words. Common credential shapes, in the digest and in titles, items and decisions, (API keys from Anthropic, OpenAI, GitHub, GitLab, Slack, Stripe, Google and npm, AWS access key IDs, JWTs, `Bearer …`, variables named like credentials such as `AWS_SECRET_ACCESS_KEY=…` or `DB_PASSWORD=…`, `password=…`, `--password …`, `curl -u user:pass`, `mysql -p…`, `user:pass@` in URLs, private keys) are replaced with `[redacted]` before sending. That is a safety net, not a guarantee: a secret in an unusual format can still get through. If `llm.url` points at this machine (`localhost`, `127.0.0.1`), nothing leaves it. A self-hosted model on another machine (a home server, a GPU box on your network) receives the request over the network, so use `https` or a network you trust. A hosted API receives it as its provider's data. Leave `llm.url` unset to keep the summarizer off.

**Validation:** ws checks every value. A wrong type or an unsafe value is ignored, and commands print a one-line `config.json:` note saying what was ignored. A broken file never stops hooks.

**Hosted providers:** set `llm.model` (when `/models` lists more than one model on a non-local host, ws won't guess) and `llm.apiKeyEnv`. A refused key or a wrong URL keeps the job queued and says so (`ws summarize --drain`), instead of spending the job's retries. If your provider wants `max_completion_tokens`, use `"extraBody": {"max_tokens": null, "max_completion_tokens": 1500}`: `null` removes a default field. `extraBody` can't change the model or the messages.

### sync and paths

`sync` (off unless `remote` or `shares` is set) and `paths` are explained in [SYNC.md](SYNC.md):

| Key | Meaning |
|---|---|
| `sync.machine` | Name recorded on logs and inbox entries (default: the host name) |
| `sync.remote` | Git URL or path of the main data repo |
| `sync.shares` | `[{ "name", "match": ["clinic-*", "billing"], "remote" }]`: workstreams whose ids match live in their own repo |
| `sync.auto` | `false` stops the background sync after writes (run `ws sync` yourself) |
| `paths` | `{ "<folder as stored>": "<folder on this machine>" }` |

`config.json` itself is never synced: each machine keeps its own.

### me

```json
{ "me": "Dana" }
```

Your name as it appears in "waiting on", or a list of names (`["Dana", "DK"]`; the first is the one ws writes). With it set, `ws waiting --me` and the board's "Waiting on" tab list your items first, and an item an agent adds as waiting on "user" or "me" is stored under your name. Without it, only items waiting on "user" or "me" count as yours. Set it on each machine you use.

### expireDays

```json
{ "expireDays": 14 }
```

How many days an unreviewed draft and an unassigned inbox session stay in their lists (14 when unset; 0: for good). After that nothing a draft proposed is applied, and its summary is kept in the session's log, marked as not reviewed (unless the session has notes of its own, or the draft was judged off-topic); an inbox session is only left out of the list (`ws inbox --all` shows it). Drafts lapse once a day in the background, or with `ws tidy` (`--dry-run` shows what would).

## Environment variables

| Variable | Overrides | Notes |
|---|---|---|
| `WS_ROOT` | data folder | See above |
| `WS_LLM_URL` | `llm.url` | |
| `WS_LLM_MODEL` | `llm.model` | |
| `WS_LLM_API_KEY` | the key named by `llm.apiKeyEnv` | Sent as `Authorization: Bearer …` |
| `WS_BOARD_PORT` | `board.port` | |
| `WS_BOARD_LABEL` | `board.label` | Same characters as `board.label`; anything else is ignored |
| `WS_ID` | folder matching | Set by `ws go`. Forces a session onto that workstream |
| `WS_DEBUG` | | Hooks print what they decided to stderr |
| `WS_NO_SPAWN` | | Hooks don't start the background summarizer or sync (used in tests) |
| `WS_CAPTURE` | | `0` leaves the session out of capture (scheduled, unattended agent runs). `1` logs a scripted run (`claude -p`, `codex exec`) in a workstream's folder even though it recorded nothing in ws |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Where Claude Code's settings and transcripts are; `ws setup` writes hooks there |
| `CODEX_HOME` | `~/.codex` | Same for Codex |
| `GEMINI_CLI_HOME` | your home folder | Gemini CLI keeps `.gemini/` (settings and transcripts) here |
| `XDG_DATA_HOME` | `~/.local/share` | Default parent of the data folder, if absolute (see above) |
| `XDG_CONFIG_HOME` | `~/.config` | On Linux, the board service's unit goes in `$XDG_CONFIG_HOME/systemd/user/`, if absolute |
| `VISUAL`, `EDITOR` | | Editor for `ws go` (`VISUAL` first, then `EDITOR`, then `nano`); run through `sh`, so arguments and quoted paths work |

The summarizer runs as a detached process started by the hooks, so its API key variable must be visible to the agent CLI, not just to your terminal. Gemini CLI can redact variables whose names contain `KEY`, `TOKEN` or `SECRET` from hook environments (environment-variable redaction): with that on, a hosted model's key won't reach the summarizer from a Gemini session. A self-hosted model without a key is unaffected, and `ws summarize --drain` from a terminal always works.

## Other files in the data folder

| File | What it does |
|---|---|
| `ignore.txt` | One folder per line. Sessions there that no workstream claims are dropped instead of going to the inbox. `ws inbox ignore <n> --cwd` adds to it |
| `procedures/<name>.md` | Reusable instructions for a kind of work, with `{{vars}}`. They belong to no workstream: name one in a workstream's `procedure:`, or run it on its own with `ws go --procedure <name> var=value` (below). `ws procedures` lists them |
| `eval/cases/*.json`, `eval/floors.json` | Your summarizer eval cases and pass floors (format at the top of `ws/lib/eval.mjs`). A case may say whether its session is the workstream's work (`"off_topic": true` or `false` under `expect`); `off_topic_accuracy` in `floors.json` (0 to 1) fails a run that gets too many of those wrong |
| `hook-errors.log` | Hooks never fail a session. If one hits an error, it lands here. So does a transcript that was there but couldn't be read to the end |

## A workstream's settings

`ws new` writes `ws/<id>/WORKSTREAM.md`. Edit its frontmatter to point at your project's docs:

```yaml
---
id: site
title: Acme site rebuild
status: active            # active | waiting | parked | done (archive with `ws archive`)
waiting_on: "client: copy for the pricing page"
cwd: ~/code/acme-site     # sessions under this folder are linked to this workstream
tool: claude              # default for `ws go`: claude | codex | gemini
group: clients            # optional: its heading in `ws ls` and its filter on the board (`ws group set`)
prefix: AS                # item IDs: AS-1, AS-2, decisions AS-D1; ws refuses one another workstream has
procedure: site-qa        # optional: procedures/site-qa.md
vars: { env: staging }    # values for {{vars}} in the procedure and input
input: "Goal for this session:"
sources:                  # read-first docs for the resume prompt
  - path: ~/code/acme-site/STATUS.md
    section: "Feedback"   # optional: only the latest heading containing this text
  - path: ~/.claude/projects/<slug>/memory/client-rules.md
    role: memory          # Claude memory note: inlined for Codex, linked for Claude
---
```

`ws doctor <id>` checks that every path and section resolves. `ws prompt` refuses to build a prompt from a broken pointer rather than silently drop it.

## Procedures

A procedure is a Markdown file of instructions for a kind of work, in `procedures/<name>.md` in the data folder; its name is the file's name, letter for letter. `{{name}}` in its text marks a value to fill in (any `{{word}}` counts, so text that needs literal double braces can't go in a procedure). An optional `description:` in its front matter is shown in the list.

```markdown
---
description: Check a site before it goes out.
---
Open {{url}} on {{env}} and check every page: links, forms, the mobile layout.
Report what fails with the page and what you saw; fix nothing yet.
```

```bash
ws procedures                 # each one: description, the values it needs, the workstreams that name it
ws procedures site-qa         # print one
ws go --procedure site-qa url=example.com env=staging     # edit it, then start a session with it, here
ws prompt --procedure site-qa url=example.com env=staging # print it (and copy it) instead
```

The repo ships one to copy into your `procedures/` folder: [`docs/procedures/consolidate.md`](procedures/consolidate.md) reviews a long list of workstreams and proposes what to merge, group, move or close (`ws go --procedure consolidate`).

A procedure belongs to no workstream, and there are two ways to use one:

- **In a workstream:** `procedure: site-qa` in its `WORKSTREAM.md` puts the text in that workstream's resume prompt, with the workstream's `vars`.
- **On its own:** `ws go --procedure <name>` starts a session in the current folder with the procedure as its first message; the prompt holds nothing of any workstream (no open items, no last session). Every value the text asks for is given as `var=value`, including `title`, which only a workstream fills in by itself; one that is missing stops it before the editor opens. A value is put in as typed, once. ws ties the session to no workstream, so the folder decides, as for any session started there: in a folder a workstream claims, the session starts with that workstream's open items (the start hook's note) and is filed under it; anywhere else it is filed like any other session started there, which usually means the inbox. `ws go` says which before it starts the tool.

## Uninstalling

```bash
ws board --uninstall            # first, if you installed the background service
ws setup --uninstall            # then this (add --dry-run to preview); it removes the ws command
```

This removes ws's own hook entries (custom hooks are kept), the `ws` MCP registrations, the `~/.local/bin/ws` link, and the `/park` skill if it is still the copy ws shipped (your own is kept). Each settings file it changes is backed up first. Your data folder is left alone; delete it yourself if you want it gone.

## Setting up hooks by hand

`ws setup` does this for you. To do it yourself, add these entries.

Claude Code, in `~/.claude/settings.json`:

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "ws hook claude start", "timeout": 10 }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "ws hook claude prompt", "timeout": 10 }] }],
    "SessionEnd":   [{ "hooks": [{ "type": "command", "command": "ws hook claude end", "timeout": 20 }] }]
  }
}
```

Codex, in `~/.codex/hooks.json`: the same shape, with `ws hook codex start` (timeout 10) and `ws hook codex end` (timeout 3). Approve them once with `/hooks` in Codex.

Gemini CLI, in `~/.gemini/settings.json`: the same shape, but timeouts are in **milliseconds**, and the MCP server goes in the same file:

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "ws hook gemini start", "timeout": 10000 }] }],
    "SessionEnd":   [{ "hooks": [{ "type": "command", "command": "ws hook gemini end", "timeout": 5000 }] }]
  },
  "mcpServers": {
    "ws": { "command": "node", "args": ["/path/to/workstreams/ws/mcp/server.mjs"] }
  }
}
```

Gemini CLI doesn't record whether a session was a scripted `gemini -p` run, so those are treated like interactive sessions: a one-shot run outside any workstream's folder is still dropped as too small, but a longer scripted run there can reach the inbox. Add its folder to `ignore.txt` if that happens.

Use an absolute path to `ws` if `~/.local/bin` isn't on the PATH those tools see.

MCP server:

```bash
claude mcp add --scope user ws -- node /path/to/workstreams/ws/mcp/server.mjs
codex mcp add ws -- node /path/to/workstreams/ws/mcp/server.mjs
```
