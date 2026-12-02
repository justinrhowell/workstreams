# Using ws on a team

ws is built for one person: it keeps where *your* work stands across your sessions and machines. A
team can use it as long as everyone runs their own copy with their own data. This page says how it
sits beside the things a team already shares, and what to settle before several people install it.

## What goes where

Most teams that work with coding agents end up with three kinds of record. ws is a fourth, and it
does not replace any of them.

| Kind of thing | Where it belongs | ws |
|---|---|---|
| Durable knowledge about the code: gotchas, recipes, "don't do X because Y" | A shared rules folder or guide checked into the repo, changed through review | Holds none of it |
| Backlog, team status, follow-ups other people need | Your tracker | A ws item is your own next step; name the ticket in it |
| Product decisions and rulings | Your tracker, or the design doc they govern | `ws decide` is for working choices inside your own work |
| Where one person's in-flight work stands, and how to pick it back up | ws | Open items, who each waits on, a log per session, a resume prompt |

Two rules of thumb keep them apart:

- **If a teammate needs it, it doesn't live only in ws.** Put it in the tracker and name the ticket
  in the ws item.
- **State goes to ws; knowledge goes to the repo.** `/park` saves what a session changed. When a
  session also learned something the next agent needs, `/park` names it in its report so you can
  add it to the shared rules the way your team changes them. It doesn't write there itself.

## One copy each

- **Everyone installs their own.** Clone the repo, then `npm --prefix ws ci` and
  `node ws/bin/ws.mjs setup` (setup is what puts `ws` on your PATH). Each person's data folder is
  private to them.
- **Don't share one data folder between people.** Session logs record which machine wrote them, not
  which person, and the "waiting on me" view assumes one owner. Sync ([SYNC.md](SYNC.md)) is for
  one person's machines.
- **Each person sets their own name:** `"me": "Your Name"` in `config.json`, as teammates write it
  in "waiting on".
- **Keep one person's machines on the same version.** Machines that sync with each other merge each
  other's files, so update them together.

## `/park`

`ws setup` gives Claude Code a `/park` skill (`ws/skills/park/SKILL.md`) when it has none. Run it
before you end or switch a session: it closes the items the session finished, adds what is left,
records decisions the user made, and writes the log line the next resume prompt shows.

Setup never replaces a `/park` you already have, and adds nothing when your skills folder is a link
to another folder. For Codex and Gemini CLI there is no installed command: tell the agent to follow
`ws/skills/park/SKILL.md`, or use the `ws_*` tools and `ws log` directly.

## The drafting model

The summarizer is optional. When `llm.url` is set, sessions that ended without notes get a drafted
summary, written by that model from a digest of the session
(what is sent is listed under Privacy in [CONFIGURATION.md](CONFIGURATION.md#configjson)). Nothing a draft suggests applies until you accept it.

On a team, treat `llm.url` as a decision, not a default:

- The digest contains what you and the agent wrote in the session. Point `llm.url` only at an
  endpoint your team allows that material to reach.
- A model on your own machine keeps it there. A model on another machine or a hosted API receives it.
- Leaving `llm.url` unset turns drafting off; everything else works without it.

## What ws doesn't do

- **It doesn't make two machines behave the same.** It syncs your work state. An agent's own
  memory, skills, settings and hooks still differ per machine. With sync on, the resume prompt
  lists a source whose folder isn't on the machine you are on; a file missing from a folder that
  is there still stops the prompt as a broken pointer.
- **It doesn't decide what an agent may do without asking.** That belongs in your repo's rules or
  hooks. One pattern that works with ws: have the agent record a question as an item waiting on you
  and carry on with its default, then read `ws waiting --me`.
