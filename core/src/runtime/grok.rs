//! Grok Build (`grok` 2.x) over ACP: Grok's interface on Cursor's agent. Reuses the Cursor ACP protocol.
use super::{Handle, Kind, Resume, command as child_command, cursor, cursor_auth, files};
use crate::config::{Config, HarnessConfig};
use serde_json::{Value, json};
use std::ffi::OsString;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, Read};
use tokio::process::Command;

pub(super) const GROK: cursor::Flavor = cursor::Flavor {
    harness: "grok",
    name: "Grok Build",
    native_path: |home, id| home.join(SESSIONS).join(id).join("session.sqlite"),
    valid_id: cursor::valid_id,
    capture: false,
    notices: &[],
    // Grok replays the whole conversation on `session/load`; Cloudroom already has it.
    replay: false,
    explain_stops: true,
    empty_turn: None,
    cumulative_text: false,
};
pub(crate) const SESSIONS: &str = "agent-host/sessions";
/// Cursor's browser login in Cloud.
const LOGIN: &str = ".config/cursor/auth.json";
const SIGNED_OUT: &str = "Grok Build is signed out in Cloud. Connect Cursor again in Settings → Agents: both use the same account. Or create a user API key at https://grok.com/dashboard/api-keys and add it as CURSOR_API_KEY under API keys in Settings → Cloud environment.";

pub(super) fn command(config: &Config, profile: &HarnessConfig) -> io::Result<Command> {
    if profile.home.canonicalize()? != config.account_home.join(".grok").canonicalize()? {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Grok Build home must belong to the configured agent account",
        ));
    }
    let mut command = child_command(&profile.binary, config);
    // Cloud's Cursor sign-in works here too: its key, else its browser login's token.
    if !has_own_key(config)
        && !(config.harnesses.contains_key(&Kind::Cursor)
            && cursor_auth::apply_key(&mut command, config)?)
        && let Some(token) = cursor_token(config)
    {
        command.env("CURSOR_AUTH_TOKEN", token);
    }
    // Cloud agents run in full access (ADR 0045). The installer pins the version.
    command
        .env("GROK_HOME", &profile.home)
        .env("GROK_DISABLE_AUTOUPDATER", "1")
        .args(["agent", "--always-approve", "stdio"]);
    Ok(command)
}

/// Fingerprint of the login `command` hands over, so an idle agent restarts on a new one. Core asks under the session
/// lock, so it reads the files itself. A missing login is unknown, never a switch: a file can be gone mid-write.
pub(super) fn login(config: &Config) -> Option<u64> {
    let read = |file: &str| std::fs::read(config.account_home.join(file)).ok();
    let login = (
        own_key(config),
        read(".cursor/cloudroom-api-key"),
        read(LOGIN),
    );
    let mut hasher = DefaultHasher::new();
    login.hash(&mut hasher);
    (login != (None, None, None)).then(|| hasher.finish())
}

/// Whether the user's Cloud environment has a key, which needs no Cursor sign-in.
pub(crate) fn has_own_key(config: &Config) -> bool {
    own_key(config).is_some()
}

fn own_key(config: &Config) -> Option<OsString> {
    let command = child_command(GROK.harness.as_ref(), config);
    let mut set = command.as_std().get_envs();
    set.find(|(name, _)| *name == "CURSOR_API_KEY")?
        .1
        .map(Into::into)
}

fn cursor_token(config: &Config) -> Option<String> {
    let file = config.account_home.join(LOGIN);
    let owner = config.storage.as_ref().map(|p| (p.agent_uid, p.agent_gid));
    let file = files::open(file.parent()?, &file, owner).ok()?;
    let login: Value = serde_json::from_reader(file.take(65_536)).ok()?;
    login["accessToken"].as_str().map(str::to_owned)
}

pub(super) async fn start(handle: &Handle) -> io::Result<String> {
    let (id, options) = cursor::open(handle, GROK.name).await.map_err(|error| {
        if error.to_string().contains("Authentication required") {
            io::Error::new(io::ErrorKind::PermissionDenied, SIGNED_OUT)
        } else {
            error
        }
    })?;
    // The effort waits for the first turn: one Grok refuses fails that message, never the thread's start or wake.
    choose(&handle.clone().with_reasoning(None), &id, options).await?;
    Ok(id)
}

/// Switches to the turn's effort before the prompt, when it changed (like Antigravity).
pub(super) async fn prepare_turn(handle: &Handle) -> io::Result<()> {
    let mut options = {
        let mut chosen = handle.acp_config.lock().unwrap();
        if chosen["effort"].as_str() == handle.reasoning.as_deref() {
            return Ok(());
        }
        // Unknown until Grok takes the new one, so the turn after a refusal sets it again.
        chosen["effort"] = Value::Null;
        chosen["options"].clone()
    };
    let id = handle.native()?;
    // Max can bring a larger context window, at twice the price. Setting the model again leaves it.
    if let Some(model) = cursor::option_value(&options, "model") {
        let params = json!({"sessionId":id,"configId":"model","value":model});
        options = handle.call("session/set_config_option", params).await?;
    }
    choose(handle, &id, options).await
}

async fn choose(handle: &Handle, id: &str, options: Value) -> io::Result<()> {
    let options = cursor::choose(handle, id, options, GROK.name).await?;
    *handle.acp_config.lock().unwrap() = json!({"options":options,"effort":handle.reasoning});
    Ok(())
}

pub(super) fn validate(
    profile: &HarnessConfig,
    saved: &Resume,
    identity: files::Identity,
) -> io::Result<()> {
    if !cursor::valid_id(&saved.id) || saved.path != (GROK.native_path)(&profile.home, &saved.id) {
        return Err(io::Error::other(
            "Grok Build native path does not match its session",
        ));
    }
    files::open(&profile.home, &saved.path, identity).map(drop)
}
