//! Claude owns inference; this adapter owns its stdio protocol and native transcript.
use super::{Adapter, Event, Handle, Progress, Resume, files, process::MAX_LINE};
use crate::config::{Config, HarnessConfig};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{self, BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tokio::process::Command;

/// How long a selected skill waits for a new thread's project copy before the agent is told to look for it.
const SKILL_WAIT: std::time::Duration = std::time::Duration::from_secs(60);
/// The last line of a pull request Claude opens, in place of its own "Generated with Claude Code" (ADR
/// 20261117-113618). Never on commits. Local uses the same line: `PR_FOOTER` in the Claude Code plugin's bridge.
const PR_FOOTER: &str = "Built with [Cloudroom](https://cloudroom.dev)";
const INSTRUCTIONS: &str = "Cloudroom owns this cloud session. Ask clarifying questions in ordinary chat, not interactive tools. Claude's built-in subagent and workflow tools are off here; use `room-cli thread spawn` for subagents and agent teams. Fast mode is unavailable. Rewinding changes conversation history only, never files.";

/// User settings only and no MCP servers but Cloudroom's, as in `claude_login`.
const PROBE_SOURCES: [&str; 3] = ["--setting-sources", "user", "--strict-mcp-config"];

pub(super) fn uuid() -> io::Result<String> {
    let mut bytes = [0u8; 16];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}

pub(super) fn command(
    config: &Config,
    profile: &HarnessConfig,
    saved: Option<&Resume>,
    fork: Option<&str>,
    (guarded, strip_ai_co_authors): (bool, bool),
    system_prompt: Option<&str>,
    probe: bool,
) -> io::Result<(Command, String)> {
    let id = match saved.filter(|_| fork.is_none()) {
        Some(saved) => saved.id.clone(),
        None => uuid()?,
    };
    // Claude keeps only the last `--settings`, so every setting goes in one, the Command Guard's hooks included.
    // `/loop` and `/schedule` run on Claude's own timers, which are blocked below.
    let mut settings = json!({"fastMode": false, "enableWorkflows": false, "skillOverrides": {"loop": "off", "schedule": "off"}});
    if strip_ai_co_authors {
        settings["attribution"] = json!({"commit": "", "pr": PR_FOOTER});
    }
    // A model-list probe runs no turn, so the user's SessionStart/SessionEnd hooks must not see it (#1014).
    if probe {
        settings["disableAllHooks"] = json!(true);
    }
    let settings = settings.to_string();
    let mut command = if guarded && !probe {
        super::command_guard::claude_command(config, profile, &settings)
    } else {
        let mut command = super::command(&profile.binary, config);
        command.args(["--settings", &settings]);
        command
    };
    profile_env(&mut command, config, profile, false);
    // A probe ignores the folder's own Claude settings and MCP servers: its env, helpers and hooks (#1958).
    if probe {
        command.args(PROBE_SOURCES);
    }
    command
        .args([
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--replay-user-messages",
            "--dangerously-skip-permissions",
            "--permission-prompt-tool",
            "stdio",
            "--no-chrome",
        ])
        .args([
            "--model",
            &profile.model,
            "--append-system-prompt",
            &system_prompt.map_or(INSTRUCTIONS.to_owned(), |p| {
                format!("{INSTRUCTIONS}\n\n{p}")
            }),
        ])
        .args([
            "--disallowedTools",
            // The last six are Claude's own timers/watchers: `room-cli wake`, `room-cli wait ci`, and loops replace them.
            "AskUserQuestion,EnterPlanMode,ExitPlanMode,Agent,Task,Workflow,SendMessage,ScheduleWakeup,CronCreate,CronDelete,CronList,RemoteTrigger,Monitor",
        ])
        .args([
            "--mcp-config",
            r#"{"mcpServers":{"cloudroom":{"type":"sdk","name":"cloudroom"}}}"#,
        ]);
    if let Some(saved) = saved {
        command.arg("--resume").arg(&saved.id);
        if let Some(before) = fork {
            command.args(["--fork-session", "--session-id", &id]);
            // An empty checkpoint forks the whole conversation (a Cloud fork from its last message).
            if !before.is_empty() {
                command.args(["--resume-session-at", before]);
            }
        }
    } else {
        command.args(["--session-id", &id]);
    }
    Ok((command, id))
}

/// Claude deletes every session unused for `cleanupPeriodDays` (30 by default) each time it starts, so an idle thread,
/// like a sleeping shared-sandbox child, lost its conversation to the next start of another (#4148). As Local does, Core
/// writes 10 years into the user's Claude settings once before it serves, unless they set a period or the file can't be
/// read; a project's own settings still win (ADR 20261127-220906). It runs as the agent, who owns those files.
pub async fn keep_sessions(config: Config) {
    let Some(profile) = config.harnesses.get(&super::Kind::Claude) else {
        return;
    };
    let mut command = Command::new("python3");
    command
        .env_clear()
        .env("PATH", "/usr/local/bin:/usr/bin:/bin")
        .current_dir("/")
        .args(["-I", "-c", KEEP_SESSIONS])
        .arg(&profile.home)
        .arg(config.account_home.join(".claude"))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .kill_on_drop(true);
    let run = async {
        if let Some(p) = &config.storage {
            super::linux::as_agent(&mut command, p.agent_uid, p.agent_gid, None, true)?;
        }
        command.status().await
    };
    if let Err(error) = run.await {
        eprintln!("Claude's session retention was not set: {error}");
    }
}

/// Never blocks on a FIFO: a non-regular file is left alone, as is one over 1 MiB, unreadable, or not a JSON object
/// strict JSON can write back (`NaN`, `Infinity`, `1e309`), which Local would reject too.
const KEEP_SESSIONS: &str = r#"
import json, os, stat, sys
def reject(constant):
    raise ValueError(constant)
def regular(fd):
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise OSError('not a regular file')
    return fd
for folder in dict.fromkeys(sys.argv[1:]):
    path = os.path.join(folder, 'settings.json')
    try:
        try:
            with os.fdopen(regular(os.open(path, os.O_RDONLY | os.O_NONBLOCK)), 'rb') as file:
                data = file.read((1 << 20) + 1)
        except FileNotFoundError:
            if not os.path.isdir(folder):
                continue
            data = b'{}'
        settings = json.loads(data, parse_constant=reject) if len(data) <= 1 << 20 else None
        if not isinstance(settings, dict) or 'cleanupPeriodDays' in settings:
            continue
        settings['cleanupPeriodDays'] = 3650
        # In place, so a linked file (dotfiles) stays linked, as on Local.
        with os.fdopen(regular(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_NONBLOCK, 0o600)), 'wb') as file:
            file.write((json.dumps(settings, indent=2, allow_nan=False) + '\n').encode())
            file.truncate()
    except (OSError, ValueError):
        pass
"#;

/// The one-year token from `claude setup-token` (ADR 0121), then the user's plan on line two.
/// Only core can read this file.
pub(super) fn token_path(config: &Config) -> PathBuf {
    config.state_dir.join("claude-oauth-token")
}

/// The user's Anthropic API key, the alternative to a subscription. Only core can read this file.
pub(super) fn key_path(config: &Config) -> PathBuf {
    config.state_dir.join("claude-api-key")
}

/// Fingerprint of the login files `profile_env` reads, so a running agent can tell its login changed. The
/// ANTHROPIC_ lines of the Cloud environment count too: an idle agent then restarts without a removed key (#1340).
pub(super) fn login(config: &Config) -> u64 {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    fs::read(key_path(config)).ok().hash(&mut hasher);
    fs::read(token_path(config)).ok().hash(&mut hasher);
    let environment = fs::read_to_string(config.state_dir.join("environment")).unwrap_or_default();
    for line in environment
        .lines()
        .filter(|line| line.starts_with("ANTHROPIC_"))
    {
        line.hash(&mut hasher);
    }
    hasher.finish()
}

/// Fingerprint of the cloud MCP sign-ins the website wrote. Claude connects MCP servers only at start, so a new
/// sign-in restarts an idle agent before its next prompt (#1175). Token refreshes never change it.
pub(super) fn mcp_login(config: &Config) -> u64 {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    fs::read(config.state_dir.join("claude-mcp-signins"))
        .ok()
        .hash(&mut hasher);
    hasher.finish()
}

/// `shell` is a terminal: the user's own ANTHROPIC_ variables stay there for their apps.
pub(super) fn profile_env(
    command: &mut Command,
    config: &Config,
    profile: &HarnessConfig,
    shell: bool,
) {
    // Setting this even to ~/.claude relocates ~/.claude.json and hides native user settings.
    if profile.home != config.account_home.join(".claude") {
        command.env("CLAUDE_CONFIG_DIR", &profile.home);
    }
    // Cloudroom matches the Mac's Claude version (ADR 0133); Claude's own updater must not move it.
    command.env("DISABLE_AUTOUPDATER", "1");
    // Claude's commands run in a non-login bash; Core's hook gives its first one what Codex's `bash -lc` sees (#4247).
    if !shell {
        command.env("CLOUDROOM_LOGIN_ENV", "1");
        for name in ["DISABLE_TELEMETRY", "DISABLE_ERROR_REPORTING"] {
            if !command
                .as_std()
                .get_envs()
                .any(|(k, v)| k == name && v.is_some())
            {
                command.env(name, "1");
            }
        }
    }
    // Claude prefers an API key over a subscription token, so pass only one. A key the user saved in Cloud
    // environment settings for their app must not replace the login saved here either (#1340).
    let key = fs::read_to_string(key_path(config)).unwrap_or_default();
    if !key.trim().is_empty() {
        if !shell {
            hide_app_keys(command);
        }
        command.env("ANTHROPIC_API_KEY", key.trim());
    } else if let Ok(saved) = fs::read_to_string(token_path(config)) {
        let mut lines = saved.lines().map(str::trim);
        if let Some(token) = lines.next().filter(|s| !s.is_empty()) {
            if !shell {
                hide_app_keys(command);
            }
            command.env("CLAUDE_CODE_OAUTH_TOKEN", token);
        }
        // Without the plan, Claude hides plan-only models such as Opus 1M.
        if let Some(plan) = lines.next().filter(|s| !s.is_empty()) {
            command.env("CLAUDE_CODE_SUBSCRIPTION_TYPE", plan);
        }
    }
}

/// Claude bills an Anthropic key from its environment before the login saved here, so the user's own keys from
/// Cloud environment settings move to CLOUDROOM_APP_ names Claude doesn't read. Core's agent-shell hook and its Node
/// and Python preloads move them back in the commands and MCP servers Claude runs, so the user's app keeps its key
/// (#1340). Without them (no helpers, or the user's own CLAUDE_ENV_FILE), nothing moves. CLAUDECODE marks Claude's
/// children, so a CLAUDECODE from Cloud environment settings never reaches Claude itself.
fn hide_app_keys(command: &mut Command) {
    let get = |command: &Command, name: &str| {
        let mut envs = command.as_std().get_envs();
        envs.find(|(key, _)| *key == name)
            .and_then(|(_, value)| value.map(ToOwned::to_owned))
    };
    // The helpers bring CLAUDE_ENV_FILE, NODE_OPTIONS and PYTHONPATH together. The user's own NODE_OPTIONS and
    // PYTHONPATH keep Core's ahead (`super::command`); their own CLAUDE_ENV_FILE replaces Core's.
    let hook = super::linux::agent_env()
        .iter()
        .find(|(name, _)| *name == "CLAUDE_ENV_FILE");
    if hook.is_none_or(|(_, hook)| {
        get(command, "CLAUDE_ENV_FILE").is_none_or(|own| own != hook.as_str())
    }) {
        return;
    }
    command.env_remove("CLAUDECODE");
    for name in ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"] {
        if let Some(value) = get(command, name) {
            command
                .env(format!("CLOUDROOM_APP_{name}"), value)
                .env_remove(name);
        }
    }
}

/// Logged in or out, or why `auth status` gave no answer: a reason word, never Claude's own output (#1222).
pub(super) async fn auth_ready(config: &Config, seconds: u64) -> Result<bool, &'static str> {
    let (code, bytes) = run_output(config, &["auth", "status", "--json"], seconds)
        .await
        .map_err(|error| match error.kind() {
            io::ErrorKind::TimedOut => "check_timeout",
            _ => "check_failed",
        })?;
    let logged_in = serde_json::from_slice::<Value>(&bytes)
        .ok()
        .and_then(|value| value["loggedIn"].as_bool());
    match (code, logged_in) {
        (Some(0), Some(true)) => Ok(true),
        (Some(1), Some(false)) => Ok(false),
        (Some(0 | 1), _) => Err("check_bad_response"),
        _ => Err("check_bad_exit"),
    }
}

/// One tiny real request with the exact model and effort. `auth status` can report
/// "logged in" for a token Anthropic rejects, so Teleport verifies with inference.
pub(super) async fn probe(config: &Config, model: &str, reasoning: Option<&str>) -> io::Result<()> {
    // The prompt goes first: `--tools` takes a list and would swallow a trailing prompt.
    let mut args = vec![
        "-p",
        "Reply with exactly: OK",
        "--model",
        model,
        "--output-format",
        "json",
        "--no-session-persistence",
        "--tools",
        "",
        "--settings",
        r#"{"disableAllHooks":true}"#,
    ];
    args.extend(PROBE_SOURCES);
    if let Some(effort) = reasoning.filter(|effort| *effort != "none") {
        args.extend(["--effort", effort]);
    }
    let (_, value) = run_json(config, &args, 40).await?;
    if value["is_error"] == false {
        return Ok(());
    }
    Err(io::Error::other(format!(
        "Claude rejected a test request with model {model}: {}",
        result_error(&value)
    )))
}

/// Run the configured Claude CLI as the agent and parse its single JSON reply.
async fn run_json(
    config: &Config,
    args: &[&str],
    seconds: u64,
) -> io::Result<(Option<i32>, Value)> {
    let (code, bytes) = run_output(config, args, seconds).await?;
    let value: Value = serde_json::from_slice(&bytes)
        .map_err(|_| io::Error::other("Claude returned an unreadable response"))?;
    Ok((code, value))
}

/// Run the configured Claude CLI as the agent and return its exit code and stdout.
pub(super) async fn run_output(
    config: &Config,
    args: &[&str],
    seconds: u64,
) -> io::Result<(Option<i32>, Vec<u8>)> {
    use tokio::io::AsyncReadExt;
    let profile = config
        .harnesses
        .get(&super::Kind::Claude)
        .ok_or_else(|| io::Error::other("Claude is not configured"))?;
    let mut command = super::command(&profile.binary, config);
    profile_env(&mut command, config, profile, false);
    command.args(args).stderr(std::process::Stdio::null());
    let group = config
        .storage
        .as_ref()
        .map(|policy| {
            let group = super::linux::Workload::create(policy)?;
            group.attach(&mut command, policy)?;
            Ok::<_, io::Error>(group)
        })
        .transpose()?;
    let mut child = command.spawn()?;
    let mut stdout = child.stdout.take().unwrap().take(65537);
    let result = tokio::time::timeout(std::time::Duration::from_secs(seconds), async {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).await?;
        if bytes.len() > 65536 {
            return Err(io::Error::other("Claude response too large"));
        }
        Ok((child.wait().await?.code(), bytes))
    })
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "Claude did not answer in time"))
    .and_then(|r| r);
    let _ = child.kill().await;
    let _ = child.wait().await;
    if let Some(group) = group {
        group.stop().await?;
    }
    result
}

pub(super) async fn initialize(handle: &Handle) -> io::Result<Value> {
    let info = handle.call("initialize", json!({"hooks":{"SubagentStart":[{"hookCallbackIds":["cloudroom-native-child"]}]},"sdkMcpServers":["cloudroom"]})).await?;
    if info["hooks_applied"] != true {
        return Err(io::Error::other(
            "Claude did not register the managed-delegation hook",
        ));
    }
    Ok(info)
}

pub(super) fn model_catalog(value: &Value) -> io::Result<Vec<super::Model>> {
    let entries = value["models"]
        .as_array()
        .ok_or_else(|| io::Error::other("missing Claude model catalog"))?;
    let mut models = Vec::<super::Model>::new();
    for entry in entries {
        let mut levels: Vec<String> = entry["supportedEffortLevels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        if entry["supportsEffort"] != true && levels.is_empty() {
            levels.push("none".into());
        }
        for name in [entry["value"].as_str(), entry["resolvedModel"].as_str()]
            .into_iter()
            .flatten()
        {
            if !models.iter().any(|model| model.model == name) {
                models.push(super::Model {
                    model: name.into(),
                    reasoning_levels: levels.clone(),
                    hidden: entry["resolvedModel"]
                        .as_str()
                        .is_some_and(|exact| exact != name),
                    ..Default::default()
                });
            }
        }
    }
    Ok(models)
}

pub(super) async fn start(handle: &Handle) -> io::Result<String> {
    let info = initialize(handle).await?;
    // `none` runs any model without an effort override; a start picks it for a model without effort (#1059).
    if let Some(reasoning) = handle.reasoning.as_deref().filter(|r| *r != "none") {
        // A resume keeps the nearest supported effort. New sessions send the user's exact choice.
        let level = if handle.resume.is_some() {
            super::fit_reasoning(
                super::Kind::Claude,
                &model_catalog(&info)?,
                &handle.profile.model,
                reasoning,
            )
        } else {
            Some(reasoning.to_owned())
        };
        if let Some(level) = level.filter(|level| level != "none") {
            handle
                .call(
                    "apply_flag_settings",
                    json!({"settings":{"effortLevel":level,"fastMode":false}}),
                )
                .await?;
        }
    }
    let mut text = "Automatic Cloudroom note: this session has started or resumed. Messages after this note come from the user.".to_owned();
    if let Some(note) = &handle.start_note {
        text = format!("{text}\n{note}");
    }
    handle.call("bootstrap", json!({ "text": text })).await?;
    let id = handle.native()?;
    let path = transcript(&handle.profile, &id)?;
    let file = validate(&handle.profile, &path, &id, handle.file_identity)?;
    file.sync_all()?;
    files::open_directory(
        &handle.profile.home.join("projects"),
        path.parent().unwrap(),
        handle.file_identity,
    )?
    .sync_all()?;
    Ok(id)
}

/// Returns a warning for each selected skill that could not load.
pub(super) async fn send(handle: &Handle, request: &str, input: &Value) -> io::Result<Vec<Value>> {
    let text = input["text"].as_str().unwrap_or_default();
    if text.split_whitespace().next() == Some("/fast") {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Claude Fast mode is disabled",
        ));
    }
    let expand = |fallback| {
        let reader = handle.clone();
        let payload = input.clone();
        tokio::task::spawn_blocking(move || {
            super::claude_skills::expand(&reader, &payload, fallback)
        })
    };
    let (mut text, mut warnings) = expand(false).await.map_err(io::Error::other)??;
    // A new thread's first message can arrive before its project lands, so a project skill can look missing.
    // Only the retry loads a same-named copy of another origin, for a tag picked in another project (#3113).
    if !warnings.is_empty() {
        crate::workspace::files::settle(&handle.repository, SKILL_WAIT).await;
        (text, warnings) = expand(true).await.map_err(io::Error::other)??;
    }
    // A model picked since the last prompt runs from this one on, in the same session, as Local's Claude does.
    if let Some(model) = input["model"].as_str()
        && model != handle.live_model()
    {
        handle
            .call("set_model", json!({"model":model}))
            .await
            .map_err(|error| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("Claude could not switch to {model}: {error}"),
                )
            })?;
        handle.set_live_model(model);
    }
    let mut settings = json!({"fastMode":false,"effortLevel":null});
    if let Some(reasoning) = input["reasoning"].as_str().or(handle.reasoning.as_deref()) {
        settings["effortLevel"] = if reasoning == "none" {
            Value::Null
        } else {
            json!(reasoning)
        };
    }
    let auto_compact_window = input["auto_compact_window"]
        .as_u64()
        .filter(|&w| w >= 100_000);
    // Claude ignores top-level `autoCompactWindow` in `apply_flag_settings`; `env` updates it live.
    if let Some(window) = auto_compact_window {
        settings["env"] = json!({"CLAUDE_CODE_AUTO_COMPACT_WINDOW": window.to_string()});
    } else if handle.auto_compact_window().is_some() {
        settings["env"] = json!({"CLAUDE_CODE_AUTO_COMPACT_WINDOW": ""});
    }
    handle
        .call("apply_flag_settings", json!({"settings":settings}))
        .await?;
    if handle.note_auto_compact_window(auto_compact_window) {
        let model = handle.live_model();
        match auto_compact_window {
            Some(window) => {
                eprintln!("Claude autoCompactWindow={window} (model={model}, request={request})")
            }
            None => eprintln!(
                "Claude autoCompactWindow=default (cleared, model={model}, request={request})"
            ),
        }
    }
    // Attachments staged by Workspace go as notes Claude opens with its Read tool, as Local's Claude does. Read
    // shrinks each photo, so an accepted batch never has to fit one 16 MiB native frame as base64 (#1122).
    let images = (input["content"].as_array().into_iter().flatten())
        .filter(|part| matches!(part["type"].as_str(), Some("image" | "localImage")))
        .filter_map(|part| part["path"].as_str().or_else(|| part["url"].as_str()))
        .map(|path| (true, path));
    let attachments = (input["attachments"].as_array().into_iter().flatten())
        .filter_map(|a| a["path"].as_str().map(|path| (a["kind"] == "image", path)));
    for (image, path) in images.chain(attachments) {
        if !text.is_empty() {
            text.push('\n');
        }
        text.push_str(&if image {
            format!("[Attached image: {path}] Use the Read tool to view it.")
        } else {
            format!("[Attached file: {path}] Use the Read tool to inspect it.")
        });
    }
    if text.is_empty() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Claude prompt is empty",
        ));
    }
    handle
        .process
        .call(
            "prompt",
            json!({"model":handle.live_model(),"content":[{"type":"text","text":text}]}),
            Some(request),
        )
        .await?;
    Ok(warnings)
}

pub(super) async fn compact(handle: &Handle) -> io::Result<()> {
    handle.call("compact", json!({"text":"/compact"})).await?;
    Ok(())
}

pub(super) async fn notice(handle: &Handle, text: &str) -> io::Result<()> {
    handle.call("notice", json!({"text":text})).await?;
    Ok(())
}

/// A message sent mid-turn. Human steers (`interrupt: true`) abort the active turn first so Claude
/// responds immediately; background child notices (`interrupt: false`) keep soft-queuing.
pub(super) async fn steer(
    handle: &Handle,
    request: &str,
    text: &str,
    interrupt: bool,
) -> io::Result<()> {
    let _control = handle.controls.lock().await;
    handle
        .process
        .control(
            if interrupt {
                "steer_interrupt"
            } else {
                "steer"
            },
            json!({"content":[{"type":"text","text":text}]}),
            request,
        )
        .await?;
    Ok(())
}

pub(super) async fn interrupt(handle: &Handle, request: &str) -> io::Result<()> {
    let response = handle
        .process
        .control("interrupt", json!({"cancel_queued":true}), request)
        .await?;
    if !response["still_queued"]
        .as_array()
        .is_some_and(Vec::is_empty)
    {
        return Err(io::Error::other(
            "Claude did not confirm cancellation of its native queue",
        ));
    }
    Ok(())
}

pub(super) async fn child_result(handle: &Handle, request: &str, result: Value) -> io::Result<()> {
    handle
        .process
        .control("child_result", result, request)
        .await?;
    Ok(())
}

pub(super) fn transcript(profile: &HarnessConfig, id: &str) -> io::Result<PathBuf> {
    if id.len() != 36 || !id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-') {
        return Err(io::Error::other("invalid Claude session identity"));
    }
    let root = profile.home.join("projects");
    let mut found = None;
    for entry in fs::read_dir(&root)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let path = entry.path().join(format!("{id}.jsonl"));
        if path.try_exists()? {
            if found.is_some() {
                return Err(io::Error::other("ambiguous Claude session identity"));
            }
            found = Some(path);
        }
    }
    found.ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "Claude transcript is missing"))
}

/// The next whole transcript line. Lines over MAX_LINE are read past (#375): a scan that needed one fails as not found.
fn next_line(reader: &mut impl BufRead) -> io::Result<Option<String>> {
    loop {
        let mut raw = Vec::new();
        let n = (&mut *reader)
            .take((MAX_LINE + 1) as u64)
            .read_until(b'\n', &mut raw)?;
        if n == 0 {
            return Ok(None);
        }
        let ended = raw.last() == Some(&b'\n');
        if n > MAX_LINE {
            if !ended && files::skip_line(reader)?.is_none() {
                return Err(io::Error::other("invalid Claude transcript"));
            }
            continue;
        }
        if !ended {
            return Err(io::Error::other("invalid Claude transcript"));
        }
        return String::from_utf8(raw).map(Some).map_err(io::Error::other);
    }
}

pub(super) fn validate(
    profile: &HarnessConfig,
    path: &Path,
    id: &str,
    identity: files::Identity,
) -> io::Result<File> {
    let mut file = files::open(&profile.home.join("projects"), path, identity)?;
    let mut reader = BufReader::new(&mut file);
    while let Some(raw) = next_line(&mut reader)? {
        let value: Value = serde_json::from_str(&raw)?;
        if value["sessionId"] == id && value["type"] == "user" {
            return Ok(file);
        }
    }
    Err(io::Error::other("Claude transcript identity is missing"))
}

/// Fork the whole conversation, through the native fork flag.
pub(super) fn fork_tip(handle: &Handle) -> io::Result<(Resume, String)> {
    let id = handle.native()?;
    let path = transcript(&handle.profile, &id)?;
    validate(&handle.profile, &path, &id, handle.file_identity)?;
    Ok((resume(handle, id, path), String::new()))
}

fn resume(handle: &Handle, id: String, path: PathBuf) -> Resume {
    Resume {
        id,
        path,
        cursor: Value::Null,
        model: Some(handle.profile.model.clone()),
        provider: handle.profile.provider.clone(),
        reasoning: handle.reasoning.clone(),
    }
}

/// Fork just before a user checkpoint, through the native resume/fork flags.
pub(super) fn fork_source(handle: &Handle, before: &str) -> io::Result<(Resume, String)> {
    let id = handle.native()?;
    let path = transcript(&handle.profile, &id)?;
    let saved = resume(handle, id, path);
    let parent = fork_checkpoint(&handle.profile, &saved, before, handle.file_identity, false)?;
    Ok((saved, parent))
}

/// Resolve an inclusive assistant message or the parent of a user rewind point.
pub(super) fn fork_checkpoint(
    profile: &HarnessConfig,
    saved: &Resume,
    checkpoint: &str,
    identity: files::Identity,
    inclusive: bool,
) -> io::Result<String> {
    let file = validate(profile, &saved.path, &saved.id, identity)?;
    let mut reader = BufReader::new(file);
    reader.seek(SeekFrom::Start(0))?;
    while let Some(raw) = next_line(&mut reader)? {
        let value: Value = serde_json::from_str(&raw)?;
        if value["uuid"] != checkpoint {
            continue;
        }
        if inclusive && value["type"] == "assistant" && value["isSidechain"] != true {
            return Ok(checkpoint.to_owned());
        }
        if !inclusive && value["type"] == "user" && value["isMeta"] != true {
            let parent = value["parentUuid"].as_str().ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Claude checkpoint has no saved parent",
                )
            })?;
            return Ok(parent.into());
        }
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        "Claude rewind checkpoint not found",
    ))
}

struct UserCall {
    id: u64,
    kind: String,
}
struct ChildCall {
    wire: String,
    rpc: Value,
}
struct SteerInterrupt {
    call_id: u64,
    ctrl_id: String,
    wire: String,
    frame: Value,
    request: String,
    aborted_result: bool,
}

pub(super) struct Protocol {
    profile: HarnessConfig,
    pub(super) live_model: Arc<Mutex<String>>,
    native: String,
    input_namespace: String,
    identity: files::Identity,
    capture: Capture,
    active: Option<(String, String)>,
    users: HashMap<String, UserCall>,
    children: HashMap<String, ChildCall>,
    reply: Option<(u64, Value, Option<String>)>,
    pending_frames: Vec<Value>,
    steer_interrupt: Option<SteerInterrupt>,
    interrupting: bool,
    compacted: bool,
    bootstrapped: bool,
    close_confirmed: bool,
    // Core asked Claude to stop (`close`): a turn this cuts ends with Claude's opaque `[ede_diagnostic]` (#1967).
    closing: bool,
    last_result_failed: bool,
    // Claude rejected the saved login in this turn.
    login_rejected: bool,
    credit_error: Option<String>,
    // Claude's plan limit rejected this turn: when it resets, if Claude said (ms), and whether it is the account's
    // (not one model's own window).
    limit: Option<(Option<u64>, bool)>,
    // The last credits signal sent (its reset, and when), so a reset is reported once and an unknown one rarely.
    credits: Option<(Option<u64>, std::time::Instant)>,
    // Claude's latest word on the account: on credits until this reset. Claude Code sends its limits only when they
    // change (2.1.304), so each turn hears that word again (`recheck`).
    overage: Option<Option<u64>>,
    recheck: bool,
    // Last emitted rate-limit snapshot in this turn, so multi-tool turns don't repeat identical records.
    last_rate_limits: Option<Value>,
    // Whether this process reported its plan fine since its last credits signal.
    plan_ok_sent: bool,
    message_id: String,
    blocks: HashMap<u64, Value>,
    streamed: HashSet<String>,
    tools: HashMap<String, String>,
    // Running Skill calls: a forked skill runs as Claude's own subagent inside the call. Unlike `tools`, steering keeps them.
    skills: HashSet<String>,
    // The last model call's prompt size; `result.usage` sums every call in the turn.
    context: Option<u64>,
}
impl Protocol {
    pub(super) fn new(
        profile: &HarnessConfig,
        id: String,
        saved: Option<&Resume>,
        identity: files::Identity,
    ) -> io::Result<Self> {
        Ok(Self {
            profile: profile.clone(),
            live_model: Arc::new(Mutex::new(profile.model.clone())),
            native: id,
            input_namespace: uuid()?,
            identity,
            capture: Capture::new(profile, saved, identity),
            active: None,
            users: HashMap::new(),
            children: HashMap::new(),
            reply: None,
            pending_frames: Vec::new(),
            steer_interrupt: None,
            interrupting: false,
            compacted: false,
            bootstrapped: false,
            close_confirmed: false,
            closing: false,
            last_result_failed: false,
            login_rejected: false,
            credit_error: None,
            limit: None,
            credits: None,
            overage: None,
            recheck: false,
            last_rate_limits: None,
            plan_ok_sent: false,
            message_id: String::new(),
            blocks: HashMap::new(),
            streamed: HashSet::new(),
            tools: HashMap::new(),
            skills: HashSet::new(),
            context: None,
        })
    }
    fn track(&mut self, id: &str, name: &str) {
        if name == "Skill" {
            self.skills.insert(id.into());
        }
        self.tools.insert(id.into(), name.into());
    }
    fn close_open_blocks(&mut self, events: &mut Vec<Event>) {
        for (_, block) in self.blocks.drain() {
            if block["item_type"] != "tool_use" {
                events.push(Event::Record {
                    kind: "item_completed",
                    data: block,
                    native: None,
                });
            }
        }
    }
    fn reply_control(id: &str, response: Value) -> Value {
        json!({"type":"control_response","response":{"subtype":"success","request_id":id,"response":response}})
    }
    fn mcp(&mut self, value: &Value, state: &Progress) -> io::Result<Vec<Event>> {
        let request = &value["request"];
        let wire = value["request_id"]
            .as_str()
            .ok_or_else(|| io::Error::other("missing Claude control identity"))?;
        let message = &request["message"];
        if wire.len() > 48
            || wire.is_empty()
            || !wire.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(io::Error::other("invalid Claude control identity"));
        }
        let result = match message["method"].as_str() {
            Some("initialize") => {
                json!({"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"cloudroom","version":env!("CARGO_PKG_VERSION")}})
            }
            Some("notifications/initialized") => json!({}),
            Some("tools/list") => {
                json!({"tools":[{"name":"delegate","description":"Run a separately managed Cloudroom child agent in this workspace. Returns its result and session ID. The child has independent history and controls.","inputSchema":{"type":"object","properties":{"prompt":{"type":"string","minLength":1,"maxLength":crate::session::MAX_PROMPT}},"required":["prompt"],"additionalProperties":false}}]})
            }
            Some("tools/call") if message["params"]["name"] == "delegate" => {
                let prompt = message["params"]["arguments"]["prompt"]
                    .as_str()
                    .filter(|p| !p.trim().is_empty() && p.len() <= crate::session::MAX_PROMPT);
                if let (Some(prompt), Some((_, active))) = (
                    prompt,
                    self.active.as_ref().filter(|(_, active)| {
                        state.request.as_ref() == Some(active) && !state.finished
                    }),
                ) {
                    if self.children.contains_key(wire) {
                        return Ok(vec![]);
                    }
                    self.children.insert(
                        wire.into(),
                        ChildCall {
                            wire: wire.into(),
                            rpc: message["id"].clone(),
                        },
                    );
                    return Ok(vec![Event::ChildRequest(super::ChildRequest {
                        request: active.clone(),
                        id: wire.into(),
                        tool_call_id: wire.into(),
                        prompt: prompt.into(),
                    })]);
                }
                json!({"isError":true,"content":[{"type":"text","text":"Delegation requires an active parent and a non-empty prompt of at most 262144 bytes."}]})
            }
            _ => {
                json!({"isError":true,"content":[{"type":"text","text":"Unsupported Cloudroom tool operation"}]})
            }
        };
        let response = if message.get("id").is_some() {
            json!({"jsonrpc":"2.0","id":message["id"],"result":result})
        } else {
            json!({})
        };
        self.pending_frames
            .push(Self::reply_control(wire, json!({"mcp_response":response})));
        Ok(vec![])
    }
}

impl Adapter for Protocol {
    fn validate(&self, method: &str, params: &Value) -> io::Result<()> {
        if matches!(method, "prompt" | "steer" | "steer_interrupt") {
            let frame = json!({"type":"user","uuid":self.input_namespace,"session_id":self.native,"parent_tool_use_id":null,"message":{"role":"user","content":params["content"]},"isSynthetic":false,"shouldQuery":true});
            if serde_json::to_vec(&frame)?.len() + 1 > MAX_LINE {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Claude prompt exceeds the native frame limit",
                ));
            }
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
        if method == "steer_interrupt" {
            let wire = format!("{}{:012x}", &self.input_namespace[..24], id);
            let frame = json!({"type":"user","uuid":wire,"session_id":self.native,"parent_tool_use_id":null,"message":{"role":"user","content":params["content"]},"isSynthetic":false,"shouldQuery":true});
            let ctrl_id = format!("steer-int-{id}");
            let active_request = state
                .request
                .clone()
                .or_else(|| self.active.as_ref().map(|(_, r)| r.clone()))
                .unwrap_or_default();
            self.steer_interrupt = Some(SteerInterrupt {
                call_id: id,
                ctrl_id: ctrl_id.clone(),
                wire,
                frame,
                request: active_request,
                aborted_result: false,
            });
            // Plain interrupt (no cancel_queued): aborts the active turn without dropping queued child notices.
            return json!({"type":"control_request","request_id":ctrl_id,"request":{"subtype":"interrupt"}});
        }
        if matches!(
            method,
            "prompt" | "steer" | "bootstrap" | "notice" | "compact"
        ) {
            // Usage and compaction must follow the model accepted by set_model.
            if method == "prompt"
                && let Some(model) = params["model"].as_str()
            {
                model.clone_into(&mut self.profile.model);
            }
            let wire = format!("{}{:012x}", &self.input_namespace[..24], id);
            self.users.insert(
                wire.clone(),
                UserCall {
                    id,
                    kind: method.into(),
                },
            );
            if let Some(request) = request {
                self.active = Some((wire.clone(), request.into()));
                // Each turn hears about credits again, so a guarded turn is stopped even if an earlier one saw them.
                self.recheck = true;
                self.last_rate_limits = None;
                self.interrupting = false;
                self.blocks.clear();
                self.streamed.clear();
                self.tools.clear();
            }
            if method == "compact" {
                self.compacted = false;
            }
            return json!({"type":"user","uuid":wire,"session_id":self.native,"parent_tool_use_id":null,"message":{"role":"user","content":params.get("content").cloned().unwrap_or_else(||json!(params["text"]))},"isSynthetic":matches!(method,"notice"|"bootstrap"),"shouldQuery":!matches!(method,"notice"|"bootstrap")});
        }
        if method == "interrupt" {
            self.interrupting = true;
        }
        if method == "child_result"
            && let Some(child) = params["id"]
                .as_str()
                .and_then(|id| self.children.remove(id))
        {
            let result = json!({"isError":params.get("error").is_some(),"content":[{"type":"text","text":params.to_string()}]});
            // The CLI echoes a control response, allowing the driver to acknowledge delivery.
            self.users.insert(
                child.wire.clone(),
                UserCall {
                    id,
                    kind: "child_result".into(),
                },
            );
            return Self::reply_control(
                &child.wire,
                json!({"mcp_response":{"jsonrpc":"2.0","id":child.rpc,"result":result}}),
            );
        }
        let mut request = params;
        request["subtype"] = json!(method);
        json!({"type":"control_request","request_id":id.to_string(),"request":request})
    }
    fn receive(
        &mut self,
        value: &Value,
        raw: String,
        state: &mut Progress,
    ) -> io::Result<Vec<Event>> {
        self.reply = None;
        self.pending_frames.clear();
        let mut events = vec![];
        let kind = value["type"].as_str().unwrap_or("");
        // Not on a control message, whose replies may drop these events: the next message carries them.
        if !kind.starts_with("control_") && std::mem::take(&mut self.recheck) {
            match self.overage {
                Some(Some(at)) if at <= crate::observability::now_ms() => self.overage = None,
                Some(resets) => {
                    self.credits = Some((resets, std::time::Instant::now()));
                    self.plan_ok_sent = false;
                    events.push(super::plan_credits("claude-code", resets));
                }
                None => {}
            }
        }
        if kind == "control_request" {
            if value["request"]["subtype"] == "mcp_message"
                && value["request"]["server_name"] == "cloudroom"
            {
                return self.mcp(value, state);
            }
            let id = value["request_id"]
                .as_str()
                .ok_or_else(|| io::Error::other("missing Claude control identity"))?;
            if value["request"]["subtype"] == "hook_callback" && !self.skills.is_empty() {
                self.pending_frames
                    .push(Self::reply_control(id, json!({"continue":true})));
                return Ok(events);
            }
            // Full access, like a Local thread: allow what a Claude ask rule would prompt for. The Command Guard's hook denies first.
            if value["request"]["subtype"] == "can_use_tool" {
                let allow = json!({"behavior":"allow","updatedInput":value["request"]["input"]});
                self.pending_frames.push(Self::reply_control(id, allow));
                return Ok(events);
            }
            let response = if value["request"]["subtype"] == "hook_callback" {
                json!({"continue":false,"stopReason":"Native Claude subagents are disabled. Start a managed child thread with `room-cli thread spawn`."})
            } else {
                json!({"behavior":"deny","message":"Interactive requests are unsupported. Ask the user in ordinary chat."})
            };
            self.pending_frames.push(Self::reply_control(id, response));
            return Ok(vec![Event::Record {
                kind: "interaction_cancelled",
                data: json!({"harness":"claude-code","reason":"native interaction unsupported"}),
                native: None,
            }]);
        }
        if kind == "control_response" {
            let response = &value["response"];
            if let Some(wire) = response["request_id"].as_str() {
                if self
                    .steer_interrupt
                    .as_ref()
                    .is_some_and(|pending| pending.ctrl_id == wire)
                {
                    let pending = self.steer_interrupt.take().unwrap();
                    if response["subtype"] == "success" && !self.interrupting {
                        self.users.insert(
                            pending.wire.clone(),
                            UserCall {
                                id: pending.call_id,
                                kind: "steer".into(),
                            },
                        );
                        self.active = Some((pending.wire, pending.request));
                        self.recheck = true;
                        self.pending_frames.push(pending.frame);
                    } else {
                        let error = if self.interrupting {
                            "turn was interrupted".to_owned()
                        } else {
                            response["error"]
                                .as_str()
                                .map_or_else(|| response.to_string(), str::to_owned)
                        };
                        self.reply =
                            Some((pending.call_id, response["response"].clone(), Some(error)));
                        if pending.aborted_result {
                            let status = if self.interrupting {
                                "interrupted"
                            } else {
                                "completed"
                            };
                            events.extend(state.finished(status, None));
                            self.active = None;
                            self.children.clear();
                        }
                    }
                    return Ok(events);
                }
                let id = wire
                    .parse::<u64>()
                    .ok()
                    .or_else(|| self.users.remove(wire).map(|call| call.id));
                if let Some(id) = id {
                    self.reply = Some((
                        id,
                        response["response"].clone(),
                        (response["subtype"] != "success").then(|| {
                            response["error"]
                                .as_str()
                                .map_or_else(|| response.to_string(), str::to_owned)
                        }),
                    ));
                }
            }
            return Ok(events);
        }
        // Long tools emit a 30s heartbeat whose parent_tool_use_id is the tool itself, not a subagent.
        if kind == "tool_progress" {
            return Ok(events);
        }
        if let Some(parent) = value["parent_tool_use_id"].as_str() {
            // A forked skill's subagent: its result returns as the Skill call's own result.
            if self.skills.contains(parent) {
                return Ok(events);
            }
            return Err(io::Error::other("unmanaged Claude subagent emitted output"));
        }
        if let Some(id) = value["session_id"].as_str()
            && id != self.native
        {
            return Err(io::Error::other("Claude session identity changed"));
        }
        if kind == "system" && value["subtype"] == "init" {
            let caps = value["capabilities"]
                .as_array()
                .ok_or_else(|| io::Error::other("Claude CLI lacks required capabilities"))?;
            if !["msg_lifecycle_v1", "interrupt_cancel_queued_v1"]
                .iter()
                .all(|c| caps.iter().any(|v| v == c))
            {
                return Err(io::Error::other(
                    "Claude CLI lacks request lifecycle or queue cancellation support",
                ));
            }
            if value["permissionMode"] != "bypassPermissions" || value["fast_mode_state"] == "on" {
                return Err(io::Error::other(
                    "Claude launch permissions or Fast mode differ from the requested configuration",
                ));
            }
            state.native = Some(self.native.clone());
            state.model = value["model"].as_str().map(str::to_owned);
        }
        if kind == "command_lifecycle"
            && let Some(wire) = value["command_uuid"].as_str()
            && let Some(call) = self.users.get(wire)
        {
            let lifecycle = value["state"].as_str();
            if call.kind != "bootstrap"
                && matches!(lifecycle, Some("queued" | "rejected" | "cancelled"))
            {
                self.reply = Some((
                    call.id,
                    Value::Null,
                    (lifecycle != Some("queued"))
                        .then(|| format!("command was {}", value["state"])),
                ));
            }
            let is_active = self.active.as_ref().is_some_and(|(id, _)| id == wire);
            if lifecycle == Some("started") && is_active {
                events.extend(state.started());
                if call.kind != "steer" {
                    events.push(Event::Record {
                        kind: "checkpoint",
                        data: json!({"kind":"message","id":wire,"request_id":state.request}),
                        native: None,
                    });
                }
            } else if matches!(lifecycle, Some("rejected" | "cancelled"))
                && call.kind == "steer"
                && is_active
            {
                // Stop cancelled (or Claude rejected) the active hard-steer before it ran; finish the turn now
                // because the cut-off turn's result no longer matches `self.active`.
                self.users.remove(wire);
                self.close_open_blocks(&mut events);
                let status = if self.interrupting {
                    "interrupted"
                } else {
                    "failed"
                };
                let error = (!self.interrupting).then(|| format!("command was {}", value["state"]));
                events.extend(state.finished(status, error));
                self.active = None;
                self.children.clear();
            }
        }
        // Claude's whole list of background tasks, sent on each change. A count of processes can miss them (#1216).
        if kind == "system" && value["subtype"] == "background_tasks_changed" {
            // Shell commands and command Monitors are `local_bash`, which alone keeps the agent awake. Every Monitor
            // ends with Claude's process, so restart notes name them all, by ID only (#2268).
            let tasks: Vec<_> = value["tasks"].as_array().into_iter().flatten().collect();
            let bash = tasks.iter().any(|task| task["task_type"] == "local_bash");
            let tasks = (tasks.into_iter())
                .filter(|t| {
                    matches!(
                        t["task_type"].as_str(),
                        Some("local_bash" | "monitor_ws" | "monitor_mcp")
                    )
                })
                .map(|task| task["task_id"].as_str().unwrap_or_default().to_owned())
                .collect();
            events.push(Event::Background {
                bash,
                tasks,
                closing: self.closing,
            });
        }
        if kind == "system" && value["subtype"] == "compact_boundary" {
            self.compacted = true;
            self.context = value["compact_metadata"]["post_tokens"].as_u64();
        }
        // Claude starts its own turn when a background task or wakeup fires. Track it like a prompt.
        if self.active.is_none()
            && kind == "stream_event"
            && value["event"]["type"] == "message_start"
            && !self.users.values().any(|call| call.kind == "compact")
        {
            let request = format!("auto_{}", uuid()?);
            self.active = Some((String::new(), request.clone()));
            self.interrupting = false;
            self.streamed.clear();
            self.tools.clear();
            *state = Progress {
                native: state.native.clone(),
                model: state.model.clone(),
                request: Some(request),
                auto: true,
                ..Progress::default()
            };
            events.extend(state.started());
        }
        let request = self.active.as_ref().map(|(_, id)| id.clone());
        // Claude's safeguards flagged a message and Claude retried on another model, kept for the rest of this run
        // (`local`: this reply only). The thread's chosen model stays for its next run; this says which model answered.
        if kind == "system"
            && value["subtype"] == "model_refusal_fallback"
            && let Some(model) = value["fallback_model"].as_str()
        {
            let span = if value["scope"] == "local" {
                "this reply"
            } else {
                model.clone_into(&mut self.profile.model);
                model.clone_into(&mut self.live_model.lock().unwrap());
                "the rest of this run"
            };
            events.push(Event::Record {
                kind: "model_fallback",
                data: json!({"harness":"claude-code","request_id":request,"original_model":value["original_model"],
                    "fallback_model":model,"message":format!("Claude switched to {model} for {span}.")}),
                native: None,
            });
        }
        // Claude sends the transcript UUID on the assistant frame, adjacent to the streamed
        // block's stop. Only a whole, root text message is an independent fork point.
        let checkpoint = (kind == "assistant"
            && value["parent_tool_use_id"].is_null()
            && value["error"].is_null()
            && value["isReplay"] != true)
            .then(|| value["uuid"].as_str())
            .flatten()
            .filter(|id| !id.is_empty());
        if let Some(uuid) = checkpoint
            && value["message"]["id"] == self.message_id
            && let Some([block]) = value["message"]["content"].as_array().map(Vec::as_slice)
            && block["type"] == "text"
        {
            let mut candidates = self
                .blocks
                .values_mut()
                .filter(|item| item["item_type"] == "text" && item["text"] == block["text"]);
            if let Some(item) = candidates.next()
                && candidates.next().is_none()
            {
                item["provider_checkpoint_id"] = json!(uuid);
            }
        }
        let mut data = json!({"harness":"claude-code","type":kind,"request_id":request});
        let mut keep = true;
        let event_kind = if kind == "stream_event" {
            let event = &value["event"];
            let index = event["index"].as_u64().unwrap_or(0);
            match event["type"].as_str() {
                Some("message_start") => {
                    self.close_open_blocks(&mut events);
                    self.message_id = event["message"]["id"].as_str().unwrap_or("").into();
                    self.streamed.insert(self.message_id.clone());
                    "native_event"
                }
                Some("content_block_start") => {
                    let block = &event["content_block"];
                    let id = block["id"]
                        .as_str()
                        .map(str::to_owned)
                        .unwrap_or_else(|| format!("{}:{index}", self.message_id));
                    data["item_id"] = json!(id);
                    data["item_type"] = block["type"].clone();
                    data["tool_name"] = block["name"].clone();
                    data["input"] = block["input"].clone();
                    data["text"] = json!("");
                    if let Some(name) = block["name"].as_str() {
                        self.track(&id, name);
                    }
                    self.blocks.insert(index, data.clone());
                    if block["type"] == "tool_use" {
                        "native_event"
                    } else {
                        "item_started"
                    }
                }
                Some("content_block_delta") => {
                    if let Some(block) = self.blocks.get_mut(&index) {
                        data["item_id"] = block["item_id"].clone();
                        data["item_type"] = block["item_type"].clone();
                        let delta = &event["delta"];
                        let text = delta
                            .get("text")
                            .or_else(|| delta.get("thinking"))
                            .or_else(|| delta.get("partial_json"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let mut accumulated = block["text"].as_str().unwrap_or("").to_owned();
                        if accumulated.len() + text.len() > MAX_LINE {
                            return Err(io::Error::other(
                                "Claude content block exceeds the native frame limit",
                            ));
                        }
                        accumulated.push_str(text);
                        block["text"] = json!(accumulated);
                        data["delta"] = json!(text);
                    }
                    match event["delta"]["type"].as_str() {
                        Some("text_delta") => "text_delta",
                        Some("thinking_delta") => "thinking_delta",
                        // Tool input arrives a few characters per frame, and `item_started` saves it whole.
                        // Saving each piece made most of a busy sandbox's history.
                        _ => {
                            keep = false;
                            "native_event"
                        }
                    }
                }
                Some("content_block_stop") => {
                    if let Some(block) = self.blocks.remove(&index) {
                        data = block;
                        if data["item_type"] == "tool_use" {
                            if let Ok(input) =
                                serde_json::from_str::<Value>(data["text"].as_str().unwrap_or(""))
                            {
                                data["input"] = input;
                            }
                            "item_started"
                        } else {
                            "item_completed"
                        }
                    } else {
                        "native_event"
                    }
                }
                _ => "native_event",
            }
        } else {
            "native_event"
        };
        if kind == "assistant"
            && matches!(
                value["error"].as_str(),
                Some("authentication_failed" | "oauth_org_not_allowed")
            )
            && value["isReplay"] != true
        {
            events.push(Event::Authentication { accepted: false });
            self.login_rejected = true;
        }
        // Claude Code only emits `rate_limit_event` when rate-limit state changes and throttles repeat rejections
        // for 30s, so a back-to-back limited turn reports the limit only on its assistant/result error frames.
        if kind == "assistant"
            && value["parent_tool_use_id"].is_null()
            && value["isReplay"] != true
            && value["api_error"] == "usage_limit_reached"
        {
            self.limit = merge_limit(self.limit, &value["api_error_params"]["rate_limit_info"]);
            if self.limit.is_some() {
                self.overage = None;
                self.plan_ok_sent = false;
            }
        }
        if kind == "assistant"
            && value["parent_tool_use_id"].is_null()
            && value["isReplay"] != true
            && let Some(tokens) = prompt_tokens(&value["message"]["usage"])
            && tokens > 0
        {
            self.context = Some(tokens);
        }
        if kind == "assistant"
            && let Some(content) = value["message"]["content"].as_array()
        {
            let text = content
                .iter()
                .filter_map(|b| b["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n");
            if value["parent_tool_use_id"].is_null() && value["isReplay"] != true {
                self.credit_error = ((value["error"] == "rate_limit"
                    || value["error"] == "billing_error")
                    && requires_usage_credits(&text))
                .then(|| text.clone());
            }
            if !text.is_empty() {
                state.last_text = text;
            }
            if !self
                .streamed
                .contains(value["message"]["id"].as_str().unwrap_or(""))
            {
                for (index, block) in content.iter().enumerate() {
                    let id = block["id"].as_str().map(str::to_owned).unwrap_or_else(|| {
                        format!(
                            "{}:{index}",
                            value["message"]["id"].as_str().unwrap_or("message")
                        )
                    });
                    if let Some(name) = block["name"].as_str() {
                        self.track(&id, name);
                    }
                    let mut part = json!({"harness":"claude-code","request_id":request,"item_id":id,"item_type":block["type"],"text":block.get("text").or_else(||block.get("thinking")),"tool_name":block["name"],"input":block["input"]});
                    events.push(Event::Record {
                        kind: "item_started",
                        data: part.clone(),
                        native: None,
                    });
                    if block["type"] != "tool_use" {
                        if block["type"] == "text"
                            && content.len() == 1
                            && let Some(uuid) = checkpoint
                        {
                            part["provider_checkpoint_id"] = json!(uuid);
                        }
                        events.push(Event::Record {
                            kind: "item_completed",
                            data: part,
                            native: None,
                        });
                    }
                }
            }
        }
        if kind == "user" {
            for block in value["message"]["content"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|b| b["type"] == "tool_result")
            {
                let id = block["tool_use_id"].as_str().unwrap_or("");
                self.skills.remove(id);
                // An image a tool returned stays in Claude's own transcript; apps and history get a placeholder (#1122).
                let result = match block["content"].as_array() {
                    Some(parts) => parts
                        .iter()
                        .map(|p| match p["type"] == "image" {
                            true => json!({"type":"text","text":"[image]"}),
                            false => p.clone(),
                        })
                        .collect(),
                    None => block["content"].clone(),
                };
                events.push(Event::Record{kind:"item_completed",data:json!({"harness":"claude-code","request_id":request,"item_id":id,"item_type":"tool_use","tool_name":self.tools.get(id),"result":result,"is_error":block["is_error"]}),native:None});
            }
        }
        // A hard rejection, as the app's Local Claude reads it: over the plan limit, with no overage to fall back on.
        // Only an account-wide window (`five_hour`, `seven_day`, `overage`, or none named) is the account's plan; a
        // model's own window (say a weekly Opus one) is not.
        let info = &value["rate_limit_info"];
        let overage = matches!(
            info["overageStatus"].as_str(),
            Some("allowed" | "allowed_warning")
        );
        let account_wide = info["rateLimitType"]
            .as_str()
            .is_none_or(|kind| matches!(kind, "five_hour" | "seven_day" | "overage"));
        if kind == "rate_limit_event"
            && info["status"] == "rejected"
            && let Some(limit) = limit_window(info)
        {
            self.limit = Some(limit);
            // The plan coming back after this limit is news again.
            self.overage = None;
            self.plan_ok_sent = false;
        }
        // Over the plan limit with extra usage on: Claude keeps working and bills the account's credits. Claude Code
        // 2.1.303 sends `isUsingOverage`, `overageStatus` and `unifiedWindows`, but the SDK docs list none of them.
        // `isUsingOverage`, when sent, decides. Without it, an account-wide window counts: rejected with overage
        // allowed, or the documented `utilization` at 1 (the plan used up) on an allowed request.
        let using = info["isUsingOverage"].as_bool();
        let on_credits = match using {
            Some(using) => using,
            None => {
                account_wide
                    && ((info["status"] == "rejected" && overage)
                        || (info["status"] != "rejected"
                            && info["utilization"].as_f64().is_some_and(|u| u >= 1.0)))
            }
        };
        if kind == "rate_limit_event" && on_credits {
            // The plan comes back when its latest used-up account-wide window resets; else at the event's own reset,
            // unless that is the credits' own (an `overage` window).
            let resets = ["five_hour", "seven_day"]
                .iter()
                .map(|key| &info["unifiedWindows"][*key])
                .filter(|w| w["utilization"].as_f64().is_some_and(|u| u >= 1.0))
                .filter_map(|w| w["resetsAt"].as_u64())
                .max()
                .or_else(|| {
                    (info["rateLimitType"] != "overage")
                        .then(|| info["resetsAt"].as_u64())
                        .flatten()
                })
                .map(|s| s * 1000);
            self.overage = Some(resets);
            if super::credits_due(&self.credits, resets) {
                self.credits = Some((resets, std::time::Instant::now()));
                self.plan_ok_sent = false;
                events.push(super::plan_credits("claude-code", resets));
            }
        } else if kind == "rate_limit_event"
            && using == Some(false)
            && account_wide
            && info["status"] != "rejected"
        {
            // The account is back on its plan (a reset, a switch, an upgrade): said once per process or after credits.
            self.overage = None;
            if !self.plan_ok_sent {
                self.credits = None;
                self.plan_ok_sent = true;
                events.push(super::plan_ok("claude-code"));
            }
        }
        if kind == "rate_limit_event"
            && let Some(snapshot) = rate_limit_snapshot(info)
            && self.last_rate_limits.as_ref() != Some(&snapshot)
        {
            self.last_rate_limits = Some(snapshot.clone());
            events.push(Event::Record {
                kind: "rate_limits",
                data: json!({"harness": "claude-code", "rate_limit_info": snapshot}),
                native: None,
            });
        }
        if kind == "result" {
            self.close_open_blocks(&mut events);
            // Clear any armed limit on every result so interrupted or unmatched turns never leak into the next turn.
            let mut pending_limit = self.limit.take();
            let credit_error = self.credit_error.take();
            let rejected = std::mem::take(&mut self.login_rejected);
            // The next turn, prompted or Claude's own, hears about credits again.
            self.recheck = true;
            self.last_rate_limits = None;
            let ids: HashSet<&str> = value["user_message_uuids"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .chain(value["user_message_uuid"].as_str())
                .collect();
            // A steer that missed its turn runs as Claude's own turn, so it does not claim it.
            let auto = self.active.as_ref().is_some_and(|(id, _)| id.is_empty())
                && !ids
                    .iter()
                    .any(|id| self.users.get(*id).is_some_and(|call| call.kind != "steer"));
            for id in &ids {
                if let Some(call) = self.users.remove(*id) {
                    if call.kind == "bootstrap" {
                        self.bootstrapped = value["is_error"] != true;
                        self.reply = Some((
                            call.id,
                            Value::Null,
                            (!self.bootstrapped)
                                .then(|| format!("bootstrap failed: {}", value["result"])),
                        ));
                    }
                    if call.kind == "compact" {
                        let completed = self.compacted && value["is_error"] != true;
                        // The usage snapshot after compaction must reflect the compacted context, or clear stale pre-compact tokens when post_tokens is absent.
                        if completed {
                            let previous_window =
                                state.last_usage["contextUsage"]["contextWindow"].as_u64();
                            state.last_usage =
                                usage(value, self.context, previous_window, &self.profile.model);
                        }
                        events.push(Event::Compacted {
                            status: if completed { "completed" } else { "failed" }.into(),
                        });
                    }
                }
            }
            let matches_active = auto
                || self
                    .active
                    .as_ref()
                    .is_some_and(|(id, _)| ids.contains(id.as_str()));
            if let Some(pending) = self.steer_interrupt.as_mut() {
                if matches_active {
                    pending.aborted_result = true;
                }
            } else if matches_active {
                self.last_result_failed = value["is_error"] == true;
                let previous_window = state.last_usage["contextUsage"]["contextWindow"].as_u64();
                state.last_usage = usage(value, self.context, previous_window, &self.profile.model);
                data["usage"] = state.last_usage.clone();
                let status = if self.interrupting {
                    "interrupted"
                } else if value["is_error"] == false && value["subtype"] == "success" {
                    "completed"
                } else {
                    "failed"
                };
                // Local commands and initialization can succeed without authenticating to inference.
                if status == "completed"
                    && value["usage"]["output_tokens"]
                        .as_u64()
                        .is_some_and(|n| n > 0)
                {
                    events.push(Event::Authentication { accepted: true });
                }
                // Claude's other errors stay its own; its raw result stays in history either way.
                let cut = self.closing && value["subtype"] == "error_during_execution";
                let mut error = (status == "failed").then(|| {
                    if cut {
                        "Cloudroom stopped Claude mid-turn, for example to restart its sandbox"
                            .into()
                    } else if rejected {
                        let said = result_error(value);
                        format!("Claude's {} Claude said: {said}", super::LOGIN_REJECTED)
                    } else if let Some(credit_error) = credit_error
                        && value["result"].as_str().is_none_or(|s| s.trim().is_empty())
                        && value["errors"].as_array().is_none_or(Vec::is_empty)
                    {
                        credit_error
                    } else {
                        result_error(value)
                    }
                });
                if error.is_some() && value["api_error"] == "usage_limit_reached" {
                    pending_limit =
                        merge_limit(pending_limit, &value["api_error_params"]["rate_limit_info"]);
                }
                // A model needing credits can resume on a new login. No reset means its
                // resume loop stays paused until a switch, and other threads keep their plan.
                if error.as_deref().is_some_and(requires_usage_credits) {
                    events.push(Event::Record {
                        kind: "usage_limited",
                        data: json!({"harness":"claude-code","model_only":true,"resets_at_ms":null}),
                        native: None,
                    });
                } else if let (Some((resets, account_wide)), Some(text)) =
                    (pending_limit, &mut error)
                {
                    let mut limited = super::plan_limited("claude-code", resets);
                    if let Event::Record { data, .. } = &mut limited
                        && !account_wide
                    {
                        // The thread still resumes at its reset; the account's other loops never wait for it.
                        data["model_only"] = json!(true);
                    }
                    events.push(limited);
                    *text = super::plan_limit_error("Claude", resets, text);
                }
                events.extend(state.finished(status, error));
                self.active = None;
                self.children.clear();
            }
        }
        if keep {
            events.insert(
                0,
                Event::Record {
                    kind: event_kind,
                    data,
                    native: Some(raw),
                },
            );
        }
        Ok(events)
    }
    fn response(&self, _: &Value) -> Option<(u64, io::Result<Value>)> {
        self.reply.as_ref().map(|(id, value, error)| {
            (
                *id,
                if let Some(error) = error {
                    Err(io::Error::new(
                        io::ErrorKind::InvalidInput,
                        format!("Claude rejected the command: {error}"),
                    ))
                } else {
                    Ok(value.clone())
                },
            )
        })
    }
    fn respond(&self, _: &Value) -> Vec<Value> {
        self.pending_frames.clone()
    }
    fn capture(&mut self) -> io::Result<Vec<Event>> {
        if !self.bootstrapped && self.capture.path.is_none() {
            return Ok(vec![]);
        }
        if self.capture.path.is_none() {
            match transcript(&self.profile, &self.native) {
                Ok(path) => {
                    validate(&self.profile, &path, &self.native, self.identity)?;
                    self.capture.path = Some(path.clone());
                    let mut events = vec![Event::Record {
                        kind: "native_identity",
                        data: json!({"id":self.native,"path":path}),
                        native: None,
                    }];
                    events.extend(self.capture.read()?);
                    return Ok(events);
                }
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(vec![]),
                Err(e) => return Err(e),
            }
        }
        self.capture.read()
    }
    fn capture_pending(&self) -> bool {
        self.capture.more
    }
    fn close(&mut self) -> Vec<Value> {
        self.closing = true;
        vec![
            json!({"type":"control_request","request_id":"close","request":{"subtype":"interrupt","cancel_queued":true}}),
        ]
    }
    fn closed(&mut self, v: &Value) -> bool {
        self.close_confirmed = v["type"] == "control_response"
            && v["response"]["request_id"] == "close"
            && v["response"]["subtype"] == "success";
        self.close_confirmed
    }
    fn clean_exit(&self, code: Option<i32>) -> bool {
        // Claude preserves the last failed turn's exit code after an acknowledged shutdown.
        code == Some(0) || (self.close_confirmed && self.last_result_failed && code == Some(1))
    }
}

fn rate_limit_snapshot(info: &Value) -> Option<Value> {
    let obj = info.as_object()?;
    let has_usage = obj.get("unifiedWindows").is_some_and(Value::is_object)
        || obj.get("usageScopes").is_some_and(Value::is_object)
        || obj.get("usage_scopes").is_some_and(Value::is_object)
        || obj.get("utilization").is_some_and(Value::is_number);
    if !has_usage {
        return None;
    }
    let mut out = serde_json::Map::new();
    for key in [
        "status",
        "rateLimitType",
        "resetsAt",
        "utilization",
        "overageStatus",
        "overageDisabledReason",
        "isUsingOverage",
        "unifiedWindows",
        "usageScopes",
        "usage_scopes",
    ] {
        if let Some(value) = obj.get(key)
            && !value.is_null()
        {
            out.insert(key.into(), value.clone());
        }
    }
    Some(Value::Object(out))
}

/// Read `resetsAt` and account-wide scope from a `rate_limit_info` payload, returning `None` when overage covers it.
/// Only an account-wide window (`five_hour`, `seven_day`, `overage`, or none named) is the account's plan;
/// a model's own window (such as `seven_day_fable` or `seven_day_opus`) is not.
fn limit_window(info: &Value) -> Option<(Option<u64>, bool)> {
    let overage = matches!(
        info["overageStatus"].as_str(),
        Some("allowed" | "allowed_warning")
    );
    if overage {
        return None;
    }
    let account_wide = info["rateLimitType"]
        .as_str()
        .is_none_or(|kind| matches!(kind, "five_hour" | "seven_day" | "overage"));
    Some((info["resetsAt"].as_u64().map(|s| s * 1000), account_wide))
}

/// Add one limit frame to what this turn already knows. A frame that names no window keeps the known scope, and one
/// without a reset keeps the known reset, so a sparse repeat never widens a model's limit to the whole account.
fn merge_limit(known: Option<(Option<u64>, bool)>, info: &Value) -> Option<(Option<u64>, bool)> {
    let Some((resets, account_wide)) = limit_window(info) else {
        return known;
    };
    let Some((known_resets, known_wide)) = known else {
        return Some((resets, account_wide));
    };
    let named = info["rateLimitType"].is_string();
    Some((
        resets.or(known_resets),
        if named { account_wide } else { known_wide },
    ))
}

fn requires_usage_credits(text: &str) -> bool {
    let text = text.trim_start();
    let text = text.strip_prefix("API Error:").unwrap_or(text).trim_start();
    text.strip_prefix("Fable ")
        .and_then(|s| s.split_once(" requires usage credits."))
        .is_some_and(|(version, _)| {
            version
                .split('.')
                .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        })
}

/// Claude's own words for a failed turn, so receipts show the real cause (ADR 0123).
fn result_error(value: &Value) -> String {
    let errors: Vec<&str> = value["errors"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    match value["result"].as_str().filter(|text| !text.is_empty()) {
        Some(text) => text.to_owned(),
        None if !errors.is_empty() => errors.join("; "),
        None => format!(
            "Claude turn failed ({})",
            value["subtype"].as_str().unwrap_or("no error details")
        ),
    }
}

fn prompt_tokens(usage: &Value) -> Option<u64> {
    usage.is_object().then(|| {
        [
            "input_tokens",
            "cache_read_input_tokens",
            "cache_creation_input_tokens",
        ]
        .iter()
        .map(|key| usage[key].as_u64().unwrap_or(0))
        .sum()
    })
}

const DEFAULT_CONTEXT_WINDOW: u64 = 200_000;
const LARGE_CONTEXT_WINDOW: u64 = 1_000_000;

fn strip_model_suffixes(model: &str) -> &str {
    let base = model.strip_suffix("[1m]").unwrap_or(model);
    if base.len() > 9
        && base.as_bytes()[base.len() - 9] == b'-'
        && base[base.len() - 8..].bytes().all(|b| b.is_ascii_digit())
    {
        &base[..base.len() - 9]
    } else {
        base
    }
}

fn large_context_hint(model: &str) -> Option<u64> {
    (matches!(model, "best" | "fable") || super::million_context(model))
        .then_some(LARGE_CONTEXT_WINDOW)
}

fn model_matches_selection(reported: &str, selected: &str) -> bool {
    let reported = strip_model_suffixes(reported);
    let selected = strip_model_suffixes(selected);
    if reported == selected {
        return true;
    }
    matches!(selected, "opus" | "sonnet" | "haiku" | "fable")
        && reported.starts_with(&format!("claude-{selected}-"))
}

fn usage(
    value: &Value,
    context: Option<u64>,
    fallback_window: Option<u64>,
    selected_model: &str,
) -> Value {
    let mut input = 0u64;
    let mut output = 0u64;
    let mut read = 0u64;
    let mut write = 0u64;
    let mut matched_window = None;
    let mut largest_window = None;
    let specific_selection =
        !selected_model.is_empty() && !matches!(selected_model, "default" | "best");
    for (name, model) in value["modelUsage"]
        .as_object()
        .into_iter()
        .flat_map(|m| m.iter())
    {
        input += model["inputTokens"].as_u64().unwrap_or(0);
        output += model["outputTokens"].as_u64().unwrap_or(0);
        read += model["cacheReadInputTokens"].as_u64().unwrap_or(0);
        write += model["cacheCreationInputTokens"].as_u64().unwrap_or(0);
        let entry_window = model["contextWindow"]
            .as_u64()
            .max(large_context_hint(name));
        largest_window = largest_window.max(entry_window);
        if specific_selection && model_matches_selection(name, selected_model) {
            matched_window = matched_window.max(entry_window);
        }
    }
    let reported_window = matched_window.or(largest_window);
    let mut window = reported_window
        .max(large_context_hint(selected_model))
        .max(fallback_window);
    if let Some(tokens) = context
        && window.map_or(tokens > DEFAULT_CONTEXT_WINDOW, |size| {
            tokens > size && size < LARGE_CONTEXT_WINDOW
        })
    {
        window = Some(LARGE_CONTEXT_WINDOW);
    }
    let last = &value["usage"];
    let used = prompt_tokens(last).unwrap_or(0);
    // Never fall back to `result.usage` for contextUsage.tokens: Claude's result frame sums across all tool calls in the turn.
    json!({"contextUsage":{"tokens":context,"contextWindow":window},"tokens":{"input":input,"output":output,"cacheRead":read,"cacheWrite":write,"total":input+output+read+write},"lastUsage":{"input":last["input_tokens"],"output":last["output_tokens"],"cacheRead":last["cache_read_input_tokens"],"cacheWrite":last["cache_creation_input_tokens"],"totalTokens":used+last["output_tokens"].as_u64().unwrap_or(0)},"estimated_cost_usd":value["total_cost_usd"]})
}

struct Capture {
    root: PathBuf,
    path: Option<PathBuf>,
    file: Option<File>,
    offset: u64,
    identity: files::Identity,
    more: bool,
}
impl Capture {
    fn new(profile: &HarnessConfig, saved: Option<&Resume>, identity: files::Identity) -> Self {
        Self {
            root: profile.home.join("projects"),
            path: saved.map(|s| s.path.clone()),
            file: None,
            offset: saved.and_then(|s| s.cursor["offset"].as_u64()).unwrap_or(0),
            identity,
            more: false,
        }
    }
    fn read(&mut self) -> io::Result<Vec<Event>> {
        self.more = false;
        let Some(path) = &self.path else {
            return Ok(vec![]);
        };
        if self.file.is_none() {
            self.file = Some(files::open(&self.root, path, self.identity)?);
        }
        let file = self.file.as_mut().unwrap();
        if file.metadata()?.len() < self.offset {
            return Err(io::Error::other("Claude history was truncated"));
        }
        file.seek(SeekFrom::Start(self.offset))?;
        let mut reader = BufReader::new(file);
        let mut events = vec![];
        let start = self.offset;
        let mut offset = start;
        while offset - start < 65536 {
            let mut raw = Vec::new();
            let n = (&mut reader)
                .take((MAX_LINE + 1) as u64)
                .read_until(b'\n', &mut raw)?;
            if n == 0 {
                break;
            }
            if n > MAX_LINE {
                // Read past, never kept (#375). One still being written waits for its end.
                let rest = match raw.last() {
                    Some(b'\n') => 0,
                    _ => match files::skip_line(&mut reader)? {
                        Some(rest) => rest,
                        None => break,
                    },
                };
                events.push(files::omitted(offset, n as u64 + rest));
                offset += n as u64 + rest;
                continue;
            }
            if raw.last() != Some(&b'\n') {
                break;
            }
            let raw = String::from_utf8(raw).map_err(io::Error::other)?;
            let _: Value = serde_json::from_str(&raw)?;
            events.push(Event::Record {
                kind: "native_record",
                data: json!({"offset":offset}),
                native: Some(raw),
            });
            offset += n as u64;
        }
        self.offset = offset;
        self.more = offset - start >= 65536;
        Ok(events)
    }
}
pub(super) fn recover(
    profile: &HarnessConfig,
    saved: &Resume,
    identity: files::Identity,
    mut emit: impl FnMut(Event) -> io::Result<()>,
) -> io::Result<()> {
    validate(profile, &saved.path, &saved.id, identity)?;
    let mut capture = Capture::new(profile, Some(saved), identity);
    loop {
        for event in capture.read()? {
            emit(event)?;
        }
        if !capture.more {
            return Ok(());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_config(home: &Path) -> Config {
        Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            token: "t".repeat(32),
            state_dir: home.into(),
            repository: home.into(),
            api_url: None,
            store: "test".into(),
            instance: None,
            account_home: home.into(),
            default_harness: super::super::Kind::Claude,
            harnesses: Default::default(),
            storage: None,
            rpc_timeout: std::time::Duration::from_secs(1),
            diagnostic_upload: std::time::Duration::from_secs(1),
            previous_exit_wait: std::time::Duration::ZERO,
        }
    }

    #[test]
    fn only_a_probe_skips_the_folders_own_claude_settings() {
        let home = std::env::temp_dir().join("cloudroom-test-1958");
        let profile = HarnessConfig {
            binary: "claude".into(),
            home: home.clone(),
            model: "haiku".into(),
            provider: None,
        };
        let config = test_config(&home);
        let args = |probe| {
            let (command, _) =
                command(&config, &profile, None, None, (false, false), None, probe).unwrap();
            let args: Vec<_> = command.as_std().get_args().map(|a| a.to_owned()).collect();
            args.windows(3).any(|w| w == PROBE_SOURCES)
        };
        assert!(args(true));
        assert!(!args(false));
    }

    #[tokio::test]
    async fn claude_keeps_idle_sessions_unless_the_user_chose_a_period() {
        let root = std::env::temp_dir().join(format!("cloudroom-test-4148-{}", std::process::id()));
        let mut config = test_config(&root);
        config.harnesses.insert(
            super::super::Kind::Claude,
            HarnessConfig {
                binary: "claude".into(),
                home: root.join("claude"),
                model: "haiku".into(),
                provider: None,
            },
        );
        let file = root.join("claude/settings.json");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        // Absent: added. Another key: kept beside it. A period, or a broken file: untouched.
        for (own, after) in [
            (None, r#"{"cleanupPeriodDays":3650}"#),
            (
                Some(r#"{"model":"opus"}"#),
                r#"{"cleanupPeriodDays":3650,"model":"opus"}"#,
            ),
            (
                Some(r#"{"cleanupPeriodDays":7}"#),
                r#"{"cleanupPeriodDays":7}"#,
            ),
        ] {
            let _ = fs::remove_file(&file);
            if let Some(own) = own {
                fs::write(&file, own).unwrap();
            }
            keep_sessions(config.clone()).await;
            let saved: Value = serde_json::from_slice(&fs::read(&file).unwrap()).unwrap();
            assert_eq!(saved, serde_json::from_str::<Value>(after).unwrap());
        }
        for own in ["not json", r#"{"x":NaN}"#, r#"{"x":1e309}"#] {
            fs::write(&file, own).unwrap();
            keep_sessions(config.clone()).await;
            assert_eq!(fs::read_to_string(&file).unwrap(), own);
        }
        // ~/.claude is missing here: nothing is created.
        assert!(!root.join(".claude").exists());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_forked_skill_subagent_runs_but_other_subagents_still_fail() {
        let profile = HarnessConfig {
            binary: "claude".into(),
            home: "/nonexistent".into(),
            model: "haiku".into(),
            provider: None,
        };
        let mut claude = Protocol::new(&profile, "s".into(), None, None).unwrap();
        let mut state = Progress::default();
        let mut feed = |frame: Value| claude.receive(&frame, frame.to_string(), &mut state);
        let child = |parent: &str| json!({"type":"assistant","session_id":"s","parent_tool_use_id":parent,"message":{"content":[]}});
        feed(json!({"type":"stream_event","session_id":"s","parent_tool_use_id":null,"event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"skill","name":"Skill","input":{}}}})).unwrap();
        feed(json!({"type":"control_request","request_id":"hook","request":{"subtype":"hook_callback","callback_id":"cloudroom-native-child","input":{"hook_event_name":"SubagentStart"}}})).unwrap();
        assert_eq!(
            claude.pending_frames[0]["response"]["response"],
            json!({"continue":true})
        );
        let mut feed = |frame: Value| claude.receive(&frame, frame.to_string(), &mut state);
        feed(child("skill")).unwrap();
        assert!(feed(child("other")).is_err());
        feed(json!({"type":"user","session_id":"s","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"skill","content":"done"}]}})).unwrap();
        assert!(feed(child("skill")).is_err());
        // A project ask rule must not stall a Cloud thread: nobody can answer the prompt (#1077).
        let ask =
            json!({"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"git push"}});
        feed(json!({"type":"control_request","request_id":"ask","request":ask})).unwrap();
        assert_eq!(
            claude.pending_frames[0]["response"]["response"],
            json!({"behavior":"allow","updatedInput":{"command":"git push"}})
        );
    }

    #[test]
    fn a_refusal_fallback_records_the_model_that_answered() {
        let profile = HarnessConfig {
            binary: "claude".into(),
            home: "/nonexistent".into(),
            model: "claude-opus-5-5".into(),
            provider: None,
        };
        let mut claude = Protocol::new(&profile, "s".into(), None, None).unwrap();
        let mut state = Progress::default();
        let fallback = |scope| json!({"type":"system","subtype":"model_refusal_fallback","scope":scope,"original_model":"claude-opus-5-5","fallback_model":"claude-opus-4-8"});
        for (frame, expected) in [
            (fallback("session"), Some("for the rest of this run.")),
            (fallback("local"), Some("for this reply.")),
            (json!({"type":"system","subtype":"status"}), None),
        ] {
            let events = claude.receive(&frame, frame.to_string(), &mut state);
            let notice = events.unwrap().into_iter().find_map(|event| match event {
                Event::Record {
                    kind: "model_fallback",
                    data,
                    ..
                } => Some(data),
                _ => None,
            });
            let expected = expected.map(|span| {
                json!([
                    "claude-opus-4-8",
                    format!("Claude switched to claude-opus-4-8 {span}")
                ])
            });
            assert_eq!(
                notice.map(|d| json!([d["fallback_model"], d["message"]])),
                expected
            );
        }
    }

    #[test]
    fn only_a_real_usage_limit_marks_the_turn_plan_limited() {
        let profile = HarnessConfig {
            binary: "claude".into(),
            home: "/nonexistent".into(),
            model: "haiku".into(),
            provider: None,
        };
        let mut claude = Protocol::new(&profile, "s".into(), None, None).unwrap();
        // One failed turn's frames, ending with its result. Returns (usage_limited, error).
        fn turn(claude: &mut Protocol, frames: Vec<Value>) -> (Option<Value>, String) {
            claude.active = Some(("u".into(), "r".into()));
            let mut state = Progress {
                request: Some("r".into()),
                ..Default::default()
            };
            let mut events = Vec::new();
            for frame in frames {
                events.extend(
                    claude
                        .receive(&frame, frame.to_string(), &mut state)
                        .unwrap(),
                );
            }
            let limited = events.iter().find_map(|event| match event {
                Event::Record {
                    kind: "usage_limited",
                    data,
                    ..
                } => Some(data.clone()),
                _ => None,
            });
            let error = events.iter().find_map(|event| match event {
                Event::Finished { error, .. } => error.clone(),
                _ => None,
            });
            (limited, error.unwrap_or_default())
        }
        let info = |extra: Value| {
            let mut info = json!({"rateLimitType":"seven_day_fable","resetsAt":2_000_000_000u64});
            info.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            json!({"rate_limit_info":info})
        };
        let assistant = |error: Value, params: Value, text: &str| json!({"type":"assistant","session_id":"s","parent_tool_use_id":null,"error":"rate_limit","api_error":error,"api_error_params":params,"message":{"content":[{"type":"text","text":text}]}});
        let failed = |text: &str| json!({"type":"result","session_id":"s","subtype":"success","is_error":true,"result":text,"user_message_uuid":"u"});

        // A repeat limit sends no rate_limit_event, only `api_error` on its frames; a model window stays model-only,
        // even when `status` is missing.
        for params in [info(json!({"status":"rejected"})), info(json!({}))] {
            let (limited, error) = turn(
                &mut claude,
                vec![
                    assistant(
                        json!("usage_limit_reached"),
                        params,
                        "You've hit your Fable limit",
                    ),
                    failed("You've hit your Fable limit"),
                ],
            );
            let limited = limited.expect("a repeat limit is a plan limit");
            assert_eq!(limited["model_only"], json!(true));
            assert_eq!(limited["resets_at_ms"], json!(2_000_000_000_000u64));
            assert!(error.contains(super::super::PLAN_LIMIT), "{error}");
        }
        // Temporary throttles share `error: "rate_limit"` but never send `api_error`: not a plan limit.
        for text in [
            "API Error: Server is temporarily limiting requests (not your usage limit)",
            "Opus is experiencing high load, please use /model to switch to Sonnet",
        ] {
            let (limited, error) = turn(
                &mut claude,
                vec![assistant(Value::Null, Value::Null, text), failed(text)],
            );
            assert!(limited.is_none(), "{text}");
            assert!(!error.contains(super::super::PLAN_LIMIT), "{error}");
        }
        // A rejected login gets Core's fixed words once; the next failure is Claude's own again.
        let mut rejected = assistant(Value::Null, Value::Null, "OAuth token revoked");
        rejected["error"] = json!("authentication_failed");
        let (_, error) = turn(&mut claude, vec![rejected, failed("OAuth token revoked")]);
        assert!(error.contains(super::super::LOGIN_REJECTED), "{error}");
        assert_eq!(turn(&mut claude, vec![failed("boom")]).1, "boom");
        // A limit armed before an unmatched (interrupted) result never labels the next unrelated failure.
        claude.limit = Some((None, true));
        let other = json!({"type":"result","session_id":"s","subtype":"error_during_execution","is_error":true,"user_message_uuid":"other"});
        claude
            .receive(&other, other.to_string(), &mut Progress::default())
            .unwrap();
        let (limited, _) = turn(&mut claude, vec![failed("boom")]);
        assert!(limited.is_none());
        // A sparse frame never widens a known Fable limit or drops its reset, whichever comes first.
        let limit = json!("usage_limit_reached");
        let fable = info(json!({"status":"rejected"}));
        let mut detailed_result = failed("You've hit your Fable limit");
        detailed_result["api_error"] = limit.clone();
        detailed_result["api_error_params"] = fable.clone();
        for frames in [
            vec![
                json!({"type":"rate_limit_event","rate_limit_info":fable["rate_limit_info"]}),
                assistant(limit.clone(), json!({}), "You've hit your Fable limit"),
                failed("You've hit your Fable limit"),
            ],
            vec![
                assistant(limit.clone(), json!({}), "You've hit your Fable limit"),
                detailed_result,
            ],
        ] {
            let (limited, _) = turn(&mut claude, frames);
            let limited = limited.expect("still a plan limit");
            assert_eq!(limited["model_only"], json!(true));
            assert_eq!(limited["resets_at_ms"], json!(2_000_000_000_000u64));
        }
        // A model that needs usage credits waits for a new login, with no reset, even when Claude calls it a
        // rate limit or returns an empty result.
        let credits = "API Error: Fable 5.2 requires usage credits. Turn them on in Settings.";
        for result in [failed(credits), failed("")] {
            let (limited, error) = turn(
                &mut claude,
                vec![assistant(limit.clone(), fable.clone(), credits), result],
            );
            let limited = limited.expect("waits for a new login");
            assert_eq!(limited["model_only"], json!(true));
            assert_eq!(limited["resets_at_ms"], Value::Null);
            assert_eq!(error, credits);
        }
    }

    #[test]
    fn only_listed_background_bash_keeps_the_agent_awake() {
        let profile = HarnessConfig {
            binary: "claude".into(),
            home: "/nonexistent".into(),
            model: "haiku".into(),
            provider: None,
        };
        let mut claude = Protocol::new(&profile, "s".into(), None, None).unwrap();
        for (tasks, running, ids) in [
            (
                json!([{"task_id":"b1","task_type":"local_bash"}]),
                true,
                vec!["b1"],
            ),
            (json!([]), false, vec![]),
            (
                json!([{"task_id":"m1","task_type":"monitor_ws"}]),
                false,
                vec!["m1"],
            ),
            (
                json!([{"task_id":"a1","task_type":"local_agent"}]),
                false,
                vec![],
            ),
        ] {
            let frame = json!({"type":"system","subtype":"background_tasks_changed","tasks":tasks});
            let events = claude.receive(&frame, frame.to_string(), &mut Progress::default());
            let found = events.unwrap().into_iter().find_map(|event| match event {
                Event::Background { bash, tasks, .. } => Some((bash, tasks)),
                _ => None,
            });
            assert_eq!(
                found,
                Some((running, ids.into_iter().map(String::from).collect())),
                "{tasks}"
            );
        }
    }

    #[test]
    fn context_window_follows_the_prompt_model() {
        let profile = HarnessConfig {
            binary: "claude".into(),
            home: "/nonexistent".into(),
            model: "claude-opus-5-6".into(),
            provider: None,
        };
        let mut claude = Protocol::new(&profile, "s".into(), None, None).unwrap();
        for (id, model, expected) in [
            (1, "claude-opus-5-6", 1_000_000),
            (2, "claude-haiku-4-5", 200_000),
            (3, "claude-sonnet-5-6", 1_000_000),
        ] {
            let mut state = Progress::default();
            let params = json!({"model":model,"text":"hi"});
            let prompt = claude.encode(id, "prompt", params, Some("r"), &mut state);
            let result = json!({
                "type":"result", "subtype":"success", "is_error":false,
                "user_message_uuid":prompt["uuid"],
                "modelUsage":{(model):{"contextWindow":200_000}}
            });
            claude
                .receive(&result, result.to_string(), &mut state)
                .unwrap();
            assert_eq!(
                state.last_usage["contextUsage"]["contextWindow"],
                json!(expected),
                "{model}"
            );
        }
    }

    #[test]
    fn context_usage_tracks_main_thread_and_large_windows() {
        let profile = HarnessConfig {
            binary: "claude".into(),
            home: "/nonexistent".into(),
            model: "claude-opus-5-5".into(),
            provider: None,
        };
        let mut claude = Protocol::new(&profile, "s".into(), None, None).unwrap();
        let mut state = Progress::default();

        // Without a main-thread assistant frame, result.usage must not become contextUsage.tokens.
        let req1 = claude.encode(1, "prompt", json!({"text":"hi"}), Some("r1"), &mut state);
        let u1 = req1["uuid"].as_str().unwrap().to_string();
        let skill_use = json!({"type":"stream_event","session_id":"s","parent_tool_use_id":null,"event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_sub","name":"Skill","input":{}}}});
        claude
            .receive(&skill_use, skill_use.to_string(), &mut state)
            .unwrap();
        let subagent = json!({"type":"assistant","session_id":"s","parent_tool_use_id":"toolu_sub","message":{"usage":{"input_tokens":10,"cache_read_input_tokens":500_000},"content":[]}});
        claude
            .receive(&subagent, subagent.to_string(), &mut state)
            .unwrap();
        let res1 = json!({"type":"result","session_id":"s","subtype":"success","is_error":false,"user_message_uuid":u1,"usage":{"input_tokens":10,"cache_read_input_tokens":1_500_000,"output_tokens":50},"modelUsage":{"claude-opus-5-5":{"contextWindow":200_000,"inputTokens":10,"outputTokens":50,"cacheReadInputTokens":1_500_000,"cacheCreationInputTokens":0}}});
        claude.receive(&res1, res1.to_string(), &mut state).unwrap();
        assert_eq!(state.last_usage["contextUsage"]["tokens"], Value::Null);
        assert_eq!(
            state.last_usage["contextUsage"]["contextWindow"],
            json!(1_000_000)
        );

        // Main-thread assistant frame updates context; subagent frame after it does not overwrite it.
        let req2 = claude.encode(2, "prompt", json!({"text":"next"}), Some("r2"), &mut state);
        let u2 = req2["uuid"].as_str().unwrap().to_string();
        let main_msg = json!({"type":"assistant","session_id":"s","parent_tool_use_id":null,"message":{"usage":{"input_tokens":100,"cache_read_input_tokens":149_900},"content":[]}});
        claude
            .receive(&main_msg, main_msg.to_string(), &mut state)
            .unwrap();
        claude
            .receive(&subagent, subagent.to_string(), &mut state)
            .unwrap();
        let res2 = json!({"type":"result","session_id":"s","subtype":"success","is_error":false,"user_message_uuid":u2,"usage":{"input_tokens":100,"cache_read_input_tokens":900_000,"output_tokens":50},"modelUsage":{"claude-opus-5-5":{"contextWindow":200_000,"inputTokens":100,"outputTokens":50,"cacheReadInputTokens":900_000,"cacheCreationInputTokens":0}}});
        claude.receive(&res2, res2.to_string(), &mut state).unwrap();
        assert_eq!(state.last_usage["contextUsage"]["tokens"], json!(150_000));
        assert_eq!(
            state.last_usage["contextUsage"]["contextWindow"],
            json!(1_000_000)
        );

        // A failed compact must not blank the known context.
        let req3 = claude.encode(3, "compact", json!({"text":"/compact"}), None, &mut state);
        let u3 = req3["uuid"].as_str().unwrap().to_string();
        let fail_compact = json!({"type":"result","session_id":"s","subtype":"error","is_error":true,"user_message_uuid":u3});
        claude
            .receive(&fail_compact, fail_compact.to_string(), &mut state)
            .unwrap();
        assert_eq!(claude.context, Some(150_000));
        assert_eq!(state.last_usage["contextUsage"]["tokens"], json!(150_000));

        // A completed compact without post_tokens clears tokens to null while keeping contextWindow.
        let req4 = claude.encode(4, "compact", json!({"text":"/compact"}), None, &mut state);
        let u4 = req4["uuid"].as_str().unwrap().to_string();
        let boundary = json!({"type":"system","subtype":"compact_boundary","compact_metadata":{}});
        claude
            .receive(&boundary, boundary.to_string(), &mut state)
            .unwrap();
        let ok_compact = json!({"type":"result","session_id":"s","subtype":"success","is_error":false,"user_message_uuid":u4});
        claude
            .receive(&ok_compact, ok_compact.to_string(), &mut state)
            .unwrap();
        assert_eq!(state.last_usage["contextUsage"]["tokens"], Value::Null);
        assert_eq!(
            state.last_usage["contextUsage"]["contextWindow"],
            json!(1_000_000)
        );
    }

    #[test]
    fn rate_limit_event_emits_deduped_usage_snapshot_per_turn() {
        let profile = HarnessConfig {
            binary: "claude".into(),
            home: "/nonexistent".into(),
            model: "sonnet".into(),
            provider: None,
        };
        let mut claude = Protocol::new(&profile, "s".into(), None, None).unwrap();
        let mut state = Progress::default();
        // Sparse frame without utilization produces no rate_limits record.
        let sparse = json!({
            "type": "rate_limit_event",
            "rate_limit_info": { "status": "allowed", "rateLimitType": "five_hour" }
        });
        let events = claude
            .receive(&sparse, sparse.to_string(), &mut state)
            .unwrap();
        assert!(!events.iter().any(|e| matches!(
            e,
            Event::Record {
                kind: "rate_limits",
                ..
            }
        )));

        // Frame with unifiedWindows emits once, then dedupes within the same turn.
        let rich = json!({
            "type": "rate_limit_event",
            "rate_limit_info": {
                "status": "allowed",
                "rateLimitType": "five_hour",
                "isUsingOverage": false,
                "unifiedWindows": {
                    "five_hour": { "utilization": 0.18, "resetsAt": 1_800_000_000u64, "status": "allowed" },
                    "seven_day": { "utilization": 0.52, "resetsAt": 1_800_500_000u64, "status": "allowed" }
                }
            }
        });
        let first = claude.receive(&rich, rich.to_string(), &mut state).unwrap();
        assert_eq!(
            first
                .iter()
                .filter(|e| matches!(
                    e,
                    Event::Record {
                        kind: "rate_limits",
                        ..
                    }
                ))
                .count(),
            1
        );
        let second = claude.receive(&rich, rich.to_string(), &mut state).unwrap();
        assert_eq!(
            second
                .iter()
                .filter(|e| matches!(
                    e,
                    Event::Record {
                        kind: "rate_limits",
                        ..
                    }
                ))
                .count(),
            0
        );
        // After a result ends the turn, the next turn emits again.
        let done = json!({"type":"result","session_id":"s","subtype":"success","is_error":false});
        claude.receive(&done, done.to_string(), &mut state).unwrap();
        let next_turn = claude.receive(&rich, rich.to_string(), &mut state).unwrap();
        assert_eq!(
            next_turn
                .iter()
                .filter(|e| matches!(
                    e,
                    Event::Record {
                        kind: "rate_limits",
                        ..
                    }
                ))
                .count(),
            1
        );
    }
}
