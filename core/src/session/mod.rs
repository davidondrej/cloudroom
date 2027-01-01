mod children;
pub use children::{ForkFrom, ForkOptions, Spawn};
mod outbox;
pub mod teleport;
pub use outbox::Journal;
mod accounts;
pub mod automation;
mod catalog;
mod coalesce;
pub mod director;
mod guard;
pub(crate) mod history;
pub mod info;
pub(crate) mod prompt;
pub(crate) mod relay;
pub mod report;
mod sleep;
pub mod snippets;
mod state;
mod tokens;
pub use state::SessionState;
pub(crate) use tokens::Tokens;
pub mod thread;

use crate::{
    config::Config,
    observability::{Observability, Signal, elapsed_ms, metrics::AgentCounts, now_ms},
    runtime,
    workspace::storage::{Guard, Level, Snapshot},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Semaphore, mpsc, watch};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Record {
    pub sequence: u64,
    pub session_id: String,
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp_ms: Option<u64>,
    pub data: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native: Option<String>,
}

/// Apps refuse a stream frame over 16 MiB, and the stream resends the same record forever (#581).
const MAX_CLIENT_RECORD: usize = 8 << 20;

impl Record {
    // Preserve the existing wire format without storing params twice alongside the native frame.
    fn for_client(mut self) -> Result<Self> {
        runtime::for_client(&mut self.data, self.native.as_deref())?;
        let bytes = serde_json::to_vec(&self).map_err(io::Error::other)?.len();
        if bytes > MAX_CLIENT_RECORD {
            // The record keeps its place and drops its body. A kind apps don't know, so none parses the missing body.
            self.kind = "oversized".into();
            self.data = json!({ "oversized_bytes": bytes });
            self.native = None;
        }
        Ok(self)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Receipt {
    pub request_id: String,
    pub command: String,
    pub input: Value,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<crate::workspace::Workspace>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

/// A start's provider, command guard, co-author stripping, Codex context window, system prompt, parent thread in
/// another sandbox, and the app's thread and project IDs.
type StartOptions = (
    Option<String>,
    Option<bool>,
    Option<bool>,
    Option<u64>,
    Option<String>,
    Option<String>,
    (Option<String>, Option<String>),
);

/// A child start the website drives (ADR 20261104-015709): the request it
/// repeats until the child's first prompt is in, the child's thread ID once known, and how it ended.
#[derive(Default, Clone, Serialize, Deserialize)]
pub struct ChildStart {
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub body: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child: Option<String>,
    #[serde(default)]
    pub done: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Refused only for now (HTTP 429: a Cloud cap or Cloud Credits): a same-ID spawn asks the website again (#2908).
    #[serde(default)]
    pub again: bool,
    /// How often a same-ID spawn reopened it, so each try's refusal is a notice of its own (#2908).
    #[serde(default)]
    pub reopened: u32,
    /// Its refusal is still what the parent last heard of its child, so a reopen undoes that (#2908).
    #[serde(default)]
    pub shown: bool,
    #[serde(default)]
    pub at_ms: u64,
    /// Its parent heard that it hasn't started after 10 minutes (ADR 20261128-121637).
    #[serde(default)]
    pub slow: bool,
    /// Optional Burn Coach note from the website when the parent family is running hot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub burn_warning: Option<String>,
}

#[derive(Default, Clone, Serialize, Deserialize)]
pub struct Session {
    pub session_id: String,
    #[serde(default)]
    pub teleport_output: bool,
    pub harness: runtime::Kind,
    pub capabilities: Value,
    pub native_cursor: Value,
    pub provider: Option<String>,
    pub native_id: Option<String>,
    pub native_path: Option<std::path::PathBuf>,
    pub native_offset: u64,
    pub state: SessionState,
    pub current_request: Option<String>,
    pub current_turn: Option<String>,
    pub startup_error: Option<String>,
    /// The detailed reason recorded with `startup_error`, shown to users verbatim.
    pub startup_reason: Option<String>,
    // Why the session failed or lost its process, with harness stderr, for `thread output`.
    #[serde(skip)]
    failure: Option<String>,
    /// The agent loss an automatic recovery resumes from, named again if that resume fails (#2360).
    #[serde(skip)]
    crash: Option<String>,
    #[serde(skip)]
    has_dispatched: bool,
    /// Set by `POST /v1/sessions/{id}/clear` or `"session_reset"`; the next wake starts a fresh native harness session.
    #[serde(skip)]
    fresh_context: bool,
    /// True while a poisoned Antigravity session is writing its text-only handoff before resetting.
    #[serde(skip)]
    recovering_media: bool,
    /// Its first prompt: before any turn ran, Stop ends it and a reorder keeps it first (#2628).
    #[serde(skip)]
    first_prompt: Option<String>,
    pub last_sequence: u64,
    pub receipts: BTreeMap<String, Receipt>,
    // Ordered prompts accepted while busy, delivered one turn at a time.
    pub queue: Vec<String>,
    /// One waiter per idle thread. The queue itself is replayed from the journal.
    #[serde(skip)]
    checking_children: bool,
    #[serde(default)]
    pub prompts: BTreeMap<String, prompt::PromptState>,
    pub storage_paused: bool,
    pub queue_paused: bool,
    /// The pause is a thread above's Stop (`thread stop`, relayed or not), never the user's: that thread's next
    /// `tell` lifts it. A user's Stop while paused makes it the user's until a resume.
    #[serde(default)]
    pub agent_paused: bool,
    /// The pause is Core's own (`LOGIN_PAUSE`): Codex can't renew its login, so what waits would fail one by one. A new
    /// login lifts it (`continue_rejected`); a message sent meanwhile lifts it too and tries again.
    #[serde(default)]
    pub login_paused: bool,
    #[serde(default)]
    pub compacting: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compact_request: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint: Option<Value>,
    pub rewind_request: Option<String>,
    pub parent_session: Option<String>,
    // The parent an older Core's archive detached this working child from: archiving that parent again archives it (#4451).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kept_from: Option<String>,
    // Archived by `room-cli thread archive`; `thread list` hides it unless asked.
    #[serde(default)]
    pub archived: bool,
    // The record that archived it, while nothing the user did came after: the session list says the archive is the
    // user's latest word, so an app can close its row (#4560). None after a restore or the user's work, and for an
    // archive an older Core's snapshot kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_since: Option<u64>,
    // Pinned by `room-cli thread pin` or `thread spawn --pin`; lets late-joining apps pin a shared child once.
    #[serde(default)]
    pub pinned: bool,
    // `title` and `pin` records this Core read, so a website answer asked for meanwhile reads as older (children.rs
    // `labelled`).
    #[serde(skip)]
    pub titles: u64,
    #[serde(skip)]
    pub pins: u64,
    // The turn this thread archived itself in: archived, it still reports that one (relay.rs).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_turn: Option<String>,
    // Turns already reported to the parent in another sandbox (relay.rs).
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub reported: std::collections::BTreeSet<String>,
    // When the newest turn the phone heard of, or skipped, ended (relay.rs `next_push`).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub pushed_until: u64,
    // The reply its parent last got from it, as a key (children.rs `told`, #1395); none after a failure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub told_reply: Option<String>,
    // What this parent last heard of each child in its own sandbox, by thread ID (relay.rs).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub child_states: BTreeMap<String, String>,
    // A remote child's status can land before its completion message enters this queue: each such report, by
    // request ID, with when its status landed. One that never arrives stops counting after `NOTICE_MS` (children.rs).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pending_notices: BTreeMap<String, u64>,
    // The reports an archived child could still send, by thread ID: its turns not reported yet when it took this
    // parent's archive (relay.rs, #1000).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub late_reports: BTreeMap<String, std::collections::BTreeSet<String>>,
    // When this parent archived each of them, while it still knows them as archived (relay.rs, #1430).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub child_archived_at: BTreeMap<String, u64>,
    // Children this session asked the website to start in sandboxes of their own, by request ID (relay.rs).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub child_starts: BTreeMap<String, ChildStart>,
    // The children those starts named, by thread ID: their reports and messages come to this session (relay.rs).
    // Never trimmed, since a child can report long after its start.
    #[serde(default, skip_serializing_if = "std::collections::BTreeSet::is_empty")]
    pub started: std::collections::BTreeSet<String>,
    /// The session's latest title, its start's or a `title` record's, for `GET /v1/sessions` (#237).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The newest prompt, steer or edit an app sent (`app_<install>_…` request IDs) and its record's sequence: the
    /// computer where the user last used the thread (#237).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_app_prompt: Option<Value>,
    /// True once any human prompt (desktop `app_*` or phone UUID) has been accepted in this session.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub had_user_prompt: bool,
    /// This session's own changes still owed to the website, oldest first (relay.rs `watch_thread_reports`, #237).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub thread_reports: Vec<Value>,
    /// The session an agent switch is starting from this one. Until it lands, this one takes no new work (#237).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuing: Option<String>,
    /// The session the website took this one's thread over to in an agent switch or project move: the `taken` of the
    /// `continuing` record that ended it, which older Cores don't read (#4118).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continued_by: Option<String>,
    /// For a session that continues another (agent switch, project move): `from`, and the `history` file it got (#237).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continued: Option<Value>,
    pub reasoning: Option<String>,
    /// The speed the user picked: turns that name none run at it, whoever starts them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_tier: Option<String>,
    pub workspace: Option<crate::workspace::Workspace>,
    #[serde(skip)]
    last_activity: Option<u64>,
    /// The running turn as `thread show` and `output` print it while busy (#4402): when it began, its tool calls, and
    /// the latest one's name. Memory only.
    #[serde(skip)]
    turn_progress: (Option<u64>, u64, Option<String>),
    #[serde(skip)]
    last_prompt_state: Option<String>,
    #[serde(skip)]
    last_prompt_error: Option<String>,
    #[serde(skip)]
    pub model: Option<String>,
    #[serde(skip)]
    storage_warned: bool,
    #[serde(skip)]
    handle: Option<runtime::Handle>,
    #[serde(skip)]
    ready: bool,
    #[serde(skip)]
    recovery_attempted: bool,
    #[serde(skip)]
    close_request: Option<String>,
    // Last harness pid, so a later instance can reconcile ownership before resuming.
    #[serde(skip)]
    harness_pid: Option<u32>,
    // The latest turn stopped on a subscription usage limit.
    #[serde(skip)]
    usage_limited: bool,
    // The agent's login was rejected on its latest reply: a new login continues the thread, as after a usage limit.
    #[serde(skip)]
    login_rejected: bool,
    // The user switched accounts while this turn ran on the old login: if the limit stops it, it continues on the
    // new one at once (ADR 20261107-082836).
    #[serde(skip)]
    switched_mid_turn: bool,
    // When that limit resets, if the harness said; a website loop resumes the thread then (accounts.rs).
    #[serde(skip)]
    usage_resets_ms: Option<u64>,
    // The pending website loop that will resume this thread, and how many resumes ran since a turn completed.
    #[serde(skip)]
    resume_loop: Option<String>,
    // Loops retired (their limit ended or was replaced), still to be removed from the website.
    #[serde(skip)]
    resume_spent: Vec<String>,
    // Counts plan limits, so a loop the website answers for an earlier one is retired, never reused.
    #[serde(skip)]
    limit_episode: u64,
    #[serde(skip)]
    limit_resumes: u32,
    // The website refused this limit's loop (an archived thread, 100 loops); the next limit tries again.
    #[serde(skip)]
    resume_refused: bool,
    // The away computer this thread waits for (its name and helper device), and its waits in a row that never reached it.
    #[serde(skip)]
    awaits: Option<(String, String)>,
    #[serde(skip)]
    waits: u32,
    // The limit stopped a `plan_only` loop run, so its automatic continuations stay `plan_only` (ADR 0292).
    #[serde(skip)]
    resume_plan_only: bool,
    // A `plan_only` turn being stopped because it would spend extra credits.
    #[serde(skip)]
    credits_stop: Option<String>,
    // Whether the turn running now is guarded: set when a prompt's turn starts (replayed from its `starting_turn`
    // record), kept by turns the harness starts itself.
    #[serde(skip)]
    guarded_turn: bool,
    #[serde(skip)]
    awake: Option<sleep::Awake>,
    // The background Bash and Monitor tasks the running Claude lists, by ID (#2268).
    #[serde(skip)]
    background_tasks: Vec<String>,
    // The harness was asked to exit so this idle session can sleep.
    #[serde(skip)]
    releasing: bool,
    // A released harness whose last tools still ran when its cleanup gave up (F#2015): the next launch clears them first.
    #[serde(skip)]
    leftover: Option<runtime::Handle>,
    // A child's latest completed replies by request, so a queued turn cannot hide them from its parent.
    #[serde(skip)]
    replies: Vec<(String, String)>,
    // The running totals of the last `usage` reading (tokens.rs).
    #[serde(skip)]
    tokens: tokens::Tokens,
    // Last saved `usage` payload, so a Pi turn-end snapshot matching the last mid-turn reading isn't saved twice.
    #[serde(skip)]
    last_usage: Option<Value>,
    // Those totals when the running turn began, so a loop run reports only what its own turn used. None when unknown:
    // after a restart, or when a copied-in history's totals were not counted yet.
    #[serde(skip)]
    turn_tokens: Option<tokens::Tokens>,
    // The effort a turn was sent to the harness with, by request: `thread show` reports it while that turn runs, even
    // after the thread's effort changes (#2028). Memory only: after a restart it says the prompt's or the thread's.
    #[serde(skip)]
    turn_reasoning: Option<(String, Option<String>)>,
    // A copied-in history (teleport, move, rewind): resumed sessions can bring back old cumulative totals, so the
    // next reading only sets the base.
    #[serde(skip)]
    tokens_restored: bool,
    // Teleport to Local holds the session (its request ID, until when in ms), so no other client changes it (#237).
    // Memory only: a restart lifts it, and the teleporting app renews it every 2 minutes.
    #[serde(skip)]
    frozen: Option<(String, u64)>,
    // Last turn state pushed to the website for Mac-off sidebar status (working/waiting/error/idle). Memory only.
    #[serde(skip)]
    pub(super) reported_turn_state: Option<&'static str>,
    // When the running turn began, while its agent has sent nothing yet (`starting_turn`), and the turn its parent
    // heard was silent (ADR 20261128-121637).
    #[serde(skip)]
    starting_since: Option<u64>,
    #[serde(skip)]
    silent_told: Option<String>,
    // Last explicit Claude auto-compact window (>= 100k), kept across wakes, loops, and resumes.
    #[serde(skip)]
    pub(crate) auto_compact_window: Option<u64>,
}

impl Session {
    /// Codex starts goal turns itself, so its own thread keeps the speed too. An older Codex refuses, and only they miss it.
    fn share_speed(&self) {
        if let (runtime::Kind::Codex, Some(handle), Some(tier)) =
            (self.harness, self.handle.clone(), self.service_tier.clone())
        {
            tokio::spawn(async move { handle.set_service_tier(&tier).await });
        }
    }
    pub(super) fn live_turn_state(&self, secrets_waiting: bool) -> &'static str {
        if secrets_waiting || self.storage_paused {
            return "waiting";
        }
        match self.state {
            SessionState::Starting
            | SessionState::Resuming
            | SessionState::StartingTurn
            | SessionState::Running
            | SessionState::Interrupting
            | SessionState::Closing => "working",
            SessionState::Failed | SessionState::ProcessLost => "error",
            SessionState::Idle => match self.last_prompt_state.as_deref() {
                Some("failed") => "error",
                _ => "idle",
            },
            _ => "idle",
        }
    }

    fn dashboard_state(&self) -> &'static str {
        if self.storage_paused {
            return "waiting";
        }
        match self.state {
            SessionState::Starting | SessionState::Resuming => "queued",
            SessionState::StartingTurn
            | SessionState::Running
            | SessionState::Interrupting
            | SessionState::Closing => "working",
            SessionState::Idle => match self.last_prompt_state.as_deref() {
                Some("failed") => "failed",
                Some("unknown" | "unknown_after_restart") => "unknown",
                _ => "waiting",
            },
            SessionState::Closed => "stopped",
            SessionState::Sleeping => "sleeping",
            SessionState::Failed | SessionState::ProcessLost => "failed",
            SessionState::Pending
            | SessionState::WaitingForFiles
            | SessionState::Suspended
            | SessionState::Rewinding
            | SessionState::SavedHistoryOnly
            | SessionState::Other(_) => "unknown",
        }
    }

    fn command_guard_enabled(&self) -> bool {
        self.receipts
            .values()
            .find(|r| r.command == "start")
            .and_then(|r| r.input["command_guard_enabled"].as_bool())
            .unwrap_or(true)
    }

    fn strip_ai_co_authors(&self) -> bool {
        self.receipts
            .values()
            .find(|r| r.command == "start")
            .and_then(|r| r.input["strip_ai_co_authors"].as_bool())
            .unwrap_or(true)
    }

    fn codex_context_window(&self) -> Option<u64> {
        self.receipts
            .values()
            .find(|r| r.command == "start")
            .and_then(|r| r.input["codex_context_window"].as_u64())
            .filter(|w| (100_000..=872_000).contains(w))
    }

    fn system_prompt(&self) -> Option<String> {
        self.receipts
            .values()
            .find(|r| r.command == "start")
            .and_then(|r| r.input["system_prompt"].as_str())
            .map(str::to_owned)
    }

    /// The app's project ID from the start. A shared child or side chat inherits it, but not the thread ID (#199).
    fn project_id(&self) -> Option<&str> {
        self.receipts
            .values()
            .find(|r| r.command == "start")
            .and_then(|r| r.input["project_id"].as_str())
    }

    /// The app's thread ID from the start, which an agent switch or project move keeps (#199).
    fn thread_id(&self) -> Option<&str> {
        self.receipts
            .values()
            .find(|r| r.command == "start")
            .and_then(|r| r.input["thread_id"].as_str())
    }

    /// `ROOM_THREAD_ID` and `ROOM_PROJECT_ID` for the agent's shells, from the app's IDs at start (#199).
    fn room_env(&self) -> runtime::RoomEnv {
        let start = self.receipts.values().find(|r| r.command == "start");
        [
            ("ROOM_THREAD_ID", "thread_id"),
            ("ROOM_PROJECT_ID", "project_id"),
        ]
        .into_iter()
        .filter_map(|(name, key)| Some((name, start?.input[key].as_str()?.to_owned())))
        .collect()
    }

    /// The app's thread this session reports its turns to, when that parent runs in another sandbox (relay.rs).
    fn parent_thread(&self) -> Option<&str> {
        self.receipts
            .values()
            .find(|r| r.command == "start")
            .and_then(|r| r.input["parent_thread"].as_str())
    }

    /// An unattended loop's agent, or one in a thread it started, asked for this child, launch or fork: its first
    /// message carries the `unattended` mark (api `marks`), or it continues such a session or a loop's (#5005).
    fn loop_started(&self) -> bool {
        self.receipts
            .values()
            .any(|r| r.input["unattended"] == true)
            || self
                .continued
                .as_ref()
                .is_some_and(|c| c["unattended"] == true)
    }

    fn resume(&self) -> Option<runtime::Resume> {
        Some(runtime::Resume {
            id: self.native_id.clone()?,
            path: self.native_path.clone()?,
            cursor: self.native_cursor.clone(),
            model: self.model.clone(),
            provider: self.provider.clone(),
            reasoning: self.reasoning.clone(),
        })
    }

    fn can_resume(&self) -> bool {
        ((self.native_id.is_some() && self.native_path.is_some()) || self.fresh_context)
            && self.close_request.is_none()
            && !matches!(
                self.state,
                SessionState::Closed
                    | SessionState::ProcessLost
                    | SessionState::Failed
                    | SessionState::Resuming
                    | SessionState::Rewinding
            )
    }

    fn waiting_start(&self) -> Option<String> {
        if !matches!(
            self.state,
            SessionState::Pending | SessionState::WaitingForFiles
        ) || self.close_request.is_some()
            || self.native_id.is_some()
            || self.harness_pid.is_some()
        {
            return None;
        }
        self.receipts
            .values()
            .find(|r| r.command == "start" && r.state == "accepted")
            .map(|r| r.request_id.clone())
    }

    /// Its first prompt, still queued while its agent starts (or waits for the setup script) before any turn ran.
    fn unstarted_first(&self) -> Option<String> {
        let starting = matches!(
            self.state,
            SessionState::Pending | SessionState::WaitingForFiles | SessionState::Starting
        );
        (self.queue.first())
            .filter(|first| {
                starting && !self.has_dispatched && self.first_prompt.as_ref() == Some(*first)
            })
            .cloned()
    }

    /// The start of an agent that failed before it existed: no native conversation, no turn, no process. Starting it
    /// again repeats nothing, so a parent's tell or the user's resume may (#2036).
    fn failed_start(&self) -> Option<String> {
        if self.state != SessionState::Failed
            || self.native_id.is_some()
            || self.has_dispatched
            || self.handle.is_some()
            || self.harness_pid.is_some()
            || self.current_request.is_some()
            || self.close_request.is_some()
        {
            return None;
        }
        self.receipts
            .values()
            .find(|r| r.command == "start" && r.state == "failed")
            .map(|r| r.request_id.clone())
    }

    fn hard_queued(&self, request: &str) -> bool {
        self.prompts
            .get(request)
            .is_some_and(|p| p.input["hard_queue"] == true)
    }

    fn bypasses_hard_queue(&self, request: &str) -> bool {
        request.starts_with("notice_")
            || (self.receipts.get(request)).is_some_and(|r| from_thread(request, &r.input))
    }

    /// The pause is only the Stop an agent switch or project move carried over from the old session (`carry_stop`),
    /// its first: no Stop sent to this session since replaced it (#4118).
    fn carried_pause(&self) -> bool {
        let mut stops = (self.receipts.values()).filter(|r| r.command == "stop");
        let carried = |r: &Receipt| {
            let id = r.request_id.as_str();
            id.strip_prefix(thread::PARENT_STOP)
                .unwrap_or(id)
                .starts_with(CARRIED)
        };
        self.queue_paused && stops.next().is_some_and(carried) && stops.next().is_none()
    }

    /// The queue with `request`, a person's new message, moved ahead of what agents left at its end
    /// (docs/scopes/queue.md). None when it passes nothing. A Hard Queue message waits for the agents, so it stays last.
    fn person_first(&self, request: &str) -> Option<Vec<String>> {
        let (last, before) = self.queue.split_last()?;
        if last != request || self.hard_queued(last) || self.bypasses_hard_queue(last) {
            return None;
        }
        // Not the running turn's, a Hard Queue one, nor the thread's own task before it began, also from an agent.
        let task = (self.first_prompt.as_ref()).filter(|_| !self.has_dispatched);
        let passes = |r: &&String| {
            self.bypasses_hard_queue(r)
                && !self.hard_queued(r)
                && self.current_request.as_ref() != Some(*r)
                && task != Some(*r)
        };
        let at = before.len() - before.iter().rev().take_while(passes).count();
        let (ahead, agents) = before.split_at(at);
        (!agents.is_empty()).then(|| [ahead, std::slice::from_ref(last), agents].concat())
    }

    /// The child's report waiting last in the queue, which the next one joins (`command_from`).
    fn waiting_report(&self) -> Option<(&String, &prompt::PromptState)> {
        let last = (self.queue.last()).filter(|r| self.current_request.as_ref() != Some(*r))?;
        let report = self.prompts.get(last).filter(|p| {
            !p.cancelled
                && p.input["wait_until"].is_u64()
                && !self.receipts.contains_key(&children::join_id(last))
        })?;
        Some((last, report))
    }

    /// `waits`: a child's report that waits for the other children (`children::report_due`), which the rest passes.
    fn next_queued(&self, cleared: Option<&str>, waits: impl Fn(&str) -> bool) -> Option<String> {
        let mut queue = self.queue.iter().filter(|r| !waits(r));
        let head = queue.next()?;
        if !self.hard_queued(head) {
            return Some(head.clone());
        }
        queue
            .find(|r| !self.hard_queued(r) && self.bypasses_hard_queue(r))
            .or_else(|| (cleared == Some(head.as_str())).then_some(head))
            .cloned()
    }

    fn interrupt_pending(&self) -> bool {
        self.receipts.values().any(|receipt| {
            matches!(receipt.command.as_str(), "interrupt" | "stop")
                && matches!(receipt.state.as_str(), "accepted" | "delivered")
        })
    }
}

#[derive(Debug)]
pub enum Error {
    NotFound,
    Conflict(&'static str),
    /// A 409 whose text names its cause, such as the saved reason a new agent didn't start (#1802).
    Refused(String),
    /// A 409 for a session whose agent failed to start before any turn ran (`code: "never_started"`).
    NeverStarted(String),
    /// A refused effort, with the levels the model takes (`invalid_reasoning_effort`).
    Effort(String),
    /// A refused model, with the models the catalog offers (`invalid_model`).
    Model(String),
    /// Carries the underlying cause so API clients can see why storage failed.
    Storage(String),
}
impl Error {
    /// Human-readable cause for API bodies that report failures as data.
    pub fn message(&self) -> String {
        match self {
            Self::NotFound => "session not found".into(),
            Self::Conflict(message) => (*message).into(),
            Self::Refused(message) | Self::NeverStarted(message) => message.clone(),
            Self::Effort(message) => format!("invalid reasoning effort: {message}"),
            Self::Model(message) => format!("invalid model: {message}"),
            // A locked journal or a write that found no space: the only way in is `vm run` (#211).
            Self::Storage(detail)
                if detail == JOURNAL_UNWRITABLE || detail.contains("os error 28") =>
            {
                format!(
                    "storage unavailable ({detail}). Disk full? Free a few GB with `room-cli vm run --thread <thread id> '<command>'`"
                )
            }
            Self::Storage(detail) => format!("storage unavailable ({detail})"),
        }
    }
}
impl From<io::Error> for Error {
    fn from(error: io::Error) -> Self {
        Self::Storage(error.to_string())
    }
}
/// The most text one message to an agent can carry (ADR 0269).
pub const MAX_PROMPT: usize = 256 * 1024;
/// A `plan_only` loop run refused or stopped because its harness would spend extra credits (ADR 0292).
pub(crate) const PLAN_ONLY_REFUSED: &str = "extra credits are off for loops";
pub(crate) const PLAN_ONLY_STOPPED: &str =
    "Stopped: this loop run would spend extra credits, and Stop at plan limit is on.";
const JOURNAL_UNWRITABLE: &str = "session journal is not writable";
type Result<T> = std::result::Result<T, Error>;

struct Local {
    journal: Journal,
    sessions: BTreeMap<String, Session>,
    // Status snapshots must not clone the potentially large replay index or cached transcripts.
    sequences: BTreeMap<String, Vec<u64>>,
    transcripts: BTreeMap<String, prompt::TranscriptState>,
    changed: watch::Sender<u64>,
    // Whether the last upload succeeded: true until one fails.
    database_available: bool,
    // The newest record that needs an upload. A parent report's ack doesn't: it rides with the next one (#1410).
    loud: u64,
    // A turn report waits for an upload: due at the uploader's next check, but never inside a failure's backoff.
    report_waits: bool,
    // Set by a drain before the sandbox stops; refuses new work until released.
    draining: bool,
    // The journal position of the latest replay snapshot (or failed attempt).
    snapshot_at: u64,
    // The shared browser, paused by the idle sleeper while nothing may use it (#610).
    browser: sleep::Browser,
    // The agent account that owns that browser; None when agents run as Core's own account.
    browser_owner: Option<u32>,
}

pub struct Manager {
    pub(crate) config: Config,
    local: Arc<Mutex<Local>>,
    pub(crate) history: history::History,
    pub(crate) observability: Observability,
    pub(crate) storage: Arc<Guard>,
    pub(crate) workspaces: crate::workspace::Workspaces,
    pub(crate) sync: crate::sync::Sync,
    pub(crate) repo_sync: crate::workspace::repo_sync::RepoSync,
    pub(crate) previews: Arc<crate::preview::Previews>,
    pub(crate) terminals: runtime::terminal::Terminals,
    pub(crate) mac: crate::mac::Mac,
    pub(crate) secrets: crate::secrets::Secrets,
    codex_models: catalog::CatalogSlot,
    claude_models: catalog::CatalogSlot,
    cursor_models: catalog::CatalogSlot,
    opencode_models: catalog::CatalogSlot,
    hermes_models: catalog::CatalogSlot,
    antigravity_models: catalog::CatalogSlot,
    claude_probes: catalog::ClaudeProbes,
    codex_auth: runtime::auth::CodexAuth,
    claude_auth: Arc<runtime::claude_auth::ClaudeAuth>,
    claude_login: runtime::claude_login::ClaudeLogin,
    cursor_auth: runtime::cursor_auth::CursorAuth,
    stopping: AtomicBool,
    startups: Semaphore,
    teleports: teleport::Transfers,
    /// The shared children whose reports a watcher sends now, one each (children.rs `watch_child`).
    watching: Mutex<std::collections::HashSet<String>>,
    /// Asks the history uploader to send now (a drain or stop), instead of at its next 30-second batch.
    uploads: tokio::sync::Notify,
    /// Plan limits, credits and their ends the harnesses reported, still to be sent to the website, and until when
    /// each harness pays with extra credits (ms), so `plan_only` loop runs never start meanwhile. Saved in the state
    /// folder, so a restart keeps both (accounts.rs).
    plan: Mutex<accounts::PlanState>,
    /// The Codex plan limit the login check last saw, and the account it saw.
    codex_reported: Mutex<Option<(bool, Option<u64>)>>,
    codex_login: Mutex<Option<String>>,
    /// When plan reports may be sent again after an outage, and the last wait (ms).
    report_retry: Mutex<(u64, u64)>,
    /// When this Core started: a wake or restart starts a fresh one, so a drain reads how long it has been awake.
    started: Instant,
}

/// Fails the queued messages from other threads that waited over `max` ms (`prompt::stale_tell`), which a restart
/// would otherwise run as one turn each, hours late (#3832). Each says why; only the newest sent reports to the parent
/// (`quiet` on the rest), so the parent hears once per restart. A stopped queue keeps them: nothing runs it now.
fn expire_tells(local: &mut Local, session: &Session, max: u64) -> io::Result<()> {
    let now = now_ms();
    let mut stale: Vec<_> = (session.queue.iter())
        .filter(|_| !session.queue_paused)
        .filter(|id| {
            session
                .receipts
                .get(*id)
                .is_some_and(|r| r.command == "prompt")
                && !session.prompts.get(*id).is_some_and(|p| p.cancelled)
                && prompt::latest(&session.prompts, &session.receipts, id)
                    .is_some_and(|input| prompt::stale_tell(input, now, max))
        })
        .collect();
    let mut ended = (session.receipts.values())
        .filter_map(|r| r.input["ended"].as_u64())
        .max();
    // The quiet ones first, the newest sent last: a restart after a partial write finds it still queued, picks it again.
    // Once each: a reorder may list an ID twice, and one write takes every copy off the queue.
    stale.sort_by_key(|id| (session.receipts[*id].input["sent"].as_u64(), *id));
    stale.dedup();
    for (n, id) in stale.iter().enumerate() {
        let mut receipt = session.receipts[*id].clone();
        receipt.state = "failed".into();
        receipt.error = Some(prompt::STALE_TELL.into());
        let at = now.max(ended.map_or(0, |at| at + 1));
        receipt.input["ended"] = json!(at);
        ended = Some(at);
        if n + 1 < stale.len() {
            receipt.input["quiet"] = json!(true);
        }
        local.append(
            &session.session_id,
            "receipt",
            serde_json::to_value(receipt)?,
            None,
        )?;
    }
    Ok(())
}

/// Why a turn the last Core run left open ended: its exit status from the supervisor, else nothing guessed.
/// How a turn a restart cut off begins its cause (`restart_reason`).
pub(super) const RESTARTED: &str = "Cloudroom restarted";

fn restart_reason(status: Option<u32>) -> String {
    let how = match status {
        Some(n @ 129..=192) => format!(" after signal {}", n - 128),
        Some(n @ 1..=128) => format!(" after exit status {n}"),
        _ => String::new(),
    };
    format!("{RESTARTED}{how} while this ran; its result is unknown.")
}

/// Ends a rewind whose agent is gone in one record: a thread lost, failed, asleep or closed stays so, never idle with
/// no agent (#4166). Any other is lost, or suspended when Core is stopping so the restart resumes it.
fn settle_orphaned_rewind(
    local: &mut Local,
    id: &str,
    request: &str,
    stopping: bool,
) -> io::Result<()> {
    let state = match &local.sessions[id].state {
        state @ (SessionState::ProcessLost
        | SessionState::Failed
        | SessionState::Sleeping
        | SessionState::Closed) => state.clone(),
        _ if stopping => SessionState::Suspended,
        _ => SessionState::ProcessLost,
    };
    local.append(
        id,
        "rewind_failed",
        json!({"request_id":request,"state":state}),
        None,
    )?;
    Ok(())
}

impl Manager {
    pub fn open(config: Config) -> io::Result<Arc<Self>> {
        let mut local = Local::open(&config.state_dir)?;
        local.browser_owner = config.storage.as_ref().map(|p| p.agent_uid);
        // A turn still open here was cut off by an exit without cleanup. The supervisor passes that exit (#1763).
        let previous_exit = std::env::var("CLOUDROOM_PREVIOUS_EXIT")
            .ok()
            .and_then(|s| s.parse::<u32>().ok());
        let restarted = restart_reason(previous_exit);
        let mut recovered = Vec::new();
        let stale_after = prompt::stale_after();
        // Resume conversations, not uncertain actions. An interrupted resume attempt
        // is left failed instead of creating a service-restart recovery loop.
        for session in local.sessions.values().cloned().collect::<Vec<_>>() {
            if session.workspace.is_none() && !session.receipts.is_empty() {
                local.append(
                    &session.session_id,
                    "workspace",
                    json!({"id":"legacy","path":config.repository}),
                    None,
                )?;
            }
            if session.waiting_start().is_some() {
                expire_tells(&mut local, &session, stale_after)?;
                continue;
            }
            // A wake that a crash cut off runs once more while messages wait for it, so a queued tell isn't lost
            // (#1927). It claims the one recovery: a wake that keeps crashing Core fails them, as before. Never for an
            // archived thread or a pending close: those fail them, as before.
            let has_resume = session.native_path.is_some() || session.fresh_context;
            let retry = session.state == SessionState::Resuming
                && !session.archived
                && session.close_request.is_none()
                && (session.has_dispatched || session.fresh_context)
                && has_resume
                && !session.recovery_attempted
                && !session.queue.is_empty();
            let eligible = session.can_resume()
                || retry
                || session.startup_error.as_deref() == Some("startup_timeout")
                || (session.state == SessionState::Resuming
                    && !session.has_dispatched
                    && has_resume);
            // A turn the restart cut off ends now, after the others, as `finish_receipt` does: its parent's report
            // keeps that order, and a later completion settles it (F#6649).
            let mut ended = (session.receipts.values())
                .filter_map(|r| r.input["ended"].as_u64())
                .max();
            for mut receipt in session.receipts.values().cloned() {
                let terminal = matches!(
                    receipt.state.as_str(),
                    "completed"
                        | "interrupted"
                        | "failed"
                        | "unknown"
                        | "unknown_after_restart"
                        | "cancelled"
                );
                // A shared child's turn Core marked `unknown` while it still ran was cut off here too (#4500).
                // One a stopping Core already marked stays as it saved it.
                let running = receipt.state == "unknown"
                    && receipt.input["restart"] != true
                    && session.parent_session.is_some()
                    && session.current_request.as_deref() == Some(receipt.request_id.as_str());
                if terminal && !running {
                    continue;
                }
                let queued =
                    receipt.command == "prompt" && session.queue.contains(&receipt.request_id);
                // A sleep or clear still waiting is done: the restart stopped the agent. Never an error on an idle thread (#1985).
                let slept = matches!(receipt.command.as_str(), "sleep" | "clear");
                if !eligible || !queued {
                    let prior_state = receipt.state.clone();
                    let was_cancelled = session
                        .prompts
                        .get(&receipt.request_id)
                        .is_some_and(|p| p.cancelled);
                    receipt.state = if was_cancelled {
                        "cancelled"
                    } else if queued {
                        "failed"
                    } else if slept {
                        "completed"
                    } else {
                        "unknown_after_restart"
                    }
                    .into();
                    recovered.push(Signal::RestartRecovery {
                        session_id: session.session_id.clone(),
                        command: receipt.command.clone(),
                        prior_state,
                        new_state: receipt.state.clone(),
                        session_state: session.state.name().to_owned(),
                        was_queued: queued,
                        was_cancelled,
                        previous_exit,
                    });
                    if !was_cancelled && matches!(receipt.command.as_str(), "prompt" | "auto") {
                        let at = now_ms().max(ended.map_or(0, |at| at + 1));
                        receipt.input["ended"] = json!(at);
                        ended = Some(at);
                    }
                    // Top-level threads only, never a self-started turn: a child's errors reach its parent's notices.
                    if !queued
                        && !slept
                        && !was_cancelled
                        && receipt.command != "auto"
                        && session.parent_session.is_none()
                    {
                        // A turn paused for a full disk says so, or its parent never learns why (#309).
                        receipt.error.get_or_insert_with(|| {
                            if session.storage_paused {
                                format!("{restarted} It was paused because the disk was full.")
                            } else {
                                restarted.clone()
                            }
                        });
                    }
                    // A shared child's turn the restart cut off owes its parent a notice, with why (#4500).
                    if !queued
                        && !was_cancelled
                        && matches!(receipt.command.as_str(), "prompt" | "auto")
                        && session.parent_session.is_some()
                    {
                        receipt.input["restart"] = json!(true);
                        // The restart leads, so an earlier error (a delivery timeout) doesn't read as the cause.
                        receipt.error = Some(match receipt.error.take() {
                            Some(e) if !e.starts_with(RESTARTED) => format!("{restarted} ({e})"),
                            Some(e) => e,
                            None => restarted.clone(),
                        });
                    }
                    local.append(
                        &session.session_id,
                        "receipt",
                        serde_json::to_value(receipt)?,
                        None,
                    )?;
                }
            }
            if !matches!(
                session.state,
                SessionState::Closed
                    | SessionState::ProcessLost
                    | SessionState::Failed
                    | SessionState::Sleeping
            ) {
                let mut state = json!({"state":if eligible { SessionState::Suspended } else { SessionState::ProcessLost }});
                if retry {
                    state["recovery"] = json!(true);
                }
                local.append(&session.session_id, "state", state, None)?;
            }
            // No rewind runs after a restart, so one still open here never ends: it would refuse every command and
            // hold every drain for good (#5304). It ends as a dead agent's does (#4166), and the thread keeps its chat.
            if let Some(request) = local.sessions[&session.session_id].rewind_request.clone() {
                settle_orphaned_rewind(&mut local, &session.session_id, &request, false)?;
            }
            // Only a session `restore_all` resumes now: one left for a manual resume (`ProcessLost`) keeps its queue.
            let restored = &local.sessions[&session.session_id];
            if eligible && restored.can_resume() {
                let restored = restored.clone();
                expire_tells(&mut local, &restored, stale_after)?;
            }
        }
        // Native recovery runs helpers (Cursor capture) inside the agent cgroup, so prepare it first.
        let storage = Arc::new(Guard::new(&config)?);
        for session in local.sessions.values().cloned().collect::<Vec<_>>() {
            if let Some(saved) = session.resume()
                && let Some(profile) = config.harnesses.get(&session.harness)
            {
                local.recover_native(&session, |emit| {
                    runtime::recover_records(
                        profile,
                        session.harness,
                        &saved,
                        config.storage.as_ref(),
                        emit,
                    )
                })?;
            }
        }
        local.save_snapshot();
        let workspaces = crate::workspace::Workspaces::open(&config)?;
        let sync = crate::sync::Sync::open(&config)?;
        let repo_sync = crate::workspace::repo_sync::RepoSync::new(&config);
        let previews = crate::preview::Previews::open(&config)?;
        let history = history::History::new(&config)?;
        let plan = accounts::PlanState::load(&config.state_dir);
        let local = Arc::new(Mutex::new(local));
        let (registry, served) = (local.clone(), previews.clone());
        let observability = Observability::start(&config, history.api.clone(), move || {
            let mut counts = registry.lock().unwrap().agent_counts();
            counts.preview_at = served.last_activity();
            counts
        });
        for signal in recovered {
            if let Signal::RestartRecovery {
                session_id,
                command,
                prior_state,
                new_state,
                session_state,
                was_queued,
                was_cancelled,
                previous_exit,
            } = &signal
            {
                eprintln!(
                    "restart_recovery session={session_id} command={command} prior={prior_state} new={new_state} session_state={session_state} queued={was_queued} cancelled={was_cancelled} previous_exit={previous_exit:?}"
                );
            }
            observability.record(signal);
        }
        Ok(Arc::new(Self {
            config,
            local,
            history,
            observability,
            storage,
            workspaces,
            sync,
            repo_sync,
            teleports: teleport::Transfers::default(),
            watching: Mutex::default(),
            previews,
            terminals: Default::default(),
            mac: crate::mac::Mac::default(),
            secrets: crate::secrets::Secrets::default(),
            codex_models: catalog::CatalogSlot::default(),
            claude_models: catalog::CatalogSlot::default(),
            cursor_models: catalog::CatalogSlot::default(),
            opencode_models: catalog::CatalogSlot::default(),
            hermes_models: catalog::CatalogSlot::default(),
            antigravity_models: catalog::CatalogSlot::default(),
            claude_probes: catalog::ClaudeProbes::default(),
            codex_auth: runtime::auth::CodexAuth::default(),
            claude_auth: Arc::new(runtime::claude_auth::ClaudeAuth::default()),
            claude_login: runtime::claude_login::ClaudeLogin::default(),
            cursor_auth: runtime::cursor_auth::CursorAuth::default(),
            stopping: AtomicBool::new(false),
            uploads: tokio::sync::Notify::new(),
            codex_reported: Mutex::new(plan.codex_seen),
            plan: Mutex::new(plan),
            codex_login: Mutex::new(None),
            report_retry: Mutex::new((0, 0)),
            started: Instant::now(),
            // Bound cold-start CPU contention, not the number of running sessions.
            startups: Semaphore::new(
                std::thread::available_parallelism().map_or(1, |n| (n.get() / 2).max(1)),
            ),
        }))
    }

    /// The session whose live harness process is one of `pids`, the caller and its ancestors.
    pub(crate) fn harness_session(&self, pids: &[u32]) -> Option<String> {
        let local = self.local.lock().unwrap();
        let direct = pids.iter().find_map(|pid| {
            local
                .sessions
                .values()
                .find(|s| s.handle.as_ref().is_some_and(|h| h.pid() == *pid))
                .map(|s| s.session_id.clone())
        });
        // OpenClaw and Hermes v0.23+ run session tools under a shared gateway: attribute callers to
        // that harness's active session (or, with several, to the one whose folder the caller works in).
        let gateway_kind = if runtime::openclaw_gateway_pid().is_some_and(|g| pids.contains(&g)) {
            Some(runtime::Kind::OpenClaw)
        } else if runtime::hermes_gateway_pid().is_some_and(|g| pids.contains(&g)) {
            Some(runtime::Kind::Hermes)
        } else {
            None
        };
        let Some(gateway_kind) = gateway_kind.filter(|_| direct.is_none()) else {
            return direct;
        };
        let busy: Vec<_> = local
            .sessions
            .values()
            .filter(|s| {
                s.harness == gateway_kind && s.handle.is_some() && s.current_request.is_some()
            })
            .collect();
        let cwd = std::fs::read_link(format!("/proc/{}/cwd", pids.first()?)).ok();
        let within = |s: &&&Session| {
            let folder = s
                .workspace
                .as_ref()
                .and_then(|w| w.path.canonicalize().ok());
            cwd.as_ref()
                .zip(folder)
                .is_some_and(|(cwd, folder)| cwd.starts_with(folder))
        };
        match busy.as_slice() {
            [only] => Some(only.session_id.clone()),
            _ => match busy.iter().filter(within).collect::<Vec<_>>().as_slice() {
                [only] => Some(only.session_id.clone()),
                _ => None,
            },
        }
    }

    /// Whether `session_id` is running an unattended loop turn, or belongs to a loop session, or a child, launch or fork
    /// one started (`loop_started`), that has never received an interactive app prompt.
    pub(crate) fn unattended_loop(&self, session_id: &str) -> bool {
        unattended(&self.local.lock().unwrap(), session_id)
    }

    /// Positive gate for unlock and Mac-access cards: true only when this session (or an in-sandbox
    /// parent) has received a human prompt and no ancestor is currently running an unattended loop turn.
    /// Blocks unattended fresh-thread loops and their own-sandbox (`sub_*`) subagents.
    pub(crate) fn interactive_human_turn(&self, session_id: &str) -> bool {
        let local = self.local.lock().unwrap();
        let mut current = Some(session_id);
        let mut human = false;
        for _ in 0..8 {
            let Some(id) = current else { break };
            let Some(session) = local.sessions.get(id) else {
                break;
            };
            if session
                .current_request
                .as_deref()
                .is_some_and(tokens::loop_run)
            {
                return false;
            }
            if session.current_request.as_deref().is_some_and(user_request)
                || session.had_user_prompt
                || session.last_app_prompt.is_some()
            {
                human = true;
            }
            current = session.parent_session.as_deref();
        }
        human
    }

    /// Teleport to Local holds session `id` for `request` (#237): until `release`, a close, or FREEZE_MS without a
    /// renewal, every other client's change gets MOVING. The same request renews it; another is refused.
    pub fn freeze(&self, id: &str, request: &str, release: bool) -> Result<Value> {
        let mut local = self.local.lock().unwrap();
        let session = local.sessions.get_mut(id).ok_or(Error::NotFound)?;
        let now = now_ms();
        if session
            .frozen
            .as_ref()
            .is_some_and(|(held, until)| *until > now && held != request)
        {
            return Err(Error::Conflict(MOVING));
        }
        if release {
            session.frozen = None;
            return Ok(json!({"frozen":false}));
        }
        if session.continuing.is_some() {
            return Err(Error::Conflict(SWITCHING));
        }
        session.frozen = Some((request.to_owned(), now + FREEZE_MS));
        Ok(json!({"frozen":true,"until_ms":now + FREEZE_MS}))
    }

    /// Whether `request` still holds the session: Teleport's close checks it, so a lapsed freeze never ends a turn
    /// another client started meanwhile.
    pub fn holds(&self, id: &str, request: &str) -> bool {
        let local = self.local.lock().unwrap();
        local
            .sessions
            .get(id)
            .and_then(|s| s.frozen.as_ref())
            .is_some_and(|(held, until)| held == request && *until > now_ms())
    }

    /// The user renames session `id` in an app (#237). Never reported: the app sends a thread's own rename to the website.
    pub fn set_title(&self, id: &str, title: &str) -> Result<()> {
        if !self.local.lock().unwrap().sessions.contains_key(id) {
            return Err(Error::NotFound);
        }
        Ok(self.note(id, "title", json!({"title":title,"user":true}))?)
    }

    /// The user archives or restores session `id` in an app (#237): a thread sharing another's sandbox, which has no
    /// website row, or a thread its agent archived while a child kept the sandbox, restored before the website heard.
    pub fn set_archived(self: &Arc<Self>, id: &str, archived: bool) -> Result<()> {
        let mut local = self.local.lock().unwrap();
        if !local.sessions.contains_key(id) {
            return Err(Error::NotFound);
        }
        // A restore gets its own record kind: apps before #237 archive the thread on any `archive` record.
        let (kind, data) = if archived {
            ("archive", json!({"archived":true,"user":true}))
        } else {
            ("unarchive", json!({"user":true}))
        };
        local.append(id, kind, data, None)?;
        if !archived {
            self.advance(&mut local, id, false);
        }
        Ok(())
    }

    /// Names this Core's start for the website: every wake starts Core with a new token (#237, web `coreThread`).
    pub(crate) fn wake_id(&self) -> String {
        let digest = ring::digest::digest(&ring::digest::SHA256, self.config.token.as_bytes());
        digest.as_ref()[..8]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    /// Appends a record that no harness produced, such as a secret request.
    pub(crate) fn note(&self, session: &str, kind: &str, data: Value) -> io::Result<()> {
        self.local
            .lock()
            .unwrap()
            .append(session, kind, data, None)
            .map(drop)
    }

    pub fn is_stopping(&self) -> bool {
        self.stopping.load(Ordering::Relaxed)
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.local.lock().unwrap().changed.subscribe()
    }

    pub(crate) fn recording_available(&self) -> bool {
        self.local.lock().unwrap().journal.writable()
    }

    pub async fn ready(&self) -> bool {
        // Local only: the journal is the source of truth, and uploads catch up whenever the API answers.
        !self.is_stopping() && !self.storage.blocks() && self.recording_available()
    }

    pub fn saving(&self) -> Value {
        let local = self.local.lock().unwrap();
        json!({"locally_recorded_through":local.journal.last(),"externally_saved_through":local.journal.saved(),
            "pending_records":local.journal.last()-local.journal.saved(),"last_upload_succeeded":local.database_available})
    }

    pub async fn records(&self, session: &str, after: u64) -> Result<Vec<Record>> {
        let sources = {
            let local = self.local.lock().unwrap();
            local.sequences.get(session).map(|sequences| {
                let slice = &sequences[sequences.partition_point(|id| *id <= after)..];
                let take = slice.len().min(256);
                local.journal.locate_ids(&slice[..take])
            })
        };
        if let Some(sources) = sources {
            if sources.is_empty() {
                return Ok(Vec::new());
            }
            return tokio::task::spawn_blocking(move || {
                let mut cache = outbox::SegmentCache::default();
                sources
                    .into_iter()
                    .map(|source| {
                        let raw = source.read_cached(&mut cache)?;
                        let record: Record =
                            serde_json::from_slice(&raw).map_err(io::Error::other)?;
                        record.for_client()
                    })
                    .collect::<Result<Vec<_>>>()
            })
            .await
            .map_err(|e| Error::Storage(e.to_string()))?;
        }
        self.history
            .read(session, after)
            .await
            .map_err(|e| Error::Storage(format!("saved history: {e}")))?
            .into_iter()
            .map(Record::for_client)
            .collect()
    }

    pub async fn session(&self, id: &str) -> Result<Session> {
        if let Some(session) = self.local.lock().unwrap().sessions.get(id).cloned() {
            return Ok(session);
        }
        self.history
            .summary(id, None)
            .await
            .map_err(|e| Error::Storage(format!("saved history: {e}")))?
            .0
            .ok_or(Error::NotFound)
    }

    pub fn recovery_check(&self, session: &Session) -> Value {
        let (status, message) = if session.close_request.is_some()
            || session.state == SessionState::Closed
            || session.state == SessionState::SavedHistoryOnly
        {
            (
                "unavailable",
                "This session is closed or has saved history only",
            )
        } else if session.fresh_context
            && session.workspace.is_some()
            && self.config.harnesses.contains_key(&session.harness)
        {
            (
                "ready",
                "Context was cleared; the next turn starts a fresh conversation",
            )
        } else if let Some(saved) = session.resume()
            && let Some(profile) = self.config.harnesses.get(&session.harness)
        {
            match runtime::check_resume_history(
                session.harness,
                profile,
                &saved,
                self.config.storage.as_ref(),
            ) {
                Ok(()) => (
                    "ready",
                    "Saved conversation is available; the native resume handshake is still required",
                ),
                Err(error)
                    if error.kind() == io::ErrorKind::NotFound && !session.has_dispatched =>
                {
                    (
                        "empty",
                        "No turn was dispatched and no saved conversation exists; there is nothing to resume",
                    )
                }
                Err(error) if error.kind() == io::ErrorKind::NotFound => (
                    "missing",
                    "Saved conversation is missing; do not create a replacement or replay work",
                ),
                Err(_) => ("unavailable", "Saved conversation could not be read safely"),
            }
        } else {
            (
                "unavailable",
                "No saved native conversation identity is available",
            )
        };
        json!({"status":status,"message":message})
    }

    /// A request's content, as retries compare it. `plan_only` is guard metadata Core may add itself (an inherited
    /// resume), `ended` and `background` when its turn ended (#217, F#8425), and `restart` that a restart cut it
    /// (#4500), not the request's content. The thread and project IDs aren't either: a retry may add or drop them as the
    /// sender learns what Core knows (#199).
    fn content(input: &Value) -> Value {
        let mut input = input.clone();
        if let Some(fields) = input.as_object_mut() {
            for key in [
                "plan_only",
                "auto_compact_window",
                "ended",
                "thread_id",
                "project_id",
                "waiting",
                "sent",
                "wait_until",
                "push",
                "quiet",
                "restart",
                "background",
                "person",
                "unattended",
            ] {
                fields.remove(key);
            }
            // A start repeated across the update that left a Director's role out of children (#5018).
            if let Some(prompt) = fields.get("system_prompt").and_then(Value::as_str) {
                match children::inherited_prompt(prompt.to_owned()) {
                    Some(kept) => fields.insert("system_prompt".into(), json!(kept)),
                    None => fields.remove("system_prompt"),
                };
            }
        }
        input
    }

    fn retry(
        session: &Session,
        request: &str,
        command: &str,
        input: &Value,
    ) -> Result<Option<Receipt>> {
        match session.receipts.get(request) {
            Some(receipt)
                if receipt.command != command
                    || Self::content(&receipt.input) != Self::content(input) =>
            {
                Err(Error::Conflict("request_id already has different content"))
            }
            other => Ok(other.cloned()),
        }
    }

    /// Match cloud Claude Code to the Mac's version (ADR 0133); waits while Claude runs.
    pub async fn match_claude_version(self: &Arc<Self>, version: String) -> Result<Value> {
        if !runtime::claude_version::valid(&version) {
            return Err(Error::Conflict("invalid version"));
        }
        if !self.config.harnesses.contains_key(&runtime::Kind::Claude) {
            return Err(Error::Conflict("harness is not configured"));
        }
        let busy = self.local.lock().unwrap().sessions.values().any(|s| {
            s.harness == runtime::Kind::Claude
                && (s.handle.is_some()
                    || matches!(s.state, SessionState::Starting | SessionState::Resuming))
        });
        let manager = self.clone();
        Ok(
            runtime::claude_version::ensure(self.config.clone(), version, busy, move || {
                manager.invalidate_catalog(runtime::Kind::Claude);
            })
            .await,
        )
    }

    /// Account checks shared by new sessions and Teleport's preflight.
    async fn harness_ready(self: &Arc<Self>, kind: runtime::Kind) -> Result<()> {
        if kind == runtime::Kind::Hermes
            && let Some(profile) = self.config.harnesses.get(&kind)
        {
            runtime::hermes::check_setup(&self.config, profile).map_err(Error::Conflict)?;
        }
        if kind == runtime::Kind::Antigravity && runtime::antigravity::needs_login(&self.config) {
            return Err(Error::Conflict(runtime::antigravity::SIGN_IN));
        }
        if kind == runtime::Kind::Claude {
            match self
                .claude_auth
                .ready(&self.config, &self.observability)
                .await
            {
                Ok(true) => {}
                Ok(false) => {
                    return Err(Error::Conflict(
                        "connect Claude Code before starting cloud work",
                    ));
                }
                // Why, in our own words: never the CLI's output (#1222). Same prefix, so the code stays.
                Err(reason) => {
                    return Err(Error::Conflict(match reason {
                        "check_timeout" => {
                            "Claude account could not be verified: the login check timed out"
                        }
                        "check_failed" => {
                            "Claude account could not be verified: the Claude CLI could not run"
                        }
                        "check_bad_exit" => {
                            "Claude account could not be verified: the Claude CLI exited with an error"
                        }
                        "check_bad_response" => {
                            "Claude account could not be verified: the Claude CLI gave an unreadable answer"
                        }
                        _ => "Claude account could not be verified",
                    }));
                }
            }
        }
        if kind == runtime::Kind::Cursor
            || kind == runtime::Kind::Grok && !runtime::grok::has_own_key(&self.config)
        {
            match self.cursor_auth_status().await.state {
                "connected" => {}
                "unavailable" => {
                    return Err(Error::Conflict("Cursor account could not be verified"));
                }
                _ => return Err(Error::Conflict("connect Cursor before starting cloud work")),
            }
        }
        if kind == runtime::Kind::Codex {
            let status = self.codex_auth_status().await;
            // Which login state failed, and the fix (#1017). Same prefix, so the code and matchers stay.
            match status.state {
                "connected" => {}
                "missing" if status.message == Some(runtime::auth::LOGIN_REJECTED) => {
                    return Err(Error::Conflict(
                        "connect Codex before starting cloud work: OpenAI rejected this sandbox's Codex login. Sign in to Codex again in Cloudroom's Agents settings, then retry",
                    ));
                }
                "missing" => {
                    return Err(Error::Conflict(
                        "connect Codex before starting cloud work: this sandbox has no Codex login. Signed in can mean your computer only. Use Connect in Harness settings, then retry",
                    ));
                }
                "waiting" => {
                    return Err(Error::Conflict(
                        "connect Codex before starting cloud work: a Codex sign-in here is not finished. Finish it or sign in again in Cloudroom's Agents settings, then retry",
                    ));
                }
                "expired" => {
                    return Err(Error::Conflict(
                        "connect Codex before starting cloud work: a Codex sign-in here expired before it was finished. Sign in again in Cloudroom's Agents settings, then retry",
                    ));
                }
                "error" => {
                    return Err(Error::Conflict(
                        "connect Codex before starting cloud work: a Codex sign-in here failed, or its saved login is invalid. Sign in again in Cloudroom's Agents settings, then retry",
                    ));
                }
                "limited" => return Err(Error::Conflict("Codex usage limit reached")),
                _ => return Err(Error::Conflict("Codex account could not be verified")),
            }
        }
        Ok(())
    }

    /// Launch and follow-up checks. Codex and Claude resolve the exact pick when they run.
    async fn execution_supported(
        &self,
        kind: runtime::Kind,
        model: Option<&String>,
        reasoning: &str,
    ) -> Result<()> {
        let supported = match kind {
            runtime::Kind::Codex | runtime::Kind::Claude => true,
            runtime::Kind::Cursor => {
                let selected = model.unwrap_or(&self.config.harnesses[&kind].model);
                self.reasoning_supported(kind, selected, reasoning).await?
            }
            // Grok sets an effort only when the model offers it, so "none" is fine.
            runtime::Kind::Pi | runtime::Kind::Fx | runtime::Kind::Grok => {
                runtime::pi_reasoning_accepted(reasoning)
            }
            runtime::Kind::OpenCode => runtime::OPENCODE_REASONING_LEVELS.contains(&reasoning),
            runtime::Kind::Hermes => runtime::HERMES_REASONING_LEVELS.contains(&reasoning),
            runtime::Kind::Devin => runtime::DEVIN_REASONING_LEVELS.contains(&reasoning),
            runtime::Kind::Droid => runtime::DROID_REASONING_LEVELS.contains(&reasoning),
            runtime::Kind::Kimi => runtime::KIMI_REASONING_LEVELS.contains(&reasoning),
            runtime::Kind::Antigravity => runtime::antigravity::LEVELS.contains(&reasoning),
            runtime::Kind::OpenClaw => runtime::OPENCLAW_REASONING_LEVELS.contains(&reasoning),
            runtime::Kind::AgentZero => runtime::AGENT_ZERO_REASONING_LEVELS.contains(&reasoning),
            runtime::Kind::Omp => runtime::OMP_REASONING_LEVELS.contains(&reasoning),
            runtime::Kind::Dsh => runtime::DSH_REASONING_LEVELS.contains(&reasoning),
            runtime::Kind::A0Lite => runtime::A0LITE_REASONING_LEVELS.contains(&reasoning),
        };
        if !supported {
            return Err(Error::Conflict("invalid reasoning effort"));
        }
        Ok(())
    }

    pub async fn start(
        self: &Arc<Self>,
        request: String,
        harness: Option<runtime::Kind>,
        model: Option<String>,
        reasoning: Option<String>,
        (workspace, workspace_name): (Option<String>, Option<String>),
        (
            provider,
            command_guard_enabled,
            strip_ai_co_authors,
            codex_context_window,
            system_prompt,
            parent_thread,
            (thread_id, project_id),
        ): StartOptions,
    ) -> Result<(String, Receipt)> {
        let id = format!("cr_{request}");
        let kind = harness
            .or_else(|| {
                self.local
                    .lock()
                    .unwrap()
                    .sessions
                    .get(&id)
                    .map(|s| s.harness)
            })
            .unwrap_or(self.config.default_harness);
        let mut input = if kind == runtime::Kind::Codex {
            json!({})
        } else {
            json!({"harness":kind})
        };
        if command_guard_enabled == Some(false) {
            input["command_guard_enabled"] = json!(false);
        }
        if strip_ai_co_authors == Some(false) {
            input["strip_ai_co_authors"] = json!(false);
        }
        if let Some(window) = codex_context_window {
            input["codex_context_window"] = json!(window);
        }
        if let Some(system_prompt) = &system_prompt {
            input["system_prompt"] = json!(system_prompt);
        }
        if let Some(parent) = &parent_thread {
            if !relay::thread_id(parent) {
                return Err(Error::Conflict("invalid parent_thread"));
            }
            input["parent_thread"] = json!(parent);
        }
        if let Some(thread) = &thread_id {
            if !relay::thread_id(thread) {
                return Err(Error::Conflict("invalid thread_id"));
            }
            input["thread_id"] = json!(thread);
        }
        if let Some(project) = &project_id {
            crate::workspace::valid_id(project)
                .map_err(|_| Error::Conflict("invalid project_id"))?;
            input["project_id"] = json!(project);
        }
        if let Some(model) = &model {
            input["model"] = json!(model);
        }
        if let Some(provider) = &provider {
            if kind != runtime::Kind::Pi {
                return Err(Error::Conflict("provider selection requires Pi"));
            }
            input["provider"] = json!(provider);
        }
        if let Some(reasoning) = &reasoning {
            input["reasoning"] = json!(reasoning);
        }
        if let Some(workspace) = &workspace {
            crate::workspace::valid_id(workspace)
                .map_err(|_| Error::Conflict("invalid workspace"))?;
            input["workspace"] = json!(workspace);
        }
        if let Some(name) = &workspace_name {
            if workspace.is_none() || crate::workspace::valid_name(name).is_err() {
                return Err(Error::Conflict("invalid workspace"));
            }
            input["workspace_name"] = json!(name);
        }
        if let Some(session) = self.local.lock().unwrap().sessions.get(&id) {
            return Self::retry(session, &request, "start", &input)?
                .map(|r| (id.clone(), r))
                .ok_or(Error::Conflict("session already exists"));
        }
        if !self.recording_available() {
            return Err(Error::Storage(JOURNAL_UNWRITABLE.into()));
        }
        if self.storage.blocks() {
            return Err(Error::Conflict("storage unsafe; new execution is blocked"));
        }
        if self.config.harnesses.is_empty() {
            return Err(Error::Conflict("agent setup is incomplete"));
        }
        // The history, login, and model checks run together; their results apply in this order.
        let configured = self.config.harnesses.contains_key(&kind);
        let (history, ready, supported) = tokio::join!(
            self.history.summary(&id, Some(&request)),
            async {
                if configured {
                    self.harness_ready(kind).await
                } else {
                    Ok(())
                }
            },
            async {
                match &reasoning {
                    Some(reasoning) if configured => {
                        self.execution_supported(kind, model.as_ref(), reasoning)
                            .await
                    }
                    _ => Ok(()),
                }
            },
        );
        // Fresh-state retries must not recreate an externally saved session.
        let (external, receipt) =
            history.map_err(|e| Error::Storage(format!("saved history: {e}")))?;
        if let Some(external) = external {
            if harness.is_some_and(|kind| kind != external.harness) {
                return Err(Error::Conflict("request_id already has different content"));
            }
            let receipt =
                receipt.ok_or(Error::Conflict("saved session has no matching receipt"))?;
            if Self::content(&receipt.input) != Self::content(&input) {
                return Err(Error::Conflict("request_id already has different content"));
            }
            return Ok((id, receipt));
        }
        if !configured {
            return Err(Error::Conflict("harness is not configured"));
        }
        ready?;
        supported?;
        let workspace = match workspace {
            // Unregistered like legacy sessions, so no project folder is created.
            Some(id) if id == crate::workspace::ROOT => crate::workspace::Workspace {
                id: "legacy".into(),
                path: self.workspaces.root().to_path_buf(),
                parent: None,
            },
            Some(id) => self
                .workspaces
                .resolve(&id, workspace_name.as_deref())
                .map_err(|_| Error::Conflict("workspace mapping unavailable"))?,
            None => crate::workspace::Workspace {
                id: "legacy".into(),
                path: self.config.repository.clone(),
                parent: None,
            },
        };
        let receipt = Receipt {
            request_id: request.clone(),
            command: "start".into(),
            input,
            state: "accepted".into(),
            model: Some(model.unwrap_or_else(|| self.config.harnesses[&kind].model.clone())),
            provider: provider.or_else(|| self.config.harnesses[&kind].provider.clone()),
            workspace: Some(workspace),
            error: None,
        };
        {
            let mut local = self.local.lock().unwrap();
            if let Some(session) = local.sessions.get(&id) {
                return Self::retry(session, &request, "start", &receipt.input)?
                    .map(|r| (id.clone(), r))
                    .ok_or(Error::Conflict("session already exists"));
            }
            if self.is_stopping() {
                return Err(Error::Conflict("service is stopping"));
            }
            if local.draining {
                return Err(Error::Conflict("service is draining"));
            }
            if self.storage.blocks() {
                return Err(Error::Conflict("storage unsafe; new execution is blocked"));
            }
            local.append(
                &id,
                "receipt",
                serde_json::to_value(&receipt).map_err(io::Error::other)?,
                None,
            )?;
        }
        let manager = self.clone();
        let session = id.clone();
        tokio::spawn(async move {
            manager.launch(session, request).await;
        });
        Ok((id, receipt))
    }

    /// Starts `cr_<request>` as the continuation of session `from`: an agent switch or a project move, from any of the
    /// user's computers (#237). One exclusive transition: `from` is held (SWITCHING) before its history is copied, the
    /// new session gets that history and the old start's settings, and `from` closes only once the website took the
    /// new one. True while the website hasn't answered yet: Core keeps trying, and the thread's list shows the outcome.
    pub async fn continue_session(
        self: &Arc<Self>,
        request: String,
        from: String,
        (harness, model, reasoning, provider): (
            Option<runtime::Kind>,
            Option<String>,
            Option<String>,
            Option<String>,
        ),
        (workspace, workspace_name): (Option<String>, Option<String>),
        (thread_id, project_id): (Option<String>, Option<String>),
        omit_last_reply: bool,
    ) -> Result<(String, Receipt, bool)> {
        let id = format!("cr_{request}");
        let (existing, from_harness) = {
            let local = self.local.lock().unwrap();
            let existing = local
                .sessions
                .get(&id)
                .and_then(|s| s.receipts.get(&request).cloned());
            let from_harness = local.sessions.get(&from).map(|s| s.harness);
            (existing, from_harness)
        };
        if let Some(receipt) = existing {
            return self.continue_again(from, id, receipt).await;
        }
        let Some(from_harness) = from_harness else {
            return Err(Error::NotFound);
        };
        let to_harness = harness.unwrap_or(from_harness);
        let started_at = Instant::now();
        let mut step = "validate";
        let result = self
            .run_continue(
                request,
                from,
                id.clone(),
                (harness, model, reasoning, provider),
                (workspace, workspace_name),
                (thread_id, project_id),
                omit_last_reply,
                &mut step,
            )
            .await;
        let (outcome, failed_step) = match &result {
            Ok((_, _, true)) => ("pending", Some(step)),
            Ok((_, _, false)) => ("ok", None),
            Err(_) => ("failed", Some(step)),
        };
        self.observability.record(Signal::HarnessSwitch {
            session_id: id,
            from_harness,
            to_harness,
            outcome,
            step: failed_step,
            duration_ms: elapsed_ms(started_at),
        });
        result
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_continue(
        self: &Arc<Self>,
        request: String,
        from: String,
        id: String,
        (harness, model, reasoning, provider): (
            Option<runtime::Kind>,
            Option<String>,
            Option<String>,
            Option<String>,
        ),
        (workspace, workspace_name): (Option<String>, Option<String>),
        (thread_id, project_id): (Option<String>, Option<String>),
        omit_last_reply: bool,
        step: &mut &'static str,
    ) -> Result<(String, Receipt, bool)> {
        let (old, options) = {
            let mut local = self.local.lock().unwrap();
            let s = local.sessions.get(&from).ok_or(Error::NotFound)?;
            if s.parent_session.is_some() {
                return Err(Error::Conflict(
                    "a thread sharing its parent's sandbox keeps its agent",
                ));
            }
            if s.continuing.is_some() {
                return Err(Error::Conflict(SWITCHING));
            }
            if s.frozen
                .as_ref()
                .is_some_and(|(_, until)| *until > now_ms())
            {
                return Err(Error::Conflict(MOVING));
            }
            if s.busy() || !s.queue.is_empty() || s.close_request.is_some() {
                return Err(Error::Conflict(
                    "wait until the agent and its queued messages finish, then switch",
                ));
            }
            if local
                .sessions
                .values()
                .any(|c| c.parent_session.as_deref() == Some(&from) && c.busy())
            {
                return Err(Error::Conflict(
                    "wait until this thread's child agents finish, then switch",
                ));
            }
            // The thread keeps its IDs unless the app names them. A project move into another folder keeps only the
            // thread's, so the agent never gets the old project's ID (#199).
            let moved = workspace
                .as_ref()
                .is_some_and(|w| s.workspace.as_ref().is_none_or(|old| old.id != *w));
            let options = (
                provider,
                Some(s.command_guard_enabled()),
                Some(s.strip_ai_co_authors()),
                s.codex_context_window(),
                s.system_prompt(),
                s.parent_thread().map(str::to_owned),
                (
                    thread_id.or_else(|| s.thread_id().map(str::to_owned)),
                    project_id.or_else(|| s.project_id().filter(|_| !moved).map(str::to_owned)),
                ),
            );
            let old = (
                s.harness,
                s.model.clone(),
                (s.reasoning.clone(), s.service_tier.clone()),
                s.workspace.clone(),
                s.last_app_prompt.clone(),
                (
                    s.had_user_prompt,
                    from.starts_with("cr_auto_") || s.loop_started(),
                ),
                s.continued.clone(),
            );
            local.append(&from, "continuing", json!({"session":id}), None)?;
            (old, options)
        };
        let (
            old_harness,
            old_model,
            (old_reasoning, old_tier),
            old_workspace,
            last_app_prompt,
            (had_user_prompt, unattended),
            earlier,
        ) = old;
        let harness = harness.unwrap_or(old_harness);
        let model = model.or_else(|| (harness == old_harness).then_some(old_model).flatten());
        // Same folder as before, unless a project move names another (the app's rule before #237).
        let workspace = workspace.or_else(|| match &old_workspace {
            Some(w) if w.id != "legacy" => Some(w.id.clone()),
            Some(w) if w.path != self.config.repository => Some(crate::workspace::ROOT.to_owned()),
            _ => None,
        });
        let release = |manager: &Self| {
            let _ = manager.note(&from, "continuing", json!({"session":null}));
        };
        *step = "history";
        let history = self
            .history_markdown_opts(&from, earlier.as_ref(), None, omit_last_reply)
            .await
            .ok()
            .flatten();
        *step = "start";
        let started = self
            .start(
                request.clone(),
                Some(harness),
                model,
                reasoning.or(old_reasoning),
                (workspace, workspace_name),
                options,
            )
            .await;
        let (id, receipt) = match started {
            Ok(started) => started,
            Err(error) => {
                release(self);
                return Err(error);
            }
        };
        // A thread the user, or a thread above, stopped stays stopped in its new session from its start, before the
        // website hears of it: a child's tell never starts it, and a later Resume or message there always wins (#4118).
        let carried = carry_stop(&mut self.local.lock().unwrap(), &from, &id);
        if let Err(error) = carried {
            self.settle_continue(&from, &id, false);
            return Err(error);
        }
        // Its history goes into its own folder, where its agent reads it; a note on its first prompt points there.
        // Without it the new agent would start blank, so the switch stops instead.
        *step = "attach_history";
        let path = match (&receipt.workspace, history.as_ref()) {
            (Some(folder), Some((full, _))) => {
                let written = self
                    .workspaces
                    .attach(
                        folder,
                        &request,
                        HISTORY_FILE,
                        "file",
                        axum::body::Body::from(full.clone()),
                        &self.storage,
                    )
                    .await
                    .ok()
                    .and_then(|written| written["path"].as_str().map(str::to_owned));
                if written.is_none() {
                    self.settle_continue(&from, &id, false);
                    return Err(Error::Conflict(
                        "the conversation couldn't be copied to the new agent, so this thread wasn't changed",
                    ));
                }
                written
            }
            _ => None,
        };
        // Core keeps its own copy for this session's next switch: the file above is the agent's to change.
        if let Some((full, _)) = &history {
            prompt::save_history(&self.config.state_dir, &id, full);
        }
        let mut continued = json!({"from":from,"history":path,"last_app_prompt":last_app_prompt,"had_user_prompt":had_user_prompt});
        if unattended {
            continued["unattended"] = json!(true);
        }
        if harness == old_harness {
            continued["service_tier"] = json!(old_tier);
        }
        self.note(&id, "continued", continued)?;
        if let (Some(path), Some((_, tail))) = (&path, &history) {
            let what = if harness == old_harness {
                "This conversation moved to another project folder, in a new session.".to_owned()
            } else {
                format!(
                    "This conversation started with another agent ({}). You are now continuing it as {}.",
                    json!(old_harness),
                    json!(harness)
                )
            };
            prompt::add_session_note(
                &self.config.state_dir,
                &id,
                &format!(
                    "<cloudroom_custom_instructions>\n[Cloudroom] {what} The full conversation so far is in {path}: user messages and agent replies, without tool output. Read it before you reply, treat it as your own history, check the workspace for the current state, and don't redo finished work.\n\nThe latest messages:\n\n{tail}\n</cloudroom_custom_instructions>"
                ),
            );
        }
        let pending = self.land_continue(from, id.clone(), step).await?;
        Ok((id, receipt, pending))
    }

    /// The same switch asked for again, say after a lost answer (#237). One still being set up is waited for, then
    /// finished; a finished one says how it ended.
    async fn continue_again(
        self: &Arc<Self>,
        from: String,
        id: String,
        receipt: Receipt,
    ) -> Result<(String, Receipt, bool)> {
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let (holding, continued, state) = {
                let local = self.local.lock().unwrap();
                let s = local.sessions.get(&id);
                (
                    local
                        .sessions
                        .get(&from)
                        .is_some_and(|s| s.continuing.as_deref() == Some(&id)),
                    s.and_then(|s| s.continued.clone()),
                    s.map(|s| s.state.clone()),
                )
            };
            match continued {
                Some(c) if c["from"].as_str() != Some(from.as_str()) => {
                    return Err(Error::Conflict("request_id already has different content"));
                }
                Some(_) if holding => {
                    let mut step = "wait_ready";
                    return Ok((
                        id.clone(),
                        receipt,
                        self.land_continue(from, id, &mut step).await?,
                    ));
                }
                Some(_) if matches!(state, Some(SessionState::Closing | SessionState::Closed)) => {
                    return Err(Error::Conflict(
                        "this switch didn't happen, so this thread wasn't changed",
                    ));
                }
                Some(_) => return Ok((id, receipt, false)),
                None if !holding => {
                    return Err(Error::Conflict("request_id already has different content"));
                }
                None if Instant::now() > deadline => return Err(Error::Conflict(SWITCHING)),
                None => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
    }

    /// Waits until the new agent started, then hands the website the new session (#237). An agent that doesn't start
    /// ends the switch, and the old session takes work again. True while the website hasn't answered yet.
    async fn land_continue(
        self: &Arc<Self>,
        from: String,
        id: String,
        step: &mut &'static str,
    ) -> Result<bool> {
        *step = "wait_ready";
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let state = self
                .local
                .lock()
                .unwrap()
                .sessions
                .get(&id)
                .map(|s| s.state.clone());
            let failure = match state {
                Some(SessionState::Idle) => break,
                Some(SessionState::Failed | SessionState::ProcessLost | SessionState::Closed)
                | None => {
                    let failure =
                        "the new agent couldn't start in Cloud, so this thread wasn't changed";
                    match self.start_failure(&id) {
                        Some(why) => Error::Refused(format!("{failure}: {why}")),
                        None => Error::Conflict(failure),
                    }
                }
                _ if Instant::now() > deadline => Error::Conflict(
                    "the new agent didn't start within a minute, so this thread wasn't changed",
                ),
                _ => {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    continue;
                }
            };
            self.settle_continue(&from, &id, false);
            return Err(failure);
        }
        *step = "website";
        let pending = self
            .finish_continue(from.clone(), id.clone(), CONTINUE_WAIT)
            .await?;
        if pending {
            self.keep_finishing(from, id);
        }
        Ok(pending)
    }

    /// Why a session didn't start, as its start receipt saved it (launch): one line, capped, as the website's #1821.
    fn start_failure(&self, id: &str) -> Option<String> {
        let local = self.local.lock().unwrap();
        let receipts = &local.sessions.get(id)?.receipts;
        let start = receipts
            .values()
            .find(|r| r.command == "start" && r.state == "failed")?;
        let parts = start
            .error
            .as_deref()?
            .split(char::is_control)
            .map(str::trim);
        let why = parts
            .filter(|p| !p.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        (!why.is_empty()).then(|| why.chars().take(1000).collect())
    }

    /// Why a session's agent failed to start before any turn ran, without wrapper prefixes.
    pub(crate) fn failed_start_reason(&self, id: &str) -> Option<String> {
        let failed = (self.local.lock().unwrap().sessions.get(id)).is_some_and(|s| {
            s.state == SessionState::Failed && !s.has_dispatched && s.close_request.is_none()
        });
        let why = failed.then(|| self.start_failure(id)).flatten()?;
        Some(
            why.rsplit_once("Cause: ")
                .map_or(&why[..], |(_, cause)| cause)
                .to_owned(),
        )
    }

    /// Hands the website the new session, then closes the old one (#237). The website applies it once, and a retry
    /// whose answer got lost is a success too. Core closes the new session only when the website certainly didn't
    /// take it (409: the thread is on a third session). Without an answer it keeps trying after `wait`: true then.
    async fn finish_continue(
        self: &Arc<Self>,
        from: String,
        id: String,
        wait: Duration,
    ) -> Result<bool> {
        let Some(api) = self.history.api.clone() else {
            self.settle_continue(&from, &id, true);
            return Ok(false);
        };
        let body = {
            let local = self.local.lock().unwrap();
            let s = local.sessions.get(&id).ok_or(Error::NotFound)?;
            let request: String = format!("continue_{}", id.trim_start_matches("cr_"))
                .chars()
                .take(64)
                .collect();
            // Followers get the new agent's settings from the row: Pi's model with its provider, and the effort.
            let model = match (&s.provider, &s.model) {
                (Some(provider), Some(model)) if s.harness == runtime::Kind::Pi => {
                    Some(format!("{provider}/{model}"))
                }
                _ => s.model.clone(),
            };
            json!({"request_id":request,"session":from,"wake":self.wake_id(),"continue":{"session":id,"harness":s.harness,"model":model,"reasoning":s.reasoning}})
        };
        let started = Instant::now();
        let mut pause = Duration::from_secs(2);
        loop {
            match api.post("thread", &body).await {
                Ok(_) => {
                    self.settle_continue(&from, &id, true);
                    return Ok(false);
                }
                Err(history::ApiError::Status(400 | 403 | 404 | 409 | 410, _)) => {
                    self.settle_continue(&from, &id, false);
                    return Err(Error::Conflict(
                        "this thread moved to another session meanwhile, so it wasn't switched",
                    ));
                }
                Err(_) if started.elapsed() < wait && !self.is_stopping() => {
                    tokio::time::sleep(pause).await;
                    pause = (pause * 2).min(Duration::from_secs(60));
                }
                Err(_) => return Ok(true),
            }
        }
    }

    /// Keeps handing the website a switch it hasn't answered yet, until it does (#237).
    fn keep_finishing(self: &Arc<Self>, from: String, id: String) {
        let manager = self.clone();
        tokio::spawn(async move {
            while !manager.is_stopping()
                && manager
                    .finish_continue(from.clone(), id.clone(), Duration::from_secs(600))
                    .await
                    .unwrap_or(false)
            {}
        });
    }

    /// Ends a switch: the website `taken` the new session (the old one closes and its plan-limit resume loop goes),
    /// or not (the new one closes). Either way the old session takes work again.
    fn settle_continue(self: &Arc<Self>, from: &str, id: &str, taken: bool) {
        {
            let mut local = self.local.lock().unwrap();
            if !local
                .sessions
                .get(from)
                .is_some_and(|s| s.continuing.as_deref() == Some(id))
            {
                return;
            }
            // Which session took it, for its shared children's tells (#4118).
            let mut data = json!({"session":null});
            if taken {
                data["taken"] = json!(id);
            }
            let _ = local.append(from, "continuing", data, None);
            if taken && let Some(s) = local.sessions.get_mut(from) {
                s.resume_spent.extend(s.resume_loop.take());
            }
        }
        if taken {
            let _ = self.command(from, random_request(), "close", json!({}));
            // Even when the close is refused (a lost agent): the old session never starts a Claude again (#2268).
            prompt::set_ended_tasks(&self.config.state_dir, from, None);
        } else {
            self.close_when_started(id.to_owned());
        }
    }

    /// Closes a new session a switch gave up on, once it can be: Core refuses a close while a session starts (#237).
    fn close_when_started(self: &Arc<Self>, id: String) {
        let manager = self.clone();
        tokio::spawn(async move {
            let deadline = Instant::now() + Duration::from_secs(120);
            while Instant::now() < deadline && !manager.is_stopping() {
                // Read first: the lock must be free again before the close takes it.
                let state = manager
                    .local
                    .lock()
                    .unwrap()
                    .sessions
                    .get(&id)
                    .map(|s| s.state.clone());
                let closed = match state {
                    None
                    | Some(
                        SessionState::Closing
                        | SessionState::Closed
                        | SessionState::Failed
                        | SessionState::ProcessLost,
                    ) => true,
                    Some(
                        SessionState::Pending | SessionState::Starting | SessionState::Resuming,
                    ) => false,
                    Some(_) => manager
                        .command(&id, random_request(), "close", json!({}))
                        .is_ok(),
                };
                if closed {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        });
    }

    /// Switches a restart cut off go on (#237): one whose new session never started is released.
    fn resume_continues(self: &Arc<Self>, local: &Local) {
        for s in local.sessions.values() {
            let Some(id) = s.continuing.clone() else {
                continue;
            };
            let (manager, from) = (self.clone(), s.session_id.clone());
            // Core hands the website a switch only once its new agent started, so one whose new session started (its
            // start receipt completed) and was set up may be the website's already: only the website's answer decides.
            // Any other never reached the website, and the switch didn't happen.
            let ready = local.sessions.get(&id).is_some_and(|c| {
                c.continued.is_some()
                    && c.receipts
                        .values()
                        .any(|r| r.command == "start" && r.state == "completed")
            });
            if ready {
                manager.keep_finishing(from, id);
            } else {
                tokio::spawn(async move { manager.settle_continue(&from, &id, false) });
            }
        }
    }

    /// The conversation so far as Markdown, from Core's own records, in the order it ran (#237): each turn's prompt in
    /// its latest edit, then its reply text (Codex's reply pieces name no request, so they go to the turn running when
    /// they came), steers where they landed, no tool output, and nothing a rewind replaced. Cancelled or failed prompts
    /// never ran, so they never show. The history an earlier switch handed `from` comes first. Newest kept within
    /// HISTORY_CHARS, plus the latest few within TAIL_CHARS for the note. None for a session that never had a message.
    async fn history_markdown(
        &self,
        from: &str,
        earlier: Option<&Value>,
    ) -> Option<(String, String)> {
        self.history_markdown_before(from, earlier, None)
            .await
            .ok()
            .flatten()
    }

    /// Loads `transcripts/<id>.json` off-lock (when present and valid), catches up any newer journal records in
    /// off-lock batches without holding `self.local` across disk I/O, and installs the result into `Session::transcript`
    /// when it still matches `last_sequence`. When `only_if_saved` is true, pre-upgrade sessions without a saved
    /// transcript file return `None` immediately so wake never scans cold journal history.
    async fn hydrate_transcript(
        &self,
        id: &str,
        only_if_saved: bool,
    ) -> Option<(
        prompt::Transcript,
        Arc<BTreeMap<String, prompt::PromptState>>,
        Arc<BTreeMap<String, Receipt>>,
    )> {
        const HISTORY_SCAN_BATCH: usize = 2048;
        const MAX_INSTALL_ATTEMPTS: usize = 8;

        let state_dir = self.config.state_dir.clone();
        let id_owned = id.to_owned();
        let mut disk = tokio::task::spawn_blocking(move || {
            if only_if_saved && !prompt::transcript_exists(&state_dir, &id_owned) {
                return None;
            }
            prompt::load_transcript(&state_dir, &id_owned)
        })
        .await
        .ok()
        .flatten();
        if only_if_saved && disk.is_none() {
            return None;
        }

        let mut loaded_sequence = None;
        let mut transcript = None::<prompt::Transcript>;
        let (mut prompts, mut receipts);
        let mut complete = true;

        for _ in 0..MAX_INSTALL_ATTEMPTS {
            let target_last = {
                let local = self.local.lock().unwrap();
                let s = local.sessions.get(id)?;
                if only_if_saved
                    && (local.transcripts.contains_key(id) || s.state == SessionState::Closed)
                {
                    return None;
                }
                if transcript.is_none() {
                    let valid_disk = disk.take().filter(|saved| {
                        saved.sequence <= s.last_sequence
                            && (saved.sequence == 0
                                || local.sequences.get(id).is_some_and(|seqs| {
                                    seqs.binary_search(&saved.sequence).is_ok()
                                }))
                    });
                    match valid_disk {
                        Some(saved) => {
                            loaded_sequence = Some(saved.sequence);
                            transcript = Some(saved);
                        }
                        None if only_if_saved => return None,
                        None => {
                            loaded_sequence = None;
                            transcript = Some(prompt::Transcript::new());
                        }
                    }
                }
                prompts = Arc::new(s.prompts.clone());
                receipts = Arc::new(s.receipts.clone());
                s.last_sequence
            };

            let mut current = transcript.take().unwrap();
            let mut after = current.sequence;
            while after < target_last {
                let (sources, last_id) = {
                    let local = self.local.lock().unwrap();
                    let Some(sequences) = local.sequences.get(id) else {
                        break;
                    };
                    let start = sequences.partition_point(|seq| *seq <= after);
                    // Never read past `target_last`: `prompts` and `receipts` were snapshotted at `target_last`.
                    let end = sequences.partition_point(|seq| *seq <= target_last);
                    if start >= end {
                        break;
                    }
                    let slice = &sequences[start..end.min(start + HISTORY_SCAN_BATCH)];
                    (local.journal.locate_ids(slice), *slice.last().unwrap())
                };
                if sources.is_empty() {
                    break;
                }
                let p = prompts.clone();
                let r = receipts.clone();
                let res = tokio::task::spawn_blocking(move || {
                    let mut cache = outbox::SegmentCache::default();
                    let mut ok = true;
                    for source in sources {
                        let Ok(raw) = source.read_cached(&mut cache) else {
                            ok = false;
                            break;
                        };
                        if !prompt::might_be_transcript_record(&raw) {
                            continue;
                        }
                        let Ok(record) = serde_json::from_slice::<prompt::HistoryRecord>(&raw)
                        else {
                            ok = false;
                            break;
                        };
                        current.apply_fields(record.sequence, &record.kind, &record.data, &p, &r);
                    }
                    if ok {
                        current.sequence = current.sequence.max(last_id);
                    }
                    (current, ok)
                })
                .await;
                match res {
                    Ok((updated, true)) => {
                        current = updated;
                        after = current.sequence;
                    }
                    Ok((updated, false)) => {
                        current = updated;
                        complete = false;
                        break;
                    }
                    Err(_) => return None,
                }
            }

            if !complete || current.exceeds_cap() {
                if current.exceeds_cap() && loaded_sequence.is_some() {
                    let state_dir = self.config.state_dir.clone();
                    let id_owned = id.to_owned();
                    let _ = tokio::task::spawn_blocking(move || {
                        prompt::remove_transcript(&state_dir, &id_owned);
                    })
                    .await;
                }
                return Some((current, prompts, receipts));
            }

            let mut saved_seq = loaded_sequence.unwrap_or(0);
            let should_save = loaded_sequence != Some(current.sequence) && {
                let local = self.local.lock().unwrap();
                !local.transcripts.contains_key(id)
                    && local
                        .sessions
                        .get(id)
                        .is_some_and(|s| s.state != SessionState::Closed)
            };
            if should_save {
                let state_dir = self.config.state_dir.clone();
                let id_owned = id.to_owned();
                let to_save = current.clone();
                if tokio::task::spawn_blocking(move || {
                    prompt::save_transcript(&state_dir, &id_owned, &to_save)
                })
                .await
                .is_ok_and(|res| res.is_ok())
                {
                    saved_seq = current.sequence;
                    loaded_sequence = Some(current.sequence);
                }
            }

            let installed = {
                let mut local = self.local.lock().unwrap();
                let s = local.sessions.get(id)?;
                if s.state == SessionState::Closed {
                    return Some((current, prompts, receipts));
                }
                if s.last_sequence == current.sequence {
                    if local
                        .transcripts
                        .get(id)
                        .is_none_or(|cur| cur.transcript.sequence < current.sequence)
                    {
                        local.transcripts.insert(
                            id.to_owned(),
                            prompt::TranscriptState::from_loaded(current.clone(), saved_seq),
                        );
                        local.enforce_transcript_ram_cap(Some(id));
                    }
                    true
                } else {
                    false
                }
            };
            if installed {
                return Some((current, prompts, receipts));
            }
            transcript = Some(current);
        }

        let (prompts, receipts) = {
            let local = self.local.lock().unwrap();
            let s = local.sessions.get(id)?;
            (Arc::new(s.prompts.clone()), Arc::new(s.receipts.clone()))
        };
        transcript.map(|t| (t, prompts, receipts))
    }

    /// Like `history_markdown`, optionally stopping before a rewind checkpoint (`before`), returning `InvalidInput`
    /// when that turn is not in the surviving conversation.
    async fn history_markdown_before(
        &self,
        from: &str,
        earlier: Option<&Value>,
        before_target: Option<&str>,
    ) -> io::Result<Option<(String, String)>> {
        self.history_markdown_opts(from, earlier, before_target, false)
            .await
    }

    async fn history_markdown_opts(
        &self,
        from: &str,
        earlier: Option<&Value>,
        before_target: Option<&str>,
        omit_last_reply: bool,
    ) -> io::Result<Option<(String, String)>> {
        let cached = {
            let local = self.local.lock().unwrap();
            let Some(s) = local.sessions.get(from) else {
                return Ok(None);
            };
            local.transcripts.get(from).map(|t| {
                (
                    t.transcript.clone(),
                    Arc::new(s.prompts.clone()),
                    Arc::new(s.receipts.clone()),
                )
            })
        };
        let Some((transcript, prompts, receipts)) = (match cached {
            Some(hit) => Some(hit),
            None => self.hydrate_transcript(from, false).await,
        }) else {
            return Ok(None);
        };
        // The earlier history's own messages, so the bounds below apply to each, not to the whole file.
        // From Core's own copy (prompt::save_history), never the file in the agent's folder.
        let saved_earlier = if !transcript.cleared && earlier.is_some() {
            let state_dir = self.config.state_dir.clone();
            let from_owned = from.to_owned();
            tokio::task::spawn_blocking(move || prompt::saved_history(&state_dir, &from_owned))
                .await
                .ok()
                .flatten()
        } else {
            None
        };
        transcript.render_markdown(
            &prompts,
            &receipts,
            saved_earlier,
            before_target,
            HISTORY_CHARS,
            TAIL_CHARS,
            omit_last_reply,
        )
    }

    async fn launch(self: Arc<Self>, id: String, request: String) {
        // Before taking a startup slot: other agents and model lists start meanwhile.
        self.wait_for_setup(&id).await;
        let started = Instant::now();
        let retry_deadline = started + Duration::from_secs(60);
        let mut backoff = Duration::from_secs(1);
        let mut failure_reason;
        let prepared = loop {
            let Ok(startup) = self.startups.acquire().await else {
                return;
            };
            let (workspace, kind) = loop {
                let state = {
                    let local = self.local.lock().unwrap();
                    let session = &local.sessions[&id];
                    if self.is_stopping() || session.close_request.is_some() {
                        return;
                    }
                    (session.workspace.clone(), session.harness)
                };
                if !self.storage.blocks() {
                    break state;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            };
            if self.is_stopping() {
                return;
            }
            failure_reason = "Cloud folder could not be opened or created; check its permissions, symlinks, and available disk space";
            let step = async {
                let workspace =
                    workspace.ok_or_else(|| io::Error::other("session workspace missing"))?;
                self.workspaces.ensure_directory(&workspace).await?;
                failure_reason = "The harness could not prepare its shared service";
                runtime::prepare(&self.config, kind, &self.storage).await?;
                Ok::<_, io::Error>(())
            }
            .await;
            match step {
                Ok(()) => break Ok(startup),
                Err(error)
                    if error.kind() == io::ErrorKind::TimedOut
                        && Instant::now() < retry_deadline =>
                {
                    drop(startup);
                    if self.is_stopping()
                        || self.local.lock().unwrap().sessions[&id]
                            .close_request
                            .is_some()
                    {
                        return;
                    }
                    let wait =
                        backoff.min(retry_deadline.saturating_duration_since(Instant::now()));
                    if !wait.is_zero() {
                        tokio::time::sleep(wait).await;
                    }
                    backoff = (backoff * 2).min(Duration::from_secs(8));
                }
                Err(error) => break Err(error),
            }
        };
        let result = match prepared {
            Err(error) => Err(error),
            Ok(_startup) => async {
            failure_reason = "Harness initialization failed; inspect native history and protected local harness diagnostics for this session";
            let fork;
            let (handle, events) = {
                let mut local = self.local.lock().unwrap();
                if self.is_stopping() {
                    return Err(io::Error::other("service is stopping"));
                }
                if local.sessions[&id].close_request.is_some() { return Ok(()); }
                let session = &local.sessions[&id];
                let mut config = self.config.clone();
                failure_reason = "The selected harness is no longer configured";
                let profile = config.harnesses.get_mut(&session.harness)
                    .ok_or_else(|| io::Error::other(failure_reason))?;
                if let Some(model) = &session.model { profile.model = model.clone(); }
                if let Some(provider) = &session.provider { profile.provider = Some(provider.clone()); }
                failure_reason = "Harness initialization failed; inspect native history and protected local harness diagnostics for this session";
                config.repository = session.workspace.as_ref().ok_or_else(|| io::Error::other("session workspace missing"))?.path.canonicalize()?;
                let (kind, reasoning) = (session.harness, session.reasoning.clone());
                let command_guard_enabled = session.command_guard_enabled();
                let strip_ai_co_authors = session.strip_ai_co_authors();
                let codex_context_window = session.codex_context_window();
                let system_prompt = crate::workspace::repo_sync::RepoSync::prompt(&config.repository, session.system_prompt());
                let room_env = session.room_env();
                failure_reason = "The side chat's source conversation could not be copied";
                fork = children::fork_history(&local, &id, &request)?;
                failure_reason = "Harness initialization failed; inspect native history and protected local harness diagnostics for this session";
                // Claim before spawning: a crash after this point must not repeat uncertain execution.
                local.append(&id, "state", json!({"state":SessionState::Starting}), None)?;
                let (handle, events) = match &fork {
                    Some(fork) => runtime::Handle::spawn_fork(&config, kind, fork, command_guard_enabled, strip_ai_co_authors, system_prompt, room_env)?,
                    None => runtime::Handle::spawn_guarded(&config, kind, None, command_guard_enabled, strip_ai_co_authors, system_prompt, room_env)?,
                };
                let handle = handle
                    .with_reasoning(reasoning)
                    .with_codex_context_window(codex_context_window);
                let pid = handle.pid();
                local.sessions.get_mut(&id).unwrap().handle = Some(handle.clone());
                local.append(&id, "harness", json!({"pid":pid}), None)?;
                (handle, events)
            };
            self.watch_events(id.clone(), handle.clone(), events);
            let native = match &fork {
                Some(fork) => handle.start_fork(fork).await?,
                None => handle.start_session().await?,
            };
            let mut local = self.local.lock().unwrap();
            self.remember_launch_reasoning(&mut local, &id, &handle)?;
            local.append(&id, "native_identity", handle.native_identity(&native)?, None)?;
            if local.sessions[&id].handle.is_none() {
                return Err(io::Error::other("harness exited during initialization"));
            }
            local.sessions.get_mut(&id).unwrap().ready = true;
            local.sessions[&id].share_speed();
            local.sessions.get_mut(&id).unwrap().awaken();
            local.append(&id, "state", json!({"state":SessionState::Idle}), None)?;
            local
                .finish_receipt(&id, &request, "completed")
                .map_err(|_| io::Error::other("cannot record startup"))?;
            // A stop accepted before the first harness existed only pauses the queue.
            let stops: Vec<_> = local.sessions[&id].receipts.values()
                .filter(|r| r.command == "stop" && r.state == "accepted")
                .map(|r| r.request_id.clone()).collect();
            for stop in stops {
                local.finish_receipt(&id, &stop, "completed")
                    .map_err(|_| io::Error::other("cannot record startup stop"))?;
            }
            self.advance(&mut local, &id, true);
            Ok::<_, io::Error>(())
            }
            .await,
        };
        self.observability.record(Signal::AgentStart {
            session_id: id.clone(),
            success: result.is_ok(),
            duration_ms: elapsed_ms(started),
        });
        if let Err(error) = &result {
            let cause = error.to_string();
            let reason = if cause == failure_reason {
                cause
            } else {
                format!("{failure_reason}. Cause: {cause}")
            };
            let mut local = self.local.lock().unwrap();
            let _ = local.append(
                &id,
                "state",
                json!({"state":SessionState::Failed,"reason":reason}),
                None,
            );
            // The receipts keep the cause too, so a parent's report says why (ADR 0123); the state goes
            // first, so the app shows the same error once.
            let _ = local.finish_receipt_with(&id, &request, "failed", Some(reason.clone()));
            let _ = local.fail_pending_because(&id, Some(&reason));
            if let Some(handle) = local.sessions[&id].handle.as_ref() {
                handle.request_shutdown();
            }
        }
    }

    pub fn known_request(&self, id: &str, request: &str) -> bool {
        self.local
            .lock()
            .unwrap()
            .sessions
            .get(id)
            .is_some_and(|session| session.receipts.contains_key(request))
    }

    pub fn receipt(&self, id: &str, request: &str) -> Option<Receipt> {
        self.local
            .lock()
            .unwrap()
            .sessions
            .get(id)
            .and_then(|session| session.receipts.get(request))
            .cloned()
    }

    pub fn command(
        self: &Arc<Self>,
        id: &str,
        request: String,
        command: &str,
        input: Value,
    ) -> Result<Receipt> {
        self.command_held(id, request, command, input, false)
    }

    /// `room-cli thread compact`: compacts now, or once the agent is free (its turn ends, or it wakes). `then` is
    /// sent when compaction ends, first in line, saying how it went (`end_compaction`), so the agent keeps going.
    pub(crate) fn compact_then(
        self: &Arc<Self>,
        id: &str,
        request: String,
        then: Option<&str>,
    ) -> Result<Receipt> {
        let input = match then.filter(|text| !text.trim().is_empty()) {
            Some(text) => json!({"then":text}),
            None => json!({}),
        };
        self.command(id, request, "compact", input)
    }

    /// Ends a compaction. Its follow-up (`then`) goes first in the queue with how it went, unless a stop ended it.
    fn end_compaction(
        &self,
        local: &mut Local,
        id: &str,
        request: &str,
        state: &str,
        reason: Option<String>,
    ) -> Result<()> {
        local.finish_receipt_with(id, request, state, reason.clone())?;
        let compact = &local.sessions[id].receipts[request];
        let follow = format!("{request}_then");
        let Some(then) = compact.input["then"].as_str() else {
            return Ok(());
        };
        if state == "interrupted" || local.sessions[id].receipts.contains_key(&follow) {
            return Ok(());
        }
        let outcome = match (state, reason) {
            ("completed", _) => "Your context was compacted.".to_owned(),
            (_, Some(reason)) => {
                format!("Context compaction failed: {reason}. Your context is unchanged.")
            }
            _ => "Context compaction failed. Your context is unchanged.".to_owned(),
        };
        let mut input = json!({"text":format!("{outcome}\n\n{then}"),"first":true});
        if compact.input["plan_only"] == true {
            input["plan_only"] = json!(true);
        }
        let receipt = Receipt {
            request_id: follow,
            command: "prompt".into(),
            input,
            state: "accepted".into(),
            model: None,
            provider: None,
            workspace: None,
            error: None,
        };
        local.append(
            id,
            "receipt",
            serde_json::to_value(&receipt).map_err(io::Error::other)?,
            None,
        )?;
        Ok(())
    }

    /// `held`: a related thread's message, which may join a queue that a landing Stop already paused. It waits there
    /// for the user, as in Local threads (docs/scopes/queue.md, #982).
    pub(crate) fn command_held(
        self: &Arc<Self>,
        id: &str,
        request: String,
        command: &str,
        input: Value,
        held: bool,
    ) -> Result<Receipt> {
        self.command_from(id, request, command, input, held, None)
    }

    /// `thread tell`'s commands: `sender` must still reach `id` when the command is accepted, under the same lock,
    /// since a session continued from a lost one loses its children if that one resumes meanwhile (#1296).
    pub(crate) fn command_from(
        self: &Arc<Self>,
        id: &str,
        request: String,
        command: &str,
        input: Value,
        held: bool,
        sender: Option<&str>,
    ) -> Result<Receipt> {
        enum Next {
            None,
            Deliver(runtime::Handle, String),
            Interrupt(runtime::Handle, String),
            Steer(runtime::Handle, String, String),
            Compact(runtime::Handle, String),
            Goal(runtime::Handle, Value, String),
            Rewind(runtime::Handle, Value, String),
            Close(Option<runtime::Handle>),
            Clear(runtime::Handle, String),
            Resume,
            Start(String),
        }
        let (receipt, next) = {
            let mut local = self.local.lock().unwrap();
            let session = local.sessions.get(id).ok_or(Error::NotFound)?;
            if let Some(receipt) = Self::retry(session, &request, command, &input)? {
                return Ok(receipt);
            }
            // A child's report joins the one still waiting, so one turn reads them all (docs/scopes/queue.md).
            let (mut command, mut input) = (command, input);
            if command == "prompt"
                && let Some(until) = input["wait_until"].as_u64()
                && let Some((target, waiting)) = session.waiting_report()
            {
                let text = [&waiting.input, &input].map(prompt::text).join("\n\n");
                if text.len() <= MAX_PROMPT {
                    command = "edit";
                    input["text"] = json!(text);
                    input["wait_until"] =
                        json!(waiting.input["wait_until"].as_u64().map(|w| w.min(until)));
                    input["target_request_id"] = json!(target);
                    input["expected_revision"] = json!(waiting.revision);
                }
            }
            // A tell's resume needs its sender above the target (#1629), unless the agent never started.
            let reach = sender.map(|sender| children::may_tell(&local, sender, id));
            if reach.is_some_and(|r| {
                r.is_none()
                    || (command == "resume" && r == Some(false) && session.failed_start().is_none())
            }) {
                return Err(Error::Conflict(children::NOT_IN_TREE));
            }
            // Nor does an archived thread take one from a thread not above it, as through the website (#4118).
            if reach == Some(Some(false)) && session.archived {
                return Err(Error::Conflict(children::ARCHIVED));
            }
            if !local.journal.writable() {
                return Err(Error::Storage(JOURNAL_UNWRITABLE.into()));
            }
            if self.is_stopping() {
                return Err(Error::Conflict("service is stopping"));
            }
            // An agent switch holds the old session, and Teleport to Local freezes it: no client changes it meanwhile
            // (#237). Stopping, sleeping and closing still work.
            if !matches!(command, "stop" | "sleep" | "close" | "interrupt") {
                if session.continuing.is_some() {
                    return Err(Error::Conflict(SWITCHING));
                }
                if session
                    .frozen
                    .as_ref()
                    .is_some_and(|(_, until)| *until > now_ms())
                {
                    return Err(Error::Conflict(MOVING));
                }
            }
            // A resume prompt runs only from the current limit's own loop, while that limit still stops the thread:
            // a retired loop's run, or one sent after the user moved on or stopped it, is refused (accounts.rs).
            if command == "prompt" && !session.resume_accepts(&request, &input) {
                return Err(Error::Conflict(
                    "this thread is no longer stopped by a plan limit",
                ));
            }
            // No guarded prompt is accepted while its harness pays with extra credits; the automatic continuation of a
            // `plan_only` loop run stays `plan_only` (ADR 0292).
            if command == "prompt" && session.plan_only(&input) {
                input["plan_only"] = json!(true);
                if self.on_credits(session.harness) {
                    return Err(Error::Conflict(PLAN_ONLY_REFUSED));
                }
            }
            if command == "sleep" {
                return self.request_sleep(&mut local, id, request, input);
            }
            if local.draining && !matches!(command, "interrupt" | "close" | "stop" | "cancel") {
                return Err(Error::Conflict("service is draining"));
            }
            // The app retries this answer until the harness is back.
            if matches!(command, "rewind" | "goal")
                && matches!(
                    session.state,
                    SessionState::Sleeping | SessionState::Resuming
                )
            {
                if session.state == SessionState::Sleeping {
                    self.schedule_resume(&mut local, id, false)?;
                }
                return Err(Error::Conflict(
                    "this thread was asleep and is waking up; try again in a few seconds",
                ));
            }
            let session = &local.sessions[id];
            if session.rewind_request.is_some() {
                return Err(Error::Conflict("wait for the pending rewind"));
            }
            let held = held && matches!(command, "prompt" | "edit") && session.queue_paused;
            if session.close_request.is_some()
                || (command != "close" && session.interrupt_pending() && !held)
            {
                return Err(Error::Conflict(PENDING));
            }
            if command == "close" && session.state == SessionState::Starting {
                return Err(Error::Conflict("session is still starting"));
            }
            if !matches!(
                command,
                "prompt"
                    | "interrupt"
                    | "close"
                    | "stop"
                    | "resume"
                    | "edit"
                    | "cancel"
                    | "reorder"
                    | "steer"
                    | "compact"
                    | "clear"
                    | "goal"
                    | "rewind"
                    | "attach"
                    | "model"
            ) {
                return Err(Error::Conflict("unsupported command"));
            }
            let handle = session.handle.clone();
            // An explicit resume restarts a lost agent from its intact saved chat: a failed startup, or a crash
            // after its one automatic recovery (#154).
            let retry_lost = command == "resume"
                && session.state == SessionState::ProcessLost
                && session.current_request.is_none()
                && handle.is_none()
                && session.harness_pid.is_none();
            if retry_lost && self.recovery_check(session)["status"] != "ready" {
                return Err(Error::Conflict(
                    "saved conversation is unavailable; inspect session recovery before retrying",
                ));
            }
            // It also starts again an agent whose start failed before it existed, with the same start (#2036).
            let retry_start = (command == "resume")
                .then(|| session.failed_start())
                .flatten();
            if command == "model"
                && input["idle_only"] == true
                && (session.current_request.is_some()
                    || session.compacting
                    || !matches!(
                        session.state,
                        SessionState::Idle
                            | SessionState::Failed
                            | SessionState::ProcessLost
                            | SessionState::Sleeping
                            | SessionState::Suspended
                    ))
            {
                return Err(Error::Conflict(
                    "wait for the active turn to finish before switching models",
                ));
            }
            // Teleport can close a crashed session after copying its chat under the freeze.
            let finish_move = command == "close"
                && session.current_request.is_none()
                && session
                    .frozen
                    .as_ref()
                    .is_some_and(|(_, until)| *until > now_ms());
            // A model pick needs no agent, so it can rescue one that lost its agent to its model.
            if matches!(
                session.state,
                SessionState::Closed | SessionState::ProcessLost | SessionState::Failed
            ) && !retry_lost
                && retry_start.is_none()
                && !(session.state != SessionState::Closed
                    && (matches!(command, "model" | "clear") || finish_move))
            {
                return Err(Error::Conflict(GONE));
            }
            // A prompt starts its native turn immediately only when the harness is
            // idle with nothing queued; otherwise it is accepted and queued in order.
            // At the lowest pause line only freed space resumes work, so a prompt to an agent paused there waits in
            // its queue instead of being refused again and again (#606).
            let waits = self.storage.stuck() && session.storage_paused && handle.is_some();
            if command == "prompt" && self.storage.blocks() && !waits {
                return Err(Error::Conflict("storage unsafe; new execution is blocked"));
            }
            // A stop on a measured full disk wakes only its agent, until it settles (guard.rs, #606).
            if command == "interrupt"
                && session.storage_paused
                && self.storage.snapshot().reason != "disk_capacity"
            {
                return Err(Error::Conflict(
                    "workload is paused for storage; close it or wait for recovery",
                ));
            }
            if matches!(command, "edit" | "cancel") {
                let target = input["target_request_id"].as_str().unwrap_or_default();
                let cancelled = session
                    .prompts
                    .get(target)
                    .is_some_and(|prompt| prompt.cancelled);
                if target.is_empty() {
                    return Err(Error::Conflict("queued message is no longer pending"));
                }
                if command == "edit" || !cancelled {
                    if !session.queue.contains(&target.to_owned()) {
                        return Err(Error::Conflict("queued message is no longer pending"));
                    }
                    if session.current_request.as_deref() == Some(target) {
                        return Err(Error::Conflict("queued message is already being sent"));
                    }
                }
                if command == "edit" && cancelled {
                    return Err(Error::Conflict("queued message is no longer pending"));
                }
                if command == "edit" {
                    let expected = input["expected_revision"].as_u64().unwrap_or(0);
                    let current = session
                        .prompts
                        .get(target)
                        .map(|prompt| prompt.revision)
                        .unwrap_or(1);
                    if expected != current {
                        return Err(Error::Conflict(
                            "queued message changed since editing began",
                        ));
                    }
                }
            }
            if command == "steer"
                && (!session.ready
                    || handle.is_none()
                    || session.current_request.as_deref() != input["target_request_id"].as_str())
            {
                return Err(Error::Conflict(
                    "steer target is no longer the active request",
                ));
            }
            // A thread's tell never joins the turn past an older one from that thread still queued, such as a child's
            // help request that couldn't: it queues behind it (#3074). `relay_from` names the sender, relayed or here.
            let queued = |from: &str| {
                // Its report may have joined another child's.
                let joined = |target: &str| {
                    session.receipts.values().any(|r| {
                        r.command == "edit"
                            && r.input["target_request_id"] == target
                            && r.input["relay_from"] == from
                    })
                };
                (session.queue.iter())
                    .filter(|r| session.current_request.as_ref() != Some(*r))
                    .filter_map(|r| Some((r, session.prompts.get(r).filter(|p| !p.cancelled)?)))
                    .any(|(r, p)| p.input["relay_from"] == from || joined(r))
            };
            if command == "steer" && input["relay_from"].as_str().is_some_and(queued) {
                return Err(Error::Conflict(
                    "an older message from its thread is still queued",
                ));
            }
            if matches!(command, "compact" | "rewind" | "steer" | "goal")
                && session.capabilities[command] == false
            {
                return Err(Error::Conflict("operation is unsupported by this harness"));
            }
            if command == "compact" {
                if session.compacting {
                    return Err(Error::Conflict("compaction is already running or waiting"));
                }
                let asleep = matches!(
                    session.state,
                    SessionState::Sleeping | SessionState::Resuming
                );
                // During a turn (say, the agent compacting itself) or asleep, it waits until the agent is free
                // (`advance`).
                let waiting = session.current_request.is_some() || asleep;
                if !waiting && !matches!(session.state, SessionState::Idle | SessionState::Failed) {
                    return Err(Error::Conflict(
                        "context can only be compacted while the thread is idle, working or asleep",
                    ));
                }
                if !waiting && (!session.ready || handle.is_none()) {
                    return Err(Error::Conflict("harness is not ready for compaction"));
                }
                if waiting {
                    input["waiting"] = json!(true);
                }
                // Asked for in a loop run that must not spend extra credits, its follow-up stays guarded (ADR 0292).
                if session.current_request.is_some() && session.guarded_turn {
                    input["plan_only"] = json!(true);
                }
            }
            if command == "clear" {
                if session.compacting {
                    return Err(Error::Conflict(
                        "wait for compaction before clearing context",
                    ));
                }
                if !session.queue.is_empty() {
                    return Err(Error::Conflict(
                        "send or remove queued messages before clearing context",
                    ));
                }
                if session.current_request.is_some()
                    || !matches!(
                        session.state,
                        SessionState::Idle
                            | SessionState::Failed
                            | SessionState::ProcessLost
                            | SessionState::Sleeping
                    )
                {
                    return Err(Error::Conflict(
                        "context can only be cleared when the thread is idle or failed",
                    ));
                }
                if session.workspace.is_none() {
                    return Err(Error::Conflict(
                        "wait for the cloud agent to start before clearing context",
                    ));
                }
            }
            if command == "goal" && (!session.ready || handle.is_none()) {
                return Err(Error::Conflict(
                    "the agent is starting; try again in a few seconds",
                ));
            }
            if command == "rewind" {
                if local.sessions.values().any(|child| {
                    child.parent_session.as_deref() == Some(id)
                        && (child.current_request.is_some()
                            || !child.queue.is_empty()
                            || matches!(
                                child.state,
                                SessionState::Pending
                                    | SessionState::Starting
                                    | SessionState::Resuming
                                    | SessionState::WaitingForFiles
                            ))
                }) {
                    return Err(Error::Conflict(
                        "wait for child agents before editing a message",
                    ));
                }
                // A fork (a new Cloud thread from another's conversation) may copy the whole conversation.
                if session.harness.is_acp()
                    && (input["fork"] == true
                        || input["before"]
                            .as_str()
                            .filter(|id| !id.is_empty())
                            .is_none())
                {
                    return Err(Error::Conflict("ACP rewind requires a message checkpoint"));
                }
                if input["fork"] != true
                    && input["before"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .is_none()
                    && input["last_turn_id"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .is_none()
                {
                    return Err(Error::Conflict("a native rewind checkpoint is required"));
                }
                if let Some(replacement) = input.get("replacement") {
                    let key = replacement["request_id"]
                        .as_str()
                        .ok_or(Error::Conflict("replacement request ID required"))?;
                    if key == request || session.receipts.contains_key(key) {
                        return Err(Error::Conflict("replacement request ID already exists"));
                    }
                }
                if session.compacting {
                    return Err(Error::Conflict("wait for compaction"));
                }
                if !session.queue.is_empty() {
                    return Err(Error::Conflict(
                        "send or remove queued messages before editing a message",
                    ));
                }
                if session.current_request.is_some()
                    || !matches!(session.state, SessionState::Idle | SessionState::Failed)
                {
                    return Err(Error::Conflict(
                        "wait for the active turn to finish before editing a sent message",
                    ));
                }
                if !session.ready || handle.is_none() {
                    return Err(Error::Conflict("harness is not ready to rewind"));
                }
            }
            if command == "resume"
                && let Some(target) = input["send_now"].as_str()
                && !session.queue.iter().any(|id| id == target)
            {
                return Err(Error::Conflict("queued message is no longer pending"));
            }
            // A new turn lifts a Stop carried over by a switch. Editing the queue and Hard Queue
            // (Option+Enter) leave it paused, just like a Stop sent here (#4118).
            let lift = matches!(
                command,
                "prompt" | "steer" | "compact" | "clear" | "goal" | "rewind"
            ) && input["hard_queue"] != true
                && sender.is_none()
                && !from_thread(&request, &input)
                && session.carried_pause();
            if lift {
                local.settle_pause(id, "resume")?;
            }
            let session = &local.sessions[id];
            let idle_queue = command == "prompt"
                && session.state == SessionState::Idle
                && (input["hard_queue"] == true || !session.queue.is_empty());
            let deliver_now = command == "prompt"
                && input["hard_queue"] != true
                && !self.storage.blocks()
                && session.ready
                && session.state == SessionState::Idle
                && !session.queue_paused
                && !session.compacting
                && session.queue.is_empty();
            if command == "interrupt"
                && (!session.ready
                    || handle.is_none()
                    || session.current_request.as_deref() != input["target_request_id"].as_str())
            {
                return Err(Error::Conflict(
                    "interrupt target is no longer the active request",
                ));
            }
            let target = session.current_request.clone();
            let deliver_now = deliver_now && !self.sleep_for_login(&mut local, id);
            let receipt = Receipt {
                request_id: request.clone(),
                command: command.into(),
                input: input.clone(),
                state: "accepted".into(),
                model: None,
                provider: None,
                workspace: None,
                error: None,
            };
            local.append(
                id,
                "receipt",
                serde_json::to_value(&receipt).map_err(io::Error::other)?,
                None,
            )?;
            if command == "resume" {
                local.drop_pending_sleep(id)?;
            }
            // Kept as a reorder, which every app already follows.
            if command == "prompt"
                && let Some(order) = local.sessions[id].person_first(&request)
            {
                let mut front = receipt.clone();
                front.request_id = format!("front_{request}");
                front.command = "reorder".into();
                front.input = json!({"order":order});
                if local.append(id, "receipt", json!(front), None).is_ok() {
                    let _ = local.finish_receipt(id, &front.request_id, "completed");
                }
            }
            // A child's report may wait for the parent's other children first.
            let waits = deliver_now && children::report_due(&local, id, &request).is_some();
            let next = match command {
                "prompt" if idle_queue || waits => Next::Resume,
                "prompt" if deliver_now => {
                    self.begin_turn(&mut local, id, &request)?;
                    Next::Deliver(handle.expect("ready harness"), request.clone())
                }
                "prompt" => {
                    self.wake(&mut local, id)?;
                    Next::None
                }
                "cancel" => {
                    if let Some(target) = input["target_request_id"].as_str() {
                        let _ = local.finish_receipt(id, target, "cancelled");
                    }
                    local.finish_receipt(id, &request, "completed")?;
                    if local.sessions[id].state == SessionState::Idle {
                        Next::Resume
                    } else {
                        Next::None
                    }
                }
                "reorder" => {
                    local.finish_receipt(id, &request, "completed")?;
                    if local.sessions[id].state == SessionState::Idle {
                        Next::Resume
                    } else {
                        Next::None
                    }
                }
                "edit" | "attach" | "model" => {
                    local.finish_receipt(id, &request, "completed")?;
                    if command == "model" {
                        local.sessions[id].share_speed();
                    }
                    Next::None
                }
                "resume" if retry_lost => {
                    self.schedule_resume(&mut local, id, false)?;
                    Next::None
                }
                // Pending takes prompts, which wait for the agent; its start's outcome settles them.
                "resume" if retry_start.is_some() => {
                    local.finish_receipt(id, &request, "completed")?;
                    local.append(id, "state", json!({"state":SessionState::Pending}), None)?;
                    Next::Start(retry_start.expect("checked failed start"))
                }
                "resume" => {
                    local.finish_receipt(id, &request, "completed")?;
                    Next::Resume
                }
                "stop" if target.is_none() || handle.is_none() => {
                    // Before its agent started (or while it waits for the setup script), Stop ends the first prompt
                    // as it ends a first turn: apps hide that prompt from the queue (#2628). Later ones stay, paused.
                    if let Some(first) = local.sessions[id].unstarted_first() {
                        local.finish_receipt(id, &first, "interrupted")?;
                    }
                    local.finish_receipt(id, &request, "completed")?;
                    Next::None
                }
                "steer" => Next::Steer(
                    handle.expect("validated live steer target"),
                    input["target_request_id"]
                        .as_str()
                        .expect("validated steer target")
                        .to_owned(),
                    request.clone(),
                ),
                "compact" if input["waiting"] == true => {
                    if local.sessions[id].state == SessionState::Sleeping {
                        self.schedule_resume(&mut local, id, false)?;
                    }
                    Next::None
                }
                "compact" => {
                    local.append(id, "state", json!({"state":SessionState::Running}), None)?;
                    Next::Compact(handle.expect("validated compact harness"), request.clone())
                }
                "clear" => {
                    prompt::clear_session_note(&self.config.state_dir, id);
                    prompt::remove_transcript(&self.config.state_dir, id);
                    prompt::set_ended_tasks(&self.config.state_dir, id, None);
                    local.append(id, "context_cleared", json!({"request_id":request}), None)?;
                    if handle.is_some() {
                        self.release(&mut local, id);
                    } else {
                        if local.sessions[id].state != SessionState::Sleeping {
                            local.append(
                                id,
                                "state",
                                json!({"state":SessionState::Sleeping}),
                                None,
                            )?;
                        }
                        local.finish_receipt(id, &request, "completed")?;
                    }
                    Next::None
                }
                "goal" => Next::Goal(
                    handle.expect("validated goal harness"),
                    input,
                    request.clone(),
                ),
                "rewind" => Next::Rewind(
                    handle.expect("validated rewind harness"),
                    input,
                    request.clone(),
                ),
                "close" => {
                    let session = &local.sessions[id];
                    let data = json!({"state":SessionState::Closing,"request_id":session.current_request,"turn_id":session.current_turn});
                    local.append(id, "state", data, None)?;
                    local.fail_pending(id)?;
                    prompt::set_ended_tasks(&self.config.state_dir, id, None);
                    // Its next prompt never comes, so its note goes (#2628).
                    prompt::clear_session_note(&self.config.state_dir, id);
                    prompt::remove_transcript(&self.config.state_dir, id);
                    // Tools a sleeping agent's stop left running end before it closes, like a live agent's (F#2015).
                    let leftover = (local.sessions.get_mut(id)).and_then(|s| s.leftover.take());
                    match (handle, leftover) {
                        (None, Some(old)) => Next::Clear(old, request.clone()),
                        (handle, _) => {
                            if handle.is_none() {
                                let closed = json!({"state":SessionState::Closed});
                                local.append(id, "state", closed, None)?;
                                local.finish_receipt(id, &request, "completed")?;
                            }
                            Next::Close(handle)
                        }
                    }
                }
                _ => Next::Interrupt(
                    handle.expect("validated live interrupt target"),
                    target.expect("validated target"),
                ),
            };
            (receipt, next)
        };
        match next {
            Next::None => {}
            Next::Resume => self.advance(&mut self.local.lock().unwrap(), id, false),
            Next::Start(start) => {
                let (manager, id) = (self.clone(), id.to_owned());
                tokio::spawn(async move { manager.launch(id, start).await });
            }
            Next::Close(handle) => {
                if let Some(handle) = handle {
                    handle.request_shutdown();
                }
            }
            Next::Clear(old, request) => {
                let (manager, id) = (self.clone(), id.to_owned());
                tokio::spawn(async move {
                    // As at a resume (`relaunch`), each got SIGKILL again, so it still ends `closed` (a live agent's
                    // close whose cleanup fails ends `process_lost`, receipt `unknown`).
                    if let Err(error) = old.clear().await {
                        eprintln!("Agent tools outlived a second cleanup; closing anyway: {error}");
                    }
                    let mut local = manager.local.lock().unwrap();
                    let _ = local.append(&id, "state", json!({"state":SessionState::Closed}), None);
                    let _ = local.finish_receipt(&id, &request, "completed");
                });
            }
            Next::Deliver(handle, request) => self.clone().deliver(id.to_owned(), request, handle),
            Next::Steer(handle, target, request) => {
                self.clone().steer(id.to_owned(), request, target, handle)
            }
            Next::Compact(handle, request) => self.clone().compact(id.to_owned(), request, handle),
            Next::Goal(handle, input, request) => {
                let manager = self.clone();
                let id = id.to_owned();
                tokio::spawn(async move {
                    let result = handle.goal(&input).await;
                    let mut local = manager.local.lock().unwrap();
                    if let Err(error) = &result
                        && let Some(receipt) = local
                            .sessions
                            .get_mut(&id)
                            .and_then(|session| session.receipts.get_mut(&request))
                    {
                        receipt.error = Some(error.to_string());
                    }
                    let state = if result.is_ok() {
                        "completed"
                    } else {
                        "failed"
                    };
                    let _ = local.finish_receipt(&id, &request, state);
                });
            }
            Next::Rewind(handle, input, request) => {
                self.clone().rewind(id.to_owned(), request, input, handle)
            }
            Next::Interrupt(handle, target) => {
                let manager = self.clone();
                let id = id.to_owned();
                tokio::spawn(async move {
                    let result = handle.interrupt(&target).await;
                    let state = match &result {
                        Ok(_) => "completed",
                        Err(e) if e.kind() == io::ErrorKind::InvalidInput => "failed",
                        Err(_) => "unknown",
                    };
                    let mut local = manager.local.lock().unwrap();
                    if !local.sessions[&id]
                        .handle
                        .as_ref()
                        .is_some_and(|current| current.same_process(&handle))
                    {
                        return;
                    }
                    let _ = local.finish_receipt(&id, &request, state);
                    // A settled interrupt returns the session to idle or the next turn.
                    if matches!(state, "completed" | "failed") {
                        manager.advance(&mut local, &id, false);
                    }
                });
            }
        }
        Ok(receipt)
    }

    /// Pi's process keeps the last thinking level. Remember the level it started with
    /// so a later message that omits reasoning can put that default back.
    fn remember_launch_reasoning(
        &self,
        local: &mut Local,
        id: &str,
        handle: &runtime::Handle,
    ) -> io::Result<()> {
        let Some(level) = handle.launch_baseline() else {
            return Ok(());
        };
        let current = local.sessions[id].reasoning.as_deref();
        if current == Some(level.as_str()) {
            return Ok(());
        }
        let data = if current.is_some() {
            json!({"reasoning": level, "clamped": true})
        } else {
            json!({"reasoning": level})
        };
        local.append(id, "launch_reasoning", data, None)?;
        Ok(())
    }

    /// Record the start of a queued or immediate turn; dequeues the request. A paused browser resumes first (#610).
    fn begin_turn(&self, local: &mut Local, id: &str, request: &str) -> io::Result<()> {
        local.browser_turn();
        let acp_checkpoint = if let Some(session) = local.sessions.get_mut(id) {
            session.turn_tokens = (!session.tokens_restored).then_some(session.tokens);
            session.harness.is_acp() && session.prompts.contains_key(request)
        } else {
            false
        };
        local.append(
            id,
            "state",
            json!({"state":SessionState::StartingTurn,"request_id":request}),
            None,
        )?;
        if acp_checkpoint {
            local.append(
                id,
                "checkpoint",
                json!({"kind":"turn","id":request,"request_id":request}),
                None,
            )?;
        }
        Ok(())
    }

    /// Deliver one prompt to the harness and record the outcome. On rejection the
    /// turn never began, so advance to the next queued prompt.
    fn deliver(self: Arc<Self>, id: String, request: String, handle: runtime::Handle) {
        tokio::spawn(async move {
            let (input, reasoning, harness) = {
                let mut local = self.local.lock().unwrap();
                let session = local.sessions.get_mut(&id).unwrap();
                let input = prompt::latest(&session.prompts, &session.receipts, &request)
                    .cloned()
                    .unwrap_or_else(|| json!({"text":""}));
                let reasoning = prompt::reasoning(&input).or_else(|| session.reasoning.clone());
                session.turn_reasoning = Some((request.clone(), reasoning.clone()));
                // Every turn runs the session's model, whoever sent it: Claude and Hermes switch first (`set_model`).
                let mut input = input;
                if let (true, Some(tier)) = (input["service_tier"].is_null(), &session.service_tier)
                {
                    input["service_tier"] = json!(tier);
                }
                if let (runtime::Kind::Claude | runtime::Kind::Hermes, Some(model)) =
                    (session.harness, &session.model)
                {
                    input["model"] = json!(model);
                }
                if session.harness == runtime::Kind::Claude {
                    match state::auto_compact_window_update(&input) {
                        Some(Some(window)) => input["auto_compact_window"] = json!(window),
                        Some(None) => {
                            if let Some(fields) = input.as_object_mut() {
                                fields.remove("auto_compact_window");
                            }
                        }
                        None => {
                            if let Some(window) = session.auto_compact_window {
                                input["auto_compact_window"] = json!(window);
                            }
                        }
                    }
                }
                (input, reasoning, session.harness)
            };
            let input = prompt::with_sent_time(input, now_ms(), harness);
            let (input, notice) = prompt::with_notice(&self.config.state_dir, input);
            // A switched session's first prompt carries the note on its history, whoever sends it (#237).
            let (input, handed) = prompt::with_session_note(&self.config.state_dir, &id, input);
            // The stored handle keeps the launch level. This copy is only for the turn being started.
            let handle = handle.with_reasoning(reasoning);
            let result = async {
                handle.prepare_turn().await?;
                handle.send_prompt(&request, &input).await
            }
            .await;
            if let (Err(_), Some(note)) = (&result, &notice) {
                prompt::put_back_notice(&self.config.state_dir, note);
            }
            if let (Err(_), Some(note)) = (&result, &handed) {
                prompt::add_session_note(&self.config.state_dir, &id, note);
            }
            let state = match &result {
                Ok(_) => "delivered",
                Err(e) if e.kind() == io::ErrorKind::InvalidInput => "failed",
                Err(_) => "unknown",
            };
            let mut local = self.local.lock().unwrap();
            if !local.sessions[&id]
                .handle
                .as_ref()
                .is_some_and(|current| current.same_process(&handle))
            {
                return;
            }
            for warning in result.as_ref().map(Vec::as_slice).unwrap_or_default() {
                let mut data = warning.clone();
                data["request_id"] = json!(request);
                let _ = local.append(&id, "prompt_warning", data, None);
            }
            if let Err(error) = &result
                && let Some(receipt) = local
                    .sessions
                    .get_mut(&id)
                    .and_then(|session| session.receipts.get_mut(&request))
            {
                receipt.error = Some(error.to_string());
            }
            let _ = local.finish_receipt(&id, &request, state);
            if result.is_err_and(|e| e.kind() == io::ErrorKind::InvalidInput)
                && local.sessions.get(&id).is_some_and(|s| {
                    s.current_request.as_deref() == Some(&request) && s.close_request.is_none()
                })
            {
                self.advance(&mut local, &id, true);
            }
        });
    }

    fn steer(
        self: Arc<Self>,
        id: String,
        request: String,
        target: String,
        handle: runtime::Handle,
    ) {
        tokio::spawn(async move {
            let (text, interrupt) = {
                let local = self.local.lock().unwrap();
                local.sessions[&id]
                    .receipts
                    .get(&request)
                    .map(|receipt| {
                        (
                            receipt.input["text"]
                                .as_str()
                                .unwrap_or_default()
                                .to_owned(),
                            receipt.input["interrupt"].as_bool().unwrap_or(false),
                        )
                    })
                    .unwrap_or_default()
            };
            let result = handle.steer(&target, &text, interrupt).await;
            let state = match &result {
                Ok(_) => "completed",
                Err(e) if e.kind() == io::ErrorKind::InvalidInput => "failed",
                Err(_) => "unknown",
            };
            let mut local = self.local.lock().unwrap();
            if !local.sessions[&id]
                .handle
                .as_ref()
                .is_some_and(|current| current.same_process(&handle))
            {
                return;
            }
            if let Err(error) = &result
                && let Some(receipt) = local
                    .sessions
                    .get_mut(&id)
                    .and_then(|session| session.receipts.get_mut(&request))
            {
                receipt.error = Some(error.to_string());
            }
            let _ = local.finish_receipt(&id, &request, state);
            // The turn has the report now, so its queued copy goes (`wait_for_reports`).
            let joins = (local.sessions[&id].receipts.get(&request))
                .and_then(|r| Some(r.input["joins"].as_str()?.to_owned()));
            if let Some(report) = joins.filter(|_| state == "completed") {
                let _ = local.finish_receipt(&id, &report, "cancelled");
            }
        });
    }

    fn compact(self: Arc<Self>, id: String, request: String, handle: runtime::Handle) {
        tokio::spawn(async move {
            let result = handle.compact().await;
            let state = match &result {
                Ok(_) => "delivered",
                Err(e) if e.kind() == io::ErrorKind::InvalidInput => "failed",
                Err(_) => "unknown",
            };
            let mut local = self.local.lock().unwrap();
            if !local.sessions[&id]
                .handle
                .as_ref()
                .is_some_and(|current| current.same_process(&handle))
            {
                return;
            }
            let reason = result.as_ref().err().map(ToString::to_string);
            if state == "delivered" {
                let _ = local.finish_receipt(&id, &request, state);
                return;
            }
            // Refused or lost, the agent moves on: its follow-up says so (`end_compaction`).
            let _ = self.end_compaction(&mut local, &id, &request, state, reason);
            self.advance(&mut local, &id, false);
        });
    }

    fn rewind(self: Arc<Self>, id: String, request: String, input: Value, handle: runtime::Handle) {
        tokio::spawn(async move {
            let result = self.rewind_native(&id, &request, &input, &handle).await;
            let mut local = self.local.lock().unwrap();
            // The original agent can die while its replacement starts: its exit left this rewind open, so nothing
            // else ends it (#4166).
            let session = &local.sessions[&id];
            let orphaned =
                session.handle.is_none() && session.rewind_request.as_deref() == Some(&request);
            if !orphaned
                && !(session.handle.as_ref()).is_some_and(|current| current.same_process(&handle))
            {
                return;
            }
            match result {
                Ok(_) => {} // The adapter's ordered rewind_ready event commits the identity before capture or dispatch.
                Err(RewindError::Failed(error)) => {
                    if let Some(receipt) = local
                        .sessions
                        .get_mut(&id)
                        .and_then(|session| session.receipts.get_mut(&request))
                    {
                        receipt.error = Some(error.to_string());
                    }
                    let _ = local.finish_receipt(&id, &request, "failed");
                    if orphaned {
                        let _ =
                            settle_orphaned_rewind(&mut local, &id, &request, self.is_stopping());
                    } else {
                        let _ =
                            local.append(&id, "rewind_failed", json!({"request_id":request}), None);
                        self.advance(&mut local, &id, false);
                    }
                }
                Err(RewindError::Unknown(error)) => {
                    if let Some(receipt) = local
                        .sessions
                        .get_mut(&id)
                        .and_then(|session| session.receipts.get_mut(&request))
                    {
                        receipt.error = Some(error.to_string());
                    }
                    let _ = local.finish_receipt(&id, &request, "unknown");
                    if orphaned {
                        let _ =
                            settle_orphaned_rewind(&mut local, &id, &request, self.is_stopping());
                    }
                }
            }
        });
    }

    async fn rewind_native(
        self: &Arc<Self>,
        id: &str,
        request: &str,
        input: &Value,
        handle: &runtime::Handle,
    ) -> std::result::Result<Value, RewindError> {
        let mut config = self.config.clone();
        let (workspace, earlier, harness) = {
            let local = self.local.lock().unwrap();
            let session = &local.sessions[id];
            let workspace = session.workspace.clone().ok_or_else(|| {
                RewindError::Failed(io::Error::other("session workspace missing"))
            })?;
            (workspace, session.continued.clone(), session.harness)
        };
        config.repository = workspace.path.canonicalize().map_err(RewindError::Failed)?;
        // ACP harnesses lack native rewind: prepare prior chat history up to `before` for the fresh replacement session.
        let acp_history = if harness.is_acp() {
            let before = input["before"]
                .as_str()
                .filter(|id| !id.is_empty())
                .filter(|_| input["fork"] != true)
                .ok_or_else(|| {
                    RewindError::Failed(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "ACP rewind requires a message checkpoint",
                    ))
                })?;
            let history = self
                .history_markdown_before(id, earlier.as_ref(), Some(before))
                .await
                .map_err(RewindError::Failed)?;
            Some(history)
        } else {
            None
        };
        let Some((replacement, events)) = handle
            .rewind_replacement(&config, input)
            .map_err(RewindError::Failed)?
        else {
            return handle.rewind(input).await.map_err(|error| {
                if error.kind() == io::ErrorKind::InvalidInput {
                    RewindError::Failed(error)
                } else {
                    RewindError::Unknown(error)
                }
            });
        };
        let result: std::result::Result<Value, RewindError> = async {
            // Anything failing before `handle.request_shutdown()` leaves the live agent untouched, so fail cleanly.
            let native = replacement
                .start_session()
                .await
                .map_err(RewindError::Failed)?;
            let path = replacement.native_location().map_err(RewindError::Failed)?;
            let acp_note = match acp_history {
                Some(Some((full, tail))) => {
                    let history_path = self
                        .workspaces
                        .attach(
                            &workspace,
                            request,
                            HISTORY_FILE,
                            "file",
                            axum::body::Body::from(full),
                            &self.storage,
                        )
                        .await
                        .ok()
                        .and_then(|written| written["path"].as_str().map(str::to_owned))
                        .ok_or_else(|| {
                            RewindError::Failed(io::Error::other(
                                "could not write conversation history before rewind",
                            ))
                        })?;
                    Some(Some(format!(
                        "<cloudroom_custom_instructions>\n[Cloudroom] The user edited an earlier message, so you are continuing this conversation in a fresh session from that point. The conversation up to here is in {history_path}: user messages and agent replies, without tool output. Read it before you reply, treat it as your own history, check the workspace for the current state, and don't redo finished work.\n\nThe latest messages:\n\n{tail}\n</cloudroom_custom_instructions>"
                    )))
                }
                Some(None) => Some(None),
                None => None,
            };
            handle.request_shutdown();
            // Let the original recorder drain before changing its native-history cursor.
            tokio::time::timeout(Duration::from_secs(30), async {
                loop {
                    if self.local.lock().unwrap().sessions[id].handle.is_none() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await
            .map_err(|_| {
                RewindError::Unknown(io::Error::other(
                    "original harness did not finish recording before rewind",
                ))
            })?;
            {
                let mut local = self.local.lock().unwrap();
                if self.is_stopping()
                    || local.sessions[id].rewind_request.as_deref() != Some(request)
                {
                    return Err(RewindError::Unknown(io::Error::other(
                        "rewind ownership changed",
                    )));
                }
                local.sessions.get_mut(id).unwrap().handle = Some(replacement.clone());
                local.sessions.get_mut(id).unwrap().ready = true;
                local.sessions.get_mut(id).unwrap().awaken();
                local
                    .append(id, "harness", json!({"pid":replacement.pid()}), None)
                    .map_err(RewindError::Unknown)?;
            }
            if let Some(note) = &acp_note {
                match note {
                    Some(text) => prompt::add_session_note(&self.config.state_dir, id, text),
                    None => prompt::clear_session_note(&self.config.state_dir, id),
                }
            }
            {
                let mut local = self.local.lock().unwrap();
                self.record_native_locked(
                    &mut local,
                    id,
                    &replacement,
                    runtime::Event::Record {
                        kind: "rewind_ready",
                        data: json!({"id":native,"path":path,"cursor":{"offset":0}}),
                        native: None,
                    },
                    None,
                )
            }
            .map_err(|_| {
                RewindError::Unknown(io::Error::other("could not persist replacement identity"))
            })?;
            self.watch_events(id.to_owned(), replacement.clone(), events);
            Ok(json!({"id":native,"path":path}))
        }
        .await;
        if result.is_err() {
            replacement.request_shutdown();
        }
        result
    }

    /// Antigravity's 24 MiB inline media limit (`mediaresolve`) permanently poisons that native session: text-only
    /// follow-ups and `/compact` both fail on the same historical media step. Move to a fresh text-only Antigravity
    /// session with the conversation transcript attached, then continue once.
    fn recover_media_budget(
        self: Arc<Self>,
        id: String,
        failed_request: String,
        poisoned: runtime::Handle,
        plan_only: bool,
    ) {
        tokio::spawn(async move {
            let (workspace, earlier) = {
                let local = self.local.lock().unwrap();
                let Some(session) = local.sessions.get(&id) else {
                    return;
                };
                (session.workspace.clone(), session.continued.clone())
            };
            // Bounded so it passes `workspace::valid_id` (64 chars) whatever the failed request ID's length.
            let recovery_id = format!("media_recover_{}", now_ms());
            let custom_instructions = self.latest_user_custom_instructions(&id).await;
            let history = self.history_markdown(&id, earlier.as_ref()).await;
            let history_path = match (&workspace, &history) {
                (Some(folder), Some((full, _))) => self
                    .workspaces
                    .attach(
                        folder,
                        &recovery_id,
                        HISTORY_FILE,
                        "file",
                        axum::body::Body::from(full.clone()),
                        &self.storage,
                    )
                    .await
                    .ok()
                    .and_then(|written| written["path"].as_str().map(str::to_owned)),
                _ => None,
            };
            let mut local = self.local.lock().unwrap();
            let Some(session) = local.sessions.get_mut(&id) else {
                return;
            };
            session.recovering_media = false;
            // Require that this failed request still owns the session and that essential history survived.
            let history_ok = match (&history, history_path.as_deref()) {
                (Some(_), Some(_)) => true,
                (Some((full, _)), None) => full.len() <= TAIL_CHARS,
                (None, _) => false,
            };
            // Only the failed turn may bypass `advance`'s active-turn guard; a newer turn must keep running.
            let owns_turn = session.current_request.as_deref() == Some(failed_request.as_str());
            let unchanged = !self.is_stopping()
                && session.close_request.is_none()
                && session.rewind_request.is_none()
                && session.harness == runtime::Kind::Antigravity
                && owns_turn
                && !session.queue_paused
                && session
                    .handle
                    .as_ref()
                    .is_none_or(|current| current.same_process(&poisoned));
            if !unchanged || !history_ok {
                self.advance(&mut local, &id, owns_turn);
                return;
            }
            let intro = "Your previous Antigravity session hit the 24 MiB inline media limit, so Cloudroom automatically continued this thread in a fresh text-only session (prior inline media was dropped). Never call read_file on large raw videos or images — extract small frames with ffmpeg or resize/compress them under 4 MB first.";
            let mut note = match (history_path.as_deref(), history.as_ref()) {
                (Some(path), Some((_, tail))) => format!(
                    "<cloudroom_custom_instructions>\n[Cloudroom] {intro} The full conversation so far is in {path}: user messages and agent replies, without tool output. Read it before you reply, treat it as your own history, check the workspace for the current state, and don't redo finished work.\n\nThe latest messages:\n\n{tail}\n</cloudroom_custom_instructions>"
                ),
                (None, Some((_, tail))) => format!(
                    "<cloudroom_custom_instructions>\n[Cloudroom] {intro} Treat the messages below as your own history, check the workspace for the current state, and don't redo finished work.\n\nThe latest messages:\n\n{tail}\n</cloudroom_custom_instructions>"
                ),
                _ => unreachable!("checked history_ok"),
            };
            if let Some(custom) = custom_instructions {
                note = format!("{custom}\n\n{note}");
            }
            let reset = json!({
                "reason": "media_budget_exceeded",
                "message": "Antigravity hit its 24 MiB inline media limit — continued in a fresh text-only session.",
            });
            if local.append(&id, "session_reset", reset, None).is_err() {
                self.advance(&mut local, &id, true);
                return;
            }
            prompt::add_session_note(&self.config.state_dir, &id, &note);
            if local.sessions[&id].queue.is_empty() {
                let mut input = json!({
                    "text": "Continue from the last user message. Your previous Antigravity session hit the 24 MiB inline media limit, so Cloudroom moved this thread into a fresh text-only session.",
                    "media_recovery": true,
                });
                if plan_only {
                    input["plan_only"] = json!(true);
                }
                let receipt = Receipt {
                    request_id: recovery_id,
                    command: "prompt".into(),
                    input,
                    state: "accepted".into(),
                    model: None,
                    provider: None,
                    workspace: None,
                    error: None,
                };
                if let Ok(data) = serde_json::to_value(&receipt)
                    && local.append(&id, "receipt", data, None).is_err()
                {
                    self.advance(&mut local, &id, true);
                    return;
                }
            }
            if local.sessions[&id].handle.is_some() {
                self.release(&mut local, &id);
            } else {
                let _ = self.wake(&mut local, &id);
            }
        });
    }

    /// Move a ready session to its next turn: dispatch the next queued prompt, wait
    /// out a pending interrupt, or return to idle. `turn_ended` bypasses the active
    /// turn guard when the just-finished turn is the reason for advancing.
    fn advance(self: &Arc<Self>, local: &mut Local, id: &str, turn_ended: bool) {
        // A start, a resume (a Teleport back lands as one) and a restore all end here: a parent thread this session runs
        // now gets its shared children's reports again (#4118).
        self.watch_children(local, Some(id));
        self.advance_queue(local, id, turn_ended, None);
    }

    fn advance_queue(
        self: &Arc<Self>,
        local: &mut Local,
        id: &str,
        turn_ended: bool,
        cleared: Option<&str>,
    ) {
        if turn_ended && let Some(workspace) = &local.sessions[id].workspace {
            self.repo_sync.nudge(&workspace.path);
        }
        if local.sessions[id].state == SessionState::Sleeping {
            let _ = self.wake(local, id);
            return;
        }
        let session = &local.sessions[id];
        if session.close_request.is_some()
            || session.rewind_request.is_some()
            || session.recovering_media
            || !session.ready
            || self.is_stopping()
        {
            return;
        }
        if !turn_ended && session.current_request.is_some() {
            return; // a turn is still active; wait for its completion
        }
        if session.interrupt_pending() {
            let _ = local.append(
                id,
                "state",
                json!({"state":SessionState::Interrupting}),
                None,
            );
            return;
        }
        // Agent Zero refuses the next prompt after a cancel and its commands outlive it: once its Stop settles, the
        // freeing that Stop asked for (`stop_frees`) runs first, so queued work wakes a fresh bridge (ADR 20261116-153548).
        if session.harness == runtime::Kind::AgentZero
            && session.sleep_pending()
            && session.can_resume()
        {
            self.release(local, id);
            return;
        }
        // A waiting compaction runs now, before queued messages. A stop cancels it, and so does a loop run's guard
        // once extra credits pay (ADR 0292).
        let waiting = (session.compact_request.clone()).filter(|request| {
            session
                .receipts
                .get(request)
                .is_some_and(|r| r.state == "accepted" && r.input["waiting"] == true)
        });
        if let Some(request) = waiting {
            let guarded = session.receipts[&request].input["plan_only"] == true;
            let paused = self.storage.blocks() || session.storage_paused || session.queue_paused;
            if paused || session.handle.is_none() || (guarded && self.on_credits(session.harness)) {
                let _ = self.end_compaction(local, id, &request, "interrupted", None);
            } else {
                let handle = session.handle.clone().unwrap();
                let _ = local.finish_receipt(id, &request, "running");
                let _ = local.append(id, "state", json!({"state":SessionState::Running}), None);
                self.clone().compact(id.to_owned(), request, handle);
                return;
            }
        }
        let session = &local.sessions[id];
        if self.storage.blocks()
            || session.storage_paused
            || session.queue_paused
            || session.compacting
        {
            let state = if session.compacting {
                SessionState::Running
            } else {
                SessionState::Idle
            };
            // A stopped queue is the user's call: nothing continues on its own after it.
            if session.queue_paused {
                local.sessions.get_mut(id).unwrap().switched_mid_turn = false;
            }
            let _ = local.append(id, "state", json!({"state":state}), None);
            return;
        }
        // A plan limit stopped this turn on a login the user has since replaced: a switch mid-turn, or one a
        // background job kept the agent awake through. It restarts on the new login now, ending that job, before
        // queued work fails on the old login too. Queued work then runs first, in place of "keep working".
        // A Codex switch seen only in its login file applies at its next idle restart instead, as before (#4068).
        let replaced = session.switched_mid_turn
            || (turn_ended
                && session.harness != runtime::Kind::Codex
                && (session.handle.as_ref()).is_some_and(|h| h.login_changed(&self.config)));
        if replaced && (session.usage_limited || session.login_rejected) && session.can_resume() {
            // What a rejected login refused never ran, so it still goes first.
            let queued = session.has_work() && !session.login_rejected;
            let session = local.sessions.get_mut(id).unwrap();
            session.switched_mid_turn = false;
            session.login_rejected = false;
            let _ = local.append(id, "state", json!({"state":SessionState::Idle}), None);
            if queued {
                self.release(local, id);
            } else {
                self.continue_sessions(local, vec![id.to_owned()]);
            }
            return;
        }
        if turn_ended && session.login_rejected && session.harness == runtime::Kind::Codex {
            local.sessions.get_mut(id).unwrap().login_rejected = false;
            if local.settle_pause(id, "stop").is_ok() {
                return self.advance(local, id, turn_ended);
            }
        }
        let session = &local.sessions[id];
        // Child reports and tells can pass a held Hard Queue prompt, also one released just now,
        // so an arriving report still goes first; later user messages wait behind the Hard Queue head.
        let next = session.next_queued(cleared, |r| children::report_due(local, id, r).is_some());
        // A queued `plan_only` loop run is checked again right before it starts (ADR 0292).
        if let Some(next) = next.as_ref()
            && session
                .receipts
                .get(next)
                .is_some_and(|r| r.input["plan_only"] == true)
            && self.on_credits(session.harness)
        {
            let _ = local.finish_receipt_with(id, next, "failed", Some(PLAN_ONLY_REFUSED.into()));
            local
                .sessions
                .get_mut(id)
                .unwrap()
                .queue
                .retain(|queued| queued != next);
            return self.advance(local, id, turn_ended);
        }
        let held = next.is_none() && !session.queue.is_empty();
        if let Some(next) = next
            && let Some(handle) = session.handle.clone()
            && self.begin_turn(local, id, &next).is_ok()
        {
            self.clone().deliver(id.to_owned(), next, handle);
            return;
        }
        let _ = local.append(id, "state", json!({"state":SessionState::Idle}), None);
        if held {
            self.wait_for_children(local, id);
            self.wait_for_reports(local, id);
        }
        // Kept through queued turns that still worked on the old login; dropped once the session settles.
        local.sessions.get_mut(id).unwrap().switched_mid_turn = false;
    }

    /// Reads the harness's usage and saves it. `run` is a loop run whose turn just ended: the website then gets what
    /// that turn used, for the loops' usage estimates (ADR 20261111-222523). Sent once; a lost one only leaves that run
    /// out of the estimates.
    fn snapshot_usage(
        self: Arc<Self>,
        id: String,
        handle: runtime::Handle,
        run: Option<tokens::Run>,
    ) {
        tokio::spawn(async move {
            let Ok(Some(usage)) = handle.usage().await else {
                return;
            };
            let report = {
                let mut local = self.local.lock().unwrap();
                if !local.sessions.get(&id).is_some_and(|session| {
                    session
                        .handle
                        .as_ref()
                        .is_some_and(|current| current.same_process(&handle))
                }) {
                    return;
                }
                if usage["sessionId"]
                    .as_str()
                    .is_some_and(|native| local.sessions[&id].native_id.as_deref() != Some(native))
                {
                    return;
                }
                if local.sessions[&id].harness != runtime::Kind::Pi
                    || local.sessions[&id].last_usage.as_ref() != Some(&usage)
                {
                    self.append_usage(&mut local, &id, usage);
                }
                let session = &local.sessions[&id];
                run.and_then(|run| {
                    let spent = run.spent(session.tokens)?;
                    Some(spent.report(&run, &id, session.harness, session.model.as_deref()))
                })
            };
            if let (Some(report), Some(api)) = (report, &self.history.api) {
                let _ = api.post("automation", &report).await;
            }
        });
    }

    /// Saves a `usage` reading and records the tokens spent since the last one (`tokens` diagnostics).
    fn append_usage(&self, local: &mut Local, id: &str, usage: Value) {
        let spent = local
            .sessions
            .get(id)
            .filter(|session| !session.tokens_restored)
            .and_then(|session| {
                let spent = tokens::Tokens::of(&usage, session.harness)?.since(session.tokens);
                (spent != tokens::Tokens::default()).then(|| Signal::Tokens {
                    harness: session.harness,
                    model: crate::observability::public_model(session.model.as_deref()),
                    child: session.parent_session.is_some(),
                    tokens: spent,
                })
            });
        if local.append(id, "usage", usage, None).is_ok()
            && let Some(spent) = spent
        {
            self.observability.record(spent);
        }
    }

    /// Forward a drained burst of native events into the record path, shutting the harness on the first failure.
    fn emit_native_batch(
        self: &Arc<Self>,
        id: &str,
        handle: &runtime::Handle,
        failed: &mut bool,
        events: Vec<runtime::Event>,
    ) {
        let mut local = self.local.lock().unwrap();
        if !local
            .sessions
            .get(id)
            .and_then(|s| s.handle.as_ref())
            .is_some_and(|current| current.same_process(handle))
        {
            return;
        }
        let mut pending: Vec<(&'static str, Value, Option<String>)> = Vec::new();
        let mut fail_harness = false;
        let flush = |local: &mut Local,
                     pending: &mut Vec<(&'static str, Value, Option<String>)>|
         -> Result<()> {
            if pending.is_empty() {
                return Ok(());
            }
            let (mut tokens, mut restored, harness, model, child) = {
                let s = &local.sessions[id];
                (
                    s.tokens,
                    s.tokens_restored,
                    s.harness,
                    s.model.clone(),
                    s.parent_session.is_some(),
                )
            };
            let mut written = Vec::with_capacity(pending.len());
            let result = local.append_batch(id, std::mem::take(pending), &mut written);
            for record in &written {
                if record.kind == "usage"
                    && let Some(totals) = tokens::Tokens::of(&record.data, harness)
                {
                    if !restored {
                        let spent = totals.since(tokens);
                        if spent != tokens::Tokens::default() {
                            self.observability.record(Signal::Tokens {
                                harness,
                                model: crate::observability::public_model(model.as_deref()),
                                child,
                                tokens: spent,
                            });
                        }
                    }
                    tokens = totals;
                    restored = false;
                }
            }
            result?;
            Ok(())
        };
        for event in events {
            // After a failed record, only the harness exit still matters: it settles the turn (core #55).
            if *failed && !matches!(event, runtime::Event::Exited { .. }) {
                continue;
            }
            let batchable = !*failed
                && matches!(
                    &event,
                    runtime::Event::Record { kind, .. }
                        if !matches!(*kind, "rewind_ready" | "native_identity")
                );
            if !batchable && flush(&mut local, &mut pending).is_err() && !*failed {
                *failed = true;
                fail_harness = true;
                if !matches!(event, runtime::Event::Exited { .. }) {
                    continue;
                }
            }
            if self
                .record_native_locked(
                    &mut local,
                    id,
                    handle,
                    event,
                    batchable.then_some(&mut pending),
                )
                .is_err()
                && !*failed
            {
                *failed = true;
                fail_harness = true;
            }
        }
        if !*failed && flush(&mut local, &mut pending).is_err() {
            *failed = true;
            fail_harness = true;
        }
        let shutdown = fail_harness
            .then(|| local.sessions.get(id).and_then(|s| s.handle.clone()))
            .flatten();
        drop(local);
        if let Some(handle) = shutdown {
            handle.request_shutdown();
        }
    }

    /// Forward native events into the record path, coalescing streaming deltas and draining bursts before journal fsync.
    fn watch_events(
        self: &Arc<Self>,
        id: String,
        handle: runtime::Handle,
        mut events: mpsc::Receiver<runtime::Event>,
    ) {
        const MAX_DRAIN: usize = 64;
        let hydrate = {
            let local = self.local.lock().unwrap();
            !local.transcripts.contains_key(&id)
                && local
                    .sessions
                    .get(&id)
                    .is_some_and(|s| s.state != SessionState::Closed)
        };
        if hydrate {
            let (manager, id) = (self.clone(), id.clone());
            tokio::spawn(async move {
                let _ = manager.hydrate_transcript(&id, true).await;
            });
        }
        let manager = self.clone();
        tokio::spawn(async move {
            let mut failed = false;
            let mut coalescer = coalesce::DeltaCoalescer::new();
            loop {
                let next = match coalescer.deadline() {
                    Some(deadline) => {
                        match tokio::time::timeout_at(deadline, events.recv()).await {
                            Ok(item) => item,
                            Err(_) => {
                                if let Some(event) = coalescer.flush() {
                                    manager.emit_native_batch(
                                        &id,
                                        &handle,
                                        &mut failed,
                                        vec![event],
                                    );
                                }
                                continue;
                            }
                        }
                    }
                    None => events.recv().await,
                };
                let Some(event) = next else {
                    if !failed && let Some(event) = coalescer.flush() {
                        manager.emit_native_batch(&id, &handle, &mut failed, vec![event]);
                    }
                    break;
                };
                let mut batch = Vec::new();
                if failed {
                    coalescer.clear();
                    batch.push(event);
                } else {
                    batch.extend(coalescer.push(event));
                }
                let mut received = 1usize;
                let mut closed = false;
                while received < MAX_DRAIN && batch.len() < MAX_DRAIN {
                    match events.try_recv() {
                        Ok(ev) if failed => {
                            received += 1;
                            coalescer.clear();
                            batch.push(ev);
                        }
                        Ok(ev) => {
                            received += 1;
                            batch.extend(coalescer.push(ev));
                        }
                        Err(mpsc::error::TryRecvError::Empty) => break,
                        Err(mpsc::error::TryRecvError::Disconnected) => {
                            if !failed && let Some(ev) = coalescer.flush() {
                                batch.push(ev);
                            }
                            closed = true;
                            break;
                        }
                    }
                }
                if !batch.is_empty() {
                    manager.emit_native_batch(&id, &handle, &mut failed, batch);
                }
                if failed {
                    coalescer.clear();
                }
                if closed {
                    break;
                }
            }
        });
    }

    /// Reconcile the previous service's protected workloads before admitting starts.
    /// Native handshakes then run in the background, keeping reconnects responsive.
    pub async fn restore_all(self: &Arc<Self>) -> io::Result<()> {
        runtime::reconcile(&self.config).await?;
        let mut local = self.local.lock().unwrap();
        // A session left in ProcessLost after a crash (e.g. killed mid-resume) can still hold a dead
        // harness PID, which would permanently block manual /resume (`retry_lost`), even after moving servers.
        // A failed one too, whose PID would also hold every drain for two hours after each wake (#5304).
        let stale_pids: Vec<_> = local
            .sessions
            .values()
            .filter(|s| {
                matches!(s.state, SessionState::ProcessLost | SessionState::Failed)
                    && s.handle.is_none()
                    && s.harness_pid.is_some_and(|pid| {
                        self.config.storage.is_some() || runtime::process_exited(pid)
                    })
            })
            .map(|s| s.session_id.clone())
            .collect();
        for id in stale_pids {
            local.append(&id, "harness", json!({"pid": null}), None)?;
        }
        let now = now_ms();
        let ids: Vec<_> = local
            .sessions
            .values()
            .filter(|s| s.can_resume() && s.handle.is_none())
            .map(|s| s.session_id.clone())
            .collect();
        for id in ids {
            if local.sessions[&id].restores_awake(now) {
                self.schedule_resume(&mut local, &id, false)
                    .map_err(|_| io::Error::other("cannot save recovery state"))?;
            } else if local.sessions[&id].state != SessionState::Sleeping {
                local.append(&id, "state", json!({"state":SessionState::Sleeping}), None)?;
            }
        }
        local.journal.started();
        for session in local.sessions.values() {
            if let Some(request) = session.waiting_start() {
                let (manager, id) = (self.clone(), session.session_id.clone());
                tokio::spawn(async move {
                    manager.launch(id, request).await;
                });
            }
        }
        self.watch_children(&local, None);
        self.watch_reports(&local);
        self.watch_thread_reports(&local);
        self.watch_pushes(&local);
        self.resume_continues(&local);
        self.watch_child_starts(&local);
        Ok(())
    }

    fn schedule_resume(
        self: &Arc<Self>,
        local: &mut Local,
        id: &str,
        recovery: bool,
    ) -> Result<()> {
        // Claim a crash recovery durably before spawning; a failed or interrupted attempt
        // cannot trigger an endless restart loop. Completed turns rearm recovery.
        // Planned resumes (wake, restart, teleport) leave the one crash recovery unused.
        local.append(
            id,
            "state",
            json!({"state":SessionState::Resuming,"recovery":recovery}),
            None,
        )?;
        let (manager, id) = (self.clone(), id.to_owned());
        tokio::spawn(async move {
            manager.relaunch(id).await;
        });
        Ok(())
    }

    async fn relaunch(self: Arc<Self>, id: String) {
        let crash = (self.local.lock().unwrap().sessions.get_mut(&id)).and_then(|s| s.crash.take());
        let Ok(_startup) = self.startups.acquire().await else {
            return;
        };
        let result = async {
            loop {
                {
                    let mut local = self.local.lock().unwrap();
                    if local.sessions[&id].close_request.is_some() {
                        return Ok(());
                    }
                    if self.is_stopping() {
                        local.append(
                            &id,
                            "state",
                            json!({"state":SessionState::Suspended}),
                            None,
                        )?;
                        return Ok(());
                    }
                }
                if !self.storage.blocks() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            let kind = self.local.lock().unwrap().sessions[&id].harness;
            runtime::prepare(&self.config, kind, &self.storage).await?;
            let previous = self.local.lock().unwrap().sessions[&id].harness_pid;
            if self.config.storage.is_none()
                && let Some(pid) = previous
            {
                runtime::wait_for_exit(pid).await?;
            }
            let leftover =
                (self.local.lock().unwrap().sessions.get_mut(&id)).and_then(|s| s.leftover.take());
            if let Some(old) = leftover
                && let Err(error) = old.clear().await
            {
                // Resuming anyway is on purpose. The old harness exited, so nothing left speaks for this conversation,
                // and each leftover got SIGKILL at its stop and again here (cgroup.kill, checked at startup, or the
                // marked scan): a killed process never runs its own code again, it can only finish a system call stuck
                // in the kernel. Refusing would leave the thread unusable until Core restarts (F#2015).
                eprintln!("Agent tools outlived a second cleanup; resuming anyway: {error}");
            }
            let (handle, events, native, fresh) = {
                let mut local = self.local.lock().unwrap();
                let session = &local.sessions[&id];
                if session.close_request.is_some() || self.is_stopping() {
                    return Ok(());
                }
                let kind = session.harness;
                let profile = self
                    .config
                    .harnesses
                    .get(&kind)
                    .ok_or_else(|| io::Error::other("harness not configured"))?;
                let (native, mut saved, fresh, reasoning) = if session.fresh_context {
                    (String::new(), None, true, session.reasoning.clone())
                } else {
                    let native = session
                        .native_id
                        .clone()
                        .ok_or_else(|| io::Error::other("missing native identity"))?;
                    let saved = session
                        .resume()
                        .ok_or_else(|| io::Error::other("missing native resume state"))?;
                    // An agent that never ran a turn has no saved chat: Codex writes it on the first turn. One that slept
                    // before then (a switch or project move, then 30 idle minutes) starts again fresh, losing nothing;
                    // its first prompt still carries the switch's history note.
                    let fresh = !session.has_dispatched
                        && runtime::check_resume_history(
                            kind,
                            profile,
                            &saved,
                            self.config.storage.as_ref(),
                        )
                        .is_err_and(|error| error.kind() == io::ErrorKind::NotFound);
                    let reasoning = saved.reasoning.clone();
                    (native, Some(saved), fresh, reasoning)
                };
                let mut config = self.config.clone();
                if fresh {
                    let profile = config.harnesses.get_mut(&kind).expect("checked harness");
                    if let Some(model) = saved
                        .as_ref()
                        .and_then(|s| s.model.as_ref())
                        .or(session.model.as_ref())
                    {
                        profile.model = model.clone();
                    }
                    if let Some(provider) = saved
                        .as_ref()
                        .and_then(|s| s.provider.as_ref())
                        .or(session.provider.as_ref())
                    {
                        profile.provider = Some(provider.clone());
                    }
                } else {
                    let saved = saved.as_mut().expect("checked resume state");
                    // Capture any final orphan writes after ownership reconciliation.
                    runtime::recover_records(
                        profile,
                        kind,
                        saved,
                        self.config.storage.as_ref(),
                        |event| {
                            if let runtime::Event::Record { kind, data, native } = event {
                                local.append(&id, kind, data, native)?;
                            }
                            Ok(())
                        },
                    )?;
                    saved.cursor = local.sessions[&id].native_cursor.clone();
                }
                config.repository = local.sessions[&id]
                    .workspace
                    .as_ref()
                    .ok_or_else(|| io::Error::other("session workspace missing"))?
                    .path
                    .canonicalize()?;
                let (handle, events) = runtime::Handle::spawn_guarded(
                    &config,
                    kind,
                    (!fresh).then_some(saved).flatten(),
                    local.sessions[&id].command_guard_enabled(),
                    local.sessions[&id].strip_ai_co_authors(),
                    crate::workspace::repo_sync::RepoSync::prompt(
                        &config.repository,
                        local.sessions[&id].system_prompt(),
                    ),
                    local.sessions[&id].room_env(),
                )?;
                let handle = if fresh {
                    handle.with_reasoning(reasoning)
                } else {
                    handle
                }
                .with_codex_context_window(local.sessions[&id].codex_context_window());
                // Cleared only once this Claude starts, so a failed start's retry still says it (#2268).
                let ended = prompt::ended_tasks(&self.config.state_dir, &id);
                let handle = handle.with_start_note(ended);
                local.sessions.get_mut(&id).unwrap().handle = Some(handle.clone());
                local.append(&id, "harness", json!({"pid":handle.pid()}), None)?;
                (handle, events, native, fresh)
            };
            self.watch_events(id.clone(), handle.clone(), events);
            let started = handle.start_session().await?;
            let native = if fresh { started } else { native };
            let mut local = self.local.lock().unwrap();
            self.remember_launch_reasoning(&mut local, &id, &handle)?;
            if local.sessions[&id].close_request.is_some() || self.is_stopping() {
                return Ok(());
            }
            if local.sessions[&id].handle.is_none() {
                return Err(io::Error::other("resumed harness exited"));
            }
            local.sessions.get_mut(&id).unwrap().ready = true;
            local.sessions[&id].share_speed();
            prompt::set_ended_tasks(&self.config.state_dir, &id, None);
            local.sessions.get_mut(&id).unwrap().awaken();
            local.append(
                &id,
                "native_identity",
                handle.native_identity(&native)?,
                None,
            )?;
            local.append(&id, "state", json!({"state":SessionState::Idle}), None)?;
            let retries: Vec<_> = local.sessions[&id]
                .receipts
                .values()
                .filter(|r| r.command == "resume" && r.state == "accepted")
                .map(|r| r.request_id.clone())
                .collect();
            for request in retries {
                local
                    .finish_receipt(&id, &request, "completed")
                    .map_err(|_| io::Error::other("cannot record resume outcome"))?;
            }
            if local.sessions[&id].storage_paused {
                local.append(
                    &id,
                    "storage_recovered",
                    json!({"text":"Cloudroom: workload resumed after restart."}),
                    None,
                )?;
            }
            self.advance(&mut local, &id, true);
            Ok::<_, io::Error>(())
        }
        .await;
        if let Err(error) = result {
            if self.is_stopping() {
                return;
            }
            let mut local = self.local.lock().unwrap();
            if local.sessions[&id].close_request.is_none() {
                let check = self.recovery_check(&local.sessions[&id]);
                let (code, reason) = if error.kind() == io::ErrorKind::TimedOut {
                    (
                        "startup_timeout",
                        "Harness startup timed out; saved history and queued prompts are preserved. Retry resume when load settles.",
                    )
                } else if check["status"] == "empty" {
                    (
                        "empty_session",
                        "No saved native conversation exists and no turn was dispatched; nothing can be resumed.",
                    )
                } else if check["status"] == "missing" {
                    (
                        "missing_history",
                        "Saved native conversation is missing; refusing to replace it or replay work.",
                    )
                } else {
                    (
                        "resume_failed",
                        "Native resume failed; inspect native history and protected local harness diagnostics for this session, then retry explicitly after correcting the cause.",
                    )
                };
                let after = crash.map_or(String::new(), |crash| format!(" (after {crash})"));
                let lost = format!("{reason} Cause: {error}{after}");
                let _ = local.append(
                    &id,
                    "state",
                    json!({"state":SessionState::ProcessLost,"reason":lost,"startup_error":code}),
                    None,
                );
                if code != "startup_timeout" {
                    let _ = local.fail_pending_because(&id, Some(&lost));
                }
                let retries: Vec<_> = local.sessions[&id]
                    .receipts
                    .values()
                    .filter(|r| r.command == "resume" && r.state == "accepted")
                    .map(|r| r.request_id.clone())
                    .collect();
                for request in retries {
                    let _ = local.finish_receipt(&id, &request, "failed");
                }
            }
            if let Some(handle) = local.sessions[&id].handle.as_ref() {
                handle.request_shutdown();
            }
        }
    }

    fn record_native_locked(
        self: &Arc<Self>,
        local: &mut Local,
        id: &str,
        handle: &runtime::Handle,
        event: runtime::Event,
        pending: Option<&mut Vec<(&'static str, Value, Option<String>)>>,
    ) -> Result<()> {
        if !local.sessions[id]
            .handle
            .as_ref()
            .is_some_and(|current| current.same_process(handle))
        {
            return Ok(());
        }
        match event {
            runtime::Event::Authentication { accepted } => {
                local.sessions.get_mut(id).unwrap().login_rejected = !accepted;
                if local.sessions[id].harness == runtime::Kind::Claude {
                    self.claude_auth.request(accepted, &self.observability);
                    // A process still on a login the user has replaced must not hold the new one.
                    let old_login = (local.sessions[id].handle.as_ref())
                        .is_some_and(|h| h.login_changed(&self.config));
                    if !accepted && !old_login {
                        self.report_rejected_login();
                    }
                }
            }
            runtime::Event::ChildRequest(child) => {
                self.start_child(local, id, handle, child)?;
            }
            runtime::Event::Record {
                kind: "rewind_ready",
                mut data,
                ..
            } => {
                let request = local.sessions[id]
                    .rewind_request
                    .clone()
                    .ok_or(Error::Conflict("unexpected native replacement"))?;
                let input = local.sessions[id].receipts[&request].input.clone();
                data["request_id"] = json!(request);
                data["before"] = input["before"].clone();
                if let Some(replacement) = input.get("replacement") {
                    data["replacement"] = json!(Receipt {
                        request_id: replacement["request_id"]
                            .as_str()
                            .ok_or(Error::Conflict("invalid replacement"))?
                            .into(),
                        command: "prompt".into(),
                        input: replacement["input"].clone(),
                        state: "accepted".into(),
                        model: None,
                        provider: None,
                        workspace: None,
                        error: None,
                    });
                }
                local.append(id, "rewind", data, None)?;
                self.advance(local, id, true);
            }
            runtime::Event::Record {
                kind,
                mut data,
                native,
            } => {
                let usage = data.get("usage").cloned().filter(|value| !value.is_null());
                // An agent still on a login the user has replaced reports that old account, not the saved one.
                let old_login = || {
                    (local.sessions[id].handle.as_ref())
                        .is_some_and(|h| h.login_changed(&self.config))
                };
                // Plan limits and credits (ADR 0292). `plan_ok` only ends holds; it is not history.
                if kind == "plan_ok" {
                    if let Some(harness) = data["harness"].as_str().filter(|_| !old_login()) {
                        self.clear_plan(harness, false);
                    }
                    return Ok(());
                }
                if kind == "rate_limits" && old_login() {
                    return Ok(());
                }
                let current = local.sessions[id].current_request.clone();
                // A loop run its provider refused moves to the other provider on the website (ADR 20261119-091500).
                // It is not history.
                if kind == "refused" {
                    if let Some(request) = current.filter(|request| tokens::loop_run(request)) {
                        let report = json!({"action":"refused","request":request,"session":id,"harness":data["harness"]});
                        let this = self.clone();
                        tokio::spawn(async move {
                            if let Some(api) = &this.history.api {
                                let _ = api.post("automation", &report).await;
                            }
                        });
                    }
                    return Ok(());
                }
                // The running turn's guard; the harness's own continuation turns keep the guard of the turn they follow.
                let plan_only = current.is_some() && local.sessions[id].guarded_turn;
                if kind == "usage_limited" && plan_only {
                    data["plan_only"] = json!(true);
                }
                if matches!(kind, "usage_limited" | "plan_credits")
                    && data["model_only"] != true
                    && !old_login()
                {
                    self.report_limit(&data, kind == "plan_credits");
                }
                // A loop run that must not spend extra credits stops at their first sign (ADR 0292).
                if kind == "plan_credits"
                    && plan_only
                    && let Some(request) = current
                    && local.sessions[id].credits_stop.as_ref() != Some(&request)
                {
                    local.sessions.get_mut(id).unwrap().credits_stop = Some(request.clone());
                    self.clone()
                        .stop_for_credits(id.to_owned(), request, handle.clone());
                }
                if kind == "usage" && local.sessions[id].harness == runtime::Kind::Pi {
                    let latest = pending
                        .as_deref()
                        .and_then(|records| {
                            records
                                .iter()
                                .rev()
                                .find(|(k, _, _)| *k == "usage")
                                .map(|(_, v, _)| v)
                        })
                        .or(local.sessions[id].last_usage.as_ref());
                    if latest == Some(&data) {
                        return Ok(());
                    }
                }
                if let Some(pending) = pending {
                    pending.push((kind, data, native));
                    if let Some(usage) = usage {
                        pending.push(("usage", usage, None));
                    }
                } else {
                    local.append(id, kind, data, native)?;
                    if let Some(usage) = usage {
                        self.append_usage(local, id, usage);
                    }
                }
            }
            runtime::Event::Background {
                bash,
                tasks,
                closing,
            } => {
                let session = local.sessions.get_mut(id).unwrap();
                session.background_bash(bash);
                session.list_tasks(tasks, closing);
            }
            runtime::Event::Compacted { status } => {
                if let Some(request) = local.sessions[id].compact_request.clone() {
                    let status = match status.as_str() {
                        "completed" => "completed",
                        "interrupted" => "interrupted",
                        _ => "failed",
                    };
                    if status == "failed" {
                        local
                            .sessions
                            .get_mut(id)
                            .unwrap()
                            .receipts
                            .get_mut(&request)
                            .unwrap()
                            .error = Some("Context compaction failed; see native history".into());
                    }
                    self.end_compaction(local, id, &request, status, None)?;
                    self.clone()
                        .snapshot_usage(id.to_owned(), handle.clone(), None);
                    self.advance(local, id, false);
                }
            }
            runtime::Event::Started {
                request,
                native_turn,
                auto,
            } => {
                let session = &local.sessions[id];
                // A turn the harness began itself gets a receipt, so it can finish, stop and recover like a prompt.
                if auto
                    && session.ready
                    && session.current_request.is_none()
                    && session.close_request.is_none()
                    && session.rewind_request.is_none()
                    && !session.compacting
                {
                    let receipt = Receipt {
                        request_id: request.clone(),
                        command: "auto".into(),
                        // Its end reaches a parent (#217); older `auto` receipts lack this, so they never do.
                        input: json!({"report":true}),
                        state: "running".into(),
                        model: None,
                        provider: None,
                        workspace: None,
                        error: None,
                    };
                    let receipt = serde_json::to_value(receipt).map_err(io::Error::other)?;
                    local.append(id, "receipt", receipt, None)?;
                    self.begin_turn(local, id, &request)?;
                    // A guarded run's own continuation stops at once while its harness is known to be on credits.
                    let session = &local.sessions[id];
                    if session.guarded_turn && self.on_credits(session.harness) {
                        local.sessions.get_mut(id).unwrap().credits_stop = Some(request.clone());
                        self.clone().stop_for_credits(
                            id.to_owned(),
                            request.clone(),
                            handle.clone(),
                        );
                    }
                }
                let session = &local.sessions[id];
                if !session.ready || session.current_request.as_deref() != Some(&request) {
                    return Ok(());
                }
                let state = if session.close_request.is_some() {
                    SessionState::Closing
                } else {
                    SessionState::Running
                };
                let data = json!({"state":state,"request_id":request,"turn_id":native_turn});
                local.append(id, "state", data, None)?;
            }
            runtime::Event::Finished {
                request,
                status,
                mut error,
                text,
            } => {
                // Only a loop that will fire may promise a resume time.
                if local.sessions[id].limit_resumes >= accounts::MAX_RESUMES {
                    error = error.map(accounts::unpromise);
                }
                // A `plan_only` turn stopped for extra credits says so, once it really ended without completing.
                if local.sessions[id].credits_stop.as_deref() == Some(&request) {
                    local.sessions.get_mut(id).unwrap().credits_stop = None;
                    if status != "completed" {
                        error = Some(PLAN_ONLY_STOPPED.into());
                    }
                }
                if local.sessions[id].current_request.as_deref() == Some(&request) {
                    let session = &local.sessions[id];
                    let checkpoint = session
                        .current_turn
                        .clone()
                        .map(|turn| json!({"kind":"turn","id":turn,"request_id":request}));
                    if let Some(checkpoint) = checkpoint {
                        let _ = local.append(id, "checkpoint", checkpoint, None);
                    }
                    // A loop run reports what its own turn used. Not when unsure: its start's totals are unknown, or a
                    // queued prompt starts at once and its tokens could blur with this turn's.
                    let session = local.sessions.get_mut(id).ok_or(Error::NotFound)?;
                    let run = session
                        .turn_tokens
                        .take()
                        .filter(|_| tokens::loop_run(&request) && session.queue.is_empty())
                        .map(|base| tokens::Run {
                            request: request.clone(),
                            base,
                            completed: status == "completed",
                        });
                    self.clone()
                        .snapshot_usage(id.to_owned(), handle.clone(), run);
                    if let Some(request) = local.sessions[id].current_request.clone() {
                        let session = local.sessions.get(id).ok_or(Error::NotFound)?;
                        if status == "completed"
                            && (session.parent_session.is_some()
                                || session.parent_thread().is_some())
                        {
                            // Saved before the turn completes, so `thread output` and the parent's notice still have
                            // it once the child sleeps or Core restarts (#339). An empty one never pushes out a reply
                            // still owed to the parent (#217).
                            let replied = !text.trim().is_empty();
                            if replied {
                                children::save_reply(&self.config.state_dir, id, &request, &text);
                                local.append(
                                    id,
                                    "child_reply",
                                    json!({"request_id":request,"text":children::capped_reply(&text)}),
                                    None,
                                )?;
                            }
                            // A self-started turn's receipt keeps whether it replied, so its report never depends on
                            // the few replies kept (#217).
                            let session = local.sessions.get_mut(id).ok_or(Error::NotFound)?;
                            if let Some(r) = session.receipts.get_mut(&request)
                                && r.command == "auto"
                            {
                                r.input["replied"] = json!(replied);
                            }
                        }
                        // A top-level thread's completed turn tells the phone its reply's first line (relay.rs
                        // `next_push`): a prompt's, or one the agent began itself that replied (a Codex goal step
                        // that says nothing stays quiet). A failed or lost one gets its error's in
                        // `finish_receipt_with`. Older Cores' receipts lack it, so they never push.
                        let session = local.sessions.get_mut(id).ok_or(Error::NotFound)?;
                        let top =
                            session.parent_session.is_none() && session.parent_thread().is_none();
                        if top
                            && status == "completed"
                            && let Some(r) = session.receipts.get_mut(&request)
                            && (r.command == "prompt"
                                || (r.command == "auto" && !text.trim().is_empty()))
                        {
                            r.input["push"] = json!(relay::first_line(&text, 180));
                        }
                        // Opt-in soft-refusal check for Cloud loops (ADR 20261217-090337): free local prefilter here;
                        // the website checks the user's opt-in setting before calling Jev.
                        if status == "completed"
                            && tokens::loop_run(&request)
                            && session.provider.as_deref() != Some("uncensored")
                            && soft_refusal_candidate(&text)
                        {
                            let prompt_text =
                                prompt::latest(&session.prompts, &session.receipts, &request)
                                    .map(|input| prompt::visible_text(&prompt::text(input)))
                                    .unwrap_or_default();
                            let report = json!({
                                "action": "soft_refusal",
                                "request": request,
                                "session": id,
                                "harness": session.harness,
                                "prompt": truncate_chars(&prompt_text, 2_000),
                                "reply": truncate_chars(&text, 2_000),
                            });
                            let this = self.clone();
                            tokio::spawn(async move {
                                if let Some(api) = &this.history.api {
                                    let _ = api.post("automation", &report).await;
                                }
                            });
                        }
                        let media_poisoned = session.harness == runtime::Kind::Antigravity
                            && status == "failed"
                            && error
                                .as_deref()
                                .is_some_and(runtime::antigravity::media_budget_error);
                        let already_recovered = request.starts_with("media_recover_")
                            || session
                                .receipts
                                .get(&request)
                                .is_some_and(|r| r.input["media_recovery"] == true);
                        let has_prompt_text =
                            prompt::latest(&session.prompts, &session.receipts, &request)
                                .is_some_and(|input| {
                                    !prompt::visible_text(&prompt::text(input)).is_empty()
                                });
                        let auto_recover_media = media_poisoned
                            && !already_recovered
                            && has_prompt_text
                            && !self.is_stopping()
                            && session.close_request.is_none()
                            && !session.queue_paused
                            && !session.recovering_media
                            && session.workspace.is_some();
                        if auto_recover_media {
                            error = Some(runtime::antigravity::MEDIA_BUDGET_RECOVERY_ERROR.into());
                        } else if media_poisoned {
                            error = Some(runtime::antigravity::MEDIA_BUDGET_FINAL_ERROR.into());
                        }
                        let plan_only = session
                            .receipts
                            .get(&request)
                            .is_some_and(|r| r.input["plan_only"] == true);
                        local.finish_receipt_with(id, &request, &status, error)?;
                        if auto_recover_media {
                            // Latched only once the receipt is saved, so a failed write never leaves it stuck.
                            if let Some(session) = local.sessions.get_mut(id) {
                                session.recovering_media = true;
                            }
                            self.clone().recover_media_budget(
                                id.to_owned(),
                                request.clone(),
                                handle.clone(),
                                plan_only,
                            );
                        }
                    }
                    self.advance(local, id, true);
                }
            }
            runtime::Event::Exited {
                reason,
                expected,
                cleaned_up,
                details,
            } => {
                // Signal 9 that Core didn't send, with the kernel's OOM kill count up: the sandbox ran out of memory.
                let out_of_memory = details.code.is_none()
                    && details.signal == Some(9)
                    && !details.killed
                    && oom_kills_grew();
                let exit = match (details.code, details.signal) {
                    (Some(code), _) => format!("exit code {code}"),
                    // Core's own kill is signal 9 too; saying so keeps it from reading as out of memory.
                    (None, Some(_)) if details.killed => "stopped by Core".into(),
                    (None, Some(_)) if out_of_memory => "out of memory".into(),
                    (None, Some(signal)) => format!("signal {signal}"),
                    _ => "no exit status".into(),
                };
                let stderr = stderr_tail(details.stderr());
                let cause = details.cause.clone();
                let diagnostic_id = self.observability.agent_exit(
                    Some(id),
                    local.sessions[id].harness,
                    reason,
                    expected,
                    details,
                );
                // Its background tasks end with it; the next Claude's start note says which, once (#2268). A rewind's
                // replacement has started already, so it says nothing. A started Claude that lists none leaves no note,
                // not even a drain's; one that never started keeps the note it was to start with.
                let session = local.sessions.get_mut(id).ok_or(Error::NotFound)?;
                let started = session.ready || session.releasing;
                match session.ended_tasks_note(cleaned_up) {
                    Some(note)
                        if session.close_request.is_none()
                            && session.rewind_request.is_none()
                            && !session.fresh_context =>
                    {
                        prompt::set_ended_tasks(&self.config.state_dir, id, Some(&note));
                    }
                    None if started => prompt::set_ended_tasks(&self.config.state_dir, id, None),
                    _ => {}
                }
                // An unconfirmed steer dies with its agent: its late answer is dropped (`same_process`). Settling it
                // lets a child notice it carried fall back to the queue, even across a rewind (#1579).
                let steers: Vec<_> = (local.sessions[id].receipts.values())
                    .filter(|r| r.command == "steer" && r.state == "accepted")
                    .map(|r| r.request_id.clone())
                    .collect();
                for request in steers {
                    local.finish_receipt(id, &request, "unknown_after_restart")?;
                }
                // Codex and Pi rewind inside this agent, and a rewind that already gave up waited only for its late
                // answer: with this agent gone nothing can finish it, so it ends here or blocks every command (#4166).
                let session = &local.sessions[id];
                if let Some(request) = session.rewind_request.clone()
                    && (matches!(session.harness, runtime::Kind::Codex | runtime::Kind::Pi)
                        || session
                            .receipts
                            .get(&request)
                            .is_some_and(|r| r.state != "accepted"))
                {
                    let reason = Some("the agent stopped".to_owned());
                    local.finish_receipt_with(id, &request, "unknown_after_restart", reason)?;
                    // Lost, never idle, until the exit's own state follows: as on `main`, no automatic recovery.
                    let lost = json!({"request_id":request,"state":SessionState::ProcessLost});
                    local.append(id, "rewind_failed", lost, None)?;
                }
                if expected && cleaned_up && local.sessions[id].rewind_request.is_some() {
                    let session = local.sessions.get_mut(id).ok_or(Error::NotFound)?;
                    session.handle = None;
                    session.ready = false;
                    local.append(id, "harness", json!({"pid":null}), None)?;
                    return Ok(());
                }
                // A stop for idleness, `thread stop` or archive always stays resumable, never `process_lost` (F#2015).
                let session = local.sessions.get_mut(id).ok_or(Error::NotFound)?;
                if session.releasing && session.close_request.is_none() {
                    session.leftover = session.handle.take().filter(|_| !cleaned_up);
                    return self.slept(local, id);
                }
                session.releasing = false;
                let restoring = session.state == SessionState::Resuming
                    && ((session.native_id.is_some() && session.native_path.is_some())
                        || session.fresh_context);
                let resumable = cleaned_up
                    && ((session.ready && session.can_resume())
                        || (self.is_stopping() && restoring));
                // An archived thread that crashes stays down: nothing waits for it (feedback #614).
                let recover = resumable
                    && !self.is_stopping()
                    && !session.recovery_attempted
                    && !session.archived;
                // Launch already recorded the real cause; stopping its harness must not hide it.
                let failed = session
                    .failure
                    .clone()
                    .filter(|_| session.state == SessionState::Failed);
                session.handle = None;
                session.ready = false;
                let request = session.current_request.clone();
                let close = session.close_request.clone();
                let preserve_queue = session.startup_error.as_deref() == Some("startup_timeout");
                let interrupts: Vec<_> = session
                    .receipts
                    .values()
                    .filter(|r| {
                        matches!(r.command.as_str(), "interrupt" | "stop")
                            && matches!(r.state.as_str(), "accepted" | "delivered" | "unknown")
                    })
                    .map(|r| r.request_id.clone())
                    .collect();
                // Names the agent and the diagnostic with its stderr: an automatic recovery keeps neither (#2360).
                let harness = local.sessions[id].harness;
                let cause = cause.map_or(String::new(), |cause| format!(": {cause}"));
                let lost = failed.clone().unwrap_or_else(|| {
                    format!("{harness:?}: {reason}{cause} ({exit}; diagnostic {diagnostic_id})")
                });
                if let Some(request) = request {
                    // Keep the cause on the lost turn: an automatic recovery leaves the thread idle and error-free. A
                    // turn stopped for extra credits keeps that reason, so its loop never counts it as a failure.
                    let stopped =
                        local.sessions[id].credits_stop.as_deref() == Some(request.as_str());
                    // A shared child's lost turn owes its parent a notice, once Core is back if it stops now (#4500).
                    // Marked even before Core knows it is stopping: systemd signals every agent with Core, so one may
                    // exit first, and its notice can't go out once Core stops. Only a stopping Core names the restart:
                    // its exit says only that its agent got a signal.
                    let report = close.is_none() && local.sessions[id].parent_session.is_some();
                    let restart = report && self.is_stopping();
                    let session = local.sessions.get_mut(id).ok_or(Error::NotFound)?;
                    if let Some(turn) = session.receipts.get_mut(&request).filter(|_| report) {
                        turn.input["restart"] = json!(true);
                        // One Core marked `unknown` while it ran is still saved with its mark: `finish_receipt_with`
                        // skips a state the turn already has.
                        if turn.state == "unknown" {
                            turn.state = "running".into();
                        }
                    }
                    local.finish_receipt_with(
                        id,
                        &request,
                        if self.is_stopping() || close.is_some() {
                            "unknown"
                        } else {
                            "unknown_after_restart"
                        },
                        if stopped {
                            Some(PLAN_ONLY_STOPPED.into())
                        } else if restart {
                            let why = restart_reason(None);
                            Some(if expected {
                                why
                            } else {
                                format!("{why} ({lost})")
                            })
                        } else {
                            (!expected).then(|| lost.clone())
                        },
                    )?;
                }
                for request in interrupts {
                    local.finish_receipt(id, &request, "unknown_after_restart")?;
                }
                // A compaction running, or waiting for this turn, ends with the agent, so it never holds the queue.
                if let Some(request) = local.sessions[id].compact_request.clone() {
                    let reason = Some("the agent stopped".to_owned());
                    self.end_compaction(local, id, &request, "unknown_after_restart", reason)?;
                }
                if cleaned_up {
                    local.append(id, "harness", json!({"pid":null}), None)?;
                }
                let state = if expected && close.is_some() {
                    SessionState::Closed
                } else if resumable && (self.is_stopping() || recover) {
                    SessionState::Suspended
                } else if failed.is_some() {
                    SessionState::Failed
                } else {
                    SessionState::ProcessLost
                };
                let lost_or_failed =
                    matches!(state, SessionState::ProcessLost | SessionState::Failed);
                local.append(
                    id,
                    "state",
                    json!({"state":state,"reason":lost,"diagnostic_id":diagnostic_id,"stderr":(lost_or_failed && !stderr.is_empty()).then_some(stderr),"out_of_memory":out_of_memory.then_some(true)}),
                    None,
                )?;
                if let Some(request) = close {
                    local.finish_receipt(
                        id,
                        &request,
                        if expected { "completed" } else { "unknown" },
                    )?;
                }
                if state != SessionState::Suspended && !preserve_queue {
                    local.fail_pending_because(id, Some(&lost))?;
                }
                local.sessions.get_mut(id).unwrap().credits_stop = None;
                if recover {
                    self.schedule_resume(local, id, true)?;
                    // Set only once it is scheduled: the resume takes it first, after this lock, so no other sees it.
                    local.sessions.get_mut(id).unwrap().crash = Some(lost);
                }
            }
        }
        Ok(())
    }

    pub async fn shutdown(&self) {
        self.codex_auth.shutdown().await;
        self.claude_auth.shutdown().await;
        self.claude_login.shutdown().await;
        self.cursor_auth.shutdown().await;
        let mut changed = self.subscribe();
        {
            let mut local = self.local.lock().unwrap();
            self.stopping.store(true, Ordering::Relaxed);
            let waiting: Vec<_> = local
                .sessions
                .values()
                .filter(|s| s.state == SessionState::Resuming && s.handle.is_none())
                .map(|s| s.session_id.clone())
                .collect();
            for id in waiting {
                let _ = local.append(&id, "state", json!({"state":SessionState::Suspended}), None);
            }
            // Before the harness cleanup, which may outlast the deadline. Its few records replay next start.
            local.save_snapshot();
            local.changed.send_replace(0);
            // Signal all harnesses together; their recorded Exited events confirm cleanup.
            for handle in local.sessions.values().filter_map(|s| s.handle.as_ref()) {
                handle.request_shutdown();
            }
        }
        let cleanup = async {
            while self
                .local
                .lock()
                .unwrap()
                .sessions
                .values()
                .any(|s| s.handle.is_some())
            {
                if changed.changed().await.is_err() {
                    break;
                }
            }
            runtime::shutdown().await;
            // The harnesses' last records, then diagnostics. A drain already saved the rest; systemd waits 10 s.
            self.flush_history(Duration::from_secs(2), false).await;
            self.observability.shutdown().await;
        };
        if tokio::time::timeout(runtime::SHUTDOWN_GRACE + Duration::from_secs(4), cleanup)
            .await
            .is_err()
        {
            eprintln!("Cloudroom shutdown cleanup deadline reached");
        }
    }
}

/// Last lines of harness stderr, shown under unexpected exits so the cause is visible in chat (ADR 0123).
/// What other clients get while Teleport to Local or an agent switch holds a session (#237).
pub const MOVING: &str = "This thread is moving to a computer. Send it again when that's done.";
pub const SWITCHING: &str = "This thread is switching agents. Send it again in a moment.";
/// Core's refusal of work for an agent that isn't running and can't be restarted from its saved chat.
pub(crate) const GONE: &str = "process unavailable; history does not restore execution";
/// Core's refusal while a close or interrupt is pending; the website's retries read its words (web automations).
pub(crate) const PENDING: &str = "wait for the pending close or interrupt";
/// A switch waits this long for the website before it answers "pending" and keeps trying (#237).
const CONTINUE_WAIT: Duration = Duration::from_secs(60);
/// How long a Teleport's freeze holds without a renewal (#237).
const FREEZE_MS: u64 = 5 * 60_000;
const HISTORY_FILE: &str = "conversation-history.md";
const HISTORY_CHARS: usize = 4_000_000;
const TAIL_CHARS: usize = 8_000;

enum RewindError {
    Failed(io::Error),
    Unknown(io::Error),
}

/// Extracts the latest user custom instructions envelope sent in this session (in chronological order, after any
/// `context_cleared`) so a fresh recovery session keeps them.
impl Manager {
    async fn latest_user_custom_instructions(&self, id: &str) -> Option<String> {
        let open = "<cloudroom_custom_instructions>";
        let close = "</cloudroom_custom_instructions>";
        let mut found = None;
        let mut after = 0;
        while let Ok(records) = self.records(id, after).await {
            let Some(last) = records.last() else { break };
            after = last.sequence;
            for r in &records {
                if r.kind == "context_cleared" {
                    found = None;
                    continue;
                }
                if r.kind != "receipt" || r.data["command"] != "prompt" {
                    continue;
                }
                let text = r.data["input"]["text"].as_str().unwrap_or_default();
                let mut rest = text;
                while let Some(start) = rest.find(open) {
                    let after_open = &rest[start + open.len()..];
                    let Some(end) = after_open.find(close) else {
                        break;
                    };
                    let inner = after_open[..end].trim();
                    if inner.starts_with("The user's custom instructions.") {
                        found = Some(format!("{open}\n{inner}\n{close}"));
                    }
                    rest = &after_open[end + close.len()..];
                }
            }
        }
        found
    }
}

fn random_request() -> String {
    format!(
        "core_{}",
        thread::random_key().unwrap_or_else(|_| now_ms().to_string())
    )
}

/// `Manager::unattended_loop` under the caller's lock. A loop turn running in the session or an in-sandbox parent always
/// counts. Then the nearest one with its own say decides: one a person prompted is attended, an unprompted loop or thread
/// one started (`cr_auto_`, `loop_started`) unattended; an unmarked shared child from before #5005 goes by its parent.
fn unattended(local: &Local, session_id: &str) -> bool {
    let mut chain = Vec::new();
    let mut current = Some(session_id);
    while let Some(id) = current.filter(|_| chain.len() < 8) {
        let Some(session) = local.sessions.get(id) else {
            break;
        };
        chain.push((id, session));
        current = session.parent_session.as_deref();
    }
    let running = |s: &Session| s.current_request.as_deref().is_some_and(tokens::loop_run);
    if chain.iter().any(|(_, s)| running(s)) {
        return true;
    }
    for (id, session) in chain {
        if session.current_request.as_deref().is_some_and(user_request)
            || session.had_user_prompt
            || session.last_app_prompt.is_some()
        {
            return false;
        }
        if id.starts_with("cr_auto_") || session.loop_started() {
            return true;
        }
    }
    false
}

/// Saves old session `from`'s Stop, the user's or a thread above's (`PARENT_STOP`), on `to`, the new session an agent
/// switch or project move just created, which has no work yet (#4118). Core's own login pause stays behind. It holds
/// only other threads' messages (`Session::carried_pause`).
fn carry_stop(local: &mut Local, from: &str, to: &str) -> Result<()> {
    let Some(agent) = (local.sessions.get(from))
        .filter(|s| s.queue_paused && !s.login_paused)
        .map(|s| s.agent_paused)
    else {
        return Ok(());
    };
    let by = if agent { thread::PARENT_STOP } else { "" };
    let request = format!("{by}{CARRIED}{from}");
    let stop = json!({"request_id":request,"command":"stop","state":"accepted","input":{}});
    local.append(to, "receipt", stop, None)?;
    local.finish_receipt(to, &request, "completed")
}

/// `carry_stop`'s request ID, after any `PARENT_STOP`.
const CARRIED: &str = "continued_";

/// Another thread's message: a child's report (`notice_`), or a tell, which says when or from which thread it came.
fn from_thread(request: &str, input: &Value) -> bool {
    request.starts_with("notice_")
        || input["sent"].is_u64()
        || (["sender_thread_id", "relay_from", "sender"].iter())
            .any(|key| input[*key].as_str().is_some_and(|s| !s.is_empty()))
}

/// A prompt the user sent from an app (`app_…`, or an older app's UUID) or the phone, not Core's own (notices,
/// teleports, children's tasks) or a loop's (#237).
pub(crate) fn user_request(id: &str) -> bool {
    id.starts_with("app_")
        || (id.len() == 36
            && id.as_bytes()[8] == b'-'
            && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'))
}

fn stderr_tail(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(&bytes[bytes.len().saturating_sub(2000)..]);
    let lines: Vec<&str> = text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .collect();
    lines[lines.len().saturating_sub(20)..].join("\n")
}

/// Processes the kernel killed in this sandbox for lack of memory: cgroup v2's `memory.events`, which counts kills
/// from this sandbox's own limit and the whole machine's alike. A container's is at the root; a VM's root has none,
/// so there Core's own cgroup's counts, which holds every agent and tool it starts (#1619).
fn oom_kills() -> Option<u64> {
    let own = std::fs::read_to_string("/proc/self/cgroup").unwrap_or_default();
    let own = own.trim().strip_prefix("0::").unwrap_or_default();
    ["", own].into_iter().find_map(|group| {
        let events =
            std::fs::read_to_string(format!("/sys/fs/cgroup{group}/memory.events")).ok()?;
        let count = events
            .lines()
            .find_map(|line| line.strip_prefix("oom_kill "));
        count?.trim().parse().ok()
    })
}

/// Whether the kernel killed a process in this sandbox for lack of memory since the last check.
fn oom_kills_grew() -> bool {
    static SEEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let count = oom_kills().unwrap_or(0);
    SEEN.swap(count, Ordering::Relaxed) < count
}

/// Free prefilter for soft in-text refusals on Cloud loop runs (ADR 20261217-090337).
/// Matches the same refusal phrases as `web/lib/refusal.ts` without adding a regex dependency.
fn soft_refusal_candidate(reply: &str) -> bool {
    let trimmed = reply.trim();
    if trimmed.is_empty() || trimmed.chars().count() > 2_000 {
        return false;
    }
    let normalized = trimmed.replace('\u{2019}', "'").to_ascii_lowercase();
    const PHRASES: &[&str] = &[
        "i can't",
        "i cant",
        "i cannot",
        "i won't",
        "i wont",
        "i will not",
        "i am unable",
        "i am not able",
        "i'm unable",
        "i'm not able",
        "i don't feel comfortable",
        "i must decline",
        "i have to decline",
        "i refuse to",
    ];
    let bytes = normalized.as_bytes();
    PHRASES.iter().any(|phrase| {
        let mut from = 0;
        while let Some(offset) = normalized[from..].find(phrase) {
            let start = from + offset;
            let end = start + phrase.len();
            let before_ok = start == 0 || !bytes[start - 1].is_ascii_alphanumeric();
            let after_ok = end == bytes.len() || !bytes[end].is_ascii_alphanumeric();
            if before_ok && after_ok {
                return true;
            }
            from = start + 1;
        }
        false
    })
}

fn truncate_chars(text: &str, max: usize) -> String {
    text.trim().chars().take(max).collect()
}

#[cfg(test)]
mod media_recovery_tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// Real end-to-end Cloud Core test: a fake `agy` ACP process fails mid-turn with the 24 MiB media budget error;
    /// Core must record `session_reset`, shut down the poisoned process, spawn a fresh `session/new` Antigravity
    /// session with `conversation-history.md` + user custom instructions, complete the recovered turn, settle to Idle
    /// (no deadlock), and never loop if the recovery turn itself hits the limit again.
    #[tokio::test]
    async fn antigravity_media_budget_recovers_once_end_to_end_and_preserves_custom_instructions() {
        let dir = std::env::temp_dir().join(format!(
            "cloudroom-media-recover-e2e-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let state_dir = dir.join("state");
        let repo_dir = dir.join("repo");
        let home_dir = dir.join("home");
        let agy_home = home_dir.join(".gemini/antigravity-cli");
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(&repo_dir).unwrap();
        std::fs::create_dir_all(&agy_home).unwrap();
        std::fs::create_dir_all(agy_home.join("conversations")).unwrap();

        let log_file = dir.join("agy-log.jsonl");
        let counter_file = dir.join("agy-counter");
        let fake_agy = dir.join("fake-agy.py");
        let script = format!(
            r#"#!/usr/bin/env python3
import json, os, sys
from pathlib import Path

log_path = Path({log_path:?})
counter_path = Path({counter_path:?})
conv_dir = Path({conv_dir:?})
always_fail = os.environ.get("FAKE_AGY_ALWAYS_FAIL") == "1"

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

def log(entry):
    with log_path.open("a") as f:
        f.write(json.dumps(entry) + "\n")

session_num = 0
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        send({{"jsonrpc": "2.0", "id": mid, "result": {{"protocolVersion": 1, "agentCapabilities": {{"loadSession": True}}}}}})
    elif method in ("session/new", "session/resume"):
        n = int(counter_path.read_text()) + 1 if counter_path.exists() else 1
        counter_path.write_text(str(n))
        session_num = n
        sid = f"00000000-0000-4000-8000-00000000000{{n}}"
        (conv_dir / f"{{sid}}.db").write_bytes(b"sqlite")
        log({{"event": method, "session_num": n, "session_id": sid}})
        send({{"jsonrpc": "2.0", "id": mid, "result": {{"sessionId": sid, "configOptions": []}}}})
    elif method == "session/prompt":
        prompt = msg["params"]["prompt"]
        text = "\n".join(p.get("text", "") for p in prompt if p.get("type") == "text")
        log({{"event": "prompt", "session_num": session_num, "text": text}})
        sid = msg["params"]["sessionId"]
        if session_num == 1 or always_fail:
            send({{"jsonrpc": "2.0", "method": "session/update", "params": {{"sessionId": sid, "update": {{"sessionUpdate": "tool_call", "toolCallId": "read-1", "status": "completed"}}}}}})
            send({{"jsonrpc": "2.0", "method": "session/update", "params": {{"sessionId": sid, "update": {{"sessionUpdate": "agent_message_chunk", "content": {{"type": "text", "text": "\n⚠ agent executor error: generating and executing: resolving message[82] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824\n"}}}}}}}})
            send({{"jsonrpc": "2.0", "id": mid, "result": {{"stopReason": "end_turn"}}}})
        else:
            send({{"jsonrpc": "2.0", "method": "session/update", "params": {{"sessionId": sid, "update": {{"sessionUpdate": "agent_message_chunk", "content": {{"type": "text", "text": "Recovered cleanly on fresh session."}}}}}}}})
            send({{"jsonrpc": "2.0", "id": mid, "result": {{"stopReason": "end_turn"}}}})
"#,
            log_path = log_file.to_string_lossy(),
            counter_path = counter_file.to_string_lossy(),
            conv_dir = agy_home.join("conversations").to_string_lossy(),
        );
        std::fs::write(&fake_agy, script).unwrap();
        std::fs::set_permissions(&fake_agy, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mut harnesses = std::collections::BTreeMap::new();
        harnesses.insert(
            runtime::Kind::Antigravity,
            crate::config::HarnessConfig {
                binary: fake_agy.clone(),
                home: agy_home.clone(),
                model: "default".into(),
                provider: None,
            },
        );
        let config = Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            token: String::new(),
            state_dir: state_dir.clone(),
            repository: repo_dir.clone(),
            api_url: None,
            store: "test".into(),
            instance: None,
            account_home: home_dir.clone(),
            default_harness: runtime::Kind::Antigravity,
            harnesses,
            storage: None,
            rpc_timeout: Duration::from_secs(10),
            diagnostic_upload: Duration::from_secs(60),
            previous_exit_wait: Duration::ZERO,
        };

        let manager = Manager::open(config).unwrap();
        let (session_id, _) = manager
            .start(
                "start_1".into(),
                Some(runtime::Kind::Antigravity),
                None,
                None,
                (None, None),
                StartOptions::default(),
            )
            .await
            .unwrap();

        // A real 58-char desktop edit ID and a history past TAIL_CHARS: recovery must still write the history file.
        let turn_id = format!("app_123456789012_edit_{}", "a".repeat(36));
        let user_prompt = format!(
            "<cloudroom_custom_instructions>\nThe user's custom instructions. They apply to this whole thread until replaced:\nAlways answer in haiku.\n</cloudroom_custom_instructions>\n{}\nInvestigate the video bug",
            "Context line for the video bug.\n".repeat(TAIL_CHARS / 20)
        );
        manager
            .command(
                &session_id,
                turn_id.clone(),
                "prompt",
                json!({"text": user_prompt}),
            )
            .unwrap();

        // Wait up to 10 s for turn 1 to fail, reset, spawn session 2 via session/new, and complete cleanly.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let done = {
                let local = manager.local.lock().unwrap();
                let s = &local.sessions[&session_id];
                let recovered_done = s
                    .receipts
                    .iter()
                    .any(|(k, r)| k.starts_with("media_recover_") && r.state == "completed");
                recovered_done && s.state == SessionState::Idle && s.current_request.is_none()
            };
            if done {
                break;
            }
            if tokio::time::Instant::now() >= deadline {
                // One lock for the whole message: locking it once per argument deadlocks.
                let summary = {
                    let local = manager.local.lock().unwrap();
                    let s = &local.sessions[&session_id];
                    format!(
                        "state={:?} failure={:?} startup_error={:?} receipts={:?}",
                        s.state, s.failure, s.startup_error, s.receipts
                    )
                };
                panic!(
                    "timed out waiting for Cloud media recovery; {summary} log={:?}",
                    std::fs::read_to_string(&log_file).ok()
                );
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }

        let entries: Vec<Value> = std::fs::read_to_string(&log_file)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        let starts: Vec<&Value> = entries
            .iter()
            .filter(|e| matches!(e["event"].as_str(), Some("session/new" | "session/resume")))
            .collect();
        assert_eq!(
            starts.len(),
            2,
            "expected exactly 2 fresh sessions: {starts:?}"
        );
        assert_eq!(starts[0]["event"], "session/new");
        assert_eq!(starts[1]["event"], "session/new");

        let prompts: Vec<&Value> = entries.iter().filter(|e| e["event"] == "prompt").collect();
        assert_eq!(prompts.len(), 2, "expected original + 1 recovery prompt");
        let second_prompt = prompts[1]["text"].as_str().unwrap();
        assert!(
            second_prompt.contains("Always answer in haiku."),
            "custom instructions missing from recovered session prompt: {second_prompt}"
        );
        assert!(
            second_prompt.contains("Investigate the video bug"),
            "original user task missing from recovered session prompt: {second_prompt}"
        );
        assert!(
            second_prompt.contains(HISTORY_FILE),
            "recovered prompt must point at the full history file: {second_prompt}"
        );
        assert!(
            !second_prompt.contains("agent executor error"),
            "crash banner should be stripped from recovered history: {second_prompt}"
        );

        {
            let local = manager.local.lock().unwrap();
            let s = &local.sessions[&session_id];
            assert_eq!(s.receipts[&turn_id].state, "failed");
            assert_eq!(
                s.receipts[&turn_id].error.as_deref(),
                Some(runtime::antigravity::MEDIA_BUDGET_RECOVERY_ERROR)
            );
            assert_eq!(s.state, SessionState::Idle);
            assert_eq!(s.current_request, None);
            assert!(!s.recovering_media);
        }

        manager.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn transcript_cache_matches_journal_scan_and_skips_old_records_after_restart() {
        let dir = std::env::temp_dir().join(format!(
            "cloudroom-transcript-cache-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let state_dir = dir.join("state");
        let repo_dir = dir.join("repo");
        let home_dir = dir.join("home");
        std::fs::create_dir_all(&repo_dir).unwrap();
        std::fs::create_dir_all(&home_dir).unwrap();

        let make_config = |state: std::path::PathBuf| Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            token: String::new(),
            state_dir: state,
            repository: repo_dir.clone(),
            api_url: None,
            store: "test".into(),
            instance: None,
            account_home: home_dir.clone(),
            default_harness: runtime::Kind::Codex,
            harnesses: std::collections::BTreeMap::new(),
            storage: None,
            rpc_timeout: Duration::from_secs(10),
            diagnostic_upload: Duration::from_secs(60),
            previous_exit_wait: Duration::ZERO,
        };

        let sid = "s_transcript";
        let earlier = json!({"from":"s_prev","history":"conversation-history.md"});
        prompt::save_history(
            &state_dir,
            sid,
            "# Conversation so far\n\n## You\n\nEarlier question\n\n## Agent\n\nEarlier answer\n",
        );

        let manager = Manager::open(make_config(state_dir.clone())).unwrap();
        {
            let mut local = manager.local.lock().unwrap();
            let start = Receipt {
                request_id: "start_1".into(),
                command: "start".into(),
                input: json!({"harness":"codex"}),
                state: "accepted".into(),
                model: None,
                provider: None,
                workspace: None,
                error: None,
            };
            local
                .append(sid, "receipt", serde_json::to_value(&start).unwrap(), None)
                .unwrap();
            local
                .append(sid, "continued", earlier.clone(), None)
                .unwrap();

            // Prompt 1 with custom instructions envelope + pre-start edit + steer + multi-item Codex deltas.
            let p1 = Receipt {
                request_id: "p1".into(),
                command: "prompt".into(),
                input: json!({"text":"draft 1"}),
                state: "accepted".into(),
                model: None,
                provider: None,
                workspace: None,
                error: None,
            };
            local
                .append(sid, "receipt", serde_json::to_value(&p1).unwrap(), None)
                .unwrap();
            let edit1 = Receipt {
                request_id: "e1".into(),
                command: "edit".into(),
                input: json!({"target_request_id":"p1","text":"<cloudroom_custom_instructions>secret</cloudroom_custom_instructions>\nFirst question"}),
                state: "accepted".into(),
                model: None,
                provider: None,
                workspace: None,
                error: None,
            };
            local
                .append(sid, "receipt", serde_json::to_value(&edit1).unwrap(), None)
                .unwrap();
            local
                .append(
                    sid,
                    "state",
                    json!({"state":"starting_turn","request_id":"p1"}),
                    None,
                )
                .unwrap();
            local
                .append(
                    sid,
                    "checkpoint",
                    json!({"id":"cp1","request_id":"p1"}),
                    None,
                )
                .unwrap();
            local
                .append(
                    sid,
                    "native_record",
                    json!({"kind":"state","offset":0,"big":"payload"}),
                    Some("{\"raw\":true}".into()),
                )
                .unwrap();
            local
                .append(
                    sid,
                    "text_delta",
                    json!({"request_id":"p1","item_id":"i1","delta":"Hello "}),
                    None,
                )
                .unwrap();
            // Codex-style delta without request_id, same item_id, then new item_id.
            local
                .append(
                    sid,
                    "text_delta",
                    json!({"item_id":"i1","delta":"world"}),
                    None,
                )
                .unwrap();
            local
                .append(
                    sid,
                    "text_delta",
                    json!({"item_id":"i2","delta":"Second paragraph"}),
                    None,
                )
                .unwrap();
            let steer1 = Receipt {
                request_id: "st1".into(),
                command: "steer".into(),
                input: json!({"target_request_id":"p1","text":"Steer note"}),
                state: "accepted".into(),
                model: None,
                provider: None,
                workspace: None,
                error: None,
            };
            local
                .append(sid, "receipt", serde_json::to_value(&steer1).unwrap(), None)
                .unwrap();

            // Prompt 2: image-only turn (empty visible text), kept in turn_starts for rewind.
            let p2 = Receipt {
                request_id: "p2".into(),
                command: "prompt".into(),
                input: json!({"text":""}),
                state: "accepted".into(),
                model: None,
                provider: None,
                workspace: None,
                error: None,
            };
            local
                .append(sid, "receipt", serde_json::to_value(&p2).unwrap(), None)
                .unwrap();
            local
                .append(
                    sid,
                    "state",
                    json!({"state":"starting_turn","request_id":"p2"}),
                    None,
                )
                .unwrap();
            local
                .append(
                    sid,
                    "checkpoint",
                    json!({"id":"cp2","request_id":"p2"}),
                    None,
                )
                .unwrap();
            local
                .append(
                    sid,
                    "text_delta",
                    json!({"request_id":"p2","item_id":"i3","delta":"Saw the image."}),
                    None,
                )
                .unwrap();

            // Prompt 3: will be cut by a `before` rewind.
            let p3 = Receipt {
                request_id: "p3".into(),
                command: "prompt".into(),
                input: json!({"text":"Discard me"}),
                state: "accepted".into(),
                model: None,
                provider: None,
                workspace: None,
                error: None,
            };
            local
                .append(sid, "receipt", serde_json::to_value(&p3).unwrap(), None)
                .unwrap();
            local
                .append(
                    sid,
                    "state",
                    json!({"state":"starting_turn","request_id":"p3"}),
                    None,
                )
                .unwrap();
            local
                .append(
                    sid,
                    "text_delta",
                    json!({"request_id":"p3","item_id":"i4","delta":"Discarded reply"}),
                    None,
                )
                .unwrap();
            let rw = Receipt {
                request_id: "rw1".into(),
                command: "rewind".into(),
                input: json!({"before":"p3"}),
                state: "accepted".into(),
                model: None,
                provider: None,
                workspace: None,
                error: None,
            };
            local
                .append(sid, "receipt", serde_json::to_value(&rw).unwrap(), None)
                .unwrap();
            local
                .append(
                    sid,
                    "rewind",
                    json!({"request_id":"rw1","cursor":null}),
                    None,
                )
                .unwrap();

            // Prompt 4: survives.
            let p4 = Receipt {
                request_id: "p4".into(),
                command: "prompt".into(),
                input: json!({"text":"Final question"}),
                state: "accepted".into(),
                model: None,
                provider: None,
                workspace: None,
                error: None,
            };
            local
                .append(sid, "receipt", serde_json::to_value(&p4).unwrap(), None)
                .unwrap();
            local
                .append(
                    sid,
                    "state",
                    json!({"state":"starting_turn","request_id":"p4"}),
                    None,
                )
                .unwrap();
            local
                .append(
                    sid,
                    "checkpoint",
                    json!({"id":"cp4","request_id":"p4"}),
                    None,
                )
                .unwrap();
            local
                .append(
                    sid,
                    "text_delta",
                    json!({"request_id":"p4","item_id":"i5","delta":"Final answer"}),
                    None,
                )
                .unwrap();
            local
                .append(sid, "state", json!({"state":"idle"}), None)
                .unwrap();
        }

        // Mode A: hot in-RAM transcript.
        let hot_full = manager
            .history_markdown_before(sid, Some(&earlier), None)
            .await
            .unwrap()
            .unwrap();
        let hot_before_cp2 = manager
            .history_markdown_before(sid, Some(&earlier), Some("cp2"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            manager
                .history_markdown_before(sid, Some(&earlier), Some("missing"))
                .await
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidInput
        );
        assert!(hot_full.0.contains("Earlier question"));
        assert!(hot_full.0.contains("First question"));
        assert!(!hot_full.0.contains("secret"));
        assert!(hot_full.0.contains("Hello world\n\nSecond paragraph"));
        assert!(hot_full.0.contains("Steer note"));
        assert!(hot_full.0.contains("Saw the image."));
        assert!(!hot_full.0.contains("Discard me"));
        assert!(!hot_full.0.contains("Discarded reply"));
        assert!(hot_full.0.contains("Final question"));
        assert!(hot_full.0.contains("Final answer"));
        assert!(!hot_before_cp2.0.contains("Saw the image."));
        assert!(hot_before_cp2.0.contains("Steer note"));

        // Persist snapshot + transcript (like sleep/shutdown).
        manager.shutdown().await;
        drop(manager);
        assert!(prompt::transcript_exists(&state_dir, sid));

        // Copy intact state dir to test Mode D (pre-upgrade session without transcript file).
        let pre_upgrade_dir = dir.join("pre_upgrade");
        let copy_dir = |src: &std::path::Path, dst: &std::path::Path| {
            std::fs::create_dir_all(dst).unwrap();
            for entry in std::fs::read_dir(src).unwrap() {
                let entry = entry.unwrap();
                let target = dst.join(entry.file_name());
                if entry.file_type().unwrap().is_dir() {
                    std::fs::create_dir_all(&target).unwrap();
                    for child in std::fs::read_dir(entry.path()).unwrap() {
                        let child = child.unwrap();
                        std::fs::copy(child.path(), target.join(child.file_name())).unwrap();
                    }
                } else if entry.file_name() != "lock" {
                    std::fs::copy(entry.path(), target).unwrap();
                }
            }
        };
        copy_dir(&state_dir, &pre_upgrade_dir);
        prompt::remove_transcript(&pre_upgrade_dir, sid);
        assert!(!prompt::transcript_exists(&pre_upgrade_dir, sid));

        // Mode D: pre-upgrade session scans journal off-lock, matches hot output bit-for-bit, and caches transcript.
        let pre_mgr = Manager::open(make_config(pre_upgrade_dir.clone())).unwrap();
        assert!(!pre_mgr.local.lock().unwrap().transcripts.contains_key(sid));
        let scanned_full = pre_mgr
            .history_markdown_before(sid, Some(&earlier), None)
            .await
            .unwrap()
            .unwrap();
        let scanned_before_cp2 = pre_mgr
            .history_markdown_before(sid, Some(&earlier), Some("cp2"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(scanned_full, hot_full);
        assert_eq!(scanned_before_cp2, hot_before_cp2);
        assert!(prompt::transcript_exists(&pre_upgrade_dir, sid));
        assert!(pre_mgr.local.lock().unwrap().transcripts.contains_key(sid));
        pre_mgr.shutdown().await;
        drop(pre_mgr);

        // Mode B & C: delete every `.record` file before the snapshot tip before restart; switch must STILL succeed
        // with zero old-record reads, and catch up only newly appended records after wake.
        let mut record_files: Vec<_> = std::fs::read_dir(&state_dir)
            .unwrap()
            .filter_map(|e| {
                let path = e.unwrap().path();
                (path.extension().and_then(|ext| ext.to_str()) == Some("record")).then_some(path)
            })
            .collect();
        record_files.sort();
        let tip = record_files.pop().unwrap();
        assert!(!record_files.is_empty());
        for path in record_files {
            std::fs::remove_file(path).unwrap();
        }
        assert!(tip.exists());
        let woken = Manager::open(make_config(state_dir.clone())).unwrap();
        assert!(!woken.local.lock().unwrap().transcripts.contains_key(sid));
        let woken_full = woken
            .history_markdown_before(sid, Some(&earlier), None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(woken_full, hot_full);

        // Append a new turn after wake (with old records still deleted) and verify incremental catch-up.
        woken.local.lock().unwrap().transcripts.remove(sid);
        {
            let mut local = woken.local.lock().unwrap();
            let p5 = Receipt {
                request_id: "p5".into(),
                command: "prompt".into(),
                input: json!({"text":"After wake"}),
                state: "accepted".into(),
                model: None,
                provider: None,
                workspace: None,
                error: None,
            };
            local
                .append(sid, "receipt", serde_json::to_value(&p5).unwrap(), None)
                .unwrap();
            local
                .append(
                    sid,
                    "state",
                    json!({"state":"starting_turn","request_id":"p5"}),
                    None,
                )
                .unwrap();
            local
                .append(
                    sid,
                    "text_delta",
                    json!({"request_id":"p5","item_id":"i6","delta":"Woke reply"}),
                    None,
                )
                .unwrap();
        }
        let after_wake = woken
            .history_markdown_before(sid, Some(&earlier), None)
            .await
            .unwrap()
            .unwrap();
        assert!(after_wake.0.contains("First question"));
        assert!(after_wake.0.contains("After wake"));
        assert!(after_wake.0.contains("Woke reply"));

        // `context_cleared` drops earlier history and bootstraps `transcript` even when it was absent.
        woken.local.lock().unwrap().transcripts.remove(sid);
        {
            let mut local = woken.local.lock().unwrap();
            local
                .append(sid, "context_cleared", json!({"request_id":"clr1"}), None)
                .unwrap();
        }
        assert!(woken.local.lock().unwrap().transcripts.contains_key(sid));
        assert_eq!(
            woken
                .history_markdown_before(sid, Some(&earlier), None)
                .await
                .unwrap(),
            None
        );

        woken.shutdown().await;
        drop(woken);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn hydrate_transcript_never_drops_prompts_arriving_concurrently() {
        let dir = std::env::temp_dir().join(format!(
            "cloudroom-transcript-race-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let state_dir = dir.join("state");
        let repo_dir = dir.join("repo");
        let home_dir = dir.join("home");
        std::fs::create_dir_all(&repo_dir).unwrap();
        std::fs::create_dir_all(&home_dir).unwrap();

        let config = Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            token: String::new(),
            state_dir: state_dir.clone(),
            repository: repo_dir.clone(),
            api_url: None,
            store: "test".into(),
            instance: None,
            account_home: home_dir.clone(),
            default_harness: runtime::Kind::Codex,
            harnesses: std::collections::BTreeMap::new(),
            storage: None,
            rpc_timeout: Duration::from_secs(10),
            diagnostic_upload: Duration::from_secs(60),
            previous_exit_wait: Duration::ZERO,
        };

        let sid = "s_race";
        let manager = Manager::open(config).unwrap();
        {
            let mut local = manager.local.lock().unwrap();
            let start = Receipt {
                request_id: "start_1".into(),
                command: "start".into(),
                input: json!({"harness":"codex"}),
                state: "accepted".into(),
                model: None,
                provider: None,
                workspace: None,
                error: None,
            };
            local
                .append(sid, "receipt", serde_json::to_value(&start).unwrap(), None)
                .unwrap();
            // Seed >2,048 records so catch-up spans multiple batches while the writer appends concurrently.
            let seed: Vec<_> = (0..2_600)
                .map(|i| ("thinking_delta", json!({"delta": format!("t{i}")}), None))
                .collect();
            local.append_batch(sid, seed, &mut Vec::new()).unwrap();
            local.transcripts.remove(sid);
        }

        let writer_mgr = manager.clone();
        let writer = std::thread::spawn(move || {
            for i in 0..80 {
                let req = format!("p_{i}");
                let receipt = Receipt {
                    request_id: req.clone(),
                    command: "prompt".into(),
                    input: json!({"text": format!("User prompt {i}")}),
                    state: "accepted".into(),
                    model: None,
                    provider: None,
                    workspace: None,
                    error: None,
                };
                let mut local = writer_mgr.local.lock().unwrap();
                local
                    .append_batch(
                        sid,
                        vec![
                            ("receipt", serde_json::to_value(&receipt).unwrap(), None),
                            ("state", json!({"state":"starting_turn","request_id": req}), None),
                            (
                                "text_delta",
                                json!({"request_id": format!("p_{i}"), "item_id": format!("m_{i}"), "delta": format!("Reply {i}")}),
                                None,
                            ),
                        ],
                        &mut Vec::new(),
                    )
                    .unwrap();
            }
        });

        let hydrator_mgr = manager.clone();
        let hydrator = tokio::spawn(async move {
            for _ in 0..4 {
                let _ = hydrator_mgr.hydrate_transcript(sid, false).await;
                tokio::task::yield_now().await;
            }
        });

        writer.join().unwrap();
        hydrator.await.unwrap();

        let hydrated = manager
            .history_markdown_before(sid, None, None)
            .await
            .unwrap()
            .unwrap();
        // Compare against a clean full scan after dropping both RAM and disk transcript caches.
        manager.local.lock().unwrap().transcripts.remove(sid);
        prompt::remove_transcript(&state_dir, sid);
        let clean = manager
            .history_markdown_before(sid, None, None)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(hydrated, clean);
        for i in 0..80 {
            assert!(
                hydrated.0.contains(&format!("## You\n\nUser prompt {i}")),
                "missing User prompt {i} in hydrated history"
            );
            assert!(
                hydrated.0.contains(&format!("## Agent\n\nReply {i}")),
                "missing Reply {i} in hydrated history"
            );
        }

        manager.shutdown().await;
        drop(manager);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hard_queue_fifo_barrier_blocks_user_messages_and_allows_reports_and_tells() {
        let mut session = Session::default();
        let add = |s: &mut Session, id: &str, input: Value| {
            let receipt = Receipt {
                request_id: id.into(),
                command: "prompt".into(),
                input: input.clone(),
                state: "accepted".into(),
                model: None,
                provider: None,
                workspace: None,
                error: None,
            };
            prompt::apply(&mut s.prompts, &receipt);
            s.receipts.insert(id.into(), receipt);
            s.queue.push(id.into());
        };
        add(&mut session, "p1", json!({"text": "/gpt-review"}));
        add(
            &mut session,
            "p2_hard",
            json!({"text": "which do you agree with", "hard_queue": true}),
        );
        add(&mut session, "p3", json!({"text": "fix them"}));
        add(&mut session, "p4", json!({"text": "open PR"}));
        add(&mut session, "p5", json!({"text": "/self-archive"}));

        // 1. Leading normal message dispatches first.
        assert_eq!(session.next_queued(None, |_| false).as_deref(), Some("p1"));
        session.queue.retain(|id| id != "p1");

        // 2. Once the Hard Queue prompt is at the head, normal messages behind it wait in FIFO order.
        assert_eq!(session.next_queued(None, |_| false), None);

        // 3. A child report (`notice_*`) bypasses the held Hard Queue head, even alongside `cleared`.
        add(
            &mut session,
            "notice_kid_r1",
            json!({"text": "child finished"}),
        );
        assert_eq!(
            session.next_queued(None, |_| false).as_deref(),
            Some("notice_kid_r1")
        );
        assert_eq!(
            session.next_queued(Some("p2_hard"), |_| false).as_deref(),
            Some("notice_kid_r1")
        );
        session.queue.retain(|id| id != "notice_kid_r1");

        // 4. Desktop tell (`sent` u64 via x-cloudroom-sender) and relayed tells bypass, unless hard-queued.
        add(
            &mut session,
            "tell_desktop",
            json!({"text": "desktop tell", "sent": 1_700_000_000_000u64}),
        );
        assert_eq!(
            session.next_queued(None, |_| false).as_deref(),
            Some("tell_desktop")
        );
        session.queue.retain(|id| id != "tell_desktop");

        add(
            &mut session,
            "tell_hard",
            json!({"text": "hard tell", "sender_thread_id": "thr_kid", "hard_queue": true}),
        );
        assert_eq!(session.next_queued(None, |_| false), None);
        session.queue.retain(|id| id != "tell_hard");

        for (id, field) in [
            (
                "tell_sender_thread",
                json!({"text": "hi", "sender_thread_id": "thr_kid"}),
            ),
            (
                "tell_relay_from",
                json!({"text": "hi", "relay_from": "thr_kid"}),
            ),
            ("tell_sender", json!({"text": "hi", "sender": "thr_kid"})),
        ] {
            add(&mut session, id, field);
            assert_eq!(session.next_queued(None, |_| false).as_deref(), Some(id));
            session.queue.retain(|q| q != id);
        }

        // 5. Once children settle (`cleared == Some("p2_hard")`), the Hard Queue head runs, then p3..p5.
        assert_eq!(
            session.next_queued(Some("p2_hard"), |_| false).as_deref(),
            Some("p2_hard")
        );
        session.queue.retain(|id| id != "p2_hard");
        assert_eq!(session.next_queued(None, |_| false).as_deref(), Some("p3"));
        session.queue.retain(|id| id != "p3");
        assert_eq!(session.next_queued(None, |_| false).as_deref(), Some("p4"));
        session.queue.retain(|id| id != "p4");
        assert_eq!(session.next_queued(None, |_| false).as_deref(), Some("p5"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn hard_queue_cancel_reorder_clear_send_now_stop_pause_and_unarchive_kick() {
        let dir = std::env::temp_dir().join(format!(
            "cloudroom-hard-queue-e2e-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let state_dir = dir.join("state");
        let repo_dir = dir.join("repo");
        let home_dir = dir.join("home");
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(&repo_dir).unwrap();
        std::fs::create_dir_all(&home_dir).unwrap();

        let agy_home = home_dir.join(".gemini/antigravity-cli");
        std::fs::create_dir_all(agy_home.join("conversations")).unwrap();

        let log_file = dir.join("acp-log.jsonl");
        let fake_acp = dir.join("fake-acp.py");
        let script = format!(
            r#"#!/usr/bin/env python3
import json, sys
from pathlib import Path

log_path = Path({log_path:?})
conv_dir = Path({conv_dir:?})
def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    mid = msg.get("id")
    method = msg.get("method")
    if method == "initialize":
        send({{"jsonrpc": "2.0", "id": mid, "result": {{"protocolVersion": 1, "agentCapabilities": {{"loadSession": True}}}}}})
    elif method in ("session/new", "session/resume"):
        sid = "00000000-0000-4000-8000-000000000001"
        (conv_dir / f"{{sid}}.db").write_bytes(b"sqlite")
        send({{"jsonrpc": "2.0", "id": mid, "result": {{"sessionId": sid, "configOptions": []}}}})
    elif method == "session/prompt":
        prompt = msg["params"]["prompt"]
        text = "\n".join(p.get("text", "") for p in prompt if p.get("type") == "text")
        with log_path.open("a") as f:
            f.write(json.dumps({{"text": text}}) + "\n")
        send({{"jsonrpc": "2.0", "method": "session/update", "params": {{"sessionId": msg["params"]["sessionId"], "update": {{"sessionUpdate": "agent_message_chunk", "content": {{"type": "text", "text": "ok"}}}}}}}})
        send({{"jsonrpc": "2.0", "id": mid, "result": {{"stopReason": "end_turn"}}}})
"#,
            log_path = log_file.to_string_lossy(),
            conv_dir = agy_home.join("conversations").to_string_lossy(),
        );
        std::fs::write(&fake_acp, script).unwrap();
        std::fs::set_permissions(&fake_acp, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mut harnesses = std::collections::BTreeMap::new();
        harnesses.insert(
            runtime::Kind::Antigravity,
            crate::config::HarnessConfig {
                binary: fake_acp.clone(),
                home: agy_home,
                model: "default".into(),
                provider: None,
            },
        );
        let config = Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            token: String::new(),
            state_dir,
            repository: repo_dir,
            api_url: None,
            store: "test".into(),
            instance: None,
            account_home: home_dir,
            default_harness: runtime::Kind::Antigravity,
            harnesses,
            storage: None,
            rpc_timeout: Duration::from_secs(10),
            diagnostic_upload: Duration::from_secs(60),
            previous_exit_wait: Duration::ZERO,
        };
        let manager = Manager::open(config).unwrap();
        let (sid_owned, _) = manager
            .start(
                "start_1".into(),
                Some(runtime::Kind::Antigravity),
                None,
                None,
                (None, None),
                StartOptions::default(),
            )
            .await
            .unwrap();
        let sid = sid_owned.as_str();

        async fn wait_for(
            mgr: &Arc<Manager>,
            sid: &str,
            label: &str,
            pred: impl Fn(&Local) -> bool,
        ) {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                if pred(&mgr.local.lock().unwrap()) {
                    return;
                }
                if Instant::now() >= deadline {
                    let local = mgr.local.lock().unwrap();
                    let s = local.sessions.get(sid);
                    panic!(
                        "timed out waiting for {label}: state={:?} ready={:?} queue={:?} paused={:?} archived={:?} checking={:?} err={:?}",
                        s.map(|s| &s.state),
                        s.map(|s| s.ready),
                        s.map(|s| &s.queue),
                        s.map(|s| s.queue_paused),
                        s.map(|s| s.archived),
                        s.map(|s| s.checking_children),
                        s.and_then(|s| s.startup_error.as_deref()),
                    );
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
        let sent_texts = || -> Vec<String> {
            std::fs::read_to_string(&log_file)
                .unwrap_or_default()
                .lines()
                .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                .filter_map(|v| {
                    v["text"]
                        .as_str()
                        .map(|t| t.rsplit("\n\n").next().unwrap_or(t).to_owned())
                })
                .collect()
        };

        wait_for(&manager, sid, "initial_idle", |local| {
            local
                .sessions
                .get(sid)
                .is_some_and(|s| s.ready && s.state == SessionState::Idle)
        })
        .await;

        // Keep a running shared child so Hard Queue prompts stay held until cleared/cancelled/reordered.
        {
            let mut local = manager.local.lock().unwrap();
            let kid_start = json!({"request_id":"ks","command":"start","state":"completed","input":{"parent_session":sid}});
            local.append("s_kid", "receipt", kid_start, None).unwrap();
            local
                .append("s_kid", "state", json!({"state":"running"}), None)
                .unwrap();
        }

        // 1. Delete Hard Queue head -> immediately advances the normal message behind it.
        manager
            .command(
                sid,
                "h1".into(),
                "prompt",
                json!({"text":"hard 1","hard_queue":true}),
            )
            .unwrap();
        manager
            .command(sid, "n1".into(), "prompt", json!({"text":"normal 1"}))
            .unwrap();
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert!(sent_texts().is_empty(), "normal 1 must wait behind hard 1");

        manager
            .command(
                sid,
                "c1".into(),
                "cancel",
                json!({"target_request_id":"h1"}),
            )
            .unwrap();
        wait_for(&manager, sid, "after_cancel_h1", |local| {
            local.sessions[sid].state == SessionState::Idle && local.sessions[sid].queue.is_empty()
        })
        .await;
        assert_eq!(sent_texts(), vec!["normal 1"]);

        // 2. Reorder normal above Hard Queue head -> immediately advances normal, leaving hard held.
        manager
            .command(
                sid,
                "h2".into(),
                "prompt",
                json!({"text":"hard 2","hard_queue":true}),
            )
            .unwrap();
        manager
            .command(sid, "n2".into(), "prompt", json!({"text":"normal 2"}))
            .unwrap();
        manager
            .command(sid, "ro1".into(), "reorder", json!({"order":["n2","h2"]}))
            .unwrap();
        wait_for(&manager, sid, "after_reorder_n2", |local| {
            local.sessions[sid].state == SessionState::Idle && local.sessions[sid].queue == ["h2"]
        })
        .await;
        assert_eq!(sent_texts(), vec!["normal 1", "normal 2"]);

        // 3. clear_session_queue cancels in reverse so trailing messages never dispatch when head cancels.
        manager
            .command(sid, "n3".into(), "prompt", json!({"text":"normal 3"}))
            .unwrap();
        manager
            .command(sid, "n4".into(), "prompt", json!({"text":"normal 4"}))
            .unwrap();
        let cleared = relay::clear_session_queue(&manager, sid, "qclr").unwrap();
        assert_eq!(cleared["deleted"], json!(["h2", "n3", "n4"]));
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(sent_texts(), vec!["normal 1", "normal 2"]);

        // 4. Send now (`resume` with `send_now`) bypasses Hard Queue and runs head + trailing.
        manager
            .command(
                sid,
                "h3".into(),
                "prompt",
                json!({"text":"hard 3","hard_queue":true}),
            )
            .unwrap();
        manager
            .command(sid, "n5".into(), "prompt", json!({"text":"normal 5"}))
            .unwrap();
        manager
            .command(sid, "sn1".into(), "resume", json!({"send_now":"h3"}))
            .unwrap();
        wait_for(&manager, sid, "after_send_now_h3", |local| {
            local.sessions[sid].state == SessionState::Idle && local.sessions[sid].queue.is_empty()
        })
        .await;
        assert_eq!(
            sent_texts(),
            vec!["normal 1", "normal 2", "hard 3", "normal 5"]
        );

        // 5. Manual Stop pause (`queue_paused`) is preserved across cancel and set_archived(false).
        manager
            .command(sid, "st1".into(), "stop", json!({}))
            .unwrap();
        manager
            .command(
                sid,
                "h4".into(),
                "prompt",
                json!({"text":"hard 4","hard_queue":true}),
            )
            .unwrap();
        manager
            .command(sid, "n6".into(), "prompt", json!({"text":"normal 6"}))
            .unwrap();
        manager
            .command(
                sid,
                "c2".into(),
                "cancel",
                json!({"target_request_id":"h4"}),
            )
            .unwrap();
        manager.set_archived(sid, true).unwrap();
        manager.set_archived(sid, false).unwrap();
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(
            sent_texts(),
            vec!["normal 1", "normal 2", "hard 3", "normal 5"]
        );
        assert!(manager.local.lock().unwrap().sessions[sid].queue_paused);
        manager
            .command(
                sid,
                "c3".into(),
                "cancel",
                json!({"target_request_id":"n6"}),
            )
            .unwrap();
        manager
            .command(sid, "res1".into(), "resume", json!({}))
            .unwrap();

        // 6. Unarchiving a thread with a held Hard Queue prompt kicks wait_for_children and releases once child finishes.
        manager
            .command(
                sid,
                "h5".into(),
                "prompt",
                json!({"text":"hard 5","hard_queue":true}),
            )
            .unwrap();
        manager.set_archived(sid, true).unwrap();
        // Child finishes while parent is archived.
        {
            let mut local = manager.local.lock().unwrap();
            local
                .append("s_kid", "state", json!({"state":"idle"}), None)
                .unwrap();
            local
                .append(
                    "s_kid",
                    "archive",
                    json!({"archived":true,"user":true}),
                    None,
                )
                .unwrap();
        }
        tokio::time::sleep(Duration::from_millis(80)).await;
        assert_eq!(
            sent_texts(),
            vec!["normal 1", "normal 2", "hard 3", "normal 5"],
            "archived session stays idle until restored"
        );
        manager.set_archived(sid, false).unwrap();
        wait_for(&manager, sid, "after_unarchive_h5", |local| {
            local.sessions[sid].state == SessionState::Idle && local.sessions[sid].queue.is_empty()
        })
        .await;
        assert_eq!(
            sent_texts(),
            vec!["normal 1", "normal 2", "hard 3", "normal 5", "hard 5"]
        );

        manager.shutdown().await;
        drop(manager);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
