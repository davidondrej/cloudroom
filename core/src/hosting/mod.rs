//! `room-cli deploy` and `room-cli storage` in Cloud threads (docs/scopes/hosting-offering.md).
//! Metadata and presigned R2 URLs come from the website (`/api/core/hosting`); file bytes upload straight to R2.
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
use serde_json::{Value, json};
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{sync::Semaphore, task::JoinSet};

pub const SKILL: &str = include_str!("SKILL.md");

const IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    ".next",
    ".cloudroom",
    ".turbo",
    ".vercel",
];
const UPLOAD_CONCURRENCY: usize = 6;
const DEPLOY_HELP: &str = "\
Usage:
  room-cli deploy [dir] [--name SLUG] [--public] [--json]
  room-cli deploy list [--json]
  room-cli deploy public <slug>
  room-cli deploy private <slug>
  room-cli deploy rename <old-slug> <new-slug>
  room-cli deploy delete <slug>
";
const STORAGE_HELP: &str = "\
Usage:
  room-cli storage put <file> [--site SLUG] [--key PATH] [--json]
  room-cli storage list [--site SLUG] [--json]
  room-cli storage delete <key> [--site SLUG]
";

/// Served on the agent-only socket alongside `room-cli gpu` and `room-cli mac`.
pub(crate) fn agent_routes() -> Router<Arc<Manager>> {
    Router::new().route("/hosting", post(hosting))
}

async fn hosting(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, Failure> {
    let session = caller(&m, peer, "hosting")?;
    let Some(api) = &m.history.api else {
        return Err(fail(
            StatusCode::CONFLICT,
            "Run room-cli deploy from a Cloudroom cloud thread",
        ));
    };
    let is_commit = body.get("action").and_then(Value::as_str) == Some("deploy-commit");
    let reply = api
        .post_waking("hosting", &body)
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
    if is_commit
        && let (Some(slug), Some(url)) = (
            reply.pointer("/site/slug").and_then(Value::as_str),
            reply.pointer("/site/url").and_then(Value::as_str),
        )
    {
        let _ = m.note(
            &session,
            "hosted_deploy",
            json!({ "slug": slug, "url": url }),
        );
    }
    Ok(Json(reply))
}

async fn call_hosting(body: Value) -> io::Result<Value> {
    crate::mac::request(crate::mac::SOCKET, "POST", "/hosting", Some(body)).await
}

fn mime_for(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html" | "htm") => "text/html",
        Some("js" | "mjs") => "text/javascript",
        Some("css") => "text/css",
        Some("json") => "application/json",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("pdf") => "application/pdf",
        Some("txt") => "text/plain",
        Some("xml") => "application/xml",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        _ => "application/octet-stream",
    }
}

fn is_ignored_name(name: &str) -> bool {
    name == ".DS_Store"
        || name == ".env"
        || name.starts_with(".env.")
        || IGNORED_DIRS.contains(&name)
}

fn collect_files(
    root: &Path,
    dir: &Path,
    out: &mut Vec<(String, PathBuf, u64, &'static str)>,
) -> io::Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if is_ignored_name(name_str) {
            continue;
        }
        let ft = entry.file_type()?;
        if ft.is_symlink() {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            collect_files(root, &path, out)?;
        } else if ft.is_file() {
            let rel = path
                .strip_prefix(root)
                .map_err(io::Error::other)?
                .to_string_lossy()
                .replace('\\', "/");
            if rel == "_storage" || rel.starts_with("_storage/") || rel.starts_with("__cloudroom_")
            {
                continue;
            }
            let size = entry.metadata()?.len();
            let mime = mime_for(&path);
            out.push((rel, path, size, mime));
        }
    }
    Ok(())
}

fn resolve_deploy_dir(arg: Option<&str>) -> io::Result<PathBuf> {
    if let Some(dir) = arg {
        let path = PathBuf::from(dir);
        if !path.is_dir() {
            return Err(io::Error::other(format!("Directory not found: {dir}")));
        }
        return Ok(path);
    }
    for candidate in ["dist", "build", "out"] {
        let path = PathBuf::from(candidate);
        if path.is_dir() {
            return Ok(path);
        }
    }
    if Path::new("index.html").is_file() {
        return Ok(PathBuf::from("."));
    }
    Err(io::Error::other(
        "No build folder found (checked dist/, build/, out/, and ./index.html). Pass a directory: room-cli deploy <dir>.",
    ))
}

async fn put_file(
    client: reqwest::Client,
    url: String,
    path: PathBuf,
    content_type: String,
) -> io::Result<()> {
    let read_path = path.clone();
    let bytes = tokio::task::spawn_blocking(move || fs::read(&read_path))
        .await
        .map_err(io::Error::other)??;
    let res = client
        .put(&url)
        .header("content-type", content_type)
        .header("content-length", bytes.len())
        .body(bytes)
        .send()
        .await
        .map_err(|e| io::Error::other(format!("Upload failed for {}: {e}", path.display())))?;
    if !res.status().is_success() {
        return Err(io::Error::other(format!(
            "Upload failed for {} (HTTP {})",
            path.display(),
            res.status()
        )));
    }
    Ok(())
}

fn http_client() -> io::Result<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(120))
        .build()
        .map_err(io::Error::other)
}

fn print_sites(reply: &Value, as_json: bool) {
    if as_json {
        println!("{reply}");
        return;
    }
    let Some(sites) = reply["sites"].as_array() else {
        return;
    };
    if sites.is_empty() {
        println!("No hosted sites yet. Run `room-cli deploy` to publish one.");
        return;
    }
    for site in sites {
        println!(
            "{}  {}  {}  {}",
            site["slug"].as_str().unwrap_or(""),
            site["visibility"].as_str().unwrap_or(""),
            site["status"].as_str().unwrap_or(""),
            site["url"].as_str().unwrap_or(""),
        );
    }
}

pub async fn cli_deploy(args: &[String]) -> io::Result<i32> {
    let mut as_json = false;
    let mut public = false;
    let mut slug: Option<String> = None;
    let mut pos: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" | "help" if pos.is_empty() => {
                print!("{DEPLOY_HELP}");
                return Ok(0);
            }
            "--json" => as_json = true,
            "--public" => public = true,
            "--name" | "--slug" => {
                i += 1;
                slug = Some(
                    args.get(i)
                        .ok_or_else(|| io::Error::other("Missing value for --name"))?
                        .clone(),
                );
            }
            flag if flag.starts_with('-') => {
                return Err(io::Error::other(format!(
                    "Unknown flag: {flag}\n{DEPLOY_HELP}"
                )));
            }
            other => pos.push(other.to_owned()),
        }
        i += 1;
    }

    match pos.first().map(String::as_str) {
        Some("list") => {
            let reply = call_hosting(json!({ "action": "list" })).await?;
            print_sites(&reply, as_json);
            return Ok(0);
        }
        Some(vis @ ("public" | "private")) => {
            let target = pos
                .get(1)
                .ok_or_else(|| io::Error::other(format!("Usage: room-cli deploy {vis} <slug>")))?;
            let reply = call_hosting(
                json!({ "action": "set-visibility", "slug": target, "visibility": vis }),
            )
            .await?;
            if as_json {
                println!("{reply}");
            } else {
                println!(
                    "{} is now {vis}",
                    reply["site"]["url"].as_str().unwrap_or(target)
                );
            }
            return Ok(0);
        }
        Some("rename") => {
            let (Some(old), Some(new)) = (pos.get(1), pos.get(2)) else {
                return Err(io::Error::other(
                    "Usage: room-cli deploy rename <old-slug> <new-slug>",
                ));
            };
            let reply =
                call_hosting(json!({ "action": "rename", "slug": old, "newSlug": new })).await?;
            if as_json {
                println!("{reply}");
            } else {
                println!(
                    "Renamed to {}",
                    reply["site"]["url"].as_str().unwrap_or(new)
                );
            }
            return Ok(0);
        }
        Some("delete") => {
            let target = pos
                .get(1)
                .ok_or_else(|| io::Error::other("Usage: room-cli deploy delete <slug>"))?;
            let reply = call_hosting(json!({ "action": "delete", "slug": target })).await?;
            if as_json {
                println!("{reply}");
            } else {
                println!("Deleted {target}");
            }
            return Ok(0);
        }
        _ => {}
    }

    let root = resolve_deploy_dir(pos.first().map(String::as_str))?;
    let mut files = Vec::new();
    collect_files(&root, &root, &mut files)?;
    if files.is_empty() {
        return Err(io::Error::other(format!(
            "No deployable files found in {}",
            root.display()
        )));
    }
    let manifest: Vec<Value> = files
        .iter()
        .map(|(rel, _, size, ct)| json!({ "path": rel, "size": size, "contentType": ct }))
        .collect();
    let init = call_hosting(
        json!({ "action": "deploy-init", "slug": slug, "public": public, "files": manifest }),
    )
    .await?;
    let site_id = init["siteId"]
        .as_str()
        .ok_or_else(|| io::Error::other("Missing siteId"))?
        .to_owned();
    let deploy_id = init["deployId"]
        .as_str()
        .ok_or_else(|| io::Error::other("Missing deployId"))?
        .to_owned();
    let uploads = init["uploads"]
        .as_array()
        .ok_or_else(|| io::Error::other("Missing uploads"))?;

    let by_path: std::collections::HashMap<String, PathBuf> =
        files.into_iter().map(|(rel, p, _, _)| (rel, p)).collect();
    let client = http_client()?;
    let sem = Arc::new(Semaphore::new(UPLOAD_CONCURRENCY));
    let mut set = JoinSet::new();
    for item in uploads {
        let rel = item["path"]
            .as_str()
            .ok_or_else(|| io::Error::other("Invalid upload entry"))?;
        let url = item["uploadUrl"]
            .as_str()
            .ok_or_else(|| io::Error::other("Missing uploadUrl"))?
            .to_owned();
        let ct = item["contentType"]
            .as_str()
            .unwrap_or("application/octet-stream")
            .to_owned();
        let path = by_path
            .get(rel)
            .ok_or_else(|| io::Error::other(format!("Missing local file: {rel}")))?
            .clone();
        let permit = sem
            .clone()
            .acquire_owned()
            .await
            .map_err(io::Error::other)?;
        let c = client.clone();
        set.spawn(async move {
            let _permit = permit;
            put_file(c, url, path, ct).await
        });
    }
    while let Some(res) = set.join_next().await {
        res.map_err(io::Error::other)??;
    }

    let commit = call_hosting(json!({ "action": "deploy-commit", "siteId": site_id, "deployId": deploy_id, "public": public })).await?;
    if as_json {
        println!("{commit}");
    } else {
        println!(
            "{} ({}, {} files)",
            commit["site"]["url"].as_str().unwrap_or(""),
            commit["site"]["visibility"].as_str().unwrap_or("private"),
            commit["files"].as_u64().unwrap_or(0),
        );
    }
    Ok(0)
}

pub async fn cli_storage(args: &[String]) -> io::Result<i32> {
    let mut as_json = false;
    let mut site: Option<String> = None;
    let mut key_opt: Option<String> = None;
    let mut pos: Vec<String> = Vec::new();
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "-h" | "--help" | "help" if pos.is_empty() => {
                print!("{STORAGE_HELP}");
                return Ok(0);
            }
            "--json" => as_json = true,
            "--site" => {
                i += 1;
                site = Some(
                    args.get(i)
                        .ok_or_else(|| io::Error::other("Missing value for --site"))?
                        .clone(),
                );
            }
            "--key" => {
                i += 1;
                key_opt = Some(
                    args.get(i)
                        .ok_or_else(|| io::Error::other("Missing value for --key"))?
                        .clone(),
                );
            }
            flag if flag.starts_with('-') => {
                return Err(io::Error::other(format!(
                    "Unknown flag: {flag}\n{STORAGE_HELP}"
                )));
            }
            other => pos.push(other.to_owned()),
        }
        i += 1;
    }

    match pos.first().map(String::as_str) {
        Some("put") => {
            let file_arg = pos.get(1).ok_or_else(|| {
                io::Error::other("Usage: room-cli storage put <file> [--site SLUG] [--key PATH]")
            })?;
            let path = PathBuf::from(file_arg);
            let meta = fs::metadata(&path)?;
            if !meta.is_file() {
                return Err(io::Error::other(format!("Not a file: {file_arg}")));
            }
            let key = key_opt.unwrap_or_else(|| {
                path.file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or("file")
                    .to_owned()
            });
            let ct = mime_for(&path);
            let init = call_hosting(json!({ "action": "storage-init", "slug": site, "key": key, "size": meta.len(), "contentType": ct })).await?;
            let upload_url = init["uploadUrl"]
                .as_str()
                .ok_or_else(|| io::Error::other("Missing uploadUrl"))?
                .to_owned();
            let resolved_slug = init["slug"]
                .as_str()
                .ok_or_else(|| io::Error::other("Missing slug"))?
                .to_owned();
            let resolved_key = init["key"].as_str().unwrap_or(&key).to_owned();
            let resolved_ct = init["contentType"].as_str().unwrap_or(ct).to_owned();
            put_file(http_client()?, upload_url, path, resolved_ct).await?;
            let commit = call_hosting(
                json!({ "action": "storage-commit", "slug": resolved_slug, "key": resolved_key }),
            )
            .await?;
            if as_json {
                println!("{commit}");
            } else {
                println!("{}", commit["url"].as_str().unwrap_or(""));
            }
            Ok(0)
        }
        Some("list") => {
            let reply = call_hosting(json!({ "action": "storage-list", "slug": site })).await?;
            if as_json {
                println!("{reply}");
            } else if let Some(files) = reply["files"].as_array() {
                if files.is_empty() {
                    println!("No stored files.");
                } else {
                    for f in files {
                        println!(
                            "{}  {} bytes  {}",
                            f["key"].as_str().unwrap_or(""),
                            f["size"].as_u64().unwrap_or(0),
                            f["url"].as_str().unwrap_or("")
                        );
                    }
                }
            }
            Ok(0)
        }
        Some("delete") => {
            let key = pos.get(1).ok_or_else(|| {
                io::Error::other("Usage: room-cli storage delete <key> [--site SLUG]")
            })?;
            let reply =
                call_hosting(json!({ "action": "storage-delete", "slug": site, "key": key }))
                    .await?;
            if as_json {
                println!("{reply}");
            } else {
                println!("Deleted {key}");
            }
            Ok(0)
        }
        _ => {
            print!("{STORAGE_HELP}");
            Ok(0)
        }
    }
}
