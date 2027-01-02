use super::{
    Adapter, Event, Handle, Kind, Progress, Resume, antigravity, command as child_command, omp,
};
use crate::config::{Config, HarnessConfig};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashSet},
    io::{self, Read},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio::process::Command;

const PLAIN_CHAT: &str = "Ask the user questions in plain chat. Do not use structured question or plan-approval tools. Never infer the user's answer or approval.";

/// A turn the agent started itself closes after this long without an update: ACP has no "done" signal for one.
/// High-effort models (like Gemini 4 Neon Extra High) can think silently for over a minute before emitting output.
const QUIET: Duration = Duration::from_secs(120);
/// A command still running holds it open, for at most this long without an update.
const HELD: Duration = Duration::from_secs(600);
/// Output this soon after a prompt ended is that prompt's leftover, not new work.
const LEFTOVER: Duration = Duration::from_secs(2);

/// Work the agent started after its turn ended, as agy does when a background command it left running finishes
/// (ADR 20261121-143332). It gets a turn of its own, so it reaches the chat and the thread shows as working.
struct Wake {
    last: Instant,
    running: HashSet<String>,
    stopped: bool,
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

/// What differs between ACP harnesses that share this protocol.
#[derive(Clone, Copy)]
pub(super) struct Flavor {
    pub harness: &'static str,
    pub name: &'static str,
    /// Where the agent keeps a session, from its home and session ID, unless its open reply says so (`capture`).
    pub native_path: fn(&Path, &str) -> PathBuf,
    pub valid_id: fn(&str) -> bool,
    /// The open reply says where the chat lives (Cursor's print driver). Core never copies the chat itself: Cursor's
    /// store is one SQLite file, so each copy was all of it and history grew by its size every turn (#606).
    pub capture: bool,
    /// Diagnostics the agent sends as message text; never part of the reply.
    pub notices: &'static [&'static str],
    /// Records the history an agent replays on `session/load`. The agent already keeps it.
    pub replay: bool,
    /// Says why the agent ended a turn early, as Local threads do.
    pub explain_stops: bool,
    /// Fails a turn the agent ended without any output, with this reason.
    pub empty_turn: Option<&'static str>,
    /// Each message chunk repeats the whole message so far (Agent Zero).
    pub cumulative_text: bool,
}
pub(super) const CURSOR: Flavor = Flavor {
    harness: "cursor",
    name: "Cursor",
    native_path: |home, id| home.join("chats").join(id).join("meta.json"),
    valid_id,
    capture: true,
    notices: &[],
    replay: true,
    explain_stops: true,
    empty_turn: None,
    cumulative_text: false,
};

/// Cursor's and Grok Build's own words when the account's usage or prepaid credit is used up (their
/// PRO_USER_USAGE_LIMIT-style errors).
/// Not their short capacity limits, which retry on their own.
fn cursor_plan_limit(message: &str) -> bool {
    // Error codes like PRO_USER_USAGE_LIMIT read as words.
    let text = message.to_ascii_lowercase().replace('_', " ");
    [
        "usage limit",
        "hit your limit",
        "out of usage",
        "weekly usage",
        "weekly pool",
        "weekly limit",
        "monthly limit",
        "credit limit",
        "spending cap",
        "out of credits",
        "buy credits",
        "purchase credits",
    ]
    .iter()
    .any(|words| text.contains(words))
}

pub(crate) fn capabilities(kind: Kind) -> Value {
    // Agent Zero can't take a prompt right after a cancel, so its follow-ups queue instead of steering.
    json!({"resume":true,"interrupt":true,"system_notice":false,"interactive_dialogs":false,
        "steer":kind != Kind::AgentZero,"compact":matches!(kind, Kind::Antigravity | Kind::Grok | Kind::Omp | Kind::A0Lite),"rewind":true,"attachments":true,
        "service_tier":kind.fast(),"subagents":false,"usage":kind != Kind::Cursor,"command_guard":false})
}

pub(super) fn command(config: &Config, profile: &HarnessConfig) -> io::Result<Command> {
    if profile.home.canonicalize()? != config.account_home.join(".cursor").canonicalize()? {
        return Err(invalid(
            "Cursor home must belong to the configured agent account",
        ));
    }
    let mut command = child_command(&std::env::current_exe()?, config);
    super::cursor_auth::apply_key(&mut command, config)?;
    command.arg("--cursor-driver").arg(&profile.binary);
    Ok(command)
}

pub(super) async fn start(handle: &Handle) -> io::Result<String> {
    let (id, session) = open(handle, "Cursor").await?;
    select_model(handle, &id, &session).await?;
    Ok(id)
}

pub(super) async fn open(handle: &Handle, name: &str) -> io::Result<(String, Value)> {
    initialize(handle, name).await?;
    let mut params = json!({"cwd":handle.repository,"mcpServers":[]});
    let method = if let Some(saved) = &handle.resume {
        params["sessionId"] = json!(saved.id);
        if handle.kind == Kind::Dsh {
            "session/resume"
        } else {
            "session/load"
        }
    } else {
        "session/new"
    };
    attach(handle, name, method, params).await
}

/// Returns the agent's capabilities and keeps them on the handle.
pub(super) async fn initialize(handle: &Handle, name: &str) -> io::Result<Value> {
    let init = handle
        .call(
            "initialize",
            json!({"protocolVersion":1,
        "clientInfo":{"name":"cloudroom","version":env!("CARGO_PKG_VERSION")},
        "clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}}),
        )
        .await?;
    let can_restore = if handle.kind == Kind::Dsh {
        init["agentCapabilities"]["sessionCapabilities"]["resume"].is_object()
    } else {
        init["agentCapabilities"]["loadSession"] == true
    };
    if init["protocolVersion"] != 1 || !can_restore {
        return Err(io::Error::other(format!(
            "{name} ACP session loading is unavailable"
        )));
    }
    let capabilities = init["agentCapabilities"].clone();
    *handle.acp.lock().unwrap() = capabilities.clone();
    Ok(capabilities)
}

/// Creates, loads, or resumes the session and checks it is the saved one.
pub(super) async fn attach(
    handle: &Handle,
    name: &str,
    method: &str,
    params: Value,
) -> io::Result<(String, Value)> {
    let session = handle.call(method, params).await?;
    let id = handle.native()?;
    if handle.resume.as_ref().is_some_and(|saved| saved.id != id) {
        return Err(io::Error::other(format!(
            "{name} resumed a different session"
        )));
    }
    Ok((id, session))
}

async fn select_model(handle: &Handle, id: &str, session: &Value) -> io::Result<()> {
    let requested = super::cursor_models::catalog_name(&handle.profile.model);
    let catalog = session["models"]["availableModels"]
        .as_array()
        .ok_or_else(|| io::Error::other("Cursor model catalog unavailable"))?;
    let ids = catalog.iter().filter_map(|model| model["modelId"].as_str());
    let reasoning = handle.reasoning.as_deref();
    let selected = super::cursor_models::resolve(ids, requested, reasoning).ok_or_else(|| {
        invalid(&format!(
            "Cursor offers no {} variant of {requested} for this account",
            reasoning.unwrap_or("default")
        ))
    })?;
    let result = handle
        .call(
            "session/set_config_option",
            json!({"sessionId":id,"configId":"model","value":selected}),
        )
        .await?;
    if option_value(&result, "model") != Some(selected.as_str()) {
        return Err(io::Error::other(
            "Cursor did not confirm the requested model and reasoning",
        ));
    }
    Ok(())
}

pub(super) fn option_value<'a>(state: &'a Value, name: &str) -> Option<&'a str> {
    state["configOptions"]
        .as_array()?
        .iter()
        .find(|option| option["id"] == name)?["currentValue"]
        .as_str()
}

/// Sets the thread's model and effort through a session's `model` and `reasoning_effort` options. Like Local threads, the
/// effort applies when the model offers it, and is skipped otherwise. Returns the model's options.
pub(super) async fn choose(
    handle: &Handle,
    id: &str,
    mut options: Value,
    name: &str,
) -> io::Result<Value> {
    let set = |option: &str, value: &str| {
        handle.call(
            "session/set_config_option",
            json!({"sessionId":id,"configId":option,"value":value}),
        )
    };
    let requested = handle.profile.model.as_str();
    if requested != "default" && option_value(&options, "model") != Some(requested) {
        options = set("model", requested).await.map_err(|error| {
            invalid(&format!(
                "{name} in this Cloud sandbox refused model {requested}: {error}"
            ))
        })?;
    }
    if let Some(level) = handle.reasoning.as_deref()
        && offers(&options, "reasoning_effort", level)
        && let Err(refused) = set("reasoning_effort", level).await
    {
        if handle.kind != Kind::Grok {
            return Err(refused);
        }
        // Grok 5 Beta has Max only at its larger context window. Grok's own name `grok-5-beta-max` sets both.
        let model = option_value(&options, "model").unwrap_or(requested);
        let both = set("model", &format!("{model}-{level}")).await;
        both.map_err(|_| refused)?;
    }
    Ok(options)
}

/// Whether the ACP session lists `value` for config option `name`.
pub(super) fn offers(state: &Value, name: &str, value: &str) -> bool {
    state["configOptions"]
        .as_array()
        .and_then(|options| options.iter().find(|o| o["id"] == name))
        .and_then(|option| option["options"].as_array())
        .is_some_and(|options| options.iter().any(|o| o["value"] == value))
}

pub(super) async fn send(handle: &Handle, request: &str, input: &Value) -> io::Result<()> {
    if handle.kind == Kind::Cursor {
        // Fast is per turn: the driver runs the selected model's `-fast` variant when Cursor offers one.
        let fast = input["service_tier"] == "fast";
        handle
            .call(
                "session/set_config_option",
                json!({"sessionId":handle.native()?,"configId":"fast","value":fast.to_string()}),
            )
            .await?;
    }
    let inline = if matches!(
        handle.kind,
        Kind::Antigravity | Kind::Grok | Kind::Hermes | Kind::Omp | Kind::A0Lite | Kind::Dsh
    ) {
        images(handle, input).await?
    } else {
        Vec::new()
    };
    let instructed = handle.process.progress.borrow().agy_instructed;
    prompt(handle, request, input, instructed, inline).await
}

/// Cloudroom's rules for the agent: plain-chat questions and the Cloudroom system prompt.
pub(super) fn instructions(handle: &Handle) -> String {
    let rules = match handle.resolved_system_prompt() {
        Some(system_prompt) => {
            format!("{PLAIN_CHAT}\n\n[Cloudroom system prompt]\n{system_prompt}")
        }
        None => PLAIN_CHAT.to_owned(),
    };
    match handle.kind {
        Kind::AgentZero => format!(
            "{}\n\n{rules}",
            super::agent_zero::workspace(&handle.repository)
        ),
        _ => rules,
    }
}

/// Image attachments go inline when the ACP server accepts images; their paths still follow the text.
pub(super) async fn images(handle: &Handle, input: &Value) -> io::Result<Vec<Value>> {
    if handle.acp.lock().unwrap()["promptCapabilities"]["image"] != true {
        return Ok(Vec::new());
    }
    // Leave room in the ACP frame for the text, the instructions, and the envelope.
    let used = serde_json::to_vec(input)?.len() + instructions(handle).len() + 4096;
    let remaining = super::process::MAX_LINE.saturating_sub(used);
    let (reader, input) = (handle.clone(), input.clone());
    tokio::task::spawn_blocking(move || super::files::images(&reader, &input, remaining))
        .await
        .map_err(io::Error::other)?
        // No prompt was sent: reject this request and allow queued work to continue.
        .map_err(|error| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("cannot read image attachment: {error}"),
            )
        })
}

/// Sends one turn, with any inline images after the text. Agents that do not keep the instructions
/// for the session get them with every prompt.
pub(super) async fn prompt(
    handle: &Handle,
    request: &str,
    input: &Value,
    instructed: bool,
    images: Vec<Value>,
) -> io::Result<()> {
    let mut text = input["text"].as_str().unwrap_or_default().to_owned();
    if let Some(attachments) = input["attachments"].as_array() {
        for attachment in attachments {
            if let Some(path) = attachment["path"].as_str() {
                text.push_str(&format!("\n[Attached file: {path}]"));
            }
        }
    }
    if !instructed {
        text = format!("{}\n\n{text}", instructions(handle));
    }
    let mut prompt = vec![json!({"type":"text","text":text})];
    prompt.extend(images);
    handle
        .process
        .dispatch(
            "session/prompt",
            json!({"sessionId":handle.native()?,"prompt":prompt}),
            Some(request),
            None,
        )
        .await
}

pub(super) async fn steer(handle: &Handle, request: &str, text: &str) -> io::Result<()> {
    let _control = handle.controls.lock().await;
    // A turn the agent started itself has no prompt to restart: the message becomes its prompt.
    if handle.kind == Kind::Antigravity || handle.process.progress.borrow().auto {
        return handle
            .process
            .dispatch(
                "cloudroom/join",
                json!({"sessionId":handle.native()?,"prompt":[{"type":"text","text":text}]}),
                None,
                Some(request),
            )
            .await;
    }
    handle
        .process
        .control(
            "cloudroom/steer",
            json!({"sessionId":handle.native()?,
        "prompt":[{"type":"text","text":text}]}),
            request,
        )
        .await?;
    Ok(())
}

/// Sends a bare `/compact` prompt (no prepended instructions) for ACP harnesses that advertise it (Antigravity).
pub(super) async fn compact(handle: &Handle) -> io::Result<()> {
    let session = handle.native()?;
    match handle
        .process
        .call_timeout(
            "cloudroom/compact",
            json!({"sessionId":session,"prompt":[{"type":"text","text":"/compact"}]}),
            None,
            std::time::Duration::from_secs(600),
        )
        .await
    {
        Ok(_) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::TimedOut => {
            // Cancel a hung compaction and clear adapter state so future turns and sleep aren't blocked.
            let _ = handle
                .process
                .dispatch(
                    "cloudroom/cancel_compact",
                    json!({"sessionId":session}),
                    None,
                    None,
                )
                .await;
            Err(error)
        }
        Err(error) => Err(error),
    }
}

pub(super) async fn interrupt(handle: &Handle, state: Progress) -> io::Result<()> {
    let _control = handle.controls.lock().await;
    let request = state
        .request
        .as_deref()
        .ok_or_else(|| invalid("No active ACP turn"))?;
    let params = json!({"sessionId":handle.native()?});
    // Re-read `auto` under `controls`: a steer that just ran may have promoted the auto turn to a real prompt.
    if handle.process.progress.borrow().auto {
        return handle
            .process
            .dispatch("session/cancel", params, None, Some(request))
            .await;
    }
    handle
        .process
        .control("session/cancel", params, request)
        .await?;
    Ok(())
}

pub(super) fn checkpoint(
    previous: &Value,
    data: &Value,
    native: Option<&str>,
) -> io::Result<Value> {
    let snapshot = data["snapshot"]
        .as_str()
        .ok_or_else(|| io::Error::other("Missing Cursor snapshot identity"))?;
    let index = data["index"]
        .as_u64()
        .ok_or_else(|| io::Error::other("Missing Cursor snapshot offset"))?;
    if native.is_none()
        || index != 0
            && (previous["snapshot"] != snapshot || previous["index"].as_u64() != Some(index))
    {
        return Err(io::Error::other(
            "Cursor snapshot is incomplete or out of order",
        ));
    }
    Ok(json!({"snapshot":snapshot,"index":index + 1,"complete":data["complete"] == true}))
}

pub(super) fn validate(
    profile: &HarnessConfig,
    saved: &Resume,
    identity: super::files::Identity,
) -> io::Result<()> {
    chat_root(&profile.home, &saved.id, &saved.path)?;
    let file = super::files::open(&profile.home.join("chats"), &saved.path, identity)?;
    let value: Value = serde_json::from_reader(file.take(super::process::MAX_LINE as u64))?;
    if value["schemaVersion"] != 1 || !value["cwd"].is_string() {
        return Err(io::Error::other("Unsupported Cursor native metadata"));
    }
    Ok(())
}

/// Print-mode chats live at chats/<md5 of the working folder>/<chat ID>/meta.json.
fn chat_root(home: &Path, id: &str, path: &Path) -> io::Result<PathBuf> {
    let root = path.parent().and_then(Path::parent).filter(|root| {
        root.parent() == Some(home.join("chats").as_path())
            && root
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| {
                    name.len() == 32
                        && name
                            .bytes()
                            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
                })
    });
    match root {
        Some(root) if valid_id(id) && root.join(id).join("meta.json") == path => {
            Ok(root.to_owned())
        }
        _ => Err(io::Error::other(
            "Cursor native path does not match its session",
        )),
    }
}

pub(super) fn valid_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, byte)| {
            if [8, 13, 18, 23].contains(&i) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()
            }
        })
}

fn usage_update(update: &Value) -> Option<Value> {
    if update["sessionUpdate"] != "usage_update" {
        return None;
    }
    let used = update["used"].as_u64()?;
    let size = update["size"].as_u64().filter(|&size| size > 0)?;
    Some(json!({"contextUsage":{"tokens":used,"contextWindow":size}}))
}

fn background_description(tool: &Value) -> Option<String> {
    let raw = [
        tool["rawInput"]["toolSummary"].as_str(),
        tool["rawInput"]["Description"].as_str(),
        tool["rawInput"]["description"].as_str(),
        tool["title"].as_str(),
        tool["rawInput"]["CommandLine"].as_str(),
    ]
    .into_iter()
    .flatten()
    .find_map(|s| s.lines().map(str::trim).find(|line| !line.is_empty()))?;
    let trimmed: String = raw.chars().take(120).collect();
    (!trimmed.is_empty()).then_some(trimmed)
}

pub(super) struct Protocol {
    flavor: Flavor,
    home: PathBuf,
    expected: Option<String>,
    opening: Option<u64>,
    load_usage: Option<Value>,
    /// Antigravity's last context size and running token totals for this process.
    usage: Value,
    prompt: Option<Value>,
    /// Only a fresh Antigravity prompt can be replayed. Drop its payload on the first sign of work.
    agy_retry: Option<Value>,
    agy_pending: String,
    compaction: Option<u64>,
    compaction_text: String,
    cancel: Option<u64>,
    restart: Option<(u64, Value)>,
    /// Steering prompts the agent joins to the running turn; each is answered when that turn ends.
    steering: Vec<u64>,
    /// Core's own `session/list` lookups. Their replies name the agent's other chats, so they are never recorded.
    listing: Vec<u64>,
    /// The current prompt got output. A steer's new prompt starts without, so its empty end is still silent (#1721).
    replied: bool,
    /// The current prompt's agent messages and tool calls, so a quota notice counts only when it is all (#2598).
    outputs: u32,
    acknowledgement: Option<(Value, u64)>,
    responses: Vec<Value>,
    closing: bool,
    tools: BTreeMap<String, Value>,
    background: HashSet<String>,
    terminal: Option<Event>,
    message: u64,
    text: String,
    thinking: String,
    /// When this process's last prompt ended; None before any, so a resumed session's replay never opens a turn.
    ended: Option<Instant>,
    wake: Option<Wake>,
}
impl Protocol {
    pub fn new(profile: &HarnessConfig, resume: Option<&Resume>, flavor: Flavor) -> Self {
        Self {
            flavor,
            home: profile.home.clone(),
            expected: resume.map(|saved| saved.id.clone()),
            opening: None,
            load_usage: None,
            usage: Value::Null,
            prompt: None,
            agy_retry: None,
            agy_pending: String::new(),
            compaction: None,
            compaction_text: String::new(),
            cancel: None,
            restart: None,
            steering: Vec::new(),
            listing: Vec::new(),
            replied: false,
            outputs: 0,
            acknowledgement: None,
            responses: Vec::new(),
            closing: false,
            tools: BTreeMap::new(),
            background: HashSet::new(),
            terminal: None,
            message: 0,
            text: String::new(),
            thinking: String::new(),
            ended: None,
            wake: None,
        }
    }
    /// A new command, or a thought or message with text, once a prompt has ended: not a command finishing by itself.
    fn new_work(&self, update: &Value) -> bool {
        let text = update["content"]["text"].as_str().unwrap_or_default();
        self.ended.is_some_and(|at| at.elapsed() >= LEFTOVER)
            && match update["sessionUpdate"].as_str() {
                Some("tool_call") => true,
                Some("agent_thought_chunk") => !text.trim().is_empty(),
                Some("agent_message_chunk") => {
                    !text.trim().is_empty()
                        && !self
                            .flavor
                            .notices
                            .iter()
                            .any(|prefix| text.starts_with(prefix))
                }
                _ => false,
            }
    }
    fn record(&self, kind: &'static str, data: Value) -> Event {
        Event::Record {
            kind,
            data,
            native: None,
        }
    }
    /// A prompt's or `/compact`'s reply has Antigravity's counts for that turn alone. They are saved as a `usage`
    /// reading before the turn ends, so a queued prompt never takes them. `input` counts cache reads, as Codex's does:
    /// agy's `inputTokens` leaves them out.
    fn turn_usage(&mut self, reply: &Value, events: &mut Vec<Event>) {
        let turn = &reply["result"]["usage"];
        let Some(total) = turn["totalTokens"]
            .as_u64()
            .filter(|_| self.flavor.harness == "antigravity")
        else {
            return;
        };
        let count = |key: &str| turn[key].as_u64().unwrap_or(0);
        let last = [
            ("input", count("inputTokens") + count("cachedReadTokens")),
            ("output", count("outputTokens")),
            ("cacheRead", count("cachedReadTokens")),
            ("cacheWrite", count("cachedWriteTokens")),
            ("total", total),
        ];
        for (key, value) in last {
            self.usage["tokens"][key] =
                json!(self.usage["tokens"][key].as_u64().unwrap_or(0) + value);
        }
        self.usage["lastUsage"] = json!({"input":last[0].1,"output":last[1].1,"cacheRead":last[2].1,"cacheWrite":last[3].1,"totalTokens":total});
        events.push(self.record("usage", self.usage.clone()));
    }
    fn usage_event(&mut self, update: &Value, raw: String, state: &mut Progress) -> Vec<Event> {
        let Some(usage) = usage_update(update).filter(|usage| *usage != state.last_usage) else {
            return Vec::new();
        };
        // agy can compact on its own without a separate event. A small dip in usage is normal.
        if state.agy_instructed
            && let Some(previous) = self.usage["contextUsage"]["tokens"].as_u64()
            && let Some(used) = update["used"].as_u64()
            && used < previous.div_ceil(2)
        {
            state.agy_instructed = false;
        }
        state.last_usage = usage.clone();
        self.usage["contextUsage"] = usage["contextUsage"].clone();
        vec![Event::Record {
            kind: "usage",
            data: usage,
            native: Some(raw),
        }]
    }
    fn emit_chunk(
        &mut self,
        text: &str,
        thinking: bool,
        state: &Progress,
        events: &mut Vec<Event>,
    ) {
        if text.is_empty() {
            return;
        }
        let (buffer, item_type, delta) = if thinking {
            (&mut self.thinking, "reasoning", "thinking_delta")
        } else {
            (&mut self.text, "agentMessage", "text_delta")
        };
        let item_id = format!("{}:{}:{}", self.flavor.harness, self.message, item_type);
        let empty = buffer.is_empty();
        buffer.push_str(text);
        if empty {
            events.push(self.record("item_started", json!({"harness":self.flavor.harness,"request_id":state.request,"item_id":item_id,"item_type":item_type})));
        }
        events.push(self.record(delta, json!({"harness":self.flavor.harness,"request_id":state.request,"item_id":item_id,"delta":text})));
    }

    fn flush_agy_prefix(&mut self, state: &Progress, events: &mut Vec<Event>) {
        self.agy_retry = None;
        if !self.agy_pending.is_empty() {
            let pending = std::mem::take(&mut self.agy_pending);
            self.emit_chunk(&pending, false, state, events);
        }
    }

    fn finish_message(&mut self, state: &mut Progress, events: &mut Vec<Event>) {
        for (kind, text) in [
            ("reasoning", std::mem::take(&mut self.thinking)),
            ("agentMessage", std::mem::take(&mut self.text)),
        ] {
            if !text.is_empty() {
                if kind == "agentMessage" {
                    self.outputs += 1;
                    // The turn's latest message is a child's reply, as for the other harnesses.
                    state.last_text.clone_from(&text);
                }
                events.push(self.record("item_completed", json!({"harness":self.flavor.harness,"request_id":state.request,
                    "item_id":format!("{}:{}:{}", self.flavor.harness, self.message, kind),"item_type":kind,"text":text})));
            }
        }
        self.message += 1;
    }
    fn promote_background(&mut self, keep: bool, events: &mut Vec<Event>) {
        let tools = std::mem::take(&mut self.tools);
        if !keep || self.flavor.harness != "antigravity" {
            return;
        }
        let mut promoted = false;
        for (id, tool) in tools {
            let is_cmd = tool["kind"] == "execute" || tool["rawInput"]["CommandLine"].is_string();
            if !is_cmd
                || tool["rawInput"]["IsDaemon"] == true
                || !self.background.insert(id.clone())
            {
                continue;
            }
            let mut payload = json!({"harness":self.flavor.harness,"id":id,"status":"running"});
            if let Some(description) = background_description(&tool) {
                payload["description"] = json!(description);
            }
            events.push(self.record("background_task", payload));
            promoted = true;
        }
        if promoted {
            events.push(Event::Background {
                bash: true,
                tasks: Vec::new(),
                closing: self.closing,
            });
        }
    }
    fn finish_background(&mut self, update: &Value, events: &mut Vec<Event>) {
        let Some(id) = update["toolCallId"]
            .as_str()
            .filter(|id| self.background.contains(*id))
        else {
            return;
        };
        let status = match update["status"].as_str() {
            Some("completed") => "completed",
            Some("cancelled") => "stopped",
            Some("failed") => "failed",
            _ => return,
        };
        self.background.remove(id);
        events.push(self.record(
            "background_task",
            json!({"harness":self.flavor.harness,"id":id,"status":status}),
        ));
        if self.background.is_empty() {
            events.push(Event::Background {
                bash: false,
                tasks: Vec::new(),
                closing: self.closing,
            });
        }
    }
    fn tick_at(&mut self, state: &mut Progress, now: Instant) -> Vec<Event> {
        let Some(wake) = &self.wake else {
            return Vec::new();
        };
        let quiet = now.saturating_duration_since(wake.last);
        if !wake.stopped && (quiet < QUIET || !wake.running.is_empty() && quiet < HELD) {
            return Vec::new();
        }
        let stopped = wake.stopped;
        let status = if stopped { "interrupted" } else { "completed" };
        self.wake = None;
        // What a stopped agent sends as it winds down is that turn's leftover.
        self.ended = Some(now);
        let mut events = Vec::new();
        self.finish_message(state, &mut events);
        self.promote_background(!stopped, &mut events);
        events.extend(state.started());
        events.extend(state.finished(status, None));
        events
    }
}
impl Adapter for Protocol {
    fn validate(&self, method: &str, _: &Value) -> io::Result<()> {
        let wake_active = self.wake.as_ref().is_some_and(|wake| !wake.stopped);
        if method == "cloudroom/compact"
            && (self.prompt.is_some() || self.wake.is_some() || self.compaction.is_some())
        {
            return Err(invalid(&format!(
                "{} is already running a turn or compaction",
                self.flavor.name
            )));
        }
        if method == "session/prompt" && self.compaction.is_some() {
            return Err(invalid(&format!(
                "{} is already compacting",
                self.flavor.name
            )));
        }
        if method == "cloudroom/cancel_compact" && self.compaction.is_none() {
            return Err(invalid(&format!(
                "{} compaction has already ended",
                self.flavor.name
            )));
        }
        if matches!(method, "cloudroom/steer" | "cloudroom/join")
            && ((self.prompt.is_none() && (!wake_active || method == "cloudroom/steer"))
                || self.restart.is_some()
                || self.cancel.is_some())
        {
            return Err(invalid(&format!(
                "{} turn has ended or an interrupt is already pending",
                self.flavor.name
            )));
        }
        if method == "session/cancel"
            && ((self.prompt.is_none() && !wake_active && self.compaction.is_none())
                || self.restart.is_some()
                || self.cancel.is_some())
        {
            return Err(invalid(&format!(
                "{} turn has ended or an interrupt is already pending",
                self.flavor.name
            )));
        }
        Ok(())
    }
    fn encode(
        &mut self,
        id: u64,
        method: &str,
        params: Value,
        request: Option<&str>,
        state: &mut Progress,
    ) -> Value {
        if method == "session/list" {
            self.listing.push(id);
        }
        if matches!(method, "session/new" | "session/load" | "session/resume") {
            self.opening = Some(id);
            // An agent opened by its own key (OpenClaw) answers without a session ID.
            if self.expected.is_none() {
                self.expected = params["sessionId"].as_str().map(str::to_owned);
            }
        }
        if request.is_some() {
            self.prompt = Some(id.into());
            let agy_prompt = self.flavor.harness == "antigravity" && method == "session/prompt";
            self.agy_retry = agy_prompt.then(|| params.clone());
            state.agy_instructed = agy_prompt;
            self.replied = false;
            self.outputs = 0;
            self.tools.clear();
            // Drop any unfinished wake fragments so the replacing prompt starts clean.
            if self.wake.take().is_some() {
                self.text.clear();
                self.thinking.clear();
                self.message += 1;
            }
        }
        if method == "cloudroom/compact" {
            state.agy_instructed = false;
            self.compaction = Some(id);
            self.compaction_text.clear();
            return json!({"jsonrpc":"2.0","id":id,"method":"session/prompt","params":params});
        }
        if method == "cloudroom/cancel_compact" {
            self.compaction = None;
            self.compaction_text.clear();
            if self.ended.is_some() {
                self.ended = Some(Instant::now());
            }
            return json!({"jsonrpc":"2.0","method":"session/cancel","params":params});
        }
        if method == "cloudroom/join" && self.prompt.is_none() && self.wake.take().is_some() {
            // The message becomes the prompt of the turn the agent started itself; its end ends that turn.
            self.prompt = Some(id.into());
            state.auto = false;
            return json!({"jsonrpc":"2.0","id":id,"method":"session/prompt","params":params});
        }
        if method == "cloudroom/join" {
            self.agy_retry = None;
            self.steering.push(id);
            return json!({"jsonrpc":"2.0","id":id,"method":"session/prompt","params":params});
        }
        if method == "cloudroom/steer" {
            self.restart = Some((id, params.clone()));
            return json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":params["sessionId"]}});
        }
        if method == "session/cancel" {
            match &mut self.wake {
                Some(wake) if self.prompt.is_none() => wake.stopped = true,
                _ => self.cancel = Some(id),
            }
            return json!({"jsonrpc":"2.0","method":method,"params":params});
        }
        json!({"jsonrpc":"2.0","id":id,"method":method,"params":params})
    }
    fn receive(
        &mut self,
        value: &Value,
        raw: String,
        state: &mut Progress,
    ) -> io::Result<Vec<Event>> {
        self.responses.clear();
        self.acknowledgement = None;
        if value.get("method").is_none()
            && let Some(at) = value["id"]
                .as_u64()
                .and_then(|id| self.listing.iter().position(|listed| *listed == id))
        {
            self.listing.remove(at);
            return Ok(Vec::new());
        }
        if self.opening.is_some() && value["method"] == "session/update" {
            if self
                .expected
                .as_deref()
                .is_some_and(|id| value["params"]["sessionId"].as_str() == Some(id))
                && let Some(usage) = usage_update(&value["params"]["update"])
            {
                state.last_usage = usage.clone();
                self.usage["contextUsage"] = usage["contextUsage"].clone();
                self.load_usage = Some(usage);
            }
            if !self.flavor.replay {
                return Ok(Vec::new());
            }
        }
        if value.get("method").is_none()
            && let Some(at) = value["id"]
                .as_u64()
                .and_then(|id| self.steering.iter().position(|joined| *joined == id))
        {
            self.steering.remove(at);
        }
        let mut events = Vec::new();
        if value.get("method").is_none()
            && value["id"].as_u64() == self.opening
            && self.opening.is_some()
            && value.get("error").is_none()
        {
            self.opening = None;
            let id = value["result"]["sessionId"]
                .as_str()
                .or(self.expected.as_deref())
                .ok_or_else(|| {
                    io::Error::other(format!("Missing {} session identity", self.flavor.name))
                })?
                .to_owned();
            if !(self.flavor.valid_id)(&id) {
                return Err(io::Error::other(format!(
                    "Invalid {} session identity",
                    self.flavor.name
                )));
            }
            if self
                .expected
                .as_ref()
                .is_some_and(|expected| expected != &id)
            {
                return Err(io::Error::other(format!(
                    "{} native identity changed",
                    self.flavor.name
                )));
            }
            let path = if self.flavor.capture {
                // The Cursor print driver reports where Cursor keeps this chat.
                let path = PathBuf::from(
                    value["result"]["path"]
                        .as_str()
                        .ok_or_else(|| io::Error::other("Missing Cursor chat location"))?,
                );
                chat_root(&self.home, &id, &path)?;
                path
            } else {
                (self.flavor.native_path)(&self.home, &id)
            };
            self.expected = Some(id.clone());
            state.native = Some(id.clone());
            state.native_path = Some(path.clone());
            events.push(self.record("native_identity", json!({"id":id,"path":path})));
            if let Some(usage) = self.load_usage.take() {
                events.push(self.record("usage", usage));
            }
        }
        if value["method"] == "session/update"
            && self.compaction.is_some()
            && value["params"]["sessionId"].as_str() == state.native.as_deref()
        {
            let update = &value["params"]["update"];
            if update["sessionUpdate"] == "agent_message_chunk"
                && let Some(text) = update["content"]["text"].as_str()
            {
                self.compaction_text.push_str(text);
            }
        }
        if value["method"] == "session/update"
            && self.prompt.is_none()
            && self.wake.is_none()
            && self.opening.is_none()
            && self.compaction.is_none()
            && !self.closing
            && value["params"]["sessionId"].as_str() == state.native.as_deref()
            && self.new_work(&value["params"]["update"])
        {
            *state = Progress {
                native: state.native.clone(),
                model: state.model.clone(),
                last_usage: state.last_usage.clone(),
                agy_instructed: state.agy_instructed,
                request: Some(format!("auto_{}", super::claude::uuid()?)),
                auto: true,
                ..Progress::default()
            };
            self.replied = false;
            self.outputs = 0;
            self.wake = Some(Wake {
                last: Instant::now(),
                running: HashSet::new(),
                stopped: false,
            });
        }
        if let Some(wake) = &mut self.wake
            && value["method"] == "session/update"
        {
            let update = &value["params"]["update"];
            if update["sessionUpdate"] != "usage_update" {
                wake.last = Instant::now();
            }
            if let Some(id) = update["toolCallId"].as_str() {
                if matches!(
                    update["status"].as_str(),
                    Some("completed" | "failed" | "cancelled")
                ) {
                    wake.running.remove(id);
                } else if update["sessionUpdate"] == "tool_call" {
                    wake.running.insert(id.into());
                }
            }
        }
        if value["method"] == "session/update"
            && self.opening.is_none()
            && value["params"]["sessionId"].as_str() == state.native.as_deref()
        {
            self.finish_background(&value["params"]["update"], &mut events);
        }
        if value["method"] == "session/update" && (self.prompt.is_some() || self.wake.is_some()) {
            if value["params"]["sessionId"].as_str() != state.native.as_deref() {
                return Err(io::Error::other(format!(
                    "{} event belongs to a different session",
                    self.flavor.name
                )));
            }
            let update = &value["params"]["update"];
            let kind = update["sessionUpdate"].as_str().unwrap_or("");
            if matches!(
                kind,
                "agent_message_chunk" | "agent_thought_chunk" | "tool_call" | "tool_call_update"
            ) {
                self.replied = true;
                events.extend(state.started());
            }
            let text = update["content"]["text"].as_str().unwrap_or_default();
            let notice = kind == "agent_message_chunk"
                && self
                    .flavor
                    .notices
                    .iter()
                    .any(|prefix| text.starts_with(prefix));
            match kind {
                "agent_message_chunk" | "agent_thought_chunk" if !notice => {
                    let thinking = kind == "agent_thought_chunk";
                    // Keep only what is new; a chunk that doesn't continue the message starts the next one.
                    let text = if self.flavor.cumulative_text && !thinking {
                        match text.strip_prefix(self.text.as_str()) {
                            Some(rest) => rest,
                            None => {
                                self.finish_message(state, &mut events);
                                text
                            }
                        }
                    } else {
                        text
                    };
                    // Hold only a possible standalone warning. A quote or explanation streams normally.
                    if !thinking
                        && self.flavor.harness == "antigravity"
                        && self.prompt.is_some()
                        && self.outputs == 0
                        && self.text.is_empty()
                        && self.thinking.is_empty()
                    {
                        self.agy_pending.push_str(text);
                        let pending = self.agy_pending.trim();
                        if !antigravity::RETRIED
                            .iter()
                            .any(|(notice, _)| notice.starts_with(pending))
                        {
                            self.flush_agy_prefix(state, &mut events);
                        }
                    } else {
                        self.flush_agy_prefix(state, &mut events);
                        self.emit_chunk(text, thinking, state, &mut events);
                    }
                }
                "tool_call" | "tool_call_update" => {
                    self.flush_agy_prefix(state, &mut events);
                    if kind == "tool_call" {
                        self.finish_message(state, &mut events);
                        self.outputs += 1;
                    }
                    let id = update["toolCallId"].as_str().ok_or_else(|| {
                        io::Error::other(format!("Missing {} tool identity", self.flavor.name))
                    })?;
                    let stored = self.tools.entry(id.into()).or_insert_with(|| json!({}));
                    if let Some(fields) = update.as_object() {
                        for (key, value) in fields {
                            stored[key] = value.clone();
                        }
                    }
                    let data = json!({"harness":self.flavor.harness,"request_id":state.request,"item_id":id,"tool":stored});
                    let complete = matches!(
                        update["status"].as_str(),
                        Some("completed" | "failed" | "cancelled")
                    );
                    if complete {
                        self.tools.remove(id);
                    }
                    events.push(self.record(
                        if complete {
                            "item_completed"
                        } else if kind == "tool_call" {
                            "item_started"
                        } else {
                            "tool_snapshot"
                        },
                        data,
                    ));
                }
                "usage_update" => return Ok(self.usage_event(update, raw, state)),
                _ => {}
            }
        } else if value["method"] == "session/update"
            && self.opening.is_none()
            && value["params"]["update"]["sessionUpdate"] == "usage_update"
        {
            return Ok(
                if state.native.is_some()
                    && value["params"]["sessionId"].as_str() == state.native.as_deref()
                {
                    self.usage_event(&value["params"]["update"], raw, state)
                } else {
                    Vec::new()
                },
            );
        }
        if value["method"] == "session/request_permission" {
            self.agy_retry = None;
            let option = value["params"]["options"]
                .as_array()
                .and_then(|options| options.iter().find(|option| option["kind"] == "allow_once"))
                .and_then(|option| option["optionId"].as_str());
            let outcome = if self.closing
                || self.wake.as_ref().is_some_and(|wake| wake.stopped)
                || self.cancel.is_some()
                || self.restart.is_some()
                || value["params"]["sessionId"].as_str() != state.native.as_deref()
            {
                json!({"outcome":"cancelled"})
            } else {
                option
                    .map(|id| json!({"outcome":"selected","optionId":id}))
                    .unwrap_or_else(|| json!({"outcome":"cancelled"}))
            };
            self.responses
                .push(json!({"jsonrpc":"2.0","id":value["id"],"result":{"outcome":outcome}}));
        } else if let Some(method) = value["method"]
            .as_str()
            .filter(|_| value.get("id").is_some())
        {
            let result = match method {
                "cursor/ask_question" => {
                    Some(json!({"outcome":{"outcome":"skipped","reason":PLAIN_CHAT}}))
                }
                "cursor/create_plan" => {
                    Some(json!({"outcome":{"outcome":"rejected","reason":PLAIN_CHAT}}))
                }
                "cursor/task" | "cursor/update_todos" | "cursor/generate_image" => Some(json!({})),
                _ => None,
            };
            self.responses.push(match result {
                Some(result) => json!({"jsonrpc":"2.0","id":value["id"],"result":result}),
                None => json!({"jsonrpc":"2.0","id":value["id"],"error":{"code":-32601,"message":"Client operation is unsupported"}}),
            });
        }
        if value.get("method").is_none()
            && self.compaction.is_some()
            && value["id"].as_u64() == self.compaction
        {
            self.compaction = None;
            if self.ended.is_some() {
                self.ended = Some(Instant::now());
            }
            if let Some(id) = self.cancel.take() {
                self.acknowledgement = Some((value["id"].clone(), id));
            }
            self.turn_usage(value, &mut events);
            let text = std::mem::take(&mut self.compaction_text);
            let stop = value["result"]["stopReason"].as_str();
            let status = if value.get("error").is_some() {
                "failed"
            } else if stop == Some("cancelled") {
                "interrupted"
            } else if stop == Some("end_turn")
                && !(self.flavor.harness == "antigravity"
                    && antigravity::compaction_rejected(&text))
                && !(self.flavor.harness == "omp" && omp::compaction_rejected(&text))
            {
                "completed"
            } else {
                "failed"
            };
            events.push(Event::Compacted {
                status: status.into(),
            });
        }
        if value.get("method").is_none()
            && self.prompt.is_some()
            && value.get("id") == self.prompt.as_ref()
        {
            let mut stop = value["result"]["stopReason"].as_str();
            let pending = self.agy_pending.trim();
            let refused = antigravity::RETRIED
                .iter()
                .find(|(notice, _)| *notice == pending);
            if refused.is_some() {
                self.agy_pending.clear();
                // Stop can land between the warning and agy's normal end_turn.
                if self.closing || self.cancel.is_some() {
                    stop = Some("cancelled");
                } else if stop == Some("end_turn")
                    && value.get("error").is_none()
                    && let Some(params) = self.agy_retry.take()
                {
                    // Keep the Cloudroom turn open. A distinct ACP ID rejects a late first response.
                    let id = json!(format!("retry-{}", value["id"]));
                    self.responses.push(
                        json!({"jsonrpc":"2.0","id":id,"method":"session/prompt","params":params}),
                    );
                    self.prompt = Some(id);
                    self.replied = false;
                    self.turn_usage(value, &mut events);
                    return Ok(events);
                }
            }
            self.flush_agy_prefix(state, &mut events);
            self.finish_message(state, &mut events);
            self.turn_usage(value, &mut events);
            if value.get("error").is_none()
                && matches!(stop, Some("cancelled" | "end_turn"))
                && self.restart.is_some()
            {
                let (id, params) = self.restart.take().unwrap();
                self.responses.push(
                    json!({"jsonrpc":"2.0","id":id,"method":"session/prompt","params":params}),
                );
                self.acknowledgement = Some((value["id"].clone(), id));
                self.prompt = Some(id.into());
                self.replied = false;
                self.outputs = 0;
            } else if value.get("error").is_none()
                && stop == Some("end_turn")
                && !self.steering.is_empty()
            {
                // A steer that came in as the turn ended runs as the next turn; this turn waits for it.
                self.prompt = Some(self.steering.remove(0).into());
            } else {
                self.prompt = None;
                self.ended = Some(Instant::now());
                self.steering.clear();
                if let Some(id) = self
                    .cancel
                    .take()
                    .or_else(|| self.restart.take().map(|(id, _)| id))
                {
                    self.acknowledgement = Some((value["id"].clone(), id));
                }
                let silent = stop == Some("end_turn") && !self.replied;
                // Antigravity ends a turn its quota or executor stopped like any other, with the notice as its reply (#2598).
                let agy_notice = self.flavor.harness == "antigravity"
                    && stop == Some("end_turn")
                    && self.outputs == 1;
                let mut notice = agy_notice
                    .then(|| antigravity::quota_error(&state.last_text))
                    .flatten();
                if notice.is_some() {
                    let mut limited = super::plan_limited("antigravity", None);
                    if let Event::Record { data, .. } = &mut limited {
                        data["model_only"] = json!(true);
                    }
                    events.push(limited);
                } else if agy_notice {
                    notice = antigravity::verify_error(&state.last_text);
                } else if let Some((_, error)) = refused
                    && stop == Some("end_turn")
                {
                    notice = Some((*error).to_owned());
                }
                // agy's executor errors end the turn the same way, even after earlier tool calls.
                if notice.is_none()
                    && self.flavor.harness == "antigravity"
                    && stop == Some("end_turn")
                {
                    notice = antigravity::executor_error(&state.last_text);
                }
                if notice.is_none()
                    && self.flavor.harness == "omp"
                    && stop == Some("end_turn")
                    && self.outputs == 1
                {
                    notice = omp::limit_error(&state.last_text);
                }
                let status = match stop {
                    _ if (silent && self.flavor.empty_turn.is_some()) || notice.is_some() => {
                        "failed"
                    }
                    Some("end_turn") => "completed",
                    Some("cancelled") => "interrupted",
                    _ => "failed",
                };
                let error = (self.flavor.explain_stops && status == "failed").then(|| {
                    if silent && let Some(reason) = self.flavor.empty_turn {
                        return reason.to_owned();
                    }
                    if let Some(error) = notice {
                        return error;
                    }
                    match (stop, value["error"]["message"].as_str()) {
                        (Some(stop), _) => format!("{} stopped the turn: {stop}", self.flavor.name),
                        (None, Some(message))
                            if self.flavor.harness == "dsh"
                                && message.contains(
                                    "no API key for provider route \"deepseek-official\"",
                                ) =>
                        {
                            super::dsh::KEY_HINT.to_owned()
                        }
                        (None, Some(message))
                            if matches!(self.flavor.harness, "cursor" | "grok")
                                && cursor_plan_limit(message) =>
                        {
                            // Marks the session stopped by a plan limit, so a new Cursor login continues it (ADR 0117).
                            // Not reported: the website holds loops only at Claude and Codex limits.
                            let mut limited = super::plan_limited(self.flavor.harness, None);
                            if let Event::Record { data, .. } = &mut limited {
                                data["model_only"] = json!(true);
                            }
                            events.push(limited);
                            super::plan_limit_error(self.flavor.name, None, message)
                        }
                        (None, Some("Internal error")) if self.flavor.harness == "hermes" => {
                            let details = &value["error"]["data"]["details"];
                            super::hermes::turn_error(
                                details.as_str().unwrap_or_default(),
                                &state.last_text,
                            )
                        }
                        (None, Some(message)) => (self.flavor.harness == "antigravity")
                            .then(|| antigravity::token_rejected(message))
                            .flatten()
                            .unwrap_or_else(|| {
                                format!("{} failed the turn: {message}", self.flavor.name)
                            }),
                        (None, None) => {
                            format!("{} ended the turn without a reason", self.flavor.name)
                        }
                    }
                });
                if status != "completed" {
                    state.agy_instructed = false;
                }
                self.promote_background(status == "completed", &mut events);
                if let Some(request) = state.request.clone() {
                    events.extend(state.started());
                    state.finished = true;
                    self.terminal = Some(Event::Finished {
                        request,
                        status: status.into(),
                        error,
                        text: state.last_text.clone(),
                    });
                }
            }
        }
        if let Some(Event::Record { native, .. }) = events
            .iter_mut()
            .find(|event| matches!(event, Event::Record { .. }))
        {
            *native = Some(raw);
        } else {
            events.insert(
                0,
                Event::Record {
                    kind: "native_event",
                    data: json!({"harness":self.flavor.harness,"request_id":state.request}),
                    native: Some(raw),
                },
            );
        }
        Ok(events)
    }
    fn response(&self, value: &Value) -> Option<(u64, io::Result<Value>)> {
        if value.get("method").is_some() {
            return None;
        }
        let id = self
            .acknowledgement
            .as_ref()
            .filter(|(source, _)| source == &value["id"])
            .map(|(_, id)| *id)
            .or_else(|| value["id"].as_u64())?;
        Some((
            id,
            if let Some(error) = value.get("error") {
                // ACP's Python SDK puts the agent's own words in `data.details`; `message` is just "Internal error".
                let details = error["data"]["details"]
                    .as_str()
                    .or_else(|| error["data"].as_str())
                    .map(str::trim)
                    .filter(|details| !details.is_empty())
                    .map(|details| format!(": {details}"))
                    .unwrap_or_default();
                Err(invalid(&format!(
                    "{} rejected the operation (code {}): {}{details}",
                    self.flavor.name,
                    error["code"],
                    error["message"]
                        .as_str()
                        .unwrap_or("no error message returned")
                )))
            } else {
                Ok(value["result"].clone())
            },
        ))
    }
    fn respond(&self, _: &Value) -> Vec<Value> {
        self.responses.clone()
    }
    fn tick(&mut self, state: &mut Progress) -> Vec<Event> {
        self.tick_at(state, Instant::now())
    }
    fn capture(&mut self) -> io::Result<Vec<Event>> {
        Ok(self.terminal.take().into_iter().collect())
    }
    fn capture_pending(&self) -> bool {
        self.terminal.is_some()
    }
    fn close(&mut self) -> Vec<Value> {
        self.closing = true;
        self.restart = None;
        if self.prompt.is_some() || self.compaction.is_some() {
            vec![
                json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":self.expected}}),
            ]
        } else {
            vec![]
        }
    }
    fn closed(&mut self, _: &Value) -> bool {
        self.closing && self.prompt.is_none() && self.compaction.is_none()
    }
    fn ignores_non_json_stdout(&self) -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::{CURSOR, HELD, LEFTOVER, Protocol, QUIET, Resume};
    use crate::runtime::{Adapter, Event, Progress, antigravity};
    use serde_json::{Value, json};
    use std::time::{Duration, Instant};

    const SESSION_ID: &str = "00000000-0000-4000-8000-000000000000";

    fn update_frame(session: &str, update: Value) -> Value {
        json!({"method":"session/update","params":{"sessionId":session,"update":update}})
    }

    fn open_session(flavor: super::Flavor) -> (Protocol, Progress) {
        let home = crate::config::HarnessConfig {
            binary: "agy".into(),
            home: "/nonexistent".into(),
            model: "default".into(),
            provider: None,
        };
        let mut acp = Protocol::new(&home, None, flavor);
        let mut state = Progress::default();
        acp.encode(1, "session/new", json!({}), None, &mut state);
        let opened = json!({"id":1,"result":{"sessionId":SESSION_ID,"path":format!("/nonexistent/chats/{}/{SESSION_ID}/meta.json", "0".repeat(32))}});
        acp.receive(&opened, opened.to_string(), &mut state)
            .unwrap();
        (acp, state)
    }

    fn run_first_prompt(acp: &mut Protocol, state: &mut Progress) {
        *state = Progress {
            native: state.native.clone(),
            request: Some("r1".into()),
            ..Progress::default()
        };
        acp.encode(2, "session/prompt", json!({}), Some("r1"), state);
        let done = json!({"id":2,"result":{"stopReason":"end_turn"}});
        acp.receive(&done, done.to_string(), state).unwrap();
        let _ = acp.capture().unwrap();
    }

    fn open_wake(acp: &mut Protocol, state: &mut Progress, text: &str) -> Vec<Event> {
        acp.ended = Some(Instant::now() - LEFTOVER - Duration::from_secs(1));
        let frame = update_frame(
            SESSION_ID,
            json!({"sessionUpdate":"agent_message_chunk","content":{"text":text}}),
        );
        acp.receive(&frame, frame.to_string(), state).unwrap()
    }

    #[test]
    fn usage_updates_stream_deduped_across_resume_turn_and_idle() {
        let id = SESSION_ID;
        let home = crate::config::HarnessConfig {
            binary: "agy".into(),
            home: "/nonexistent".into(),
            model: "default".into(),
            provider: None,
        };
        let resume = Resume {
            id: id.into(),
            path: home.home.join("conversations").join(format!("{id}.db")),
            cursor: Value::Null,
            model: None,
            provider: None,
            reasoning: None,
        };
        let mut acp = Protocol::new(&home, Some(&resume), antigravity::AGY);
        let mut state = Progress::default();

        // Resume: load-time usage_update lands right after native_identity.
        acp.encode(
            1,
            "session/resume",
            json!({"sessionId":id}),
            None,
            &mut state,
        );
        let load = update_frame(
            id,
            json!({"sessionUpdate":"usage_update","used":42,"size":1000}),
        );
        assert!(
            acp.receive(&load, load.to_string(), &mut state)
                .unwrap()
                .is_empty()
        );
        let opened = json!({"id":1,"result":{"sessionId":id}});
        let events = acp
            .receive(&opened, opened.to_string(), &mut state)
            .unwrap();
        assert_eq!(events.len(), 2);
        // Kept past the prompt's Progress reset, so a turn's counts still have the resumed context size.
        assert_eq!(acp.usage["contextUsage"]["tokens"], 42);
        assert!(matches!(
            &events[0],
            Event::Record {
                kind: "native_identity",
                ..
            }
        ));
        assert!(matches!(
            &events[1],
            Event::Record { kind: "usage", data, .. }
                if *data == json!({"contextUsage":{"tokens":42,"contextWindow":1000}})
        ));

        // Idle duplicate is dropped; changed idle value emits one usage record.
        assert!(
            acp.receive(&load, load.to_string(), &mut state)
                .unwrap()
                .is_empty()
        );
        let idle = update_frame(
            id,
            json!({"sessionUpdate":"usage_update","used":50,"size":1000}),
        );
        let events = acp.receive(&idle, idle.to_string(), &mut state).unwrap();
        assert_eq!(events.len(), 1);
        assert!(matches!(
            &events[0],
            Event::Record { kind: "usage", data, native: Some(_) }
                if *data == json!({"contextUsage":{"tokens":50,"contextWindow":1000}})
        ));

        // Mid-turn: changed emits one usage record without marking started, duplicate & invalid drop.
        state.request = Some("r1".into());
        acp.encode(2, "session/prompt", json!({}), Some("r1"), &mut state);
        let turn = update_frame(
            id,
            json!({"sessionUpdate":"usage_update","used":80,"size":1000}),
        );
        let events = acp.receive(&turn, turn.to_string(), &mut state).unwrap();
        assert_eq!(events.len(), 1);
        assert!(!state.started);
        assert!(matches!(
            &events[0],
            Event::Record { kind: "usage", data, .. }
                if *data == json!({"contextUsage":{"tokens":80,"contextWindow":1000}})
        ));
        assert!(
            acp.receive(&turn, turn.to_string(), &mut state)
                .unwrap()
                .is_empty()
        );
        for bad in [
            json!({"sessionUpdate":"usage_update","used":90,"size":0}),
            json!({"sessionUpdate":"usage_update","used":-1,"size":1000}),
        ] {
            let frame = update_frame(id, bad);
            assert!(
                acp.receive(&frame, frame.to_string(), &mut state)
                    .unwrap()
                    .is_empty()
            );
        }
        assert_eq!(
            state.last_usage,
            json!({"contextUsage":{"tokens":80,"contextWindow":1000}})
        );

        // agy 1.5.12's turn result carries that turn's tokens. Each reply saves its own reading before the turn ends
        // (a queued prompt can't take it), totals add up across Core's per-prompt Progress reset with no new
        // usage_update, input counts cache reads as Codex's does, and a `/compact` without usage saves nothing.
        let turn = |input: u64, cached: u64| json!({"inputTokens":input,"outputTokens":35,"cachedReadTokens":cached,"thoughtTokens":5,"totalTokens":input+cached+35});
        let mut readings = Vec::new();
        for (prompt, result) in [
            (2, json!({"stopReason":"end_turn","usage":turn(1000, 200)})),
            (3, json!({"stopReason":"end_turn","usage":turn(0, 500)})),
            (4, json!({"stopReason":"end_turn"})),
        ] {
            if prompt == 4 {
                acp.encode(4, "cloudroom/compact", json!({}), None, &mut state);
            } else if prompt > 2 {
                state = Progress {
                    native: state.native.clone(),
                    request: Some("r2".into()),
                    ..Progress::default()
                };
                acp.encode(prompt, "session/prompt", json!({}), Some("r2"), &mut state);
            }
            let done = json!({"id":prompt,"result":result});
            let events = acp.receive(&done, done.to_string(), &mut state).unwrap();
            readings.extend(events.into_iter().filter_map(|event| match event {
                Event::Record {
                    kind: "usage",
                    data,
                    ..
                } => Some(data),
                _ => None,
            }));
        }
        assert_eq!(
            readings,
            [
                json!({"contextUsage":{"tokens":80,"contextWindow":1000},
                    "tokens":{"input":1200,"output":35,"cacheRead":200,"cacheWrite":0,"total":1235},
                    "lastUsage":{"input":1200,"output":35,"cacheRead":200,"cacheWrite":0,"totalTokens":1235}}),
                json!({"contextUsage":{"tokens":80,"contextWindow":1000},
                    "tokens":{"input":1700,"output":70,"cacheRead":700,"cacheWrite":0,"total":1770},
                    "lastUsage":{"input":500,"output":35,"cacheRead":500,"cacheWrite":0,"totalTokens":535}}),
            ]
        );
    }

    #[test]
    fn wake_opens_after_leftover_and_expires_on_quiet_or_held() {
        let (mut acp, mut state) = open_session(antigravity::AGY);

        // Before any prompt has finished, stray output never opens a wake.
        let chunk = update_frame(
            SESSION_ID,
            json!({"sessionUpdate":"agent_message_chunk","content":{"text":"replay"}}),
        );
        acp.receive(&chunk, chunk.to_string(), &mut state).unwrap();
        assert!(acp.wake.is_none());

        run_first_prompt(&mut acp, &mut state);

        // Output inside the 2 s leftover window is ignored.
        acp.receive(&chunk, chunk.to_string(), &mut state).unwrap();
        assert!(acp.wake.is_none());

        // After 2 s, a lone tool_call_update or blank thought does not open a wake.
        acp.ended = Some(Instant::now() - LEFTOVER - Duration::from_secs(1));
        for ignored in [
            json!({"sessionUpdate":"tool_call_update","toolCallId":"bg1","status":"completed"}),
            json!({"sessionUpdate":"agent_thought_chunk","content":{"text":"   "}}),
        ] {
            let frame = update_frame(SESSION_ID, ignored);
            acp.receive(&frame, frame.to_string(), &mut state).unwrap();
            assert!(acp.wake.is_none());
        }

        // Real post-turn work opens an auto turn.
        let events = open_wake(&mut acp, &mut state, "Tests passed.");
        assert!(state.auto);
        assert!(
            state
                .request
                .as_deref()
                .is_some_and(|r| r.starts_with("auto_"))
        );
        assert!(
            events
                .iter()
                .any(|e| matches!(e, Event::Started { auto: true, .. }))
        );
        assert!(acp.validate("cloudroom/compact", &json!({})).is_err());

        // Quiet < 30 s stays open; >= 30 s finishes completed with flushed text.
        let last = acp.wake.as_ref().unwrap().last;
        assert!(
            acp.tick_at(&mut state, last + QUIET - Duration::from_secs(1))
                .is_empty()
        );
        let ended = acp.tick_at(&mut state, last + QUIET);
        assert!(acp.wake.is_none());
        assert!(ended.iter().any(|e| matches!(
            e,
            Event::Finished { status, text, .. } if status == "completed" && text == "Tests passed."
        )));

        // A running tool holds a wake past 30 s, until 10 min (HELD).
        let _ = open_wake(&mut acp, &mut state, "Running");
        let tool = update_frame(
            SESSION_ID,
            json!({"sessionUpdate":"tool_call","toolCallId":"cmd1","status":"in_progress"}),
        );
        acp.receive(&tool, tool.to_string(), &mut state).unwrap();
        let last = acp.wake.as_ref().unwrap().last;
        assert!(acp.tick_at(&mut state, last + QUIET).is_empty());
        let ended = acp.tick_at(&mut state, last + HELD);
        assert!(acp.wake.is_none());
        assert!(ended.iter().any(|e| matches!(
            e,
            Event::Finished { status, .. } if status == "completed"
        )));
    }

    #[test]
    fn wake_stop_blocks_steer_and_finishes_interrupted_on_tick() {
        let (mut acp, mut state) = open_session(antigravity::AGY);
        run_first_prompt(&mut acp, &mut state);
        let _ = open_wake(&mut acp, &mut state, "Working");

        assert!(acp.validate("session/cancel", &json!({})).is_ok());
        acp.encode(
            3,
            "session/cancel",
            json!({"sessionId":SESSION_ID}),
            None,
            &mut state,
        );
        assert!(acp.wake.as_ref().is_some_and(|w| w.stopped));

        // Before the 250 ms tick runs, neither steer nor a second stop can undo the stop.
        assert!(acp.validate("cloudroom/join", &json!({})).is_err());
        assert!(acp.validate("cloudroom/steer", &json!({})).is_err());
        assert!(acp.validate("session/cancel", &json!({})).is_err());

        // Permission requests while stopping are cancelled.
        let perm = json!({"id":9,"method":"session/request_permission","params":{"sessionId":SESSION_ID,"options":[{"kind":"allow_once","optionId":"ok"}]}});
        acp.receive(&perm, perm.to_string(), &mut state).unwrap();
        assert_eq!(
            acp.respond(&perm)[0]["result"]["outcome"]["outcome"],
            "cancelled"
        );

        let ended = acp.tick(&mut state);
        assert!(acp.wake.is_none());
        assert!(ended.iter().any(|e| matches!(
            e,
            Event::Finished { status, .. } if status == "interrupted"
        )));
    }

    #[test]
    fn wake_steer_clears_auto_for_stop_and_second_steer() {
        // Antigravity: steer promotes wake, clears state.auto, then Stop cancels cleanly.
        let (mut acp, mut state) = open_session(antigravity::AGY);
        run_first_prompt(&mut acp, &mut state);
        let _ = open_wake(&mut acp, &mut state, "Working");
        assert!(state.auto);
        assert!(acp.validate("cloudroom/steer", &json!({})).is_err());
        assert!(acp.validate("cloudroom/join", &json!({})).is_ok());

        let frame = acp.encode(
            3,
            "cloudroom/join",
            json!({"sessionId":SESSION_ID,"prompt":[{"type":"text","text":"change plan"}]}),
            None,
            &mut state,
        );
        assert_eq!(frame["method"], "session/prompt");
        assert!(!state.auto);
        assert!(acp.wake.is_none());
        assert_eq!(acp.prompt, Some(json!(3)));
        assert!(acp.tick(&mut state).is_empty());

        // Second steer joins the now-normal prompt.
        assert!(acp.validate("cloudroom/join", &json!({})).is_ok());
        acp.encode(
            4,
            "cloudroom/join",
            json!({"sessionId":SESSION_ID,"prompt":[{"type":"text","text":"also check docs"}]}),
            None,
            &mut state,
        );
        assert_eq!(acp.steering, vec![4]);
        let end_first = json!({"id":3,"result":{"stopReason":"end_turn"}});
        acp.receive(&end_first, end_first.to_string(), &mut state)
            .unwrap();
        assert_eq!(acp.prompt, Some(json!(4)));
        assert!(!state.finished);

        // Stop now uses normal prompt cancel and acknowledges when prompt 4 finishes cancelled.
        assert!(acp.validate("session/cancel", &json!({})).is_ok());
        acp.encode(
            5,
            "session/cancel",
            json!({"sessionId":SESSION_ID}),
            None,
            &mut state,
        );
        assert_eq!(acp.cancel, Some(5));
        let cancelled = json!({"id":4,"result":{"stopReason":"cancelled"}});
        acp.receive(&cancelled, cancelled.to_string(), &mut state)
            .unwrap();
        assert_eq!(acp.response(&cancelled).map(|(id, _)| id), Some(5));
        let finished = acp.capture().unwrap();
        assert!(finished.iter().any(|e| matches!(
            e,
            Event::Finished { status, .. } if status == "interrupted"
        )));

        // Non-Antigravity ACP (Cursor): after first join clears auto, second steer can use cloudroom/steer.
        let (mut acp, mut state) = open_session(CURSOR);
        run_first_prompt(&mut acp, &mut state);
        let _ = open_wake(&mut acp, &mut state, "Working");
        acp.encode(
            3,
            "cloudroom/join",
            json!({"sessionId":SESSION_ID,"prompt":[{"type":"text","text":"first"}]}),
            None,
            &mut state,
        );
        assert!(!state.auto);
        assert!(acp.validate("cloudroom/steer", &json!({})).is_ok());
        let cancel = acp.encode(
            4,
            "cloudroom/steer",
            json!({"sessionId":SESSION_ID,"prompt":[{"type":"text","text":"second"}]}),
            None,
            &mut state,
        );
        assert_eq!(cancel["method"], "session/cancel");
    }

    #[test]
    fn prompt_replacing_wake_drops_buffered_text_and_thinking() {
        let (mut acp, mut state) = open_session(antigravity::AGY);
        run_first_prompt(&mut acp, &mut state);

        // Open wake and buffer partial thinking + text.
        acp.ended = Some(Instant::now() - LEFTOVER - Duration::from_secs(1));
        let thought = update_frame(
            SESSION_ID,
            json!({"sessionUpdate":"agent_thought_chunk","content":{"text":"stale thought"}}),
        );
        acp.receive(&thought, thought.to_string(), &mut state)
            .unwrap();
        let wake_text = update_frame(
            SESSION_ID,
            json!({"sessionUpdate":"agent_message_chunk","content":{"text":"stale text"}}),
        );
        let wake_events = acp
            .receive(&wake_text, wake_text.to_string(), &mut state)
            .unwrap();
        let wake_item = wake_events.iter().find_map(|e| match e {
            Event::Record {
                kind: "item_started",
                data,
                ..
            } => data["item_id"].as_str().map(str::to_owned),
            _ => None,
        });
        assert!(wake_item.is_some());

        // A new user prompt races in and replaces the auto turn, as process.rs does.
        state = Progress {
            native: state.native.clone(),
            request: Some("r2".into()),
            ..Progress::default()
        };
        acp.encode(3, "session/prompt", json!({}), Some("r2"), &mut state);
        assert!(acp.wake.is_none());

        let reply = update_frame(
            SESSION_ID,
            json!({"sessionUpdate":"agent_message_chunk","content":{"text":"fresh reply"}}),
        );
        let reply_events = acp.receive(&reply, reply.to_string(), &mut state).unwrap();
        let new_item = reply_events.iter().find_map(|e| match e {
            Event::Record {
                kind: "item_started",
                data,
                ..
            } => data["item_id"].as_str().map(str::to_owned),
            _ => None,
        });
        assert!(new_item.is_some());
        assert_ne!(new_item, wake_item);

        let done = json!({"id":3,"result":{"stopReason":"end_turn"}});
        let end_events = acp.receive(&done, done.to_string(), &mut state).unwrap();
        assert!(!end_events.iter().any(|e| matches!(
            e,
            Event::Record { kind: "item_completed", data, .. } if data["item_type"] == "reasoning"
        )));
        assert!(end_events.iter().any(|e| matches!(
            e,
            Event::Record { kind: "item_completed", data, .. }
                if data["item_type"] == "agentMessage" && data["text"] == "fresh reply"
        )));
        let finished = acp.capture().unwrap();
        assert!(finished.iter().any(|e| matches!(
            e,
            Event::Finished { request, status, text, .. }
                if request == "r2" && status == "completed" && text == "fresh reply"
        )));
    }
}
