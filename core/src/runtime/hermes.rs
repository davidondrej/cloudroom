//! Hermes Agent over ACP. Reuses the Cursor ACP protocol; Hermes keeps its sessions in its own SQLite file.
//! Hermes v0.23+ runs ACP through a shared profile gateway daemon; Core supervises that gateway in its own
//! cgroup (like OpenClaw) so closing one Hermes session never kills sibling sessions, while remaining a no-op
//! on older v0.21 sandboxes.
use super::{Handle, Progress, Resume, command as child_command, cursor, linux};
use crate::{
    config::{Config, HarnessConfig},
    workspace::storage::Guard,
};
use serde_json::{Value, json};
use std::{
    io,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::UnixStream,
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
/// The efforts Local threads offer for Hermes (provider-acp).
pub const REASONING_LEVELS: &[&str] = &["none", "low", "medium", "high", "xhigh", "max"];

struct Gateway {
    child: Option<Child>,
    workload: Option<Arc<linux::Workload>>,
    /// The Cloud environment it started with; Core reads it at every start.
    environment: String,
    config: Config,
    storage: Arc<Guard>,
}
static GATEWAY: Mutex<Option<Gateway>> = Mutex::new(None);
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
    std::fs::read_to_string(config.state_dir.join("environment")).unwrap_or_default()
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

fn control_socket_path(home: &Path) -> Option<PathBuf> {
    let direct = home.join("gateway.sock");
    if direct.exists() {
        return Some(direct);
    }
    let pointer = std::fs::read_to_string(home.join("gateway.sock.path")).ok()?;
    let target = PathBuf::from(pointer.trim());
    target.is_absolute().then_some(target)
}

async fn gateway_ready(home: &Path) -> bool {
    let Some(path) = control_socket_path(home) else {
        return false;
    };
    let check = async {
        let mut stream = UnixStream::connect(&path).await.ok()?;
        stream
            .write_all(b"{\"protocol\":1,\"verb\":\"identify\",\"id\":1}\n")
            .await
            .ok()?;
        let mut reader = BufReader::new(stream.take(65_536));
        let mut line = String::new();
        reader.read_line(&mut line).await.ok()?;
        let response: Value = serde_json::from_str(line.trim()).ok()?;
        Some(response["ok"] == true && response["result"]["state"] == "ready")
    };
    tokio::time::timeout(Duration::from_secs(2), check)
        .await
        .ok()
        .flatten()
        .unwrap_or(false)
}

/// Starts Hermes's shared v0.23+ gateway in its own cgroup when needed (no-op on v0.21 sandboxes).
/// Restarts it when the Cloud environment changed, unless another Hermes turn is running.
async fn ensure(
    config: &Config,
    storage: &Arc<Guard>,
    own: Option<&watch::Receiver<Progress>>,
) -> io::Result<bool> {
    let Some(profile) = config.harnesses.get(&super::Kind::Hermes) else {
        return Ok(false);
    };
    if !uses_gateway(profile) {
        return Ok(false);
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
                if alive(g) && (g.environment == environment(config) || others_busy(own)) {
                    return Ok(false);
                }
                Some((g.child.take(), g.workload.take()))
            }
            None => None,
        }
    };
    if let Some((child, workload)) = old {
        end(child, workload).await;
    }
    let mut command = child_command(&profile.binary, config);
    // One gateway serves every Hermes session, so it has no single repository to scope the hook to.
    super::strip_ai_co_authors_env(&mut command, None);
    command
        .env("HERMES_YOLO_MODE", "1")
        .env("TERMINAL_ENV", "local")
        .env("HERMES_ACP_SKIP_CONFIGURED_MCP", "1")
        .current_dir(&config.account_home)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .args(["--profile", "default", "gateway", "run", "--quiet"]);
    let (child, workload) = storage.spawn_writer(&mut command)?;
    *GATEWAY.lock().unwrap() = Some(Gateway {
        child: Some(child),
        workload,
        environment: environment(config),
        config: config.clone(),
        storage: storage.clone(),
    });
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    loop {
        if gateway_pid().is_none() {
            return Err(io::Error::other(
                "Hermes's gateway stopped while starting; its log is in ~/.hermes/logs/gateway.log",
            ));
        }
        if gateway_ready(&profile.home).await {
            return Ok(true);
        }
        if tokio::time::Instant::now() > deadline {
            let old = GATEWAY
                .lock()
                .unwrap()
                .as_mut()
                .map(|g| (g.child.take(), g.workload.take()));
            if let Some((child, workload)) = old {
                end(child, workload).await;
            }
            return Err(io::Error::other(
                "Hermes's gateway did not become ready within 60 seconds; its log is in ~/.hermes/logs/gateway.log",
            ));
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

/// Readies Hermes's shared v0.23+ gateway before a session starts. No-op on v0.21 sandboxes.
pub async fn prepare(config: &Config, storage: &Arc<Guard>) -> io::Result<()> {
    ensure(config, storage, None).await.map(drop)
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
    ensure(&config, &storage, Some(&handle.process.progress))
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
    let mut command = child_command(&profile.binary, config);
    // Cloud agents run in full access (ADR 0045), and their commands run in this sandbox even when the
    // Mac's Hermes uses Docker or SSH. MCP servers from the Mac's config may not exist here (ADR 0044).
    command
        .env("HERMES_YOLO_MODE", "1")
        .env("TERMINAL_ENV", "local")
        .env("HERMES_ACP_SKIP_CONFIGURED_MCP", "1")
        .arg("acp");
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
    // Like Local threads, Hermes takes the effort as a session option (provider-acp).
    if let Some(reasoning) = handle.reasoning.as_deref() {
        handle
            .call(
                "session/set_config_option",
                json!({"sessionId":id,"configId":"reasoning_effort","value":reasoning}),
            )
            .await?;
    }
    Ok(id)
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
    use super::{gateway_pid, prepare, stderr_hint, stop};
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

        // Without gateway_server.py (v0.21), prepare is a no-op.
        prepare(&config, &storage).await.unwrap();
        assert!(gateway_pid().is_none());

        // With gateway_server.py (v0.23+), prepare starts, waits for ready, reuses, and stop cleans up.
        let marker = hermes_home.join("hermes-agent/acp_adapter/gateway_server.py");
        std::fs::create_dir_all(marker.parent().unwrap()).unwrap();
        std::fs::write(&marker, "# marker\n").unwrap();

        prepare(&config, &storage).await.unwrap();
        let first_pid = gateway_pid().expect("gateway should be running");
        prepare(&config, &storage).await.unwrap();
        assert_eq!(gateway_pid(), Some(first_pid));

        stop().await;
        assert!(gateway_pid().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
