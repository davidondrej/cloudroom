# HTTP API reference

Every Cloudroom feature is available over this API. It is plain HTTP on `127.0.0.1:9840` by default; put an HTTPS proxy in front for remote clients ([setup](setup.md)). The TypeScript client in `integrations/client/client.ts` wraps it.

## Conventions

- **Auth:** send `Authorization: Bearer CLOUDROOM_TOKEN` on every request, including health checks and streams. Anything else returns `401`.
- **Commands are asynchronous.** A `POST` returns `202` with `{session_id, receipt, saving}`. `202` means saved, not finished.
- **Request IDs:** every command carries a `request_id` of 1–64 letters, digits, `_` or `-`. Retrying an ID returns the same receipt and never repeats work. Reusing an ID for different content returns `request_conflict`.
- **Session IDs** are `cr_` plus the start request's ID. `POST /v1/sessions` with `request_id: "demo"` creates `cr_demo`.
- **Receipts** move from `accepted` to `delivered`, then end as `completed`, `interrupted`, `cancelled`, `failed`, `unknown` or `unknown_after_restart`. Uncertain work is never resent.
- **Limits:** JSON bodies up to 64 KiB, prompt text up to 32,768 bytes. Check `GET /v1/capabilities` before using optional features; a missing flag means unsupported.

## Health and discovery

- `GET /v1/health`: service status and disk safety snapshot.
- `GET /v1/ready`: `200` only when storage and the database are usable, otherwise `503`.
- `GET /v1/capabilities`: feature flags, plus each configured harness with its models (`name` when the agent gives one, `hidden` for ones to keep out of pickers), reasoning levels and options. Pass `?models=false` to return flags without probing model catalogs.
- `GET /v1/dashboard`: safe machine and session summaries for dashboards ([dashboard API](dashboard.md)).

## Sessions

- `GET /v1/sessions`: the latest 1,000 sessions, newest activity first, as `{total, sessions}`. Each summary has `session_id`, `harness`, `model`, `provider`, `state`, `workspace`, `parent_session`, `current_request`, `queued`, `last_sequence` and `last_activity_ms`. An archived one has `archived_since`, the record that archived it, while nothing the user did came after: a restore drops it, and so does the first receipt of their work (an `app_` or UUID request: prompt, steer, edit, rewind, resume, compact, clear or goal). None if an older Core's snapshot kept the archive.
- `POST /v1/sessions/{id}/model` saves the model, effort, or both for every later turn. An effort alone needs `set_effort`. `service_tier` alone saves the speed; an older Core answers 422. A harness advertising `idle_set_model` accepts `idle_only: true` and rejects the pick if a turn has started.
- `POST /v1/sessions`: start a session. Body: `request_id`, plus optional `harness` (`codex`, `claude-code`, `pi`, `cursor`, `opencode`, `hermes`, `devin`, `droid`, `kimi`, `openclaw`, `agent-zero`, `omp`, `grok`, `a0lite`), `model`, `reasoning`, `provider` (Pi only), `workspace`, `workspace_name`, `command_guard_enabled` and `system_prompt` (up to 32768 bytes; added to the harness's system prompt, or to each Cursor prompt, and inherited by children). `model` also takes a family name alone (`astra`, `neon`): the newest of it this harness lists here. `follow_model: true` (a loop's run) does the same for a full ID like `gpt-6-astra`; the receipt's `model` is the one started.
  - With `parent_session` and `prompt` (plus optional `harness`, `model`, `reasoning` and `title`), it starts a child thread instead: session `cr_child_{request_id}`, in the parent's folder, with the parent's guard and system prompt. The parent keeps working. Each time a child turn ends, Core queues the parent a `notice_…` prompt with the child's reply, even while no app is connected. The parent records a `child_thread` with the child's `id`, `harness` and `title`. Agents use the same path through `room-cli thread spawn|list|output|tell`. Capability: `child_threads`.
  - Without `--shared-sandbox`, `room-cli thread spawn` records a `child_start` on the caller (`request_id` and the website request) and a worker repeats `POST {api}/child` until the website answers `started` (ADR 20261104-015709). Each answer names the child (`child_start_state`, `child_state`); the started one is recorded as `own_child`, which the app adopts under its parent. A start still pending after 10 minutes tells its parent once, with its last failure, and keeps going (`child_start_state` `slow`, ADR 20261128-121637). A refusal under 500 is final, except a 429 (a Cloud cap or Cloud Credits): a spawn with the same `request_id` asks the website again (#2908). A final one fails the spawn, or the parent gets a notice once the agent already has the child's ID. Network errors and 5xx never end a start (after 30 minutes of them the sandbox may sleep, and its next wake goes on); archiving the session cancels its unsettled starts. Each session keeps the children its starts named (`started`); reports and labeled tells from them go to a session sharing the sandbox that started them, and otherwise to the session the website addresses. The spawn waits up to 75 s for the ID; a repeat with the same `--request-id` never starts twice. Nothing falls back to this sandbox. `room-cli thread fork` records a `fork_request` on the calling thread (`id` `fork_{key}`, `prompt`, optional `provider`, `model`, `reasoning`, `title`) for a Cloud fork (agents can't fork to the Mac), then waits up to 90 s, under Claude Code's 2-minute command limit, for the app's answer on the same children route. There is no fallback: without an answer it fails and nothing runs. `tell`, `stop` and `archive` on a `thr_…` child go to the website's `relay` (`action`, `thread`, `text`, `request_id`), which checks the link, wakes the child's sandbox and calls its `relay`, so they work with the app closed (ADR 0259). `tell` also reaches the caller's parent (`room-cli thread tell --parent TEXT`) and every thread under that parent, labeled `[message from thread:ID]`, as in Local (#177). A child sharing this sandbox sends a `thr_…` tell to the website as this sandbox's thread, with `label: true`, so the website names that thread as the sender. `stop` and `archive` stay downward, and one the app would drop is refused.
  - With `fork: {session, before?, last_turn_id?}` (plus optional `harness`), it starts a side chat: session `cr_{request_id}` on a copy of that Claude Code or Codex session's conversation, in its folder, with its harness, model, guard and system prompt. `before` (Claude Code) cuts before that user-message checkpoint; `last_turn_id` (Codex) cuts after that turn. Without either it copies the whole conversation, so the source must be idle. The source is only read. A side chat may also use its source's child threads. Capability: `side_chat`. With `fresh: true` it copies no conversation: a new agent in that folder, for any harness, even while the source is busy. Capability: `side_chat_fresh`.
  - With `parent_thread` (an app `thr_…` ID), the session is a child whose parent runs in another sandbox. Each time one of its turns ends, Core sends the website's `relay` a `report` (`state`, `error`, `reply`) until it is taken (a 410 drops it for good), and records a `parent_report`. Until then `/v1/drain` refuses with `report_pending`, for up to 30 minutes of failures. Capability: `relay`.
- `POST /v1/sessions/{id}/relay`: the website delivers a message from a related thread in another sandbox. Body: `request_id`, `action` (`tell` with `text`; `report` with `child`, `title`, `state`, `error`, `reply`; `stop`; `archive`). `tell` and `report` steer into the running turn or queue; a `tell` whose `request_id` ends with `_queue` (`room-cli thread tell --mode queue`, which the website passes on only that way) always queues (#1517); a repeated `request_id` does nothing new, a failed steer is queued instead, and an unconfirmed one answers 503 so the website retries. The parent records each child's last known state (`child_state`), which `room-cli thread list` shows next to the website's list of children in their own sandboxes (`GET children`).
  - A parent on the user's computer has no Core to relay to. The website answers a `tell` for it with a 410 ("Not delivered: your parent runs on the user's computer…"), and Core records a `parent_tell` (`text`, `queue`) on the caller instead, only when the caller is the sandbox's own session (not a child started in it, even detached, nor a side chat). The app, following that session, sends it to the parent it knows; it names no thread (#247, #1015).
- `GET /v1/sessions/{id}`: full state, including receipts and the queue.
- `GET /v1/sessions/{id}/requests/{request_id}`: that request's `state` (`cancelled` for a cancelled queued prompt) and `error` (null if unknown), and whether the session is `archived`. Small, unlike the full state.
- `GET /v1/sessions/{id}/workspace`: the session's folder, branch and commit.
- `GET /v1/sessions/{id}/recovery`: whether a stopped session can resume ([lifecycle](session-lifecycle.md)).

Commands, all `POST /v1/sessions/{id}/...` with a `request_id`:

- `prompts`: send a message. Body: `text`, plus optional `content`, `attachments`, `reasoning` and `service_tier` (`default`, `fast`, or Codex's `ultrafast`). Messages sent while busy queue in order.
- `edit`: replace a queued message. Adds `target_request_id` and `expected_revision`.
- `cancel`: remove a queued message (`target_request_id`).
- `reorder`: set the queue order (`order`: request IDs). Unlisted queued messages keep their place after the listed ones.
- `steer`: add guidance to the running turn (`target_request_id`, `text`), where the harness supports it.
- `interrupt`: stop the current turn (`target_request_id`). Queued messages continue.
- `stop` and `resume`: pause and restart the queue. `resume` with `keep_paused: true` restarts a lost agent but keeps the pause ([lifecycle](session-lifecycle.md)).
- `sleep`: release an idle harness process. The next message wakes it.
- `compact`: ask the harness to compact its context.
- `rewind`: go back to an earlier message (`before` or `last_turn_id`), with an optional `replacement` prompt.
- `attachments?request_id=ID&name=NAME&kind=image|file`: upload a raw file body (images up to 10 MiB, files up to 100 MiB).
  With `upload_parts`, add `&offset=N&total=SIZE` to send it in parts of at most 8 MiB (clients use 4 MiB, since some sandbox proxies drop requests over about 8 MB). Earlier parts return `{"received":N}`; the last returns the receipt. Repeated parts are ignored, gaps refused, and unfinished uploads expire after 10 minutes.
- `close`: end the session and keep its history.

`POST /v1/sessions/{id}/secrets/{request}` answers an agent's secret request with the requested values. It takes no `request_id`.

## History and live events

- `GET /v1/sessions/{id}/events?after=N`: up to 256 records after sequence `N`. Page with the last returned `sequence`. The TypeScript client exposes one page through `eventsPage(sessionId, after)`. A null `nextAfter` means the page is empty.
- `GET /v1/sessions/{id}/stream?after=N`: server-sent events named `record`. Each event's `id` is its sequence, so reconnecting with `Last-Event-ID` resumes exactly.

Each record is `{sequence, session_id, kind, data, native?, timestamp_ms?}`. `native` holds the harness's original output line. The database copy leaves it out of `native_record` and Claude records (ADR 0203).

- **Lifecycle:** `receipt`, `state`, `harness`, `workspace`, `native_identity`, `launch_reasoning`, `checkpoint`, `usage`, `usage_limited`, `child`, `child_result`, `child_thread`, `rewind`, `rewind_ready`, `rewind_failed`, `teleport`, `secret_request`, `interaction_cancelled`, `native_history_unavailable`, `prompt_warning` (a selected skill could not load; the prompt still runs), `model_fallback` (Claude's safeguards switched the model that answers).
- **Disk safety:** `storage_warning`, `storage_warning_delivery`, `storage_pause`, `storage_recovered`.
- **Harness output:** `text_delta`, `thinking_delta`, `item_started`, `item_completed`, `tool_delta`, `tool_snapshot`, `native_event` and `native_record`.

Output records are not yet harness-neutral. Kinds are shared, but `data` differs by harness; Codex records also carry the native app-server `method`. Check `session.harness` before parsing `data`.

Session `state` values: `pending`, `starting`, `resuming`, `starting_turn`, `running`, `interrupting`, `closing`, `idle`, `sleeping`, `suspended`, `rewinding`, `closed`, `failed`, `process_lost`, `waiting_for_files`, and `saved_history_only` for history read from the database.

## Accounts

Harness logins run on the VM. Responses report status and sign-in links, never tokens ([harnesses](harnesses.md)).

- Codex: `GET /v1/accounts/codex`; `POST .../login`, `.../import`, `.../switched`, `.../renewed`, `.../cancel`.
- Claude Code: `GET /v1/accounts/claude`; `POST .../{login|cancel|complete|token}`.
- Cursor: `GET /v1/accounts/cursor`; `POST .../{login|cancel|key}`.
- Pi: `GET /v1/accounts/pi`; `POST .../import`, `.../key`, `.../setup`.

## Workspaces, sync, previews and transfers

- `GET /v1/workspaces/{id}`: a cloud folder mapping ([cloud folders](setup.md#cloud-folders)).
- `POST /v1/workspaces/{id}/alive`: the app's project copy heartbeat, which `room-cli files wait` reads (#2168).
- `GET /v1/settings`, `POST /v1/sync`, `GET /v1/sync/{id}`, `GET|PUT /v1/sync/{id}/file`: skills and settings sync ([sync](setup.md#skills-and-login-sync)).
- `/v1/previews...`: open cloud web servers on your laptop's localhost ([previews](previews.md)).
- `GET /v1/terminals/{id}?cols=C&rows=R[&session=S][&since=N][&command=CMD]` with `Upgrade: websocket`: an interactive shell on a PTY, in session `S`'s workspace. Both sides send frames: a kind byte, a big-endian u32 length, then the data. With `Sec-WebSocket-Key`, Core completes an RFC 6455 WebSocket handshake (`Sec-WebSocket-Accept`) and sends each frame in a binary WebSocket message; without it (older apps), frames travel raw after `101`. Core sends `0` output, `1` exit `{"code"}`, `2` hello `{"offset","cwd","shell"}` and `3` ping; the app sends `0` input, `1` resize (cols and rows as u16) and `3` ping. Reconnect with `since` set to the output bytes received; Core replays up to 1 MiB, and a new hello marks skipped output. An unknown ID with `since` above 0 answers `410`: the shell ended when Core restarted. The shell gets the agents' Claude Code, Codex and Cursor logins, read once at start. `DELETE /v1/terminals/{id}` ends the shell and everything it started.
- `POST /v1/teleports`, `POST /v1/teleports/check`, `GET /v1/teleports/{id}`, `POST .../activate`, `.../cancel`, `.../files/{index}`: move a local conversation and its files to the cloud.
- `GET /v1/mac/jobs`, `POST /v1/mac/results/{id}`, `POST /v1/vm/run`: two-way Mac and VM access for a paired Mac.
  `POST /v1/mac/helper` with `{"access","problem","device"}` (older Windows apps add `"unsupported":true`), kept per `device`: the Mac app's view of Mac access, so `mac status` and `mac run` can say why the Mac is unavailable.
  Large Mac output arrives as `part` reports (`offset` in that stream's hex text) before the final `done`.

## Errors

Errors return `{"error": "...", "code": "..."}`. Show `error` to people; branch on `code`.

- `401`: missing or wrong token.
- `404`: unknown session or other resource.
- `409`: rejected. Some codes are temporary: `storage_blocked` (clears once disk space is freed — interactive clients can hold or retry the prompt, while unattended background loops treat it as a user-side pause), `service_stopping`, `model_catalog_unavailable`, and the `*_auth_unavailable` codes.
- `503` with `storage_unavailable`: saving failed. Retry with the same `request_id`.

Codes: `invalid_model`, `invalid_provider`, `invalid_reasoning_effort`, `invalid_service_tier`, `invalid_workspace`, `invalid_attachment`, `attachment_too_large`, `attachment_permission_denied`, `request_conflict`, `harness_not_configured`, `unsupported_command`, `storage_blocked`, `service_stopping`, `model_catalog_unavailable`, `codex_auth_required`, `codex_auth_unavailable`, `codex_auth_busy`, `codex_usage_limit`, `claude_auth_required`, `claude_auth_unavailable`, `cursor_auth_required`, `cursor_auth_unavailable`, `cursor_auth_busy`, `teleport_rejected`, `teleport_cancelled`, `teleport_running`, and `request_rejected` for everything else.
