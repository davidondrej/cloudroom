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
    ".venv",
    "__pycache__",
    ".npmrc",
    ".pypirc",
    ".ssh",
    ".aws",
];
const UPLOAD_CONCURRENCY: usize = 6;
const DEPLOY_HELP: &str = "\
Usage:
  room-cli deploy [dir] [--name SLUG] [--public] [--static | --start CMD] [--size 256m|512m|1g|2g|4g] [--sleep MIN | --always-on] [--env-stdin] [--json]
  room-cli deploy list [--json]
  room-cli deploy public|private <slug>
  room-cli deploy rename <old-slug> <new-slug>
  room-cli deploy delete <slug>
  room-cli deploy share <slug> [--list | --email EMAIL | --link [--label TEXT] [--hours N] | --revoke ID] [--json]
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

fn looks_like_server(root: &Path) -> bool {
    if [
        "server.ts",
        "server.js",
        "server.mjs",
        "app.py",
        "main.py",
        "requirements.txt",
        "pyproject.toml",
        "next.config.js",
        "next.config.ts",
        "next.config.mjs",
    ]
    .iter()
    .any(|f| root.join(f).is_file())
    {
        return true;
    }
    let Ok(bytes) = fs::read(root.join("package.json")) else {
        return false;
    };
    let Ok(pkg) = serde_json::from_slice::<Value>(&bytes) else {
        return false;
    };
    ["next", "express", "fastify", "koa", "hono", "elysia"]
        .iter()
        .any(|dep| pkg["dependencies"][*dep].is_string())
        || pkg["scripts"]["start"]
            .as_str()
            .is_some_and(|s| !s.trim().is_empty())
}

fn resolve_deploy_dir(arg: Option<&str>, static_only: bool) -> io::Result<PathBuf> {
    if let Some(dir) = arg {
        let path = PathBuf::from(dir);
        if !path.is_dir() {
            return Err(io::Error::other(format!("Directory not found: {dir}")));
        }
        return Ok(path);
    }
    for candidate in ["dist", "build", "out"] {
        let path = PathBuf::from(candidate);
        if path.is_symlink() {
            return Err(io::Error::other(format!(
                "{candidate} is a link. Pass the folder to deploy: room-cli deploy <dir>."
            )));
        }
        if path.is_dir() {
            return Ok(path);
        }
    }
    if Path::new("index.html").is_file() || (!static_only && looks_like_server(Path::new("."))) {
        return Ok(PathBuf::from("."));
    }
    Err(io::Error::other(
        "No build or app folder found. Pass a directory: room-cli deploy <dir>.",
    ))
}

async fn pack_source_bundle(root: &Path, rel_paths: &[String]) -> io::Result<(PathBuf, u64)> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let list_path = std::env::temp_dir().join(format!("room-deploy-list-{stamp}.txt"));
    let bundle_path = std::env::temp_dir().join(format!("room-deploy-{stamp}.tar.gz"));
    let mut list_bytes = Vec::new();
    for rel in rel_paths {
        list_bytes.extend_from_slice(rel.as_bytes());
        list_bytes.push(0);
    }
    fs::write(&list_path, list_bytes)?;
    let run = tokio::process::Command::new("tar")
        .arg("-czf")
        .arg(&bundle_path)
        .arg("-C")
        .arg(root)
        .arg("--null")
        .arg("-T")
        .arg(&list_path)
        .output()
        .await;
    let _ = fs::remove_file(&list_path);
    let out = run?;
    if !out.status.success() {
        let _ = fs::remove_file(&bundle_path);
        return Err(io::Error::other(format!(
            "Could not pack deploy bundle: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    let size = fs::metadata(&bundle_path)?.len();
    Ok((bundle_path, size))
}

fn read_runtime_stdin() -> io::Result<Value> {
    use std::io::{IsTerminal, Read};
    if io::stdin().is_terminal() {
        return Err(io::Error::other("Pipe a JSON object to --env-stdin."));
    }
    let mut bytes = Vec::new();
    io::stdin().take(32_769).read_to_end(&mut bytes)?;
    if bytes.len() > 32_768 {
        return Err(io::Error::other("Runtime env exceeds 32 KB."));
    }
    serde_json::from_slice::<Value>(&bytes)
        .ok()
        .filter(Value::is_object)
        .ok_or_else(|| io::Error::other("Expected a JSON object on stdin."))
}

pub async fn cli_app(args: &[String]) -> io::Result<i32> {
    const HELP: &str = "\
Usage:
  room-cli app status|logs|env|stop|resume|restart|always-on <slug> [--json]
  room-cli app sleep <slug> <minutes> [--json]
  room-cli app size <slug> <256m|512m|1g|2g|4g> [--json]";
    if args.is_empty() || args.iter().any(|s| matches!(s.as_str(), "-h" | "--help")) {
        println!("{HELP}");
        return Ok(0);
    }
    let as_json = args.iter().any(|s| s == "--json");
    let words: Vec<&str> = args
        .iter()
        .map(String::as_str)
        .filter(|s| *s != "--json")
        .collect();
    let body = match words.as_slice() {
        ["sleep", slug, minutes] => {
            json!({ "action": "app", "op": "sleep", "slug": slug, "minutes": minutes })
        }
        ["size", slug, size] => {
            json!({ "action": "app", "op": "size", "slug": slug, "size": size })
        }
        [
            op @ ("status" | "logs" | "env" | "stop" | "resume" | "restart" | "always-on"),
            slug,
        ] => json!({ "action": "app", "op": op, "slug": slug }),
        _ => return Err(io::Error::other(HELP)),
    };
    let reply = call_hosting(body).await?;
    if as_json {
        println!("{reply}");
    } else {
        println!("{}", text(&reply, "text")?);
    }
    Ok(0)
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
    let mut static_only = false;
    let mut env_stdin = false;
    let mut share_list = false;
    let mut share_link = false;
    let mut slug: Option<String> = None;
    let mut start: Option<String> = None;
    let mut size: Option<String> = None;
    let mut sleep = Value::Null;
    let mut email: Option<String> = None;
    let mut label: Option<String> = None;
    let mut hours: Option<String> = None;
    let mut revoke: Option<String> = None;
    let mut pos: Vec<String> = Vec::new();
    let mut rest = args.iter();
    while let Some(arg) = rest.next() {
        let mut next = |flag: &str| {
            rest.next()
                .cloned()
                .ok_or_else(|| io::Error::other(format!("Missing value for {flag}")))
        };
        match arg.as_str() {
            "-h" | "--help" | "help" if pos.is_empty() => {
                print!("{DEPLOY_HELP}");
                return Ok(0);
            }
            "--json" => as_json = true,
            "--public" => public = true,
            "--static" => static_only = true,
            "--env-stdin" => env_stdin = true,
            "--list" => share_list = true,
            "--link" => share_link = true,
            "--always-on" => {
                if !sleep.is_null() {
                    return Err(io::Error::other("Choose either --sleep or --always-on."));
                }
                sleep = json!(0);
            }
            "--sleep" => {
                if !sleep.is_null() {
                    return Err(io::Error::other("Choose either --sleep or --always-on."));
                }
                sleep = json!(next("--sleep")?);
            }
            "--name" | "--slug" => slug = Some(next("--name")?),
            "--start" => start = Some(next("--start")?),
            "--size" => size = Some(next("--size")?),
            "--email" => email = Some(next("--email")?),
            "--label" => label = Some(next("--label")?),
            "--hours" => hours = Some(next("--hours")?),
            "--revoke" => revoke = Some(next("--revoke")?),
            flag if flag.starts_with('-') => {
                return Err(io::Error::other(format!(
                    "Unknown flag: {flag}\n{DEPLOY_HELP}"
                )));
            }
            other => pos.push(other.to_owned()),
        }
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
                .filter(|s| !s.trim().is_empty())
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
            let (Some(old), Some(new)) = (
                pos.get(1).filter(|s| !s.trim().is_empty()),
                pos.get(2).filter(|s| !s.trim().is_empty()),
            ) else {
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
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| io::Error::other("Usage: room-cli deploy delete <slug>"))?;
            let reply = call_hosting(json!({ "action": "delete", "slug": target })).await?;
            if as_json {
                println!("{reply}");
            } else {
                println!("Deleted {target}");
            }
            return Ok(0);
        }
        Some("share") => {
            let target = pos
                .get(1)
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| io::Error::other("Usage: room-cli deploy share <slug> [--list | --email EMAIL | --link | --revoke ID]"))?;
            let body = if let Some(mail) = email {
                json!({ "action": "share-email", "slug": target, "email": mail })
            } else if share_link {
                json!({ "action": "share-link", "slug": target, "label": label, "hours": hours })
            } else if let Some(id) = revoke {
                json!({ "action": "share-revoke", "slug": target, "shareId": id })
            } else {
                let _ = share_list;
                json!({ "action": "share-list", "slug": target })
            };
            let reply = call_hosting(body).await?;
            if as_json {
                println!("{reply}");
            } else {
                println!("{}", text(&reply, "text")?);
            }
            return Ok(0);
        }
        _ => {}
    }

    let explicit_server = env_stdin || start.is_some() || size.is_some() || !sleep.is_null();
    if explicit_server && static_only {
        return Err(io::Error::other(
            "Choose --static or full-stack flags, not both.",
        ));
    }
    let runtime = if env_stdin {
        Some(read_runtime_stdin()?)
    } else {
        None
    };
    let root = resolve_deploy_dir(
        pos.first()
            .map(String::as_str)
            .or(explicit_server.then_some(".")),
        static_only,
    )?;
    let detected = !explicit_server && !static_only && looks_like_server(&root);
    if detected && root.join("index.html").is_file() {
        return Err(io::Error::other(
            "Found both server files and index.html. Pass --start for a full-stack app or --static for static files.",
        ));
    }
    let target = if explicit_server || detected {
        "metal"
    } else {
        "r2"
    };

    let mut files = Vec::new();
    collect_files(&root, &root, &mut files)?;
    if files.is_empty() {
        return Err(io::Error::other(format!(
            "No deployable files found in {}",
            root.display()
        )));
    }

    if target == "metal" {
        let rels: Vec<String> = files.iter().map(|(rel, _, _, _)| rel.clone()).collect();
        let (bundle_path, bundle_bytes) = pack_source_bundle(&root, &rels).await?;
        let init_res = call_hosting(json!({
            "action": "deploy-init", "target": "metal", "slug": slug, "public": public,
            "bundleBytes": bundle_bytes, "size": size, "sleep": sleep, "start": start
        }))
        .await;
        let init = match init_res {
            Ok(v) => v,
            Err(e) => {
                let _ = fs::remove_file(&bundle_path);
                return Err(e);
            }
        };
        let upload_res = put_file(
            text(&init, "bundleUploadUrl")?,
            &bundle_path,
            "application/gzip",
        )
        .await;
        let _ = fs::remove_file(&bundle_path);
        upload_res?;

        let site_id = text(&init, "siteId")?.to_owned();
        let deploy_id = text(&init, "deployId")?.to_owned();
        let base = json!({
            "action": "deploy-commit", "target": "metal", "siteId": site_id, "deployId": deploy_id,
            "public": public, "size": size, "sleep": sleep, "start": start
        });
        let mut first = base.clone();
        if let Some(env_val) = runtime {
            first["runtime"] = env_val;
        }
        let mut commit = call_hosting(first).await?;
        for _ in 0..160 {
            if commit["pending"] != true {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            let status = call_hosting(
                json!({ "action": "deploy-status", "siteId": site_id, "deployId": deploy_id }),
            )
            .await?;
            if status["pending"] != true {
                let mut fin = base.clone();
                fin["poll"] = json!(true);
                commit = call_hosting(fin).await?;
            }
        }
        if commit["pending"] == true {
            return Err(io::Error::other("Build timed out."));
        }
        if as_json {
            println!("{commit}");
        } else {
            println!(
                "{} ({}, full-stack)",
                commit["site"]["url"].as_str().unwrap_or(""),
                commit["site"]["visibility"].as_str().unwrap_or("private"),
            );
        }
        return Ok(0);
    }

    let manifest: Vec<Value> = files
        .iter()
        .map(|(rel, _, size, ct)| json!({ "path": rel, "size": size, "contentType": ct }))
        .collect();
    let init = call_hosting(
        json!({ "action": "deploy-init", "target": "r2", "slug": slug, "public": public, "files": manifest }),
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
