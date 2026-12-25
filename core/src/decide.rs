//! `room-cli decide` in Cloud threads and loop scripts (docs/scopes/decide.md). The website picks the model and words
//! each row. gui/apps/cli/src/commands/decide.ts is the same command for Local: keep their limits and output alike.
use crate::{
    hosting::{collect_files, is_ignored_name},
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
use std::{
    fs,
    io::{self, Write},
    path::Path,
    sync::Arc,
};
use tokio::task::JoinSet;

const HELP: &str = "\
Usage: room-cli decide <file or folder>... --ask <question> [--ask <question>]...
  Asks questions about many files without reading them. Prints each file's answers, how sure they are, and its path.
  Say what counts as yes: \"Is a signature missing? Yes if any signature line is empty.\"
  End with a list to sort files instead: \"What is it? [travel, meals, other]\"
";
const MAX_FILES: usize = 1_000;
const MAX_BYTES: u64 = 3 * 1024 * 1024;
const BATCH: usize = 20;
const PARALLEL: usize = 4;

pub(crate) fn agent_routes() -> Router<Arc<Manager>> {
    Router::new().route("/decide", post(decide))
}

async fn decide(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, Failure> {
    // Not only from a thread's agent: a loop's script runs before there is one.
    agent(&m, peer, "decide")?;
    website(&m, "decide", &body).await.map(Json)
}

/// Prints rows as they come, so answers already paid for survive a later failure. A file that failed is a row too, not an
/// exit code: one bad file must not fail a loop's script.
fn print(reply: &Value) -> io::Result<()> {
    for row in reply["rows"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        writeln!(io::stdout(), "{row}")?;
    }
    Ok(())
}

/// Returns the process exit code.
pub async fn cli(args: &[String]) -> io::Result<i32> {
    let (mut ask, mut files, mut args) = (Vec::new(), Vec::new(), args.iter());
    while let Some(arg) = args.next() {
        let path = Path::new(arg);
        match arg.as_str() {
            "-h" | "--help" => {
                print!("{HELP}");
                return Ok(0);
            }
            "--ask" => ask.extend(args.next()),
            flag if flag.starts_with('-') => {
                return Err(io::Error::other(format!("Unknown flag: {flag}\n{HELP}")));
            }
            _ if path.is_dir() => collect_files(Path::new(""), path, &mut files)?,
            _ => {
                let size = fs::metadata(path)
                    .map_err(|e| io::Error::other(format!("{arg}: {e}")))?
                    .len();
                if !is_ignored_name(&path.file_name().unwrap_or_default().to_string_lossy()) {
                    files.push((arg.clone(), path.to_owned(), size, ""));
                }
            }
        }
    }
    if ask.is_empty() {
        return Err(io::Error::other(HELP));
    }
    if files.len() > MAX_FILES {
        return Err(io::Error::other(format!(
            "That is {} files. Pass up to {MAX_FILES} at a time.",
            files.len()
        )));
    }
    let (mut bytes, mut batches) = (u64::MAX, Vec::<Vec<_>>::new());
    for (name, path, size, _) in files {
        if size > MAX_BYTES {
            print(&json!({"rows":[format!("failed: over 3 MB\t{name}")]}))?;
            continue;
        }
        if bytes.saturating_add(size) > MAX_BYTES
            || batches.last().is_some_and(|b| b.len() == BATCH)
        {
            batches.push(Vec::new());
            bytes = 0;
        }
        bytes += size;
        batches
            .last_mut()
            .expect("a batch was just added")
            .push((name, path));
    }
    let mut running = JoinSet::new();
    for batch in batches {
        if running.len() == PARALLEL
            && let Some(done) = running.join_next().await
        {
            print(&done??)?;
        }
        let mut sent = Vec::new();
        for (name, path) in batch {
            sent.push(json!({"name": name, "data": crate::fs::base64(&fs::read(path)?)}));
        }
        let body = json!({"ask": ask, "files": sent});
        running.spawn(crate::mac::request(
            crate::mac::SOCKET,
            "POST",
            "/decide",
            Some(body),
        ));
    }
    while let Some(done) = running.join_next().await {
        print(&done??)?;
    }
    Ok(0)
}
