//! `room-cli sandbox` in Cloud threads (ADRs 20261215-155831, 20261215-164307). The website owns validation,
//! capacity checks, approval cards, and resizing: this passes the agent's words on, prints the reply, and records
//! `sandbox_resize_request` when user approval is needed. Approvals go straight from the user's app to the website.
use crate::{
    preview::Peer,
    session::{
        Manager,
        thread::{Failure, caller, fail},
    },
};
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Body {
    argv: Vec<String>,
}

/// Served on the agent-only socket alongside `room-cli gpu` and `room-cli mac`.
pub(crate) fn agent_routes() -> Router<Arc<Manager>> {
    Router::new().route("/sandbox", post(sandbox))
}

async fn sandbox(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    Json(input): Json<Body>,
) -> Result<Json<Value>, Failure> {
    let session = caller(&m, peer, "sandbox")?;
    if input.argv.len() > 50 {
        return Err(fail(StatusCode::BAD_REQUEST, "Too many words"));
    }
    let Some(api) = &m.history.api else {
        return Err(fail(
            StatusCode::CONFLICT,
            "Run room-cli sandbox from a Cloudroom cloud thread",
        ));
    };
    let reply = api
        .post_waking("sandbox", &json!({"argv": input.argv}))
        .await
        .map_err(|error| match error {
            crate::session::history::ApiError::Status(status, message) => fail(
                StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
                &message,
            ),
            error => fail(
                StatusCode::SERVICE_UNAVAILABLE,
                &format!("Could not reach Cloudroom: {error}"),
            ),
        })?;
    if let Some(approval) = reply.get("approval").filter(|a| a.is_object()) {
        m.note(&session, "sandbox_resize_request", approval.clone())
            .map_err(|error| {
                fail(
                    StatusCode::SERVICE_UNAVAILABLE,
                    &format!("Could not ask the user: {error}"),
                )
            })?;
    }
    Ok(Json(reply))
}

/// Returns the process exit code.
pub async fn cli(args: &[String]) -> io::Result<i32> {
    let argv = if args.is_empty() {
        vec!["help".to_owned()]
    } else {
        args.to_vec()
    };
    let reply = crate::mac::request(
        crate::mac::SOCKET,
        "POST",
        "/sandbox",
        Some(json!({"argv": argv})),
    )
    .await?;
    print!("{}", reply["output"].as_str().unwrap_or_default());
    io::stdout().flush()?;
    Ok(reply["exit_code"].as_i64().unwrap_or(0) as i32)
}
