# Testing

## ws (CLI, hooks, summarizer, MCP)

```bash
npm --prefix ws test
```

Uses `node:test`. Each test file points `WS_ROOT` at a fresh temp directory, so real data is never touched. `test/env.mjs` is loaded before every test file: it drops `WS_LLM_URL`/`WS_LLM_API_KEY`/`WS_LLM_MODEL` and other `WS_*` overrides from your shell, turns off background drains, and points `CODEX_HOME`, `CLAUDE_CONFIG_DIR` and `GEMINI_CLI_HOME` at empty folders, so no test reaches your model endpoint or reads your real sessions. Run single files the same way: `node --import ./test/env.mjs --test test/<file>.test.mjs` (from `ws/`). The summarizer tests use a fake OpenAI-compatible server. The MCP test talks to `ws/mcp/server.mjs` over stdio. The setup tests use a fake `HOME`.

Notable suites:

- `state-correctness.test.mjs`: closed items and superseded decisions never show as current in any surface (resume prompts, start notes, mirror block, MCP, search, summarizer input).
- `search.test.mjs`: what `ws find` / `ws_find` match (every word in one record, phrases, whole-ID matching), how closed and superseded records are ranked and labelled, the filters, and the CLI and MCP output.
- `library.test.mjs`: the prompt library. Versions and the stale-version refusal, `{{vars}}`, search, tags, archive and purge, the Markdown round trip (front matter that would run code is refused), a newer or broken database refused and left as it is, the `ws library` CLI with its option allowlist, the MCP tools, and sync keeping `library/` out of commits and out of the synced `.gitignore`. Also the upgrade of a schema 1 database with data, drafts and approved releases (hashes, tag-only edits, frozen includes), include loops and pins, the requirement checks, and test runs against a stub model endpoint in the test process (sources never stored, a cut-off output flagged, ratings and the never-saved suggestion).
- `procedures.test.mjs`: `ws procedures`, and `ws go|prompt --procedure`: values filled or named as missing, what it refuses, and the session started in the current folder with no workstream id.
- `groups.test.mjs`: groups match in any case and keep one spelling, `ws ls` with headings, filters and `--json`, `ws groups` and `ws group set|clear|rename`.
- `combine.test.mjs`: `ws merge`: new IDs in order, closed and superseded records staying so in every surface, duplicates kept once, logs, drafts and queued summaries rewritten with the same ID map, the source left whole in the trash, a second run after a failure adding nothing twice (and carrying over what was closed since), an id used again after its merge, what was written to the source while the merge ran, the refusals (archived, unreadable, across a share), sessions of the merged workstream filed under the new one, and the preview-then-fingerprint gate of `ws_merge`.
- `capture.test.mjs`: how ended sessions are linked, skipped or sent to the inbox.
- `filing.test.mjs`: where a session is filed when its notes and its folder disagree: a parked or done workstream keeping its folder, a note never crossing a sync share's edge, a session filed by its folder and later logged elsewhere, and the notes about folders that contain other workstreams' folders.
- `refile.test.mjs`, `refile-edges.test.mjs`: `ws refile` and `--relink` (what moves, what is adopted, what a person filed staying put, a refile that stopped partway), the draft dropped and shown, the off-topic verdict in the validator, `ws review`, the eval and MCP, and the failures: a draft replaced since it was shown, a summary that can't be queued, a relink that fails on one session.
- `next-ideas-notes.test.mjs`: next and idea marks in every surface, notes and cut titles, `ws go` typed in a session, drafts and inbox rows that lapse, and near-miss MCP field names.
- `items.test.mjs`: unique item prefixes, the open items named when a workstream is archived or marked done, `ws doctor --overlap`, and `ws item move` (new ID, the closed line left behind, what sync and a later merge make of it).
- `setup.test.mjs`: `ws setup` merges hooks without disturbing other settings, leaves compound hooks alone, reconciles MCP and the CLI link, uninstalls cleanly, and only ever calls the `claude`/`codex` on the env it's given (stub CLIs in tests).
- `board-service.test.mjs`: the Linux board service: the systemd unit is rendered with correct escaping and 127.0.0.1 binding, and install/uninstall make the right `systemctl --user` calls (a fake runner; the CLI check runs on Linux only, with a stub `systemctl`).
- `platform.test.mjs`: native Windows is refused by the CLI and MCP server while hooks still exit 0 (runs in the Windows CI job), WSL detection, and setup's WSL warnings.
- `hardening.test.mjs`: trash containment, CRLF files, prefix and newline validation, refusing damaged files, concurrent updates, double-accept, secret redaction, config validation, provider errors, verification rules, eval failure accounting, mirror markers.

## Summarizer quality

```bash
ws eval [--runs N] [--case NAME]
```

Scores the summarizer against your own sessions with known correct answers (`$WS_ROOT/eval`): which items it closes, and, for cases that say so (`"off_topic": true|false` under `expect`), whether it recognises a session that isn't the workstream's work. It needs a configured model and your private cases, so it isn't part of CI. Run it before changing the summarizer prompt, the model or the validator.

## Board

```bash
npm test               # Jest, Node environment: route guards for reads and writes
npm run lint && npm run type-check && npm run build
```

The board's API routes are thin wrappers over `ws/lib`, which the ws suite covers. The Jest suite covers the write guards that keep other web pages from posting to the local board.
