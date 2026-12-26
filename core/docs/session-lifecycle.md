# Session lifecycle and replay

## Inspect a session's checkout

Authenticated `GET /v1/sessions/{id}/workspace` reads the session's cloud directory and returns `{path, branch, head}`. Detached HEAD has a null branch; an unborn branch has a null head. Both are null when Git metadata is unavailable. Reads never change the checkout or start a harness. Missing session/workspace data or an unreadable directory returns an error.

## Close a session

`POST /v1/sessions/{id}/close` requires the same bearer authentication as other commands:

```json
{"request_id":"close-this-session"}
```

HTTP 202 means the close request is saved locally. Wait for its receipt to become `completed` and the session state to become `closed`. New prompts are rejected once close is accepted. Retrying the same request ID returns its receipt without repeating execution.

Close releases the harness slot and preserves history. Start with a new request ID to create another session; closing never resumes or replaces the old one. A session still initializing returns 409 instead of accepting close prematurely.

Runtime closes Codex's stdin, allowing native cleanup, and continues collecting records until exit. A four-second grace bounds an unresponsive harness; forced or unsuccessful exits produce `unknown`, not a successful close receipt. Protected Linux execution also stops the session's workload cgroup and waits until it has no live descendants. Cleanup failure blocks replacement; it is never treated as a successful close.

Service shutdown signals all harnesses before waiting. Session recording and best-effort diagnostics get a five-second budget. HTTP draining ends after six seconds even if a peer stops reading. Shutdown is distinct from client disconnect, which never stops execution.

## Sleep idle sessions

- After 30 minutes without activity, Core stops the session's harness process and marks it `sleeping`: 10 minutes while other harnesses are loaded in the same Core, 30 seconds for a shared child. History stays on disk. A stop always ends `sleeping`, never `process_lost`: if the harness's last tools outlive the cleanup grace, the next launch or a close ends them first (F#2015). A running turn, queued work, busy child sessions, pending interrupts, or new background processes in its workload keep it awake. Unprotected local runs cannot see background processes.
- `POST /v1/sessions/{id}/sleep` (same body as close) asks for sleep now. It applies once a running turn or interrupt settles. The GUI sends Stop, then Sleep, on Archive. A sleep still pending at a restart completes: the restart stopped the agent.
- The next prompt, Teleport update, `resume` of a paused queue, or `POST /v1/sessions/{id}/wake` (pre-warm on click, without unpausing `queue_paused`) resumes the same native conversation, then delivers any queued work. Compact or rewind on a sleeping session wakes it and returns 409; retry once it is idle.
- Restart relaunches only sessions with queued work or activity in the last 30 minutes. Other resumable sessions stay or become `sleeping`, so a reboot does not refill memory.

## Queued prompts and restart

- A prompt that arrives while a turn is running is saved locally, then acknowledged with an `accepted` receipt. Queued prompts run in acceptance order, one turn at a time. Retrying a request ID returns its receipt; different content for the same ID is rejected.
- Acceptance and queue membership come from one fsynced receipt. Old separate `enqueue` records remain readable without duplicate delivery, including a crash between the old two writes.
- Interrupt stops the current turn only; queued prompts continue afterwards. Close prevents further delivery and marks unrun queued receipts `failed`.
- Normal service shutdown leaves eligible sessions `suspended`. Both normal and abrupt restarts resume the same saved Codex conversation, now or when work arrives (see sleep above). Deliberately closed sessions stay closed; historical `process_lost`/`failed` sessions are not automatically reopened.
- If a pending start's harness is no longer configured, that start and its unrun queued prompts fail with a recorded reason. Other sessions and history remain available. Restore configuration and use a new start request ID; retrying the failed ID does not launch or replay work.
- A harness that fails to launch stays `failed` with its cause and stderr tail; it never ran the prompt. `room-cli thread list|output` show a failed or lost child's cause as `error`.
- An unexpected harness exit gets one recovery attempt after confirmed cleanup. A new user request or completed/interrupted turn permits a later attempt. Failed native resumes become `process_lost`; there is no restart loop or fresh-conversation fallback. Timeouts during native resume preserve unrun queued receipts, including across service restarts; other failures settle them as `failed`.
- New and restored harnesses share a startup queue. At most half the available logical CPUs (minimum one) initialize concurrently; this does not cap running sessions. Startup RPCs allow 120 seconds instead of the ordinary 30-second deadline, and retain storage-pause-aware timing. A normal shutdown while waiting for or performing recovery leaves the saved conversation resumable.
- Unfinished dispatched work becomes `unknown` on shutdown or `unknown_after_restart` on a crash and is never resent. Queued work waits for the native resume handshake, sufficient storage, and a ready harness. This does not promise continuation of an interrupted task or exactly-once external effects.
- A parent hears about each finished child turn, except turns a restart cut off. A child turn whose agent sent nothing in the 10 minutes since it began tells its parent once, as a `tell --parent`; nothing is stopped (ADR 20261128-121637). `POST /v1/sessions/{id}/detach` (empty body) makes a child top-level: its parent hears no more about it. The GUI sends it before new work reaches an unarchived child.
- Before admitting execution, protected Linux startup clears only its validated workload subtree and confirms it is empty. Runtime also confirms each session's descendants have exited before recovery. Saved PIDs or similar command text never authorize killing a process. Unprotected local tests merely wait for an old PID to disappear; uncertainty blocks replacement and provides no descendant-containment guarantee.

## Recovery preflight and explicit retry

Authenticated `GET /v1/sessions/{id}/recovery` is read-only. It returns `status` and `message`: `ready` means a readable saved conversation exists, `empty` means none exists and no turn was dispatched, `missing` means dispatched work has lost its native history, and `unavailable` covers closed/history-only sessions or unsafe/unreadable files. File availability is not proof that the native handshake will succeed.

Check this before deployment for every session expected to resume. Do not silently replace or discard `empty`/`missing` sessions to pass verification.

A failed resume exposes `startup_error` (`startup_timeout`, `empty_session`, `missing_history`, or `resume_failed`). After correcting the cause, `POST /v1/sessions/{id}/resume` with a new `request_id` explicitly restarts a `process_lost` session (a failed startup, or a crash after its one automatic recovery) only after old-process cleanup and a successful history preflight. Its receipt completes after the native handshake. It unpauses the queue unless sent with `keep_paused: true` (capability `resume_keep_paused`), which keeps a Stop's pause so a client can queue and reorder before a plain `resume` releases it; older journal receipts have no flag and still unpause on replay. It never replays completed, failed, or uncertain prompts. Retrying the same request ID does not launch another process. A tell from a thread above it (`thread tell`, or its relay from another sandbox) sends this resume first, once per message and never to a stopped or archived session (#1629). So does a turn report relayed from its own child in another sandbox: a lost parent may wait for nothing else. A tell (not a report) also resumes a session a thread above stopped (`thread stop`, request ID `parent_stop_…` or relayed `relay_…`), so the tell runs; a user's Stop (any other ID), also one after a parent's, stays until the user resumes it. Closed sessions stay closed.

## Storage and replay

- All locally accepted records are fsynced before subscribers are notified. Native turn events own progress; RPC replies acknowledge delivery or rejection.
- Native checkpoints are validated before journal persistence. Malformed native history fails that session without writing invalid checkpoints; source history is retained. Already-corrupt journals require explicit repair, never silent deletion.
- A local journal write that fails before its rename, or whose rename is refused for space (ENOSPC, EDQUOT), changes nothing, so only that write fails, and history uploads retry with backoff. Any other failed rename, or a failed directory sync after one, has an uncertain outcome: it makes readiness and dashboard runtime readiness false and blocks new mutations. Saved history remains readable. Correct the storage problem and restart for validated recovery; never reset the write guard blindly. Managed Cloud restarts such a Core once a disk reading shows more free space than the pause line. A remote database outage alone still permits local buffering.
- Local replay uses a rebuilt, per-session sequence index. It does not scan other sessions.
- `snapshot.json` saves the replayed state at a journal position: after startup, on drain and shutdown, and every 20,000 records. Startup restores it and replays only newer records. A missing, unreadable or older snapshot means a full replay. After editing old records by hand, delete it.
- Saved records can be folded into gzip segments (`<first>-<last>.jsonl.gz`, one record per line, at most 1,024 records and 8 MiB; a bigger record stays a file) and their files deleted: one file per record took ~4.6 KiB of disk each (#280). Reads and replay read old records from the segments. Compaction is off (`COMPACT_HISTORY`) until a release that reads segments has shipped, because older Core can't open a compacted journal.
- New records can also append to framed header+payload CRC32 `.wal` segments (`<first>.wal`, capped at 1,024 records and 8 MiB per segment, one `fdatasync` per drained burst) while keeping old `.record` and `.jsonl.gz` files readable. WAL writes stay off by default (`WRITE_WAL`, overridable with `CLOUDROOM_JOURNAL_WAL=1`) for one release so a rollback to older Core never hits unreadable `.wal` files. Incomplete or zero-filled trailing frames at EOF of the active tail `.wal` above `saved`/`uploading` truncate cleanly on recovery; complete frames with a bad checksum, header/mid-file corruption, or truncation below `saved`/`uploading` fail closed.
- Claude Code's tool-input deltas are not recorded. `item_started` carries the complete input.
- Local and database event pages contain at most 256 records. Continue after the last returned sequence; sequences need not be contiguous within a session.
- Saved-only metadata and the requested latest receipt share one scan over the API's 1,000-record pages, separate from replay pagination (256). A record over 1 MB comes back without its body, in its place.
- A chat that arrives whole (Teleport, Cloud fork) starts at its file's end: Core records only lines written after it, never a line-by-line copy of the old ones.
- New native-event records omit the duplicate `data.value` payload on disk and in saved history. Clients read the original frame in `native`, so reads don't rebuild it either. Old records are unchanged, including during upload retries. No schema migration is needed.
- Saved-only sessions still do not restore running processes or populate the full receipt map.

## Verify

```sh
cargo fmt --check
CARGO_BUILD_JOBS=1 cargo clippy --locked --all-targets -- -D warnings
CARGO_BUILD_JOBS=1 cargo test --locked --all-targets
CARGO_BUILD_JOBS=1 cargo build --locked
python3 tests/core_fixture.py
python3 tests/core_e2e.py --fixture
python3 tests/core_e2e.py
```

The standalone fixtures use no inference or database. `--fixture` adds fake-API (`tests/fake_api.py`) and HTTP lifecycle checks on Linux. The full E2E command uses the configured Codex account and checks actual tool exit before cleanup. Missing resources must fail explicitly; fixtures are not real-inference evidence.
