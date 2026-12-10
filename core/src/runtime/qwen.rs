//! Qwen Code over ACP (`qwen --acp`). Reuses the Cursor ACP protocol; Qwen Code keeps each session as a
//! JSONL transcript in ~/.qwen/projects/<key for the working folder>/chats/<session ID>.jsonl.
use super::{Handle, Resume, command as child_command, cursor};
use crate::config::{Config, HarnessConfig};
use serde_json::{Value, json};
use std::io;
use tokio::process::Command;

pub(super) const QWEN: cursor::Flavor = cursor::Flavor {
    harness: "qwen-code",
    name: "Qwen Code",
    // The transcript's folder depends on the working folder, so the store is the projects folder.
    native_path: |home, _| home.join(PROJECTS),
    valid_id: cursor::valid_id,
    capture: false,
    notices: &[],
    // Qwen Code replays the whole conversation on `session/load`; Cloudroom already has it.
    replay: false,
    explain_stops: true,
    empty_turn: None,
    cumulative_text: false,
};
const PROJECTS: &str = "projects";
/// Cloudroom levels for Qwen Code's `reasoning_effort` option, which also offers `default`.
pub const REASONING_LEVELS: &[&str] = &["none", "low", "medium", "high", "xhigh", "max"];
const NO_KEY: &str = "Qwen Code has no key for its model in Cloud. Each provider in ~/.qwen/settings.json names its key's variable in `envKey`; add that variable in Settings → Cloud environment.";

fn invalid(message: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

pub(super) fn command(config: &Config, profile: &HarnessConfig) -> io::Result<Command> {
    if profile.home.canonicalize()? != config.account_home.join(".qwen").canonicalize()? {
        return Err(invalid(
            "Qwen Code home must belong to the configured agent account".into(),
        ));
    }
    let mut command = child_command(&profile.binary, config);
    // Cloud agents run in full access (ADR 0045). The image pins the Qwen Code version.
    command.args(["--acp", "--approval-mode", "yolo"]);
    Ok(command)
}

pub(super) async fn start(handle: &Handle) -> io::Result<String> {
    cursor::initialize(handle, "Qwen Code").await?;
    let mut params = json!({"cwd":handle.repository,"mcpServers":[]});
    let method = if let Some(saved) = &handle.resume {
        params["sessionId"] = json!(saved.id);
        "session/load"
    } else {
        "session/new"
    };
    let (id, mut session) = cursor::attach(handle, "Qwen Code", method, params)
        .await
        .map_err(|error| {
            if error.to_string().contains("Authentication required") {
                io::Error::new(io::ErrorKind::PermissionDenied, NO_KEY)
            } else {
                error
            }
        })?;
    let requested = handle.profile.model.as_str();
    if requested != "default" {
        let value = model_value(&session, requested).ok_or_else(|| {
            invalid(format!(
                "Qwen Code model {requested} is unavailable in Cloud. List it under `modelProviders` in ~/.qwen/settings.json."
            ))
        })?;
        if cursor::option_value(&session, "model") != Some(value.as_str()) {
            session = set(handle, &id, "model", &value).await?;
        }
    }
    // Like Local threads, a model without this effort keeps Qwen Code's default (ADR 0133).
    if let Some(reasoning) = handle.reasoning.as_deref()
        && choices(&session, "reasoning_effort").contains(&reasoning)
        && cursor::option_value(&session, "reasoning_effort") != Some(reasoning)
    {
        handle
            .call(
                "session/set_config_option",
                json!({"sessionId":id,"configId":"reasoning_effort","value":reasoning}),
            )
            .await?;
    }
    Ok(id)
}

/// The `model` value for a requested model. Qwen Code names each `<id>(<auth type>)`, e.g.
/// `qwen3-coder-plus(openai)`; either form may be requested.
fn model_value(session: &Value, requested: &str) -> Option<String> {
    let offered = choices(session, "model");
    if offered.contains(&requested) {
        return Some(requested.to_owned());
    }
    offered
        .into_iter()
        .find(|value| {
            value
                .strip_suffix(')')
                .and_then(|rest| rest.rsplit_once('('))
                .is_some_and(|(id, _)| id == requested)
        })
        .map(str::to_owned)
}

async fn set(handle: &Handle, id: &str, option: &str, value: &str) -> io::Result<Value> {
    let result = handle
        .call(
            "session/set_config_option",
            json!({"sessionId":id,"configId":option,"value":value}),
        )
        .await?;
    if cursor::option_value(&result, option) != Some(value) {
        return Err(io::Error::other(format!(
            "Qwen Code did not confirm {option} {value}"
        )));
    }
    Ok(result)
}

fn choices<'a>(session: &'a Value, name: &str) -> Vec<&'a str> {
    session["configOptions"]
        .as_array()
        .and_then(|options| options.iter().find(|option| option["id"] == name))
        .and_then(|option| option["options"].as_array())
        .map(|options| options.iter().filter_map(|o| o["value"].as_str()).collect())
        .unwrap_or_default()
}

pub(super) fn validate(
    profile: &HarnessConfig,
    saved: &Resume,
    identity: super::files::Identity,
) -> io::Result<()> {
    let projects = profile.home.join(PROJECTS);
    if !cursor::valid_id(&saved.id) || saved.path != projects {
        return Err(io::Error::other(
            "Qwen Code native path does not match its session",
        ));
    }
    // Qwen Code files each transcript under a key for its working folder.
    let transcript = format!("{}.jsonl", saved.id);
    for folder in std::fs::read_dir(&projects)? {
        let path = folder?.path().join("chats").join(&transcript);
        if path.is_file()
            && super::files::open(&profile.home, &path, identity)
                .and_then(|file| file.metadata())
                .is_ok_and(|metadata| metadata.len() > 0)
        {
            return Ok(());
        }
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        format!(
            "Qwen Code no longer has session {} in ~/.qwen/{PROJECTS}",
            saved.id
        ),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session() -> Value {
        json!({"configOptions":[
            {"id":"model","currentValue":"a/b(openai)","options":[
                {"value":"a/b(openai)"},{"value":"qwen3-coder-plus(openai)"},{"value":"plain"}]},
            {"id":"reasoning_effort","currentValue":"default","options":[
                {"value":"none"},{"value":"default"},{"value":"high"}]}]})
    }

    #[test]
    fn model_accepts_bare_or_qualified_ids() {
        let s = session();
        assert_eq!(
            model_value(&s, "qwen3-coder-plus").as_deref(),
            Some("qwen3-coder-plus(openai)")
        );
        assert_eq!(
            model_value(&s, "qwen3-coder-plus(openai)").as_deref(),
            Some("qwen3-coder-plus(openai)")
        );
        assert_eq!(model_value(&s, "a/b").as_deref(), Some("a/b(openai)"));
        assert_eq!(model_value(&s, "plain").as_deref(), Some("plain"));
        assert_eq!(model_value(&s, "qwen3-coder"), None);
        assert_eq!(model_value(&s, "missing"), None);
    }

    #[test]
    fn effort_choices_come_from_the_session() {
        assert_eq!(
            choices(&session(), "reasoning_effort"),
            ["none", "default", "high"]
        );
        assert!(choices(&json!({}), "model").is_empty());
    }

    #[test]
    fn transcripts_are_found_under_any_project() {
        let dir = std::env::temp_dir().join(format!("qwen-validate-{}", std::process::id()));
        let home = dir.join(".qwen");
        let id = "123e4567-e89b-12d3-a456-426614174000";
        let chats = home.join(PROJECTS).join("-work-repo").join("chats");
        std::fs::create_dir_all(&chats).unwrap();
        let profile = HarnessConfig {
            binary: "/usr/local/bin/qwen".into(),
            home: home.clone(),
            model: "default".into(),
            provider: None,
        };
        let saved = |id: &str, path| Resume {
            id: id.into(),
            path,
            cursor: Value::Null,
            model: None,
            provider: None,
            reasoning: None,
        };
        let projects = home.join(PROJECTS);
        assert_eq!(
            validate(&profile, &saved(id, projects.clone()), None)
                .unwrap_err()
                .kind(),
            io::ErrorKind::NotFound
        );
        std::fs::write(chats.join(format!("{id}.jsonl")), "{}\n").unwrap();
        validate(&profile, &saved(id, projects.clone()), None).unwrap();
        assert!(validate(&profile, &saved("ses_1", projects), None).is_err());
        assert!(validate(&profile, &saved(id, home.join("sessions")), None).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
