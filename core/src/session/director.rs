//! `room-cli director` in Cloud threads (ADR 20261130-213144): passes the Director's CLI commands
//! (`learn`, `scan-data`, `scan-propose`, `lessons`, `status`) to the website along with its active session so
//! learning counts stay once-per-turn and restricted to the Director's own Cloud thread.
use super::{
    Manager,
    thread::{Failure, caller, fail},
};
use crate::preview::Peer;
use axum::{
    Json, Router,
    extract::{ConnectInfo, State},
    http::StatusCode,
    routing::post,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    io::{self, Write},
    sync::Arc,
};

pub const SKILL: &str = include_str!("director-scan/SKILL.md");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Body {
    argv: Vec<String>,
}

/// Served on the agent-only socket that `room-cli mac` also uses.
pub(crate) fn agent_routes() -> Router<Arc<Manager>> {
    Router::new().route("/director", post(director))
}

async fn director(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    Json(input): Json<Body>,
) -> Result<Json<Value>, Failure> {
    let session = caller(&m, peer, "director")?;
    if input.argv.len() > 50 {
        return Err(fail(StatusCode::BAD_REQUEST, "Too many words"));
    }
    let Some(api) = &m.history.api else {
        return Err(fail(
            StatusCode::CONFLICT,
            "Run room-cli director from a Cloudroom cloud thread",
        ));
    };
    api.post_waking("director", &json!({"argv": input.argv, "session": session}))
        .await
        .map(Json)
        .map_err(|error| match error {
            super::history::ApiError::Status(status, message) => fail(
                StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
                &message,
            ),
            error => fail(
                StatusCode::SERVICE_UNAVAILABLE,
                &format!("Could not reach Cloudroom: {error}"),
            ),
        })
}

/// Returns the process exit code.
pub async fn cli(args: &[String]) -> io::Result<i32> {
    let argv = if args.is_empty() {
        vec!["status".to_owned()]
    } else {
        args.to_vec()
    };
    let reply = crate::mac::request(
        crate::mac::SOCKET,
        "POST",
        "/director",
        Some(json!({"argv": argv})),
    )
    .await?;
    if let Some(stdout) = reply["output"].as_str()
        && !stdout.is_empty()
    {
        print!("{stdout}");
        io::stdout().flush()?;
    }
    if let Some(stderr) = reply["stderr"].as_str()
        && !stderr.is_empty()
    {
        eprint!("{stderr}");
        io::stderr().flush()?;
    }
    Ok(reply["exit_code"].as_i64().unwrap_or(1) as i32)
}
