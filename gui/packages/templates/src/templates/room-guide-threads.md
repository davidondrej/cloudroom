---
kind: instruction
title: Cloudroom Guide — Threads
summary: Command reference for thread spawning, inspecting, messaging, and lifecycle.
intent: Provide complete thread command documentation for agents.
editingNotes: Keep flags accurate against the CLI implementation. Run the command-output tests after changes.
---
Thread commands

Every command supports --json for machine-readable output.

Spawning:

  room-cli thread spawn --project <id> --prompt "..." [options]

    --prompt <prompt>              Initial prompt (required)
    --title <title>                Thread title
    --project <id>                 Project (required)
    --parent-thread <id>           Parent thread (may be in another project)
    --parent-self                  Parent to the current Local thread (ROOM_THREAD_ID)
    --provider <id>                Provider override
    --model <model>                Model override
    --reasoning-level <level>      Reasoning level: low, medium, high, xhigh, max, ultra, persistent (model-dependent)
    --environment <id-or-path>     Attach to an existing environment (ID or workspace path)
    --new-environment <kind>       Create a fresh personal workspace or managed worktree
    --base-branch <branch>         Exact Git ref for a new managed worktree
                                   (--new-environment worktree only)
    --environment-provider <id>    Run on an environment provider by id (list them with
                                   `room-cli environment providers`). The provider
                                   provisions where the thread runs; its steps show in the
                                   thread's workspace-setup block. Its `requires` names the
                                   facts it consumes: `host` takes --machine (the local
                                   machine by default); `gitCheckout` needs this project's
                                   checkout on that machine to be a Git repository with
                                   commits; `gitRemote` needs a project remote;
                                   `projectless` serves only threads with no project.
    --environment-inputs <json>    JSON value for an --environment-provider that declares
                                   inputs; `room-cli environment providers --json` prints each
                                   provider's inputs as JSON Schema (null when it takes
                                   none). Required when the provider declares inputs,
                                   refused when it does not
    --machine <id-or-name>         Run on a machine; local selects this computer, cloud selects the Rust core (--host is an alias)
    --request-id <id>              Stable creation ID; after an unanswered spawn, re-run with it to get that thread, not a duplicate
    --service-tier <tier>          Service tier: fast, default
    --permission-mode <mode>       Permission mode: accept-edits, auto, or full
    --plan                         Send the prompt as the provider's /plan action (plan first, execute after approval)
    --section <id>                 Create the thread in a section
    --visibility <visibility>      visible or hidden; a child inherits its parent by default
    --send-at <when>               Dispatch the first message at an ISO 8601 timestamp or a duration from now (30s, 10m, 2h, 7d)
    --file <path>                  CLI-local absolute path, file: URL, or uploaded file path
    --image <path>                 CLI-local absolute path, file: URL, or uploaded image path
    --origin-kind <kind>           Create a fork thread
    --source-thread <id>           Source thread for a fork
    --source-seq-end <seq>         Fork after the source turn containing this event sequence

  Cloud requires --provider codex or pi and --model. It uses the project's
  cloud folder and full permissions. Sends queue in the core. Stop pauses the
  queue; sending its first queued message explicitly resumes it. Inspect
  room-cli cloud status --json for core/harness support for steering,
  attachments, compaction, message editing, queue changes, and fast service tier.
  --base-branch BRANCH starts it from that pushed GitHub branch. Native
  environment options, worktrees, scheduling, and forks remain unsupported.
  A Local parent's Cloud child gets its own sandbox and reports back like a Local
  child. It starts from GitHub, so push work it needs first.
  An idle status does not prove a queued message completed; verify its output.

  Execution defaults resolve from explicit flags, live parent execution, and
  remembered project defaults. With no remembered model, cloudroom uses the explicitly
  requested provider or Codex and resolves its provider-reported default model
  on the target machine. The product reasoning and permission defaults are
  medium and full.
  accept-edits uses workspace sandboxing with user-reviewed escalation. auto uses
  the same workspace sandbox with provider-native automatic review. full is the
  explicit sandbox and approval bypass. Plan mode is separate from permissions.
  Subagents inherit the parent's permission mode by default, and the parent's mode is a hard ceiling: a child's requested mode can lower it but never exceed it, so a sandboxed parent cannot spawn a full-access child.
  A machine's permission limit caps it too. A Local spawn warns when either lowers --permission-mode; its --json and thread show --json carry execution (model, reasoningLevel, permissionMode, serviceTier). A scheduled or held spawn (status pending) has no execution yet.
  Parenting is opt-in. Inside a thread, pass --parent-self to parent the new thread to the current thread.
  Hidden threads are for plugin/background workers. They remain addressable by
  ID while staying out of sidebar organization and unread/pending favicon
  attention. Thread lists exclude them unless
  --include-hidden is passed; direct-ID operations remain available.
  A new child thread inherits the visibility of its parent, so the subagents of
  a hidden thread stay hidden too. Pass --visibility to override the inherited
  value. A child reports its turns and blockers to its parent thread, except a
  hidden child of a visible Local parent: it reports only blockers, so read its
  result with room-cli thread output <id>. A Cloud parent hears every turn.
  Source-derived forks stay silent.
  A machine selector accepts an exact ID or an unambiguous name. It works with
  an unmanaged --environment path, --new-environment worktree, or the personal
  workspace. It cannot be combined with an existing environment ID because that
  environment already selects its machine. Without the flag, local/primary
  machine resolution is unchanged.
  Omit --base-branch for Cloudroom's default. Explicit values are exact; use
  origin/<branch> for a remote ref.
  Before selecting a provider, run `room-cli environment providers --project <id>
  --machine <id-or-name>` to see whether it is available, needs setup, or is
  unavailable and why. The first-party providers are Project checkout,
  Worktree, and Personal workspace.

Switching agents:
  Pick another provider's model in the follow-up picker to switch the thread
  in place (ADR 0211). The next turn starts a fresh session of the new agent
  with the conversation so far as hidden context; the prompt cache starts over.
  In Cloud, any model change works this way. CLI callers use
  room-cli thread update THREAD --provider PROVIDER --model MODEL.
  When a plan limit stops a turn, the error offers "Continue with <agent>":
  it switches the same way and the new agent picks up at once (--resend).
  A resend whose turn doesn't start fails; --json's "resend" says started,
  starting (not confirmed yet), or queued.

Forking:

  room-cli thread fork <source-thread-id> [options]

    --prompt <prompt>              Optional first prompt; omit for an idle fork
    --source-seq-end <seq>         Fork after the source turn containing this event sequence (tip by default)
    --machine <target>             local or cloud; default: the source's side (Local with environment flags)
    --environment <id-or-path>     Existing environment ID or unmanaged workspace path
    --new-environment <kind>       Create a fresh personal workspace or managed worktree
    --base-branch <branch>         Exact Git ref for a new worktree; omit for the project default
    --title <title>                Thread title
    --permission-mode <mode>       Inherit source by default; accepts accept-edits, auto, full
    --visibility <visibility>      visible (default) or hidden
    --agent-context-seed <text>    Persist agent-only context without a first run
    --file <path>                  CLI-local absolute path, file: URL, or uploaded file path
    --image <path>                 CLI-local absolute path, file: URL, or uploaded image path

  Forks clone the source provider session on the same side (or the other with
  --machine; Claude Code and Codex) and inherit the
  source conversation in their timeline. --source-seq-end anchors the fork on
  the completed source turn that contains that sequence: the clone and the
  inherited timeline both end with that turn (an anchor on a user message
  branches before it, like editing it). Without it a fork clones the session
  tip and inherits every completed turn. Providers that can only clone a whole
  session accept an anchor only on the source's latest turn. A fork reuses the
  source environment by default. Use --new-environment personal for a fresh
  personal workspace or --new-environment worktree for a fresh worktree on the
  source machine; --environment can select another environment or unmanaged
  path on that machine. Another native machine is rejected because the source
  provider session lives on its original machine; --machine local|cloud copies
  it across instead. Omit --prompt to create an
  idle fork. To fork into another harness, Local or Cloud, use thread spawn
  with --origin-kind fork --source-thread ID --provider P --model M: the fork
  gets the conversation as hidden text instead of a native clone.

Editing a sent message:

  room-cli thread edit-message <id> --message "Replacement text"
    --self                              Target the current thread (ROOM_THREAD_ID)
    --expected-request-sequence <seq>   Select the message and reject a stale target

  Without --expected-request-sequence, the latest eligible message is edited.
  Codex, Claude Code, and Pi threads are supported. The original conversation
  remains unchanged until the provider prepares the replacement history.
  Failed and incomplete turns are eligible. If the thread is running,
  submission stops the current turn and waits for it to settle. It then
  replaces the selected turn and every later turn while retaining workspace
  changes. From an agent thread, the command carries `ROOM_THREAD_ID` so the
  replacement runs under agent permission policy.

Listing:

  room-cli thread list                           List open (unarchived) threads, most recently updated first
    --project <id>                         Filter by project
    --status <status>                      Filter by status: pending, idle, starting, active, stopping, error
    --provider <id>                        Filter by provider, such as claude-code
    --machine <local|cloud>                Filter by where threads run
    --pinned                               Show only pinned threads
    --sort <updated|created>               Newest first by last update (default) or creation
    --limit <count>                        Maximum threads to print
    --all                                  Print every thread, not just 50 (1000 for --json)
    --fields <keys>                        Print only these comma-separated JSON keys, one thread per line
    --environment <id>                     Filter by environment
    --parent-thread <id>                   Filter by parent thread
    --source-thread <id>                   Show threads forked from this thread, hidden side chats included
    --archived                             Show only archived threads
    --include-archived                     Include archived threads with open ones
    --section <id>                         Filter by section
    --unsectioned                          Show only threads outside sections
    --include-hidden                       Include hidden threads

  The table prints ID, Title, Project, Status, Updated (time since the
  last change), Activity (time since the last event), and Model (the model
  and effort of the next turn, else the last one; JSON keys `model` and
  `reasoningLevel`). Title uses the thread title, then the fallback title from
  the first prompt, then "-". Long titles are cut at 60 characters. Project
  shows the project name; the personal project shows "-".
  An archived thread is never open, whatever its status says.

  The table shows the first 50 threads and --json shows the first 1000; both
  say when more exist (pass --limit or --all to change). Filter first, then
  read the table. --json prints full records, about 1.5 KB per thread: pipe it
  to a script, don't read it. To read JSON, pick keys:
  `room-cli thread list --status active --fields id,title,status`.

  room-cli thread search <query> [--limit <1-50>]
                                             Search threads and messages
  room-cli thread history <id>                   List prompt history

  room-cli thread count                          Count threads without listing them
    --status <status>                      Count threads in this status: pending, idle, starting, active, stopping, error
    --host <id>                            Count threads whose environment is on this machine
    --provider <id>                        Count threads running on this provider
    --project <id>                         Count threads in this project
    --parent <id|none|any>                 Count one thread's children, 'none' for threads with no parent, or 'any' for every child thread
    --archived                             Count archived threads only
    --by <dimension>                       Group the count by host, provider, or project

  Counting happens in the database, so use it instead of listing threads and
  counting rows: `room-cli thread list` pages a bounded window and would miscount.
  Deleted and hidden threads are excluded, and archived ones too unless
  --archived. Without --by the command prints one number; with --by it prints
  a count per group (threads with no host/provider/project group under "-")
  followed by the total.

Sections:

  room-cli thread section list
  room-cli thread section create <name>
  room-cli thread section rename <id> <name>
  room-cli thread section delete <id> [--yes]

Inspecting:

  room-cli thread context [id]                   Show recorded context usage and available breakdown (--self, --json)
  room-cli thread show [id]                      Show thread details and pull request status
    --self                                 Target current thread
    --request-id <id> --project <id>       Instead of a thread: what a spawn with this request ID made
                                           (created, creating, deleted, or none), without spawning
    --work-status                          Include git working-tree status
    --git-diff                             Include git diff
    --no-pr                                Skip the GitHub pull request lookup
    --credits                              Include Cloud Credits, last 7 days (one website read)
    --diff-target <type>                   Diff scope: uncommitted, branch_committed, all, commit
    --diff-sha <sha>                       Commit SHA (for --diff-target commit)
    --diff-merge-base <branch>             Override merge-base branch for diff

  Shows pull request status for the attached environment branch when available.

  room-cli usage [thread-id]                     Show account Cloud Credits (--days, --threads, or one thread's 7-day hours; --json)

  Cloud Credits terms:
  - Idle burn (`room-cli usage`; per thread in `usage --threads --json`): estimated
    sandbox CPU credits spent while no agent turn was working (leftover background
    jobs, strays, or services); already included in sandbox totals, not added on top.
  - No command running (`room-cli thread show --credits`): credits from CPU minutes
    that did not overlap any recorded shell command span (agent thinking, non-shell
    tools, or background jobs running after their turn ended).

  room-cli thread log [id]                       Show thread event log
    --self                                 Target current thread
    --format <format>                      Output format: json, minimal, verbose
    --limit <count>                        Max entries: events for json (oldest first, default 100);
                                           user-message turns for minimal/verbose (newest first, default 20, max 100)
    --after-seq <seq>                      Paginate after sequence number (json only)
    --all                                  Print the whole thread, paging through every entry

  Human formats end with a notice when older history was omitted; --json warns
  on stderr when more events exist beyond the printed page. Human-format --all
  walks a consistent history snapshot and joins paginated group contents.
  Appends stay outside that walk; rerun the command if a history edit invalidates it.

  room-cli thread output [id]                    Get the final output of a thread
    --self                                 Target current thread

  room-cli thread wait <id>                      Wait for a thread status or event (defaults to --status idle)
    --status <status>                      Wait for this status
    --event <type>                         Wait for this event type
    --timeout <seconds>                    Timeout in seconds (default: 1200 / 20 min)
    --poll-interval <ms>                   Polling interval in milliseconds
  room-cli thread wait [id] --children           Wait until every open child of the thread (default: this one)
                                         is done, failed, or needs input; prints one line per child.
                                         Times out after 9 minutes (exit 2): run it again to keep waiting

Opening threads and files in the app:

  In chat, reference a thread as @thread:thr_abc123, substituting its actual ID.
  Cloudroom renders the correct project-aware link; do not construct thread URLs manually.

  room-cli thread open <path>                    Open a file in the current Cloudroom thread panel
  room-cli thread open <thread-id> [path]        Open a thread, optionally with a panel file
    --line <number>                        Line number to focus
    --split <placement>                    right, down, left, top, or replace
  room-cli thread pane <action> [thread-id]      Maximize, restore, toggle, spotlight, or clear spotlight

  Inside a Cloudroom thread, ROOM_THREAD_ID selects the current thread automatically and
  the thread ID argument is omitted for file-only opens. Pass an explicit thread
  ID with --split to open another thread. Outside a Cloudroom thread, pass the thread ID
  as the first argument. A thread already open in a pane is focused instead of
  duplicated. Edge placement creates panes through the eighth pane; at eight
  panes, it replaces the focused pane.
  Pane actions broadcast to connected Cloudroom app windows and affect the matching
  already-open pane without changing its split tree. Spotlight focuses that
  pane and dims the others; clear-spotlight focuses it and removes split dimming.
  Paths can be thread-relative workspace paths, or absolute paths inside the
  target thread workspace. Absolute paths under ROOM_THREAD_STORAGE open as
  thread-storage files for the current thread. Use this for Markdown or HTML
  artifacts you create for the user so they open in the Cloudroom IDE.

Messaging:

  room-cli thread chat <id>                      Chat with a Local or Cloud thread in this terminal
    Shows the latest turn, then new output as it settles. Enter sends a message
    like tell. /approve or /deny answers a pending approval, /stop stops the
    agent, /exit or Ctrl+C leaves. Inside Herdr (HERDR_ENV=1) it reports
    idle, working, or blocked to the pane and registers itself as the resume command.

  room-cli thread tell <id> [message]            Send a follow-up message
    --parent                               Send to this thread's saved parent instead of <id>: tell --parent TEXT
    --message-file <path>                  Read the message from a UTF-8 file, or - for stdin; use it for long messages
    --mode <mode>                          Message mode: steer, queue, or auto; default: Local steer, Cloud queue
    --model <model>                        Model override for this turn
    --reasoning-level <level>              Reasoning level override
    --plan                                 Send the message as the provider's /plan action
    --send-at <when>                       Dispatch at an ISO 8601 timestamp or a duration from now (30s, 10m, 2h, 7d)
    --file <path>                          CLI-local absolute path, file: URL, or uploaded file path
    --image <path>                         CLI-local absolute path, file: URL, or uploaded image path
    --request-id <id>                      Cloud only: resend an unconfirmed message with the request ID it printed, so it isn't added twice

  Tell queues Cloud messages automatically. For Local threads it steers into the active
  turn. Use --mode queue for non-urgent follow-ups that can wait until the agent
  is free; --mode auto steers a live turn and starts a new one on an idle
  thread. A target that is awaiting user interaction (an open question or
  approval) cannot take a prompt; tell then adds the message to the thread's
  queue and dispatches it once the interaction settles. That outcome is not a
  failure, so do not resend. If a Stop cancels the interaction, the message
  stays paused like the rest of the queue; send it with `queue send`. `--json` reports `delivery` as `sent` or `queued`,
  and a queued answer carries the complete row as `queuedMessage`, including
  its `id`, `waitingOn`, and `sendAt`. A deferred message waits for a thread
  that failed while it was deferred, and delivers when the thread is retried.
  A follow-up carries a thread's first prompt only if setup failed before the
  workspace was ready and the thread wasn't stopped. `room-cli thread retry`
  re-sends the most recent failed message (the original only if it never
  reached the agent); it is for Local threads only. After Stop, or when
  unsure, re-send the task yourself; a carried first prompt is labeled for the
  agent, so a duplicate is harmless.

  --plan sends the same structured /plan command the composer's plan action
  sends, so the agent proposes a plan for approval before executing (Claude
  Code and Codex threads). Plain "/plan ..." text is not recognized; it reaches
  the provider as literal text. Approve or deny the proposed plan with
  `room-cli thread interactions`; `room-cli thread cancel-plan` leaves Plan mode early.
  Codex stays in Plan mode across messages, even after a Stop, until
  `room-cli thread cancel-plan` (Exit plan mode); then send a normal message to
  approve and implement.
  SDK callers build the same input with
  `createBuiltinPlanCommandTextInput(text)` from `@cloudroom/sdk` and pass it as
  `input` to `threads.spawn` or `threads.send`.

  room-cli thread stop [id]                      Stop work and release the agent runtime
  room-cli thread compact [id]                   Compact context now, or once the running turn ends
    --then <text>                                Follow-up message after compaction (default: keep going)
    --no-then                                    Send no follow-up
  room-cli thread clear [id]                     Clear model context for an idle or failed thread
  room-cli thread cancel-plan [id]               Exit the provider's active Plan mode
  room-cli thread clear-goal [id]                Clear the provider's Goal
  room-cli thread pause-goal [id]                Pause the active Goal
  room-cli thread resume-goal [id]               Resume a paused or blocked Goal
  room-cli thread set-goal <objective> [id]      Start a Goal or replace its objective
                                                 (Goal commands: Codex threads only)
    --self                                 Target current thread

  `thread compact` sends the same structured /compact turn as the composer. On a
  busy thread it waits for the turn to end, so an agent can compact itself with
  `--self` and then end its turn. The follow-up runs next, starting with whether
  compaction worked; a stop drops it.
  `thread clear` keeps the Cloudroom thread, workspace, durable event history, and
  sticky execution settings. Its active timeline starts at one visible
  `Context cleared` boundary, and its next prompt starts a fresh provider
  conversation in the same thread.

Ownership:

  room-cli thread update [id]                    Update thread metadata
    --self                                 Target current thread
    --title <title>                        Set title
    --parent-thread <id>                   Assign to a parent thread
    --clear-parent-thread                  Remove parent assignment
    --section <id>                         Move into a section
    --clear-section                        Remove section assignment
    --provider <id>                        Switch to another agent in place (needs --model)
    --model <model>                        Set the sticky model for the next and later turns
    --reasoning-level <level>              Set the sticky reasoning level (provider-dependent)
    --visibility <visibility>              Set visible or hidden
    --resend                               With --provider: the new agent continues right away

  Clearing a parent inherits the former parent's section unless --section or
  --clear-section is also supplied. Children released by environment archiving
  also inherit their former parent's section. Parent changes and unarchive run
  from the desktop app or a Local thread; a Cloud thread's room-cli has neither.

  Cloudroom validates model and reasoning updates against the provider's current
  model catalog, applies them on the next turn, and keeps using them until
  changed. --provider, or any model change in Cloud, switches the thread in place:
  the next turn starts a fresh session with the conversation so far.

  room-cli thread move [id] --project <id-or-name>
    --self                                 Target current thread

  Moves a Local or Cloud thread to another project. It keeps its ID and chat;
  its next turn starts a fresh session in that project's folder (on the same
  computer, or in the same sandbox) with the conversation so far. The old folder
  stays as it is. A running thread moves when its current turn ends.

  room-cli thread read [id]                      Mark read
  room-cli thread unread [id]                    Mark unread
  room-cli thread reorder-pinned <id> [--after <id>] [--before <id>]

Interactions:

  room-cli thread interactions list [id]         List a thread's pending and past interactions
  room-cli thread interactions show <interaction-id> [id]
                                           Show one interaction (approval details, questions, or a plugin form's data)
  room-cli thread interactions approve <interaction-id> [id]
                                           Allow a command, file-change, plan, or tool-use approval
  room-cli thread interactions deny <interaction-id> [id]
                                           Deny an approval
  room-cli thread interactions grant <interaction-id> [id] [--scope turn|session]
                                           Grant a permission interaction (default: session if offered, else turn)
  room-cli thread interactions answer <interaction-id> [id] --choice <questionId=value> --text <questionId=text>
                                           Answer a provider's user question
  room-cli thread interactions respond <interaction-id> [id] --value '<json>'
                                           Answer a plugin form: a plugin's own request, or a request the agent raised through a provider (kind `<pluginId>/<name>`)
    --self                                 Target current thread (every subcommand)
    --json                                 Machine-readable output (every subcommand)

  `show` prints a plugin form's `Data` so you can shape the `--value` JSON.
  A provider's plugin-defined request cannot be cancelled; stop the thread to
  back out of it.

Queued messages:

  room-cli thread queue list [<thread-id>] [--wait-holder plugin:<plugin-id>]
  room-cli thread queue create <thread-id> <message> [--hard]
  room-cli thread queue update <thread-id> <message-id> <message> [--file <path>] [--image <path>]
  room-cli thread queue send <thread-id> <message-id> [--mode auto|steer]
  room-cli thread queue reorder <thread-id> <message-id> [--after <id>] [--before <id>]
  room-cli thread queue delete <thread-id> <message-id>

  On Local and Cloud threads, `--hard` waits for child threads and their completion messages.
  The `Sender` column identifies agent threads and system notices; user messages
  leave it blank. The SDK and `--json` include `initiator` and `senderThreadId`.

  A queued message is one that could not dispatch yet. Every one carries a
  typed reason in its `Waiting on` column: waiting for the current turn to
  finish, for the workspace, for a pending interaction, for a clock (`Send at`),
  or for a plugin that has queued it. After a Stop, rows the Stop paused show
  `paused by Stop` (`pausedByStop` in JSON) until you `queue send` one or a new
  message starts a turn. `queue list` with no thread id lists every
  queued row in the workspace; `--wait-holder plugin:<plugin-id>` narrows it to
  the rows one plugin is holding.

  `queue send` dispatches a row now, bypassing every plugin wait and its own
  schedule — the invariants (a running turn, an unfinished workspace, an
  unanswered interaction) still apply, and a message that hits one simply queues
  again. `--mode steer` uses those same send-now bypasses and re-attempts the row
  as a steer; it does not bypass the invariants, so a provisioning row remains
  queued until the workspace is ready.
  `queue delete` discards it instead. Both are always permitted.

  --send-at takes an ISO 8601 timestamp (2026-08-25T09:00, local without an
  offset) or a duration from now (30s, 10m, 2h, 7d). A time that has already
  passed is rejected, as is a bare date, which has no time of day. Several
  queued rows on one thread are normal: two scheduled sends coexist.

Persisted panel tabs:

  room-cli thread tabs show <thread-id>
  room-cli thread tabs set <thread-id> --expected-revision <n> --tabs-json '<json>'

Lifecycle:

  room-cli thread retry [id]                     Retry a Local thread's failed turn
    --self                                 Target current thread
    --turn <requestId>                     Retry this turn request id specifically; fails when it is not the thread's failed turn
    --send-at <when>                       Dispatch at an ISO 8601 timestamp or a duration from now (30s, 10m, 2h, 7d)
    --reason <text>                        Why it is being retried, shown on the queued row
    --fresh-session                        Run it in a new session that keeps the transcript but drops earlier tool output

  Retry re-submits the failed turn by reference: no duplicated user message in
  the timeline, and an attempt number that increments (2 is the first retry).
  What the provider is sent follows its own acceptance record — an input it
  never accepted is re-sent verbatim, while an accepted turn (already in the
  provider's conversation) is continued with a nudge rather than asked twice.
  With no --turn it retries the most recent turn, the
  one whose failure put the thread in error; --turn asserts which turn you mean
  and fails when the thread has moved on or was stopped since that turn failed
  (until the server restarts), as does retrying a thread that has not
  failed or a turn that already has a retry queued. Without --send-at the retry
  is attempted now, and may still queue behind a busy thread or a plugin.
  --fresh-session recovers a Local Codex thread whose latest failure is a lost
  session (`no rollout found for thread id`), like the app's "Start fresh with
  the history": the new session gets the transcript, not earlier tool output.
  The server refuses it for any other thread or failure. It runs now, so it
  can't be combined with --send-at; its reason defaults to "Start fresh".
  Local threads only. On a Cloud thread, retry a rejected start with
  `room-cli cloud retry-start <id>`; otherwise check `thread show` and
  `thread output` first, and send a follow-up only if work is really unfinished.

  room-cli thread archive [ids...]               Archive a thread (and children/hidden forks), or several at once
    --self                                 Archive current thread

  `thread stop` preserves the thread history, metadata, environment, and future
  resume behavior. It stops active work and releases an idle agent runtime.
  The command succeeds when no runtime is loaded. Archive a finished hidden
  worker first, then stop it to release memory promptly. A stop that only
  releases an idle runtime adds no interruption: it leaves the timeline and any
  pending interaction of that thread untouched. It also cancels the thread's
  pending automatic retries and says so.

  room-cli thread unarchive [id]                 Unarchive a thread
    --self                                 Unarchive current thread
    --keep-parent                          Stay under the parent, even an archived one
    --with-children                        Also unarchive the threads archived with it

  room-cli thread delete <id>                    Delete permanently
    --yes                                  Skip confirmation

  Deleting a thread removes its record immediately, but provider-owned
  environment cleanup is asynchronous. Use `room-cli environment show <id>` to
  inspect teardown until the lifecycle reaches destroyed.

Read-only commands require a thread ID or --self where supported.
Mutating thread lifecycle and messaging commands require an explicit ID or --self.

`room-cli thread context [id]` reads the latest stored context measurement without
starting a provider request. Use `--self` for the current thread and `--json` for
`{ usage: ... }` (`null` when unavailable). Claude Code refreshes the estimated
breakdown after turns and compaction when its SDK supports context inspection.
A later aggregate-only measurement replaces any older breakdown. Other providers
continue to expose their available totals.
