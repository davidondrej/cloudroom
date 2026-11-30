use super::{Adapter, Event, Handle, Kind, Progress, Resume, command as child_command};
use crate::config::{Config, HarnessConfig};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::{self, Read},
    path::{Path, PathBuf},
};
use tokio::process::Command;

const PLAIN_CHAT: &str = "Ask the user questions in plain chat. Do not use structured question or plan-approval tools. Never infer the user's answer or approval.";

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

/// Cursor's own words when the account's usage is used up (its PRO_USER_USAGE_LIMIT-style errors). Not its short
/// capacity limits, which retry on their own.
fn cursor_plan_limit(message: &str) -> bool {
    // Error codes like PRO_USER_USAGE_LIMIT read as words.
    let text = message.to_ascii_lowercase().replace('_', " ");
    [
        "usage limit",
        "hit your limit",
        "out of usage",
        "weekly usage",
        "weekly pool",
    ]
    .iter()
    .any(|words| text.contains(words))
}

pub(crate) fn capabilities(kind: Kind) -> Value {
    // Agent Zero can't take a prompt right after a cancel, so its follow-ups queue instead of steering.
    json!({"resume":true,"interrupt":true,"system_notice":false,"interactive_dialogs":false,
        "steer":kind != Kind::AgentZero,"compact":kind == Kind::Antigravity,"rewind":false,"attachments":true,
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
        "session/load"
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
    if init["protocolVersion"] != 1 || init["agentCapabilities"]["loadSession"] != true {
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
    let inline = if handle.kind == Kind::Antigravity {
        images(handle, input).await?
    } else {
        Vec::new()
    };
    prompt(handle, request, input, false, inline).await
}

/// Cloudroom's rules for the agent: plain-chat questions and the Cloudroom system prompt.
pub(super) fn instructions(handle: &Handle) -> String {
    let rules = match &handle.system_prompt {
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
    if handle.kind == Kind::Antigravity {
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
    handle
        .process
        .control(
            "session/cancel",
            json!({"sessionId":handle.native()?}),
            state
                .request
                .as_deref()
                .ok_or_else(|| invalid("No active ACP turn"))?,
        )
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

pub(super) struct Protocol {
    flavor: Flavor,
    home: PathBuf,
    expected: Option<String>,
    opening: Option<u64>,
    load_usage: Option<Value>,
    prompt: Option<u64>,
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
    terminal: Option<Event>,
    message: u64,
    text: String,
    thinking: String,
}
impl Protocol {
    pub fn new(profile: &HarnessConfig, resume: Option<&Resume>, flavor: Flavor) -> Self {
        Self {
            flavor,
            home: profile.home.clone(),
            expected: resume.map(|saved| saved.id.clone()),
            opening: None,
            load_usage: None,
            prompt: None,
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
            terminal: None,
            message: 0,
            text: String::new(),
            thinking: String::new(),
        }
    }
    fn record(&self, kind: &'static str, data: Value) -> Event {
        Event::Record {
            kind,
            data,
            native: None,
        }
    }
    fn usage_event(&self, update: &Value, raw: String, state: &mut Progress) -> Vec<Event> {
        let Some(usage) = usage_update(update).filter(|usage| *usage != state.last_usage) else {
            return Vec::new();
        };
        state.last_usage = usage.clone();
        vec![Event::Record {
            kind: "usage",
            data: usage,
            native: Some(raw),
        }]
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
}
impl Adapter for Protocol {
    fn validate(&self, method: &str, _: &Value) -> io::Result<()> {
        if method == "cloudroom/compact" && (self.prompt.is_some() || self.compaction.is_some()) {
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
            && (self.prompt.is_none() || self.restart.is_some() || self.cancel.is_some())
        {
            return Err(invalid(&format!(
                "{} turn has ended or an interrupt is already pending",
                self.flavor.name
            )));
        }
        if method == "session/cancel"
            && ((self.prompt.is_none() && self.compaction.is_none())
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
    fn encode(&mut self, id: u64, method: &str, params: Value, request: Option<&str>) -> Value {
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
            self.prompt = Some(id);
            self.replied = false;
            self.outputs = 0;
        }
        if method == "cloudroom/compact" {
            self.compaction = Some(id);
            self.compaction_text.clear();
            return json!({"jsonrpc":"2.0","id":id,"method":"session/prompt","params":params});
        }
        if method == "cloudroom/cancel_compact" {
            self.compaction = None;
            self.compaction_text.clear();
            return json!({"jsonrpc":"2.0","method":"session/cancel","params":params});
        }
        if method == "cloudroom/join" {
            self.steering.push(id);
            return json!({"jsonrpc":"2.0","id":id,"method":"session/prompt","params":params});
        }
        if method == "cloudroom/steer" {
            self.restart = Some((id, params.clone()));
            return json!({"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":params["sessionId"]}});
        }
        if method == "session/cancel" {
            self.cancel = Some(id);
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
        if value["method"] == "session/update" && self.prompt.is_some() {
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
                    if !text.is_empty() {
                        let item_type = if thinking {
                            "reasoning"
                        } else {
                            "agentMessage"
                        };
                        let item_id =
                            format!("{}:{}:{}", self.flavor.harness, self.message, item_type);
                        let empty = if thinking {
                            self.thinking.is_empty()
                        } else {
                            self.text.is_empty()
                        };
                        if empty {
                            events.push(self.record("item_started", json!({"harness":self.flavor.harness,"request_id":state.request,"item_id":item_id,"item_type":item_type})));
                        }
                        if thinking {
                            self.thinking.push_str(text);
                        } else {
                            self.text.push_str(text);
                        }
                        events.push(self.record(if thinking { "thinking_delta" } else { "text_delta" }, json!({"harness":self.flavor.harness,"request_id":state.request,"item_id":item_id,"delta":text})));
                    }
                }
                "tool_call" | "tool_call_update" => {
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
            let option = value["params"]["options"]
                .as_array()
                .and_then(|options| options.iter().find(|option| option["kind"] == "allow_once"))
                .and_then(|option| option["optionId"].as_str());
            let outcome = if self.closing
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
            if let Some(id) = self.cancel.take() {
                self.acknowledgement = Some((value["id"].clone(), id));
            }
            let text = std::mem::take(&mut self.compaction_text);
            let stop = value["result"]["stopReason"].as_str();
            let status = if value.get("error").is_some() {
                "failed"
            } else if stop == Some("cancelled") {
                "interrupted"
            } else if stop == Some("end_turn")
                && !(self.flavor.harness == "antigravity"
                    && super::antigravity::compaction_rejected(&text))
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
            && value["id"].as_u64() == self.prompt
        {
            self.finish_message(state, &mut events);
            let stop = value["result"]["stopReason"].as_str();
            if value.get("error").is_none()
                && matches!(stop, Some("cancelled" | "end_turn"))
                && self.restart.is_some()
            {
                let (id, params) = self.restart.take().unwrap();
                self.responses.push(
                    json!({"jsonrpc":"2.0","id":id,"method":"session/prompt","params":params}),
                );
                self.acknowledgement = Some((value["id"].clone(), id));
                self.prompt = Some(id);
                self.replied = false;
                self.outputs = 0;
            } else if value.get("error").is_none()
                && stop == Some("end_turn")
                && !self.steering.is_empty()
            {
                // A steer that came in as the turn ended runs as the next turn; this turn waits for it.
                self.prompt = Some(self.steering.remove(0));
            } else {
                self.prompt = None;
                self.steering.clear();
                if let Some(id) = self
                    .cancel
                    .take()
                    .or_else(|| self.restart.take().map(|(id, _)| id))
                {
                    self.acknowledgement = Some((value["id"].clone(), id));
                }
                let silent = stop == Some("end_turn") && !self.replied;
                // Antigravity ends a turn its quota stopped like any other, with the notice as its reply (#2598).
                let quota = (self.flavor.harness == "antigravity"
                    && stop == Some("end_turn")
                    && self.outputs == 1)
                    .then(|| super::antigravity::quota_error(&state.last_text))
                    .flatten();
                let status = match stop {
                    _ if (silent && self.flavor.empty_turn.is_some()) || quota.is_some() => {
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
                    if let Some(error) = quota {
                        return error;
                    }
                    match (stop, value["error"]["message"].as_str()) {
                        (Some(stop), _) => format!("{} stopped the turn: {stop}", self.flavor.name),
                        (None, Some(message))
                            if self.flavor.harness == "cursor" && cursor_plan_limit(message) =>
                        {
                            // Marks the session stopped by a plan limit, so a new Cursor login continues it (ADR 0117).
                            // Not reported: the website holds loops only at Claude and Codex limits.
                            let mut limited = super::plan_limited("cursor", None);
                            if let Event::Record { data, .. } = &mut limited {
                                data["model_only"] = json!(true);
                            }
                            events.push(limited);
                            super::plan_limit_error("Cursor", None, message)
                        }
                        (None, Some(message)) => {
                            format!("{} failed the turn: {message}", self.flavor.name)
                        }
                        (None, None) => {
                            format!("{} ended the turn without a reason", self.flavor.name)
                        }
                    }
                });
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
}

#[cfg(test)]
mod tests {
    use super::{Protocol, Resume};
    use crate::runtime::{Adapter, Event, Progress, antigravity};
    use serde_json::{Value, json};

    fn usage_frame(session: &str, update: Value) -> Value {
        json!({"method":"session/update","params":{"sessionId":session,"update":update}})
    }

    #[test]
    fn usage_updates_stream_deduped_across_resume_turn_and_idle() {
        let id = "00000000-0000-4000-8000-000000000000";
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
        acp.encode(1, "session/resume", json!({"sessionId":id}), None);
        let load = usage_frame(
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
        let idle = usage_frame(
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
        acp.encode(2, "session/prompt", json!({}), Some("r1"));
        let turn = usage_frame(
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
            let frame = usage_frame(id, bad);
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
    }
}
