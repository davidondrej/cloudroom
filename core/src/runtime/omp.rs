//! Oh My Pi (`omp`) over ACP. Reuses the Cursor ACP protocol; sessions live under ~/.omp/agent/sessions.
use super::{Handle, Resume, command as child_command, cursor};
use crate::config::{Config, HarnessConfig};
use serde_json::{Value, json};
use std::io;
use tokio::process::Command;

pub(super) const OMP: cursor::Flavor = cursor::Flavor {
    harness: "omp",
    name: "omp",
    native_path: |home, _| home.join(SESSIONS),
    valid_id: cursor::valid_id,
    capture: false,
    notices: &[],
    // Resume uses `session/resume`, which replays nothing; Cloudroom already has the conversation.
    replay: false,
    explain_stops: true,
    empty_turn: None,
    cumulative_text: false,
};
const SESSIONS: &str = "sessions";
/// Efforts Local threads offer for omp (`provider-acp` maps them to omp's `thinking` option).
pub const REASONING_LEVELS: &[&str] = &["low", "medium", "high", "xhigh", "max"];
const SIGNED_OUT: &str = "omp has no signed-in provider in Cloud. Sign in with `omp login` on your computer and turn on \"Auth my agents in the cloud automatically\", or add a provider API key in Settings → Cloud environment.";

fn invalid(message: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

pub(super) fn command(config: &Config, profile: &HarnessConfig) -> io::Result<Command> {
    if profile.home.canonicalize()? != config.account_home.join(".omp/agent").canonicalize()? {
        return Err(invalid(
            "omp home must belong to the configured agent account".into(),
        ));
    }
    let mut command = child_command(&profile.binary, config);
    super::cloudroom_inference::apply_env(&mut command, config);
    command
        .env_remove("OMP_PROFILE")
        .env_remove("PI_PROFILE")
        .env("PI_CODING_AGENT_DIR", &profile.home)
        .env("OMP_MCP_TIMEOUT_MS", "900000")
        .arg("acp");
    Ok(command)
}

pub(super) async fn start(handle: &Handle) -> io::Result<String> {
    cursor::initialize(handle, "omp").await?;
    let mut params = json!({"cwd":handle.repository,"mcpServers":[]});
    let method = if let Some(saved) = &handle.resume {
        params["sessionId"] = json!(saved.id);
        "session/resume"
    } else {
        "session/new"
    };
    let (id, mut options) = cursor::attach(handle, "omp", method, params)
        .await
        .map_err(|error| {
            let text = error.to_string();
            if text.contains("Authentication required") || text.contains("No model selected") {
                io::Error::new(io::ErrorKind::PermissionDenied, SIGNED_OUT)
            } else {
                error
            }
        })?;
    let requested = handle.profile.model.as_str();
    if requested != "default" && cursor::option_value(&options, "model") != Some(requested) {
        options = handle
            .call(
                "session/set_config_option",
                json!({"sessionId":id,"configId":"model","value":requested}),
            )
            .await
            .map_err(|error| {
                invalid(format!(
                    "omp in this Cloud sandbox refused model {requested}: {error}"
                ))
            })?;
    }
    if let Some(value) = handle
        .reasoning
        .as_deref()
        .and_then(|level| thinking(&options, level))
    {
        handle
            .call(
                "session/set_config_option",
                json!({"sessionId":id,"configId":"thinking","value":value}),
            )
            .await?;
    }
    Ok(id)
}

fn thinking(options: &Value, level: &str) -> Option<&'static str> {
    let offered = options["configOptions"]
        .as_array()?
        .iter()
        .find(|option| option["id"] == "thinking")?["options"]
        .as_array()?;
    let candidates: &[&str] = match level {
        "low" => &["low", "minimal"],
        "medium" => &["medium"],
        "high" => &["high"],
        "xhigh" => &["xhigh"],
        "max" => &["max", "xhigh"],
        _ => &[],
    };
    candidates
        .iter()
        .copied()
        .find(|value| offered.iter().any(|option| option["value"] == *value))
}

/// omp relays provider 429 and Codex usage-limit errors as a standalone reply and ends normally (#3217, #3320).
pub(super) fn limit_error(reply: &str) -> Option<String> {
    let text = reply.trim();
    if let Some(rest) = text.strip_prefix("429 ") {
        let (body, has_retry) = match rest.rsplit_once(" retry-after-ms=") {
            Some((head, ms)) if !ms.is_empty() && ms.bytes().all(|b| b.is_ascii_digit()) => {
                (head, true)
            }
            _ => (rest, false),
        };
        let provider_error = body == "status code (no body)"
            || serde_json::from_str::<Value>(body)
                .ok()
                .is_some_and(|v| v.get("error").is_some_and(Value::is_object));
        if has_retry || provider_error {
            return Some(text.to_owned());
        }
    }
    if !text.contains('\n')
        && (text.starts_with("Codex error event") || text.starts_with("Codex response failed"))
        && text.contains("(code=usage_limit_reached")
    {
        return Some(text.to_owned());
    }
    None
}

pub(super) fn compaction_rejected(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    lower.contains("compaction failed")
        && !lower.contains("nothing to compact")
        && !lower.contains("already compacted")
}

pub(super) fn validate(
    profile: &HarnessConfig,
    saved: &Resume,
    identity: super::files::Identity,
) -> io::Result<()> {
    let sessions = profile.home.join(SESSIONS);
    if !cursor::valid_id(&saved.id) || saved.path != sessions {
        return Err(io::Error::other(
            "omp native path does not match its session",
        ));
    }
    // omp files each session as `<timestamp>_<sessionId>.jsonl` under a folder for its working directory.
    let suffix = format!("_{}.jsonl", saved.id);
    for folder in std::fs::read_dir(&sessions)? {
        let folder = folder?;
        if !folder.file_type()?.is_dir() {
            continue;
        }
        for entry in std::fs::read_dir(folder.path())? {
            let entry = entry?;
            let path = entry.path();
            if entry
                .file_name()
                .to_str()
                .is_some_and(|n| n.ends_with(&suffix))
                && entry.file_type()?.is_file()
                && super::files::open(&profile.home, &path, identity)?
                    .metadata()?
                    .len()
                    > 0
            {
                return Ok(());
            }
        }
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        format!(
            "omp no longer has session {} in ~/.omp/agent/{SESSIONS}",
            saved.id
        ),
    ))
}
