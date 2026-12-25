Loops run agents and scripts on a schedule, once or on a repeat, or when a webhook arrives, locally or in the cloud. Then Review shows what they did, so you can check it in one place.

## What you get

- A Loops panel in the sidebar. Create, edit, pause, resume, and run loops there. Each loop shows its run history.
- "● N paused" after Loops in the sidebar when loops' own failures pause them; hovering lists them with Resume. On the panel they sit in a red Paused group above P1, each with why it stopped and Resume. A paused loop tries again on its own after 1 hour, 6 hours, then daily.
- Review. One timeline of what your loops did on their own in the last 7 days, newest first, as a List or a Board. A thread the agent archived is Done; one it left open Needs you. Click "Looks good" to clear an item.
- Priorities. Every loop is P1 (essential) to P4 (niche), saved with the loop, so the CLI, your phone, and other Macs see it.
- Scans. A Scans tab that shows how you work and suggests your first loops. A card at the top right points to it when no scan ran in the last 45 days and no new loop was made in the last 10. Scans need a paid plan.
- Templates. Ready-made loops in categories and priority groups (P1 to P4). Pick repos to see which connected agent will run each loop. The first run starts when you enable it. A repo added later gets the schedule and priority its other repos run with.
- Three triggers. Use a cron expression with a timezone for repeating work, a date or a delay such as `2h` for one-shot work, or a webhook: a secret URL that runs the loop with each POST as data.
- Agent mode. Pick the provider, model, reasoning level, and permission mode. Start a new thread, re-prompt an existing thread, or create a new worktree for each run.
- Script mode. Store a bash, sh, node, or python3 script. Each run records stdout, stderr, and the exit code. A script that prints nothing is recorded as a silent tick.

## For agents

Agents get the `automations` skill and the `room-cli loop` command (`room-cli automation` is the same): `create` (also `--template`), `list`, `show`, `update`, `pause`, `resume`, `run`, `hook`, `runs`, `review`, `report`, `templates`, `settings`, and `delete`. `--priority 1-4` sets a loop's priority. `--secrets KEY,.env|none|all` picks the only API keys a Cloud loop's runs get. All commands accept `--json`. Threads that a loop starts cannot create loops.

Scripts run on the machine that hosts the Cloudroom server. Agent runs use the providers you already have installed.
