# Sync across machines

`ws sync` keeps your workstream data the same on several machines (a laptop, a workstation, a
server you reach from your phone) by treating the data folder as a git repo. It is off until you
set it up, and it needs nothing but git and an SSH-reachable (or local) git remote you control.

## How it works

- **Each machine commits, fetches, merges and pushes.** `ws sync` runs in the background a few
  seconds after anything is written (a CLI command, an MCP call, a session ending), when a session
  starts, and every 2 minutes if you install the timer. Hooks never wait on the network.
- **Records merge item by item.** `open.md`, `decisions.md` and `WORKSTREAM.md` go through a merge
  driver (`ws merge-driver`) instead of git's line merge:
  - a change on one side wins; closing an item or superseding a decision is never undone;
  - text edited on both sides keeps the other machine's wording and adds yours as an `also:` line;
  - the same new ID added on two machines before they synced: the one pushed first keeps it, the
    other is renumbered to the next free ID, and `ws sync` says so (`renumbered PR-2 -> PR-3`).
- **Everything else is one file per session** (logs, inbox entries, drafts), so machines don't
  collide. Logs and inbox entries record which machine wrote them (`host:`).
- **Safe by default.** A merge runs while holding ws's own locks on the files it changes. A merge
  that fails is aborted, your local commits stay, and nothing is force-pushed; if git can't undo it,
  sync stops and commits nothing until the repo is clean. A sync killed in the middle is undone and
  redone by the next one. A sync that stops says so at the start of your next session, and
  problems from background syncs go to `sync-problems.log` in the data folder.
- **Never synced:** `config.json` (each machine's own), the summary queue (jobs point at local
  transcripts), locks, the trash, and eval transcript copies. This is enforced in code, not only
  by `.gitignore`: outgoing commits drop these paths and links whatever `.gitignore` says.
- **The remote is data, never code or settings.** Before merging, ws checks everything incoming and
  stops the sync (`refused`, shown at the next session start) if the remote has symlinks,
  submodules, a machine's own files (`config.json`, the queue, locks), `.gitattributes` or `.git*`
  files in subfolders, or ignore rules that un-ignore something. Front matter must be plain YAML
  (`---`); anything else (`---js`) is refused when read, never evaluated. git runs with hooks off,
  symlinks checked out as plain files, and your signing and fast-forward-only settings ignored.
- **Two machines changed the same field** of `WORKSTREAM.md` (status, title): the local value is
  kept. A workstream deleted on one machine and edited on another stops that repo's sync until you
  restore or delete it on both.
- **`ws merge` and sync.** To the other machines a merge is a change to one workstream and the
  removal of the other, so the same rule applies: run `ws sync` before merging, so everything
  recorded for the workstream being folded in is on the machine that merges it. A merge between
  the main data folder and a share (or between two shares) is refused unless you pass
  `--across-shares`, since it would move one side's notes to wherever the other syncs.
  Two machines that each merge a different workstream into the same one before syncing both
  keep their items, decisions and logs (two logs that land under one file name with different
  text stop the sync like any other log conflict), but `merged_from` is one field, so one machine's entry
  wins: the other old id stops saying where it went, so a session still running in it goes to
  the inbox and a summary still queued for it is dropped.

- **`ws item move`, `ws refile` and sync.** A moved item leaves its old line behind, closed, with
  a note of where it went: a line that was simply deleted would come back from another machine
  at the next sync. A refiled session's log is removed from the old workstream on every machine
  and appears in the new one (if another machine changed that log meanwhile, for example by
  accepting its draft, sync stops with a conflict to settle by hand, like any other). Both are refused between the main data folder and a share (or
  between two shares) unless you pass `--across-shares`, and run `ws sync` first for the same
  reason as before a merge. If two machines move items to the same workstream before syncing,
  one new ID is renumbered; the item's `from:` line still names where it came from, while the
  old line's pointer keeps the first number.
- **Mixed versions.** Update every synced machine together. A machine still on 0.7 keeps next and
  idea marks and item notes without reading them, but a mark you take off can come back when it
  merges. A machine still on 0.6
  keeps the new lines and fields without reading them, and until it is updated, don't run
  `ws merge` on it between two workstreams an item was moved between: it reads the closed line
  the move left behind as "closed since" and closes the moved item.

## Set up

1. **A remote you control.** For example a bare repo on an always-on machine you reach over SSH:

   ```bash
   ssh server 'git init -q --bare ~/ws-hub/main.git'
   ```

   Workstream data can hold client and personal details; prefer your own hardware over a hosted
   service unless you are sure it may live there. Anyone who can push to the remote can change
   what your sessions read (open items go into resume prompts), so keep write access to machines
   you control. For a machine that should reach only one repo, give it its own SSH key with a
   forced command that allows just `git-upload-pack` / `git-receive-pack` on that repo.

2. **On each machine**, add to `config.json` in the data folder (`ws` prints its path):

   ```json
   { "sync": { "machine": "laptop", "remote": "server:ws-hub/main.git" } }
   ```

   Then `ws sync` once. The first machine pushes what it has; the others merge it in. A machine that
   already had its own data merges it with the remote's (unrelated histories are allowed once).

3. **Optional:** `ws sync --install` runs a sync every 2 minutes (launchd on macOS, a systemd user
   timer on Linux), so a machine picks up others' changes even when nothing is written there.
   `ws sync --status` shows what is waiting to go out or come in.

## Shares: some workstreams on some machines

A **share** is a second repo for the workstreams whose ids match its patterns. Their folders live in
`shares/<name>/` and sync only to that share's remote, so a machine can have, say, the clinic
workstreams without anything else:

```json
{ "sync": { "machine": "laptop", "remote": "server:ws-hub/main.git",
            "shares": [{ "name": "clinic", "match": ["clinic-*", "billing"], "remote": "server:ws-hub/clinic.git" }] } }
```

A machine that should only see the share leaves out `remote` and lists the share alone; its other
workstreams (if any) stay local. Routing is by id, so a new `clinic-x` lands in the share on every
machine. Set up shares before the first push: once data is in a repo's history, every clone of it
has it.

A session's log goes wherever its workstream syncs. A session's notes never file it across a
share's edge: started in the folder of a workstream that syncs somewhere else, it stays with
that workstream whatever it logged. Started in a folder no workstream claims, it is filed where
it logged, and that includes a shared workstream: its title, folder and list of
files touched are then in the share, like those of a session started in the workstream's own folder.

To move existing workstreams into a new share on the machine that has them: add the share to
`config.json`, then move each folder from `ws/<id>` to `shares/<name>/ws/<id>` (and
`proposals/<id>` to `shares/<name>/proposals/<id>`), then `ws sync`.

## Folders that differ between machines

Workstreams store folders as written on the machine that set them (`cwd`, `sources`). When a project
lives somewhere else on another machine, map the prefix in that machine's `config.json`:

```json
{ "paths": { "~/Desktop/Projects/site": "~/src/site" } }
```

Sessions in `~/src/site` then match the workstream, sources resolve, and paths this machine writes
are stored in the other form. A source or project folder that doesn't exist on a machine at all is
listed in the resume prompt as "not on this machine" instead of failing it.

## Limits

- **Names are plain ASCII.** Sync carries only files whose names are printable ASCII (everything
  ws writes is); a remote with other names is refused, and local files with other names (say a
  screenshot dropped into a workstream folder) stay on that machine. Finder's `.DS_Store` files
  are never synced. Disks fold more than ASCII case, so ws
  can't otherwise be sure two names are different files.
- **Rule files are ws's own.** `.gitignore` and `.gitattributes` may only hold the rules ws writes;
  edit `ignore.txt` (folders whose sessions are dropped) instead.
- **Per-session files edited on two machines at once.** Only `open.md`, `decisions.md` and
  `WORKSTREAM.md` are merged record by record. Session logs, inbox entries and drafts are one file
  per session; a merge holds ws's locks on every local file it changes, so a write on this machine
  isn't lost to it, but if the same per-session file is edited on two machines between syncs (for
  example a draft accepted on both), sync stops on that file rather than guessing.
- **A data folder with its own older git history.** If commits from before sync ever added a file
  ws never syncs (an old `config.json`, eval transcripts), sync refuses to push them (`refused:
  local history ... holds ...`). Start that folder's history over: move its `.git` folder aside and
  run `ws sync` again.
- **Joining with existing data, or moving the hub.** A machine's first sync replaces its own git
  history with one commit, so nothing old is published. Two machines that each start that way
  share no history, so their first merge can't tell which side changed what: same-ID records are
  renumbered and a field changed on one side may lose to the other. Start new machines with an
  empty data folder (they take everything from the remote). To move to a new hub: sync every
  machine to the old hub first, then point one machine at the new hub and sync, then on each other
  machine move the data folder aside and let it start empty from the new hub.

## Unattended runs

Scripted runs (`claude -p`, `codex exec`) are left out of capture unless they record something in
ws themselves (a `ws log`, an item) or are started with `WS_ID`. To leave out a scheduled run that
does use ws, set `WS_CAPTURE=0` in its environment.
