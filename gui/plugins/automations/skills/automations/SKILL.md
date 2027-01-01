---
name: automations
description: "Schedule or manage Cloudroom Loops (formerly Automations): recurring and one-shot agent or script runs, local or cloud, and the Review of what they did."
---

# Loops

Loops are Cloudroom's scheduled tasks. The app called them Automations before; IDs and data still use `automation`. When due, a loop runs in one of two modes:

agent Spawn a thread or re-prompt a target thread with a configured prompt.
script Run a stored server-side script and capture stdout/stderr/exit.

Use the top-level `room-cli loop` command; `room-cli automation` is the same command. The CLI routes it to this plugin.

A timer or reminder is a wake event, not a loop: `room-cli wake <when> "<prompt>"`. It re-prompts this thread once, on its own agent; `<when>` is a delay (`5m`, `2h`, `24h`) or a time, and it fires within about a minute of then. `room-cli wake list` shows the ones still waiting, and why one is late; `room-cli wake cancel <id>` cancels one. A thread a loop started can wake itself too, with up to 5 waiting.

Pass `--project` explicitly for every automation command. Inside a thread, automations are stamped origin `agent` and record the creating thread automatically. Automation-spawned threads cannot create automations.

Personal supports automations with `--project proj_personal`. Use `room-cli project list --include-personal --json` to include it in discovery; an empty default project list does not mean Personal is unavailable.

Local or cloud:

Automations above run on this computer, only while it is awake and Cloudroom is running. A cloud automation runs on Cloudroom's servers instead, even while this computer is off: every minute with a script, else at most every 15 minutes. It belongs to its project, not a thread (ADR 20261101-004659): each run starts a fresh Cloud thread in its own sandbox with the project's GitHub repo and `.env` files and the agent `--provider`/`--model`/`--reasoning` pick. To re-prompt one Cloud thread instead, pass `--thread <cloudThreadId> --same-thread`. Use cloud when the work should keep going with this computer off.

The project's repo follows its template, and each Cloud thread started from this computer refreshes the loop's `.env` files. Projects not on GitHub need a Cloud thread: create the loop inside it. A same-thread loop pauses when its thread is archived.

A cloud `--script`/`--script-file` runs first, as the agent in the project folder, for up to 60 seconds, with bash unless its `#!` line names another program (say, `python3`): in the automation's own sandbox with fresh threads (set up once, asleep between checks), else in the thread's sandbox. Empty output skips the run with no agent turn; any output is added to the prompt; a non-zero exit is a failed run. The script keeps its own state (say, a cursor file) in that sandbox, in the folder `$ROOM_LOOP_STATE` (exit 2 if it is unset), and needs its logins there too. Never keep state in `~/.cache` or `/tmp`: a sandbox rebuilt from its saved copy loses them.

```bash
room-cli loop create --cloud --project <id> --name "..." --prompt "..." --provider <id> --model <model> [--reasoning <level>] (--cron "<expr>" [--timezone <tz>] | --at <datetime> | --in <duration> | --webhook) [--script-file <path>] [--if-changed [branch]] [--backoff [--max-interval 24h]] [--single-pin]
room-cli loop create --cloud --thread <cloudThreadId> --same-thread --name "..." --prompt "..." (--cron ... | --at ... | --in ...)
room-cli loop list --cloud [--thread <cloudThreadId>] [--active]
```

A loop runs the newest model of its family (Astra, Sol, Opus, Neon) its harness lists, Local or Cloud, so it never needs a model bump: `--model` takes the family name alone (`astra`) or a full ID, and `--pin-model` keeps the exact one (`--no-pin-model` follows again).

One loop can take turns between agents: repeat `--agent provider,model[,level]` (2-8 times) instead of `--provider`/`--model`/`--reasoning`, on `create` or `update`, Local or Cloud. Each run gets the next agent; one that can't run is skipped for the next.

Optional controls (scheduled agent loops, Local and Cloud):
- `--if-changed [branch]` (`--no-if-changed` on `update`): check remote `HEAD` before waking any sandbox or spawning a thread. Skips silently when unchanged; injects new commits in `<git_changes>` when changed. Cloud allows schedules down to every 5 minutes with `--if-changed`.
- `--backoff [--max-interval 24h]` (`--no-backoff` on `update`): after 3 consecutive quiet `done` reports, double the interval up to `max-interval`; resets on `acted`/`needs-you` or manual `run`.
- `--timezone`: leave it out for the user's own loops. They run on the user's time zone and move with it. Name a zone for a loop that must stay there, like a team report. `--timezone mine` makes an old loop follow the user. In a Cloud thread, always name the zone: the default there is UTC.
- `--single-pin` (`--no-single-pin` on `update`): fresh-thread agent loops only (off by default). When a run pins itself, Cloudroom automatically unpins earlier pinned threads from that same loop; old threads stay unarchived in Review.
- `room-cli loop report ... --next 15m|24h`: override only the next run of a scheduled loop, then snap back to its normal cron.

`list --project <id>` also shows that project's Cloud loops; `list --cloud` shows them for every project.

Webhooks (ADR 0262): `--webhook` instead of `--cron`/`--at`/`--in` makes a loop that runs when its secret URL gets a POST, Local or Cloud. Create prints the URL once (the website keeps only its hash); `room-cli loop hook <id>` replaces it. Each run gets the requests that arrived since the last one, batched, inside `<webhook_events>` as data; a script-mode Local loop reads them from the file in `ROOM_LOOP_EVENTS`. Cloud runs start within seconds; this computer checks for Local ones about once a minute, and they wait on the website while it is off. A Local webhook loop an agent creates starts paused, and only a person can turn it on in the Loops panel, since anyone with the URL can prompt an agent on this computer. Cloud webhook loops take no script yet, and `run` doesn't apply: send a POST to test one. Give the user the URL and tell them to keep it secret.

`show`, `update`, `pause`, `resume`, `run`, `hook`, and `delete` take a cloud automation's ID (a UUID) without `--project`. A re-prompt run is a message in its thread; a fresh-thread run is its own thread, which the app shows when it next checks in. A missed run fires once; a run waits until the previous one ends; three failed runs in a row pause it. Inside a Cloud thread, `room-cli loop create` takes no `--cloud` or `--thread`: it reads that thread's project settings, and the loop then belongs to the project.

Jev loops (Cloud, paid plans): a loop that runs no agent. Use one when each item needs only a yes/no, a pick, or a level: sorting an inbox, labeling issues, filtering alerts. Jev is a fast decision model: it answers in under a second for a fraction of a cent, but it cannot write or use tools.

```bash
room-cli loop create --cloud --project <id> --name "..." --cron "<expr>" [--timezone <tz>] --script-file collect.sh --jev questions.json --act-file act.sh [--secrets KEY,...]
```

- `collect.sh` prints the items, one per line, each a small JSON object (`{"id": "1", "title": "..."}`). Print only items not handled yet, and nothing to skip the run. Up to 50 items a run.
- `questions.json` is what Jev answers for each item: `{"is_video_idea": {"type": "noul", "instructions": "Is \`title\` an idea for a video, not a task?"}}`. Types: `noul` (is it true; optional `criteria` `{"true": ..., "false": ...}`), `choice` (`criteria` `{"option": "what it means"}`, 2 to 255, with an `other`), `score` (`criteria` an array of 2 to 10 levels, low to high). One narrow judgment per question; name the item's fields in backticks; write the instructions literally.
- `act.sh` gets a JSON file path as `$1`: `[{"item": {...}, "answers": {"is_video_idea": {"type": "noul", "noul": 0.94}}}]`. A choice answers `choice` and `probabilities`; a score answers `score` (a level number, low is 0) and `probabilities`. Pick thresholds in code and act only when Jev is sure. Each line it prints is saved as an action of the run. Any exit code but 0 fails the run.
- Each script has 60 seconds and the Cloud environment's keys (`--secrets` picks which). A failed run runs both again, so both must be safe to run twice. Test both scripts by hand before creating the loop.

Choosing a mode:

Use `script` when the output is fully determined by code: watchdogs, threshold alerts, health checks, heartbeats, and API pollers with a fixed output shape. Scripts run on the Cloudroom server, with cwd inside the plugin data directory's `scripts/` area. Script automations do not have an environment field and do not accept environment flags.

Design the script to print nothing when there is nothing to report: an exit-0 run with empty stdout/stderr, or a last non-empty line of `{"wakeAgent": false}`, is a quiet tick (scheduled Local script loops skip writing empty checks to SQLite and can run as fast as `--every 5s`). Any other output is captured; non-zero exit or timeout is recorded as a failed run.

Use `agent` when the run needs reasoning: summarize a feed, pick interesting items, draft a human-friendly message, or branch on content.

Creating:

```bash
room-cli loop create --project <id> --name "..." [schedule flags] [mode flags]
```

A scheduled `create --template` starts its first run immediately. It needs a connected agent at the destination. It prefers the template’s agent, then the project default, then a compatible subscription.

For creation flags and mode-specific defaults, read
[references/creation.md](references/creation.md).

Read `references/script-runtime.md` before you use a script file, depend on
injected variables, or diagnose retries, timeouts, restarts, and silent runs.

Managing:

```bash
room-cli loop list --project <id> [--active]   # --active: leave out paused and finished loops
room-cli loop show <loopId> --project <id>
room-cli loop update <loopId> --project <id> [--name <name>] [--priority 1-4] [schedule flags] [agent or script execution flags] (omitted settings are kept)
room-cli loop pause <loopId> --project <id>
room-cli loop resume <loopId> --project <id>   # paused after failures: runs now, and errors with why if it fails again
room-cli loop run <loopId> --project <id> [--idempotency-key <key>]
room-cli loop runs <loopId> --project <id> [--limit <count>] [--output <runId>]
room-cli loop delete <loopId> --project <id> --yes
room-cli loop templates
room-cli loop create --template <id> --project <id> [--local]
room-cli loop settings [--stop-at-limit on|off] [--fallback on|off] [--agent <provider,model[,level]>...]   # at a plan limit, loops run on the first connected, free one of these agents
```

Priority is P1 (essential) to P4 (niche); `--priority` works on `create` and `update`, Local and Cloud, and loops start at P3. A fresh-thread Cloud loop gets only the API keys picked with `--secrets KEY,.env|none|all` (`.env` is the project's .env files): pick only what its prompt and script need. Mac access is separate: off once keys are picked, `--allow-mac` turns it on. Named environments never get it, and a thread can't give a loop keys or Mac access it lacks. A template makes a Cloud loop on paid plans and a Local loop by default on Free (override with `--cloud` or `--local`), and fills in its name, prompt, schedule, agent (the project's default when its own isn't set up), and priority; a schedule or priority of the template's other copies that differs from the template's wins over it, and any flag you pass wins. A Cloud one runs from the project's newest Cloud thread, else a new one. `runs <cloudLoopId>` lists what each Cloud run reported. `settings` reads or sets whether Cloud loops wait at their agent's plan limit, and whether a fresh-thread loop at a Claude or Codex limit runs on the other one with the model of the same level (both on by default).

For partial updates, mode replacement, execution targets, or damaged records,
read [references/updates.md](references/updates.md). Every command supports `--json`.

Review:

The Loops panel's Review tab lists what loops did on their own in the last 7 days: the threads they started (a thread the agent archived is done, one it left open needs the user), script output, and failures. Threads a script starts with `room-cli thread spawn` are linked to its run automatically. A loop's agent should archive its thread when all is fine, and leave it open with a short verdict when the user must act. A loop that reuses one thread (its message isn't the thread's first) never archives that thread: that pauses the loop until the thread is unarchived.

```bash
room-cli loop review [--all] [--json]
room-cli loop review mark <itemId...> [--undo]
```
