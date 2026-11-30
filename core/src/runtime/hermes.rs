//! Hermes Agent over ACP. Reuses the Cursor ACP protocol; Hermes keeps its sessions in its own SQLite file.
use super::{Handle, Resume, command as child_command, cursor};
use crate::config::{Config, HarnessConfig};
use serde_json::json;
use std::{io, path::Path};
use tokio::process::Command;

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
    let (id, session) = cursor::attach(handle, "Hermes", method, params)
        .await
        .map_err(|error| match error.kind() {
            // Hermes rejected a new session before it could switch to the chosen model.
            io::ErrorKind::InvalidInput if handle.resume.is_none() && requested != "default" => {
                io::Error::new(
                    error.kind(),
                    format!(
                        "{error}. Hermes opens every new session with the default provider in ~/.hermes/config.yaml before it switches to {requested}, so that provider's sign-in must work too."
                    ),
                )
            }
            _ => error,
        })?;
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
    if requested != "default" && session["models"]["currentModelId"] != requested {
        handle
            .call(
                "session/set_model",
                json!({"sessionId":id,"modelId":requested}),
            )
            .await
            .map_err(|error| {
                invalid(format!(
                    "Hermes model {requested} is unavailable in Cloud: {error}. Sign in to its provider with Hermes on your Mac, and Cloudroom copies that login to Cloud."
                ))
            })?;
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
