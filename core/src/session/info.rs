//! `room-cli status` and `room-cli provider`, as in Local threads (ADR 20261110-235800): what a Cloud agent reads
//! about its own thread and the agents it can start. Both answer from what this Core already knows.
use super::{
    Manager,
    thread::{Failure, agent, caller, fail, listed, session_failure, website_failure},
};
use crate::{preview::Peer, runtime};
use axum::{
    Json, Router,
    extract::{ConnectInfo, Path, Query, State},
    http::StatusCode,
    routing::get,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{io, sync::Arc, time::Duration};

const USAGE: &str = "room-cli status
room-cli provider list
room-cli provider models PROVIDER
room-cli project list [--include-personal]";

/// How long `status` waits for the website's list of children in sandboxes of their own before it answers without
/// them: the thread's own state must come back fast, even while the website is slow (#1977).
const CHILDREN_WAIT: Duration = Duration::from_secs(5);
/// How long OpenCode and Antigravity may take to list their models, waiting on another lookup included, before they
/// answer with their default: well under the CLI's 45 s (#2634).
const MODELS_WAIT: Duration = Duration::from_secs(35);

/// Served on the agent-only socket, next to the `thread` commands.
pub(crate) fn agent_routes() -> Router<Arc<Manager>> {
    Router::new()
        .route("/thread", get(status))
        .route("/providers", get(providers))
        .route("/providers/{id}/models", get(models))
        .route("/projects", get(projects))
}

#[derive(Deserialize)]
struct ProjectsQuery {
    #[serde(default)]
    include_personal: bool,
}

/// Projects this Cloud thread can spawn into, from the website's synced catalog.
async fn projects(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    Query(query): Query<ProjectsQuery>,
) -> Result<Json<Value>, Failure> {
    let session = caller(&m, peer, "project list")?;
    let Some(api) = &m.history.api else {
        return Err(fail(
            StatusCode::CONFLICT,
            "Projects are listed through Cloudroom's website, which this Cloudroom doesn't use.",
        ));
    };
    let ask = [(
        "include_personal",
        if query.include_personal { "1" } else { "0" },
    )];
    let answer =
        match super::history::with_unlock(&m, Some(&session), "list your projects", None, || {
            api.get("projects", &ask)
        })
        .await
        {
            Err(super::history::ApiError::Status(404, _)) => {
                return Err(fail(
                    StatusCode::BAD_GATEWAY,
                    "Cloudroom's website can't list projects yet. Try again after it updates.",
                ));
            }
            answer => answer.map_err(|error| website_failure(error, "list the user's projects"))?,
        };
    Ok(Json(answer))
}

/// The calling thread and its open children, under the Local CLI's names.
async fn status(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
) -> Result<Json<Value>, Failure> {
    let id = caller(&m, peer, "status")?;
    let mut list = listed(&m, &id, false, CHILDREN_WAIT).await;
    let mut answer = json!({"thread":list["thread"].take(),"childThreads":list["children"].take()});
    // Children in sandboxes of their own are missing while the website can't be reached.
    if list["note"].is_string() {
        answer["note"] = list["note"].take();
    }
    Ok(Json(answer))
}

/// The agents this sandbox can start, each with its default model.
async fn providers(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
) -> Result<Json<Value>, Failure> {
    agent(&m, peer, "provider list")?;
    let list: Vec<Value> = m
        .config
        .harnesses
        .iter()
        .map(|(kind, profile)| json!({"id":kind,"model":profile.model,"provider":profile.provider}))
        .collect();
    Ok(Json(json!(list)))
}

/// How an agent without a model list names its models.
fn model_format(kind: runtime::Kind) -> &'static str {
    match kind {
        runtime::Kind::Pi | runtime::Kind::OpenCode => {
            "Models are `provider/model`, e.g. `openrouter/deepseek/deepseek-v4-pro` or `opencode-go/kimi-k3`."
        }
        runtime::Kind::Hermes => {
            "Models are `provider:model`, e.g. `openrouter:anthropic/claude-haiku-5.5`."
        }
        runtime::Kind::OpenClaw => {
            "Models are `provider/model` and need the user's own OpenClaw login or API key for that provider, e.g. `openrouter/openai/gpt-6-astra` needs their OpenRouter key in Settings → Cloud environment; for GPT models, use `--provider codex` instead."
        }
        runtime::Kind::Devin => {
            "Models are Devin's own names, e.g. `claude-opus-5-5-medium` or `adaptive`."
        }
        runtime::Kind::Fx => "Models are AI Gateway IDs, e.g. `anthropic/claude-opus-5.5`.",
        _ => "Omit --model to use its default.",
    }
}

/// One agent's models, shaped like the Local `provider models --json`. Codex, Claude Code, Cursor, OpenCode and
/// Antigravity list theirs; the others answer with their default and how they name models.
async fn models(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    Path(id): Path<String>,
) -> Result<Json<Value>, Failure> {
    agent(&m, peer, "provider models")?;
    let known = runtime::Kind::named(&id);
    let Some((kind, profile)) = known.and_then(|k| Some((k, m.config.harnesses.get(&k)?))) else {
        return Err(fail(
            StatusCode::NOT_FOUND,
            &format!("Unknown provider {id}. See room-cli provider list."),
        ));
    };
    let fallback = || json!({"id":id,"model":profile.model,"note":model_format(kind)});
    if !matches!(
        kind,
        runtime::Kind::Codex
            | runtime::Kind::Claude
            | runtime::Kind::Cursor
            | runtime::Kind::OpenCode
            | runtime::Kind::Hermes
            | runtime::Kind::Antigravity
    ) {
        return Ok(Json(fallback()));
    }
    // OpenCode, Hermes, and Antigravity still answer as before when their list can't be read; a missing Antigravity login
    // says so (#2634).
    let soft = matches!(
        kind,
        runtime::Kind::OpenCode | runtime::Kind::Hermes | runtime::Kind::Antigravity
    );
    let sign_in = runtime::antigravity::SIGN_IN;
    if kind == runtime::Kind::Antigravity && runtime::antigravity::needs_login(&m.config) {
        return Err(fail(StatusCode::CONFLICT, sign_in));
    }
    if m.storage.blocks() {
        if soft {
            return Ok(Json(fallback()));
        }
        return Err(fail(
            StatusCode::SERVICE_UNAVAILABLE,
            "Model lists are unavailable while this sandbox's disk is critically low.",
        ));
    }
    // A saved list answers at once; the first call asks the agent itself. Antigravity's login and models change
    // under it, so its list uses the timed catalog (and refreshes immediately when its login/model files change).
    let lookup = async {
        if kind == runtime::Kind::Antigravity {
            m.model_catalog(kind).await
        } else {
            m.saved_catalog(kind).await
        }
    };
    let found = if soft {
        tokio::time::timeout(MODELS_WAIT, lookup).await.ok()
    } else {
        Some(lookup.await)
    };
    let models = match found {
        Some(Ok(models)) => models,
        Some(Err(error)) if !soft || error.message() == sign_in => {
            return Err(session_failure(error));
        }
        _ => return Ok(Json(fallback())),
    };
    let mut list: Vec<Value> = Vec::with_capacity(models.len() + 1);
    if matches!(kind, runtime::Kind::OpenCode | runtime::Kind::Hermes)
        && !models.iter().any(|model| model.model == "default")
    {
        let default_levels = if kind == runtime::Kind::Hermes {
            runtime::HERMES_REASONING_LEVELS
        } else {
            runtime::OPENCODE_REASONING_LEVELS
        };
        let efforts: Vec<Value> = default_levels
            .iter()
            .map(|level| json!({"reasoningEffort":level}))
            .collect();
        list.push(json!({"id":"default","model":"default","supportedReasoningEfforts":efforts,"isDefault":profile.model == "default"}));
    }
    list.extend(models.iter().map(|model| {
        let efforts: Vec<Value> = model
            .reasoning_levels
            .iter()
            .map(|level| json!({"reasoningEffort":level}))
            .collect();
        json!({"id":model.model,"model":model.model,"supportedReasoningEfforts":efforts,"isDefault":model.model == profile.model})
    }));
    Ok(Json(json!(list)))
}

/// Local commands the app on the user's computer has and a sandbox doesn't.
pub const LOCAL_ONLY: [&str; 16] = [
    "cloud",
    "vm",
    "import",
    "browser",
    "settings",
    "machine",
    "updates",
    "terminal",
    "environment",
    "file",
    "theme",
    "plugin",
    "marketplace",
    "skill",
    "guide",
    "voice",
];

/// Where a command the Cloud CLI lacks does run.
pub fn on_computer(command: &str) -> String {
    format!(
        "Cloud threads have no `room-cli {command}`. It runs in the Cloudroom app on the user's computer: room-cli mac run '~/.local/bin/room-cli {command} ...' (or plain `room-cli` on Windows; see the room-cli and user-computer skills)."
    )
}

async fn print(path: &str, limit: Duration) -> io::Result<i32> {
    let answer = crate::mac::request_within(crate::mac::SOCKET, "GET", path, None, Some(limit));
    let answer = answer.await?;
    println!("{answer}");
    Ok(0)
}

/// `room-cli status`. `--json` is accepted and ignored because the answer is always JSON.
pub async fn status_cli(args: &[String]) -> io::Result<i32> {
    match args.iter().find(|word| *word != "--json") {
        None => print("/thread", crate::mac::QUICK).await,
        Some(word) => {
            println!("{USAGE}");
            Ok(if matches!(word.as_str(), "--help" | "-h") {
                0
            } else {
                2
            })
        }
    }
}

/// `room-cli provider list|models`. The Local flags that pick a machine are refused: there is one sandbox here.
pub async fn provider_cli(args: &[String]) -> io::Result<i32> {
    let words: Vec<&str> = args
        .iter()
        .map(String::as_str)
        .filter(|word| *word != "--json")
        .collect();
    match words.as_slice() {
        ["list"] => print("/providers", crate::mac::QUICK).await,
        ["models", id] if !id.starts_with('-') => {
            print(&format!("/providers/{id}/models"), crate::mac::READ).await
        }
        _ => {
            println!("{USAGE}");
            let help = words.iter().any(|word| matches!(*word, "--help" | "-h"));
            Ok(if words.is_empty() || help { 0 } else { 2 })
        }
    }
}

/// Core's `/projects` route reads this flag as a `bool`, so it must say `true`, not `1`.
const PERSONAL_PROJECTS: &str = "/projects?include_personal=true";

/// `room-cli project list [--include-personal]`. Other project subcommands run on the user's computer.
pub async fn project_cli(args: &[String]) -> io::Result<i32> {
    let words: Vec<&str> = args
        .iter()
        .map(String::as_str)
        .filter(|word| *word != "--json")
        .collect();
    match words.as_slice() {
        ["list"] => print("/projects", crate::mac::UNLOCK_WAIT).await,
        ["list", "--include-personal"] | ["--include-personal", "list"] => {
            print(PERSONAL_PROJECTS, crate::mac::UNLOCK_WAIT).await
        }
        [] | ["--help"] | ["-h"] | ["list", "--help"] | ["list", "-h"] => {
            println!("room-cli project list [--include-personal]");
            Ok(0)
        }
        [sub, ..] if !sub.starts_with('-') && *sub != "list" => {
            eprintln!("{}", on_computer(&format!("project {sub}")));
            Ok(2)
        }
        _ => {
            println!("room-cli project list [--include-personal]");
            Ok(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn include_personal_path_parses() {
        let uri = PERSONAL_PROJECTS.parse().unwrap();
        let Query(query) = Query::<ProjectsQuery>::try_from_uri(&uri).unwrap();
        assert!(query.include_personal);
    }
}
