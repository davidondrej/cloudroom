use crate::config::{Config, HarnessConfig};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    io,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{process::Command, sync::mpsc};
mod a0lite;
mod agent_zero;
pub(crate) mod antigravity;
pub(crate) mod auth;
mod claude;
pub(crate) mod claude_auth;
pub(crate) mod claude_login;
mod claude_skills;
pub(crate) mod claude_version;
pub(crate) mod cloudroom_inference;
mod codex;
mod command_guard;
pub(crate) mod cursor;
pub(crate) mod cursor_auth;
pub(crate) mod cursor_models;
pub mod cursor_print;
mod devin;
mod droid;
mod dsh;
mod files;
mod fx;
pub(crate) mod grok;
pub(crate) mod hermes;
mod kimi;
pub(crate) mod linux;
mod omp;
mod openclaw;
pub(crate) mod opencode;
pub(crate) mod pi;
pub(crate) mod pi_auth;
mod process;
mod targeted_prompts;
pub mod terminal;

pub(crate) const SHUTDOWN_GRACE: Duration = Duration::from_secs(4);
// Cold Pi handshakes exceeded the ordinary 30s RPC deadline during VM recovery.
const STARTUP_RPC_MULTIPLIER: u32 = 4;

/// The image's launcher for the agents it leaves out (web/sandbox-image.sh). Droid's, Agent Zero's and OpenClaw's
/// commands link to it, and it installs the agent its link names. Unprotected tests name their own.
pub(crate) fn launcher() -> PathBuf {
    let path = match std::env::var_os("CLOUDROOM_TEST_LAUNCH") {
        Some(path) if std::env::var("CLOUDROOM_UNPROTECTED_TEST_MODE").as_deref() == Ok("1") => {
            PathBuf::from(path)
        }
        _ => PathBuf::from("/usr/local/lib/cloudroom/agents/launch"),
    };
    path.canonicalize().unwrap_or(path)
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    #[default]
    Codex,
    Pi,
    Cursor,
    #[serde(rename = "claude-code")]
    Claude,
    Fx,
    #[serde(rename = "opencode")]
    OpenCode,
    Hermes,
    Devin,
    Droid,
    Kimi,
    Antigravity,
    #[serde(rename = "openclaw")]
    OpenClaw,
    #[serde(rename = "agent-zero")]
    AgentZero,
    Omp,
    Dsh,
    #[serde(rename = "a0lite")]
    A0Lite,
    Grok,
}
impl Kind {
    /// A harness as Core or the app names it: `cursor` or `acp-cursor`, `hermes` or `acp-hermes-agent`.
    pub fn named(name: &str) -> Option<Kind> {
        let name = name.strip_prefix("acp-").unwrap_or(name);
        serde_json::from_value(json!(name.strip_suffix("-agent").unwrap_or(name))).ok()
    }
    /// Whether this harness is an ACP agent whose GUI default sentinel is `acp-default`.
    pub fn is_acp(self) -> bool {
        !matches!(self, Kind::Codex | Kind::Pi | Kind::Claude)
    }
    /// Translates the GUI's `acp-default` sentinel to Core's `default` for ACP harnesses.
    pub fn normalize_model(self, model: &str) -> &str {
        if self.is_acp() && model == "acp-default" {
            "default"
        } else {
            model
        }
    }
    /// Harnesses that accept a per-turn `fast` service tier. Claude Fast stays off (ADR 0133).
    pub fn fast(self) -> bool {
        matches!(self, Kind::Codex | Kind::Cursor)
    }
    /// Whether a prompt may ask this harness for `tier`. Ultra Fast is Codex's own; a model
    /// without it runs at standard speed.
    pub fn tier(self, tier: &str) -> bool {
        match tier {
            "default" => true,
            "fast" => self.fast(),
            "ultrafast" => self == Kind::Codex,
            _ => false,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct Model {
    pub model: String,
    /// The agent's own label for it, when it gives one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub reasoning_levels: Vec<String>,
    /// Speeds beside the standard one: `fast`, `ultrafast`. Codex only.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub service_tiers: Vec<String>,
    /// Kept out of pickers: a model Codex hides (older or internal), or a Claude alias beside the exact model it means.
    /// It runs when asked, never as a newest.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub hidden: bool,
}

/// Model IDs a session start accepts. The limit is in UTF-8 bytes.
pub(crate) fn valid_model_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 256 && !id.chars().any(char::is_control)
}

/// A model ID's family and version: `gpt-6.2-astra`, `gemini-4-neon`, `claude-opus-5-5[1m]`, or a bare `astra` (no
/// version). A Claude ID's date is not part of its version.
fn family(id: &str) -> Option<(&str, Vec<u32>)> {
    let name = id.strip_suffix("[1m]").unwrap_or(id);
    let word = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_lowercase());
    let version = |parts: &[&str]| {
        let numbers = parts
            .iter()
            .filter(|part| part.len() != 8 || !part.bytes().all(|b| b.is_ascii_digit()))
            .flat_map(|part| part.split('.'));
        numbers
            .map(str::parse)
            .collect::<Result<Vec<u32>, _>>()
            .ok()
            .filter(|v| !v.is_empty())
    };
    match name.split('-').collect::<Vec<_>>()[..] {
        [family] if word(family) => Some((family, Vec::new())),
        // Google's new name for Hydrogen, so newer than any version of it.
        ["gemini", "helium"] => Some(("hydrogen", vec![u32::MAX])),
        ["gpt" | "gemini", number, family] if word(family) => Some((family, version(&[number])?)),
        ["claude", family, ref numbers @ ..] if word(family) => Some((family, version(numbers)?)),
        _ => None,
    }
}

/// Every Fable, every Mythos, and every Claude since 5.5 has 1M context, with or without `[1m]` in its name.
fn million_context(id: &str) -> bool {
    let since = |(name, version)| matches!(name, "fable" | "mythos") || version >= vec![5, 5];
    id.ends_with("[1m]") || (id.starts_with("claude-") && family(id).is_some_and(since))
}

/// What a family name (`astra`) or a loop's followed pick runs (ADR 20261214-222358), as the app's `followModel`
/// (gui/packages/domain/src/latest-models.ts): a bare family is the newest of it the catalog lists; a version moves only
/// up, and never out of 1M context, because catalogs leave out models that still run. None when nothing newer is listed.
pub fn follow_model(models: &[Model], model: &str) -> Option<String> {
    let (name, current) = family(model)?;
    let newer = models.iter().filter_map(|entry| {
        let (other, version) = family(&entry.model)?;
        let fits = !model.ends_with("[1m]") || million_context(&entry.model);
        (other == name && fits && version > current && !entry.hidden)
            .then_some((version, &entry.model))
    });
    // Of twins, the first listed: `max_by` keeps the last.
    let newest = newer.rev().max_by(|(a, _), (b, _)| a.cmp(b));
    newest.map(|(_, id)| id.clone())
}

/// Effort levels the catalog allows for `model`, or `None` when the model is not offered.
/// Claude also runs exact models its catalog omits, such as `claude-opus-5-5[1m]`, so Cloud
/// accepts what Local accepts (ADR 0133) and Claude itself reports an unknown model.
pub fn reasoning_levels<'a>(kind: Kind, models: &'a [Model], model: &str) -> Option<Vec<&'a str>> {
    let model = match kind {
        Kind::Cursor => cursor_models::catalog_name(kind.normalize_model(model)),
        _ => kind.normalize_model(model),
    };
    if let Some(entry) = models.iter().find(|entry| entry.model == model) {
        return Some(entry.reasoning_levels.iter().map(String::as_str).collect());
    }
    // `none` runs any model without an effort override, so an omitted model without effort still starts (#1059).
    (kind == Kind::Claude).then(|| {
        let mut levels = vec!["none"];
        for level in models.iter().flat_map(|entry| &entry.reasoning_levels) {
            if !levels.contains(&level.as_str()) {
                levels.push(level.as_str());
            }
        }
        levels
    })
}

/// One detailed answer for "can this catalog run this model at this effort?" (ADR 0123).
pub fn supports(kind: Kind, models: &[Model], model: &str, reasoning: &str) -> Result<(), String> {
    let Some(levels) = reasoning_levels(kind, models, model) else {
        let offered: Vec<&str> = models.iter().map(|entry| entry.model.as_str()).collect();
        return Err(format!(
            "model {model} is not offered on this VM; offered models: {}",
            offered.join(", ")
        ));
    };
    if levels.contains(&reasoning) {
        return Ok(());
    }
    Err(format!(
        "model {model} does not support {reasoning} effort on this VM; supported: {}",
        levels.join(", ")
    ))
}

/// The nearest effort `model` takes: `reasoning` itself, else the highest level below it, else its lowest. `None` when
/// the catalog doesn't offer the model.
pub fn fit_reasoning(kind: Kind, models: &[Model], model: &str, reasoning: &str) -> Option<String> {
    const ORDER: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    let rank = |level: &str| ORDER.iter().position(|known| *known == level).unwrap_or(0);
    let levels = reasoning_levels(kind, models, model)?;
    if levels.contains(&reasoning) {
        return Some(reasoning.to_owned());
    }
    let below = levels.iter().filter(|level| rank(level) <= rank(reasoning));
    below
        .max_by_key(|level| rank(level))
        .or_else(|| levels.iter().min_by_key(|level| rank(level)))
        .map(|level| (*level).to_owned())
}

pub const PI_REASONING_LEVELS: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh"];

/// Pi and fx also take `max`: few models have it, and Kimi has nothing above it. Pi rejects it for models without it,
/// fx keeps its default effort, and the app's new-thread picker shows only the levels the model has locally.
pub fn pi_reasoning_accepted(level: &str) -> bool {
    level == "max" || PI_REASONING_LEVELS.contains(&level)
}
pub use a0lite::REASONING_LEVELS as A0LITE_REASONING_LEVELS;
pub use agent_zero::REASONING_LEVELS as AGENT_ZERO_REASONING_LEVELS;
pub use claude::keep_sessions as keep_claude_sessions;
pub use devin::REASONING_LEVELS as DEVIN_REASONING_LEVELS;
pub use droid::REASONING_LEVELS as DROID_REASONING_LEVELS;
pub use dsh::REASONING_LEVELS as DSH_REASONING_LEVELS;
pub use hermes::REASONING_LEVELS as HERMES_REASONING_LEVELS;
pub use kimi::REASONING_LEVELS as KIMI_REASONING_LEVELS;
pub use omp::REASONING_LEVELS as OMP_REASONING_LEVELS;
pub use openclaw::REASONING_LEVELS as OPENCLAW_REASONING_LEVELS;
pub use opencode::REASONING_LEVELS as OPENCODE_REASONING_LEVELS;
pub use opencode::import as import_opencode;

/// Readies what a harness shares between sessions before one starts (OpenClaw, Hermes v0.23+ gateways).
pub async fn prepare(
    config: &Config,
    kind: Kind,
    storage: &Arc<crate::workspace::storage::Guard>,
) -> io::Result<()> {
    match kind {
        Kind::OpenClaw => openclaw::prepare(config, storage).await,
        Kind::Hermes => hermes::prepare(config, storage).await,
        Kind::Antigravity => antigravity::prepare(config, storage).await,
        _ => Ok(()),
    }
}

/// Stops what `prepare` started, once every session has closed.
pub async fn shutdown() {
    openclaw::stop().await;
    hermes::stop().await;
}

pub use hermes::gateway_pid as hermes_gateway_pid;
pub use openclaw::gateway_pid as openclaw_gateway_pid;

pub async fn claude_auth_ready(config: &Config) -> io::Result<bool> {
    claude::auth_ready(config, 10)
        .await
        .map_err(io::Error::other)
}

pub async fn codex_models(config: &Config) -> (io::Result<Vec<Model>>, Option<Event>) {
    models(config, Kind::Codex).await
}

/// Codex app-servers that start together on a new CODEX_HOME race to create its SQLite state, and all but one exit
/// with code 1 (#819): in a fresh sandbox, the login check and the model list did, failing ~1 in 3 first starts.
/// So Core starts Codex once before it serves, only while the home has no state yet (~0.2 s).
pub async fn warm_codex(config: &Config) {
    let Some(profile) = config.harnesses.get(&Kind::Codex) else {
        return;
    };
    let state = |entry: std::fs::DirEntry| {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        name.starts_with("state_") && name.ends_with(".sqlite")
    };
    if std::fs::read_dir(&profile.home).is_ok_and(|entries| entries.flatten().any(state)) {
        return;
    }
    let (handle, mut events) = match Handle::spawn(config, Kind::Codex, None) {
        Ok(spawned) => spawned,
        Err(error) => return eprintln!("Codex warm-up could not start: {error}"),
    };
    let drain = tokio::spawn(async move {
        while let Some(event) = events.recv().await {
            if matches!(event, Event::Exited { .. }) {
                break;
            }
        }
    });
    if let Err(error) = tokio::time::timeout(Duration::from_secs(5), codex::initialize(&handle))
        .await
        .unwrap_or_else(|_| Err(io::Error::new(io::ErrorKind::TimedOut, "timed out")))
    {
        eprintln!("Codex warm-up failed: {error}");
    }
    handle.request_shutdown();
    let _ = drain.await;
}

/// Prove the harness can answer with this exact model before Teleport moves anything.
pub async fn probe(
    config: &Config,
    kind: Kind,
    model: &str,
    reasoning: Option<&str>,
) -> io::Result<()> {
    match kind {
        Kind::Claude => claude::probe(config, model, reasoning).await,
        _ => Ok(()),
    }
}

pub async fn models(config: &Config, kind: Kind) -> (io::Result<Vec<Model>>, Option<Event>) {
    let (handle, mut events) = match Handle::spawn_inner(
        config,
        kind,
        None,
        (true, true),
        (None, Vec::new()),
        None,
        true,
    ) {
        Ok(spawned) => spawned,
        Err(error) => return (Err(error), None),
    };
    let drain = tokio::spawn(async move {
        while let Some(event) = events.recv().await {
            if matches!(event, Event::Exited { .. }) {
                return Some(event);
            }
        }
        None
    });
    let result = tokio::time::timeout(Duration::from_secs(10), async {
        match kind {
            Kind::Codex => codex::models(&handle).await,
            Kind::Claude => claude::model_catalog(&claude::initialize(&handle).await?),
            _ => Err(io::Error::other("harness uses its own model catalog")),
        }
    })
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "model discovery timed out"))
    .and_then(|result| result);
    handle.request_shutdown();
    (result, drain.await.ok().flatten())
}

#[derive(Clone, Debug)]
pub struct Resume {
    pub id: String,
    pub path: PathBuf,
    pub cursor: Value,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub reasoning: Option<String>,
}

/// A side chat's history: a copy of another session's conversation, cut before user message
/// `before` (Claude Code) or after turn `last_turn_id` (Codex). The source is only read.
pub struct Fork {
    pub source: Resume,
    pub before: Option<String>,
    pub through: Option<String>,
    pub last_turn_id: Option<String>,
}

pub struct ChildRequest {
    pub request: String,
    pub id: String,
    pub tool_call_id: String,
    pub prompt: String,
}

pub enum Event {
    Authentication {
        accepted: bool,
    },
    ChildRequest(ChildRequest),
    Record {
        kind: &'static str,
        data: Value,
        native: Option<String>,
    },
    Started {
        request: String,
        native_turn: Option<String>,
        /// The harness began this turn by itself, without a Cloudroom prompt.
        auto: bool,
    },
    Finished {
        request: String,
        status: String,
        error: Option<String>,
        /// The turn's latest reply text as it ended, before a turn right after it can replace it (#217).
        text: String,
    },
    Compacted {
        status: String,
    },
    /// Whether Claude lists a background Bash task as running (#1216), and its Bash and Monitor task IDs (#2268).
    Background {
        bash: bool,
        tasks: Vec<String>,
        /// Core asked this process to stop: Claude is killing its tasks, which all end with it.
        closing: bool,
    },
    Exited {
        reason: &'static str,
        expected: bool,
        cleaned_up: bool,
        details: ExitDetails,
    },
}

/// Stderr is untrusted, local-only diagnostic data, never a native/session record.
/// Intentionally neither Serialize nor Debug: only Observability's private writer formats it.
#[derive(Default)]
pub struct ExitDetails {
    /// Core-side error behind the exit reason (not harness output), shown to users (ADR 0123).
    pub cause: Option<String>,
    pub code: Option<i32>,
    pub signal: Option<i32>,
    /// Core killed the harness itself, so its signal says nothing about why the harness stopped.
    pub killed: bool,
    pub stderr_bytes: u64,
    pub stderr_complete: bool,
    pub(crate) stderr: Vec<u8>,
}
impl ExitDetails {
    pub fn stderr(&self) -> &[u8] {
        &self.stderr
    }
}

#[derive(Clone, Default)]
struct Progress {
    native: Option<String>,
    native_path: Option<PathBuf>,
    request: Option<String>,
    native_turn: Option<String>,
    started: bool,
    finished: bool,
    status: String,
    last_usage: Value,
    last_text: String,
    model: Option<String>,
    processes: HashSet<String>,
    auto: bool,
    agy_instructed: bool,
}
impl Progress {
    fn started(&mut self) -> Option<Event> {
        let request = self.request.clone()?;
        if self.started || self.finished {
            return None;
        }
        self.started = true;
        Some(Event::Started {
            request,
            native_turn: self.native_turn.clone(),
            auto: self.auto,
        })
    }
    fn finished(&mut self, status: &str, error: Option<String>) -> Option<Event> {
        let request = self.request.clone()?;
        if self.finished {
            return None;
        }
        self.finished = true;
        Some(Event::Finished {
            request,
            status: status.into(),
            error,
            text: self.last_text.clone(),
        })
    }
}

// Protocol differences stay here, not in Session Management or the process driver.
trait Adapter: Send {
    fn validate(&self, _method: &str, _params: &Value) -> io::Result<()> {
        Ok(())
    }
    fn encode(
        &mut self,
        id: u64,
        method: &str,
        params: Value,
        request: Option<&str>,
        progress: &mut Progress,
    ) -> Value;
    fn receive(
        &mut self,
        value: &Value,
        raw: String,
        progress: &mut Progress,
    ) -> io::Result<Vec<Event>>;
    fn response(&self, value: &Value) -> Option<(u64, io::Result<Value>)>;
    fn respond(&self, _value: &Value) -> Vec<Value> {
        Vec::new()
    }
    /// Runs every 250 ms: ends a turn the agent started itself once it goes quiet.
    fn tick(&mut self, _progress: &mut Progress) -> Vec<Event> {
        Vec::new()
    }
    fn capture(&mut self) -> io::Result<Vec<Event>>;
    fn capture_pending(&self) -> bool {
        false
    }
    fn close(&mut self) -> Vec<Value> {
        Vec::new()
    }
    fn closed(&mut self, _value: &Value) -> bool {
        false
    }
    fn clean_exit(&self, code: Option<i32>) -> bool {
        code == Some(0)
    }
    /// ACP harnesses can leak plain-text diagnostics onto stdout; skip non-JSON lines instead of killing the turn.
    fn ignores_non_json_stdout(&self) -> bool {
        false
    }
    /// Handles a stdout line that exceeded MAX_LINE instead of killing the harness.
    /// Returns `Some(events)` to drain and discard the rest of the line, or `None` to fail the process.
    fn oversized_frame(&mut self, _prefix: &[u8], _progress: &mut Progress) -> Option<Vec<Event>> {
        None
    }
}

/// `ROOM_THREAD_ID` and `ROOM_PROJECT_ID` for the agent's shells, the names Local uses (#199).
pub type RoomEnv = Vec<(&'static str, String)>;

/// A Git 2.54+ config hook that drops AI agent Co-authored-by lines from commit messages and says so on stderr.
/// With a session folder, it strips only real repositories (#811): the session's own (any worktree, submodule, or
/// git dir layout), `/repos/<owner>/<name>` (or the older `/repos/<name>`), or `<session>/<name>` when the session
/// folder is no repository. Throwaway fixtures elsewhere, even nested inside the project, keep their trailers.
fn strip_ai_co_authors_env(command: &mut Command, session: Option<&Path>) {
    const PATTERN: &str = "'^co-authored-by:.*(claude|anthropic|cursor|codex|openai|chatgpt|copilot|gemini|aider\\.chat|devin-ai|factory-droid|windsurf|codeium)'";
    let scope = session.map_or(String::new(), |session| {
        let session = format!("'{}'", session.to_string_lossy().replace('\'', r"'\''"));
        format!(
            r#"g() ( cd "$1" && env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE git rev-parse --path-format=absolute --git-common-dir ) 2>/dev/null; c=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) || return 0; s=$(g {session}); if [ "$c" != "$s" ]; then p=$(git rev-parse --show-superproject-working-tree 2>/dev/null); [ -n "$p" ] && c=$(g "$p"); fi; p=${{c%/.git}}; case "$c" in "$s") ;; */.git) [ "${{p%/*}}" = /repos ] || {{ [ "${{p%/*/*}}" = /repos ] && [ ! -e "${{p%/*}}/.git" ]; }} || {{ [ -z "$s" ] && [ "${{p%/*}}" = "$(cd {session} && pwd -P)" ]; }} || return 0 ;; *) return 0 ;; esac; "#
        )
    });
    let hook = format!(
        r#"cloudroom_strip_ai_co_authors() {{ grep -qiE {PATTERN} "$1" || return 0; {scope}t=$(mktemp) || return 0; grep -viE {PATTERN} "$1" > "$t"; [ $? -le 1 ] && cat "$t" > "$1" && echo 'Cloudroom removed AI Co-authored-by lines (turn off for new threads in the Cloudroom app: Settings > Defaults > Remove AI co-authors, or room-cli mac run --write "~/.local/bin/room-cli settings general stripAiCoAuthorsEnabled false")' >&2; rm -f "$t"; return 0; }}; cloudroom_strip_ai_co_authors"#
    );
    command.envs([
        ("GIT_CONFIG_COUNT", "3"),
        (
            "GIT_CONFIG_KEY_0",
            "hook.cloudroom-strip-ai-co-authors.command",
        ),
        ("GIT_CONFIG_VALUE_0", hook.as_str()),
        (
            "GIT_CONFIG_KEY_1",
            "hook.cloudroom-strip-ai-co-authors.event",
        ),
        ("GIT_CONFIG_VALUE_1", "prepare-commit-msg"),
        (
            "GIT_CONFIG_KEY_2",
            "hook.cloudroom-strip-ai-co-authors.event",
        ),
        ("GIT_CONFIG_VALUE_2", "commit-msg"),
    ]);
}

#[derive(Clone)]
pub struct Handle {
    process: process::Process,
    kind: Kind,
    profile: HarnessConfig,
    repository: PathBuf,
    file_identity: files::Identity,
    resume: Option<Resume>,
    session_file: Option<PathBuf>,
    context_file: Option<PathBuf>,
    reasoning: Option<String>,
    baseline: Arc<Mutex<Option<String>>>,
    /// The model the process runs now, including Claude's session-wide fallbacks.
    live_model: Arc<Mutex<String>>,
    /// Last `CLAUDE_CODE_AUTO_COMPACT_WINDOW` applied to Claude via `apply_flag_settings`, to clear/log only changes.
    auto_compact_window: Arc<Mutex<Option<u64>>>,
    /// Optional Codex CLI `model_context_window` override (100k–872k) passed to `thread/start|resume|fork`.
    codex_context_window: Option<u64>,
    /// ACP agent capabilities from `initialize`; empty for other harnesses.
    acp: Arc<Mutex<Value>>,
    /// The ACP session's latest config options (model, effort); only fx and Antigravity keep them.
    acp_config: Arc<Mutex<Value>>,
    rpc_timeout: Duration,
    command_guard_enabled: bool,
    strip_ai_co_authors: bool,
    system_prompt: Option<String>,
    room_env: RoomEnv,
    controls: Arc<tokio::sync::Mutex<()>>,
    /// Claude's, Antigravity's or Codex's login when it started; each keeps that login until it restarts.
    login: Option<u64>,
    /// Claude's cloud MCP sign-ins when it started; it connects MCP servers only then.
    mcp_login: Option<u64>,
    /// Added to Claude's "started or resumed" note: the background tasks the last process's exit ended (#2268).
    start_note: Option<String>,
}
impl Handle {
    pub fn spawn(
        config: &Config,
        kind: Kind,
        resume: Option<Resume>,
    ) -> io::Result<(Self, mpsc::Receiver<Event>)> {
        Self::spawn_guarded(config, kind, resume, true, true, None, Vec::new())
    }

    pub fn spawn_guarded(
        config: &Config,
        kind: Kind,
        resume: Option<Resume>,
        command_guard_enabled: bool,
        strip_ai_co_authors: bool,
        system_prompt: Option<String>,
        room_env: RoomEnv,
    ) -> io::Result<(Self, mpsc::Receiver<Event>)> {
        Self::spawn_inner(
            config,
            kind,
            resume,
            (command_guard_enabled, strip_ai_co_authors),
            (system_prompt, room_env),
            None,
            false,
        )
    }

    /// Claude Code forks through its resume flags; Codex starts fresh and forks in `start_fork`.
    pub fn spawn_fork(
        config: &Config,
        kind: Kind,
        fork: &Fork,
        command_guard_enabled: bool,
        strip_ai_co_authors: bool,
        system_prompt: Option<String>,
        room_env: RoomEnv,
    ) -> io::Result<(Self, mpsc::Receiver<Event>)> {
        if kind != Kind::Claude {
            return Self::spawn_guarded(
                config,
                kind,
                None,
                command_guard_enabled,
                strip_ai_co_authors,
                system_prompt,
                room_env,
            );
        }
        let profile = config
            .harnesses
            .get(&kind)
            .ok_or_else(|| io::Error::other("harness not configured"))?;
        let identity = config.storage.as_ref().map(|p| (p.agent_uid, p.agent_gid));
        // An empty checkpoint copies the whole conversation.
        let at = match (&fork.through, &fork.before) {
            (Some(id), _) => claude::fork_checkpoint(profile, &fork.source, id, identity, true)?,
            (_, Some(before)) => {
                claude::fork_checkpoint(profile, &fork.source, before, identity, false)?
            }
            _ => String::new(),
        };
        let resume = Some(fork.source.clone());
        Self::spawn_inner(
            config,
            kind,
            resume,
            (command_guard_enabled, strip_ai_co_authors),
            (system_prompt, room_env),
            Some(&at),
            false,
        )
    }

    fn spawn_inner(
        config: &Config,
        kind: Kind,
        resume: Option<Resume>,
        (command_guard_enabled, strip_ai_co_authors): (bool, bool),
        (system_prompt, room_env): (Option<String>, RoomEnv),
        fork: Option<&str>,
        probe: bool,
    ) -> io::Result<(Self, mpsc::Receiver<Event>)> {
        let mut profile = config
            .harnesses
            .get(&kind)
            .cloned()
            .ok_or_else(|| io::Error::other("harness not configured"))?;
        if let Some(saved) = &resume {
            check_resume_history(kind, &profile, saved, config.storage.as_ref())?;
            if let Some(model) = &saved.model {
                profile.model = model.clone();
            }
            if saved.provider.is_some() {
                profile.provider = saved.provider.clone();
            }
        }
        // Older desktop apps sent the GUI sentinel `acp-default` verbatim for ACP harnesses (e.g. Hermes).
        if kind.normalize_model(&profile.model) != profile.model {
            profile.model = "default".into();
        }
        let resolved_prompt = system_prompt.as_deref().map(|base| {
            targeted_prompts::append(base, kind, profile.provider.as_deref(), &profile.model)
        });
        let file_identity = config.storage.as_ref().map(|p| (p.agent_uid, p.agent_gid));
        // Read before the command does, so a login saved in between causes a restart, never a miss.
        let login = saved_login(kind, config);
        let mcp_login = matches!(kind, Kind::Claude).then(|| claude::mcp_login(config));
        let mut claude_model = None;
        let (command, adapter, session_file, context_file): (_, Box<dyn Adapter>, _, _) = match kind
        {
            Kind::Claude => {
                let (command, id) = claude::command(
                    config,
                    &profile,
                    resume.as_ref(),
                    fork,
                    (command_guard_enabled, strip_ai_co_authors),
                    resolved_prompt.as_deref(),
                    probe,
                )?;
                let saved = resume.as_ref().filter(|_| fork.is_none());
                let protocol = claude::Protocol::new(&profile, id, saved, file_identity)?;
                claude_model = Some(protocol.live_model.clone());
                (command, Box::new(protocol), None, None)
            }
            Kind::Codex => (
                if command_guard_enabled {
                    command_guard::codex_command(config, &profile)
                } else {
                    codex::command(config, &profile)
                },
                Box::new(codex::Protocol::new(
                    &profile,
                    resume.as_ref(),
                    file_identity,
                )),
                None,
                None,
            ),
            Kind::Cursor => (
                cursor::command(config, &profile)?,
                Box::new(cursor::Protocol::new(
                    &profile,
                    resume.as_ref(),
                    cursor::CURSOR,
                )),
                None,
                None,
            ),
            Kind::Fx => (
                fx::command(config, &profile)?,
                Box::new(cursor::Protocol::new(&profile, resume.as_ref(), fx::FX)),
                None,
                None,
            ),
            Kind::OpenCode => (
                opencode::command(config, &profile)?,
                Box::new(cursor::Protocol::new(
                    &profile,
                    resume.as_ref(),
                    opencode::OPENCODE,
                )),
                None,
                None,
            ),
            Kind::Hermes => (
                hermes::command(config, &profile)?,
                Box::new(cursor::Protocol::new(
                    &profile,
                    resume.as_ref(),
                    hermes::HERMES,
                )),
                None,
                None,
            ),
            Kind::Devin => (
                devin::command(config, &profile)?,
                Box::new(cursor::Protocol::new(
                    &profile,
                    resume.as_ref(),
                    devin::DEVIN,
                )),
                None,
                None,
            ),
            Kind::Droid => (
                droid::command(config, &profile)?,
                Box::new(cursor::Protocol::new(
                    &profile,
                    resume.as_ref(),
                    droid::DROID,
                )),
                None,
                None,
            ),
            Kind::Antigravity => (
                antigravity::command(config, &profile)?,
                Box::new(cursor::Protocol::new(
                    &profile,
                    resume.as_ref(),
                    antigravity::AGY,
                )),
                None,
                None,
            ),
            Kind::Kimi => (
                kimi::command(config, &profile)?,
                Box::new(cursor::Protocol::new(&profile, resume.as_ref(), kimi::KIMI)),
                None,
                None,
            ),
            Kind::AgentZero => (
                agent_zero::command(config, &profile)?,
                Box::new(cursor::Protocol::new(
                    &profile,
                    resume.as_ref(),
                    agent_zero::AGENT_ZERO,
                )),
                None,
                None,
            ),
            Kind::Dsh => (
                dsh::command(config, &profile)?,
                Box::new(cursor::Protocol::new(&profile, resume.as_ref(), dsh::DSH)),
                None,
                None,
            ),
            Kind::Omp => (
                omp::command(config, &profile)?,
                Box::new(cursor::Protocol::new(&profile, resume.as_ref(), omp::OMP)),
                None,
                None,
            ),
            Kind::Grok => (
                grok::command(config, &profile)?,
                Box::new(cursor::Protocol::new(&profile, resume.as_ref(), grok::GROK)),
                None,
                None,
            ),
            Kind::A0Lite => (
                a0lite::command(config, &profile)?,
                Box::new(cursor::Protocol::new(
                    &profile,
                    resume.as_ref(),
                    a0lite::A0LITE,
                )),
                None,
                None,
            ),
            Kind::OpenClaw => (
                openclaw::command(config, &profile)?,
                Box::new(cursor::Protocol::new(
                    &profile,
                    resume.as_ref(),
                    openclaw::OPENCLAW,
                )),
                None,
                None,
            ),
            Kind::Pi => {
                let (command, path, helper) = pi::command(
                    config,
                    &profile,
                    resume.as_ref(),
                    command_guard_enabled,
                    resolved_prompt.as_deref(),
                )?;
                (
                    command,
                    Box::new(pi::Protocol::new(
                        &profile,
                        &path,
                        resume.as_ref(),
                        file_identity,
                    )?),
                    Some(path),
                    Some(helper),
                )
            }
        };
        let mut command = command;
        if strip_ai_co_authors {
            strip_ai_co_authors_env(&mut command, Some(&config.repository));
        }
        // Without Core's own ID, one the user saved in their Cloud environment would name the wrong thread or project.
        for name in ["ROOM_THREAD_ID", "ROOM_PROJECT_ID"] {
            match room_env.iter().find(|(own, _)| *own == name) {
                Some((_, value)) => command.env(name, value),
                None => command.env_remove(name),
            };
        }
        let (process, events) = process::Process::spawn(config, command, adapter)?;
        let live_model =
            claude_model.unwrap_or_else(|| Arc::new(Mutex::new(profile.model.clone())));
        Ok((
            Self {
                process,
                kind,
                profile,
                repository: config.repository.clone(),
                file_identity,
                reasoning: resume.as_ref().and_then(|saved| saved.reasoning.clone()),
                baseline: Arc::new(Mutex::new(None)),
                live_model,
                auto_compact_window: Arc::new(Mutex::new(None)),
                codex_context_window: None,
                acp: Arc::new(Mutex::new(Value::Null)),
                acp_config: Arc::new(Mutex::new(Value::Null)),
                rpc_timeout: config.rpc_timeout,
                command_guard_enabled,
                strip_ai_co_authors,
                system_prompt,
                room_env,
                controls: Arc::new(tokio::sync::Mutex::new(())),
                login,
                mcp_login,
                start_note: None,
                resume,
                session_file,
                context_file,
            },
            events,
        ))
    }
    pub fn with_reasoning(mut self, reasoning: Option<String>) -> Self {
        self.reasoning = reasoning;
        self
    }
    pub fn with_codex_context_window(mut self, window: Option<u64>) -> Self {
        self.codex_context_window = window;
        self
    }
    pub fn with_start_note(mut self, note: Option<String>) -> Self {
        self.start_note = note;
        self
    }
    pub(super) fn resolved_system_prompt(&self) -> Option<String> {
        self.system_prompt.as_deref().map(|base| {
            targeted_prompts::append(
                base,
                self.kind,
                self.profile.provider.as_deref(),
                &self.profile.model,
            )
        })
    }
    pub(super) fn remember_baseline(&self, level: &str) {
        *self.baseline.lock().unwrap() = Some(level.to_owned());
    }
    pub fn launch_baseline(&self) -> Option<String> {
        self.baseline.lock().unwrap().clone()
    }
    pub(super) fn live_model(&self) -> String {
        self.live_model.lock().unwrap().clone()
    }
    pub(super) fn set_live_model(&self, model: &str) {
        *self.live_model.lock().unwrap() = model.to_owned();
    }
    pub(super) fn auto_compact_window(&self) -> Option<u64> {
        *self.auto_compact_window.lock().unwrap()
    }
    pub(super) fn note_auto_compact_window(&self, window: Option<u64>) -> bool {
        let mut current = self.auto_compact_window.lock().unwrap();
        if *current == window {
            return false;
        }
        *current = window;
        true
    }

    pub fn pid(&self) -> u32 {
        self.process.pid()
    }
    /// Snapshot of recent harness stderr for classifying opaque startup errors. Never emit raw.
    pub(super) fn stderr_tail(&self) -> String {
        self.process.stderr_tail()
    }
    /// A new sign-in or API key was saved after this agent started (`saved_login`).
    pub fn login_changed(&self, config: &Config) -> bool {
        // Only a known login that differs counts; an unknown one (Codex mid-write) is no switch.
        self.login
            .zip(saved_login(self.kind, config))
            .is_some_and(|(old, new)| old != new)
    }
    /// A new cloud MCP sign-in was saved after this agent started.
    pub fn mcp_login_changed(&self, config: &Config) -> bool {
        self.mcp_login
            .is_some_and(|login| login != claude::mcp_login(config))
    }
    pub fn process_count(&self) -> Option<usize> {
        self.process.process_count()
    }
    pub async fn clear(&self) -> io::Result<()> {
        self.process.clear().await
    }
    pub fn same_process(&self, other: &Self) -> bool {
        self.process.progress.same_channel(&other.process.progress)
    }
    pub fn model(&self) -> &str {
        &self.profile.model
    }
    pub fn provider(&self) -> Option<&str> {
        self.profile.provider.as_deref()
    }
    pub fn native_identity(&self, id: &str) -> io::Result<Value> {
        let model = self
            .process
            .progress
            .borrow()
            .model
            .clone()
            .unwrap_or_else(|| self.profile.model.clone());
        let mut data = json!({"id":id,"model":model,"provider":self.provider(),"capabilities":self.capabilities()});
        if self.kind == Kind::Claude {
            data["path"] = json!(self.native_location()?);
        }
        Ok(data)
    }
    pub fn capabilities(&self) -> Value {
        if matches!(
            self.kind,
            Kind::Cursor
                | Kind::Fx
                | Kind::OpenCode
                | Kind::Hermes
                | Kind::Devin
                | Kind::Droid
                | Kind::Kimi
                | Kind::Antigravity
                | Kind::OpenClaw
                | Kind::AgentZero
                | Kind::Dsh
                | Kind::Omp
                | Kind::Grok
                | Kind::A0Lite
        ) {
            return cursor::capabilities(self.kind);
        }
        json!({"resume":true,"interrupt":true,"system_notice":true,"interactive_dialogs":false,
            "steer":true,"compact":true,"rewind":true,"attachments":true,
            "service_tier":self.kind.fast(),"subagents":true,"usage":true,"goal":self.kind==Kind::Codex})
    }
    pub async fn start_session(&self) -> io::Result<String> {
        let mut startup = self.clone();
        startup.rpc_timeout = self.rpc_timeout * STARTUP_RPC_MULTIPLIER;
        match self.kind {
            Kind::Codex => codex::start(&startup, None).await,
            Kind::Pi => pi::start(&startup).await,
            Kind::Claude => claude::start(&startup).await,
            Kind::Cursor => cursor::start(&startup).await,
            Kind::Fx => fx::start(&startup).await,
            Kind::OpenCode => opencode::start(&startup).await,
            Kind::Hermes => hermes::start(&startup).await,
            Kind::Devin => devin::start(&startup).await,
            Kind::Droid => droid::start(&startup).await,
            Kind::Kimi => kimi::start(&startup).await,
            Kind::Antigravity => antigravity::start(&startup).await,
            Kind::OpenClaw => openclaw::start(&startup).await,
            Kind::AgentZero => agent_zero::start(&startup).await,
            Kind::Dsh => dsh::start(&startup).await,
            Kind::Omp => omp::start(&startup).await,
            Kind::Grok => grok::start(&startup).await,
            Kind::A0Lite => a0lite::start(&startup).await,
        }
    }
    /// Starts a `spawn_fork` harness and returns the side chat's new native ID.
    pub async fn start_fork(&self, fork: &Fork) -> io::Result<String> {
        if self.kind != Kind::Codex {
            return self.start_session().await;
        }
        let mut startup = self.clone();
        startup.rpc_timeout = self.rpc_timeout * STARTUP_RPC_MULTIPLIER;
        codex::start(&startup, Some(fork)).await
    }
    /// Pi confirms the turn's thinking level; fx, Antigravity, Grok, and A0 Lite switch their effort before the prompt.
    /// Codex sends effort with turn/start.
    pub async fn prepare_turn(&self) -> io::Result<()> {
        if self.kind == Kind::OpenClaw {
            return openclaw::refresh(self).await;
        }
        if self.kind == Kind::Hermes {
            return hermes::refresh(self).await;
        }
        if self.kind == Kind::Fx {
            return fx::prepare_turn(self).await;
        }
        if self.kind == Kind::Antigravity {
            return antigravity::prepare_turn(self).await;
        }
        if self.kind == Kind::Dsh {
            return dsh::prepare_turn(self).await;
        }
        if self.kind == Kind::Grok {
            return grok::prepare_turn(self).await;
        }
        if self.kind == Kind::A0Lite {
            return a0lite::prepare_turn(self).await;
        }
        if self.kind == Kind::Pi
            && let Some(reasoning) = &self.reasoning
        {
            return pi::apply_thinking(self, reasoning, false).await.map(drop);
        }
        Ok(())
    }
    pub async fn send(&self, request: &str, text: &str) -> io::Result<()> {
        self.send_prompt(request, &json!({"text": text}))
            .await
            .map(drop)
    }
    /// Delivers a prompt. Returns warnings the user should see, such as a skill that could not load.
    pub async fn send_prompt(&self, request: &str, input: &Value) -> io::Result<Vec<Value>> {
        match self.kind {
            Kind::Codex => codex::send(self, request, input).await.map(|()| Vec::new()),
            Kind::Pi => pi::send(self, request, input).await.map(|()| Vec::new()),
            Kind::Claude => claude::send(self, request, input).await,
            Kind::Hermes => hermes::send(self, request, input)
                .await
                .map(|()| Vec::new()),
            Kind::Cursor
            | Kind::OpenCode
            | Kind::Devin
            | Kind::Droid
            | Kind::Kimi
            | Kind::Antigravity
            | Kind::OpenClaw
            | Kind::AgentZero
            | Kind::Dsh
            | Kind::Omp
            | Kind::Grok
            | Kind::A0Lite => cursor::send(self, request, input)
                .await
                .map(|()| Vec::new()),
            Kind::Fx => fx::send(self, request, input).await.map(|()| Vec::new()),
        }
    }
    pub async fn steer(&self, request: &str, text: &str, interrupt: bool) -> io::Result<()> {
        let state = self.process.progress.borrow().clone();
        if state.request.as_deref() != Some(request) || state.finished {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "steer target is no longer active",
            ));
        }
        match self.kind {
            Kind::Codex => codex::steer(self, state, text).await,
            Kind::Pi => pi::steer(self, request, text).await,
            Kind::Claude => claude::steer(self, request, text, interrupt).await,
            Kind::Cursor
            | Kind::OpenCode
            | Kind::Hermes
            | Kind::Devin
            | Kind::Droid
            | Kind::Kimi
            | Kind::Antigravity
            | Kind::OpenClaw
            | Kind::AgentZero
            | Kind::Dsh
            | Kind::Omp
            | Kind::Grok
            | Kind::A0Lite => cursor::steer(self, request, text).await,
            Kind::Fx => fx::steer(self, request, text).await,
        }
    }
    pub async fn compact(&self) -> io::Result<()> {
        match self.kind {
            Kind::Codex => codex::compact(self).await,
            Kind::Pi => pi::compact(self).await,
            Kind::Claude => claude::compact(self).await,
            Kind::Antigravity | Kind::Grok | Kind::Omp | Kind::A0Lite => {
                cursor::compact(self).await
            }
            Kind::Cursor
            | Kind::Fx
            | Kind::OpenCode
            | Kind::Hermes
            | Kind::Devin
            | Kind::Droid
            | Kind::Kimi
            | Kind::OpenClaw
            | Kind::Dsh
            | Kind::AgentZero => Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "ACP compaction is not supported",
            )),
        }
    }
    /// Sets, pauses, resumes, or clears the harness's durable goal as the user.
    pub async fn goal(&self, input: &Value) -> io::Result<()> {
        match self.kind {
            Kind::Codex => codex::goal(self, input).await,
            _ => Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "goal controls are only supported for Codex",
            )),
        }
    }
    /// The speed of turns Codex starts itself, like a goal's. Prompts carry their own.
    pub async fn set_service_tier(&self, tier: &str) -> io::Result<Value> {
        let tier = codex::service_tier_for_turn(&json!({"service_tier":tier}));
        let params = json!({"threadId":self.native()?,"serviceTier":tier});
        self.call("thread/settings/update", params).await
    }
    pub async fn rewind(&self, input: &Value) -> io::Result<Value> {
        match self.kind {
            Kind::Codex => codex::rewind(self, input).await,
            Kind::Pi => pi::rewind(self, input).await,
            Kind::Claude => Err(io::Error::other(
                "Claude rewind requires native process replacement",
            )),
            Kind::Cursor
            | Kind::Fx
            | Kind::OpenCode
            | Kind::Hermes
            | Kind::Devin
            | Kind::Droid
            | Kind::Kimi
            | Kind::Antigravity
            | Kind::OpenClaw
            | Kind::AgentZero
            | Kind::Dsh
            | Kind::Omp
            | Kind::Grok
            | Kind::A0Lite => Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "ACP rewind is not supported",
            )),
        }
    }
    pub fn rewind_replacement(
        &self,
        config: &Config,
        input: &Value,
    ) -> io::Result<Option<(Self, mpsc::Receiver<Event>)>> {
        if self.kind == Kind::Claude {
            let (saved, parent) = match input["before"].as_str() {
                Some(before) => claude::fork_source(self, before)?,
                None if input["fork"] == true => claude::fork_tip(self)?,
                None => {
                    return Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "Claude requires a user-message checkpoint",
                    ));
                }
            };
            return Self::spawn_inner(
                config,
                self.kind,
                Some(saved),
                (self.command_guard_enabled, self.strip_ai_co_authors),
                (self.system_prompt.clone(), self.room_env.clone()),
                Some(&parent),
                false,
            )
            .map(|(handle, events)| Some((handle.with_reasoning(self.reasoning.clone()), events)));
        }
        if !self.kind.is_acp() {
            return Ok(None);
        }
        if input["fork"] == true {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "ACP native fork is not supported",
            ));
        }
        if input["before"]
            .as_str()
            .filter(|id| !id.is_empty())
            .is_none()
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "ACP rewind requires a message checkpoint",
            ));
        }
        let mut next = config.clone();
        next.harnesses.insert(self.kind, self.profile.clone());
        Self::spawn_inner(
            &next,
            self.kind,
            None,
            (self.command_guard_enabled, self.strip_ai_co_authors),
            (self.system_prompt.clone(), self.room_env.clone()),
            None,
            false,
        )
        .map(|(handle, events)| Some((handle.with_reasoning(self.reasoning.clone()), events)))
    }
    pub fn native_location(&self) -> io::Result<PathBuf> {
        match self.kind {
            Kind::Claude => claude::transcript(&self.profile, &self.native()?),
            kind if kind.is_acp() => self
                .process
                .progress
                .borrow()
                .native_path
                .clone()
                .ok_or_else(|| io::Error::other("ACP session path not yet recorded")),
            _ => Err(io::Error::other(
                "native location is delivered by the adapter",
            )),
        }
    }
    pub async fn child_result(&self, request: &str, result: Value) -> io::Result<()> {
        if self.kind == Kind::Claude {
            return claude::child_result(self, request, result).await;
        }
        self.process
            .control(
                "prompt",
                json!({"message":format!("/cloudroom_child_result {}", result)}),
                request,
            )
            .await?;
        Ok(())
    }
    /// The latest reply text this process has streamed, without asking the harness.
    pub fn seen_text(&self) -> String {
        self.process.progress.borrow().last_text.clone()
    }
    pub async fn last_text(&self) -> io::Result<String> {
        if self.kind != Kind::Pi {
            return Ok(self.seen_text());
        }
        let result = self.call("get_last_assistant_text", json!({})).await?;
        Ok(result["text"].as_str().unwrap_or_default().to_owned())
    }
    /// Whether this Pi process has a working key for `provider`'s `model`.
    pub async fn pi_has_key(&self, provider: &str, model: &str) -> io::Result<bool> {
        let result = self.call("get_available_models", json!({})).await?;
        Ok(result["models"].as_array().is_some_and(|models| {
            models
                .iter()
                .any(|m| m["provider"] == provider && m["id"] == model)
        }))
    }
    pub async fn usage(&self) -> io::Result<Option<Value>> {
        match self.kind {
            // A Codex turn interrupted before its first model reply reports no usage.
            Kind::Codex => Ok(Some(self.process.progress.borrow().last_usage.clone())
                .filter(|usage| !usage.is_null())),
            Kind::Pi => pi::usage(self).await,
            Kind::Claude => Ok(Some(self.process.progress.borrow().last_usage.clone())),
            Kind::Cursor
            | Kind::Fx
            | Kind::OpenCode
            | Kind::Hermes
            | Kind::Devin
            | Kind::Droid
            | Kind::Kimi
            | Kind::Antigravity
            | Kind::OpenClaw
            | Kind::AgentZero
            | Kind::Dsh
            | Kind::Omp
            | Kind::Grok
            | Kind::A0Lite => Ok(None),
        }
    }
    pub async fn interrupt(&self, request: &str) -> io::Result<()> {
        let state = self.process.progress.borrow().clone();
        if state.request.as_deref() != Some(request) || state.finished {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "interrupt target is no longer active",
            ));
        }
        match self.kind {
            Kind::Codex => codex::interrupt(self, state).await,
            Kind::Pi => pi::interrupt(self, request).await,
            Kind::Claude => claude::interrupt(self, request).await,
            Kind::Cursor
            | Kind::Fx
            | Kind::OpenCode
            | Kind::Hermes
            | Kind::Devin
            | Kind::Droid
            | Kind::Kimi
            | Kind::Antigravity
            | Kind::OpenClaw
            | Kind::AgentZero
            | Kind::Dsh
            | Kind::Omp
            | Kind::Grok
            | Kind::A0Lite => cursor::interrupt(self, state).await,
        }
    }
    pub async fn system_message(&self, text: &str) -> io::Result<()> {
        match self.kind {
            Kind::Codex => codex::notice(self, text).await,
            Kind::Pi => pi::notice(self, text).await,
            Kind::Claude => claude::notice(self, text).await,
            Kind::Cursor
            | Kind::Fx
            | Kind::OpenCode
            | Kind::Hermes
            | Kind::Devin
            | Kind::Droid
            | Kind::Kimi
            | Kind::Antigravity
            | Kind::OpenClaw
            | Kind::AgentZero
            | Kind::Dsh
            | Kind::Omp
            | Kind::Grok
            | Kind::A0Lite => Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "ACP context-only notices are unavailable",
            )),
        }
    }
    pub async fn pause(&self, paused: bool) -> io::Result<()> {
        self.process.pause(paused).await
    }
    /// The tool command that wrote the most to disk; see `linux::Workload::top_writer`.
    pub fn top_writer(&self) -> io::Result<Option<linux::Writer>> {
        self.process.top_writer()
    }
    /// Ends every tool command, never the harness; see `linux::Workload::stop_commands`.
    pub fn stop_commands(&self) -> io::Result<()> {
        self.process.stop_commands()
    }
    pub fn request_shutdown(&self) {
        self.process.request_shutdown();
    }
    async fn call(&self, method: &str, params: Value) -> io::Result<Value> {
        self.process
            .call_timeout(method, params, None, self.rpc_timeout)
            .await
    }
    fn native(&self) -> io::Result<String> {
        self.process
            .progress
            .borrow()
            .native
            .clone()
            .ok_or_else(|| io::Error::other("session not initialized"))
    }
}

pub fn check_resume_history(
    kind: Kind,
    profile: &HarnessConfig,
    saved: &Resume,
    policy: Option<&crate::workspace::storage::Policy>,
) -> io::Result<()> {
    let identity = policy.map(|p| (p.agent_uid, p.agent_gid));
    match kind {
        Kind::Cursor => return cursor::validate(profile, saved, identity),
        Kind::Fx => return fx::validate(profile, saved, identity),
        Kind::OpenCode => return opencode::validate(profile, saved, identity),
        Kind::Hermes => return hermes::validate(profile, saved, identity),
        Kind::Devin => return devin::validate(profile, saved, identity),
        Kind::Droid => return droid::validate(profile, saved, identity),
        Kind::Antigravity => return antigravity::validate(profile, saved, identity),
        Kind::Kimi => return kimi::validate(profile, saved, identity),
        Kind::OpenClaw => return openclaw::validate(profile, saved, identity),
        Kind::AgentZero => return agent_zero::validate(profile, saved, identity),
        Kind::Dsh => return dsh::validate(profile, saved, identity),
        Kind::Omp => return omp::validate(profile, saved, identity),
        Kind::Grok => return grok::validate(profile, saved, identity),
        Kind::A0Lite => return a0lite::validate(profile, saved, identity),
        _ => {}
    }
    let file = files::open(
        &profile.home.join(if kind == Kind::Claude {
            "projects"
        } else {
            "sessions"
        }),
        &saved.path,
        identity,
    )?;
    if file.metadata()?.len() == 0 {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "saved conversation is empty",
        ));
    }
    Ok(())
}

pub fn recover_records(
    profile: &HarnessConfig,
    kind: Kind,
    saved: &Resume,
    policy: Option<&crate::workspace::storage::Policy>,
    emit: impl FnMut(Event) -> io::Result<()>,
) -> io::Result<()> {
    match kind {
        // Cursor and fx keep their own session files; Cloudroom stores the ACP stream only (#606).
        Kind::Cursor => {
            cursor::validate(profile, saved, policy.map(|p| (p.agent_uid, p.agent_gid)))
        }
        Kind::Fx => fx::validate(profile, saved, policy.map(|p| (p.agent_uid, p.agent_gid))),
        Kind::OpenCode => {
            opencode::validate(profile, saved, policy.map(|p| (p.agent_uid, p.agent_gid)))
        }
        // Hermes, Devin, and OpenClaw keep their sessions in their own databases; Cloudroom stores the ACP stream only.
        Kind::Hermes => {
            hermes::validate(profile, saved, policy.map(|p| (p.agent_uid, p.agent_gid)))
        }
        Kind::Devin => devin::validate(profile, saved, policy.map(|p| (p.agent_uid, p.agent_gid))),
        Kind::Droid => droid::validate(profile, saved, policy.map(|p| (p.agent_uid, p.agent_gid))),
        Kind::Antigravity => {
            antigravity::validate(profile, saved, policy.map(|p| (p.agent_uid, p.agent_gid)))
        }
        Kind::Kimi => kimi::validate(profile, saved, policy.map(|p| (p.agent_uid, p.agent_gid))),
        Kind::OpenClaw => {
            openclaw::validate(profile, saved, policy.map(|p| (p.agent_uid, p.agent_gid)))
        }
        Kind::AgentZero => {
            agent_zero::validate(profile, saved, policy.map(|p| (p.agent_uid, p.agent_gid)))
        }
        Kind::Dsh => dsh::validate(profile, saved, policy.map(|p| (p.agent_uid, p.agent_gid))),
        Kind::Omp => omp::validate(profile, saved, policy.map(|p| (p.agent_uid, p.agent_gid))),
        Kind::Grok => grok::validate(profile, saved, policy.map(|p| (p.agent_uid, p.agent_gid))),
        Kind::A0Lite => {
            a0lite::validate(profile, saved, policy.map(|p| (p.agent_uid, p.agent_gid)))
        }
        Kind::Codex => codex::recover(
            profile,
            saved,
            policy.map(|p| (p.agent_uid, p.agent_gid)),
            emit,
        ),
        Kind::Pi => pi::recover(
            profile,
            saved,
            policy.map(|p| (p.agent_uid, p.agent_gid)),
            emit,
        ),
        Kind::Claude => claude::recover(
            profile,
            saved,
            policy.map(|p| (p.agent_uid, p.agent_gid)),
            emit,
        ),
    }
}

/// The cursor `saved`'s records would reach at the end of its chat file, found without recording them. A chat that
/// arrives whole (Teleport, a Cloud fork) starts there: copying every old line froze Core for minutes, and nothing
/// reads that copy (ADR 20261104-012035).
pub fn end_cursor(
    profile: &HarnessConfig,
    harness: Kind,
    saved: &Resume,
    policy: Option<&crate::workspace::storage::Policy>,
) -> io::Result<Value> {
    let mut cursor = saved.cursor.clone();
    recover_records(profile, harness, saved, policy, |event| {
        if let Event::Record {
            kind: "native_record",
            data,
            native,
        } = event
        {
            cursor = checkpoint(harness, &cursor, &data, native.as_deref())?;
        }
        Ok(())
    })?;
    Ok(cursor)
}

// Legacy records remain byte-for-byte unchanged on disk. Only their read projection changes.
pub fn for_client(data: &mut Value, native: Option<&str>) -> io::Result<()> {
    if data.get("method").is_some() && data.get("value").is_none() && data.get("harness").is_none()
    {
        codex::for_client(data, native)?;
    }
    Ok(())
}
pub fn checkpoint(
    kind: Kind,
    previous: &Value,
    data: &Value,
    native: Option<&str>,
) -> io::Result<Value> {
    match kind {
        Kind::Codex | Kind::Claude => files::checkpoint(previous, data, native),
        Kind::Pi => pi::checkpoint(data, native),
        Kind::Cursor => cursor::checkpoint(previous, data, native),
        Kind::Fx
        | Kind::OpenCode
        | Kind::Hermes
        | Kind::Devin
        | Kind::Droid
        | Kind::Kimi
        | Kind::Antigravity
        | Kind::OpenClaw
        | Kind::AgentZero
        | Kind::Dsh
        | Kind::Omp
        | Kind::Grok
        | Kind::A0Lite => Err(io::Error::other("ACP stream has no native records")),
    }
}

pub(super) fn command(binary: &Path, config: &Config) -> Command {
    // System tools come first; tools the agent installed itself follow (ADR 0119).
    let mut path = std::ffi::OsString::from("/usr/local/bin:/usr/bin:/bin");
    for folder in [".local/bin", ".cargo/bin", "go/bin"] {
        path.push(":");
        path.push(config.account_home.join(folder));
    }
    let mut command = Command::new(binary);
    command.env_clear();
    // The user's own variables from Cloud environment settings, one NAME=value per line. Read at every
    // start, so saved changes reach new agents at once. Core's own values below win over them.
    let saved = std::fs::read_to_string(config.state_dir.join("environment")).unwrap_or_default();
    let saved: Vec<(&str, &str)> = saved
        .lines()
        .filter_map(|line| line.split_once('='))
        .filter(|(name, value)| !name.is_empty() && !name.contains('\0') && !value.contains('\0'))
        .collect();
    for (name, value) in &saved {
        command.env(name, value);
    }
    // Memory and CPU limits (linux.rs). The user's own value wins; lists keep it after ours.
    let helpers = linux::helpers_ready();
    for (name, value) in linux::agent_env() {
        if !helpers
            && matches!(
                *name,
                "BASH_ENV" | "CLAUDE_ENV_FILE" | "NODE_OPTIONS" | "PYTHONPATH"
            )
        {
            continue; // Nothing then hides the Anthropic keys from Claude either (`claude::hide_app_keys`).
        }
        match saved
            .iter()
            .rev()
            .find(|(own, _)| own == name)
            .map(|(_, own)| *own)
        {
            None => command.env(name, value),
            Some(own) if *name == "NODE_OPTIONS" => command.env(name, format!("{value} {own}")),
            Some(own) if *name == "PYTHONPATH" => command.env(name, format!("{value}:{own}")),
            Some(_) => &mut command,
        };
    }
    command
        .env("PATH", path)
        .env("HOME", &config.account_home)
        .env("LANG", "C.UTF-8")
        .current_dir(&config.repository)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command
}

pub async fn reconcile(config: &Config) -> io::Result<()> {
    if let Some(policy) = &config.storage {
        linux::Workload::clear(policy).await?;
    }
    Ok(())
}

/// True when `/bin/ps` confirms `pid` no longer exists or is already a zombie.
pub fn process_exited(pid: u32) -> bool {
    let Ok(output) = std::process::Command::new("/bin/ps")
        .args(["-p", &pid.to_string(), "-o", "stat="])
        .output()
    else {
        return false;
    };
    (output.status.code() == Some(1) && output.stderr.is_empty() && output.stdout.is_empty())
        || (output.status.success()
            && String::from_utf8_lossy(&output.stdout)
                .trim_start()
                .starts_with('Z'))
}

/// Unprotected tests never signal a saved PID: ownership cannot be proved after restart.
pub async fn wait_for_exit(pid: u32) -> io::Result<()> {
    tokio::time::timeout(SHUTDOWN_GRACE, async {
        loop {
            let output = Command::new("/bin/ps")
                .args(["-p", &pid.to_string(), "-o", "stat="])
                .kill_on_drop(true)
                .output()
                .await?;
            if output.status.code() == Some(1)
                && output.stderr.is_empty()
                && output.stdout.is_empty()
                || output.status.success()
                    && String::from_utf8_lossy(&output.stdout)
                        .trim_start()
                        .starts_with('Z')
            {
                return Ok(());
            }
            if !output.status.success() {
                return Err(io::Error::other("previous process ownership is unknown"));
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .map_err(|_| io::Error::other("previous process has not exited; refusing replacement"))?
}

/// Every plan-limit error says this, so a parent's notice can tell it from a crash.
pub(crate) const PLAN_LIMIT: &str = "plan limit (not Cloudroom's).";
/// Every rejected-login error says this, so the app offers sign-in instead of the provider's raw words.
pub(crate) const LOGIN_REJECTED: &str = "login was rejected (not Cloudroom's).";
/// Core resumes a limited thread at the reset only if it is this soon (provider-retry's rule).
pub(crate) const RESUME_WITHIN_MS: u64 = 6 * 60 * 60 * 1000;

/// Fingerprint of the login an agent of this harness starts on. None for those that read it for every turn, or unknown.
fn saved_login(kind: Kind, config: &Config) -> Option<u64> {
    match kind {
        Kind::Claude => Some(claude::login(config)),
        Kind::Antigravity => Some(antigravity::login(config)),
        Kind::Codex => codex::login(config),
        Kind::Grok => grok::login(config),
        _ => None,
    }
}

/// A provider's plan limit stopped the turn; `resets` is when, in ms, if the provider said.
fn plan_limited(harness: &str, resets: Option<u64>) -> Event {
    Event::Record {
        kind: "usage_limited",
        data: serde_json::json!({"harness":harness,"resets_at_ms":resets}),
        native: None,
    }
}

/// The plan limit is used up, but the harness keeps working on paid credits until `resets` (ms), if it said. The
/// website holds the account's loops meanwhile (ADR 0292).
fn plan_credits(harness: &str, resets: Option<u64>) -> Event {
    Event::Record {
        kind: "plan_credits",
        data: serde_json::json!({"harness":harness,"resets_at_ms":resets}),
        native: None,
    }
}

/// Claude Code's login file paths (API key, then token).
pub(crate) fn claude_login_paths(config: &Config) -> [PathBuf; 2] {
    [claude::key_path(config), claude::token_path(config)]
}

/// Claude Code's login files (API key, then token), so a credits hold can tell its login changed (ADR 0292).
pub(crate) fn claude_login(config: &Config) -> Vec<u8> {
    let [key, token] = claude_login_paths(config);
    let mut bytes = std::fs::read(key).unwrap_or_default();
    bytes.extend(std::fs::read(token).unwrap_or_default());
    bytes
}

/// The harness shows its plan in use again, with no extra credits: any credits hold on it can end (ADR 0292).
fn plan_ok(harness: &str) -> Event {
    Event::Record {
        kind: "plan_ok",
        data: serde_json::json!({"harness":harness}),
        native: None,
    }
}

/// A credits signal with an unknown reset is sent again this often, so the website's one-hour hold stays renewed
/// without a report on every event.
pub(crate) const CREDITS_RESEND: std::time::Duration = std::time::Duration::from_secs(20 * 60);

/// Whether a credits signal goes out: a new reset, or an unknown one not sent for `CREDITS_RESEND`.
fn credits_due(last: &Option<(Option<u64>, std::time::Instant)>, resets: Option<u64>) -> bool {
    match last {
        Some((sent, at)) => *sent != resets || (resets.is_none() && at.elapsed() >= CREDITS_RESEND),
        None => true,
    }
}

/// The error a plan-limited turn shows, then the provider's own words.
fn plan_limit_error(provider: &str, resets: Option<u64>, said: &str) -> String {
    let when = match resets {
        Some(at) if at.saturating_sub(crate::observability::now_ms()) <= RESUME_WITHIN_MS => {
            let minutes = at / 60_000 % 1440;
            format!(
                "Resumes at {:02}:{:02} UTC, or as soon as you switch accounts.",
                minutes / 60,
                minutes % 60
            )
        }
        _ => "Switch accounts to keep working.".into(),
    };
    format!("{provider}'s {PLAN_LIMIT} {when} {provider} said: {said}")
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_followed_model_passes_the_cases_it_shares_with_the_app() {
        let model = |id: &str, hidden| super::Model {
            model: id.into(),
            hidden,
            ..Default::default()
        };
        let shared = include_str!("../../../gui/packages/domain/test/follow-model.json");
        let shared: serde_json::Value = serde_json::from_str(shared).unwrap();
        for case in shared["cases"].as_array().unwrap() {
            let [list, saved, runs] = [0, 1, 2].map(|i| case[i].as_str().unwrap());
            let listed = shared["lists"][list].as_array().unwrap().iter();
            let listed: Vec<_> = listed
                .map(|id| model(id.as_str().unwrap(), false))
                .collect();
            let followed = super::follow_model(&listed, saved);
            assert_eq!(followed.as_deref().unwrap_or(saved), runs, "{case}");
        }
        // Codex hides models it doesn't offer in pickers.
        let hidden = [model("gpt-6.4-astra", true)];
        assert_eq!(super::follow_model(&hidden, "astra"), None);
    }

    #[test]
    fn co_author_hook_strips_real_repositories_and_keeps_fixtures() {
        let root =
            std::env::temp_dir().join(format!("cloudroom-co-authors-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let sh = |script: &str, session: Option<&str>| {
            let mut hook = tokio::process::Command::new("sh");
            hook.env_remove("GIT_CONFIG_COUNT")
                .current_dir(&root)
                .args(["-ec", script]);
            if let Some(session) = session {
                super::strip_ai_co_authors_env(&mut hook, Some(&root.join(session)));
            }
            let output = hook
                .as_std_mut()
                .envs([
                    ("GIT_CONFIG_GLOBAL", "/dev/null"),
                    ("GIT_AUTHOR_NAME", "A"),
                    ("GIT_AUTHOR_EMAIL", "a@example.com"),
                    ("GIT_COMMITTER_NAME", "A"),
                    ("GIT_COMMITTER_EMAIL", "a@example.com"),
                ])
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{script}: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            (
                String::from_utf8_lossy(&output.stdout).into_owned(),
                String::from_utf8_lossy(&output.stderr).into_owned(),
            )
        };
        // `alias` stands for macOS temp paths: Git resolves symlinks, the session path may not.
        sh("ln -s . alias; git init -q main; git -C main commit -q --allow-empty -m init; git -C main worktree add -q ../wt
            git init -q sm; git -C sm commit -q --allow-empty -m init; git -C main -c protocol.file.allow=always submodule add -q \"$PWD/sm\" sm
            mkdir -p main/sub main/tmp/fixture main/.git/COMMIT_EDITMSG.cloudroom; git init -q main/tmp/fixture; git init -q outside
            git init -q --separate-git-dir sep.git separate; git init -q linked; mv linked/.git linked.git; ln -s ../linked.git linked/.git
            mkdir code; git init -q code/project; git init -q code/project/tmp/fixture", None);
        for (session, repository, stripped) in [
            ("alias/main", "main", true),
            ("alias/main", "main/sub", true),
            ("alias/main", "wt", true),
            ("alias/main", "main/sm", true),
            ("alias/main", "main/tmp/fixture", false),
            ("alias/main", "outside", false),
            ("wt", "main", true),
            ("separate", "separate", true),
            ("linked", "linked", true),
            ("code", "code/project", true),
            ("code", "code/project/tmp/fixture", false),
        ] {
            let (body, notice) = sh(&format!("cd {repository}; git commit -q --allow-empty -m X -m 'Co-Authored-By: Claude <noreply@anthropic.com>
Co-authored-by: Ada <ada@example.com>'; git log -1 --format=%B"), Some(session));
            let result = (
                !body.contains("Claude"),
                notice.contains("room-cli mac run --write"),
                body.contains("Ada"),
            );
            assert_eq!(
                result,
                (stripped, stripped, true),
                "{session} → {repository}: {notice}"
            );
        }
        std::fs::remove_dir_all(&root).unwrap();
    }
}
