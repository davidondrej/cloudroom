//! Native Compute API data-plane routes (`/v1/exec`, `/v1/files`).
//! Workloads always run as the unprivileged agent account via `storage.spawn_operator` / `spawn_writer`,
//! never inside the Core process itself.
use crate::session::Manager;
use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse},
    },
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    convert::Infallible,
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    os::{
        fd::{AsRawFd, FromRawFd},
        unix::{
            fs::OpenOptionsExt,
            process::{CommandExt, ExitStatusExt},
        },
    },
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::mpsc,
};
use tokio_stream::{StreamExt, wrappers::ReceiverStream};

const OUTPUT_BYTES: usize = 256 * 1024;
const MAX_UPLOAD_BYTES: usize = 100 * 1024 * 1024;
const MAX_CMD_BYTES: usize = 65_536;
const MAX_PATH_BYTES: usize = 4096;
const MAX_ENV_VARS: usize = 64;
const MAX_ENV_BYTES: usize = 64 * 1024;
const MAX_TIMEOUT_SECS: u64 = 300;
const MAX_STREAM_TIMEOUT_SECS: u64 = 3600;
const KEEPALIVE_SECS: u64 = 15;
const READY_SECS: u64 = 15;
const FILE_IO_TIMEOUT: Duration = Duration::from_secs(300);
const COPYING_FRESH: Duration = Duration::from_secs(600);
const KILL_GRACE: Duration = Duration::from_secs(5);
const F_SETFD: i32 = 2;
const FD_CLOEXEC: i32 = 1;
const SIGTERM: i32 = 15;
const SIGKILL: i32 = 9;

unsafe extern "C" {
    fn fcntl(fd: i32, command: i32, argument: i32) -> i32;
    fn kill(pid: i32, sig: i32) -> i32;
}

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Owned variant of `VmRun` so spawned SSE / streaming file tasks keep `vm_running > 0` until EOF or disconnect.
struct OwnedVmRun(Arc<Manager>);
impl Drop for OwnedVmRun {
    fn drop(&mut self) {
        self.0.mac.dec_vm_run();
    }
}

pub(crate) fn routes() -> Router<Arc<Manager>> {
    Router::new()
        .route(
            "/v1/exec",
            post(exec).layer(DefaultBodyLimit::max(256 * 1024)),
        )
        .route(
            "/v1/files",
            get(read_file)
                .put(write_file)
                .layer(DefaultBodyLimit::max(MAX_UPLOAD_BYTES)),
        )
}

type Result<T> = std::result::Result<T, Fail>;
struct Fail(StatusCode, &'static str, String);
impl IntoResponse for Fail {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "code": self.1, "error": self.2 }))).into_response()
    }
}
fn fail(status: StatusCode, code: &'static str, msg: impl Into<String>) -> Fail {
    Fail(status, code, msg.into())
}
fn bad(msg: impl Into<String>) -> Fail {
    fail(StatusCode::BAD_REQUEST, "bad_request", msg)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExecRequest {
    command: String,
    cwd: Option<String>,
    env: Option<BTreeMap<String, String>>,
    timeout_secs: Option<u64>,
    ready_wait_secs: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FileQuery {
    path: String,
    max_bytes: Option<usize>,
    ready_wait_secs: Option<u64>,
}

struct KillGroup(Option<i32>);
impl KillGroup {
    fn signal(&self, sig: i32) {
        if let Some(pgid) = self.0 {
            unsafe {
                let _ = kill(-pgid, sig);
            }
        }
    }
    fn finish(&mut self) {
        self.signal(SIGKILL);
        self.0 = None;
    }
}
impl Drop for KillGroup {
    fn drop(&mut self) {
        self.finish();
    }
}

fn validate_path(path: &str, for_write: bool) -> Result<()> {
    if path.is_empty() || path.len() > MAX_PATH_BYTES || path.contains(['\0', '\n', '\r']) {
        return Err(bad("Invalid path."));
    }
    if for_write {
        if Path::new(path)
            .components()
            .any(|c| matches!(c, Component::ParentDir))
        {
            return Err(bad("A path to write can't contain \"..\"."));
        }
        if path.ends_with('/') || path == "." || path.ends_with("/.") {
            return Err(fail(
                StatusCode::CONFLICT,
                "not_regular_file",
                "That path is a folder or another special file, not a regular file.",
            ));
        }
    }
    Ok(())
}

fn validate_env(env: &BTreeMap<String, String>) -> Result<()> {
    if env.len() > MAX_ENV_VARS {
        return Err(bad(format!(
            "At most {MAX_ENV_VARS} env variables are allowed."
        )));
    }
    let mut total = 0usize;
    for (k, v) in env {
        let ok_key = !k.is_empty()
            && k.len() <= 256
            && k.bytes().enumerate().all(|(i, b)| {
                b.is_ascii_alphabetic() || b == b'_' || (i > 0 && b.is_ascii_digit())
            });
        if !ok_key || v.contains('\0') {
            return Err(bad("Invalid env variable."));
        }
        total = total.saturating_add(k.len() + v.len());
        if total > MAX_ENV_BYTES {
            return Err(bad("env exceeds the 64 KB limit."));
        }
    }
    Ok(())
}

async fn enter(m: &Arc<Manager>, wait_secs: Option<u64>, sleeping: &str) -> Result<OwnedVmRun> {
    let Some(run) = m.unless_draining(|| {
        m.mac.inc_vm_run();
        OwnedVmRun(Arc::clone(m))
    }) else {
        return Err(fail(StatusCode::CONFLICT, "sandbox_sleeping", sleeping));
    };
    wait_ready(m.workspaces.root(), wait_secs.unwrap_or(READY_SECS)).await?;
    Ok(run)
}

/// Checks `<root>.cloudroom-files` and `<root>/*.cloudroom-files` so commands and file ops wait
/// for an initial repository clone instead of racing with it.
async fn wait_ready(root: &Path, wait_secs: u64) -> Result<()> {
    let deadline = Instant::now() + Duration::from_secs(wait_secs.min(READY_SECS));
    loop {
        let (mut copying, mut failed) = (false, None::<String>);
        for marker in markers(root) {
            let Ok(text) = fs::read_to_string(&marker) else {
                continue;
            };
            if text.trim() == "copying" {
                let fresh = fs::metadata(&marker)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|t| SystemTime::now().duration_since(t).ok())
                    .is_some_and(|age| age < COPYING_FRESH);
                copying |= fresh;
            } else if let Some(line) = text.lines().find(|l| l.starts_with("failed"))
                && failed.is_none()
            {
                let reason = line
                    .trim_start_matches("failed")
                    .trim_start_matches(':')
                    .trim();
                failed = Some(reason.chars().take(480).collect());
            }
        }
        if !copying {
            if let Some(reason) = failed {
                return Err(fail(
                    StatusCode::CONFLICT,
                    "project_failed",
                    format!("The sandbox's project could not be set up: {reason}"),
                ));
            }
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(fail(
                StatusCode::SERVICE_UNAVAILABLE,
                "project_copying",
                "The sandbox is still copying its project. Try again in a minute.",
            ));
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

fn markers(root: &Path) -> Vec<PathBuf> {
    let mut root_marker = root.as_os_str().to_owned();
    root_marker.push(".cloudroom-files");
    let mut out = vec![PathBuf::from(root_marker)];
    if let Ok(entries) = fs::read_dir(root) {
        out.extend(entries.flatten().map(|e| e.path()).filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.ends_with(".cloudroom-files"))
        }));
    }
    out
}

async fn read_capped(mut reader: impl AsyncRead + Unpin, limit: usize) -> (Vec<u8>, bool) {
    let (mut out, mut cut, mut buf) = (Vec::new(), false, [0u8; 32 * 1024]);
    while let Ok(n) = reader.read(&mut buf).await {
        if n == 0 {
            break;
        }
        let room = limit.saturating_sub(out.len());
        cut |= n > room;
        out.extend_from_slice(&buf[..n.min(room)]);
    }
    (out, cut)
}

fn file_cmd(home: &Path, op: &str, path: &str, extra: &[String]) -> Result<Command> {
    let exe = std::env::current_exe().map_err(|_| {
        fail(
            StatusCode::BAD_GATEWAY,
            "file_failed",
            "File helper unavailable.",
        )
    })?;
    let mut cmd = Command::new(exe);
    cmd.env_clear()
        .env("HOME", home)
        .args(["--compute-file", op])
        .arg(home)
        .arg(path)
        .current_dir(home)
        .stderr(Stdio::null())
        .kill_on_drop(true);
    for arg in extra {
        cmd.arg(arg);
    }
    Ok(cmd)
}

async fn pump_sse(
    mut reader: impl AsyncRead + Unpin,
    event: &'static str,
    tx: mpsc::Sender<std::result::Result<Event, Infallible>>,
) {
    let mut buf = [0u8; 16 * 1024];
    let mut carry = Vec::new();
    while let Ok(n) = reader.read(&mut buf).await {
        if n == 0 {
            break;
        }
        carry.extend_from_slice(&buf[..n]);
        let emit_len = match std::str::from_utf8(&carry) {
            Ok(_) => carry.len(),
            Err(e) if e.error_len().is_none() => e.valid_up_to(),
            Err(_) => carry.len(),
        };
        if emit_len == 0 {
            continue;
        }
        let chunk = String::from_utf8_lossy(&carry[..emit_len]);
        let ev = Event::default()
            .event(event)
            .data(json!({ "data": chunk }).to_string());
        if tx.send(Ok(ev)).await.is_err() {
            return;
        }
        carry.drain(..emit_len);
    }
    if !carry.is_empty() {
        let ev = Event::default()
            .event(event)
            .data(json!({ "data": String::from_utf8_lossy(&carry) }).to_string());
        let _ = tx.send(Ok(ev)).await;
    }
}

async fn exec(
    State(m): State<Arc<Manager>>,
    headers: HeaderMap,
    Json(req): Json<ExecRequest>,
) -> Result<Response> {
    let wants_stream = headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.contains("text/event-stream"));
    if req.command.trim().is_empty()
        || req.command.len() > MAX_CMD_BYTES
        || req.command.contains('\0')
    {
        return Err(bad(format!(
            "Send the command as \"command\" (1–{MAX_CMD_BYTES} characters)."
        )));
    }
    if let Some(cwd) = &req.cwd
        && (cwd.is_empty() || cwd.len() > MAX_PATH_BYTES || cwd.contains(['\0', '\n', '\r']))
    {
        return Err(bad("Invalid cwd."));
    }
    if let Some(env) = &req.env {
        validate_env(env)?;
    }
    let max_timeout = if wants_stream {
        MAX_STREAM_TIMEOUT_SECS
    } else {
        MAX_TIMEOUT_SECS
    };
    let timeout_secs = req.timeout_secs.unwrap_or(60);
    if !(1..=max_timeout).contains(&timeout_secs) {
        return Err(bad(format!(
            "timeout_secs must be 1–{max_timeout} seconds."
        )));
    }

    let running = enter(
        &m,
        req.ready_wait_secs,
        "This sandbox is going to sleep, so the command did not run. Try again.",
    )
    .await?;

    let start_err = || {
        fail(
            StatusCode::BAD_GATEWAY,
            "exec_failed",
            "The sandbox could not start the command.",
        )
    };
    let exe = std::env::current_exe().map_err(|_| start_err())?;
    let (mut err_rx, err_tx) = io::pipe().map_err(|_| start_err())?;
    let raw_fd = err_tx.as_raw_fd();
    let home = &m.config.account_home;

    let mut command = Command::new(exe);
    command
        .env_clear()
        .env("PATH", "/usr/local/bin:/usr/bin:/bin")
        .env("HOME", home)
        .env("LANG", "C.UTF-8")
        .args(["--compute-exec", &raw_fd.to_string()])
        .arg(home)
        .arg(req.cwd.as_deref().unwrap_or(""))
        .arg(&req.command)
        .current_dir(home)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(env) = &req.env {
        command.envs(env);
    }
    command.as_std_mut().process_group(0);
    // Inherit only the startup-error pipe into the helper; the helper sets FD_CLOEXEC before execve(bash).
    unsafe {
        command.as_std_mut().pre_exec(move || {
            if fcntl(raw_fd, F_SETFD, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }

    let (mut child, workload) = m
        .storage
        .spawn_operator(&mut command)
        .map_err(|_| start_err())?;
    drop(err_tx);
    let mut group = KillGroup(child.id().map(|id| id as i32));
    let child_stdout = child.stdout.take().unwrap();
    let child_stderr = child.stderr.take().unwrap();

    let startup = tokio::task::spawn_blocking(move || {
        let mut msg = String::new();
        let _ = err_rx.by_ref().take(64).read_to_string(&mut msg);
        msg
    })
    .await
    .unwrap_or_default();
    if !startup.is_empty() {
        group.finish();
        let _ = child.wait().await;
        return Err(match startup.as_str() {
            "cwd" => fail(
                StatusCode::BAD_REQUEST,
                "invalid_cwd",
                "That cwd does not exist in the sandbox.",
            ),
            "cwd_denied" => fail(
                StatusCode::FORBIDDEN,
                "cwd_denied",
                "The sandbox's user can't open that cwd.",
            ),
            _ => start_err(),
        });
    }

    if wants_stream {
        let (tx, rx) = mpsc::channel::<std::result::Result<Event, Infallible>>(64);
        tokio::spawn(async move {
            let _running = running;
            let _workload = workload;
            let out_task = tokio::spawn(pump_sse(child_stdout, "stdout", tx.clone()));
            let err_task = tokio::spawn(pump_sse(child_stderr, "stderr", tx.clone()));
            let mut timed_out = false;
            let status = tokio::select! {
                _ = tx.closed() => {
                    group.finish();
                    let _ = child.wait().await;
                    return;
                }
                res = tokio::time::timeout(Duration::from_secs(timeout_secs), child.wait()) => {
                    match res {
                        Ok(s) => s.ok(),
                        Err(_) => {
                            timed_out = true;
                            group.signal(SIGTERM);
                            match tokio::time::timeout(KILL_GRACE, child.wait()).await {
                                Ok(s) => s.ok(),
                                Err(_) => {
                                    group.signal(SIGKILL);
                                    child.wait().await.ok()
                                }
                            }
                        }
                    }
                }
            };
            group.finish();
            let _ = out_task.await;
            let _ = err_task.await;
            let exit_code =
                status.and_then(|s| s.code().or_else(|| s.signal().map(|sig| 128 + sig)));
            let ev = Event::default()
                .event("exit")
                .data(json!({ "exit_code": exit_code, "timed_out": timed_out }).to_string());
            let _ = tx.send(Ok(ev)).await;
        });
        return Ok(Sse::new(ReceiverStream::new(rx))
            .keep_alive(
                KeepAlive::new()
                    .interval(Duration::from_secs(KEEPALIVE_SECS))
                    .text("keepalive"),
            )
            .into_response());
    }

    let _running = running;
    let _workload = workload;
    let stdout_task = tokio::spawn(read_capped(child_stdout, OUTPUT_BYTES));
    let stderr_task = tokio::spawn(read_capped(child_stderr, OUTPUT_BYTES));

    let mut timed_out = false;
    let status =
        match tokio::time::timeout(Duration::from_secs(timeout_secs), child.wait()).await {
            Ok(res) => res,
            Err(_) => {
                timed_out = true;
                group.signal(SIGTERM);
                match tokio::time::timeout(KILL_GRACE, child.wait()).await {
                    Ok(res) => res,
                    Err(_) => {
                        group.signal(SIGKILL);
                        child.wait().await
                    }
                }
            }
        }
        .map_err(|_| {
            fail(
                StatusCode::BAD_GATEWAY,
                "exec_failed",
                "The sandbox could not read the command status.",
            )
        })?;

    // End any background children still holding stdout/stderr open, then collect captured output.
    group.finish();
    let (out, out_cut) = stdout_task.await.unwrap_or_default();
    let (err, err_cut) = stderr_task.await.unwrap_or_default();
    let exit_code = status
        .code()
        .or_else(|| status.signal().map(|sig| 128 + sig));

    Ok(Json(json!({
        "exit_code": exit_code,
        "timed_out": timed_out,
        "stdout": String::from_utf8_lossy(&out),
        "stderr": String::from_utf8_lossy(&err),
        "stdout_truncated": out_cut,
        "stderr_truncated": err_cut,
    }))
    .into_response())
}

async fn read_file(State(m): State<Arc<Manager>>, Query(q): Query<FileQuery>) -> Result<Response> {
    validate_path(&q.path, false)?;
    // `max_bytes` omitted => 0 (unlimited streaming download); explicit `max_bytes` enforces the cap (Vercel fallback).
    let max_bytes = q.max_bytes.unwrap_or(0);
    if q.max_bytes == Some(0) {
        return Err(bad("max_bytes must be greater than 0."));
    }
    let running = enter(
        &m,
        q.ready_wait_secs,
        "This sandbox is going to sleep, so the file was not read. Try again.",
    )
    .await?;

    let read_err = || {
        fail(
            StatusCode::BAD_GATEWAY,
            "file_failed",
            "The file could not be read.",
        )
    };
    let (mut err_rx, err_tx) = io::pipe().map_err(|_| read_err())?;
    let raw_fd = err_tx.as_raw_fd();
    let mut cmd = file_cmd(
        &m.config.account_home,
        "read",
        &q.path,
        &[max_bytes.to_string(), raw_fd.to_string()],
    )?;
    cmd.stdin(Stdio::null()).stdout(Stdio::piped());
    unsafe {
        cmd.as_std_mut().pre_exec(move || {
            if fcntl(raw_fd, F_SETFD, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let (mut child, workload) = m.storage.spawn_operator(&mut cmd).map_err(|_| read_err())?;
    drop(err_tx);
    let mut stdout = child.stdout.take().unwrap();

    // Wait for helper's open/stat/limit handshake BEFORE sending HTTP 200 headers.
    let status_code = tokio::task::spawn_blocking(move || {
        let mut msg = String::new();
        let _ = err_rx.by_ref().take(16).read_to_string(&mut msg);
        msg
    })
    .await
    .unwrap_or_default();
    if status_code != "ok" {
        let _ = child.wait().await;
        return Err(match status_code.as_str() {
            "43" => fail(
                StatusCode::FORBIDDEN,
                "permission_denied",
                "The sandbox's user can't read that file.",
            ),
            "44" => fail(StatusCode::NOT_FOUND, "not_found", "File not found."),
            "45" => fail(
                StatusCode::PAYLOAD_TOO_LARGE,
                "file_too_large",
                format!(
                    "Files over {} MB can't be read through the API. Use exec to split it.",
                    (max_bytes / (1024 * 1024)).max(1)
                ),
            ),
            _ => read_err(),
        });
    }

    let (tx, rx) = mpsc::channel::<io::Result<Bytes>>(16);
    tokio::spawn(async move {
        let _running = running;
        let _workload = workload;
        let mut buf = vec![0u8; 64 * 1024];
        let mut client_gone = false;
        loop {
            match stdout.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    if tx
                        .send(Ok(Bytes::copy_from_slice(&buf[..n])))
                        .await
                        .is_err()
                    {
                        client_gone = true;
                        let _ = child.kill().await;
                        break;
                    }
                }
                Err(e) => {
                    let _ = tx.send(Err(e)).await;
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    return;
                }
            }
        }
        let ok = child.wait().await.is_ok_and(|s| s.success());
        if !client_gone && !ok {
            let _ = tx.send(Err(io::Error::other("file read failed"))).await;
        }
    });

    Ok((
        StatusCode::OK,
        [(header::CONTENT_TYPE, "application/octet-stream")],
        Body::from_stream(ReceiverStream::new(rx)),
    )
        .into_response())
}

async fn write_file(
    State(m): State<Arc<Manager>>,
    Query(q): Query<FileQuery>,
    body: Body,
) -> Result<Json<Value>> {
    validate_path(&q.path, true)?;
    let _running = enter(
        &m,
        q.ready_wait_secs,
        "This sandbox is going to sleep, so the file was not written. Try again.",
    )
    .await?;

    let write_err = || {
        fail(
            StatusCode::BAD_GATEWAY,
            "file_failed",
            "The file could not be written.",
        )
    };
    let disk_full = || {
        fail(
            StatusCode::INSUFFICIENT_STORAGE,
            "disk_full",
            "The sandbox's disk is nearly full, so the file was not written. Free space with exec first.",
        )
    };
    let (commit_rx, commit_tx) = io::pipe().map_err(|_| write_err())?;
    let raw_fd = commit_rx.as_raw_fd();
    let mut cmd = file_cmd(
        &m.config.account_home,
        "write",
        &q.path,
        &[raw_fd.to_string()],
    )?;
    cmd.stdin(Stdio::piped()).stdout(Stdio::null());
    unsafe {
        cmd.as_std_mut().pre_exec(move || {
            if fcntl(raw_fd, F_SETFD, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let (mut child, _workload) = m.storage.spawn_writer(&mut cmd).map_err(|error| {
        if error.kind() == io::ErrorKind::WouldBlock
            || error.to_string().contains("file writes are blocked")
        {
            disk_full()
        } else {
            write_err()
        }
    })?;
    drop(commit_rx);

    let mut stdin = Some(child.stdin.take().unwrap());
    let mut commit_tx = Some(commit_tx);
    let mut stream = body.into_data_stream();
    let mut bytes = 0u64;
    let mut abort_err: Option<Fail> = None;
    let mut pipe_broken = false;

    let body_done = tokio::time::timeout(FILE_IO_TIMEOUT, async {
        while let Some(chunk) = stream.next().await {
            let chunk = match chunk {
                Ok(c) => c,
                Err(_) => {
                    abort_err = Some(write_err());
                    break;
                }
            };
            bytes = bytes.saturating_add(chunk.len() as u64);
            if bytes > MAX_UPLOAD_BYTES as u64 {
                abort_err = Some(fail(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    "file_too_large",
                    format!(
                        "Files over {} MB can't be written directly. Use exec to split or fetch them.",
                        MAX_UPLOAD_BYTES / (1024 * 1024)
                    ),
                ));
                break;
            }
            if stdin.as_mut().unwrap().write_all(&chunk).await.is_err() {
                pipe_broken = true;
                break;
            }
        }
    })
    .await;

    // Close stdin first; only send "ok" on commit_pipe when the entire HTTP body completed cleanly.
    drop(stdin);
    if body_done.is_err() {
        abort_err = Some(write_err());
    }
    if abort_err.is_none()
        && !pipe_broken
        && let Some(mut tx) = commit_tx.take()
    {
        let _ = tx.write_all(b"ok");
    }
    drop(commit_tx);

    // Wait briefly so TempGuard cleans up any temp file on abort instead of getting SIGKILLed.
    let status = match tokio::time::timeout(Duration::from_secs(5), child.wait()).await {
        Ok(Ok(s)) => Some(s),
        _ => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            None
        }
    };
    if let Some(err) = abort_err {
        return Err(err);
    }
    let status = status.ok_or_else(write_err)?;

    match status.code() {
        Some(0) => Ok(Json(json!({ "path": q.path, "bytes": bytes }))),
        Some(43) => Err(fail(
            StatusCode::FORBIDDEN,
            "permission_denied",
            "The sandbox's user can't write that file.",
        )),
        Some(46) => Err(fail(
            StatusCode::CONFLICT,
            "not_regular_file",
            "That path is a folder or another special file, not a regular file.",
        )),
        Some(57) => Err(disk_full()),
        _ => Err(write_err()),
    }
}

/// Unprivileged child entrypoint for `POST /v1/exec`: changes cwd as `cloudroom-agent`, then execs `/bin/bash -lc`.
pub fn cli_exec(args: &[String]) -> i32 {
    let [fd_str, home, cwd, cmd] = args else {
        return 2;
    };
    let Ok(fd) = fd_str.parse::<i32>() else {
        return 2;
    };
    unsafe {
        let _ = fcntl(fd, F_SETFD, FD_CLOEXEC);
    }
    let mut err_pipe = unsafe { fs::File::from_raw_fd(fd) };
    if !cwd.is_empty()
        && let Err(e) = std::env::set_current_dir(Path::new(home).join(cwd))
    {
        let _ = err_pipe.write_all(if e.kind() == io::ErrorKind::PermissionDenied {
            b"cwd_denied"
        } else {
            b"cwd"
        });
        return 1;
    }
    let _ = std::process::Command::new("/bin/bash")
        .args(["-lc", cmd])
        .exec();
    let _ = err_pipe.write_all(b"exec");
    1
}

/// Unprivileged child entrypoint for `GET`/`PUT /v1/files`: reads or atomically writes raw bytes as `cloudroom-agent`.
pub fn cli_file(args: &[String]) -> i32 {
    match args {
        [op, home, path, max, fd_str] if op == "read" => {
            let (Ok(limit), Ok(fd)) = (max.parse::<u64>(), fd_str.parse::<i32>()) else {
                return 2;
            };
            unsafe {
                let _ = fcntl(fd, F_SETFD, FD_CLOEXEC);
            }
            let err_pipe = unsafe { fs::File::from_raw_fd(fd) };
            helper_read(&Path::new(home).join(path), limit, Some(err_pipe))
        }
        [op, home, path, max] if op == "read" => max.parse::<u64>().map_or(2, |limit| {
            helper_read(&Path::new(home).join(path), limit, None)
        }),
        [op, home, path, fd_str] if op == "write" => {
            let Ok(fd) = fd_str.parse::<i32>() else {
                return 2;
            };
            unsafe {
                let _ = fcntl(fd, F_SETFD, FD_CLOEXEC);
            }
            let commit_pipe = unsafe { fs::File::from_raw_fd(fd) };
            helper_write(
                &Path::new(home).join(path),
                &mut io::stdin().lock(),
                Some(commit_pipe),
            )
        }
        [op, home, path] if op == "write" => {
            helper_write(&Path::new(home).join(path), &mut io::stdin().lock(), None)
        }
        _ => 2,
    }
}

fn helper_read(target: &Path, max_bytes: u64, mut err_pipe: Option<fs::File>) -> i32 {
    let mut fail_code = |code: i32| {
        if let Some(ref mut pipe) = err_pipe {
            let _ = write!(pipe, "{code}");
        }
        code
    };
    let meta = match fs::metadata(target) {
        Ok(m) if m.is_file() => m,
        Err(e) if e.kind() == io::ErrorKind::PermissionDenied => return fail_code(43),
        _ => return fail_code(44),
    };
    if max_bytes > 0 && meta.len() > max_bytes {
        return fail_code(45);
    }
    let mut file = match fs::File::open(target) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::PermissionDenied => return fail_code(43),
        Err(e) if e.kind() == io::ErrorKind::NotFound => return fail_code(44),
        Err(_) => return fail_code(94),
    };
    // Open & size check succeeded: send explicit "ok" handshake so HTTP 200 streaming begins immediately.
    if let Some(ref mut pipe) = err_pipe
        && pipe.write_all(b"ok").is_err()
    {
        return 94;
    }
    drop(err_pipe);
    let (mut stdout, mut buf, mut total) = (io::stdout().lock(), [0u8; 64 * 1024], 0u64);
    loop {
        let n = match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => return 94,
        };
        total += n as u64;
        if max_bytes > 0 && total > max_bytes {
            return 45;
        }
        if stdout.write_all(&buf[..n]).is_err() {
            return 94;
        }
    }
    if stdout.flush().is_err() { 94 } else { 0 }
}

fn resolve_write_target(initial: &Path) -> std::result::Result<PathBuf, i32> {
    let mut cur = initial.to_path_buf();
    for _ in 0..40 {
        match fs::symlink_metadata(&cur) {
            Ok(meta) if meta.file_type().is_symlink() => {
                let link = fs::read_link(&cur).map_err(|e| {
                    if e.kind() == io::ErrorKind::PermissionDenied {
                        43
                    } else {
                        46
                    }
                })?;
                cur = if link.is_absolute() {
                    link
                } else {
                    cur.parent().unwrap_or(Path::new("/")).join(link)
                };
            }
            Ok(_) => return Ok(cur),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(cur),
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => return Err(43),
            Err(_) => return Err(46),
        }
    }
    Err(46)
}

struct TempGuard(Option<PathBuf>);
impl Drop for TempGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_file(path);
        }
    }
}

fn io_write_code(e: &io::Error, fallback: i32) -> i32 {
    match e.kind() {
        io::ErrorKind::PermissionDenied => 43,
        io::ErrorKind::StorageFull => 57,
        io::ErrorKind::AlreadyExists
        | io::ErrorKind::IsADirectory
        | io::ErrorKind::NotADirectory => 46,
        _ => fallback,
    }
}

fn helper_write(initial: &Path, input: &mut impl Read, commit_pipe: Option<fs::File>) -> i32 {
    let target = match resolve_write_target(initial) {
        Ok(p) => p,
        Err(code) => return code,
    };
    let existing_mode = match fs::metadata(&target) {
        Ok(meta) if meta.is_file() => Some(meta.permissions()),
        Ok(_) => return 46,
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) if e.kind() == io::ErrorKind::PermissionDenied => return 43,
        Err(_) => return 46,
    };
    let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) else {
        return 46;
    };
    if let Err(e) = fs::create_dir_all(parent) {
        return io_write_code(&e, 93);
    }

    let pid = std::process::id();
    let (mut temp_file, temp_path) = loop {
        let candidate = parent.join(format!(
            ".cloudroom-write-{pid}-{}",
            TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o666)
            .open(&candidate)
        {
            Ok(file) => break (file, candidate),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return io_write_code(&e, 94),
        }
    };
    let mut guard = TempGuard(Some(temp_path.clone()));

    if let Err(e) = io::copy(input, &mut temp_file) {
        return if e.kind() == io::ErrorKind::StorageFull {
            57
        } else {
            94
        };
    }
    drop(temp_file);

    if let Some(mut pipe) = commit_pipe {
        let mut ack = [0u8; 2];
        if pipe.read_exact(&mut ack).is_err() || &ack != b"ok" {
            return 94;
        }
    }

    if let Some(mode) = existing_mode
        && fs::set_permissions(&temp_path, mode).is_err()
    {
        return 94;
    }
    if let Err(e) = fs::rename(&temp_path, &target) {
        return io_write_code(&e, 94);
    }
    guard.0 = None;
    0
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn path_and_env_validation() {
        assert!(validate_path("notes.md", false).is_ok());
        assert!(validate_path("/code/app/file.txt", true).is_ok());
        for p in ["", "a\0b", "a\nb"] {
            assert!(validate_path(p, false).is_err());
        }
        for p in ["a/../b", "..", "dir/", "dir/."] {
            assert!(validate_path(p, true).is_err());
        }
        assert!(validate_path("a/../b", false).is_ok());

        let mut env = BTreeMap::from([("NODE_ENV".into(), "test".into())]);
        assert!(validate_env(&env).is_ok());
        env.insert("1BAD".into(), "x".into());
        assert!(validate_env(&env).is_err());
        assert!(validate_env(&BTreeMap::from([("OK".into(), "a\0b".into())])).is_err());
    }

    #[test]
    fn file_helpers_check_symlinks_and_limits() {
        let dir = std::env::temp_dir().join(format!("cloudroom-compute-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("script.sh");
        fs::write(&file, b"old").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o751)).unwrap();

        let link = dir.join("link.sh");
        std::os::unix::fs::symlink("script.sh", &link).unwrap();
        assert_eq!(resolve_write_target(&link).unwrap(), file);
        assert_eq!(helper_read(&dir, 1024, None), 44);
        assert_eq!(helper_read(&dir.join("missing"), 1024, None), 44);
        assert_eq!(helper_read(&file, 2, None), 45);
        assert_eq!(helper_read(&file, 10, None), 0);
        assert_eq!(helper_read(&file, 0, None), 0);

        // Verify err_pipe handshake emits status code on failure and stays empty on success.
        let pipe_file = |tx: io::PipeWriter| fs::File::from(std::os::fd::OwnedFd::from(tx));
        let (mut rx, tx) = io::pipe().unwrap();
        assert_eq!(
            helper_read(&dir.join("missing"), 0, Some(pipe_file(tx))),
            44
        );
        let mut msg = String::new();
        rx.read_to_string(&mut msg).unwrap();
        assert_eq!(msg, "44");

        let (mut rx, tx) = io::pipe().unwrap();
        assert_eq!(helper_read(&file, 2, Some(pipe_file(tx))), 45);
        let mut msg = String::new();
        rx.read_to_string(&mut msg).unwrap();
        assert_eq!(msg, "45");

        let (mut rx, tx) = io::pipe().unwrap();
        assert_eq!(helper_read(&file, 0, Some(pipe_file(tx))), 0);
        let mut msg = String::new();
        rx.read_to_string(&mut msg).unwrap();
        assert_eq!(msg, "ok");

        // Verify helper_write never commits partial data and removes temp files when commit_pipe closes without "ok".
        let rx_file = |rx: io::PipeReader| fs::File::from(std::os::fd::OwnedFd::from(rx));
        let (crx, ctx) = io::pipe().unwrap();
        drop(ctx);
        assert_eq!(
            helper_write(&file, &mut io::Cursor::new(b"partial"), Some(rx_file(crx))),
            94
        );
        assert_eq!(fs::read(&file).unwrap(), b"old");
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with(".cloudroom-write-")
            })
            .collect();
        assert!(leftovers.is_empty(), "aborted upload leaked temp files");

        // Verify helper_write commits atomically and preserves permissions once "ok" arrives.
        let (crx, mut ctx) = io::pipe().unwrap();
        ctx.write_all(b"ok").unwrap();
        drop(ctx);
        assert_eq!(
            helper_write(&file, &mut io::Cursor::new(b"updated"), Some(rx_file(crx))),
            0
        );
        assert_eq!(fs::read(&file).unwrap(), b"updated");
        assert_eq!(
            fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o751
        );

        fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn pump_sse_preserves_multibyte_utf8_across_reads() {
        let (mut w, r) = tokio::io::duplex(64);
        let (tx, rx) = mpsc::channel(8);
        let task = tokio::spawn(pump_sse(r, "stdout", tx));
        // Split a 4-byte emoji ("🚀" = F0 9F 9A 80) across two writes.
        let rocket = "hi 🚀!".as_bytes();
        w.write_all(&rocket[..5]).await.unwrap();
        tokio::task::yield_now().await;
        w.write_all(&rocket[5..]).await.unwrap();
        drop(w);
        task.await.unwrap();

        let body = Sse::new(ReceiverStream::new(rx))
            .into_response()
            .into_body();
        let raw = axum::body::to_bytes(body, 4096).await.unwrap();
        let text = String::from_utf8(raw.to_vec()).unwrap();
        assert!(
            text.contains("event: stdout"),
            "expected stdout SSE event: {text}"
        );
        assert!(
            text.contains("🚀"),
            "expected intact emoji across chunk boundary: {text}"
        );
        assert!(
            !text.contains('\u{fffd}'),
            "unexpected UTF-8 replacement char: {text}"
        );
    }

    #[tokio::test]
    async fn wait_ready_handles_copying_and_failed_markers() {
        let dir = std::env::temp_dir().join(format!("cloudroom-ready-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        assert!(wait_ready(&dir, 0).await.is_ok());

        let marker = dir.join("repo.cloudroom-files");
        fs::write(&marker, "copying").unwrap();
        assert_eq!(wait_ready(&dir, 0).await.unwrap_err().1, "project_copying");

        fs::write(&marker, "failed: auth rejected").unwrap();
        let err = wait_ready(&dir, 0).await.unwrap_err();
        assert_eq!(err.1, "project_failed");
        assert!(err.2.contains("auth rejected"));

        fs::write(&marker, "ready").unwrap();
        assert!(wait_ready(&dir, 0).await.is_ok());
        fs::remove_dir_all(&dir).unwrap();
    }
}
