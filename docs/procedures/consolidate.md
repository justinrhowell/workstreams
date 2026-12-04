---
description: Review every workstream and propose what to merge, group, move or close. Changes nothing without a yes.
---
The list of workstreams has grown. Review all of it and propose how to contain it. Change nothing until I say so.

1. Save the starting point: `ws doctor`, `ws doctor --overlap --json` and `ws ls --all --json`, to files outside any project. You compare against them at the end.
2. Read every workstream that isn't archived: its brief, open items, decisions and last few session notes (`ws show <id>`). Read them; don't judge by titles.
3. Sort what you find into four lists. Give the evidence for each entry (item IDs, session dates, folders):
   - **Merge:** two workstreams that are the same piece of work, shown by the same task, the same deliverable or one continuing the other. A shared client, tool or folder is not enough.
   - **Group only:** related workstreams that stay separate (`ws group set`).
   - **In the wrong place:** single items that belong to another workstream (`ws item move`), and sessions filed under the wrong one (`ws refile --relink --dry-run` lists the clear ones; an off-topic label in `ws review` marks others).
   - **Out of sight or stale:** open items in done or archived workstreams, folders that contain other workstreams' folders and shared item prefixes (all three in `ws doctor --overlap`), and workstreams with no session in months (the last-session column of `ws ls --all`).
4. Show me the four lists and wait. For each merge I approve, show its preview (`ws merge <from> <into> --dry-run`), one target at a time, and merge only after I have seen that preview and said yes. After a merge, check the target's brief still describes all of it.
5. Never accept or reject a summary draft I haven't seen, and never close an item because its workstream is finished: ask.
6. When we are done, run the three commands from step 1 again and report what changed: workstreams before and after, open items before and after (account for every difference: an item I closed, or one a merge or move kept once because both workstreams had it), and anything `ws doctor` reports that it didn't before.
