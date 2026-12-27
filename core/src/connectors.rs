//! `room-cli connectors` in Cloud threads (docs/scopes/connectors.md). Proxies through `/api/core/connectors` on the
//! website so OAuth tokens and headers never enter the sandbox.
use crate::{
    preview::Peer,
    session::{
        Manager,
        thread::{Failure, agent, website},
    },
};
use axum::{
    Json, Router,
    extract::{ConnectInfo, State},
    routing::post,
};
use serde_json::{Value, json};
use std::{io, sync::Arc};

const HELP: &str = "\
Usage:
  room-cli connectors list
  room-cli connectors search [QUERY] [--connector NAME] [--limit N]
  room-cli connectors describe <CONNECTOR> <TOOL>
  room-cli connectors call <CONNECTOR> <TOOL> [JSON_ARGS | --args JSON]
  room-cli connectors refresh <CONNECTOR>
";

pub(crate) fn agent_routes() -> Router<Arc<Manager>> {
    Router::new().route("/connectors", post(connectors))
}

async fn connectors(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, Failure> {
    agent(&m, peer, "connectors")?;
    website(&m, "connectors", &body).await.map(Json)
}

fn send_body(body: Value) -> impl std::future::Future<Output = io::Result<Value>> {
    crate::mac::request(crate::mac::SOCKET, "POST", "/connectors", Some(body))
}

pub async fn cli(args: &[String]) -> io::Result<i32> {
    let Some(sub) = args.first().map(String::as_str) else {
        print!("{HELP}");
        return Ok(0);
    };
    let rest = &args[1..];
    let body = match sub {
        "-h" | "--help" | "help" => {
            print!("{HELP}");
            return Ok(0);
        }
        "list" => json!({ "action": "list" }),
        "refresh" => {
            let name = rest
                .first()
                .filter(|s| !s.starts_with('-'))
                .ok_or_else(|| io::Error::other(format!("Missing connector name.\n{HELP}")))?;
            json!({ "action": "refresh", "name": name })
        }
        "search" => {
            let (mut query, mut connector, mut limit) = (Vec::new(), None::<String>, 40u64);
            let mut it = rest.iter();
            while let Some(arg) = it.next() {
                match arg.as_str() {
                    "-h" | "--help" => {
                        print!("{HELP}");
                        return Ok(0);
                    }
                    "--connector" => connector = it.next().cloned(),
                    "--limit" => {
                        if let Some(n) = it.next().and_then(|v| v.parse::<u64>().ok()) {
                            limit = n;
                        }
                    }
                    "--json" => {}
                    flag if flag.starts_with('-') => {
                        return Err(io::Error::other(format!("Unknown flag: {flag}\n{HELP}")));
                    }
                    word => query.push(word.to_string()),
                }
            }
            let mut obj = json!({ "action": "search", "query": query.join(" "), "limit": limit });
            if let Some(c) = connector {
                obj["connector"] = json!(c);
            }
            obj
        }
        "describe" => {
            let pos: Vec<&str> = rest
                .iter()
                .map(String::as_str)
                .filter(|s| !s.starts_with('-'))
                .collect();
            if pos.len() < 2 {
                return Err(io::Error::other(format!(
                    "Pass <CONNECTOR> <TOOL>.\n{HELP}"
                )));
            }
            json!({ "action": "describe", "connector": pos[0], "tool": pos[1] })
        }
        "call" => {
            let (mut pos, mut raw_args) = (Vec::new(), None::<String>);
            let mut it = rest.iter();
            while let Some(arg) = it.next() {
                match arg.as_str() {
                    "-h" | "--help" => {
                        print!("{HELP}");
                        return Ok(0);
                    }
                    "--args" => raw_args = it.next().cloned(),
                    "--json" => {}
                    flag if flag.starts_with('-') => {
                        return Err(io::Error::other(format!("Unknown flag: {flag}\n{HELP}")));
                    }
                    word => pos.push(word),
                }
            }
            if pos.len() < 2 {
                return Err(io::Error::other(format!(
                    "Pass <CONNECTOR> <TOOL> [JSON_ARGS].\n{HELP}"
                )));
            }
            let raw = raw_args.as_deref().or_else(|| pos.get(2).copied());
            let arguments: Value = match raw {
                Some(s) if !s.trim().is_empty() => {
                    let parsed: Value = serde_json::from_str(s)
                        .map_err(|_| io::Error::other("Arguments must be valid JSON."))?;
                    if !parsed.is_object() {
                        return Err(io::Error::other("Arguments must be a JSON object."));
                    }
                    parsed
                }
                _ => json!({}),
            };
            json!({ "action": "call", "connector": pos[0], "tool": pos[1], "arguments": arguments })
        }
        other => {
            return Err(io::Error::other(format!(
                "Unknown connectors subcommand: {other}\n{HELP}"
            )));
        }
    };
    let reply = send_body(body).await?;
    println!("{reply}");
    Ok(if reply["isError"].as_bool() == Some(true) {
        1
    } else {
        0
    })
}
