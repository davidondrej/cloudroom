//! A0 Lite over the shared ACP protocol (ADR 20261219-123000). `a0lite.py`, our A0 Lite plugin, adds what its ACP lacks.
use super::{Handle, Resume, command as child_command, cursor};
use crate::config::{Config, HarnessConfig};
use serde_json::json;
use std::{io, path::Path};
use tokio::process::Command;

pub(super) const A0LITE: cursor::Flavor = cursor::Flavor {
    harness: "a0lite",
    name: "A0 Lite",
    native_path: |home, id| home.join("chats").join(id),
    valid_id,
    capture: false,
    notices: &[],
    replay: false,
    explain_stops: true,
    empty_turn: None,
    cumulative_text: false,
};
/// Medium is the default: the effort set in A0 Lite, else the model's own.
pub const REASONING_LEVELS: &[&str] = &["none", "low", "medium", "high", "xhigh", "max"];
const SIGNED_OUT: &str = "A0 Lite has no provider in Cloud. Add a provider's API key in Settings → Cloud environment, or run `a0lite provider` on your computer and turn on \"Auth my agents in the cloud automatically\".";

/// A0 Lite names a chat with ten lowercase letters and digits.
fn valid_id(id: &str) -> bool {
    id.len() == 10
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

pub(super) fn command(config: &Config, profile: &HarnessConfig) -> io::Result<Command> {
    // The agent account puts the plugin in place, then becomes A0 Lite.
    let mut command = child_command(Path::new("/bin/sh"), config);
    if let Some(inf) = super::cloudroom_inference::read(config) {
        command
            .env(super::cloudroom_inference::ENV_KEY, &inf.token)
            .env(super::cloudroom_inference::ENV_URL, &inf.base_url);
        let csv = inf.model_ids_csv();
        if !csv.is_empty() {
            command.env(super::cloudroom_inference::ENV_MODELS, csv);
        }
    }
    command
        .env("A0LITE_HOME", &profile.home)
        .env("CLOUDROOM_A0LITE", "1")
        .args(["-c", "set -e; mkdir -p \"$1\"; printf %s \"$2\" > \"$1/$$\"; mv \"$1/$$\" \"$1/bridge.py\"; exec \"$3\" acp", "a0lite"])
        .arg(profile.home.join("config/.a0lite/plugins/cloudroom/bridge/extensions"))
        .arg(include_str!("a0lite.py"))
        .arg(&profile.binary);
    Ok(command)
}

pub(super) async fn start(handle: &Handle) -> io::Result<String> {
    cursor::initialize(handle, "A0 Lite").await?;
    let mut params = json!({"cwd":handle.repository,"mcpServers":[]});
    let method = match &handle.resume {
        Some(saved) => {
            params["sessionId"] = json!(saved.id);
            "session/resume"
        }
        None => "session/new",
    };
    let (id, options) = cursor::attach(handle, "A0 Lite", method, params)
        .await
        .map_err(|error| {
            if error.to_string().contains("Authentication required") {
                io::Error::new(io::ErrorKind::PermissionDenied, SIGNED_OUT)
            } else {
                error
            }
        })?;
    let model = handle.profile.model.as_str();
    if model != "default" && cursor::option_value(&options, "model") != Some(model) {
        set(handle, &id, "model", model).await?;
    }
    Ok(id)
}

/// The effort can change with each message.
pub(super) async fn prepare_turn(handle: &Handle) -> io::Result<()> {
    match handle.reasoning.as_deref() {
        Some(level) => set(handle, &handle.native()?, "effort", level).await,
        None => Ok(()),
    }
}

async fn set(handle: &Handle, id: &str, option: &str, value: &str) -> io::Result<()> {
    let params = json!({"sessionId":id,"configId":option,"value":value});
    handle
        .call("session/set_config_option", params)
        .await
        .map(drop)
}

pub(super) fn validate(
    profile: &HarnessConfig,
    saved: &Resume,
    identity: super::files::Identity,
) -> io::Result<()> {
    if !valid_id(&saved.id) || saved.path != (A0LITE.native_path)(&profile.home, &saved.id) {
        return Err(io::Error::other(
            "A0 Lite native path does not match its session",
        ));
    }
    super::files::open_directory(&profile.home, &saved.path, identity).map(|_| ())
}
