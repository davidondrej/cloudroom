//! Replays and appends journal records: the session state machine.
use super::*;

/// Bump when `apply` builds state differently, so older snapshots are replayed from the journal instead.
const SNAPSHOT_VERSION: u32 = 2;
/// The request IDs of Core's own Stop and resume for a rejected login.
const LOGIN_PAUSE: &str = "login_";
/// A busy sandbox wrote up to ~100k records an hour; this bounds the replay after an unplanned stop.
const SNAPSHOT_EVERY: u64 = 20_000;

/// A session's phase. It is saved and sent as the same strings as before, so journals, snapshots and older apps
/// read it unchanged. `Other` keeps a string this Core doesn't know, such as a record without a state ("unknown").
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "String", into = "String")]
pub enum SessionState {
    Pending,
    /// Written by Core v0.1.10-0.1.12; their journals still replay it.
    WaitingForFiles,
    Starting,
    Resuming,
    StartingTurn,
    Running,
    Interrupting,
    Closing,
    Idle,
    Sleeping,
    Suspended,
    Rewinding,
    Closed,
    Failed,
    ProcessLost,
    /// History read from the database, with no session on this machine (history.rs).
    SavedHistoryOnly,
    Other(String),
}

/// An empty state, as the old `String` default was; real sessions always set one.
impl Default for SessionState {
    fn default() -> Self {
        Self::Other(String::new())
    }
}

impl SessionState {
    pub fn name(&self) -> &str {
        match self {
            Self::Pending => "pending",
            Self::WaitingForFiles => "waiting_for_files",
            Self::Starting => "starting",
            Self::Resuming => "resuming",
            Self::StartingTurn => "starting_turn",
            Self::Running => "running",
            Self::Interrupting => "interrupting",
            Self::Closing => "closing",
            Self::Idle => "idle",
            Self::Sleeping => "sleeping",
            Self::Suspended => "suspended",
            Self::Rewinding => "rewinding",
            Self::Closed => "closed",
            Self::Failed => "failed",
            Self::ProcessLost => "process_lost",
            Self::SavedHistoryOnly => "saved_history_only",
            Self::Other(name) => name,
        }
    }
}

impl From<String> for SessionState {
    fn from(name: String) -> Self {
        match name.as_str() {
            "pending" => Self::Pending,
            "waiting_for_files" => Self::WaitingForFiles,
            "starting" => Self::Starting,
            "resuming" => Self::Resuming,
            "starting_turn" => Self::StartingTurn,
            "running" => Self::Running,
            "interrupting" => Self::Interrupting,
            "closing" => Self::Closing,
            "idle" => Self::Idle,
            "sleeping" => Self::Sleeping,
            "suspended" => Self::Suspended,
            "rewinding" => Self::Rewinding,
            "closed" => Self::Closed,
            "failed" => Self::Failed,
            "process_lost" => Self::ProcessLost,
            "saved_history_only" => Self::SavedHistoryOnly,
            _ => Self::Other(name),
        }
    }
}

impl From<SessionState> for String {
    fn from(state: SessionState) -> Self {
        match state {
            SessionState::Other(name) => name,
            known => known.name().to_owned(),
        }
    }
}

/// The replayed state at journal position `sequence`, so startup replays only newer records.
/// Listing and reading every record took over a minute in a sandbox with ~500k of them.
#[derive(Serialize, Deserialize)]
struct Snapshot<S = Vec<Saved>, Q = BTreeMap<String, Vec<u64>>> {
    version: u32,
    sequence: u64,
    sessions: S,
    sequences: Q,
}

#[derive(Serialize, Deserialize)]
struct Saved<S = Session> {
    session: S,
    derived: Derived,
}

/// Fields `apply` builds that the session API leaves out (`serde(skip)`). Any new one belongs here too.
#[derive(Serialize, Deserialize)]
struct Derived {
    failure: Option<String>,
    has_dispatched: bool,
    #[serde(default)]
    fresh_context: bool,
    #[serde(default)]
    first_prompt: Option<String>,
    last_activity: Option<u64>,
    last_prompt_state: Option<String>,
    last_prompt_error: Option<String>,
    model: Option<String>,
    storage_warned: bool,
    recovery_attempted: bool,
    close_request: Option<String>,
    harness_pid: Option<u32>,
    usage_limited: bool,
    #[serde(default)]
    usage_resets_ms: Option<u64>,
    #[serde(default)]
    resume_loop: Option<String>,
    #[serde(default)]
    resume_spent: Vec<String>,
    #[serde(default)]
    limit_episode: u64,
    #[serde(default)]
    limit_resumes: u32,
    #[serde(default)]
    resume_refused: bool,
    #[serde(default)]
    awaits: Option<(String, String)>,
    #[serde(default)]
    waits: u32,
    #[serde(default)]
    resume_plan_only: bool,
    #[serde(default)]
    guarded_turn: bool,
    #[serde(default)]
    replies: Vec<(String, String)>,
    #[serde(default)]
    tokens: tokens::Tokens,
    /// Missing in snapshots from before token counting: their base is unknown, so the next reading only sets it.
    #[serde(default)]
    tokens_restored: Option<bool>,
    #[serde(default)]
    auto_compact_window: Option<u64>,
}

/// Explicit auto-compact window change: `Some(Some(w))` sets `w` (>= 100k), `Some(None)` clears (`0`), `None` inherits.
pub(super) fn auto_compact_window_update(input: &Value) -> Option<Option<u64>> {
    input
        .get("auto_compact_window")
        .and_then(Value::as_u64)
        .map(|w| (w >= 100_000).then_some(w))
}

impl Derived {
    fn of(s: &Session) -> Self {
        Self {
            failure: s.failure.clone(),
            has_dispatched: s.has_dispatched,
            fresh_context: s.fresh_context,
            first_prompt: s.first_prompt.clone(),
            last_activity: s.last_activity,
            last_prompt_state: s.last_prompt_state.clone(),
            last_prompt_error: s.last_prompt_error.clone(),
            model: s.model.clone(),
            storage_warned: s.storage_warned,
            recovery_attempted: s.recovery_attempted,
            close_request: s.close_request.clone(),
            harness_pid: s.harness_pid,
            usage_limited: s.usage_limited,
            usage_resets_ms: s.usage_resets_ms,
            resume_loop: s.resume_loop.clone(),
            resume_spent: s.resume_spent.clone(),
            limit_episode: s.limit_episode,
            awaits: s.awaits.clone(),
            waits: s.waits,
            resume_plan_only: s.resume_plan_only,
            guarded_turn: s.guarded_turn,
            limit_resumes: s.limit_resumes,
            resume_refused: s.resume_refused,
            replies: s.replies.clone(),
            tokens: s.tokens,
            tokens_restored: Some(s.tokens_restored),
            auto_compact_window: s.auto_compact_window,
        }
    }

    fn restore(self, s: &mut Session) {
        s.failure = self.failure;
        s.has_dispatched = self.has_dispatched;
        s.fresh_context = self.fresh_context;
        s.first_prompt = self.first_prompt;
        s.last_activity = self.last_activity;
        s.last_prompt_state = self.last_prompt_state;
        s.last_prompt_error = self.last_prompt_error;
        s.model = self.model;
        s.storage_warned = self.storage_warned;
        s.recovery_attempted = self.recovery_attempted;
        s.close_request = self.close_request;
        s.harness_pid = self.harness_pid;
        s.usage_limited = self.usage_limited;
        s.usage_resets_ms = self.usage_resets_ms;
        s.resume_loop = self.resume_loop;
        s.resume_spent = self.resume_spent;
        s.limit_episode = self.limit_episode;
        s.limit_resumes = self.limit_resumes;
        s.resume_refused = self.resume_refused;
        s.awaits = self.awaits;
        s.waits = self.waits;
        s.resume_plan_only = self.resume_plan_only;
        s.guarded_turn = self.guarded_turn;
        s.replies = self.replies;
        s.tokens = self.tokens;
        s.tokens_restored = self.tokens_restored.unwrap_or(true);
        s.auto_compact_window = self.auto_compact_window;
    }
}

/// A journal write that failed, told apart from a record refused before it (`recover_native`). Same kind and text.
#[derive(Debug)]
struct Unwritten(io::Error);
impl std::fmt::Display for Unwritten {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.0.fmt(f)
    }
}
impl std::error::Error for Unwritten {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.0)
    }
}

impl Local {
    /// Opens the journal and rebuilds the sessions: from a usable snapshot, then the records after it.
    /// A missing, unreadable, older or too-new snapshot means a full replay.
    pub(super) fn open(directory: &std::path::Path) -> io::Result<Self> {
        let mut snapshot = None;
        let journal = Journal::open_from(directory, || {
            snapshot = Journal::read_snapshot(directory)
                .and_then(|bytes| serde_json::from_slice::<Snapshot>(&bytes).ok())
                .filter(|s| s.version == SNAPSHOT_VERSION);
            snapshot.as_ref().map_or(0, |s| s.sequence)
        })?;
        let (changed, _) = watch::channel(journal.last());
        let mut local = Local {
            loud: journal.last(),
            journal,
            sessions: BTreeMap::new(),
            sequences: BTreeMap::new(),
            transcripts: BTreeMap::new(),
            changed,
            database_available: true,
            report_waits: false,
            draining: false,
            snapshot_at: 0,
            browser: sleep::Browser::Paused,
            browser_owner: None,
        };
        if let Some(snapshot) = snapshot.filter(|s| s.sequence <= local.journal.last()) {
            for Saved {
                mut session,
                derived,
            } in snapshot.sessions
            {
                derived.restore(&mut session);
                local.sessions.insert(session.session_id.clone(), session);
            }
            local.sequences = snapshot.sequences;
            local.snapshot_at = snapshot.sequence;
        }
        for sequence in local.snapshot_at + 1..=local.journal.last() {
            let record: Record = serde_json::from_slice(&local.journal.read(sequence)?)?;
            if record.sequence != sequence {
                return Err(io::Error::other("journal sequence mismatch"));
            }
            local.apply(&record)?;
            // A first replay of a large journal can outlast the wake's wait, which then restarts Core.
            // Saved progress lets that next start continue from here.
            if sequence >= local.snapshot_at + SNAPSHOT_EVERY {
                local.snapshot(sequence, true);
            }
        }
        Ok(local)
    }

    /// Saves the native records an agent wrote while Core was stopped. History that can't be read loses the
    /// conversation; a journal write that fails (a full disk) is Core's, so it fails the start and loses nothing (#4442).
    pub(super) fn recover_native(
        &mut self,
        session: &Session,
        recover: impl FnOnce(&mut dyn FnMut(runtime::Event) -> io::Result<()>) -> io::Result<()>,
    ) -> io::Result<()> {
        let mut unwritten = None;
        let Err(error) = recover(&mut |event| {
            if let runtime::Event::Record { kind, data, native } = event {
                // Only the journal write is Core's: a record that fails its cursor check is the history's.
                self.append(&session.session_id, kind, data, native)
                    .map_err(|error| {
                        if error.get_ref().is_some_and(|e| e.is::<Unwritten>()) {
                            io::Error::from(unwritten.insert(error).kind())
                        } else {
                            error
                        }
                    })?;
            }
            Ok(())
        }) else {
            return Ok(());
        };
        if let Some(error) = unwritten {
            return Err(error);
        }
        let reason = format!("native history missing, changed or unreadable: {error}");
        self.append(
            &session.session_id,
            "native_history_unavailable",
            json!({"reason":reason}),
            None,
        )?;
        if session.can_resume() {
            // The reason goes with the state too: apps show a lost session's reason, not this record.
            self.append(
                &session.session_id,
                "state",
                json!({"state":SessionState::ProcessLost,"reason":format!("The agent's saved conversation could not be reopened, so this thread can't continue ({reason}).")}),
                None,
            )?;
            self.fail_pending(&session.session_id)
                .map_err(|_| io::Error::other("cannot record native recovery failure"))?;
        }
        Ok(())
    }

    /// Saves the replayed state. A failure only costs a longer replay at the next start.
    pub(super) fn save_snapshot(&mut self) {
        self.snapshot(self.journal.last(), true);
    }

    /// `sequence` is the last record the state includes. When `sync_transcripts` is false (live periodic snapshots),
    /// transcript encoding and fsync run off-lock on a blocking thread; startup/sleep/shutdown flush synchronously.
    fn snapshot(&mut self, sequence: u64, sync_transcripts: bool) {
        self.flush_dirty_transcripts(sync_transcripts);
        if sequence == self.snapshot_at {
            return;
        }
        let snapshot = Snapshot {
            version: SNAPSHOT_VERSION,
            sequence,
            sessions: (self.sessions.values())
                .map(|session| Saved {
                    session,
                    derived: Derived::of(session),
                })
                .collect::<Vec<_>>(),
            sequences: &self.sequences,
        };
        // A failure waits for the next scheduled save rather than retrying on every record.
        self.snapshot_at = sequence;
        match serde_json::to_vec(&snapshot).map(|bytes| self.journal.write_snapshot(&bytes)) {
            Ok(Ok(())) => {}
            Ok(Err(error)) => eprintln!("Cloudroom could not save the replay snapshot: {error}"),
            Err(error) => eprintln!("Cloudroom could not encode the replay snapshot: {error}"),
        }
    }

    fn flush_dirty_transcripts(&mut self, synchronous: bool) {
        let dir = self.journal.directory().to_owned();
        let mut to_remove = Vec::new();
        let mut batch: Vec<(String, Option<prompt::Transcript>)> = Vec::new();
        for (id, state) in self.transcripts.iter_mut() {
            if !state.dirty {
                continue;
            }
            if state.transcript.exceeds_cap() {
                to_remove.push(id.clone());
                batch.push((id.clone(), None));
            } else {
                state.dirty = false;
                state.saved_sequence = state.transcript.sequence;
                batch.push((id.clone(), Some(state.transcript.clone())));
            }
        }
        for id in to_remove {
            self.transcripts.remove(&id);
        }
        self.enforce_transcript_ram_cap(None);
        if batch.is_empty() {
            return;
        }
        let write = move || {
            for (id, transcript) in batch {
                match transcript {
                    Some(transcript) => {
                        if let Err(error) = prompt::save_transcript(&dir, &id, &transcript) {
                            eprintln!("Cloudroom could not save transcript for {id}: {error}");
                        }
                    }
                    None => prompt::remove_transcript(&dir, &id),
                }
            }
        };
        if !synchronous && let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn_blocking(write);
        } else {
            write();
        }
    }

    /// Keeps total cached transcript text across all sessions within `MAX_TOTAL_TRANSCRIPT_BYTES` by evicting the
    /// oldest clean entries first (their files are already on disk).
    pub(super) fn enforce_transcript_ram_cap(&mut self, keep: Option<&str>) {
        let mut total: usize = self
            .transcripts
            .values()
            .map(|state| state.transcript.text_bytes())
            .sum();
        if total <= prompt::MAX_TOTAL_TRANSCRIPT_BYTES {
            return;
        }
        let mut candidates: Vec<(u64, String, usize)> = self
            .transcripts
            .iter()
            .filter(|(id, state)| !state.dirty && keep != Some(id.as_str()))
            .map(|(id, state)| {
                (
                    state.transcript.sequence,
                    id.clone(),
                    state.transcript.text_bytes(),
                )
            })
            .collect();
        candidates.sort_unstable_by_key(|(seq, _, _)| *seq);
        for (_, id, bytes) in candidates {
            if total <= prompt::MAX_TOTAL_TRANSCRIPT_BYTES {
                break;
            }
            if self.transcripts.remove(&id).is_some() {
                total = total.saturating_sub(bytes);
            }
        }
    }

    pub(super) fn agent_counts(&self) -> AgentCounts {
        let mut counts = AgentCounts::default();
        for session in self.sessions.values() {
            match session.dashboard_state() {
                "working" => counts.working += 1,
                "queued" => counts.queued += 1,
                "waiting" => counts.waiting += 1,
                "sleeping" => counts.sleeping += 1,
                "failed" => counts.failed += 1,
                _ => {}
            }
            // An archived thread's leftover jobs, or a low-disk pause, never keep the sandbox awake.
            if !session.archived && !session.storage_paused {
                if session.has_background_jobs() {
                    counts.background += 1;
                }
                if session.has_awaited_background_jobs() {
                    counts.awaited += 1;
                }
            }
            counts.last_activity = counts.last_activity.max(session.last_activity);
        }
        counts
    }

    /// Core's own Stop or resume for a rejected login, saved like a user's, so it survives a sleep and apps show the
    /// messages that wait.
    pub(super) fn settle_pause(&mut self, id: &str, command: &str) -> Result<()> {
        let request = format!("{LOGIN_PAUSE}{command}_{}", now_ms());
        let receipt = json!({"request_id":request,"command":command,"state":"accepted","input":{}});
        self.append(id, "receipt", receipt, None)?;
        self.finish_receipt(id, &request, "completed")
    }

    pub(super) fn finish_receipt(&mut self, id: &str, request: &str, state: &str) -> Result<()> {
        self.finish_receipt_with(id, request, state, None)
    }

    pub(super) fn finish_receipt_with(
        &mut self,
        id: &str,
        request: &str,
        state: &str,
        error: Option<String>,
    ) -> Result<()> {
        let mut receipt = self
            .sessions
            .get(id)
            .and_then(|s| s.receipts.get(request))
            .cloned()
            .ok_or(Error::NotFound)?;
        if matches!(
            receipt.state.as_str(),
            "completed" | "interrupted" | "failed" | "unknown_after_restart" | "cancelled"
        ) || receipt.state == state
        {
            return Ok(());
        }
        receipt.state = state.into();
        if error.is_some() {
            receipt.error = error;
        }
        // A top-level thread's failed prompt tells the phone its error (relay.rs `next_push`), whether the harness
        // reported it or Core failed it before it started. So does a turn lost with an error (its agent died).
        let session = &self.sessions[id];
        let lost = state.starts_with("unknown") && receipt.error.is_some();
        if (state == "failed" || lost)
            && receipt.command == "prompt"
            && receipt.input.get("push").is_none()
            && session.parent_session.is_none()
            && session.parent_thread().is_none()
        {
            let error = receipt.error.as_deref().unwrap_or("");
            receipt.input["push"] = json!(super::relay::first_line(error, 180));
        }
        // A turn its parent hears of keeps when it ended, after any other of its turns, also within a millisecond: the
        // parent's reports keep the order the turns ended in, and a self-started one says when the child went quiet (#217).
        if matches!(receipt.command.as_str(), "prompt" | "auto") && state != "cancelled" {
            let last = (self.sessions[id].receipts.values())
                .filter_map(|r| r.input["ended"].as_u64())
                .max();
            receipt.input["ended"] = json!(now_ms().max(last.map_or(0, |at| at + 1)));
            // Its parent's report says so even if it is sent once the tasks have ended (F#8425).
            if state == "completed" && self.sessions[id].has_awaited_background_jobs() {
                receipt.input["background"] = json!(true);
            }
        }
        self.append(
            id,
            "receipt",
            serde_json::to_value(&receipt).map_err(io::Error::other)?,
            None,
        )?;
        super::children::supersede(self, id, &receipt)
    }

    pub(super) fn fail_pending(&mut self, id: &str) -> Result<()> {
        self.fail_pending_because(id, None)
    }

    /// Fail queued prompts, keeping the cause on each receipt (ADR 0123).
    pub(super) fn fail_pending_because(&mut self, id: &str, cause: Option<&str>) -> Result<()> {
        for request in self.sessions[id].queue.clone() {
            self.finish_receipt_with(id, &request, "failed", cause.map(str::to_owned))?;
        }
        // A compaction waiting for an agent that won't come back never holds the session.
        if let Some(request) = self.sessions[id].compact_request.clone() {
            self.finish_receipt_with(id, &request, "failed", cause.map(str::to_owned))?;
        }
        Ok(())
    }

    pub(super) fn apply(&mut self, record: &Record) -> io::Result<()> {
        if record.kind == "teleport" {
            let before = self.sequences.get(&record.session_id).map_or(0, Vec::len);
            for data in std::iter::once(&record.data["receipt"]).chain(
                record.data["prompts"]
                    .as_array()
                    .ok_or_else(|| io::Error::other("invalid imported prompts"))?,
            ) {
                self.apply(&Record {
                    kind: "receipt".into(),
                    data: data.clone(),
                    native: None,
                    ..record.clone()
                })?;
            }
            let session = self.sessions.get_mut(&record.session_id).unwrap();
            session.native_id = Some(
                record.data["native_id"]
                    .as_str()
                    .ok_or_else(|| io::Error::other("missing imported identity"))?
                    .into(),
            );
            session.native_path = Some(
                record.data["native_path"]
                    .as_str()
                    .ok_or_else(|| io::Error::other("missing imported history"))?
                    .into(),
            );
            // A chat that arrived whole starts at its end (ADR 20261104-012035). Older records copy it from the start.
            if let Some(cursor) = record.data.get("native_cursor") {
                session.native_cursor = cursor.clone();
                session.native_offset = cursor["offset"].as_u64().unwrap_or(0);
            }
            session.state = SessionState::Suspended;
            session.tokens_restored = true;
            session.last_usage = None;
            let sequences = self.sequences.entry(record.session_id.clone()).or_default();
            sequences.truncate(before);
            sequences.push(record.sequence);
            return Ok(());
        }
        let is_new = !self.sessions.contains_key(&record.session_id);
        let session = self
            .sessions
            .entry(record.session_id.clone())
            .or_insert_with(|| Session {
                session_id: record.session_id.clone(),
                state: SessionState::Starting,
                ..Session::default()
            });
        if is_new {
            self.transcripts
                .insert(record.session_id.clone(), prompt::TranscriptState::new());
        }
        session.last_sequence = record.sequence;
        if matches!(record.kind.as_str(), "text_delta" | "thinking_delta")
            && record.data["delta"].as_str().is_some_and(|s| !s.is_empty())
        {
            session.teleport_output = true;
        }
        // Lifecycle bookkeeping, such as restart recovery, is not user or agent activity. Neither are a harness's
        // environment notices, such as Codex's `skills/changed` after skills sync: they would keep idle work awake.
        let notice = record.kind == "native_event"
            && record.data["method"].as_str().is_some_and(|method| {
                ["skills/", "account/", "mcpServer/", "config/"]
                    .iter()
                    .any(|prefix| method.starts_with(prefix))
            });
        // Transcript backups can arrive at exit or on recovery. The turn's own events already count as activity.
        if !notice
            && !matches!(
                record.kind.as_str(),
                "state"
                    | "harness"
                    | "workspace"
                    | "launch_reasoning"
                    | "native_identity"
                    | "native_record"
                    | "native_history_unavailable"
                    | "parent_report"
                    | "push_report"
                    | "child_state"
                    | "child_start_state"
                    | "own_child"
                    | "thread_report"
                    | "continuing"
                    | "continued"
            )
        {
            session.last_activity = record.timestamp_ms.or(session.last_activity);
        }
        match record.kind.as_str() {
            "receipt" => {
                let receipt = serde_json::from_value::<Receipt>(record.data.clone())?;
                // A report that joined a waiting one is an `edit`.
                if matches!(receipt.command.as_str(), "prompt" | "edit") {
                    session.pending_notices.remove(&receipt.request_id);
                } else if receipt.command == "steer"
                    && receipt.state == "completed"
                    && let Some(request) = receipt.request_id.strip_suffix("_steer")
                {
                    session.pending_notices.remove(request);
                }
                // Only its first record sets the parent, so a later copy cannot undo a detach.
                if receipt.command == "start" && !session.receipts.contains_key(&receipt.request_id)
                {
                    session.parent_session =
                        receipt.input["parent_session"].as_str().map(str::to_owned);
                }
                if receipt.command == "start" {
                    if session.parent_session.is_some()
                        && receipt.state == "accepted"
                        && !session.receipts.contains_key(&receipt.request_id)
                    {
                        let task = Receipt {
                            request_id: receipt.request_id.replacen("child_", "task_", 1),
                            command: "prompt".into(),
                            input: if receipt.input["service_tier"].is_string() {
                                json!({"text":receipt.input["prompt"],"reasoning":receipt.input["reasoning"],"service_tier":receipt.input["service_tier"]})
                            } else {
                                json!({"text":receipt.input["prompt"],"reasoning":receipt.input["reasoning"]})
                            },
                            state: "accepted".into(),
                            model: None,
                            provider: None,
                            workspace: None,
                            error: None,
                        };
                        prompt::apply(&mut session.prompts, &task);
                        session.queue.push(task.request_id.clone());
                        session.receipts.insert(task.request_id.clone(), task);
                        session.state = SessionState::Pending;
                    }
                    session.workspace = receipt.workspace.clone().or(session.workspace.clone());
                    if receipt.state == "accepted"
                        && !session.receipts.contains_key(&receipt.request_id)
                    {
                        session.state = SessionState::Pending;
                    }
                    // Completing this receipt must not erase a default captured after it was accepted.
                    if let Some(level) = receipt.input["reasoning"].as_str() {
                        session.reasoning = Some(level.to_owned());
                    }
                    if receipt.model.is_some() {
                        session.model = receipt.model.clone();
                    }
                    if receipt.provider.is_some() {
                        session.provider = receipt.provider.clone();
                    }
                    session.harness = serde_json::from_value(
                        receipt
                            .input
                            .get("harness")
                            .cloned()
                            .unwrap_or(json!("codex")),
                    )?;
                }
                if receipt.state == "accepted"
                    && !session.receipts.contains_key(&receipt.request_id)
                {
                    if receipt.command == "stop" {
                        // The app also sends a separate Stop. Only treat it as an archive if the archive landed.
                        let agent = super::thread::agent_stop(&receipt.request_id)
                            || (session.archived && receipt.request_id.starts_with("archive_"));
                        session.agent_paused =
                            agent && (session.agent_paused || !session.queue_paused);
                        session.login_paused = receipt.request_id.starts_with(LOGIN_PAUSE);
                        session.queue_paused = true;
                    }
                    // Only a resume without `keep_paused` lifts the pause; older journals never have it.
                    if receipt.command == "resume" && receipt.input["keep_paused"] != true {
                        session.queue_paused = false;
                    }
                }
                if receipt.command == "close" {
                    session.close_request = Some(receipt.request_id.clone());
                }
                if receipt.command == "start" && session.title.is_none() {
                    session.title = receipt.input["title"].as_str().map(str::to_owned);
                }
                // The user's own work after an archive (an app's or the phone's, automatic resumes too), by its first
                // receipt: the archive is no longer their latest word. Core's notices and agents' tells aren't theirs.
                if [
                    "prompt", "steer", "edit", "rewind", "resume", "compact", "clear", "goal",
                ]
                .contains(&receipt.command.as_str())
                    && !session.receipts.contains_key(&receipt.request_id)
                    && (super::user_request(&receipt.request_id) || receipt.input["person"] == true)
                {
                    session.archived_since = None;
                }
                // Which computer last used the thread, and a user's prompt cancelling an archive the agent made (#237).
                if matches!(
                    receipt.command.as_str(),
                    "prompt" | "steer" | "edit" | "rewind"
                ) && receipt.state == "accepted"
                    && !session.receipts.contains_key(&receipt.request_id)
                {
                    if receipt.request_id.starts_with("app_") {
                        session.last_app_prompt = Some(
                            json!({"request_id":receipt.request_id,"sequence":record.sequence}),
                        );
                    }
                    if super::user_request(&receipt.request_id) || receipt.input["person"] == true {
                        session.had_user_prompt = true;
                        session
                            .thread_reports
                            .retain(|report| report["kind"] != "archived");
                    }
                }
                if receipt.command == "prompt" {
                    // Acceptance is also queue insertion: one fsynced record, including
                    // legacy receipts whose separate enqueue write never finished.
                    if receipt.state == "accepted"
                        && !session.receipts.contains_key(&receipt.request_id)
                    {
                        // A compaction's follow-up (`first`) runs right after it, before older messages.
                        if receipt.input["first"] == true {
                            session.queue.insert(0, receipt.request_id.clone());
                        } else {
                            session.queue.push(receipt.request_id.clone());
                        }
                        session.recovery_attempted = false; // A new user request permits one recovery.
                        if let Some(window) = auto_compact_window_update(&receipt.input) {
                            session.auto_compact_window = window;
                        }
                        // Only the resume loop's own prompt counts toward the cap, not a notice, switch, or user's.
                        let resumes = session.resume_loop.as_deref().is_some_and(|id| {
                            super::accounts::loop_request(id, &receipt.request_id)
                        });
                        session.limit_resumes += u32::from(resumes);
                        // Any accepted prompt ends this limit: its loop retires now, so a limit that hits again
                        // at once gets a loop with its own schedule, never this one.
                        session.moved_on(&receipt.request_id, resumes);
                    }
                    if !matches!(receipt.state.as_str(), "accepted" | "running" | "delivered") {
                        session.queue.retain(|id| id != &receipt.request_id);
                        if receipt.state != "cancelled" {
                            session.last_prompt_state = Some(receipt.state.clone());
                            session.last_prompt_error = receipt.error.clone();
                        }
                    }
                    if matches!(receipt.state.as_str(), "completed" | "interrupted") {
                        session.recovery_attempted = false; // Healthy progress permits a later recovery.
                    }
                    if receipt.state == "completed" {
                        session.limit_resumes = 0;
                    }
                }
                if receipt.command == "cancel"
                    && matches!(receipt.state.as_str(), "accepted" | "completed")
                    && let Some(target) = receipt.input["target_request_id"].as_str()
                {
                    session.queue.retain(|id| id != target);
                }
                // The user's model pick (`model`): the session's model and effort from now on, restarts included.
                if receipt.command == "model"
                    && receipt.state == "accepted"
                    && !session.receipts.contains_key(&receipt.request_id)
                {
                    session.model = receipt.input["model"].as_str().map(str::to_owned);
                    if let Some(level) = receipt.input["reasoning"].as_str() {
                        session.reasoning = Some(level.to_owned());
                    }
                }
                // A speed pick, or the speed an agent started this child with.
                if matches!(receipt.command.as_str(), "start" | "model")
                    && !session.receipts.contains_key(&receipt.request_id)
                    && let Some(tier) = prompt::service_tier(&receipt.input)
                {
                    session.service_tier = Some(tier);
                }
                if receipt.command == "reorder"
                    && receipt.state == "accepted"
                    && !session.receipts.contains_key(&receipt.request_id)
                    && let Some(order) = receipt.input["order"].as_array()
                {
                    // Listed requests go first in the new order. Anything queued since, or
                    // missing from a stale list, keeps its place after them. Before any turn ran, the first prompt
                    // stays first unless listed: apps hide it from the queue they reorder (#2628).
                    let pinned = (session.queue.first()).filter(|first| {
                        !session.has_dispatched
                            && session.first_prompt.as_ref() == Some(*first)
                            && !order.contains(&json!(first))
                    });
                    let mut queue: Vec<String> = (pinned.into_iter().map(String::as_str))
                        .chain(order.iter().filter_map(Value::as_str))
                        .filter(|id| session.queue.iter().any(|queued| queued == id))
                        .map(str::to_owned)
                        .collect();
                    let rest: Vec<String> = session
                        .queue
                        .iter()
                        .filter(|id| !queue.contains(id))
                        .cloned()
                        .collect();
                    queue.extend(rest);
                    session.queue = queue;
                }
                if receipt.command == "compact" {
                    let terminal = matches!(
                        receipt.state.as_str(),
                        "completed"
                            | "failed"
                            | "interrupted"
                            | "unknown"
                            | "unknown_after_restart"
                    );
                    session.compacting = !terminal
                        && matches!(
                            receipt.state.as_str(),
                            "accepted" | "delivered" | "running" | "unknown"
                        );
                    session.compact_request = (!terminal).then(|| receipt.request_id.clone());
                }
                if receipt.command == "rewind" && receipt.state == "accepted" {
                    session.rewind_request = Some(receipt.request_id.clone());
                    session.state = SessionState::Rewinding;
                }
                prompt::apply(&mut session.prompts, &receipt);
                session.receipts.insert(receipt.request_id.clone(), receipt);
            }
            "native_identity" => {
                let id = record.data["id"]
                    .as_str()
                    .ok_or_else(|| io::Error::other("missing native identity"))?;
                // Before its first turn there is no chat to lose: a fresh start replaces it (Manager::relaunch).
                let changed = session.native_id.as_deref().is_some_and(|old| old != id);
                if changed && record.data["replaced"] != true && session.has_dispatched {
                    return Err(io::Error::other("native identity changed"));
                }
                if changed {
                    session.native_cursor = Value::Null;
                    session.native_offset = 0;
                }
                session.native_id = Some(id.into());
                session.fresh_context = false;
                if let Some(capabilities) = record.data.get("capabilities") {
                    session.capabilities = capabilities.clone();
                }
                if let Some(model) = record.data["model"].as_str() {
                    session.model = Some(model.into());
                }
                if let Some(provider) = record.data["provider"].as_str() {
                    session.provider = Some(provider.into());
                }
                if let Some(path) = record.data["path"].as_str() {
                    session.native_path = Some(path.into());
                }
            }
            "native_record" => {
                session.native_cursor = runtime::checkpoint(
                    session.harness,
                    &session.native_cursor,
                    &record.data,
                    record.native.as_deref(),
                )?;
                session.native_offset = session.native_cursor["offset"].as_u64().unwrap_or(0);
            }
            "state" => {
                session.state = SessionState::from(
                    record.data["state"]
                        .as_str()
                        .unwrap_or("unknown")
                        .to_owned(),
                );
                // A prompt's turn takes its `plan_only` guard; a turn the harness started itself keeps the one before.
                if session.state == SessionState::StartingTurn
                    && let Some(receipt) = record.data["request_id"]
                        .as_str()
                        .and_then(|request| session.receipts.get(request))
                    && receipt.command != "auto"
                {
                    session.guarded_turn = receipt.input["plan_only"] == true;
                }
                if session.state == SessionState::StartingTurn {
                    session.last_prompt_error = None;
                }
                session.failure = matches!(
                    session.state,
                    SessionState::Failed | SessionState::ProcessLost
                )
                .then(|| {
                    let reason = record.data["reason"].as_str().unwrap_or("unknown cause");
                    match record.data["stderr"].as_str() {
                        Some(stderr) => format!("{reason}\n{stderr}"),
                        None => reason.into(),
                    }
                });
                if matches!(
                    session.state,
                    SessionState::Resuming | SessionState::Suspended
                ) && record.data["recovery"] == true
                {
                    session.recovery_attempted = true;
                }
                if let Some(error) = record.data["startup_error"].as_str() {
                    session.startup_error = Some(error.into());
                    session.startup_reason = record.data["reason"].as_str().map(str::to_owned);
                } else if record.data["reason"] == "native resume or process cleanup failed" {
                    session.startup_error = Some("resume_failed".into());
                    session.startup_reason = Some("native resume or process cleanup failed".into());
                } else if session.state == SessionState::Idle {
                    session.startup_error = None;
                    session.startup_reason = None;
                }
                // The silence notice's clock: when this turn began, kept while its agent sends nothing (ADR 20261128-121637).
                let request = record.data["request_id"].as_str();
                session.starting_since = match session.state {
                    SessionState::StartingTurn if session.current_request.as_deref() == request => {
                        session.starting_since.or(record.timestamp_ms)
                    }
                    SessionState::StartingTurn => record.timestamp_ms,
                    _ => None,
                };
                if request.is_some() && session.current_request.as_deref() != request {
                    session.turn_progress = (record.timestamp_ms, 0, None);
                }
                session.current_request = record.data["request_id"].as_str().map(str::to_owned);
                session.current_turn = record.data["turn_id"].as_str().map(str::to_owned);
                // Dispatching a queued prompt removes it from the pending queue.
                if session.state == SessionState::StartingTurn
                    && let Some(request) = record.data["request_id"].as_str()
                {
                    session.has_dispatched = true;
                    session.queue.retain(|id| id != request);
                    // A newer turn runs: an earlier turn's limit no longer stops the thread, even if that limit was
                    // recorded after this prompt was accepted (queued behind it). Its loop retires now.
                    session.moved_on(request, false);
                }
            }
            "enqueue" => {} // Legacy queue membership is already reconstructed from its receipt.
            "item_started" => {
                // Claude and Pi name a tool, ACP agents (Cursor, OpenCode…) title it, Codex's own frame types it.
                let data = &record.data;
                let tool = if data["method"] == "item/started" {
                    codex_tool(record.native.as_deref())
                } else {
                    let tool = data["tool_name"].as_str();
                    tool.or(data["tool"]["title"].as_str()).map(str::to_owned)
                };
                if let Some(tool) = tool.filter(|t| !t.is_empty()) {
                    session.turn_progress.1 += 1;
                    session.turn_progress.2 = Some(tool.chars().take(200).collect());
                }
            }
            "harness" => {
                session.harness_pid = record.data["pid"].as_u64().map(|pid| pid as u32);
            }
            "reasoning" => {
                if let Some(level) = record.data["reasoning"].as_str() {
                    session.reasoning = Some(level.into());
                }
                session.owe("reasoning", &record.data, record.sequence);
            }
            "launch_reasoning" => {
                if session.reasoning.is_none() || record.data["clamped"].as_bool() == Some(true) {
                    session.reasoning = record.data["reasoning"].as_str().map(str::to_owned);
                }
            }
            "workspace" => session.workspace = Some(serde_json::from_value(record.data.clone())?),
            "checkpoint" => session.checkpoint = Some(record.data.clone()),
            "rewind" => {
                if let Some(id) = record.data["id"].as_str() {
                    session.native_id = Some(id.into());
                    session.fresh_context = false;
                }
                if let Some(path) = record.data["path"].as_str() {
                    session.native_path = Some(path.into());
                }
                session.native_cursor = record.data["cursor"].clone();
                session.native_offset = session.native_cursor["offset"].as_u64().unwrap_or(0);
                session.checkpoint = None;
                session.tokens_restored = true;
                session.last_usage = None;
                session.rewind_request = None;
                session.state = SessionState::Idle;
                if let Some(request) = record.data["request_id"].as_str()
                    && let Some(receipt) = session.receipts.get_mut(request)
                {
                    receipt.state = "completed".into();
                }
                if let Some(replacement) = record.data.get("replacement").filter(|v| !v.is_null()) {
                    let receipt: Receipt = serde_json::from_value(replacement.clone())?;
                    if !session.receipts.contains_key(&receipt.request_id) {
                        if let Some(window) = auto_compact_window_update(&receipt.input) {
                            session.auto_compact_window = window;
                        }
                        prompt::apply(&mut session.prompts, &receipt);
                        session.queue.push(receipt.request_id.clone());
                        session.receipts.insert(receipt.request_id.clone(), receipt);
                    }
                }
            }
            "rewind_failed" => {
                session.rewind_request = None;
                // A rewind settled after its agent died keeps the thread's state (#4166); older records read as idle.
                session.state = record.data["state"]
                    .as_str()
                    .map_or(SessionState::Idle, |state| state.to_owned().into());
            }
            "context_cleared" | "session_reset" => {
                session.fresh_context = true;
                session.native_id = None;
                session.native_path = None;
                session.native_cursor = Value::Null;
                session.native_offset = 0;
                session.checkpoint = None;
                session.has_dispatched = false;
                if record.kind == "context_cleared" {
                    session.queue_paused = false;
                    session.agent_paused = false;
                } else {
                    session.current_request = None;
                    session.current_turn = None;
                }
                session.failure = None;
                session.last_prompt_error = None;
                session.startup_error = None;
                session.startup_reason = None;
                session.recovery_attempted = false;
                session.tokens_restored = true;
                session.last_usage = None;
            }
            "archive" => {
                session.archived = true;
                session.archived_since = Some(record.sequence);
                // The thread's own archive by its agent reaches the website, once no other visible thread is left in
                // the sandbox (relay.rs). A user's archive went there from the app.
                session.owe("archived", &record.data, record.sequence);
                if record.data["self"] == true {
                    session.archive_turn = session.current_request.clone();
                }
                // Its children still starting never start (relay.rs).
                for start in session.child_starts.values_mut() {
                    if !start.done && start.error.is_none() {
                        start.error = Some("its thread was archived".to_owned());
                        start.body = Value::Null;
                    }
                }
            }
            "detach" => {
                session.parent_session = None;
                session.kept_from = record.data["from"].as_str().map(str::to_owned);
            }
            "title" => {
                session.title = record.data["title"].as_str().map(str::to_owned);
                session.titles += 1;
                session.owe("title", &record.data, record.sequence);
            }
            "pin" => {
                session.pinned = true;
                session.pins += 1;
                session.owe("pinned", &record.data, record.sequence);
            }
            "thread_report" => session
                .thread_reports
                .retain(|report| report["seq"] != record.data["seq"]),
            // A user's restore (#237): its own kind, which apps before it ignore. An archive still owed is dropped.
            "unarchive" => {
                session.archived = false;
                session.archived_since = None;
                session
                    .thread_reports
                    .retain(|report| report["kind"] != "archived");
            }
            "continuing" => {
                session.continuing = record.data["session"].as_str().map(str::to_owned);
                if let Some(taken) = record.data["taken"].as_str() {
                    session.continued_by = Some(taken.to_owned());
                }
            }
            "continued" => {
                session.continued = Some(record.data.clone());
                session.service_tier = prompt::service_tier(&record.data);
                session.tokens_restored = true;
                session.last_usage = None;
                if session.last_app_prompt.is_none() && !record.data["last_app_prompt"].is_null() {
                    session.last_app_prompt = Some(record.data["last_app_prompt"].clone());
                }
                if record.data["had_user_prompt"].as_bool() == Some(true) {
                    session.had_user_prompt = true;
                }
            }
            "child_state" => {
                if let Some(notice) = record.data["notice"].as_str() {
                    let at = record
                        .timestamp_ms
                        .unwrap_or_else(crate::observability::now_ms);
                    session.pending_notices.insert(notice.to_owned(), at);
                }
                if let (Some(child), Some(state)) =
                    (record.data["child"].as_str(), record.data["state"].as_str())
                {
                    session
                        .child_states
                        .insert(child.to_owned(), state.to_owned());
                    match record.timestamp_ms.filter(|_| state == "archived") {
                        Some(at) => session.child_archived_at.insert(child.to_owned(), at),
                        None => session.child_archived_at.remove(child),
                    };
                    // An archive its child's Core took names the reports it may still send, maybe none; a queued
                    // one can't, so it keeps no list (relay.rs `holds_archive`).
                    match record.data["late"].as_array() {
                        Some(late) => {
                            let late = late.iter().filter_map(|id| Some(id.as_str()?.to_owned()));
                            session
                                .late_reports
                                .insert(child.to_owned(), late.collect())
                        }
                        None => session.late_reports.remove(child),
                    };
                    // Its start's refusal, or anything the parent heard of the child since (#2908).
                    for (request, start) in session.child_starts.iter_mut() {
                        if start.child.as_deref() == Some(child) {
                            start.shown = record.data["refused"].as_str() == Some(request.as_str());
                        }
                    }
                }
            }
            "child_start" => {
                if let Some(request) = record.data["request_id"].as_str() {
                    let at_ms = record.timestamp_ms.unwrap_or_default();
                    // A start refused only for now goes to the website again, as the same start; a child it named
                    // shows as starting again (#2908). Any other start stays as it is.
                    let again = (session.child_starts.get(request).filter(|s| s.again))
                        .map(|s| (s.child.clone(), s.shown, s.reopened + 1));
                    // Settled starts are forgotten after an hour: the website still finds the same child by request ID.
                    session.child_starts.retain(|_, start| {
                        (!start.done && start.error.is_none())
                            || at_ms.saturating_sub(start.at_ms) < 3_600_000
                    });
                    if again.is_some() || !session.child_starts.contains_key(request) {
                        let (child, refused, reopened) = again.unwrap_or_default();
                        // Only its refusal: a report the child sent since stays.
                        let shown = (child.as_ref().filter(|_| refused))
                            .and_then(|c| session.child_states.get_mut(c));
                        if let Some(shown) = shown.filter(|s| *s == "error") {
                            *shown = "starting".into();
                        }
                        let start = super::ChildStart {
                            body: record.data["body"].clone(),
                            child,
                            at_ms,
                            reopened,
                            ..Default::default()
                        };
                        session.child_starts.insert(request.to_owned(), start);
                    }
                }
            }
            "child_start_state" => {
                if let Some(start) = record.data["request_id"]
                    .as_str()
                    .and_then(|request| session.child_starts.get_mut(request))
                {
                    if let Some(child) = record.data["child"].as_str() {
                        start.child = Some(child.to_owned());
                        session.started.insert(child.to_owned());
                    }
                    start.done |= record.data["done"] == true;
                    start.slow |= record.data["slow"] == true;
                    if let Some(error) = record.data["error"].as_str() {
                        start.error = Some(error.to_owned());
                        start.again = record.data["again"] == true;
                    }
                    if let Some(warning) = record.data["burn_warning"].as_str() {
                        start.burn_warning = Some(warning.to_owned());
                    }
                    // Its prompt isn't needed once it settled, and sessions are read whole.
                    if start.done || start.error.is_some() {
                        start.body = Value::Null;
                    }
                }
            }
            "child_reply" => {
                if let (Some(request), Some(text)) = (
                    record.data["request_id"].as_str(),
                    record.data["text"].as_str(),
                ) {
                    session.replies.push((request.to_owned(), text.to_owned()));
                    let old = session.replies.len().saturating_sub(8);
                    session.replies.drain(..old);
                }
            }
            "parent_report" => {
                if let Some(request) = record.data["request_id"].as_str() {
                    session.reported.insert(request.to_owned());
                }
                if let Some(reply) = record.data.get("reply") {
                    session.told_reply = reply.as_str().map(str::to_owned);
                }
            }
            "push_report" => {
                let ended = record.data["ended"].as_u64().unwrap_or(0);
                session.pushed_until = session.pushed_until.max(ended);
            }
            "usage_limited" => {
                session.usage_limited = true;
                session.resume_plan_only = record.data["plan_only"] == true;
                session.usage_resets_ms = record.data["resets_at_ms"].as_u64();
                session.resume_refused = false;
                session.limit_episode += 1;
            }
            // A computer stayed away for three tries (`mac::away`): the thread waits for it. Null once one answered.
            "computer_wait" => {
                let text = |key: &str| record.data[key].as_str().map(str::to_owned);
                session.awaits = text("name").zip(text("device"));
                session.waits = session.awaits.as_ref().map_or(0, |_| session.waits + 1);
                session.resume_plan_only |= session.awaits.is_some() && session.guarded_turn;
                session.resume_refused = false;
                session.limit_episode += 1;
            }
            // A website loop that resumes the thread at the reset: made (`id`), removed (`deleted`), or not possible
            // (`failed`), for the limit `episode`. One that answers for an earlier limit, or none, retires at once.
            "resume_loop" => {
                let current = record.data["episode"]
                    .as_u64()
                    .is_none_or(|e| e == session.limit_episode)
                    && session.stopped();
                if let Some(gone) = record.data["deleted"].as_str() {
                    session.resume_spent.retain(|id| id != gone);
                    if session.resume_loop.as_deref() == Some(gone) {
                        session.resume_loop = None;
                    }
                } else if let Some(id) = record.data["id"].as_str() {
                    if current && session.resume_loop.is_none() {
                        session.resume_loop = Some(id.to_owned());
                    } else if session.resume_loop.as_deref() != Some(id) {
                        session.resume_spent.push(id.to_owned());
                    }
                }
                if record.data["failed"].is_string() && current {
                    session.resume_refused = true;
                }
            }
            "usage" => {
                session.last_usage = Some(record.data.clone());
                if let Some(totals) = tokens::Tokens::of(&record.data, session.harness) {
                    session.tokens = totals;
                    session.tokens_restored = false;
                }
            }
            "storage_warning" => session.storage_warned = true,
            "storage_pause" => session.storage_paused = record.data["paused"] == true,
            "storage_recovered" => {
                session.storage_warned = false;
                session.storage_paused = false;
            }
            _ => {}
        }
        // A session's first prompt, kept once, even after a Stop ends it (#2628). One with a conversation (a seeded,
        // imported or resumed session) has no first prompt to pin.
        if !session.has_dispatched
            && !session.fresh_context
            && session.native_id.is_none()
            && session.first_prompt.is_none()
        {
            session.first_prompt = session.queue.first().cloned();
        }
        if session.state == SessionState::Closed {
            self.transcripts.remove(&record.session_id);
        } else if record.kind == "context_cleared" {
            self.transcripts.insert(
                record.session_id.clone(),
                prompt::TranscriptState::cleared_at(record.sequence),
            );
        } else if let Some(state) = self.transcripts.get_mut(&record.session_id) {
            let changed = state.transcript.apply_fields(
                record.sequence,
                &record.kind,
                &record.data,
                &session.prompts,
                &session.receipts,
            );
            if state.transcript.exceeds_cap() {
                self.transcripts.remove(&record.session_id);
            } else if changed
                || record.sequence
                    >= state
                        .saved_sequence
                        .saturating_add(prompt::TRANSCRIPT_ADVANCE_EVERY)
            {
                state.dirty = true;
            }
        }
        self.sequences
            .entry(record.session_id.clone())
            .or_default()
            .push(record.sequence);
        Ok(())
    }

    pub(super) fn append(
        &mut self,
        session: &str,
        kind: &str,
        data: Value,
        native: Option<String>,
    ) -> io::Result<Record> {
        let mut applied = Vec::with_capacity(1);
        self.append_batch(session, vec![(kind, data, native)], &mut applied)?;
        Ok(applied.pop().unwrap())
    }

    /// Validates, writes, fsyncs, applies, and notifies a batch of records for one session in sequence order.
    /// Chunks on atomic journal boundaries, pushes every applied chunk to `applied` (even if a later chunk fails),
    /// and saves replay snapshots only after a complete chunk is applied.
    pub(super) fn append_batch(
        &mut self,
        session: &str,
        items: Vec<(&str, Value, Option<String>)>,
        applied: &mut Vec<Record>,
    ) -> io::Result<()> {
        if items.is_empty() {
            return Ok(());
        }
        if items
            .iter()
            .any(|(kind, _, _)| matches!(*kind, "native_record" | "native_identity"))
        {
            let current = self.sessions.get(session);
            let mut cursor = current.map_or(Value::Null, |s| s.native_cursor.clone());
            let mut native_id = current.and_then(|s| s.native_id.clone());
            let mut dispatched = current.is_some_and(|s| s.has_dispatched);
            for (kind, data, native) in &items {
                match *kind {
                    "native_identity" => {
                        let id = data["id"]
                            .as_str()
                            .ok_or_else(|| io::Error::other("missing native identity"))?;
                        let changed = native_id.as_deref().is_some_and(|old| old != id);
                        if changed && data["replaced"] != true && dispatched {
                            return Err(io::Error::other("native identity changed"));
                        }
                        if changed {
                            cursor = Value::Null;
                        }
                        native_id = Some(id.into());
                    }
                    "rewind" => {
                        if let Some(id) = data["id"].as_str() {
                            native_id = Some(id.into());
                        }
                        cursor = data["cursor"].clone();
                    }
                    "context_cleared" => {
                        native_id = None;
                        cursor = Value::Null;
                        dispatched = false;
                    }
                    "state"
                        if data["state"] == "starting_turn" && data["request_id"].is_string() =>
                    {
                        dispatched = true;
                    }
                    "native_record" => {
                        let harness = current
                            .ok_or_else(|| io::Error::other("native record has no session"))?
                            .harness;
                        cursor = runtime::checkpoint(harness, &cursor, data, native.as_deref())?;
                    }
                    _ => {}
                }
            }
        }
        let now = now_ms();
        let base = self.journal.last();
        let mut records = Vec::with_capacity(items.len());
        let mut encoded = Vec::with_capacity(items.len());
        for (i, (kind, data, native)) in items.into_iter().enumerate() {
            let record = Record {
                sequence: base + 1 + i as u64,
                session_id: session.into(),
                kind: kind.into(),
                timestamp_ms: Some(now),
                data,
                native,
            };
            encoded.push(serde_json::to_vec(&record)?);
            records.push(record);
        }
        let mut idx = 0;
        let mut last_applied = None;
        let all_slices: Vec<&[u8]> = encoded.iter().map(Vec::as_slice).collect();
        let mut pending = records.into_iter();
        while idx < all_slices.len() {
            let take = self.journal.chunk_len(&all_slices[idx..]);
            let end = idx + take;
            if let Err(error) = self.journal.append_batch(&all_slices[idx..end]) {
                if let Some(seq) = last_applied {
                    self.changed.send_replace(seq);
                }
                return Err(io::Error::new(error.kind(), Unwritten(error)));
            }
            for record in pending.by_ref().take(take) {
                if let Err(error) = self.apply(&record) {
                    self.journal.disable_writes();
                    if let Some(seq) = last_applied {
                        self.changed.send_replace(seq);
                    }
                    return Err(error);
                }
                if record.kind != "parent_report" && record.kind != "push_report" {
                    self.loud = record.sequence;
                }
                last_applied = Some(record.sequence);
                applied.push(record);
            }
            if let Some(seq) = last_applied
                && seq >= self.snapshot_at + SNAPSHOT_EVERY
            {
                self.snapshot(seq, false);
            }
            idx = end;
        }
        if let Some(seq) = last_applied {
            self.changed.send_replace(seq);
        }
        Ok(())
    }
}

/// The tool a Codex `item/started` frame starts (#4402): its command or tool name, else its type; none for a message.
fn codex_tool(native: Option<&str>) -> Option<String> {
    let frame: Value = serde_json::from_str(native?).ok()?;
    let item = &frame["params"]["item"];
    let kind = item["type"].as_str()?;
    let tools = [
        "commandExecution",
        "mcpToolCall",
        "dynamicToolCall",
        "collabAgentToolCall",
        "fileChange",
        "webSearch",
        "imageView",
    ];
    tools.contains(&kind).then_some(())?;
    let name = item["command"].as_str().or(item["tool"].as_str());
    Some(name.unwrap_or(kind).to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn state(local: &Local) -> Value {
        let sessions: Vec<_> = (local.sessions.values())
            .map(|s| json!([s, Derived::of(s)]))
            .collect();
        json!([sessions, local.sequences])
    }

    #[test]
    fn idle_shutdown_saves_claude_history_without_restarting_the_sandbox_timer() {
        let dir =
            std::env::temp_dir().join(format!("cloudroom-idle-history-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        let start = json!({"request_id":"s1","command":"start","state":"completed","input":{"harness":"claude-code"}});
        local.append("s", "receipt", start, None).unwrap();
        local
            .append("s", "state", json!({"state":"idle"}), None)
            .unwrap();
        let idle = now_ms() - 30 * 60 * 1000;
        local.sessions.get_mut("s").unwrap().last_activity = Some(idle);
        local.save_snapshot();
        local.sessions.get_mut("s").unwrap().releasing = true;
        let line = "{\"type\":\"last-prompt\"}\n";
        local
            .append("s", "native_record", json!({"offset":0}), Some(line.into()))
            .unwrap();
        assert_eq!(local.sessions["s"].native_offset, line.len() as u64);
        assert_eq!(local.agent_counts().last_activity, Some(idle));

        drop(local);
        let mut local = Local::open(&dir).unwrap();
        assert_eq!(local.agent_counts().last_activity, Some(idle));
        assert_eq!(local.sessions["s"].native_offset, line.len() as u64);

        // A prompt arriving during shutdown still counts.
        local.sessions.get_mut("s").unwrap().releasing = true;
        let prompt = json!({"request_id":"p1","command":"prompt","state":"accepted","input":{"text":"continue"}});
        let receipt = local.append("s", "receipt", prompt, None).unwrap();
        assert_eq!(local.agent_counts().last_activity, receipt.timestamp_ms);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn child_starts_survive_a_restart_and_archiving_cancels_the_unsettled_ones() {
        let dir =
            std::env::temp_dir().join(format!("cloudroom-child-starts-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        for (kind, data) in [
            (
                "child_start",
                json!({"request_id":"r1","body":{"prompt":"one"}}),
            ),
            (
                "child_start",
                json!({"request_id":"r2","body":{"prompt":"two"}}),
            ),
            (
                "child_start_state",
                json!({"request_id":"r1","child":"thr_one","done":true}),
            ),
            // #2908: a start refused only for now, after it named its child, and one refused for good.
            ("child_start", json!({"request_id":"r3","body":{}})),
            (
                "child_start_state",
                json!({"request_id":"r3","child":"thr_3"}),
            ),
            (
                "child_state",
                json!({"child":"thr_3","state":"error","refused":"r3"}),
            ),
            (
                "child_start_state",
                json!({"request_id":"r3","error":"capped","again":true}),
            ),
            ("child_start", json!({"request_id":"r4","body":{}})),
            ("child_start_state", json!({"request_id":"r4","error":"no"})),
            // One like r3 whose child then reported a failed turn: it really ran.
            ("child_start", json!({"request_id":"r5","body":{}})),
            (
                "child_start_state",
                json!({"request_id":"r5","child":"thr_5"}),
            ),
            (
                "child_state",
                json!({"child":"thr_5","state":"error","refused":"r5"}),
            ),
            (
                "child_start_state",
                json!({"request_id":"r5","error":"capped","again":true}),
            ),
            ("child_state", json!({"child":"thr_5","state":"error"})),
        ] {
            local.append("a", kind, data, None).unwrap();
        }
        drop(local);
        let mut local = Local::open(&dir).unwrap();
        let a = &local.sessions["a"];
        // A settled start keeps who it started, not its request; an unsettled one keeps its request to repeat.
        assert!(a.child_starts["r1"].body.is_null() && a.started.contains("thr_one"));
        assert_eq!(a.child_starts["r2"].body["prompt"], "two");
        // A same-ID spawn starts the one refused for now over, as the same child; the other stays refused.
        for request in ["r3", "r4", "r5"] {
            let again = json!({"request_id":request,"body":{"prompt":"again"}});
            local.append("a", "child_start", again, None).unwrap();
        }
        let a = &local.sessions["a"];
        let (r3, r4) = (&a.child_starts["r3"], &a.child_starts["r4"]);
        assert!(r3.error.is_none() && r3.body["prompt"] == "again");
        assert_eq!((r3.child.as_deref(), r3.reopened), (Some("thr_3"), 1));
        assert_eq!(a.child_states["thr_3"], "starting");
        // r5 starts over too, but its child's own report stays.
        assert!(a.child_starts["r5"].error.is_none() && a.child_states["thr_5"] == "error");
        assert!(r4.error.is_some() && r4.body.is_null());
        local
            .append("a", "archive", json!({"archived":true}), None)
            .unwrap();
        let r2 = &local.sessions["a"].child_starts["r2"];
        assert_eq!(r2.error.as_deref(), Some("its thread was archived"));
        assert!(r2.body.is_null() && local.sessions["a"].child_starts["r1"].error.is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_arriving_chat_keeps_its_end_and_older_arrivals_start_at_zero() {
        let dir = std::env::temp_dir().join(format!("cloudroom-arrival-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        let arrival = |cursor: Option<serde_json::Value>| {
            let mut data = json!({"receipt":{"request_id":"t1","command":"start","state":"completed","input":{"harness":"claude-code"}},"prompts":[],"native_id":"n","native_path":"/n.jsonl"});
            if let Some(cursor) = cursor {
                data["native_cursor"] = cursor;
            }
            data
        };
        local
            .append(
                "cr_new",
                "teleport",
                arrival(Some(json!({"offset":4096}))),
                None,
            )
            .unwrap();
        local
            .append("cr_old", "teleport", arrival(None), None)
            .unwrap();
        drop(local);
        let local = Local::open(&dir).unwrap();
        assert_eq!(
            local.sessions["cr_new"].native_cursor,
            json!({"offset":4096})
        );
        assert_eq!(local.sessions["cr_new"].native_offset, 4096);
        assert!(local.sessions["cr_old"].native_cursor.is_null());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn snapshot_and_newer_records_rebuild_the_full_replay() {
        let dir = std::env::temp_dir().join(format!("cloudroom-snapshot-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        let receipt = |id: &str, command: &str, state: &str, input: Value| json!({"request_id":id,"command":command,"state":state,"input":input,"model":"m1"});
        let records = [
            (
                "a",
                "receipt",
                receipt(
                    "s1",
                    "start",
                    "accepted",
                    json!({"harness":"claude-code","reasoning":"high"}),
                ),
            ),
            (
                "a",
                "receipt",
                receipt("p1", "prompt", "accepted", json!({"text":"hi"})),
            ),
            ("a", "harness", json!({"pid":42})),
            (
                "a",
                "state",
                json!({"state":"starting_turn","request_id":"p1"}),
            ),
            ("a", "child_reply", json!({"request_id":"p0","text":"done"})),
            (
                "b",
                "receipt",
                receipt("c1", "close", "accepted", json!({})),
            ),
            ("a", "text_delta", json!({"delta":"hello"})),
            (
                "a",
                "receipt",
                receipt("p1", "prompt", "completed", json!({"text":"hi"})),
            ),
            ("a", "storage_warning", json!({"text":"low"})),
            (
                "b",
                "state",
                json!({"state":"failed","reason":"boom","stderr":"trace"}),
            ),
            ("b", "usage_limited", json!({"resets_at_ms":1})),
            ("b", "resume_loop", json!({"id":"loop"})),
            ("b", "resume_loop", json!({"deleted":"loop"})),
            ("b", "state", json!({"state":"resuming","recovery":true})),
        ];
        for (i, (id, kind, data)) in records.into_iter().enumerate() {
            local.append(id, kind, data, None).unwrap();
            if i == 6 {
                local.save_snapshot();
            }
        }
        let expected = state(&local);
        let reply = vec![("p0".to_owned(), "done".to_owned())];
        assert_eq!(local.sessions["a"].replies, reply);
        drop(local);
        let restored = Local::open(&dir).unwrap();
        assert_eq!(restored.snapshot_at, 7);
        assert_eq!(state(&restored), expected);
        // A sleeping child's reply outlives a restart (#339).
        assert_eq!(restored.sessions["a"].replies, reply);
        drop(restored);
        fs::remove_file(dir.join("snapshot.json")).unwrap();
        assert_eq!(state(&Local::open(&dir).unwrap()), expected);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Every session state Core has saved (`waiting_for_files` by v0.1.10-0.1.12), plus one it never wrote.
    const STATES: [&str; 17] = [
        "pending",
        "waiting_for_files",
        "starting",
        "resuming",
        "starting_turn",
        "running",
        "interrupting",
        "closing",
        "idle",
        "sleeping",
        "suspended",
        "rewinding",
        "closed",
        "failed",
        "process_lost",
        "saved_history_only",
        "mystery",
    ];

    /// Journals, snapshots and the API keep the exact state strings, so older Cores and apps read them unchanged.
    #[test]
    fn every_state_string_survives_replay_and_snapshot() {
        let dir = std::env::temp_dir().join(format!("cloudroom-states-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        for name in STATES {
            local
                .append(name, "state", json!({"state":name}), None)
                .unwrap();
        }
        local.append("blank", "state", json!({}), None).unwrap();
        local.save_snapshot();
        for name in STATES {
            assert_eq!(json!(local.sessions[name].state), json!(name));
        }
        assert_eq!(json!(local.sessions["blank"].state), json!("unknown"));
        let saved: Value =
            serde_json::from_slice(&fs::read(dir.join("snapshot.json")).unwrap()).unwrap();
        for entry in saved["sessions"].as_array().unwrap() {
            let id = entry["session"]["session_id"].as_str().unwrap();
            let name = if id == "blank" { "unknown" } else { id };
            assert_eq!(entry["session"]["state"], json!(name));
        }
        let (expected, saved_at) = (state(&local), local.journal.last());
        drop(local);
        let restored = Local::open(&dir).unwrap();
        assert_eq!(restored.snapshot_at, saved_at);
        assert_eq!(state(&restored), expected);
        drop(restored);
        fs::remove_file(dir.join("snapshot.json")).unwrap();
        assert_eq!(state(&Local::open(&dir).unwrap()), expected);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_full_disk_during_native_recovery_fails_the_start_and_loses_nothing() {
        use super::super::outbox::tests::FULL_WRITES;
        let dir =
            std::env::temp_dir().join(format!("cloudroom-native-full-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        let start = json!({"request_id":"s1","command":"start","state":"completed","input":{"harness":"claude-code"}});
        local.append("s", "receipt", start, None).unwrap();
        let native = json!({"id":"native","path":"/native.jsonl"});
        local.append("s", "native_identity", native, None).unwrap();
        let prompt = json!({"request_id":"p1","command":"prompt","state":"accepted","input":{}});
        local.append("s", "receipt", prompt, None).unwrap();
        local.save_snapshot();
        let last = local.journal.last();
        let session = local.sessions["s"].clone();
        assert!(session.can_resume() && session.queue == ["p1"]);
        // The freed snapshot is smaller than the record, so its retry fails too (#4442).
        FULL_WRITES.set(2);
        let line = "x".repeat(64 << 10);
        let error = (local.recover_native(&session, |emit| {
            emit(runtime::Event::Record {
                kind: "native_record",
                data: json!({"offset":0}),
                native: Some(line),
            })
        }))
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::StorageFull);
        assert_eq!((FULL_WRITES.get(), local.journal.last()), (0, last));
        drop(local);
        let mut local = Local::open(&dir).unwrap();
        let s = &local.sessions["s"];
        assert!(s.state != SessionState::ProcessLost && s.queue == ["p1"]);
        assert_eq!(s.receipts["p1"].state, "accepted");
        // History that can't be read still loses the conversation and fails its queued prompt.
        let session = s.clone();
        (local.recover_native(&session, |_| Err(io::ErrorKind::NotFound.into()))).unwrap();
        let s = &local.sessions["s"];
        assert!(s.state == SessionState::ProcessLost && s.queue.is_empty());
        assert_eq!(s.receipts["p1"].state, "failed");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_pi_entry_without_an_id_still_loses_only_its_own_conversation() {
        let dir = std::env::temp_dir().join(format!("cloudroom-pi-no-id-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        let start = json!({"request_id":"s1","command":"start","state":"completed","input":{"harness":"pi"}});
        local.append("s", "receipt", start, None).unwrap();
        let native = json!({"id":"native","path":"/native.jsonl"});
        local.append("s", "native_identity", native, None).unwrap();
        let session = local.sessions["s"].clone();
        // Its cursor check refuses it before any journal write: the history's fault, so the start goes on.
        (local.recover_native(&session, |emit| {
            emit(runtime::Event::Record {
                kind: "native_record",
                data: json!({"harness":"pi","cursor":{"entry":""}}),
                native: Some("{}\n".into()),
            })
        }))
        .unwrap();
        assert_eq!(local.sessions["s"].state, SessionState::ProcessLost);
        fs::remove_dir_all(&dir).unwrap();
    }

    /// Today's answers for every state and the side fields they combine with. A type change must keep each one.
    #[test]
    fn a_model_pick_survives_a_restart_and_resumes_on_its_model_and_effort() {
        let dir = std::env::temp_dir().join(format!("cloudroom-model-pick-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        let start = json!({"request_id":"s1","command":"start","state":"accepted","model":"claude-opus-5-5","input":{"harness":"claude-code","reasoning":"max"}});
        local.append("s", "receipt", start, None).unwrap();
        let native = json!({"id":"native","path":"/native.jsonl","model":"claude-opus-5-5"});
        local.append("s", "native_identity", native, None).unwrap();
        for state in ["accepted", "completed"] {
            let pick = json!({"request_id":"m1","command":"model","state":state,"input":{"model":"claude-haiku-5-5","reasoning":"high"}});
            local.append("s", "receipt", pick, None).unwrap();
        }
        drop(local);
        let resume = Local::open(&dir).unwrap().sessions["s"].resume().unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(resume.model.as_deref(), Some("claude-haiku-5-5"));
        assert_eq!(resume.reasoning.as_deref(), Some("high"));
    }

    #[test]
    fn state_answers_stay_the_same() {
        let dir = std::env::temp_dir().join(format!("cloudroom-answers-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        let cases = [
            "plain", "queued", "paused", "close", "request", "failed", "storage", "fresh",
        ];
        let mut lines = Vec::new();
        for name in STATES {
            let mut answers = Vec::new();
            for case in cases {
                let id = format!("{name}-{case}");
                if case == "fresh" {
                    let start =
                        json!({"request_id":"s1","command":"start","state":"accepted","input":{}});
                    local.append(&id, "receipt", start, None).unwrap();
                }
                local
                    .append(&id, "state", json!({"state":name}), None)
                    .unwrap();
                let s = local.sessions.get_mut(&id).unwrap();
                if case != "fresh" {
                    s.native_id = Some("native".into());
                    s.native_path = Some("/native".into());
                }
                match case {
                    "queued" => s.queue = vec!["p1".into()],
                    "paused" => (s.queue, s.queue_paused) = (vec!["p1".into()], true),
                    "close" => s.close_request = Some("c1".into()),
                    "request" => s.current_request = Some("p1".into()),
                    "failed" => s.last_prompt_state = Some("failed".into()),
                    "storage" => s.storage_paused = true,
                    _ => {}
                }
                let flag = |on: bool| if on { "1" } else { "0" };
                answers.push(format!(
                    "{case}={}{}{}{}:{}",
                    flag(s.busy()),
                    flag(s.can_resume()),
                    flag(s.waiting_start().is_some()),
                    flag(s.restores_awake(0)),
                    s.dashboard_state()
                ));
            }
            lines.push(format!("{name} {}", answers.join(" ")));
        }
        fs::remove_dir_all(&dir).unwrap();
        let actual = lines.join("\n");
        let expected = [
            "pending plain=1101:unknown queued=1101:unknown paused=1101:unknown close=1001:unknown request=1101:unknown failed=1101:unknown storage=1101:waiting fresh=1011:unknown",
            "waiting_for_files plain=1101:unknown queued=1101:unknown paused=1101:unknown close=1001:unknown request=1101:unknown failed=1101:unknown storage=1101:waiting fresh=1011:unknown",
            "starting plain=1101:queued queued=1101:queued paused=1101:queued close=1001:queued request=1101:queued failed=1101:queued storage=1101:waiting fresh=1001:queued",
            "resuming plain=1001:queued queued=1001:queued paused=1001:queued close=1001:queued request=1001:queued failed=1001:queued storage=1001:waiting fresh=1001:queued",
            "starting_turn plain=1101:working queued=1101:working paused=1101:working close=1001:working request=1101:working failed=1101:working storage=1101:waiting fresh=1001:working",
            "running plain=1101:working queued=1101:working paused=1101:working close=1001:working request=1101:working failed=1101:working storage=1101:waiting fresh=1001:working",
            "interrupting plain=0101:working queued=1101:working paused=0101:working close=0001:working request=1101:working failed=0101:working storage=0101:waiting fresh=0001:working",
            "closing plain=0101:working queued=1101:working paused=0101:working close=0001:working request=1101:working failed=0101:working storage=0101:waiting fresh=0001:working",
            "idle plain=0101:waiting queued=1101:waiting paused=0101:waiting close=0001:waiting request=1101:waiting failed=0101:failed storage=0101:waiting fresh=0001:waiting",
            "sleeping plain=0100:sleeping queued=1101:sleeping paused=0100:sleeping close=0000:sleeping request=1100:sleeping failed=0100:sleeping storage=0100:waiting fresh=0000:sleeping",
            "suspended plain=0101:unknown queued=1101:unknown paused=0101:unknown close=0001:unknown request=1101:unknown failed=0101:unknown storage=0101:waiting fresh=0001:unknown",
            "rewinding plain=0001:unknown queued=1001:unknown paused=0001:unknown close=0001:unknown request=1001:unknown failed=0001:unknown storage=0001:waiting fresh=0001:unknown",
            "closed plain=0001:stopped queued=1001:stopped paused=0001:stopped close=0001:stopped request=1001:stopped failed=0001:stopped storage=0001:waiting fresh=0001:stopped",
            "failed plain=0001:failed queued=1001:failed paused=0001:failed close=0001:failed request=1001:failed failed=0001:failed storage=0001:waiting fresh=0001:failed",
            "process_lost plain=0001:failed queued=1001:failed paused=0001:failed close=0001:failed request=1001:failed failed=0001:failed storage=0001:waiting fresh=0001:failed",
            "saved_history_only plain=0101:unknown queued=1101:unknown paused=0101:unknown close=0001:unknown request=1101:unknown failed=0101:unknown storage=0101:waiting fresh=0001:unknown",
            "mystery plain=0101:unknown queued=1101:unknown paused=0101:unknown close=0001:unknown request=1101:unknown failed=0101:unknown storage=0101:waiting fresh=0001:unknown",
        ]
        .join("\n");
        assert_eq!(actual, expected, "\n{actual}\n");
    }

    #[test]
    fn batch_crossing_snapshot_boundary_replays_cleanly_and_reports_partial_prefix() {
        let dir = std::env::temp_dir().join(format!("cloudroom-snap-batch-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        local.journal.set_wal(true);
        local
            .append(
                "s",
                "receipt",
                json!({"request_id":"s1","command":"start","state":"accepted","input":{"harness":"codex"}}),
                None,
            )
            .unwrap();
        local
            .append(
                "s",
                "native_identity",
                json!({"id":"native","path":"/native.jsonl"}),
                None,
            )
            .unwrap();
        // Fast-forward just short of SNAPSHOT_EVERY in WAL chunks so the next batch straddles 20,000.
        let fill: Vec<_> = (0..19_993).map(|_| ("tick", json!({}), None)).collect();
        local.append_batch("s", fill, &mut Vec::new()).unwrap();
        let line = "{\"x\":1}\n";
        let step = line.len() as u64;
        let native_batch: Vec<_> = (0u64..10)
            .map(|i| {
                (
                    "native_record",
                    json!({"offset": i * step}),
                    Some(line.to_owned()),
                )
            })
            .collect();
        let mut applied = Vec::new();
        local.append_batch("s", native_batch, &mut applied).unwrap();
        assert_eq!(applied.len(), 10);
        assert_eq!(local.snapshot_at, local.journal.last());
        drop(local);

        // Reopening from the snapshot must preserve exact cursor/offset and accept the next native_record.
        let mut reopened = Local::open(&dir).unwrap();
        assert_eq!(reopened.snapshot_at, reopened.journal.last());
        assert_eq!(reopened.sessions["s"].native_offset, 10 * step);
        reopened
            .append(
                "s",
                "native_record",
                json!({"offset": 10 * step}),
                Some(line.to_owned()),
            )
            .unwrap();

        // A multi-chunk batch that fails on chunk 2 still returns chunk 1's applied records in `applied`.
        reopened.journal.started();
        reopened.journal.set_wal(false);
        let second_file = dir.join(format!("{:020}.record", reopened.journal.last() + 2));
        fs::create_dir(&second_file).unwrap();
        let mut partial = Vec::new();
        let err = reopened.append_batch(
            "s",
            vec![("usage", json!({}), None), ("tick", json!({}), None)],
            &mut partial,
        );
        assert!(err.is_err());
        assert_eq!(partial.len(), 1);
        assert_eq!(partial[0].kind, "usage");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn batch_validates_native_identity_transitions_and_locks_on_apply_error() {
        let dir = std::env::temp_dir().join(format!("cloudroom-batch-id-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        local
            .append(
                "s",
                "receipt",
                json!({"request_id":"s1","command":"start","state":"accepted","input":{"harness":"codex"}}),
                None,
            )
            .unwrap();
        let line = "{\"x\":1}\n";
        let step = line.len() as u64;
        local
            .append("s", "native_identity", json!({"id":"n1","path":"/1"}), None)
            .unwrap();
        local
            .append("s", "native_record", json!({"offset":0}), Some(line.into()))
            .unwrap();

        // Identity reset inside a batch must reject a stale pre-reset offset before writing to disk.
        let before = local.journal.last();
        let stale = local.append_batch(
            "s",
            vec![
                ("native_identity", json!({"id":"n2","path":"/2"}), None),
                ("native_record", json!({"offset":step}), Some(line.into())),
            ],
            &mut Vec::new(),
        );
        assert!(stale.is_err());
        assert_eq!(local.journal.last(), before);
        assert!(local.journal.writable());

        // Matching reset offset 0 after identity change succeeds and replays cleanly.
        let mut applied = Vec::new();
        local
            .append_batch(
                "s",
                vec![
                    ("native_identity", json!({"id":"n2","path":"/2"}), None),
                    ("native_record", json!({"offset":0}), Some(line.into())),
                ],
                &mut applied,
            )
            .unwrap();
        assert_eq!(applied.len(), 2);
        assert_eq!(local.sessions["s"].native_id.as_deref(), Some("n2"));
        assert_eq!(local.sessions["s"].native_offset, step);

        // After a turn is dispatched, an unreplaced identity change fails before writing.
        local
            .append(
                "s",
                "state",
                json!({"state":"starting_turn","request_id":"p1"}),
                None,
            )
            .unwrap();
        let before = local.journal.last();
        assert!(
            local
                .append_batch(
                    "s",
                    vec![("native_identity", json!({"id":"n3","path":"/3"}), None)],
                    &mut Vec::new(),
                )
                .is_err()
        );
        assert_eq!(local.journal.last(), before);
        assert!(local.journal.writable());

        // An unexpected apply() error after durable disk persistence locks the journal against further writes.
        assert!(local.append("s", "receipt", json!({}), None).is_err());
        assert!(!local.journal.writable());
        assert!(local.append("s", "tick", json!({}), None).is_err());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn last_prompt_error_clears_when_a_new_turn_starts() {
        let dir = std::env::temp_dir().join(format!("cloudroom-err-clear-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let mut local = Local::open(&dir).unwrap();
        local
            .append(
                "s",
                "receipt",
                json!({"request_id":"s1","command":"start","state":"accepted","input":{"harness":"codex"}}),
                None,
            )
            .unwrap();
        local
            .append(
                "s",
                "receipt",
                json!({"request_id":"p1","command":"prompt","state":"failed","input":{"text":"hi"},"error":"usage limit"}),
                None,
            )
            .unwrap();
        assert_eq!(
            local.sessions["s"].last_prompt_error.as_deref(),
            Some("usage limit")
        );
        local
            .append(
                "s",
                "state",
                json!({"state":"starting_turn","request_id":"p2"}),
                None,
            )
            .unwrap();
        assert_eq!(local.sessions["s"].last_prompt_error, None);
        fs::remove_dir_all(&dir).unwrap();
    }
}
