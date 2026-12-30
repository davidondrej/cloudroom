//! `room-cli deploy` (docs/scopes/hosting-offering.md) and `room-cli storage` (docs/scopes/storage-offering.md) in Cloud
//! threads. The website (`/api/core/hosting`, `/api/core/storage`) signs links; file bytes go straight to and from R2.
use crate::{
    preview::Peer,
    session::{
        Manager,
        history::{ApiError, with_unlock},
        thread::{Failure, caller, fail},
    },
};
use axum::{
    Json, Router,
    extract::{ConnectInfo, State},
    http::{StatusCode, Uri},
    routing::post,
};
use serde_json::{Value, json};
use std::{
    ffi::OsStr,
    fs, io,
    path::{Path, PathBuf},
    sync::Arc,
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
Private files, up to 50 GB each. You pay only for what you store.

Usage:
  room-cli storage put <file> [--key NAME] [--replace] [--json]
  room-cli storage get <key> [--out PATH] [--json]
  room-cli storage list [--json]
  room-cli storage link <key> [--json]     A link that opens the file for 1 hour
  room-cli storage delete <key> [--json]
  room-cli storage usage [--json]          What you store and the Cloud Credits it uses

put, list and delete take --site SLUG for a hosted website's public files instead.
";

/// Served on the agent-only socket alongside `room-cli gpu` and `room-cli mac`.
pub(crate) fn agent_routes() -> Router<Arc<Manager>> {
    Router::new()
        .route("/hosting", post(hosting))
        .route("/storage", post(hosting))
}

async fn hosting(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    uri: Uri,
    Json(body): Json<Value>,
) -> Result<Json<Value>, Failure> {
    let product = uri.path().trim_start_matches('/');
    let session = caller(&m, peer, product)?;
    let is_commit = body.get("action").and_then(Value::as_str) == Some("deploy-commit");
    let Some(api) = &m.history.api else {
        return Err(fail(
            StatusCode::CONFLICT,
            "Run this from a Cloudroom cloud thread",
        ));
    };
    let label = if product == "storage" {
        "access Cloudroom storage"
    } else {
        "deploy or manage hosted sites"
    };
    let commits = product == "storage" && body["action"] == "storage-commit";
    let mut tries = if commits { 3 } else { 1 };
    let reply = loop {
        tries -= 1;
        match with_unlock(&m, Some(&session), label, None, || {
            api.post_waking(product, &body)
        })
        .await
        {
            // An upload's last step is safe to repeat, and its lost answer would waste the whole upload.
            Err(ApiError::Network(_) | ApiError::Status(409 | 500.., _)) if tries > 0 => {
                tokio::time::sleep(std::time::Duration::from_secs(2)).await
            }
            reply => break reply,
        }
    }
    .map_err(|error| match error {
        ApiError::Status(status, message) => fail(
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

fn text<'a>(reply: &'a Value, field: &str) -> io::Result<&'a str> {
    reply[field]
        .as_str()
        .ok_or_else(|| io::Error::other(format!("Missing {field}")))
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
        Some("avif") => "image/avif",
        Some("gif") => "image/gif",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("pdf") => "application/pdf",
        Some("txt") => "text/plain",
        Some("xml") => "application/xml",
        Some("mp4") => "video/mp4",
        Some("webm") => "video/webm",
        Some("mov") => "video/quicktime",
        _ => "application/octet-stream",
    }
}

pub(crate) fn is_ignored_name(name: &str) -> bool {
    name == ".DS_Store"
        || name == ".env"
        || name.starts_with(".env.")
        || IGNORED_DIRS.contains(&name)
}

/// Every file under `dir`, named by its path from `root`. Skips links, `.env` files, `.git` and dependency folders.
pub(crate) fn collect_files(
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

/// Streams a file to or from R2, so a big video never sits in memory. A dropped or stalled transfer starts over.
async fn curl(args: &[&OsStr]) -> io::Result<()> {
    let run = tokio::process::Command::new("curl")
        .args(["-gfsS", "--retry", "2", "--retry-all-errors"])
        .args(["--speed-time", "60", "--speed-limit", "1"])
        .args(args)
        .output()
        .await?;
    if run.status.success() {
        return Ok(());
    }
    Err(io::Error::other(
        String::from_utf8_lossy(&run.stderr).trim().to_owned(),
    ))
}

async fn put_file(url: &str, path: &Path, content_type: &str) -> io::Result<()> {
    let header = format!("content-type: {content_type}");
    let args = [
        OsStr::new("-T"),
        path.as_os_str(),
        OsStr::new("-H"),
        OsStr::new(&header),
        OsStr::new(url),
    ];
    curl(&args)
        .await
        .map_err(|e| io::Error::other(format!("Upload failed for {}: {e}", path.display())))
}

/// A file over the 5 GB R2 takes in one request goes up in parts, a link each. curl holds one part at a time in memory,
/// so it can send a dropped one again.
async fn put_parts(urls: &[Value], part_bytes: u64, path: &Path) -> io::Result<()> {
    const SEND: &str = r#"dd if="$1" iflag=skip_bytes,count_bytes bs=1M skip="$2" count="$3" status=none | curl -gfsS -o /dev/null --retry 2 --retry-all-errors --speed-time 60 --speed-limit 1 -X PUT -H 'content-type: application/octet-stream' --data-binary @- "$4""#;
    for (part, url) in (0u64..).zip(urls) {
        let url = url
            .as_str()
            .ok_or_else(|| io::Error::other("Missing uploadUrl"))?;
        let run = tokio::process::Command::new("sh")
            .args(["-c", SEND, "sh"])
            .arg(path)
            .args([&(part * part_bytes).to_string(), &part_bytes.to_string()])
            .arg(url)
            .output()
            .await?;
        if !run.status.success() {
            return Err(io::Error::other(format!(
                "Upload failed for {} in part {} of {}: {}",
                path.display(),
                part + 1,
                urls.len(),
                String::from_utf8_lossy(&run.stderr).trim()
            )));
        }
    }
    Ok(())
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
        set.spawn(async move {
            let _permit = permit;
            put_file(&url, &path, &ct).await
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
    let (mut as_json, mut replace) = (false, false);
    let (mut site, mut name, mut out) = (None, None, None);
    let mut pos: Vec<&str> = Vec::new();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        let mut value = || {
            let missing = || io::Error::other(format!("Missing value for {arg}"));
            rest.next().cloned().ok_or_else(missing)
        };
        match arg.as_str() {
            "--json" => as_json = true,
            "--replace" => replace = true,
            "--site" => site = Some(value()?),
            "--key" => name = Some(value()?),
            "--out" => out = Some(value()?),
            "-h" | "--help" => pos.clear(),
            flag if flag.starts_with('-') => {
                return Err(io::Error::other(format!(
                    "Unknown flag: {flag}\n{STORAGE_HELP}"
                )));
            }
            other => pos.push(other),
        }
    }
    // With --site, a hosted website's public files. Without it, the user's own private ones.
    let path = if site.is_some() {
        "/hosting"
    } else {
        "/storage"
    };
    let call = |action: &str, mut body: Value| {
        body["action"] = json!(format!("storage-{action}"));
        body["slug"] = json!(site);
        crate::mac::request(crate::mac::SOCKET, "POST", path, Some(body))
    };
    let file_name = |path: &str| {
        let name = Path::new(path).file_name().and_then(OsStr::to_str);
        name.unwrap_or("file").to_owned()
    };
    let reply = match pos[..] {
        ["put", file] => {
            let (path, meta) = (Path::new(file), fs::metadata(file)?);
            if !meta.is_file() {
                return Err(io::Error::other(format!("Not a file: {file}")));
            }
            let key = name.unwrap_or_else(|| file_name(file));
            let init = json!({ "key": key, "size": meta.len(), "contentType": mime_for(path), "replace": replace, "parts": true });
            let init = call("init", init).await?;
            match (init["uploadUrls"].as_array(), init["partBytes"].as_u64()) {
                (Some(urls), Some(part_bytes)) => put_parts(urls, part_bytes, path).await?,
                _ => put_file(text(&init, "uploadUrl")?, path, text(&init, "contentType")?).await?,
            }
            call(
                "commit",
                json!({ "key": init["key"], "upload": init["upload"], "size": meta.len() }),
            )
            .await?
        }
        ["get", key] => {
            let out = out.unwrap_or_else(|| file_name(key));
            if Path::new(&out).exists() {
                return Err(io::Error::other(format!(
                    "{out} already exists. Pass --out."
                )));
            }
            let mut link = call("link", json!({ "key": key })).await?;
            // A stored file can be as big as this disk, and Core pauses every agent under 2 GB free.
            if let (Some(size), Ok(disk)) = (
                link["size"].as_u64(),
                crate::workspace::storage::disk(Path::new(".")),
            ) && size + size.min(2_000_000_000) > disk.available_bytes
            {
                return Err(io::Error::other(format!(
                    "{key} is {:.1} GB, and this disk has {:.1} GB free. Free up space, or read it from its link: room-cli storage link",
                    size as f64 / 1e9,
                    disk.available_bytes as f64 / 1e9
                )));
            }
            let args = ["--remove-on-error", "-o", &out, text(&link, "url")?].map(OsStr::new);
            curl(&args).await?;
            link["text"] = json!(format!("Saved {out}"));
            link
        }
        [action @ ("list" | "usage")] => call(action, json!({})).await?,
        [action @ ("link" | "delete"), key] => call(action, json!({ "key": key })).await?,
        _ => {
            print!("{STORAGE_HELP}");
            return Ok(0);
        }
    };
    if as_json {
        println!("{reply}");
    } else {
        println!("{}", text(&reply, "text")?);
    }
    Ok(0)
}
