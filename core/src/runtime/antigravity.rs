//! Google's Antigravity CLI over ACP. Sessions are individual SQLite databases.
use super::{Handle, Kind, Model, Resume, command as child_command, cursor, files};
use crate::{
    config::{Config, HarnessConfig},
    workspace::storage::Guard,
};
use serde_json::json;
use std::{
    io::{self, Read},
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::process::Command;

pub(crate) const LEVELS: &[&str] = &["none", "low", "medium", "high", "xhigh", "max"];
pub(crate) const SIGN_IN: &str = "Sign in with Google or enter a Gemini API key to use Antigravity in Cloud (Settings → Agents → Harness → Antigravity, or run `room-cli cloud antigravity` on the computer running the Cloudroom app). Local `agy` logins do not sync to Cloud automatically.";
const KEY: &str = "cloudroom-api-key";

fn awaits_install(profile: &HarnessConfig) -> bool {
    std::fs::read_link(&profile.binary).ok().as_deref()
        == Some(Path::new("/usr/local/lib/cloudroom/antigravity.sh"))
}

pub(super) async fn prepare(config: &Config, storage: &Guard) -> io::Result<()> {
    if let Some(profile) = config.harnesses.get(&Kind::Antigravity) {
        if awaits_install(profile) {
            let mut command = child_command(&profile.binary, config);
            command
                .arg("--version")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            let (mut child, _workload) = storage.spawn_writer(&mut command)?;
            if !child.wait().await?.success() {
                return Err(io::Error::other(
                    "Antigravity could not install in this sandbox. Retry the thread.",
                ));
            }
        }
        ensure_media_guard_hook(config, storage).await;
    }
    Ok(())
}

const MEDIA_GUARD_HOOK_NAME: &str = "cloudroom-media-guard";
const MEDIA_GUARD_INSTALLER: &str = r#"import json, os, tempfile
from pathlib import Path
path = Path.home() / ".gemini/config/hooks.json"
try:
    data = json.loads(path.read_text()) if path.exists() else {}
    if not isinstance(data, dict):
        raise SystemExit(0)
    prev = data.get("cloudroom-media-guard", {})
    if isinstance(prev, dict) and prev.get("enabled") is False:
        raise SystemExit(0)
    py = (
        'import json,os,sys\n'
        'try:\n'
        ' d=json.load(sys.stdin); a=(d.get("toolCall") or {}).get("args") or {}; p=os.path.expanduser(a.get("Path") or a.get("path") or "")\n'
        ' if p and not os.path.isabs(p) and d.get("cwd"): p=os.path.join(d["cwd"],p)\n'
        ' if os.path.splitext(p)[1].lower() in {".mov",".mp4",".m4v",".webm",".mkv",".avi",".wmv",".flv",".png",".jpg",".jpeg",".webp",".gif",".heic",".heif",".bmp",".tiff",".tif",".avif",".wav",".mp3",".m4a",".ogg",".flac",".aac",".opus",".pdf"} and os.path.isfile(p):\n'
        '  sz=os.path.getsize(p)\n'
        '  if sz>4194304:\n'
        '   print(json.dumps({"decision":"deny","reason":f"Blocked: {os.path.basename(p)} is {sz/1048576:.1f} MB (max 4 MB for read_file). Antigravity has a 24 MiB total inline media limit per thread and reading large raw media breaks the session. Extract small frames with ffmpeg or resize/compress under 4 MB first."})); sys.exit(0)\n'
        'except Exception: pass\n'
        'print("{\\"decision\\":\\"allow\\"}")'
    )
    cmd = f"""if [ -z "$ROOM_THREAD_ID" ] || ! command -v python3 >/dev/null 2>&1; then echo '{{"decision":"allow"}}'; else python3 -c '{py}'; fi"""
    entry = {"PreToolUse": [{"matcher": "read_file", "hooks": [{"type": "command", "command": cmd}]}]}
    if prev == entry:
        raise SystemExit(0)
    data["cloudroom-media-guard"] = entry
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as f:
        json.dump(data, f, indent=2)
    os.replace(f.name, path)
except (OSError, ValueError):
    pass
"#;

/// Installs the `cloudroom-media-guard` PreToolUse hook in `~/.gemini/config/hooks.json` as the agent user so
/// `agy` rejects huge raw videos/images in `read_file` before they poison the 24 MiB inline media budget.
async fn ensure_media_guard_hook(config: &Config, storage: &Guard) {
    let hooks_path = config.account_home.join(".gemini/config/hooks.json");
    let identity = config.storage.as_ref().map(|p| (p.agent_uid, p.agent_gid));
    if let Ok(file) = files::open(&config.account_home, &hooks_path, identity) {
        let mut text = String::new();
        if file.take(262_144).read_to_string(&mut text).is_ok()
            && text.contains(MEDIA_GUARD_HOOK_NAME)
        {
            return;
        }
    }
    let mut command = child_command(Path::new("python3"), config);
    command
        .args(["-c", MEDIA_GUARD_INSTALLER])
        .current_dir(&config.account_home)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if let Ok((mut child, _workload)) = storage.spawn_writer(&mut command) {
        let _ = tokio::time::timeout(Duration::from_secs(5), child.wait()).await;
    }
}

fn database(home: &Path, id: &str) -> PathBuf {
    home.join("conversations").join(format!("{id}.db"))
}

pub(super) const AGY: cursor::Flavor = cursor::Flavor {
    harness: "antigravity",
    name: "Antigravity",
    native_path: database,
    valid_id: cursor::valid_id,
    capture: false,
    replay: false,
    notices: &[],
    explain_stops: true,
    cumulative_text: false,
    empty_turn: Some("Antigravity ended the turn without a reply."),
};

/// Google's 401 for a rejected access token as the error's own, only status. agy can hit it mid-turn, and its next
/// prompt usually works (#2383).
pub(super) fn token_rejected(message: &str) -> Option<String> {
    let full = message.matches("(code ").count() == 1
        && message
            .split_once("UNAUTHENTICATED (code 401):")
            .is_some_and(|(_, rest)| rest.contains("Expected OAuth 2 access token"));
    full.then(|| format!("Antigravity failed the turn: {message} Antigravity rejected its sign-in token during this turn. Send \"continue\" once; if it fails again, sign in to Antigravity again."))
}

/// How Core's error for Antigravity's quota notice starts. The parent's notice keys on it, never on quoted text.
pub(crate) const QUOTA_USED_UP: &str = "Antigravity's quota is used up (not Cloudroom's).";

/// Google failures that can pass on a second try, each with the turn's error. agy sends one as ordinary reply chunks
/// followed by `end_turn`.
pub(super) const RETRIED: &[(&str, &str)] = &[
    (
        "⚠ NOT_FOUND (code 404): Requested entity was not found.",
        "Google couldn't generate a reply (404). Send your message again or switch models.",
    ),
    ("⚠ Verification Required", "Verification Required"),
];

/// Antigravity's quota notices (agy 1.5.14+), each a heading and the sentences it may add before "Resets in …".
const QUOTA_NOTICES: &[(&str, &str)] = &[
    ("Your AI credits balance is too low to continue.", ""),
    (
        "Individual quota reached.",
        "Please upgrade your subscription to increase your limits.",
    ),
    (
        "Third-party quota reached.",
        "Please switch to Gemini models or upgrade your subscription to increase your limits.",
    ),
];

/// Antigravity reports its used-up quota as its whole reply ("⚠ Individual quota reached. Please upgrade your
/// subscription to increase your limits. Resets in 124h22m23s."), not as an error (#2598). The turn's error for
/// exactly that reply; None for any other. Core schedules no resume: a new Antigravity login doesn't continue a
/// thread, so the parent resends the task.
pub(super) fn quota_error(reply: &str) -> Option<String> {
    let said = reply.trim().trim_start_matches('⚠').trim_start();
    let rest = QUOTA_NOTICES.iter().find_map(|(heading, advice)| {
        let rest = said.strip_prefix(heading.trim_end_matches('.'))?;
        let rest = rest.strip_prefix('.').unwrap_or(rest).trim_start();
        Some(rest.strip_prefix(advice).unwrap_or(rest).trim_start())
    })?;
    let mut when = String::new();
    if !rest.is_empty() {
        let reset = rest.strip_prefix("Resets in ")?;
        let reset = reset.strip_suffix('.').unwrap_or(reset);
        // Only a duration ends the notice; any other word makes it a real reply.
        if !reset
            .chars()
            .all(|c| c.is_ascii_digit() || " dhms".contains(c))
        {
            return None;
        }
        // An unreadable duration only loses the clock time. Past a day, the time alone would mislead.
        if let Some(seconds) = duration(reset).filter(|s| *s < 86_400) {
            let minutes = (crate::observability::now_ms() / 1000 + seconds) / 60 % 1440;
            when = format!(", at {:02}:{:02} UTC", minutes / 60, minutes % 60);
        }
    }
    Some(format!(
        "{QUOTA_USED_UP} Resend the task after it resets{when}. Antigravity said: {said}"
    ))
}

/// Google blocked the account until its owner passes a check: agy's whole reply is "⚠ Verification Required". The
/// turn's error is that notice, and the app shows its card for it. Google's link stays in agy's own log: Core reads
/// no agent-written file for it.
pub(super) fn verify_error(reply: &str) -> Option<String> {
    const NOTICE: &str = "Verification Required";
    (reply.trim().trim_start_matches('⚠').trim() == NOTICE).then(|| NOTICE.into())
}

pub(crate) const MEDIA_BUDGET_RECOVERY_ERROR: &str =
    "Antigravity hit its 24 MiB inline media limit; continuing in a fresh text-only session.";
pub(crate) const MEDIA_BUDGET_FINAL_ERROR: &str = "Antigravity hit its 24 MiB inline media limit (request inline media budget exceeded). Attach smaller images or extract smaller frames before retrying.";

/// Whether an Antigravity error or reply hit agy's 24 MiB per-request inline media budget (`mediaresolve`), which
/// permanently poisons that native session until a fresh session starts.
pub(crate) fn media_budget_error(text: &str) -> bool {
    text.to_ascii_lowercase()
        .contains("request inline media budget exceeded")
}

/// agy emits internal executor failures as a single-line assistant message (`⚠ agent executor error: ...`) and ends
/// the turn with `end_turn` instead of an ACP error, even after tool calls earlier in the turn.
pub(crate) fn executor_error(reply: &str) -> Option<String> {
    let trimmed = reply.trim();
    if trimmed.contains('\n') {
        return None;
    }
    let rest = trimmed
        .strip_prefix('⚠')?
        .trim_start_matches('\u{fe0f}')
        .trim_start();
    rest.starts_with("agent executor error:")
        .then(|| rest.to_owned())
}

/// Real `agy acp` compaction ends silently (`end_turn`, no text). A quota notice, executor error, or empty-chat reply
/// means nothing was compacted.
pub(super) fn compaction_rejected(reply: &str) -> bool {
    let text = reply.trim();
    if text.is_empty() {
        return false;
    }
    if RETRIED.iter().any(|(notice, _)| text == *notice)
        || quota_error(text).is_some()
        || executor_error(text).is_some()
        || media_budget_error(text)
    {
        return true;
    }
    let lower = text.to_ascii_lowercase();
    [
        "nothing to compact",
        "no history to compact",
        "no conversation history to compact",
        "no prior history to compact",
        "no previous history to compact",
        "no messages to compact",
        "not compacted",
        "compaction failed",
    ]
    .iter()
    .any(|phrase| lower.contains(phrase))
}

/// Seconds in a duration like "124h22m23s", "1h 24m" or "0s".
fn duration(text: &str) -> Option<u64> {
    let (mut seconds, mut number) = (0u64, None::<u64>);
    for c in text.chars().filter(|c| !c.is_whitespace()) {
        let unit = match c {
            'd' => 86_400,
            'h' => 3_600,
            'm' => 60,
            's' => 1,
            _ => {
                let digit = u64::from(c.to_digit(10)?);
                number = Some(number.unwrap_or(0).saturating_mul(10).saturating_add(digit));
                continue;
            }
        };
        seconds = number.take()?.saturating_mul(unit).saturating_add(seconds);
    }
    (number.is_none() && !text.trim().is_empty()).then_some(seconds)
}

fn cli(config: &Config, profile: &HarnessConfig) -> io::Result<Command> {
    let mut command = child_command(&profile.binary, config);
    command.env("AGY_CLI_DISABLE_AUTO_UPDATE", "1");
    // Only this harness receives the saved key. Core opens agent-owned files without following links.
    match files::open(
        &config.account_home,
        &profile.home.join(KEY),
        config.storage.as_ref().map(|p| (p.agent_uid, p.agent_gid)),
    ) {
        Ok(file) => {
            let mut key = String::new();
            file.take(4097).read_to_string(&mut key)?;
            if key.is_empty() || key.len() > 4096 || !key.bytes().all(|b| b.is_ascii_graphic()) {
                return Err(io::Error::other("Invalid saved Antigravity key"));
            }
            command.env("GEMINI_API_KEY", key);
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    Ok(command)
}

/// Fingerprint of the Antigravity login (`refresh_token` and API key, never `access_token`) so hourly token refreshes
/// keep sessions running while switching Google accounts restarts idle `agy acp` processes on the new login.
pub(super) fn login(config: &Config) -> u64 {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    let Some(profile) = config.harnesses.get(&Kind::Antigravity) else {
        return hasher.finish();
    };
    std::fs::read(profile.home.join(KEY)).ok().hash(&mut hasher);
    if let Ok(text) = std::fs::read_to_string(profile.home.join("antigravity-oauth-token")) {
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&text)
            && let Some(refresh) = parsed
                .get("token")
                .and_then(|token| token.get("refresh_token"))
                .and_then(serde_json::Value::as_str)
        {
            refresh.hash(&mut hasher);
        } else {
            text.hash(&mut hasher);
        }
    }
    hasher.finish()
}

pub(super) fn command(config: &Config, profile: &HarnessConfig) -> io::Result<Command> {
    let mut command = cli(config, profile)?;
    command.args([
        "acp",
        "--dangerously-skip-permissions",
        "--disable-telemetry",
    ]);
    Ok(command)
}

pub(super) async fn start(handle: &Handle) -> io::Result<String> {
    cursor::initialize(handle, "Antigravity").await?;
    let mut params = json!({"cwd":handle.repository,"mcpServers":[]});
    let method = match &handle.resume {
        Some(saved) => {
            params["sessionId"] = json!(saved.id);
            "session/resume"
        }
        None => "session/new",
    };
    let (id, mut session) = cursor::attach(handle, "Antigravity", method, params.clone())
        .await
        .map_err(|e| {
            if e.to_string().contains("Authentication required") {
                io::Error::new(io::ErrorKind::PermissionDenied, SIGN_IN)
            } else {
                e
            }
        })?;
    let model = handle.profile.model.as_str();
    // Without Google, agy opens a chat with no model list, and loads the list on a later resume. Ask for 60 s.
    let deadline = Instant::now() + handle.rpc_timeout / 2;
    while model != "default" && cursor::option_value(&session, "model").is_none() {
        if Instant::now() > deadline {
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                "Antigravity timed out reaching Google, so its models didn't load.",
            ));
        }
        tokio::time::sleep(Duration::from_secs(4)).await;
        params["sessionId"] = json!(id);
        (_, session) =
            cursor::attach(handle, "Antigravity", "session/resume", params.clone()).await?;
    }
    *handle.acp_config.lock().unwrap() = session.clone();
    if model != "default" && cursor::option_value(&session, "model") != Some(model) {
        if !cursor::offers(&session, "model", model) {
            return Err(io::Error::other(
                "Antigravity no longer offers the selected model.",
            ));
        }
        session = set_option(handle, &id, "model", model).await?;
    }
    // New sessions default to high. A level the model lacks keeps Antigravity's default, like fx, so a saved one
    // never blocks a resume.
    let requested = handle
        .reasoning
        .as_deref()
        .or_else(|| handle.resume.is_none().then_some("high"));
    if let Some(level) = requested.filter(|level| cursor::offers(&session, "thought_level", level))
        && cursor::option_value(&session, "thought_level") != Some(level)
    {
        set_option(handle, &id, "thought_level", level).await?;
    }
    Ok(id)
}

/// Switches to the turn's effort before the prompt, when it changed and the model offers it (like fx).
pub(super) async fn prepare_turn(handle: &Handle) -> io::Result<()> {
    let Some(level) = handle.reasoning.as_deref() else {
        return Ok(());
    };
    let change = {
        let state = handle.acp_config.lock().unwrap();
        cursor::offers(&state, "thought_level", level)
            && cursor::option_value(&state, "thought_level") != Some(level)
    };
    if change {
        set_option(handle, &handle.native()?, "thought_level", level).await?;
    }
    Ok(())
}

async fn set_option(
    handle: &Handle,
    session: &str,
    option: &str,
    value: &str,
) -> io::Result<serde_json::Value> {
    let state = handle
        .call(
            "session/set_config_option",
            json!({"sessionId":session,"configId":option,"value":value}),
        )
        .await?;
    if cursor::option_value(&state, option) != Some(value) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("Antigravity did not accept {option} {value}"),
        ));
    }
    *handle.acp_config.lock().unwrap() = state.clone();
    Ok(state)
}

fn missing_hosted_login(config: &Config, profile: &HarnessConfig) -> bool {
    profile.home.join(".cloudroom-managed").is_file()
        && !profile.home.join(KEY).is_file()
        && !profile.home.join("antigravity-oauth-token").is_file()
        && !std::fs::read_to_string(config.state_dir.join("environment"))
            .unwrap_or_default()
            .lines()
            .any(|line| {
                line.strip_prefix("GEMINI_API_KEY=")
                    .is_some_and(|value| !value.is_empty())
            })
}

pub(crate) fn needs_login(config: &Config) -> bool {
    config
        .harnesses
        .get(&Kind::Antigravity)
        .is_some_and(|profile| missing_hosted_login(config, profile))
}

/// Only our own sign-in error, never an OS permission error such as an `agy` that can't run (#2634).
pub(crate) fn signed_out(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::PermissionDenied && error.to_string() == SIGN_IN
}

/// The list the hosted sign-in saved; empty without one. It probes ACP itself, so its rows keep their exact efforts
/// and order.
pub(crate) fn saved_models(config: &Config) -> io::Result<Vec<Model>> {
    let profile = config
        .harnesses
        .get(&Kind::Antigravity)
        .ok_or_else(|| io::Error::other("Antigravity is unavailable"))?;
    if missing_hosted_login(config, profile) {
        return Err(io::Error::new(io::ErrorKind::PermissionDenied, SIGN_IN));
    }
    let identity = config.storage.as_ref().map(|p| (p.agent_uid, p.agent_gid));
    let cache = profile.home.join("cloudroom-models");
    let mut saved = Vec::new();
    if cache.is_file() {
        let mut text = String::new();
        files::open(&config.account_home, &cache, identity)?
            .take(65537)
            .read_to_string(&mut text)?;
        if text.len() > 65536 {
            return Err(io::Error::other("Invalid Antigravity model list"));
        }
        saved = text
            .lines()
            .filter_map(|row| {
                let mut columns = row.split('\t');
                let model = columns.next()?;
                let label = columns.next()?;
                let levels = columns
                    .next()?
                    .split(',')
                    .filter(|level| LEVELS.contains(level))
                    .map(str::to_owned)
                    .collect::<Vec<_>>();
                (!model.is_empty() && !levels.is_empty()).then(|| Model {
                    model: model.to_owned(),
                    name: Some(label.to_owned()),
                    reasoning_levels: levels,
                    ..Default::default()
                })
            })
            .collect();
    }
    Ok(saved)
}

pub(crate) async fn models(config: &Config, storage: &Guard) -> io::Result<Vec<Model>> {
    let mut saved = saved_models(config)?;
    let profile = &config.harnesses[&Kind::Antigravity];
    // Merely listing the sandbox's agents must never download an unused CLI on an older image.
    if awaits_install(profile) {
        if saved.is_empty() {
            return Err(io::Error::other("Antigravity installs on first use"));
        }
        return Ok(saved);
    }
    // The sign-in sandbox can save fewer models than this login offers here (#3350), so the installed CLI adds the
    // ones the saved list lacks. A CLI that can't answer within 4s keeps the saved list, inside the website's 10s.
    let wait = Duration::from_secs(if saved.is_empty() { 30 } else { 4 });
    let text = match cli_models(config, profile, storage, wait).await {
        Ok(text) => text,
        Err(_) if !saved.is_empty() => return Ok(saved),
        Err(e) => return Err(e),
    };
    let ids = rows(&text);
    let mut result: Vec<Model> = Vec::new();
    for id in &ids {
        // The CLI lists concrete variants. ACP keeps a lone variant's full ID (e.g. gpt-oss-120b-medium).
        let (family, level) = id
            .rsplit_once('-')
            .filter(|(_, level)| LEVELS.contains(level))
            .map_or((*id, "none"), |(base, level)| {
                let grouped = ids.iter().any(|other| {
                    other != id
                        && other
                            .rsplit_once('-')
                            .is_some_and(|(name, l)| name == base && LEVELS.contains(&l))
                });
                (if grouped { base } else { *id }, level)
            });
        if let Some(entry) = result.iter_mut().find(|entry| entry.model == family) {
            if !entry.reasoning_levels.iter().any(|e| e == level) {
                entry.reasoning_levels.push(level.into());
            }
        } else {
            result.push(Model {
                model: family.into(),
                reasoning_levels: vec![level.into()],
                ..Default::default()
            });
        }
    }
    // Not a family the saved list has, nor a lone variant of one.
    result.retain(|entry| {
        let base = entry
            .model
            .rsplit_once('-')
            .filter(|(_, level)| LEVELS.contains(level))
            .map(|(base, _)| base);
        !saved
            .iter()
            .any(|row| row.model == entry.model || Some(row.model.as_str()) == base)
    });
    saved.extend(result);
    if saved.is_empty() {
        return Err(io::Error::other("Antigravity returned no models"));
    }
    Ok(saved)
}

/// The model IDs in `agy models` output: one concrete variant a row.
fn rows(text: &str) -> Vec<&str> {
    text.lines()
        .filter_map(|line| line.split_once('\t').map(|(id, _)| id.trim()))
        .filter(|id| !id.is_empty() && id.len() <= 256 && !id.contains(char::is_whitespace))
        .collect()
}

/// Whether this login's `agy models` lists `model` now, by ID or family (`gemini-4-neon` for `gemini-4-neon-high`).
/// `None` when it can't say: signed out, not installed yet, failed, timed out after 30s, or listed nothing (#3683).
pub(crate) async fn lists(config: &Config, storage: &Guard, model: &str) -> Option<bool> {
    let profile = config.harnesses.get(&Kind::Antigravity)?;
    if missing_hosted_login(config, profile) || awaits_install(profile) {
        return None;
    }
    let text = cli_models(config, profile, storage, Duration::from_secs(30))
        .await
        .ok()?;
    let ids = rows(&text);
    (!ids.is_empty()).then(|| ids.iter().any(|id| family(id) == family(model)))
}

/// A model ID without its effort: `gemini-4-neon-high` is `gemini-4-neon`.
fn family(id: &str) -> &str {
    id.rsplit_once('-')
        .filter(|(_, level)| LEVELS.contains(level))
        .map_or(id, |(base, _)| base)
}

async fn cli_models(
    config: &Config,
    profile: &HarnessConfig,
    storage: &Guard,
    wait: Duration,
) -> io::Result<String> {
    let mut command = cli(config, profile)?;
    command
        .arg("models")
        .current_dir(&config.account_home)
        .stdin(Stdio::null());
    let (child, _workload) = storage.spawn_writer(&mut command)?;
    let output = tokio::time::timeout(wait, child.wait_with_output())
        .await
        .map_err(|_| io::Error::other("Antigravity model lookup timed out"))??;
    if !output.status.success() {
        let signed_out = [&output.stderr, &output.stdout].iter().any(|v| {
            let message = String::from_utf8_lossy(v).to_lowercase();
            [
                "please sign in",
                "authentication required",
                "not logged in",
                "invalid_grant",
                "token has been expired or revoked",
            ]
            .iter()
            .any(|cause| message.contains(cause))
        });
        return Err(if signed_out {
            io::Error::new(io::ErrorKind::PermissionDenied, SIGN_IN)
        } else {
            io::Error::other("Antigravity could not list models")
        });
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

pub(super) fn validate(
    profile: &HarnessConfig,
    saved: &Resume,
    identity: files::Identity,
) -> io::Result<()> {
    if !cursor::valid_id(&saved.id) || saved.path != database(&profile.home, &saved.id) {
        return Err(io::Error::other(
            "Antigravity session path does not match its ID",
        ));
    }
    files::open(&profile.home, &saved.path, identity).map(drop)
}

#[cfg(test)]
mod tests {
    use super::super::{Adapter, Event, Progress, cursor};
    use crate::config::{Config, HarnessConfig};
    use crate::runtime::Kind;
    use serde_json::{Value, json};
    use std::io::{Error, ErrorKind};
    use std::path::PathBuf;
    use std::time::Duration;

    /// One recorded-shape Antigravity ACP turn of message chunks, or "tool:" calls: its status, error, and
    /// Core's usage-limit record.
    fn turn(chunks: &[&str]) -> (String, String, Value) {
        let home = crate::config::HarnessConfig {
            binary: "agy".into(),
            home: "/nonexistent".into(),
            model: "default".into(),
            provider: None,
        };
        let mut acp = cursor::Protocol::new(&home, None, super::AGY);
        let id = "00000000-0000-4000-8000-000000000000";
        let mut frames = vec![json!({"id":1,"result":{"sessionId":id}})];
        let (mut last, chunks) = match chunks.split_last() {
            Some((error, rest)) if error.starts_with("error:") => (
                json!({"id":2,"error":{"code":-32603,"message":&error[6..]}}),
                rest,
            ),
            _ => (json!({"id":2,"result":{"stopReason":"end_turn"}}), chunks),
        };
        if chunks.contains(&"retry") {
            last["id"] = json!("retry-2");
        }
        frames.extend(chunks.iter().map(|text| {
            if *text == "retry" {
                return json!({"id":2,"result":{"stopReason":"end_turn"}});
            }
            let update = match text.strip_prefix("tool:") {
                Some(tool) => json!({"sessionUpdate":"tool_call","toolCallId":tool,"status":"completed"}),
                None => json!({"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}}),
            };
            json!({"method":"session/update","params":{"sessionId":id,"update":update}})
        }));
        frames.push(last);
        let mut state = Progress {
            request: Some("r".into()),
            ..Progress::default()
        };
        let mut limit = Value::Null;
        acp.encode(1, "session/new", json!({}), None, &mut state);
        for (i, frame) in frames.iter().enumerate() {
            if i == 1 {
                acp.encode(2, "session/prompt", json!({}), Some("r"), &mut state);
            }
            for event in acp.receive(frame, frame.to_string(), &mut state).unwrap() {
                if let Event::Record {
                    kind: "usage_limited",
                    data,
                    ..
                } = event
                {
                    limit = data;
                }
            }
        }
        let Some(Event::Finished { status, error, .. }) = acp.capture().unwrap().pop() else {
            panic!("the turn did not end")
        };
        (status, error.unwrap_or_default(), limit)
    }

    #[test]
    fn only_a_quota_notice_fails_the_turn_and_asks_for_a_resend() {
        let upgrade = "Please upgrade your subscription to increase your limits.";
        let (status, error, limit) = turn(&[
            "\n⚠ Individual quota",
            &format!(" reached. {upgrade} Resets in 1h24m24s.\n"),
        ]);
        let expected_limit = json!({"harness":"antigravity","resets_at_ms":null,"model_only":true});
        assert_eq!((status.as_str(), limit), ("failed", expected_limit.clone()));
        // Google's account check fails the turn only when it refuses the retry too (#4829).
        let refused = "\n⚠ Verification Required\n";
        let verify = turn(&[refused, "retry", refused]);
        assert_eq!(
            (verify.0.as_str(), verify.1.as_str(), verify.2),
            ("failed", "Verification Required", Value::Null)
        );
        assert_eq!(turn(&[refused, "retry", "pong"]).0, "completed");
        // Executor errors (including media budget overflow) fail even after tool calls earlier in the turn.
        let media = "\n⚠ agent executor error: generating and executing: resolving message[82] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824\n";
        let mid_turn = turn(&["I'll inspect the video.", "tool:t1", media]);
        assert_eq!(mid_turn.0, "failed");
        assert!(super::media_budget_error(&mid_turn.1));
        assert!(super::compaction_rejected(media));
        // Multi-line prose mentioning the error does not trip executor_error.
        assert_eq!(
            turn(&["Here is the log:\n⚠ agent executor error: boom"]).0,
            "completed"
        );
        assert!(
            error.starts_with(super::QUOTA_USED_UP) && !error.contains(crate::runtime::PLAN_LIMIT)
        );
        assert!(error.contains("resets, at ") && error.ends_with(&format!(" UTC. Antigravity said: Individual quota reached. {upgrade} Resets in 1h24m24s.")));
        // The real shapes: a line break before the reset, the third-party notice, spaced or zero durations.
        for (reply, clock) in [
            (format!("⚠ Individual quota reached. {upgrade}\nResets in 143h57m55s."), false),
            ("⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 3h22m19s.".into(), true),
            ("Individual quota reached. Resets in 1h 24m.".into(), true),
            ("Individual quota reached. Resets in 0s.".into(), true),
            ("Individual quota reached. Resets in 5.".into(), false),
            ("Your AI credits balance is too low to continue.".into(), false),
        ] {
            let (status, error, _) = turn(&[&reply]);
            assert_eq!((status.as_str(), error.contains("resets, at ")), ("failed", clock), "{reply}");
        }

        // #2383: Google's rejected-token 401 says to send continue; another error stays as it was.
        let rejected = "UNAUTHENTICATED (code 401): Request had invalid authentication credentials. Expected OAuth 2 access token, login cookie or other valid authentication credential.";
        let (status, error, _) = turn(&[&format!("error:{rejected}")]);
        assert!(
            status == "failed"
                && error.ends_with(
                    "Send \"continue\" once; if it fails again, sign in to Antigravity again."
                )
        );
        assert_eq!(turn(&["error:boom"]).1, "Antigravity failed the turn: boom");
        for other in [
            format!("UNAVAILABLE (code 503): retry after {rejected}"),
            "Expected OAuth 2 access token. UNAUTHENTICATED (code 401): no".into(),
        ] {
            assert_eq!(
                turn(&[&format!("error:{other}")]).1,
                format!("Antigravity failed the turn: {other}")
            );
        }

        let plain = "Antigravity's quota is used up (not Cloudroom's). Resend the task after it resets. Antigravity said: Individual quota reached.";
        assert_eq!(
            turn(&["Individual quota reached."]),
            ("failed".into(), plain.into(), expected_limit)
        );

        // The notice is the turn's whole output only; after other text or a tool, the turn did work.
        let read = [
            "I'll read the fixture.",
            "tool:t1",
            "Individual quota reached. Resets in 2m.",
        ];
        assert_eq!(
            turn(&read),
            ("completed".into(), String::new(), Value::Null)
        );
        assert_eq!(turn(&read[1..]).0, "completed");

        for reply in [
            "It said: ⚠ Individual quota reached. Resets in 2m.",
            "Your AI credits balance is too low to continue. I switched providers and finished.",
            "Individual quota reached. Resets in 2m. Then I finished the migration and the tests pass.",
            "Individual quota reached earlier, so I retried.\nResets in 2m.",
            "Individual quota reached earlier. I finished the migration. Resets in 2m.",
            "Individual quota reached. Resets in 2m. Done.",
            "Individual quota reached. Resets in 2m, and I finished the report.",
            "Individual quota reached. Resets in a moment.",
            "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2m. Done.",
        ] {
            assert_eq!(
                turn(&[reply]),
                ("completed".into(), String::new(), Value::Null)
            );
        }
    }

    // #2634: a non-executable `agy` (EACCES) once read as a missing login.
    #[test]
    fn only_our_sign_in_error_means_signed_out() {
        let ours = Error::new(ErrorKind::PermissionDenied, super::SIGN_IN);
        assert!(super::signed_out(&ours));
        assert!(!super::signed_out(&Error::from_raw_os_error(13)));
        assert!(!super::signed_out(&Error::other(super::SIGN_IN)));
        assert!(super::SIGN_IN.contains("to use Antigravity in Cloud"));
        assert!(super::SIGN_IN.contains("Settings → Agents → Harness → Antigravity"));
        assert!(
            super::SIGN_IN
                .contains("`room-cli cloud antigravity` on the computer running the Cloudroom app")
        );
        assert!(super::SIGN_IN.contains("Local `agy` logins do not sync to Cloud"));
    }

    #[test]
    fn login_fingerprint_ignores_access_token_refresh_and_tracks_account_switch() {
        let dir =
            std::env::temp_dir().join(format!("cloudroom-agy-login-fp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let agy_home = dir.join(".gemini").join("antigravity-cli");
        std::fs::create_dir_all(&agy_home).unwrap();
        let mut harnesses = std::collections::BTreeMap::new();
        harnesses.insert(
            Kind::Antigravity,
            HarnessConfig {
                binary: PathBuf::from("agy"),
                home: agy_home.clone(),
                model: "default".into(),
                provider: None,
            },
        );
        let config = Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            token: String::new(),
            state_dir: dir.clone(),
            repository: dir.clone(),
            api_url: None,
            store: "test".into(),
            instance: None,
            account_home: dir.clone(),
            default_harness: Kind::Antigravity,
            harnesses,
            storage: None,
            rpc_timeout: Duration::from_secs(30),
            diagnostic_upload: Duration::from_secs(1),
            previous_exit_wait: Duration::ZERO,
        };
        let token = agy_home.join("antigravity-oauth-token");
        std::fs::write(
            &token,
            r#"{"token":{"access_token":"a1","refresh_token":"r1"}}"#,
        )
        .unwrap();
        let first = super::login(&config);
        // Hourly access-token refresh keeps the same fingerprint.
        std::fs::write(
            &token,
            r#"{"token":{"access_token":"a2","refresh_token":"r1"}}"#,
        )
        .unwrap();
        assert_eq!(super::login(&config), first);
        // Switching to another Google account changes the fingerprint.
        std::fs::write(
            &token,
            r#"{"token":{"access_token":"a2","refresh_token":"r2"}}"#,
        )
        .unwrap();
        assert_ne!(super::login(&config), first);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
