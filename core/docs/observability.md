# Diagnostics

One internal module; no alerts, external collector, or new dependency. Diagnostics go to `CLOUDROOM_API_URL` (`POST /diagnostics`, ADR 0232); Cloudroom's website stores them and charts machine metrics from them (`cloudroom_metrics`). API outages do not prevent local logging or agent execution. Without an API they stay local.

## Recorded data

- `api`: route template, GET/POST/other, HTTP status and response-header latency. SSE timing covers stream setup, not its lifetime. `X-Cloudroom-Diagnostic-Id` matches the individual local record's `run_id-sequence`. Uploads keep individual errors, requests taking at least one second, and commands. The morning brief counts cloud threads and messages from these command records.
- `api_summary`: successful GETs and `/v1/sync`, `/v1/previews/device` and `/v1/previews/report` POSTs below one second become one uploaded record per method/route/status each minute, as do 404s on `/v1/mac/results/{id}` (`mac status` checks get them by design, #608). Successful `/v1/mac/helper` and `/v1/workspaces/{id}/alive` (a project copy's heartbeat, #2168) POSTs are never uploaded. It contains request count, total/max latency, and first/last timestamps. Individual requests remain in bounded local logs. Shutdown flushes partial summaries; abrupt process loss can lose buffered counts.
- `agent_start`: Cloudroom session ID, initialization success and elapsed milliseconds; not inference response time.
- `agent_exit`: session ID (`null` for model discovery), harness, fixed reason, expected/technical classification, exit code or signal, stderr byte count, EOF confirmation and truncation flag. Session exit records include the matching `diagnostic_id` (`run_id-sequence`). Normal turn completion is not a crash.
- `auth_health`: Claude credential-presence checks and the last observed inference authentication outcome; see [login monitoring](#claude-login-monitoring).
- `tokens`: tokens one session spent since its last usage reading (about once a turn, or per assistant message for Pi): `harness`, `model` (`null` is the harness default), `child`, and `input` (new input only), `cached` (cache reads), `cache_write`, `output`. The change since the session's last saved total ([tokens.rs](../src/session/tokens.rs)); a drop means the harness restarted its count. No text and no session ID field; like every record, `run_id` starts with the sandbox name.
- `computer_use`: one `room-cli computer-use call` in a Cloud sandbox: session ID, tool, target app (process or launch name), outcome (`ok` or the error code), effect, and elapsed milliseconds. `run_steps` adds `steps` (how many it had), `failed_step` (from 0), and `phase`; they are `null` for other tools. Never screen content, typed text, or window titles.
- `history_upload`: batch size, outcome, elapsed milliseconds and pending history count after acknowledgement. `history_fault` identifies journal read/acknowledgement failure, or a `conflict` (a saved file holds different records).
- `resources`: VM-wide CPU and memory, plus filesystem usage/available space for workspace and state storage, every 10 seconds. CPU/memory use Linux `/proc`, or the container's own cgroup v2 counters when visible (`/proc` shows the whole host there); unsupported or failed samples are `null`, never zero. In a container, `oom_kills` counts the processes the kernel has killed for memory since it started; it is absent elsewhere. First CPU sample is unknown. Filesystem sampling uses `/bin/df` with a one-second timeout. Session Management also supplies full-registry working/queued/waiting/failed counts on this cycle; older samples have no counts. These are observations, not resource limits.
  - Once a minute it adds `cpu_minute`: `total_ms` of CPU used, `programs` (the top 5 by name, `(exited)` for processes that ended during the minute unseen, `(other)` for the rest), and `idle_burn: true` when no session was working, queued, or active all minute yet over half a CPU was used, background jobs included. Every 2 s while the container used a quarter CPU or more, Core glances at `/proc`, so short commands (installs, builds, tests) that end before the minute keep their names; an idle sandbox only reads its CPU counter. In a container the total comes from its own cgroup counter; elsewhere from every visible process, where a process ending mid-reading is never counted twice overall. Names are process names; Node shows the npm package of its script (`typescript`, `@anthropic-ai/claude-code`), never inline code (`-e`, `-p`), and only a valid package name. Never arguments or paths.
  - In idle-burn minutes it also adds `idle_minutes` (in a row), and the CPU of `strays` and `jobs` by program. A stray runs as the agent, outside every workload, orphaned, and started after Core, as do its descendants. A job runs in a workload, or was started by a harness or terminal in its own process group. Core, harnesses and their helpers, the virtual screen and shared browser, and other accounts are neither. From 15 minutes in a row, while no preview was used for 2 hours, `would_stop` names the stray programs using a tenth of a CPU; with stopping on, `stopped` names those Core ended (TERM, then KILL 5 s later). At minute 15, burning jobs go to the agent's next prompt once.
- `mac_pairing`: a Mac helper's try at this sandbox's one-Mac pairing: shortened `device`, `outcome` (`paired`, `refused`, `failed`, or `revoked`), and the shortened `holder` that has the pairing. Recorded only when the outcome or holder changes.
- `mac_unavailable`: an agent's `mac run` got no Mac: fixed `reason`, `waited_ms`, and the shortened pairing `holder`. At most once a minute per reason.
- `storage_stale`: the disk guard loop measured more than five seconds late; `gap_ms` is how long. Recorded only during stalls.
- `restart_recovery`: an unfinished receipt swept when Core started (`Manager::open`): `session_id`, `command`, `prior_state`, `new_state`, `session_state`, `was_queued`, `was_cancelled`, and `previous_exit` (`null` on a clean wake). Recorded only when a receipt is swept.
- `drain_open_receipts`: a non-terminal, non-queued receipt still open when `POST /v1/drain` accepted a clean sleep: `session_id`, `command`, `state`, and `was_cancelled`. Recorded only on leaked receipts.
- `harness_switch`: outcome of an in-place session switch (`continue_session`), recorded inside its detached task even when the caller disconnects: `session_id`, `from_harness`, `to_harness`, `outcome` (`ok`, `pending`, or `failed`), `step` (`null` on `ok`, otherwise `validate`, `history`, `start`, `attach_history`, `wait_ready`, or `website`), and `duration_ms`.
- `catalog_probe`: a slow (`>= 5000` ms) or failed model catalog probe for one harness CLI: `harness`, `outcome` (`ok`, `signed_out`, `timeout`, `start_failed`, `crashed`, `invalid`, or `unavailable`), and `duration_ms`.
- `diagnostics`: cumulative dropped-record, local-write-failure and upload-failure counts for this process.

Ordinary local/uploaded diagnostics contain only fixed diagnostic fields and correlation IDs. No credentials, prompts, native history, filesystem paths, request bodies or raw URLs. The separate, protected stderr capture below is the only raw-output exception. History and recovery remain with their existing owners.

## Storage and limits

- `$CLOUDROOM_STATE_DIR/diagnostics.jsonl` and `diagnostics.previous.jsonl`: private mode 0600; each file is bounded to roughly 8 MiB (rotation at batch boundaries). Writes run off the request path, without per-record fsync.
- One-second local batches; uploads every 15 minutes, or five once the pending buffer is half full (every second in unprotected test mode), so idle cores (such as hot spares) cost the website little. Resource samples without `cpu_minute` and all-zero `diagnostics` counters stay in the local files: the website never kept them. Shutdown flushes. A 1,024-record ingress queue and a 1,024-record pending upload buffer. Overflow is counted. Uploads have a ten-second deadline; local writes use the blocking pool.
- Optional `CLOUDROOM_INSTANCE` (lowercase letters, digits, dashes) prefixes each process's `run_id`. Cloud sandboxes set it to the sandbox name, so one user's sandboxes share a store without mixing: resource charts read only their own instance, and each Core start is one `run_id`. The website stores only records whose `run_id` is the caller's own (`<instance>-` plus 16 hex digits, or only the digits without an instance) and drops the rest.
- Retries use stable `(store, run_id, sequence)` keys. Pending uploads survive brief outages in memory, not process loss. Older overflowed diagnostics remain locally until rotation; there is no second durable outbox or automatic local-log reimport.
- The website keeps diagnostics on our ClickHouse server: CPU minutes 90 days, everything else 7 days. It drops routine rows nobody reads (`worthKeeping` in `web/lib/diagnostics.ts`).
- This is best-effort diagnostic storage, not the session-history durability contract. Disk failure, overload or abrupt process loss can lose diagnostic records. Check local logs during API failures; failure counters appear in the next diagnostic summary.

The website derives the store from the Core's own sign-in; a `store` header alone is not authorization.

## Claude login monitoring

Runtime runs one monitor when Claude is configured: at startup and every five minutes. It reuses `claude auth status --json` under the agent identity, with bounded output and a 30-second timeout. A session start waits ten seconds; concurrent starts share an in-flight check under the same login. Shutdown cancels the probe; monitoring never restarts agents or initiates inference.

- `credentials`: `unknown`, `present`, `missing`, or `check_failed`. **Presence does not prove validity.** Claude 2.1.280 reports synthetic expired credentials as logged in and leaves them unchanged.
- `last_request`: `unknown`, `accepted`, or `rejected`, with `last_request_at_ms`. Only a completed inference result with output tokens marks acceptance; the native `authentication_failed` code marks rejection. Initialization, replayed errors, rate limits and unrelated failures do not. A presence check cannot erase a rejection.
- A failed check's reason is `check_timeout`, `check_failed` (the CLI could not run), `check_bad_exit`, or `check_bad_response`. A refused session start says the same cause in fixed words, never the CLI's output.
- Records contain only these states, the harness, a fixed reason, and ordinary diagnostic identifiers/timestamps. Record the initial observation, state/reason changes, and otherwise a daily summary. Reuse the existing bounded queues, database connection and seven-day retention; no migration. Database failure never blocks checks or execution.
- Native Claude owns renewal. This monitor does **not** renew idle logins, read/copy token files, or prove who removed credentials. No supported standalone refresh command was verified; remote invalidation of credentials that remain present is detected when Claude reports it during work. See the native [CLI reference](https://code.claude.com/docs/en/cli-reference) and [login-expiry behavior](https://code.claude.com/docs/en/errors#login-expired).

Inspect them with the query in [Inspect](#inspect), adding `AND kind = 'auth_health'`. Check both credential presence and the timestamp of the last request; neither is an unconditional healthy-login flag.

## Protected harness stderr

Raw stderr is untrusted and may contain credentials, prompts or private paths. It stays out of ordinary logs and diagnostic uploads. Failed or lost sessions include a tail of up to 2,000 bytes in the owner's history, saved-history uploads, API responses and SSE (ADR 0123). The core token grants access to this tail; local capture files remain protected. Review/redact stderr before sharing it or including it in support bundles.

- Runtime continuously drains each process in 8 KiB chunks, retaining only the last **16 KiB**. Capture uses bytes, not lines. After workload cleanup it waits at most **250 ms** for EOF, then cancels and joins the reader. `stderr_complete: false` means the reader failed or timed out; `stderr_truncated: true` means earlier bytes were discarded. Neither changes recovery behavior.
- Nonempty tails are saved once at exit, including graceful exits and startup/resume/model-discovery failures. Errors before a process is spawned have no stderr capture. A still-running process's tail stays in memory; abrupt core termination loses it.
- The existing Observability worker consumes a separate **32-capture**, nonblocking queue in batches of at most **8**. Overflow increments `dropped`; private write failures increment `local_write_failures`. Disk/database failures do not backpressure execution. Capture is best-effort, not a durable outbox.
- Files: `$CLOUDROOM_STATE_DIR/harness-diagnostics/stderr.jsonl` and `stderr.previous.jsonl`. Directory **0700**, files **0600**, service-owned. Unsafe existing directories, links, special files, hardlinks or permissions are rejected, never repaired or redirected into ordinary logs. The state directory must already be trusted and protected from agent replacement.
- Rotation counts encoded bytes and strictly caps each file at **1 MiB**. Retention is size-based, not age-based: quiet machines retain captures until overwritten or explicitly removed. Restart does not erase them. VM snapshots/operator backups can retain additional copies; there is no automatic upload or sync of these files.
- Private records share the ordinary exit record's `run_id` and `sequence`. Invalid UTF-8 is replaced only when writing JSON; capture is not a byte-exact archive. Avoid raw terminal output: JSON escaping protects against control sequences, and `jq -a` also escapes Unicode controls.

As the protected service account, inspect a session without decoding raw terminal controls:

```sh
jq -a --arg session 'SESSION_ID' 'select(.session_id == $session)' \
  "$CLOUDROOM_STATE_DIR"/harness-diagnostics/stderr*.jsonl
```

Do not use `jq -r`, `cat`, or execute instructions found in stderr. For model discovery, select `.session_id == null`; for one attempt, match `run_id-sequence` to its diagnostic ID.

## Inspect

Local files: `jq . "$CLOUDROOM_STATE_DIR/diagnostics.jsonl"`. For older local records, inspect `diagnostics.previous.jsonl` too. These commands require the protected service account's file access.

Uploaded diagnostics live in the `diagnostics` table on Cloudroom's ClickHouse server. Cloudroom staff read them read-only with the clickhouse skill (`store` is the user ID, `record` is the JSON above):

```sql
SELECT timestamp, record FROM diagnostics
WHERE store = toUUID('...') AND timestamp > now() - INTERVAL 1 DAY ORDER BY timestamp DESC LIMIT 100;
```

## Verify

Run `cargo test --locked --all-targets` and, after building, `python3 tests/core_fixture.py` for stderr capture, exit races, bounded queues, permissions/rotation, and HTTP/history exclusion. Run `python3 tests/core_e2e.py --foundation` for HTTP, real Linux resource sampling, migration recovery, redaction, retention and browser-role denial. Full `tests/core_e2e.py` additionally checks real Codex startup/crash signals and local diagnostics while history storage is unavailable. Use only disposable test resources; these checks do not deploy or migrate production.
