Schedule flags:

```text
--cron <expr>                  Recurring 5-field cron expression
--timezone <tz>                IANA timezone for --cron. Without it, or with `mine`: the user's, and the loop moves with it
--every <duration>             Local recurring interval (5s-24h, e.g. 5s, 30s, 5m; under 60s requires script mode)
--at <datetime>                One-shot run time, preferably ISO 8601
--in <duration>                One-shot delay, e.g. 5m, 2h, 24h
```

Agent mode flags:

```text
--prompt <prompt>              Prompt to run when due
--provider <id>                Provider ID
--model <model>                Model ID, or its family alone (astra, opus): a loop runs the newest of its family
--pin-model                    Keep the exact model (--no-pin-model follows again)
--fallback off                 At its agent's plan limit, wait for the reset instead of running on a fallback agent
--reasoning <level>            none, low, medium, high, xhigh, ultracode, max, ultra, or persistent
--agent <provider,model[,level]> Repeat 2-8 times: agents that take turns, one per run, in
                               order; one that can't run is skipped. Replaces the three above
--service-tier <tier>          default or fast (update also accepts none to clear)
--permission-mode <mode>       accept-edits, auto, or full
--target-thread <id>           Reuse/re-prompt an existing thread
--environment <id-or-path>     Existing environment ID or unmanaged workspace path (on the thread's host, or --host)
--new-environment <kind>       Create a new environment (worktree)
--base-branch <branch>         Base branch for new managed worktrees
```

When `--permission-mode` is omitted, the plugin chooses Full Access
(`full`) when the provider supports it and otherwise uses Auto
(`auto`).

From a thread below Full Access (Manual or Auto), a loop gets at most
that thread's mode, and a higher `--permission-mode` is refused. A loop
that would default to Manual is refused, since each run would wait for
approvals; pass `--permission-mode accept-edits` only if the user asks.
Such a thread can't make a script loop, or change, run, resume, or get
a webhook URL for a loop broader than itself. Ask the user instead.

Script mode flags:

```text
--script <inline>              Inline script content
--script-file <path>           Copy script content from a file on a host
--host <name-or-id>            Host that owns --script-file (default: thread host or server)
--interpreter <name>           bash, sh, node, or python3
--timeout <duration>           Like 30s or 5m, or plain milliseconds; 1s to 15m, default 2m
--env-json <json>              Script variables as a string-to-string JSON object
```
