//! DeepSeek Harness speaks ACP, with resume (no replay) and opaque provider/model pairs.
use super::{Handle, Resume, command as child_command, cursor, files};
use crate::config::{Config, HarnessConfig};
use serde_json::json;
use std::io;
use tokio::process::Command;

const FLASH: &str = r#"["deepseek-official","deepseek-flash"]"#;
pub(super) const KEY_HINT: &str =
    "Check DEEPSEEK_API_KEY in Settings → Cloud environment or choose the Cloud Credits model.";

pub(super) const DSH: cursor::Flavor = cursor::Flavor {
    harness: "dsh",
    name: "DeepSeek Harness",
    native_path: |home, _| home.join("sessions"),
    valid_id: cursor::valid_id,
    capture: false,
    replay: false,
    notices: &[],
    explain_stops: true,
    empty_turn: None,
    cumulative_text: false,
};
pub const REASONING_LEVELS: &[&str] = &["none", "low", "medium", "high", "xhigh", "max"];

pub(super) fn command(config: &Config, profile: &HarnessConfig) -> io::Result<Command> {
    let mut command = child_command(&profile.binary, config);
    command
        .env("DSH_HOME", &profile.home)
        .env("DSH_TELEMETRY_DISABLED", "1")
        .env("DSH_PERMISSION_MODE", "danger-full-access")
        .args(["--profile", "acp"]);
    if profile.model == r#"["cloudroom-credits","deepseek-v4.1-flash-1214"]"# {
        let patch = profile.home.join("cloudroom.yml");
        if !patch.is_file() {
            return Err(io::Error::other(
                "Cloudroom inference is unavailable in this sandbox.",
            ));
        }
        command.arg("--patch").arg(patch);
    } else if matches!(profile.model.as_str(), FLASH | "default") {
        // dsh advertises image support at initialize, before session/set_config_option.
        let flash = profile.home.join("cloudroom-flash.yml");
        if flash.is_file() {
            command.arg("--patch").arg(flash);
        }
    }
    Ok(command)
}

pub(super) async fn start(handle: &Handle) -> io::Result<String> {
    let (id, mut state) = cursor::open(handle, DSH.name).await?;
    let model = match handle.profile.model.as_str() {
        "default" if handle.resume.is_none() => FLASH,
        model => model,
    };
    if model != "default" && cursor::option_value(&state, "model") != Some(model) {
        state = handle
            .call(
                "session/set_config_option",
                json!({"sessionId":id,"configId":"model","value":model}),
            )
            .await
            .map_err(|error| {
                if error
                    .to_string()
                    .contains(r#"unknown model option: ["deepseek-official""#)
                {
                    io::Error::other(KEY_HINT)
                } else {
                    error
                }
            })?;
        if cursor::option_value(&state, "model") != Some(model) {
            return Err(io::Error::other(
                "DeepSeek Harness did not confirm the requested model.",
            ));
        }
    }
    *handle.acp_config.lock().unwrap() = state;
    Ok(id)
}

pub(super) async fn prepare_turn(handle: &Handle) -> io::Result<()> {
    let Some(level) = handle.reasoning.as_deref() else {
        return Ok(());
    };
    let key = "reasoning_effort";
    let level = if level == "none" { "off" } else { level };
    {
        let state = handle.acp_config.lock().unwrap();
        if cursor::option_value(&state, key) == Some(level) || !cursor::offers(&state, key, level) {
            return Ok(());
        }
    }
    let state = handle
        .call(
            "session/set_config_option",
            json!({"sessionId":handle.native()?,"configId":key,"value":level}),
        )
        .await?;
    *handle.acp_config.lock().unwrap() = state;
    Ok(())
}

pub(super) fn validate(
    profile: &HarnessConfig,
    saved: &Resume,
    identity: files::Identity,
) -> io::Result<()> {
    if !cursor::valid_id(&saved.id) || saved.path != profile.home.join("sessions") {
        return Err(io::Error::other("Invalid DeepSeek session identity"));
    }
    // dsh groups UUID directories by workspace and verifies the canonical cwd on resume.
    for project in std::fs::read_dir(&saved.path)? {
        let project = project?;
        let path = project.path().join(&saved.id);
        if project.file_type()?.is_dir()
            && path.is_dir()
            && files::open_directory(&profile.home, &path, identity).is_ok()
        {
            return Ok(());
        }
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        "DeepSeek session is missing",
    ))
}
