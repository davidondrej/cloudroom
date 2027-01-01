//! Hermes Agent over ACP. Reuses the Cursor ACP protocol; Hermes keeps its sessions in its own SQLite file.
//! Hermes v0.23+ runs ACP through a shared profile gateway daemon; Core supervises that gateway in its own
//! cgroup (like OpenClaw) so closing one Hermes session never kills sibling sessions, while remaining a no-op
//! on older v0.21 sandboxes.
use super::{
    Event, Handle, Kind, Model, Progress, Resume, command as child_command, cursor, linux,
};
use crate::{
    config::{Config, HarnessConfig},
    workspace::storage::Guard,
};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    io::{self, Read, Seek, SeekFrom},
    path::Path,
    process::Stdio,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::AsyncReadExt,
    process::{Child, Command},
    sync::watch,
};

pub(super) const HERMES: cursor::Flavor = cursor::Flavor {
    harness: "hermes",
    name: "Hermes",
    native_path: |home, _| home.join(DATABASE),
    valid_id,
    capture: false,
    notices: &[],
    // Hermes replays the whole conversation on `session/load`; Cloudroom already has it.
    replay: false,
    explain_stops: true,
    empty_turn: None,
    cumulative_text: false,
};
const DATABASE: &str = "state.db";
const LIST_PAGES: usize = 40;
const GATEWAY_START_TIMEOUT: Duration = Duration::from_secs(120);
const GATEWAY_LOG_TAIL_BYTES: u64 = 8 * 1024;
const GATEWAY_STDERR_BYTES: usize = 4 * 1024;
/// The efforts Local threads offer for Hermes (provider-acp).
pub const REASONING_LEVELS: &[&str] = &["none", "low", "medium", "high", "xhigh", "max"];

struct Gateway {
    generation: u64,
    ready: bool,
    keep_alive: bool,
    child: Option<Child>,
    workload: Option<Arc<linux::Workload>>,
    /// The Cloud environment it started with; Core reads it at every start.
    environment: String,
    config: Config,
    storage: Arc<Guard>,
}
static GATEWAY: Mutex<Option<Gateway>> = Mutex::new(None);
static GATEWAY_GEN: AtomicU64 = AtomicU64::new(0);
static STARTING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// Every Hermes session's progress, to tell whether a gateway restart would cut a running turn.
static SESSIONS: Mutex<Vec<watch::Receiver<Progress>>> = Mutex::new(Vec::new());

fn uses_gateway(profile: &HarnessConfig) -> bool {
    profile
        .home
        .join("hermes-agent/acp_adapter/gateway_server.py")
        .is_file()
}

fn environment(config: &Config) -> String {
    let mut env = std::fs::read_to_string(config.state_dir.join("environment")).unwrap_or_default();
    if let Some(token) = super::cloudroom_inference::read_token(config) {
        env.push('\n');
        env.push_str(&token);
    }
    env
}

/// The names that make the pinned Hermes (v0.23.6) turn on or install a messaging platform: for each of its 34
/// platforms, one name its check needs (every alias where it takes several). A Cloud API key for the user's own bot
/// made Cloud Hermes poll it, replace its commands and install its SDK (#3485). Exact names, as Hermes reads them,
/// so ordinary app keys like `SMTP_PASSWORD` still reach the commands Hermes runs.
/// This differs from the prefixes in web/lib/logins/sanitize.ts on purpose: those clean only the Mac's synced Hermes
/// settings, while these also filter the user's own Cloud API keys, which their commands need.
const MESSAGING_ENV: &str = "A2A_PORT API_SERVER_KEY BLUEBUBBLES_PASSWORD BUZZ_RELAY_URL DINGTALK_CLIENT_SECRET \
    DINGTALK_WEBHOOK_URL DISCORD_BOT_TOKEN EMAIL_PASSWORD FEISHU_APP_SECRET GATEWAY_RELAY_URL GOOGLE_CHAT_HTTP_EVENTS_URL \
    GOOGLE_CHAT_SUBSCRIPTION GOOGLE_CHAT_SUBSCRIPTION_NAME HASS_TOKEN HERMES_MOBILE_PUSH_INSTALL_KEY IRC_SERVER \
    LINE_CHANNEL_ACCESS_TOKEN MATRIX_ACCESS_TOKEN MATRIX_PASSWORD MATTERMOST_TOKEN MSGRAPH_WEBHOOK_ENABLED NTFY_TOPIC \
    PHOTON_PROJECT_ID PHOTON_PROJECT_SECRET QQ_CLIENT_SECRET RAFT_PROFILE SIGNAL_HTTP_URL SIMPLEX_WS_URL SLACK_BOT_TOKEN \
    TEAMS_CLIENT_SECRET TELEGRAM_BOT_TOKEN TWILIO_ACCOUNT_SID WEBHOOK_ENABLED WECOM_CALLBACK_CORP_SECRET WECOM_SECRET \
    WEIXIN_ACCOUNT_ID WEIXIN_TOKEN WHATSAPP_CLOUD_ACCESS_TOKEN WHATSAPP_ENABLED YUANBAO_APP_SECRET";

fn drop_messaging_env(command: &mut Command) {
    for name in MESSAGING_ENV.split_ascii_whitespace() {
        command.env_remove(name);
    }
}

fn alive(gateway: &mut Gateway) -> bool {
    gateway.child.as_mut().is_some_and(|child| {
        let zombie = child.id().is_some_and(|pid| {
            std::fs::read_to_string(format!("/proc/{pid}/stat"))
                .ok()
                .and_then(|stat| {
                    stat.rsplit_once(')')
                        .map(|(_, rest)| rest.trim_start().starts_with('Z'))
                })
                .unwrap_or(false)
        });
        !zombie && matches!(child.try_wait(), Ok(None))
    })
}

/// The supervised Hermes v0.23+ gateway PID, under which Hermes runs session tools.
pub fn gateway_pid() -> Option<u32> {
    let mut gateway = GATEWAY.lock().unwrap();
    let g = gateway.as_mut()?;
    if alive(g) {
        g.child.as_ref()?.id()
    } else {
        None
    }
}

fn has_sessions() -> bool {
    let mut sessions = SESSIONS.lock().unwrap();
    sessions.retain(|s| s.has_changed().is_ok());
    !sessions.is_empty()
}

fn others_busy(own: Option<&watch::Receiver<Progress>>) -> bool {
    let mut sessions = SESSIONS.lock().unwrap();
    sessions.retain(|s| s.has_changed().is_ok());
    sessions.iter().any(|s| {
        let progress = s.borrow();
        own.is_none_or(|own| !s.same_channel(own))
            && progress.request.is_some()
            && !progress.finished
    })
}

async fn end(mut child: Option<Child>, workload: Option<Arc<linux::Workload>>) {
    if let Some(child) = child.as_mut() {
        let asked = child.id().is_some_and(linux::terminate);
        if !asked
            || tokio::time::timeout(Duration::from_secs(3), child.wait())
                .await
                .is_err()
        {
            let _ = child.kill().await;
        }
    }
    if let Some(workload) = workload {
        let _ = workload.stop().await;
    }
}

/// The gateway's private socket accepts connections from the agent, even when Core can see it.
async fn gateway_state(
    home: &Path,
    identity: super::files::Identity,
) -> io::Result<Option<String>> {
    if !home.join("gateway.sock").try_exists()? && !home.join("gateway.sock.path").try_exists()? {
        return Ok(None);
    }
    // Resolve the agent-owned long-path pointer and connect under the same identity as Hermes.
    let mut command = Command::new("python3");
    command
        .env_clear()
        .env("PATH", "/usr/local/bin:/usr/bin:/bin")
        .current_dir("/")
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .args([
            "-I",
            "-S",
            "-c",
            r#"
import os, socket, sys
path = os.path.join(sys.argv[1], "gateway.sock")
try:
    if not os.path.exists(path):
        with open(path + ".path") as f:
            path = f.read(4096).strip()
        if not os.path.isabs(path):
            sys.exit(0)
    with socket.socket(socket.AF_UNIX) as s:
        s.connect(path)
        s.sendall(b'{"protocol":1,"verb":"identify","id":1}\n')
        sys.stdout.buffer.write(s.makefile("rb").readline(65536))
except PermissionError:
    sys.exit(13)
except (FileNotFoundError, ConnectionRefusedError, ConnectionResetError, BrokenPipeError):
    pass
"#,
        ])
        .arg(home);
    if let Some((uid, gid)) = identity {
        linux::as_agent(&mut command, uid, gid, None, true)?;
    }
    let Ok(result) = tokio::time::timeout(Duration::from_secs(2), command.output()).await else {
        return Ok(None);
    };
    let output = result?;
    if output.status.code() == Some(13) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "Hermes cannot access its gateway socket",
        ));
    }
    if !output.status.success() {
        return Err(io::Error::other("Hermes gateway readiness check failed"));
    }
    let response: Value = serde_json::from_slice(&output.stdout).unwrap_or_default();
    Ok(response["result"]["state"]
        .as_str()
        .filter(|_| response["ok"] == true)
        .map(str::to_owned))
}

/// Opens `~/.hermes/logs/gateway.log` as the agent, never following links or blocking on a FIFO: the agent owns it.
fn open_gateway_log(home: &Path, identity: super::files::Identity) -> Option<std::fs::File> {
    super::files::open(home, Path::new("logs/gateway.log"), identity).ok()
}

fn read_log_tail_since(home: &Path, identity: super::files::Identity, offset: u64) -> String {
    let Some(mut file) = open_gateway_log(home, identity) else {
        return String::new();
    };
    let Ok(len) = file.metadata().map(|m| m.len()) else {
        return String::new();
    };
    let start = if len < offset {
        len.saturating_sub(GATEWAY_LOG_TAIL_BYTES)
    } else {
        offset.max(len.saturating_sub(GATEWAY_LOG_TAIL_BYTES))
    };
    if len == start || file.seek(SeekFrom::Start(start)).is_err() {
        return String::new();
    }
    let mut buf = Vec::new();
    let _ = file.take(GATEWAY_LOG_TAIL_BYTES).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

fn redact_log_token(word: &str) -> &str {
    let trimmed = word.trim_matches(|c: char| {
        matches!(
            c,
            '"' | '\'' | ',' | ';' | '(' | ')' | '[' | ']' | '{' | '}'
        )
    });
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("sk-")
        || lower.starts_with("ghp_")
        || lower.starts_with("gho_")
        || lower.starts_with("xoxb-")
        || lower.starts_with("xoxp-")
        || lower.starts_with("eyj")
        || lower.contains("api_key=")
        || lower.contains("apikey=")
        || lower.contains("token=")
        || lower.contains("secret=")
        || lower.contains("password=")
        || (trimmed.len() >= 30
            && trimmed
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'))
    {
        "***"
    } else {
        word
    }
}

fn format_log_tail(raw: &str, max_chars: usize) -> Option<String> {
    let mut lines: Vec<String> = raw
        .lines()
        .map(|l| {
            let cleaned: String = l
                .chars()
                .map(|c| if c.is_control() { ' ' } else { c })
                .collect();
            let mut redact_next = false;
            cleaned
                .split_whitespace()
                .map(|w| {
                    if redact_next {
                        redact_next = false;
                        return "***";
                    }
                    if w.eq_ignore_ascii_case("bearer") {
                        redact_next = true;
                        return w;
                    }
                    redact_log_token(w)
                })
                .collect::<Vec<_>>()
                .join(" ")
        })
        .filter(|l| !l.is_empty())
        .rev()
        .take(3)
        .collect();
    if lines.is_empty() {
        return None;
    }
    lines.reverse();
    let joined = lines.join(" | ");
    let count = joined.chars().count();
    if count <= max_chars {
        Some(joined)
    } else {
        Some(joined.chars().skip(count - max_chars).collect())
    }
}

fn gateway_failure_detail(
    home: &Path,
    identity: super::files::Identity,
    log_offset: u64,
    stderr_buf: &Arc<Mutex<Vec<u8>>>,
    last_state: Option<&str>,
) -> String {
    let log_text = read_log_tail_since(home, identity, log_offset);
    let stderr_text = {
        let bytes = stderr_buf.lock().unwrap();
        String::from_utf8_lossy(&bytes).into_owned()
    };
    if let Some(hint) = stderr_hint(&log_text).or_else(|| stderr_hint(&stderr_text)) {
        return hint.into();
    }
    if let Some(tail) = format_log_tail(&log_text, 200) {
        return format!("gateway.log: {tail}");
    }
    if let Some(tail) = format_log_tail(&stderr_text, 200) {
        return format!("stderr: {tail}");
    }
    match last_state {
        Some(state) => format!("socket state: {state}; its log is in ~/.hermes/logs/gateway.log"),
        None => "no gateway.sock yet; its log is in ~/.hermes/logs/gateway.log".into(),
    }
}

/// Stops `generation` when it never became ready or is still a temporary gateway with no sessions.
async fn stop_if_unused(generation: u64) {
    let _starting = STARTING.lock().await;
    let old = {
        let mut slot = GATEWAY.lock().unwrap();
        let stop_it = slot.as_ref().is_some_and(|g| {
            g.generation == generation && (!g.ready || (!g.keep_alive && !has_sessions()))
        });
        stop_it.then(|| slot.take()).flatten()
    };
    if let Some(gateway) = old {
        end(gateway.child, gateway.workload).await;
    }
}

/// Stops a temporary or abandoned Hermes gateway if its caller is cancelled before cleanup runs.
struct IdleGatewayGuard(Option<u64>);

impl Drop for IdleGatewayGuard {
    fn drop(&mut self) {
        if let Some(generation) = self.0.take()
            && let Ok(rt) = tokio::runtime::Handle::try_current()
        {
            rt.spawn(stop_if_unused(generation));
        }
    }
}

/// Starts Hermes's shared v0.23+ gateway in its own cgroup when needed (no-op on v0.21 sandboxes).
/// Restarts it when the Cloud environment changed, unless another Hermes turn is running.
/// Returns `Some(generation)` when `temporary` started a new gateway that the caller may stop when idle.
async fn ensure(
    config: &Config,
    storage: &Arc<Guard>,
    own: Option<&watch::Receiver<Progress>>,
    temporary: bool,
) -> io::Result<Option<u64>> {
    let Some(profile) = config.harnesses.get(&super::Kind::Hermes) else {
        return Ok(None);
    };
    if !uses_gateway(profile) {
        return Ok(None);
    }
    if profile.home.canonicalize()? != config.account_home.join(".hermes").canonicalize()? {
        return Err(invalid(
            "Hermes home must belong to the configured agent account".into(),
        ));
    }
    let _starting = STARTING.lock().await;
    let old = {
        let mut gateway = GATEWAY.lock().unwrap();
        match gateway.as_mut() {
            Some(g) => {
                if alive(g) && g.ready && (g.environment == environment(config) || others_busy(own))
                {
                    if !temporary {
                        g.keep_alive = true;
                    }
                    return Ok(None);
                }
                Some((g.child.take(), g.workload.take()))
            }
            None => None,
        }
    };
    if let Some((child, workload)) = old {
        end(child, workload).await;
    }
    let identity = config.storage.as_ref().map(|p| (p.agent_uid, p.agent_gid));
    let log_offset = open_gateway_log(&profile.home, identity)
        .and_then(|file| file.metadata().ok())
        .map_or(0, |metadata| metadata.len());
    let mut command = child_command(&profile.binary, config);
    // One gateway serves every Hermes session, so it has no single repository to scope the hook to.
    super::strip_ai_co_authors_env(&mut command, None);
    super::cloudroom_inference::apply_env(&mut command, config);
    command
        .env("HERMES_YOLO_MODE", "1")
        .env("TERMINAL_ENV", "local")
        .env("HERMES_ACP_SKIP_CONFIGURED_MCP", "1")
        // Core supervises gateway restarts; Hermes's own storm breaker would sleep up to 80s before binding its socket.
        .env("HERMES_GATEWAY_MAX_STARTS", "0")
        .current_dir(&config.account_home)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .args(["--profile", "default", "gateway", "run", "--quiet"]);
    drop_messaging_env(&mut command);
    let (mut child, workload) = storage.spawn_writer(&mut command)?;
    let stderr_buf = Arc::new(Mutex::new(Vec::new()));
    if let Some(mut stderr) = child.stderr.take() {
        let capture = Arc::clone(&stderr_buf);
        tokio::spawn(async move {
            let mut chunk = [0u8; 1024];
            while let Ok(n) = stderr.read(&mut chunk).await {
                if n == 0 {
                    break;
                }
                let mut buf = capture.lock().unwrap();
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() > GATEWAY_STDERR_BYTES {
                    let drop_n = buf.len() - GATEWAY_STDERR_BYTES;
                    buf.drain(..drop_n);
                }
            }
        });
    }
    let generation = GATEWAY_GEN.fetch_add(1, Ordering::Relaxed) + 1;
    *GATEWAY.lock().unwrap() = Some(Gateway {
        generation,
        ready: false,
        keep_alive: !temporary,
        child: Some(child),
        workload,
        environment: environment(config),
        config: config.clone(),
        storage: storage.clone(),
    });
    let mut cancel_guard = IdleGatewayGuard(Some(generation));
    let mut last_state: Option<String> = None;
    let deadline = tokio::time::Instant::now() + GATEWAY_START_TIMEOUT;
    loop {
        if gateway_pid().is_none() {
            cancel_guard.0 = None;
            tokio::time::sleep(Duration::from_millis(25)).await;
            let detail = gateway_failure_detail(
                &profile.home,
                identity,
                log_offset,
                &stderr_buf,
                last_state.as_deref(),
            );
            return Err(io::Error::other(format!(
                "Hermes's gateway stopped while starting ({detail})"
            )));
        }
        if let Some(state) = gateway_state(&profile.home, identity).await? {
            if state == "ready" {
                if let Some(g) = GATEWAY.lock().unwrap().as_mut()
                    && g.generation == generation
                {
                    g.ready = true;
                }
                cancel_guard.0 = None;
                return Ok(temporary.then_some(generation));
            }
            last_state = Some(state);
        }
        if tokio::time::Instant::now() > deadline {
            cancel_guard.0 = None;
            // Snapshot gateway.log BEFORE SIGTERM so shutdown boilerplate does not bury where startup stalled.
            let detail = gateway_failure_detail(
                &profile.home,
                identity,
                log_offset,
                &stderr_buf,
                last_state.as_deref(),
            );
            let old = GATEWAY
                .lock()
                .unwrap()
                .as_mut()
                .map(|g| (g.child.take(), g.workload.take()));
            if let Some((child, workload)) = old {
                end(child, workload).await;
            }
            return Err(io::Error::other(format!(
                "Hermes's gateway did not become ready within {} seconds ({detail})",
                GATEWAY_START_TIMEOUT.as_secs()
            )));
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// Readies Hermes's shared v0.23+ gateway before a session starts. No-op on v0.21 sandboxes.
pub async fn prepare(config: &Config, storage: &Arc<Guard>) -> io::Result<()> {
    if let Some(profile) = config.harnesses.get(&Kind::Hermes) {
        preflight(config, profile)?;
    }
    ensure(config, storage, None, false).await.map(drop)
}

/// Before each turn: restarts a stopped or outdated Hermes gateway unless another turn is busy.
pub(super) async fn refresh(handle: &Handle) -> io::Result<()> {
    let shared = GATEWAY
        .lock()
        .unwrap()
        .as_ref()
        .map(|g| (g.config.clone(), g.storage.clone()));
    let Some((config, storage)) = shared else {
        return Ok(());
    };
    ensure(&config, &storage, Some(&handle.process.progress), false)
        .await
        .map(drop)
}

/// Stops the supervised Hermes gateway with Core, after its sessions have closed.
pub async fn stop() {
    let old = GATEWAY.lock().unwrap().take();
    if let Some(gateway) = old {
        end(gateway.child, gateway.workload).await;
    }
}

const PREFLIGHT_READ_LIMIT: u64 = 256 * 1024;
const LOCAL_ONLY_PROVIDERS: &[&str] = &[
    "ollama",
    "lmstudio",
    "lm-studio",
    "llama.cpp",
    "llamacpp",
    "localai",
];

fn read_bounded(path: &Path) -> Option<String> {
    let file = std::fs::File::open(path).ok()?;
    let mut text = String::new();
    file.take(PREFLIGHT_READ_LIMIT)
        .read_to_string(&mut text)
        .ok()?;
    Some(text)
}

fn strip_yaml_value(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    let unquoted = if let Some(rest) = trimmed.strip_prefix('"') {
        rest.split('"').next().unwrap_or("").trim()
    } else if let Some(rest) = trimmed.strip_prefix('\'') {
        rest.split('\'').next().unwrap_or("").trim()
    } else {
        trimmed.split('#').next().unwrap_or("").trim()
    };
    if unquoted.is_empty()
        || matches!(
            unquoted.to_ascii_lowercase().as_str(),
            "null" | "~" | "none"
        )
    {
        return None;
    }
    Some(unquoted.to_owned())
}

fn is_local_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    let without_scheme = lower
        .strip_prefix("http://")
        .or_else(|| lower.strip_prefix("https://"))
        .unwrap_or(&lower);
    let authority = without_scheme.split('/').next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host = if let Some(bracketed) = host_port.strip_prefix('[') {
        bracketed.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    if matches!(
        host,
        "localhost"
            | "0.0.0.0"
            | "::1"
            | "::"
            | "host.docker.internal"
            | "cloudroom-local-only.invalid"
    ) || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.starts_with("127.")
        || host.starts_with("10.")
        || host.starts_with("192.168.")
        || host.starts_with("169.254.")
    {
        return true;
    }
    if let Some(rest) = host.strip_prefix("172.")
        && let Some(second) = rest.split('.').next().and_then(|s| s.parse::<u8>().ok())
        && (16..=31).contains(&second)
    {
        return true;
    }
    false
}

/// Extracts `(default_provider, default_base_url, has_inline_api_key)` from `~/.hermes/config.yaml`.
fn parse_config_summary(text: &str) -> (Option<String>, Option<String>, bool) {
    let trimmed = text.trim();
    if trimmed.starts_with('{')
        && let Ok(val) = serde_json::from_str::<Value>(trimmed)
    {
        let model = val.get("model");
        let provider = model
            .and_then(|m| m.get("provider"))
            .or_else(|| val.get("provider"))
            .and_then(Value::as_str)
            .and_then(strip_yaml_value);
        let base_url = model
            .and_then(|m| m.get("base_url"))
            .or_else(|| val.get("base_url"))
            .and_then(Value::as_str)
            .and_then(strip_yaml_value);
        let has_key = has_json_secret(&val);
        return (provider, base_url, has_key);
    }
    let mut in_model = false;
    let mut model_child_indent: Option<usize> = None;
    let mut provider = None;
    let mut base_url = None;
    let mut top_base_url = None;
    let mut has_key = false;
    for line in text.lines() {
        let stripped = line.trim();
        if stripped.is_empty() || stripped.starts_with('#') {
            continue;
        }
        let indent = line.len() - line.trim_start().len();
        if let Some((raw_key, raw_val)) = stripped.split_once(':') {
            let key = raw_key.trim().trim_matches(|c| c == '"' || c == '\'');
            let key_lower = key.to_ascii_lowercase();
            if key_lower == "api_key" && strip_yaml_value(raw_val).is_some() {
                has_key = true;
            }
            if indent == 0 {
                in_model = key_lower == "model";
                model_child_indent = None;
                if key_lower == "provider" && provider.is_none() {
                    provider = strip_yaml_value(raw_val);
                } else if key_lower == "base_url" && top_base_url.is_none() {
                    top_base_url = strip_yaml_value(raw_val);
                }
            } else if in_model {
                let target_indent = *model_child_indent.get_or_insert(indent);
                if indent == target_indent {
                    if key_lower == "provider" {
                        provider = strip_yaml_value(raw_val);
                    } else if key_lower == "base_url" {
                        base_url = strip_yaml_value(raw_val);
                    }
                }
            }
        }
    }
    (provider, base_url.or(top_base_url), has_key)
}

fn has_json_secret(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().any(has_json_secret),
        Value::Object(map) => map.iter().any(|(k, v)| match v {
            Value::String(s) => {
                let lower = k.to_ascii_lowercase();
                !s.trim().is_empty()
                    && (lower.ends_with("key")
                        || lower.ends_with("token")
                        || lower.ends_with("access")
                        || lower.ends_with("refresh")
                        || lower.ends_with("secret"))
            }
            _ => has_json_secret(v),
        }),
        _ => false,
    }
}

const CLOUD_PROVIDER_ENV_PREFIXES: &[&str] = &[
    "OPENROUTER_",
    "ANTHROPIC_",
    "OPENAI_",
    "NOUS_",
    "GEMINI_",
    "GOOGLE_",
    "VENICE_",
    "XAI_",
    "DEEPSEEK_",
    "MISTRAL_",
    "GROQ_",
    "MINIMAX_",
    "ZAI_",
    "ZHIPU_",
    "GLM_",
    "KIMI_",
    "MOONSHOT_",
    "CEREBRAS_",
    "TOGETHER_",
    "FIREWORKS_",
    "COHERE_",
    "PERPLEXITY_",
    "BEDROCK_",
    "AZURE_OPENAI_",
    "VERTEX_",
    "AI_GATEWAY_",
    "HERMES_",
    "LLM_",
    "CUSTOM_API_KEY",
];

fn has_env_secret(text: &str, provider_scoped: bool) -> bool {
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let body = trimmed.strip_prefix("export ").unwrap_or(trimmed).trim();
        let Some((key, val)) = body.split_once('=') else {
            continue;
        };
        let key = key.trim().to_ascii_uppercase();
        let val = val.trim().trim_matches(|c| c == '"' || c == '\'').trim();
        if val.is_empty() {
            continue;
        }
        let looks_secret = key.contains("API_KEY")
            || key.ends_with("_KEY")
            || key.ends_with("_TOKEN")
            || key.ends_with("_SECRET")
            || key == "API_KEY"
            || key.ends_with("_CREDENTIALS");
        if !looks_secret {
            continue;
        }
        if !provider_scoped
            || key == "API_KEY"
            || CLOUD_PROVIDER_ENV_PREFIXES
                .iter()
                .any(|prefix| key.starts_with(prefix))
        {
            return true;
        }
    }
    false
}

pub(crate) const SIGN_IN: &str = "Hermes has no API key or login in Cloud. Sign in to Hermes on your computer with login copying enabled, or add a provider API key in Settings → Cloud environment.";
pub(crate) const LOCAL_PROVIDER: &str = "Hermes's default provider in ~/.hermes/config.yaml points to a local server that Cloud can't reach. Start a Local thread on your computer, or switch Hermes's default provider to a cloud provider and retry.";

fn preflight(config: &Config, profile: &HarnessConfig) -> io::Result<()> {
    check_setup(config, profile).map_err(|why| invalid(why.into()))
}

/// Check before accepting a session and again when launching Hermes, since the login can change.
pub(crate) fn check_setup(config: &Config, profile: &HarnessConfig) -> Result<(), &'static str> {
    let config_text = read_bounded(&profile.home.join("config.yaml"));
    let (provider, base_url, config_has_key) = config_text
        .as_deref()
        .map(parse_config_summary)
        .unwrap_or((None, None, false));
    let local_url = base_url.as_deref().is_some_and(is_local_url);
    let local_provider = provider
        .as_deref()
        .is_some_and(|p| LOCAL_ONLY_PROVIDERS.contains(&p.to_ascii_lowercase().as_str()))
        && base_url.as_deref().is_none_or(is_local_url);
    if local_url || local_provider {
        return Err(LOCAL_PROVIDER);
    }
    // Check for missing credentials only on real Hermes installs (never bare fake-binary tests).
    if profile
        .home
        .join("hermes-agent/acp_adapter/entry.py")
        .is_file()
    {
        let auth_has_secret = read_bounded(&profile.home.join("auth.json"))
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .is_some_and(|val| has_json_secret(&val));
        let dot_env_has_secret =
            read_bounded(&profile.home.join(".env")).is_some_and(|t| has_env_secret(&t, false));
        let cloud_env_has_secret = read_bounded(&config.state_dir.join("environment"))
            .is_some_and(|t| has_env_secret(&t, true));
        let has_cloudroom = super::cloudroom_inference::read_token(config).is_some();
        if !auth_has_secret
            && !dot_env_has_secret
            && !cloud_env_has_secret
            && !config_has_key
            && !has_cloudroom
        {
            return Err(SIGN_IN);
        }
    }
    Ok(())
}

fn parse_session_models(session: &Value) -> Vec<Model> {
    let current = session["models"]["currentModelId"]
        .as_str()
        .or_else(|| cursor::option_value(session, "model"))
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let mut ids: Vec<String> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let push = |ids: &mut Vec<String>, seen: &mut HashSet<String>, id: &str| {
        let trimmed = id.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_owned()) {
            ids.push(trimmed.to_owned());
        }
    };
    if let Some(current) = current {
        push(&mut ids, &mut seen, current);
    }
    if let Some(available) = session["models"]["availableModels"].as_array() {
        for item in available {
            if let Some(id) = item["modelId"].as_str() {
                push(&mut ids, &mut seen, id);
            }
        }
    }
    if ids.len() <= usize::from(current.is_some())
        && let Some(options) = session["configOptions"]
            .as_array()
            .and_then(|opts| opts.iter().find(|o| o["id"] == "model"))
            .and_then(|opt| opt["options"].as_array())
    {
        for opt in options {
            if let Some(id) = opt["value"].as_str() {
                push(&mut ids, &mut seen, id);
            }
        }
    }
    let levels: Vec<String> = REASONING_LEVELS.iter().map(|l| (*l).to_owned()).collect();
    ids.into_iter()
        .map(|model| Model {
            model,
            reasoning_levels: levels.clone(),
            ..Default::default()
        })
        .collect()
}

/// Discovers Hermes's available models over ACP (`initialize` + `session/new`).
/// Fails fast when auth/config preflight fails, and stops any temporary gateway it started when idle.
pub(crate) async fn list_models(
    config: &Config,
    storage: &Arc<Guard>,
) -> (io::Result<Vec<Model>>, Option<Event>) {
    let Some(profile) = config.harnesses.get(&Kind::Hermes) else {
        return (Err(io::Error::other("Hermes is not configured")), None);
    };
    if let Err(error) = preflight(config, profile) {
        return (Err(error), None);
    }
    let started_gateway = match ensure(config, storage, None, true).await {
        Ok(started) => started,
        Err(error) => return (Err(error), None),
    };
    let mut gateway_guard = IdleGatewayGuard(started_gateway);
    let (handle, mut events) = match Handle::spawn_inner(
        config,
        Kind::Hermes,
        None,
        (true, true),
        (None, Vec::new()),
        None,
        true,
    ) {
        Ok(spawned) => spawned,
        Err(error) => {
            if let Some(generation) = gateway_guard.0.take() {
                stop_if_unused(generation).await;
            }
            return (Err(error), None);
        }
    };
    struct ShutdownGuard<'a>(&'a Handle);
    impl Drop for ShutdownGuard<'_> {
        fn drop(&mut self) {
            self.0.request_shutdown();
        }
    }
    let drain = tokio::spawn(async move {
        while let Some(event) = events.recv().await {
            if matches!(event, Event::Exited { .. }) {
                return Some(event);
            }
        }
        None
    });
    let result = {
        let _shutdown = ShutdownGuard(&handle);
        tokio::time::timeout(Duration::from_secs(25), async {
            cursor::initialize(&handle, "Hermes").await?;
            let session = handle
                .call(
                    "session/new",
                    json!({"cwd": handle.repository, "mcpServers": []}),
                )
                .await?;
            let models = parse_session_models(&session);
            if models.is_empty() {
                return Err(io::Error::other("Hermes returned no models"));
            }
            Ok(models)
        })
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "Hermes model discovery timed out"))
        .and_then(|result| result)
    };
    let exit = drain.await.ok().flatten();
    if let Some(generation) = gateway_guard.0.take() {
        stop_if_unused(generation).await;
    }
    (result, exit)
}

/// Hermes v0.21 used 36-char UUIDs; v0.23+ gateway sessions use 70-char `local-<sha256>` IDs.
/// Hermes never puts this ID in a file path (`native_path` is always `state.db`).
fn valid_id(id: &str) -> bool {
    (1..=128).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn invalid(message: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

/// True when `needle` appears in `haystack` bounded by non-word ASCII characters.
fn contains_word(haystack: &str, needle: &str) -> bool {
    let bytes = haystack.as_bytes();
    let mut start = 0;
    while let Some(rel) = haystack[start..].find(needle) {
        let pos = start + rel;
        let end = pos + needle.len();
        let before_ok =
            pos == 0 || !(bytes[pos - 1].is_ascii_alphanumeric() || bytes[pos - 1] == b'_');
        let after_ok =
            end == bytes.len() || !(bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_');
        if before_ok && after_ok {
            return true;
        }
        start = pos + 1;
    }
    false
}

fn is_info_or_debug_line(lower: &str) -> bool {
    lower.contains(" info ")
        || lower.contains(" info:")
        || lower.contains("[info]")
        || lower.starts_with("info:")
        || lower.starts_with("info ")
        || lower.contains(" debug ")
        || lower.contains(" debug:")
        || lower.contains("[debug]")
        || lower.starts_with("debug:")
        || lower.starts_with("debug ")
}

fn line_hint(lower: &str) -> Option<&'static str> {
    if is_info_or_debug_line(lower) {
        return None;
    }
    if lower.contains("no module named 'anthropic'")
        || lower.contains("pm install --extra anthropic")
        || (lower.contains("lazy installs are disabled") && contains_word(lower, "anthropic"))
    {
        return Some(
            "Hermes needs its optional 'anthropic' Python extra for this provider, which is not installed in this sandbox.",
        );
    }
    if (contains_word(lower, "nous")
        || contains_word(lower, "portal")
        || contains_word(lower, "oauth"))
        && (contains_word(lower, "invalid_grant")
            || lower.contains("refresh token")
            || contains_word(lower, "revoked")
            || contains_word(lower, "reused")
            || contains_word(lower, "expired"))
    {
        return Some(
            "Hermes's OAuth login expired or was revoked (Nous Portal single-use refresh tokens can be revoked when shared between your computer and Cloud). Sign in to Hermes again on your computer, or add a provider API key in Settings → Cloud environment.",
        );
    }
    if contains_word(lower, "update_paused")
        || lower.contains("gateway draining")
        || contains_word(lower, "gatewayunavailable")
    {
        return Some("Hermes's gateway is updating or restarting. Retry in a moment.");
    }
    if contains_word(lower, "authenticationerror")
        || lower.contains("401 unauthorized")
        || lower.contains("no credentials")
        || ((lower.contains("api_key") || lower.contains("api key") || lower.contains("api-key"))
            && (contains_word(lower, "missing")
                || lower.contains("not set")
                || lower.contains("not configured")
                || contains_word(lower, "invalid")
                || contains_word(lower, "required")
                || contains_word(lower, "empty")
                || lower.contains("no api key")))
    {
        return Some(
            "Hermes has no working API key or login for this provider in Cloud. Sign in with Hermes on your computer (copied on wake), or add the provider's API key in Settings → Cloud environment.",
        );
    }
    if lower.contains("rate limit")
        || lower.contains("ratelimit")
        || lower.contains("too many requests")
        || lower.contains("insufficient_quota")
        || lower.contains("insufficient credits")
        || lower.contains("insufficient balance")
        || ((contains_word(lower, "429") || contains_word(lower, "402"))
            && (contains_word(lower, "error")
                || contains_word(lower, "http")
                || contains_word(lower, "status")
                || contains_word(lower, "quota")
                || contains_word(lower, "limit")
                || contains_word(lower, "billing")
                || contains_word(lower, "credits")))
    {
        return Some(
            "Hermes's model provider rejected the request due to a rate limit or quota/billing limit.",
        );
    }
    None
}

/// Words Hermes puts in its last message when a turn fails (its agent/turn_failure_copy.py), and the reason we count.
/// Local has the same list: HERMES_FAILURE_REASONS in gui/packages/provider-bridge-acp/src/dialect.ts.
const FAILURE_REASONS: &[(&str, &str)] = &[
    ("so the model can't be reached", "login"),
    ("Billing or credits exhausted", "billing"),
    ("rate-limited every one of", "rate_limit"),
    ("is rate-limiting requests right now", "rate_limit"),
    ("reported it was overloaded on all", "overloaded"),
    ("returned a server error on all", "server_error"),
    ("didn't respond in time on any of", "timeout"),
    ("didn't answer after", "no_answer"),
    ("' isn't available on ", "model_unavailable"),
    ("rejected this request as malformed", "malformed_request"),
    ("rejected this request as too large", "context_too_large"),
    ("has grown too large to send", "context_too_large"),
    ("has grown too long for", "context_too_large"),
    ("is too long for", "context_too_large"),
    ("hit its output length limit", "output_limit"),
    ("safety filter refused this request", "safety_filter"),
    ("refused this request because of a policy", "account_policy"),
    ("doesn't serve requests from the region", "region_blocked"),
    (
        "blocked the request before it reached the model",
        "firewall",
    ),
    ("sent back an empty or broken reply", "empty_reply"),
    (
        "rejected the request and retrying won't help",
        "request_rejected",
    ),
    ("Hermes hit an internal error", "hermes_error"),
    ("Hermes hit repeated errors", "hermes_error"),
];

/// Hermes answers every failed turn with "Internal error". Names the reason with a fixed code and the provider's HTTP
/// status. It goes to our stats, so it never holds Hermes's own words: those are already in the chat.
pub(super) fn turn_error(details: &str, reply: &str) -> String {
    let failed = "Hermes failed the turn";
    if !details.contains("admitted_turn_failed") {
        let details = details.to_ascii_lowercase().replace(' ', "_");
        let code = [
            "model_resolution_failed",
            "acp_content_invalid",
            "storage_unavailable",
            "gateway_draining",
            "gateway_disconnected",
        ]
        .into_iter()
        .find(|code| details.contains(code));
        return format!("{failed}: Internal error ({}).", code.unwrap_or("other"));
    }
    if reply.trim().is_empty() {
        return format!("{failed} and gave no reason (no_message).");
    }
    let code = FAILURE_REASONS
        .iter()
        .find(|(words, _)| reply.contains(words))
        .map_or("unrecognized", |(_, code)| code);
    let status = reply
        .split_once(": HTTP ")
        .and_then(|(_, rest)| rest.get(..3))
        .filter(|status| status.bytes().all(|b| b.is_ascii_digit()))
        .map(|status| format!(", HTTP {status}"))
        .unwrap_or_default();
    format!("{failed} ({code}{status}). See its message above.")
}

/// Maps known Hermes stderr lines to fixed, actionable messages. Never returns raw stderr.
fn stderr_hint(stderr: &str) -> Option<&'static str> {
    let tail: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .rev()
        .take(40)
        .collect();
    for line in tail {
        let lower = line.to_ascii_lowercase();
        if let Some(hint) = line_hint(&lower) {
            return Some(hint);
        }
    }
    None
}

async fn explain_error(
    handle: &Handle,
    error: io::Error,
    default_provider_note: Option<&str>,
) -> io::Error {
    // Give the stderr reader a brief tick to drain lines flushed right before the JSON-RPC error.
    tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    let stderr = handle.stderr_tail();
    let hint = stderr_hint(&stderr);
    match (default_provider_note, hint) {
        (Some(note), Some(hint)) => io::Error::new(error.kind(), format!("{error}. {note} {hint}")),
        (Some(note), None) => io::Error::new(error.kind(), format!("{error}. {note}")),
        (None, Some(hint)) => io::Error::new(error.kind(), format!("{error}. {hint}")),
        (None, None) => error,
    }
}

pub(super) fn command(config: &Config, profile: &HarnessConfig) -> io::Result<Command> {
    if profile.home.canonicalize()? != config.account_home.join(".hermes").canonicalize()? {
        return Err(invalid(
            "Hermes home must belong to the configured agent account".into(),
        ));
    }
    preflight(config, profile)?;
    let mut command = child_command(&profile.binary, config);
    // Cloud agents run in full access (ADR 0045), and their commands run in this sandbox even when the
    // Mac's Hermes uses Docker or SSH. MCP servers from the Mac's config may not exist here (ADR 0044).
    super::cloudroom_inference::apply_env(&mut command, config);
    command
        .env("HERMES_YOLO_MODE", "1")
        .env("TERMINAL_ENV", "local")
        .env("HERMES_ACP_SKIP_CONFIGURED_MCP", "1")
        .arg("acp");
    drop_messaging_env(&mut command);
    Ok(command)
}

pub(super) async fn start(handle: &Handle) -> io::Result<String> {
    {
        let mut sessions = SESSIONS.lock().unwrap();
        sessions.retain(|s| s.has_changed().is_ok());
        sessions.push(handle.process.progress.clone());
    }
    cursor::initialize(handle, "Hermes").await?;
    let mut params = json!({"cwd":handle.repository,"mcpServers":[]});
    // `session/resume` silently starts a new session when Hermes lost the old one; `session/load` says so.
    let method = if let Some(saved) = &handle.resume {
        params["sessionId"] = json!(saved.id);
        "session/load"
    } else {
        "session/new"
    };
    let requested = handle.profile.model.as_str();
    let (id, session) = match cursor::attach(handle, "Hermes", method, params).await {
        Ok(opened) => opened,
        Err(error) => {
            let note = (error.kind() == io::ErrorKind::InvalidInput
                && handle.resume.is_none()
                && requested != "default")
                .then(|| {
                    format!(
                        "Hermes opens every new session with the default provider in ~/.hermes/config.yaml before it switches to {requested}, so that provider's sign-in must work too."
                    )
                });
            return Err(explain_error(handle, error, note.as_deref()).await);
        }
    };
    // A real session always has modes. Hermes answers `{}` both for a session it doesn't have and for one it can't
    // rebuild, as when the sign-in to its provider failed; only its session list tells the two apart.
    if session["modes"].is_null() {
        return Err(match listed(handle, &id).await {
            Ok(false) => io::Error::new(
                io::ErrorKind::NotFound,
                format!("Hermes no longer has session {id} in ~/.hermes/{DATABASE}"),
            ),
            Ok(true) => io::Error::other(format!(
                "Hermes still has session {id} but could not open it, usually because the sign-in to its provider failed. Sign in to Hermes again where its login comes from (Cloudroom copies your Mac's Hermes login to a Cloud sandbox when it next wakes; on your own server, sign in on that host), then retry. The session is kept."
            )),
            Err(error) => io::Error::new(
                error.kind(),
                format!(
                    "Hermes could not open session {id} or check that it still has it: {error}"
                ),
            ),
        });
    }
    let session_default = session["models"]["currentModelId"]
        .as_str()
        .or_else(|| cursor::option_value(&session, "model"))
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_owned);
    if requested != "default"
        && session["models"]["currentModelId"] != requested
        && let Err(error) = handle
            .call(
                "session/set_model",
                json!({"sessionId":id,"modelId":requested}),
            )
            .await
    {
        let base = invalid(format!(
            "Hermes model {requested} is unavailable in Cloud: {error}. Sign in to its provider with Hermes on your Mac, and Cloudroom copies that login to Cloud."
        ));
        return Err(explain_error(handle, base, None).await);
    }
    let active_model = if requested != "default" {
        requested
    } else {
        session_default.as_deref().unwrap_or("default")
    };
    handle.set_live_model(active_model);
    let mut active_reasoning =
        cursor::option_value(&session, "reasoning_effort").map(str::to_owned);
    // Like Local threads, Hermes takes the effort as a session option (provider-acp).
    if let Some(reasoning) = handle.reasoning.as_deref() {
        handle
            .call(
                "session/set_config_option",
                json!({"sessionId":id,"configId":"reasoning_effort","value":reasoning}),
            )
            .await?;
        active_reasoning = Some(reasoning.to_owned());
    }
    *handle.acp_config.lock().unwrap() = json!({
        "default_model": session_default,
        "reasoning_effort": active_reasoning,
    });
    Ok(id)
}

/// Switches Hermes's model or reasoning effort on the live session before sending a turn.
/// A rejected switch keeps the previous model/effort intact and fails only this turn cleanly.
pub(super) async fn send(handle: &Handle, request: &str, input: &Value) -> io::Result<()> {
    if let Some(requested) = input["model"].as_str() {
        let target = if requested == "default" {
            handle.acp_config.lock().unwrap()["default_model"]
                .as_str()
                .map(str::to_owned)
        } else {
            Some(requested.to_owned())
        };
        if let Some(model) = target
            && model != handle.live_model()
        {
            let id = handle.native()?;
            if let Err(error) = handle
                .call(
                    "session/set_model",
                    json!({"sessionId": id, "modelId": model}),
                )
                .await
            {
                let base = invalid(format!(
                    "Hermes model {model} is unavailable in Cloud: {error}. Sign in to its provider with Hermes on your Mac, and Cloudroom copies that login to Cloud."
                ));
                return Err(explain_error(handle, base, None).await);
            }
            handle.set_live_model(&model);
        }
    }
    if let Some(reasoning) = handle.reasoning.as_deref() {
        let current = handle.acp_config.lock().unwrap()["reasoning_effort"]
            .as_str()
            .map(str::to_owned);
        if current.as_deref() != Some(reasoning) {
            let id = handle.native()?;
            handle
                .call(
                    "session/set_config_option",
                    json!({"sessionId": id, "configId": "reasoning_effort", "value": reasoning}),
                )
                .await
                .map_err(|error| {
                    invalid(format!(
                        "Hermes could not switch reasoning effort to {reasoning}: {error}"
                    ))
                })?;
            handle.acp_config.lock().unwrap()["reasoning_effort"] = json!(reasoning);
        }
    }
    cursor::send(handle, request, input).await
}

/// Whether Hermes still lists session `id`, page by page (it lists up to 1,000, 50 a page).
async fn listed(handle: &Handle, id: &str) -> io::Result<bool> {
    let mut params = json!({});
    for _ in 0..LIST_PAGES {
        let page = handle.call("session/list", params).await?;
        let sessions = page["sessions"]
            .as_array()
            .ok_or_else(|| io::Error::other("Hermes returned no session list"))?;
        if sessions.iter().any(|session| session["sessionId"] == id) {
            return Ok(true);
        }
        let Some(cursor) = page["nextCursor"].as_str() else {
            return Ok(false);
        };
        params = json!({"cursor":cursor});
    }
    Err(io::Error::other("Hermes lists too many sessions to check"))
}

pub(super) fn validate(
    profile: &HarnessConfig,
    saved: &Resume,
    identity: super::files::Identity,
) -> io::Result<()> {
    if !valid_id(&saved.id) || saved.path != profile.home.join(DATABASE) {
        return Err(io::Error::other(
            "Hermes native path does not match its session",
        ));
    }
    let file = super::files::open(&profile.home, Path::new(&saved.path), identity)?;
    if file.metadata()?.len() == 0 {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "Hermes session store is empty",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        Command, child_command, command, gateway_pid, prepare, read_log_tail_since, stderr_hint,
        stop,
    };
    use crate::{
        config::{Config, HarnessConfig},
        runtime::Kind,
        workspace::storage::Guard,
    };
    use std::{collections::BTreeMap, os::unix::fs::PermissionsExt, sync::Arc, time::Duration};

    #[test]
    fn stderr_hint_avoids_false_positives_and_matches_same_line_errors() {
        // Substring collisions, INFO lines, and cross-line splits must not trigger hints.
        assert_eq!(
            stderr_hint(
                "2026-12-01 INFO: synchronous mode enabled, session=abc429def, OPENAI_API_KEY loaded\n\
                 2026-12-01 INFO: nous portal connected\n\
                 ERROR: synchronous cache expired for session 994291234"
            ),
            None
        );
        assert!(
            stderr_hint("ModuleNotFoundError: No module named 'anthropic'")
                .unwrap()
                .contains("anthropic")
        );
        assert!(
            stderr_hint("ERROR: Nous Portal OAuth invalid_grant: refresh token revoked")
                .unwrap()
                .contains("OAuth login expired")
        );
        assert!(
            stderr_hint("WARNING: Gateway draining: update_paused")
                .unwrap()
                .contains("updating or restarting")
        );
        assert!(
            stderr_hint("AuthenticationError: Missing API key for openrouter")
                .unwrap()
                .contains("no working API key")
        );
        assert!(
            stderr_hint("ERROR: OPENAI_API_KEY is missing")
                .unwrap()
                .contains("no working API key")
        );
        assert!(
            stderr_hint("ERROR: HTTP 429 Too Many Requests")
                .unwrap()
                .contains("rate limit")
        );
    }

    #[test]
    fn gateway_log_tail_reads_only_a_real_log_file() {
        let home =
            std::env::temp_dir().join(format!("cloudroom-hermes-log-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(home.join("logs")).unwrap();
        let log = home.join("logs/gateway.log");
        std::fs::write(&log, "old line\nnew failure\n").unwrap();
        assert_eq!(read_log_tail_since(&home, None, 9), "new failure\n");

        // The agent owns the log, so a link to another file or a FIFO is never read.
        let secret = home.join("secret");
        std::fs::write(&secret, "not a gateway log\n").unwrap();
        std::fs::remove_file(&log).unwrap();
        std::os::unix::fs::symlink(&secret, &log).unwrap();
        assert_eq!(read_log_tail_since(&home, None, 0), "");
        std::fs::remove_file(&log).unwrap();
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&log)
                .status()
                .unwrap()
                .success()
        );
        assert_eq!(read_log_tail_since(&home, None, 0), "");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[tokio::test]
    async fn prepare_skips_v21_and_supervises_v23_gateway_lifecycle() {
        let dir =
            std::env::temp_dir().join(format!("cloudroom-hermes-gw-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let hermes_home = dir.join(".hermes");
        let state_dir = dir.join("state");
        std::fs::create_dir_all(&hermes_home).unwrap();
        std::fs::create_dir_all(&state_dir).unwrap();

        let fake_bin = dir.join("fake-hermes");
        std::fs::write(
            &fake_bin,
            r#"#!/usr/bin/env python3
import json, os, signal, socket, sys
assert sys.argv[1:] == ["--profile", "default", "gateway", "run", "--quiet"], sys.argv
assert os.environ.get("HERMES_GATEWAY_MAX_STARTS") == "0", os.environ.get("HERMES_GATEWAY_MAX_STARTS")
assert "TELEGRAM_BOT_TOKEN" not in os.environ, sorted(os.environ)
assert os.environ.get("SMTP_PASSWORD") == "pw" and os.environ.get("OPENROUTER_API_KEY") == "sk-or-test", sorted(os.environ)
sock_path = os.path.join(os.environ["HOME"], ".hermes", "gateway.sock")
if os.path.exists(sock_path):
    os.unlink(sock_path)
srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
srv.bind(sock_path)
srv.listen(4)
running = True
def handle_term(*_):
    global running
    running = False
    srv.close()
signal.signal(signal.SIGTERM, handle_term)
while running:
    try:
        conn, _ = srv.accept()
    except OSError:
        break
    with conn:
        data = conn.recv(4096)
        if b'"identify"' in data:
            conn.sendall(json.dumps({"ok": True, "protocol": 1, "id": 1, "result": {"state": "ready"}}).encode() + b"\n")
"#,
        )
        .unwrap();
        std::fs::set_permissions(&fake_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let mut harnesses = BTreeMap::new();
        harnesses.insert(
            Kind::Hermes,
            HarnessConfig {
                binary: fake_bin.clone(),
                home: hermes_home.clone(),
                model: "default".into(),
                provider: None,
            },
        );
        let config = Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            state_dir: state_dir.clone(),
            repository: dir.clone(),
            api_url: None,
            store: "test".into(),
            token: "t".repeat(32),
            instance: None,
            account_home: dir.clone(),
            default_harness: Kind::Hermes,
            harnesses,
            storage: None,
            rpc_timeout: Duration::from_secs(5),
            diagnostic_upload: Duration::from_secs(1),
            previous_exit_wait: Duration::ZERO,
        };
        let storage = Arc::new(Guard::new(&config).unwrap());
        // Messaging keys saved as Cloud API keys never reach Hermes (#3485); provider keys and other agents keep theirs.
        std::fs::write(
            state_dir.join("environment"),
            "TELEGRAM_BOT_TOKEN=1:fake\nSMTP_PASSWORD=pw\nOPENROUTER_API_KEY=sk-or-test\n",
        )
        .unwrap();
        let has = |command: &Command, name: &str| {
            command
                .as_std()
                .get_envs()
                .any(|(n, v)| n == name && v.is_some())
        };
        let acp = command(&config, &config.harnesses[&Kind::Hermes]).unwrap();
        assert!(has(&acp, "OPENROUTER_API_KEY") && has(&acp, "SMTP_PASSWORD"));
        assert!(!has(&acp, "TELEGRAM_BOT_TOKEN"));
        assert!(has(
            &child_command(&fake_bin, &config),
            "TELEGRAM_BOT_TOKEN"
        ));

        // A Cloud wake replaces local endpoints. Keep the actionable preflight error before launch.
        let settings = hermes_home.join("config.yaml");
        std::fs::write(
            &settings,
            "model:\n  base_url: http://cloudroom-local-only.invalid:8080/v1\n",
        )
        .unwrap();
        assert_eq!(
            prepare(&config, &storage).await.unwrap_err().to_string(),
            super::LOCAL_PROVIDER
        );
        std::fs::remove_file(settings).unwrap();

        // Without gateway_server.py (v0.21), prepare is a no-op.
        prepare(&config, &storage).await.unwrap();
        assert!(gateway_pid().is_none());

        // With gateway_server.py (v0.23+), prepare starts, waits for ready, reuses, and stop cleans up.
        let marker = hermes_home.join("hermes-agent/acp_adapter/gateway_server.py");
        std::fs::create_dir_all(marker.parent().unwrap()).unwrap();
        std::fs::write(&marker, "# marker\n").unwrap();

        // A parallel test can fork while fake_bin is still open for writing; until that child
        // execs, running the script fails with "Text file busy". The gateway never started, so
        // retry briefly.
        let mut attempts = 0;
        loop {
            match prepare(&config, &storage).await {
                Err(error)
                    if error.kind() == std::io::ErrorKind::ExecutableFileBusy && attempts < 50 =>
                {
                    attempts += 1;
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
                result => break result.unwrap(),
            }
        }
        let first_pid = gateway_pid().expect("gateway should be running");
        prepare(&config, &storage).await.unwrap();
        assert_eq!(gateway_pid(), Some(first_pid));

        stop().await;
        assert!(gateway_pid().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
