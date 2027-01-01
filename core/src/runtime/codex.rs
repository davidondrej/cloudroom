use super::{
    Adapter, Event, Handle, Progress, Resume, command as child_command, process::MAX_LINE,
};
use crate::config::{Config, HarnessConfig};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs::File,
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::process::Command;

pub(super) fn command(config: &Config, profile: &HarnessConfig) -> Command {
    let mut command = child_command(&profile.binary, config);
    command
        .env("CODEX_HOME", &profile.home)
        .args(["app-server", "--listen", "stdio://"]);
    command
}

/// Fingerprint of the Codex account (ChatGPT workspace and user, or API key). `codex app-server` reloads a refreshed login on
/// its own but skips another account's, so only an account switch restarts an idle agent (#4068). A missing or
/// unreadable login is unknown (`None`), never a switch: a file briefly gone mid-write restarts nothing.
pub(super) fn login(config: &Config) -> Option<u64> {
    use std::hash::{DefaultHasher, Hash, Hasher};
    use std::os::unix::fs::OpenOptionsExt;
    // The agent owns this file and Core reads it under the session lock: never wait on a FIFO or read a device or
    // a huge file.
    #[cfg(target_os = "macos")]
    const NONBLOCK: i32 = 0x4;
    #[cfg(not(target_os = "macos"))]
    const NONBLOCK: i32 = 0x800;
    let home = &config.harnesses.get(&super::Kind::Codex)?.home;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(NONBLOCK)
        .open(home.join("auth.json"))
        .ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(65_537).read_to_end(&mut bytes).ok()?;
    let auth: Value = serde_json::from_slice(&bytes).ok()?;
    let known = |value: &Value| value.as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    let account = (
        known(&auth["tokens"]["account_id"]),
        known(&auth["OPENAI_API_KEY"]),
    );
    if account == (None, None) {
        return None;
    }
    let mut hasher = DefaultHasher::new();
    account.hash(&mut hasher);
    // Every seat of a ChatGPT Business workspace shares its `account_id`: only who signed in tells them apart (#4109).
    user(&auth["tokens"]["id_token"]).hash(&mut hasher);
    Some(hasher.finish())
}

/// Match the website's order of preference for identifying a seat, including email-only logins.
fn user(id_token: &Value) -> Option<String> {
    let payload = id_token.as_str()?.split('.').nth(1)?;
    let claims: Value = serde_json::from_slice(&crate::fs::unbase64(payload)).ok()?;
    let auth = &claims["https://api.openai.com/auth"];
    let id = [&auth["chatgpt_user_id"], &auth["user_id"], &claims["sub"]]
        .into_iter()
        .find_map(|value| value.as_str().filter(|s| !s.is_empty()));
    if let Some(id) = id {
        return Some(id.to_owned());
    }
    let profile = &claims["https://api.openai.com/profile"];
    [&claims["email"], &profile["email"]]
        .into_iter()
        .find_map(|value| value.as_str().map(str::trim).filter(|s| !s.is_empty()))
        .map(str::to_lowercase)
}

pub(super) async fn initialize(handle: &Handle) -> io::Result<()> {
    handle.call("initialize",json!({"clientInfo":{"name":"cloudroom","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true}})).await?;
    handle.process.notify("initialized").await
}

pub(super) async fn models(handle: &Handle) -> io::Result<Vec<super::Model>> {
    initialize(handle).await?;
    let mut models = Vec::new();
    let mut cursor = Value::Null;
    loop {
        let page = handle
            .call("model/list", json!({"includeHidden":true,"cursor":cursor}))
            .await?;
        let entries = page["data"]
            .as_array()
            .ok_or_else(|| io::Error::other("missing model catalog"))?;
        for entry in entries {
            let model = entry["model"]
                .as_str()
                .ok_or_else(|| io::Error::other("missing model name"))?;
            let levels = entry["supportedReasoningEfforts"]
                .as_array()
                .ok_or_else(|| io::Error::other("missing reasoning levels"))?;
            let reasoning_levels = levels
                .iter()
                .map(|level| {
                    level["reasoningEffort"]
                        .as_str()
                        .map(str::to_owned)
                        .ok_or_else(|| io::Error::other("invalid reasoning level"))
                })
                .collect::<io::Result<Vec<_>>>()?;
            // Codex calls Fast "priority".
            let service_tiers = entry["serviceTiers"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|tier| match tier["id"].as_str()? {
                    "priority" => Some("fast".to_owned()),
                    "ultrafast" => Some("ultrafast".to_owned()),
                    _ => None,
                })
                .collect();
            models.push(super::Model {
                model: model.into(),
                name: entry["displayName"].as_str().map(str::to_owned),
                reasoning_levels,
                service_tiers,
                hidden: entry["hidden"] == true,
            });
        }
        let next = page["nextCursor"].clone();
        if next.is_null() {
            return Ok(models);
        }
        if !next.is_string() || next == cursor {
            return Err(io::Error::other("invalid model cursor"));
        }
        cursor = next;
    }
}

/// The signed-in ChatGPT account can't use the picked model. Codex is given any model (new ones work on day one), so
/// this shows only when a turn runs, and another sandbox's login may still offer it (#4566, as the GUI's #2009 note).
const UNSUPPORTED_MODEL: &str = "model is not supported when using Codex with a ChatGPT account";
const UNSUPPORTED_MODEL_NOTE: &str = "This sandbox's Codex login can't use this model. `room-cli provider models codex` lists the models it offers: start a new thread or child with one of them (--model).";
/// The last line works around openai/codex#46702 (#3920): on Linux, Codex can kill a running command's shell, so the
/// whole command goes in the wrapper.
const INSTRUCTIONS: &str = "request_user_input and request_user_input_async don't reach the user; ask in plain chat instead.
Run commands that may take over a minute as `setpriv --pdeathsig clear bash -c '<cmd>'`. Otherwise Codex may kill them (exit 143).";

/// Plain-chat questions (ADR 0108) for every thread Codex builds: start, resume, fork, rewind.
/// Codex 0.163+ drops both question tools with these keys. 0.153-0.162 still offer
/// request_user_input_async, which returns accepted:true though no question reaches the user
/// (#885), so the instructions say so too.
fn plain_chat(handle: &Handle, params: &mut Value) {
    params["config"]["features.default_mode_request_user_input"] = json!(false);
    params["config"]["tools.experimental_request_user_input.enabled"] = json!(false);
    params["developerInstructions"] = json!(match handle.resolved_system_prompt() {
        Some(system_prompt) => format!("{INSTRUCTIONS}\n\n{system_prompt}"),
        None => INSTRUCTIONS.to_owned(),
    });
}

/// Starts, resumes, or (for a side chat) forks the session's thread. A fork only reads its source.
pub(super) async fn start(handle: &Handle, fork: Option<&super::Fork>) -> io::Result<String> {
    initialize(handle).await?;
    let mut params = json!({"cwd":handle.repository,"model":handle.profile.model,"approvalPolicy":"never","sandbox":"danger-full-access","ephemeral":false});
    if let Some(reasoning) = &handle.reasoning {
        params["config"] = json!({"model_reasoning_effort":reasoning});
    }
    plain_chat(handle, &mut params);
    if let Some(window) = handle.codex_context_window {
        params["config"]["model_context_window"] = json!(window);
    }
    if let Some(turn) = fork.and_then(|f| f.last_turn_id.as_ref()) {
        params["lastTurnId"] = json!(turn);
    }
    let method = if let Some(saved) = fork.map(|f| &f.source).or(handle.resume.as_ref()) {
        params["threadId"] = json!(saved.id);
        params["path"] = json!(saved.path);
        params["excludeTurns"] = json!(true);
        if fork.is_some() {
            "thread/fork"
        } else {
            "thread/resume"
        }
    } else {
        "thread/start"
    };
    let result = handle.call(method, params).await?;
    if result["model"].as_str() != Some(&handle.profile.model) {
        return Err(io::Error::other("harness selected a different model"));
    }
    let id = result
        .pointer("/thread/id")
        .and_then(Value::as_str)
        .ok_or_else(|| io::Error::other("missing native identity"))?;
    if handle.resume.as_ref().is_some_and(|s| s.id != id) {
        return Err(io::Error::other("harness resumed a different session"));
    }
    if fork.is_some_and(|f| f.source.id == id) {
        return Err(io::Error::other("harness did not fork the session"));
    }
    Ok(id.into())
}
fn prompt_items(input: &Value) -> Vec<Value> {
    let mut items = Vec::new();
    if let Some(content) = input["content"].as_array() {
        for part in content {
            match part["type"].as_str() {
                Some("text") => items.push(json!({
                    "type":"text",
                    "text":part["text"].as_str().unwrap_or(""),
                    "text_elements":[]
                })),
                Some("image") | Some("localImage") => {
                    if let Some(path) = part["path"].as_str().or_else(|| part["url"].as_str()) {
                        items.push(json!({"type":"localImage","path":path}));
                    }
                }
                Some("localFile") | Some("file") => {
                    if let Some(path) = part["path"].as_str() {
                        items.push(json!({
                            "type":"text",
                            "text":format!("[Attached file: {path}]"),
                            "text_elements":[]
                        }));
                    }
                }
                _ => {}
            }
        }
    }
    if items.is_empty() {
        items.push(json!({
            "type":"text",
            "text":input["text"].as_str().unwrap_or(""),
            "text_elements":[]
        }));
    }
    if let Some(attachments) = input["attachments"].as_array() {
        for attachment in attachments {
            let Some(path) = attachment["path"].as_str() else {
                continue;
            };
            if attachment["kind"] == "image" {
                items.push(json!({"type":"localImage","path":path}));
            } else {
                items.push(json!({
                    "type":"text",
                    "text":format!("[Attached file: {path}]"),
                    "text_elements":[]
                }));
            }
        }
    }
    items
}

// serviceTierForTurn takes Codex's own tier id: it drops "fast" and samples at the default tier (#1851).
pub(super) fn service_tier_for_turn(input: &Value) -> &'static str {
    match input["service_tier"].as_str() {
        Some("fast") => "priority",
        Some("ultrafast") => "ultrafast",
        _ => "default",
    }
}

pub(super) async fn send(handle: &Handle, request: &str, input: &Value) -> io::Result<()> {
    let mut params = json!({
        "threadId":handle.native()?,
        "clientUserMessageId":request,
        "input":prompt_items(input),
        "serviceTierForTurn":service_tier_for_turn(input)
    });
    if let Some(reasoning) = handle
        .reasoning
        .as_deref()
        .or_else(|| input["reasoning"].as_str())
    {
        params["effort"] = json!(reasoning);
    }
    let result = handle
        .process
        .call("turn/start", params, Some(request))
        .await?;
    result
        .pointer("/turn/id")
        .and_then(Value::as_str)
        .map(|_| ())
        .ok_or_else(|| io::Error::other("missing native turn identity; outcome uncertain"))
}

pub(super) async fn steer(handle: &Handle, state: Progress, text: &str) -> io::Result<()> {
    let turn = state
        .native_turn
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "turn has not started"))?;
    let native = handle.native()?;
    handle
        .process
        .control(
            "turn/steer",
            json!({
                "threadId":native,
                "expectedTurnId":turn,
                "input":[{"type":"text","text":text,"text_elements":[]}]
            }),
            state.request.as_deref().unwrap(),
        )
        .await?;
    Ok(())
}

pub(super) async fn compact(handle: &Handle) -> io::Result<()> {
    handle
        .call("thread/compact/start", json!({"threadId":handle.native()?}))
        .await?;
    Ok(())
}

pub(super) async fn rewind(handle: &Handle, input: &Value) -> io::Result<Value> {
    // Without these, the fork falls back to Codex's own sandbox, which cannot run in Cloud sandboxes.
    let mut params = json!({"threadId":handle.native()?,"approvalPolicy":"never","sandbox":"danger-full-access"});
    plain_chat(handle, &mut params);
    if let Some(window) = handle.codex_context_window {
        params["config"]["model_context_window"] = json!(window);
    }
    if let Some(id) = input["last_turn_id"]
        .as_str()
        .or_else(|| input["lastTurnId"].as_str())
    {
        params["lastTurnId"] = json!(id);
    }
    if let Some(id) = input["before"]
        .as_str()
        .or_else(|| input["before_turn_id"].as_str())
        .or_else(|| input["beforeTurnId"].as_str())
    {
        params["beforeTurnId"] = json!(id);
    }
    let result = handle.call("thread/fork", params).await?;
    let id = result
        .pointer("/thread/id")
        .and_then(Value::as_str)
        .ok_or_else(|| io::Error::other("missing forked thread identity"))?;
    Ok(json!({
        "id":id,
        "path":result.pointer("/thread/path"),
        "cursor":{"offset":0}
    }))
}
/// User goal changes carry `origin: "user"`, so Codex treats them as the user's own instruction.
pub(super) async fn goal(handle: &Handle, input: &Value) -> io::Result<()> {
    let mut params = json!({"threadId":handle.native()?,"origin":"user"});
    if input["clear"] == true {
        handle.call("thread/goal/clear", params).await?;
        return Ok(());
    }
    for key in ["status", "objective"] {
        if let Some(value) = input[key].as_str() {
            params[key] = json!(value);
        }
    }
    handle.call("thread/goal/set", params).await?;
    Ok(())
}

/// Codex's own UI pauses an active goal before Stop; otherwise the goal starts its next turn at once.
async fn pause_goal(handle: &Handle, thread: &str) {
    let Ok(result) = handle
        .call("thread/goal/get", json!({"threadId":thread}))
        .await
    else {
        return;
    };
    if result.pointer("/goal/status") == Some(&json!("active")) {
        let params = json!({"threadId":thread,"status":"paused","origin":"user"});
        let _ = handle.call("thread/goal/set", params).await;
    }
}

pub(super) async fn notice(handle: &Handle, text: &str) -> io::Result<()> {
    handle.call("thread/inject_items", json!({"threadId":handle.native()?,"items":[{"type":"message","role":"developer","content":[{"type":"input_text","text":text}]}]})).await?;
    Ok(())
}

pub(super) async fn interrupt(handle: &Handle, state: Progress) -> io::Result<()> {
    let turn = state
        .native_turn
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "turn has not started"))?;
    let native = handle.native()?;
    pause_goal(handle, &native).await;
    handle
        .process
        .control(
            "turn/interrupt",
            json!({"threadId":native,"turnId":turn}),
            state.request.as_deref().unwrap(),
        )
        .await?;
    let mut progress = handle.process.progress.clone();
    let processes = tokio::time::timeout(
        Duration::from_secs(30),
        progress.wait_for(|s| s.request == state.request && s.finished),
    )
    .await
    .map_err(|_| io::Error::other("turn cancellation timed out; outcome uncertain"))?
    .map_err(|_| io::Error::other("harness ended during cancellation"))?
    .processes
    .clone();
    for process in processes {
        let result = handle
            .call(
                "thread/backgroundTerminals/terminate",
                json!({"threadId":native,"processId":process}),
            )
            .await?;
        if result["terminated"].as_bool().is_none() {
            return Err(io::Error::other("invalid tool termination response"));
        }
    }
    Ok(())
}

pub(super) struct Protocol {
    home: PathBuf,
    file_identity: super::files::Identity,
    tail: Tail,
    root: Option<String>,
    prompt_id: Option<u64>,
    forking: Option<u64>,
    compaction: Option<(u64, Option<String>)>,
    // Each limit bucket's latest primary and secondary windows. An update without one keeps it, as the app does.
    windows: HashMap<String, [Value; 2]>,
    // The bucket Codex updated last: the active model's.
    bucket: String,
    // The running turn hit the plan limit.
    limited: bool,
    // The last credits signal sent (its reset, and when), so a reset is reported once and an unknown one rarely.
    credits: Option<(Option<u64>, std::time::Instant)>,
    // Whether this process reported its plan fine since its last credits signal.
    plan_ok_sent: bool,
    // The latest known credits (an update with `credits: null` keeps them) and whether Codex said a limit was reached.
    paid: bool,
    reached: std::collections::BTreeSet<String>,
}
impl Protocol {
    pub fn new(
        profile: &HarnessConfig,
        resume: Option<&Resume>,
        file_identity: super::files::Identity,
    ) -> Self {
        Self {
            home: profile.home.clone(),
            file_identity,
            tail: resume
                .map(|s| Tail::new(s.path.clone(), s.cursor["offset"].as_u64().unwrap_or(0)))
                .unwrap_or_default(),
            root: resume.map(|s| s.id.clone()),
            prompt_id: None,
            forking: None,
            compaction: None,
            windows: HashMap::new(),
            bucket: "codex".into(),
            limited: false,
            credits: None,
            plan_ok_sent: false,
            paid: false,
            reached: Default::default(),
        }
    }

    /// The global bucket's and the active one's windows at their limit: a weekly window outlasts the 5-hour one, and
    /// another model's bucket does not apply.
    fn exhausted(&self) -> impl Iterator<Item = &Value> + '_ {
        ["codex", self.bucket.as_str()]
            .into_iter()
            .filter_map(|b| self.windows.get(b))
            .flatten()
            .filter(|w| w["usedPercent"].as_f64().is_some_and(|p| p >= 100.0))
            // A window seen used up earlier in a long-lived process no longer counts once it reset.
            .filter(|w| {
                w["resetsAt"]
                    .as_u64()
                    .is_none_or(|at| at * 1000 > crate::observability::now_ms())
            })
    }

    /// When the latest of those windows resets (ms).
    fn resets(&self) -> Option<u64> {
        self.exhausted()
            .filter_map(|w| w["resetsAt"].as_u64())
            .max()
            .map(|s| s * 1000)
    }
}
impl Adapter for Protocol {
    fn encode(
        &mut self,
        id: u64,
        method: &str,
        params: Value,
        request: Option<&str>,
        _: &mut Progress,
    ) -> Value {
        if request.is_some() {
            self.prompt_id = Some(id);
            // Each turn hears about credits again, so a guarded turn is stopped even if an earlier one saw them.
            self.credits = None;
        }
        // A side chat's first fork is its start; only a rewind replaces a known thread.
        if method == "thread/fork" && self.root.is_some() {
            self.forking = Some(id);
        }
        if method == "thread/compact/start" {
            self.compaction = Some((id, None));
        }
        if method == "initialized" {
            json!({"method":method})
        } else {
            json!({"id":id,"method":method,"params":params})
        }
    }
    fn receive(
        &mut self,
        value: &Value,
        raw: String,
        state: &mut Progress,
    ) -> io::Result<Vec<Event>> {
        if let Some(path) = value
            .pointer("/params/thread/path")
            .or_else(|| value.pointer("/result/thread/path"))
            .and_then(Value::as_str)
            && self.tail.path.is_none()
        {
            self.tail.path = Some(path.into());
        }
        let identity = value
            .pointer("/params/thread")
            .or_else(|| value.pointer("/result/thread"));
        if self.root.is_none() {
            self.root = identity.and_then(|v| v["id"].as_str()).map(str::to_owned);
        }
        let method = value["method"].as_str().unwrap_or("response");
        let params = &value["params"];
        let thread = params["threadId"]
            .as_str()
            .or_else(|| params.pointer("/thread/id").and_then(Value::as_str));
        let root = thread.is_none() || thread == self.root.as_deref();
        let kind = match method {
            "item/agentMessage/delta" => "text_delta",
            "item/commandExecution/outputDelta" => "tool_delta",
            "item/started" => "item_started",
            "item/completed" => "item_completed",
            _ => "native_event",
        };
        let usage = params
            .pointer("/turn/usage")
            .or_else(|| params.pointer("/turn/tokenUsage"))
            .or_else(|| params.get("usage"))
            .cloned()
            .filter(|value| !value.is_null());
        if root
            && method == "item/completed"
            && params["item"]["type"] == "agentMessage"
            && let Some(text) = params["item"]["text"].as_str()
        {
            state.last_text = text.to_owned();
        }
        let mut events = Vec::new();
        // Codex resends the whole turn's diff after every edit, megabytes each, and no app shows it: kept, it
        // filled a sandbox's disk (#4392). Each edit's own change still comes with its `item/completed`.
        if method != "turn/diff/updated" {
            events.push(Event::Record {
                kind: if root { kind } else { "native_event" },
                data: json!({"method":method,"item_id":params["itemId"].as_str().or_else(||params.pointer("/item/id").and_then(Value::as_str)),"request_id":params["item"]["clientId"],"delta":params["delta"],"text":params["item"]["text"],"tool_name":params["item"]["command"],"output":params["item"]["aggregatedOutput"],"status":params["item"]["status"],"usage":usage}),
                native: Some(raw),
            });
        }
        if let Some((id, turn)) = &mut self.compaction {
            if value["id"].as_u64() == Some(*id) && value.get("error").is_some() {
                self.compaction = None;
            } else if thread == self.root.as_deref() && thread.is_some() {
                let native_turn = params.pointer("/turn/id").and_then(Value::as_str);
                if method == "turn/started" && turn.is_none() {
                    *turn = native_turn.map(str::to_owned);
                }
                let status = if method == "turn/completed"
                    && turn.is_some()
                    && native_turn == turn.as_deref()
                {
                    Some(params["turn"]["status"].as_str().unwrap_or("unknown"))
                } else if method == "thread/compacted" && turn.is_none() {
                    Some("completed")
                } else {
                    None
                };
                if let Some(status) = status {
                    events.push(Event::Compacted {
                        status: status.to_owned(),
                    });
                    self.compaction = None;
                }
            }
        }
        if self.forking.is_some() && value["id"].as_u64() == self.forking {
            self.forking = None;
            if value.get("error").is_none() {
                let identity = identity.ok_or_else(|| io::Error::other("missing fork identity"))?;
                let id = identity["id"]
                    .as_str()
                    .ok_or_else(|| io::Error::other("missing fork ID"))?;
                let path = identity["path"]
                    .as_str()
                    .ok_or_else(|| io::Error::other("missing fork path"))?;
                loop {
                    events.extend(self.tail.capture(&self.home, self.file_identity)?);
                    if !self.tail.more {
                        break;
                    }
                }
                self.root = Some(id.to_owned());
                self.tail = Tail::new(path.into(), 0);
                *state = Progress {
                    native: Some(id.to_owned()),
                    finished: true,
                    ..Progress::default()
                };
                events.push(Event::Record {
                    kind: "rewind_ready",
                    data: json!({"id":id,"path":path,"cursor":{"offset":0}}),
                    native: None,
                });
            }
        } else if let Some(identity) = identity
            && identity["id"].as_str() == self.root.as_deref()
            && let Some(id) = &self.root
        {
            state.native = Some(id.clone());
            events.push(Event::Record {
                kind: "native_identity",
                data: json!({"id":id,"path":identity["path"].as_str()}),
                native: None,
            });
        }
        if value["id"].as_u64() == self.prompt_id && value.get("error").is_some() {
            state.finished = true;
        }
        // Codex steers a turn/start into a turn that is already running (a goal continuation),
        // so the response, not a turn/started notification, names the prompt's turn.
        if value["id"].as_u64() == self.prompt_id
            && state.native_turn.is_none()
            && let Some(turn) = value.pointer("/result/turn/id").and_then(Value::as_str)
        {
            state.native_turn = Some(turn.into());
            events.extend(state.started());
        }
        if method == "account/rateLimits/updated" {
            let limits = &params["rateLimits"];
            self.bucket = limits["limitId"].as_str().unwrap_or("codex").to_owned();
            let saved = self.windows.entry(self.bucket.clone()).or_default();
            for (slot, key) in saved.iter_mut().zip(["primary", "secondary"]) {
                if !limits[key].is_null() {
                    *slot = limits[key].clone();
                }
            }
            // Over the plan limit with purchased (or unlimited) credits: Codex keeps working and spends them. Real
            // Codex sends null windows at its limit, so a reached limit counts too, and credits seen earlier stay.
            let credits = &limits["credits"];
            if !credits.is_null() {
                self.paid = credits["hasCredits"] == true || credits["unlimited"] == true;
            }
            // Per bucket: a model's bucket (say `premium`) reaching its limit never sticks to the account-wide one.
            let present = ["primary", "secondary"]
                .iter()
                .any(|key| !limits[*key].is_null());
            if !limits["rateLimitReachedType"].is_null() {
                self.reached.insert(self.bucket.clone());
            } else if present {
                self.reached.remove(&self.bucket);
            }
            let reached = self.reached.contains("codex") || self.reached.contains(&self.bucket);
            let healthy =
                self.bucket == "codex" && present && !reached && self.exhausted().next().is_none();
            if self.paid
                && (reached || self.exhausted().next().is_some())
                && super::credits_due(&self.credits, self.resets())
            {
                self.credits = Some((self.resets(), std::time::Instant::now()));
                self.plan_ok_sent = false;
                events.push(super::plan_credits("codex", self.resets()));
            } else if healthy && !self.plan_ok_sent {
                // Only the account-wide bucket says the plan is in use again; a model's bucket may differ.
                self.credits = None;
                self.plan_ok_sent = true;
                events.push(super::plan_ok("codex"));
            }
        }
        let limited = Some(&json!("usageLimitExceeded"));
        if root
            && (params.pointer("/turn/error/codexErrorInfo") == limited
                || params.pointer("/error/codexErrorInfo") == limited)
        {
            self.limited = true;
            // The plan coming back after this limit is news again.
            self.plan_ok_sent = false;
        }
        match if root { method } else { "" } {
            "turn/started" => {
                if let Some(id) = params.pointer("/turn/id").and_then(Value::as_str) {
                    if (state.request.is_none() || state.finished) && self.compaction.is_none() {
                        // Codex started this turn itself (a goal continuation): track it like a requested one,
                        // before its records, so they belong to it.
                        *state = Progress {
                            native: state.native.clone(),
                            model: state.model.clone(),
                            request: Some(format!("auto_{id}")),
                            native_turn: Some(id.into()),
                            auto: true,
                            ..Progress::default()
                        };
                        events.splice(0..0, state.started());
                    } else {
                        state.native_turn = Some(id.into());
                        events.extend(state.started());
                    }
                }
            }
            "thread/tokenUsage/updated" => {
                let usage = &params["tokenUsage"];
                let (total, last) = (&usage["total"], &usage["last"]);
                state.last_usage = json!({"contextUsage":{"tokens":last["totalTokens"],"contextWindow":usage["modelContextWindow"]},"tokens":{"input":total["inputTokens"],"output":total["outputTokens"],"cacheRead":total["cachedInputTokens"],"cacheWrite":total["cacheWriteInputTokens"],"total":total["totalTokens"]},"lastUsage":{"input":last["inputTokens"],"output":last["outputTokens"],"cacheRead":last["cachedInputTokens"],"cacheWrite":last["cacheWriteInputTokens"],"totalTokens":last["totalTokens"]}});
            }
            "item/started" => {
                if params["item"]["type"] == "commandExecution"
                    && params["turnId"].as_str() == state.native_turn.as_deref()
                    && let Some(pid) = params["item"]["processId"].as_str()
                {
                    state.processes.insert(pid.into());
                }
            }
            "turn/completed"
                if params.pointer("/turn/id").and_then(Value::as_str)
                    == state.native_turn.as_deref()
                    && state.native_turn.is_some() =>
            {
                let mut error = params
                    .pointer("/turn/error/message")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                // The next turn, prompted or Codex's own, hears about credits again.
                self.credits = None;
                // OpenAI's filter refused the work itself: another agent may still do it (ADR 20261119-091500).
                if matches!(
                    params
                        .pointer("/turn/error/codexErrorInfo")
                        .and_then(Value::as_str),
                    Some("cyberPolicy" | "misalignmentPolicyViolation")
                ) {
                    events.push(Event::Record {
                        kind: "refused",
                        data: json!({"harness":"codex"}),
                        native: None,
                    });
                }
                if let Some(said) = error
                    .as_mut()
                    .filter(|said| said.contains(UNSUPPORTED_MODEL))
                {
                    said.push(' ');
                    said.push_str(UNSUPPORTED_MODEL_NOTE);
                }
                if std::mem::take(&mut self.limited) {
                    let resets = self.resets();
                    events.push(super::plan_limited("codex", resets));
                    let said = error.as_deref().unwrap_or("usage limit reached");
                    error = Some(super::plan_limit_error("Codex", resets, said));
                }
                // Codex says this only when OpenAI refuses to renew its ChatGPT login: nothing but a new login helps.
                if params["turn"]["error"]["codexErrorInfo"] == "unauthorized" {
                    events.push(Event::Authentication { accepted: false });
                    let said = error.as_deref().unwrap_or("sign in again");
                    error = Some(format!(
                        "Codex's {} Codex said: {said}",
                        super::LOGIN_REJECTED
                    ));
                }
                events.extend(state.finished(
                    params["turn"]["status"].as_str().unwrap_or("unknown"),
                    error,
                ));
            }
            _ => {}
        }
        Ok(events)
    }
    fn response(&self, value: &Value) -> Option<(u64, io::Result<Value>)> {
        if value.get("method").is_some() {
            return None;
        }
        let id = value["id"].as_u64()?;
        Some((
            id,
            if let Some(error) = value.get("error") {
                Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!(
                        "harness rejected command (code {}): {}",
                        error["code"],
                        error["message"]
                            .as_str()
                            .unwrap_or("no error message returned")
                    ),
                ))
            } else {
                Ok(value.get("result").cloned().unwrap_or(Value::Null))
            },
        ))
    }
    fn respond(&self, value: &Value) -> Vec<Value> {
        if value.get("method").is_some() && value.get("id").is_some() {
            if value["method"] == "item/tool/call" {
                // Codex hides RPC errors for tools carried over from a Local thread.
                return vec![json!({"id":value["id"],"result":{
                    "success":false,
                    "contentItems":[{"type":"inputText","text":"Local plugin tools are unavailable in Cloud threads."}]
                }})];
            }
            vec![
                json!({"id":value["id"],"error":{"code":-32601,"message":"interaction unsupported by this core slice"}}),
            ]
        } else {
            vec![]
        }
    }
    fn capture(&mut self) -> io::Result<Vec<Event>> {
        self.tail.capture(&self.home, self.file_identity)
    }
    fn capture_pending(&self) -> bool {
        self.tail.more
    }
}

pub(super) fn for_client(data: &mut Value, native: Option<&str>) -> io::Result<()> {
    let frame: Value = serde_json::from_str(native.unwrap_or("null"))?;
    data["value"] = frame.get("params").cloned().unwrap_or(Value::Null);
    Ok(())
}

#[derive(Default)]
struct Tail {
    path: Option<PathBuf>,
    file: Option<File>,
    waiting_for_file: bool,
    read_offset: u64,
    committed_offset: u64,
    partial: Vec<u8>,
    /// Bytes read past of a line over MAX_LINE whose end hasn't shown up yet (#375).
    skipped: u64,
    more: bool,
}
impl Tail {
    fn new(path: PathBuf, offset: u64) -> Self {
        Self {
            path: Some(path),
            file: None,
            waiting_for_file: false,
            read_offset: offset,
            committed_offset: offset,
            partial: Vec::new(),
            skipped: 0,
            more: false,
        }
    }
    fn capture(&mut self, home: &Path, identity: super::files::Identity) -> io::Result<Vec<Event>> {
        self.more = false;
        let Some(path) = &self.path else {
            return Ok(vec![]);
        };
        if self.file.is_none() {
            let root = home.join("sessions");
            // Codex can leave the rollout absent until the first turn. Don't spawn Python every tick.
            if self.waiting_for_file
                && root
                    .join(path)
                    .symlink_metadata()
                    .is_err_and(|e| e.kind() == io::ErrorKind::NotFound)
            {
                return Ok(vec![]);
            }
            match super::files::open(&root, path, identity) {
                Ok(file) => self.file = Some(file),
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    self.waiting_for_file = true;
                    return Ok(vec![]);
                }
                Err(error) => return Err(error),
            }
        }
        let file = self.file.as_mut().unwrap();
        if file.metadata()?.len() < self.read_offset {
            return Err(io::Error::other("native history was truncated"));
        }
        file.seek(SeekFrom::Start(self.read_offset))?;
        let mut events = Vec::new();
        // A bounded batch lets shutdown and RPC replies make progress during large rollouts.
        let mut bytes = vec![0; 65536];
        let n = file.read(&mut bytes)?;
        let previous_length = self.partial.len();
        self.partial.extend_from_slice(&bytes[..n]);
        let parsed = (|| {
            let mut consumed = 0;
            let mut offset = self.committed_offset;
            let mut skipped = self.skipped;
            while let Some(end) = self.partial[consumed..].iter().position(|b| *b == b'\n') {
                let length = skipped + end as u64 + 1;
                if length > MAX_LINE as u64 {
                    events.push(super::files::omitted(offset, length));
                } else {
                    let line = &self.partial[consumed..consumed + end + 1];
                    let raw = std::str::from_utf8(line)
                        .map_err(io::Error::other)?
                        .to_owned();
                    events.push(Event::Record {
                        kind: "native_record",
                        data: json!({"offset":offset}),
                        native: Some(raw),
                    });
                }
                consumed += end + 1;
                offset += length;
                skipped = 0;
            }
            // A line past MAX_LINE is read past, not buffered, until its end shows up.
            let rest = (self.partial.len() - consumed) as u64;
            if skipped + rest > MAX_LINE as u64 {
                skipped += rest;
                consumed = self.partial.len();
            }
            Ok((consumed, offset, skipped))
        })();
        match parsed {
            Ok((consumed, offset, skipped)) => {
                self.partial.drain(..consumed);
                self.read_offset += n as u64;
                self.committed_offset = offset;
                self.skipped = skipped;
                self.more = n > 0;
                Ok(events)
            }
            Err(error) => {
                // Exit capture retries this same Tail. Never publish a cursor for a lost batch.
                self.partial.truncate(previous_length);
                Err(error)
            }
        }
    }
}
pub(super) fn recover(
    profile: &HarnessConfig,
    saved: &Resume,
    identity: super::files::Identity,
    mut emit: impl FnMut(Event) -> io::Result<()>,
) -> io::Result<()> {
    let mut tail = Tail::new(
        saved.path.clone(),
        saved.cursor["offset"].as_u64().unwrap_or(0),
    );
    loop {
        let before = tail.read_offset;
        for event in tail.capture(&profile.home, identity)? {
            emit(event)?;
        }
        if before == tail.read_offset {
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refused_turn_says_so_so_its_loop_can_move() {
        let profile = HarnessConfig {
            binary: "codex".into(),
            home: "/nonexistent".into(),
            model: "gpt-6.2-astra".into(),
            provider: None,
        };
        let mut codex = Protocol::new(&profile, None, None);
        let mut ended = |info: &str| {
            let mut state = Progress {
                native_turn: Some("t".into()),
                request: Some("r".into()),
                ..Default::default()
            };
            let frame = json!({"method":"turn/completed","params":{"turn":{"id":"t","status":"failed","error":{"message":"flagged","codexErrorInfo":info}}}});
            let events = codex
                .receive(&frame, frame.to_string(), &mut state)
                .unwrap();
            events.iter().any(|event| {
                matches!(
                    event,
                    Event::Record {
                        kind: "refused",
                        ..
                    }
                )
            })
        };
        assert!(ended("cyberPolicy"));
        assert!(ended("misalignmentPolicyViolation"));
        assert!(!ended("serverOverloaded"));
    }

    #[test]
    fn a_model_the_account_cant_use_says_how_to_pick_another() {
        let profile = HarnessConfig {
            binary: "codex".into(),
            home: "/nonexistent".into(),
            model: "gpt-6.3-astra".into(),
            provider: None,
        };
        let mut codex = Protocol::new(&profile, None, None);
        let mut ended = |message: &str| {
            let mut state = Progress {
                native_turn: Some("t".into()),
                request: Some("r".into()),
                ..Default::default()
            };
            let frame = json!({"method":"turn/completed","params":{"turn":{"id":"t","status":"failed","error":{"message":message}}}});
            match codex
                .receive(&frame, frame.to_string(), &mut state)
                .unwrap()
                .pop()
            {
                Some(Event::Finished { error, .. }) => error.unwrap(),
                _ => panic!("turn did not finish"),
            }
        };
        let said = r#"{"detail":"The 'gpt-6.3-astra' model is not supported when using Codex with a ChatGPT account."}"#;
        assert_eq!(ended(said), format!("{said} {UNSUPPORTED_MODEL_NOTE}"));
        assert_eq!(ended("stream disconnected"), "stream disconnected");
    }

    #[test]
    fn a_turns_running_diff_is_not_kept_in_history() {
        let profile = HarnessConfig {
            binary: "codex".into(),
            home: "/nonexistent".into(),
            model: "gpt-6.2-astra".into(),
            provider: None,
        };
        let mut codex = Protocol::new(&profile, None, None);
        let frame = json!({"method":"turn/diff/updated","params":{"threadId":"x","turnId":"t","diff":"+".repeat(1 << 20)}});
        let events = codex
            .receive(&frame, frame.to_string(), &mut Progress::default())
            .unwrap();
        assert!(events.is_empty());
    }

    #[test]
    fn fast_turns_ask_codex_for_priority() {
        assert_eq!(
            service_tier_for_turn(&json!({"service_tier":"fast"})),
            "priority"
        );
    }
}
