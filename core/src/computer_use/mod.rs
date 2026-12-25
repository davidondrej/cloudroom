//! `room-cli computer-use`: desktop apps on a virtual Linux screen in a Cloud sandbox.
//! The sandbox image installs Xvfb, AT-SPI and a pinned Cua Driver (web/computer-use.sh).
//! Everything here runs as the agent and starts lazily on the first call. The sandbox is the
//! boundary, so apps need no per-app approval here (docs/scopes/computer-use.md).

use crate::observability::Signal;
use crate::preview::Peer;
use crate::session::{
    Manager,
    thread::{Failure, agent, caller, fail},
};
use axum::{
    Json, Router,
    extract::{ConnectInfo, State},
    http::StatusCode,
    routing::post,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const SKILL: &str = include_str!("SKILL.md");

const DRIVER: &str = "/usr/local/lib/cloudroom/cua-driver/cua-driver";
const DISPLAY: &str = ":99";
const X_SOCKET: &str = "/tmp/.X11-unix/X99";
const X_LOCK: &str = "/tmp/.X99-lock";
const STATE: &str = "/tmp/cloudroom-computer-use";
// Cua Driver colors a session ending in "-8" with its lime palette slot, our brand color.
const SESSION: &str = "cloudroom-8";
// The GUI's SESSION_TOOLS (driver.ts): tools that act on or read this thread's screenshots, apps, cursor or
// recording. One label keeps screenshots valid across calls, for zoom and parse_visual_regions too (#3799).
const SESSION_TOOLS: &[&str] = &[
    "bring_to_front",
    "browser_click",
    "browser_dialog",
    "browser_download",
    "browser_motion_policy",
    "browser_navigate",
    "browser_pointer",
    "browser_prepare",
    "browser_select",
    "browser_set_input_files",
    "browser_type",
    "click",
    "clipboard_read",
    "clipboard_write",
    "double_click",
    "drag",
    "end_session",
    "get_agent_cursor_state",
    "get_browser_state",
    "get_cursor_position",
    "get_desktop_state",
    "get_guide",
    "get_recording_state",
    "get_screen_size",
    "get_session",
    "get_window_state",
    "hotkey",
    "invoke_menu",
    "kill_app",
    "launch_app",
    "mouse_button_down",
    "mouse_button_up",
    "mouse_drag",
    "move_cursor",
    "page",
    "parallel_mouse_drag",
    "parse_visual_regions",
    "press_key",
    "right_click",
    "run_script",
    "run_steps",
    "scroll",
    "set_agent_cursor_badge",
    "set_agent_cursor_enabled",
    "set_agent_cursor_motion",
    "set_agent_cursor_theme",
    "set_value",
    "set_window_frame",
    "start_recording",
    "start_session",
    "stop_recording",
    "type_text",
    "verify_state",
    "zoom",
];
const BLOCKED_TOOLS: &[&str] = &["set_config", "install_extension", "check_for_update"];
const USAGE: &str = "Usage: room-cli computer-use status | start | launch <command> [args...] | tools [<tool>] | call <tool> ['<json-args>']";

type Error = Box<dyn std::error::Error>;

fn bus() -> String {
    format!("unix:path={STATE}/bus")
}

fn desktop_env(command: &mut Command) -> &mut Command {
    // Mesa's software GPU starts a thread per reported CPU, so one animated page could fill the whole box.
    // An agent's own value wins, for a heavy 3D render.
    if std::env::var_os("LP_NUM_THREADS").is_none() {
        command.env("LP_NUM_THREADS", "2");
    }
    command
        // The screen, its helpers and launched apps never keep the sandbox awake (runtime/linux.rs `desktop`).
        .env(crate::runtime::linux::DESKTOP_MARKER, "1")
        .env("DISPLAY", DISPLAY)
        .env("DBUS_SESSION_BUS_ADDRESS", bus())
        .env("CUA_DRIVER_RS_TELEMETRY_ENABLED", "false")
        .env("CUA_DRIVER_RS_UPDATE_CHECK", "false")
        .env("QT_ACCESSIBILITY", "1")
        .env("ACCESSIBILITY_ENABLED", "1")
        .env_remove("NO_AT_BRIDGE")
}

fn detach(program: &str, args: &[&str], log: &str) -> Result<Child, Error> {
    let log = std::fs::File::create(format!("{STATE}/{log}.log"))?;
    let child = desktop_env(&mut Command::new(program))
        .args(args)
        .stdin(Stdio::null())
        .stdout(log.try_clone()?)
        .stderr(log)
        .process_group(0)
        .spawn()
        .map_err(|error| format!("could not start {program}: {error}"))?;
    Ok(child)
}

/// Waits up to 10 s for `ready`, and fails at once when `child` exits first. The error names the cause: the exit
/// status, or that it still runs, and the last lines of its own log (#2021).
fn wait_for(
    what: &str,
    mut child: Child,
    log: &str,
    ready: impl Fn() -> bool,
) -> Result<(), Error> {
    let start = Instant::now();
    // Readiness comes first, so a machine that stalls past the deadline still gets one last look.
    let cause = loop {
        if ready() {
            return Ok(());
        }
        if let Some(status) = child.try_wait()? {
            break format!("exited ({status}) before it was ready");
        }
        if start.elapsed() >= Duration::from_secs(10) {
            break format!("still isn't ready after 10 s (pid {})", child.id());
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    let path = format!("{STATE}/{log}.log");
    Err(format!("{what} {cause}. Last lines of {path}:\n{}", tail(&path)).into())
}

/// The end of a log: its last 5 lines within 1000 bytes, without color codes or other control characters.
fn tail(path: &str) -> String {
    let mut bytes = Vec::new();
    if let Ok(mut file) = std::fs::File::open(path) {
        // A shorter file fails this seek and is read from the start.
        let _ = file.seek(SeekFrom::End(-1000));
        let _ = file.read_to_end(&mut bytes);
    }
    let (mut text, mut escape) = (String::new(), false);
    for c in String::from_utf8_lossy(&bytes).chars() {
        if escape {
            escape = !c.is_ascii_alphabetic();
        } else if c == '\x1b' {
            escape = true;
        } else if c == '\n' || !c.is_control() {
            text.push(c);
        }
    }
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    let text = lines[lines.len().saturating_sub(5)..].join("\n");
    if text.is_empty() {
        "(empty)".into()
    } else {
        text
    }
}

/// Whether a server holds `path`, without ever blocking (#3226): `Some(true)` when it accepted, `Some(false)` when its
/// accept queue is full (busy but live, never replaced), `None` when nothing listens there.
#[cfg(target_os = "linux")]
fn probe(path: &str) -> Option<bool> {
    use std::os::fd::{FromRawFd, OwnedFd};
    unsafe extern "C" {
        fn socket(domain: i32, kind: i32, protocol: i32) -> i32;
        fn connect(fd: i32, address: *const u8, length: u32) -> i32;
    }
    // AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, and a sockaddr_un: a 2-byte family, then the path.
    let (path, mut address) = (path.as_bytes(), [0u8; 110]);
    if path.len() >= 108 {
        return None;
    }
    address[..2].copy_from_slice(&1u16.to_ne_bytes());
    address[2..2 + path.len()].copy_from_slice(path);
    let fd = unsafe { socket(1, 1 | 0o4000 | 0o2000000, 0) };
    if fd < 0 {
        return None;
    }
    let _close = unsafe { OwnedFd::from_raw_fd(fd) };
    if unsafe { connect(fd, address.as_ptr(), address.len() as u32) } == 0 {
        return Some(true);
    }
    // EAGAIN or EINPROGRESS.
    let code = std::io::Error::last_os_error().raw_os_error();
    matches!(code, Some(11 | 115)).then_some(false)
}
#[cfg(not(target_os = "linux"))]
fn probe(path: &str) -> Option<bool> {
    std::os::unix::net::UnixStream::connect(path)
        .ok()
        .map(|_| true)
}

fn listening(path: &str) -> bool {
    probe(path).is_some()
}

/// Whether `pid_file` names a live process started as `program`. A resume keeps /tmp but not processes, so a saved
/// PID can belong to another process by then; a zombie's command line is empty.
fn alive(pid_file: &str, program: &str) -> bool {
    std::fs::read_to_string(pid_file)
        .ok()
        .and_then(|pid| pid.trim().parse::<u32>().ok())
        .and_then(|pid| std::fs::read(format!("/proc/{pid}/cmdline")).ok())
        .is_some_and(|cmdline| cmdline.split(|&byte| byte == 0).next() == Some(program.as_bytes()))
}

/// Starts the virtual screen, the accessibility bus and the driver, once. Returns the driver's socket, and false when
/// its accept queue is full.
fn ensure_desktop() -> Result<(String, bool), Error> {
    if !Path::new(DRIVER).exists() {
        return Err("Computer use is not installed on this machine (no Cua Driver).".into());
    }
    std::fs::create_dir_all(STATE)?;
    std::fs::set_permissions(STATE, std::os::unix::fs::PermissionsExt::from_mode(0o700))?;
    // One command at a time: a second one waits here, then finds everything running.
    let lock = std::fs::File::create(format!("{STATE}/desktop.lock"))?;
    lock.lock()?;
    if !listening(X_SOCKET) {
        // Xvfb won't start while its old lock names a live process.
        if !alive(X_LOCK, "Xvfb") {
            let _ = std::fs::remove_file(X_LOCK);
            let _ = std::fs::remove_file(X_SOCKET);
        }
        let screen = detach(
            "Xvfb",
            &[DISPLAY, "-screen", "0", "1440x900x24", "-nolisten", "tcp"],
            "xvfb",
        )?;
        wait_for("The virtual screen (Xvfb)", screen, "xvfb", || {
            listening(X_SOCKET)
        })?;
    }
    let bus_socket = format!("{STATE}/bus");
    if !listening(&bus_socket) {
        let address = bus();
        let daemon = detach(
            "dbus-daemon",
            &[
                "--session",
                "--nofork",
                "--nopidfile",
                &format!("--address={address}"),
            ],
            "dbus",
        )?;
        wait_for("The session bus", daemon, "dbus", || listening(&bus_socket))?;
    }
    // A window manager gives windows focus, so keyboard input reaches them (web/computer-use.sh installs it).
    let wm = format!("{STATE}/wm.pid");
    if Path::new("/usr/bin/openbox").exists() && !alive(&wm, "openbox") {
        std::fs::write(&wm, detach("openbox", &[], "wm")?.id().to_string())?;
    }
    let atspi = format!("{STATE}/atspi.pid");
    let launcher = "/usr/libexec/at-spi-bus-launcher";
    if !alive(&atspi, launcher) {
        let pid = detach(launcher, &["--launch-immediately"], "atspi")?.id();
        std::fs::write(&atspi, pid.to_string())?;
    }
    let socket = format!("{STATE}/driver.sock");
    let pid_file = format!("{STATE}/driver.pid");
    let start = Instant::now();
    loop {
        if let Some(ready) = probe(&socket) {
            return Ok((socket, ready));
        }
        // An earlier command's driver can still be starting. It holds the socket's lock, so a second one would refuse
        // to start (#3226): wait for it instead, until 30 s after its launch, and keep its log.
        if !alive(&pid_file, DRIVER) {
            break;
        }
        let age = std::fs::metadata(&pid_file)?.modified()?.elapsed();
        if age.unwrap_or_default().max(start.elapsed()) >= Duration::from_secs(30) {
            let (pid, log) = (std::fs::read_to_string(&pid_file)?, "driver.log");
            let (pid, tail) = (pid.trim(), tail(&format!("{STATE}/{log}")));
            return Err(format!("Cua Driver still isn't ready 30 s after it started (pid {pid}). Last lines of {STATE}/{log}:\n{tail}").into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = std::fs::remove_file(&socket);
    let driver = detach(DRIVER, &["serve", "--socket", &socket], "driver")?;
    std::fs::write(&pid_file, driver.id().to_string())?;
    wait_for("Cua Driver", driver, "driver", || listening(&socket))?;
    Ok((socket, true))
}

/// One `room-cli computer-use call`, for product diagnostics. Never screen content or typed text.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Event {
    tool: String,
    app: Option<String>,
    outcome: String,
    effect: Option<String>,
    ms: u64,
    // run_steps only: how many steps it had, the one it stopped at (from 0), and whether its action or its check failed.
    steps: Option<u32>,
    failed_step: Option<u32>,
    phase: Option<String>,
}

/// Served on the agent-only socket that `room-cli mac` also uses.
pub(crate) fn agent_routes() -> Router<Arc<Manager>> {
    Router::new()
        .route("/computer-use/event", post(event))
        .route("/computer-use/resume", post(resume))
}

/// Resumes the shared browser Core paused while idle, so the idle sleeper knows (#610).
async fn resume(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
) -> Result<Json<Value>, Failure> {
    agent(&m, peer, "computer-use")?;
    let session = caller(&m, peer, "computer-use").ok();
    m.resume_browser(session.as_deref());
    Ok(Json(json!({"resumed":true})))
}

async fn event(
    State(m): State<Arc<Manager>>,
    ConnectInfo(peer): ConnectInfo<Peer>,
    Json(input): Json<Event>,
) -> Result<Json<Value>, Failure> {
    let session_id = caller(&m, peer, "computer-use")?;
    let short = |value: String| value.chars().take(120).collect::<String>();
    if input.tool.is_empty() || input.outcome.is_empty() {
        return Err(fail(StatusCode::CONFLICT, "tool and outcome are required"));
    }
    m.observability.record(Signal::ComputerUse {
        session_id,
        tool: short(input.tool),
        app: input.app.map(short),
        outcome: short(input.outcome),
        effect: input.effect.map(short),
        duration_ms: input.ms,
        steps: input.steps,
        failed_step: input.failed_step,
        phase: input.phase.map(short),
    });
    Ok(Json(json!({"recorded":true})))
}

/// The app a call targets: the process name for a pid, or the name `launch_app` got.
fn target(args: &serde_json::Map<String, Value>) -> Option<String> {
    if let Some(pid) = args.get("pid").and_then(Value::as_u64) {
        return std::fs::read_to_string(format!("/proc/{pid}/comm"))
            .ok()
            .map(|name| name.trim().to_owned());
    }
    args.get("bundle_id")
        .or(args.get("name"))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

/// Reports one call without ever failing or slowing the command noticeably.
async fn report(tool: &str, app: Option<String>, stdout: &[u8], code: i32, started: Instant) {
    let parsed: Value = serde_json::from_slice(stdout).unwrap_or(Value::Null);
    let field = |key: &str| parsed.get(key).and_then(Value::as_str).map(str::to_owned);
    // A working call can carry a code too, like bring_to_front's. A failed run_steps is named by the step it stopped at.
    let last = parsed["steps"].as_array().and_then(|steps| steps.last());
    let outcome = match code {
        0 => "ok".into(),
        _ => field("error")
            .or(field("code"))
            .or_else(|| last?["code"].as_str().map(str::to_owned))
            .unwrap_or_else(|| "error".into()),
    };
    let body = json!({"tool":tool,"app":app,"outcome":outcome,"effect":field("effect"),"ms":started.elapsed().as_millis() as u64,
        "steps":last.and(parsed.get("total")),"failed_step":last.and(parsed.get("failed_step")),"phase":last.map(|step| &step["phase"])});
    let send = crate::mac::request(
        crate::mac::SOCKET,
        "POST",
        "/computer-use/event",
        Some(body),
    );
    let _ = tokio::time::timeout(Duration::from_secs(2), send).await;
}

async fn call(tool: &str, json: Option<&String>) -> Result<i32, Error> {
    let started = Instant::now();
    if BLOCKED_TOOLS.contains(&tool) {
        return Err(
            format!("{tool} changes Cua Driver itself and is not available to agents.").into(),
        );
    }
    let mut args: serde_json::Map<String, serde_json::Value> = match json {
        Some(text) => serde_json::from_str(text)
            .map_err(|_| "Tool arguments must be one JSON object, e.g. '{\"pid\":123}'.")?,
        None => serde_json::Map::new(),
    };
    if tool == "run_steps" && too_many_zooms(&args) {
        return Err("run_steps can end with at most 7 zoom steps: one reply carries at most 8 images, and the end read can take one. Zoom the rest in another call.".into());
    }
    if SESSION_TOOLS.contains(&tool) && !args.contains_key("session") {
        args.insert("session".into(), SESSION.into());
    }
    // The window read this call makes: its own, or the end read of run_steps.
    let steps = tool == "run_steps";
    let read = match tool {
        "get_window_state" | "get_desktop_state" => Some(&mut args),
        // It always ends with one, so agents need no separate look.
        "run_steps" => {
            if !args.get("observe").is_some_and(Value::is_object) {
                args.insert("observe".into(), json!({}));
            }
            args.get_mut("observe").and_then(Value::as_object_mut)
        }
        _ => None,
    };
    let mut wants_shot = false;
    if let Some(read) = read {
        if steps {
            // It diffs against a read made between its own steps, which the agent never saw. null reads in full.
            read.insert("since".into(), Value::Null);
        } else if read
            .get("query")
            .and_then(Value::as_str)
            .is_some_and(|q| !q.is_empty())
        {
            // Cua calls a filtered diff "no change" when rows only shift index (#910, still so in 0.84.1).
            read.remove("since");
        }
        wants_shot = read
            .get("include_screenshot")
            .and_then(Value::as_bool)
            .unwrap_or(!steps);
        if wants_shot && !read.contains_key("screenshot_out_file") {
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)?
                .as_millis();
            std::fs::create_dir_all(format!("{STATE}/shots"))?;
            read.insert(
                "screenshot_out_file".into(),
                format!("{STATE}/shots/{tool}-{stamp}.png").into(),
            );
        }
    }
    let app = target(&args);
    // A driver whose queue stays full, or a client that hangs, fails retryably instead of blocking (#3226).
    let busy = |why: &str| format!("Cua Driver is busy: {why}. Try again in a few seconds.");
    let failure = match ensure_desktop() {
        Ok((socket, true)) => Ok(socket),
        Ok((_, false)) => Err(("driver_busy", busy("its queue of calls is full").into())),
        Err(error) => Err(("desktop_unavailable", error)),
    };
    let socket = match failure {
        Ok(socket) => socket,
        Err((code, error)) => {
            let failure = json!({ "error": code }).to_string();
            report(tool, app, failure.as_bytes(), 1, started).await;
            return Err(error);
        }
    };
    let Some(output) = run(&socket, tool, &args, Stdio::inherit()).await? else {
        let failure = json!({"error":"driver_busy"}).to_string();
        report(tool, app, failure.as_bytes(), 1, started).await;
        return Err(busy("no answer within 10 minutes").into());
    };
    let code = output.status.code().unwrap_or(1);
    let (mut stdout, mut exit) = (output.stdout.clone(), code);
    // X11 can't capture a hidden, minimized, off-screen or resizing window (#833). Keep its tree and say how to fix it.
    if tool == "get_window_state" && wants_shot && code != 0 && x11_match(&stdout) {
        args.insert("include_screenshot".into(), false.into());
        args.remove("screenshot_out_file");
        // A failed retry's own error is dropped: the first one is what the caller sees.
        if let Ok(Some(retry)) = run(&socket, tool, &args, Stdio::piped()).await
            && retry.status.success()
            && let Ok(Value::Object(mut state)) = serde_json::from_slice(&retry.stdout)
        {
            state.insert("screenshot_error".into(), SCREENSHOT_ERROR.into());
            stdout = serde_json::to_vec_pretty(&state)?;
            stdout.push(b'\n');
            exit = 0;
        }
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis();
    let stdout = save_shots(stdout, &format!("{tool}-{stamp}-{}", std::process::id()))?;
    let stdout = steps_reply(&stdout).map_or(stdout, String::into_bytes);
    std::io::Write::write_all(&mut std::io::stdout(), &stdout)?;
    // Diagnostics still see the failed capture.
    report(tool, app, &output.stdout, code, started).await;
    Ok(exit)
}

/// A run_steps reply as text: each step, then the window after the last one, like the GUI's stepsReply (steps.ts). From
/// JSON, agents cut the window away and looked again. Cua's own --text cuts the window when a step fails.
fn steps_reply(stdout: &[u8]) -> Option<String> {
    let reply: Value = serde_json::from_slice(stdout).ok()?;
    let steps = reply["steps"].as_array()?;
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let mut lines = Vec::new();
    for step in steps {
        // By the phase it stopped in. Any other phase comes before its action.
        let result = match (step["ok"] == true, step["phase"].as_str()) {
            (true, _) => "ok",
            (_, Some("action")) => "FAILED (it may still have acted)",
            (_, Some("expect")) => "CHECK FAILED (the step itself ran)",
            _ => "DID NOT RUN",
        };
        let number = step["index"].as_u64()? + 1;
        lines.push(format!(
            "{number}. {} {result}: {}",
            text(&step["tool"]),
            text(&step["message"])
        ));
    }
    let left = reply["total"].as_u64()?.saturating_sub(steps.len() as u64);
    if left > 0 {
        lines.push(format!("{left} more not run"));
    }
    let window = &reply["observation"]["state"];
    if window.is_object() {
        lines.push(format!(
            "window_id={} pid={} title={}. element_token for row [N] = {}:N",
            window["window_id"],
            window["pid"],
            window["window_title"],
            text(&window["snapshot_id"])
        ));
        // Like Local, prefer the last inline image (a trailing zoom) over the full window saved by Cua.
        if let Some(file) = reply["screenshot_file"]
            .as_str()
            .or(window["screenshot_file_path"].as_str())
        {
            lines.push(format!("screenshot_file: {file}"));
        }
        lines.push(text(&window["tree_markdown"]));
    } else {
        lines.push(format!(
            "No window to read: {}",
            text(&reply["observation"]["message"])
        ));
    }
    Some(lines.join("\n") + "\n")
}

/// zoom answers with its image inline (`screenshot_png_b64`), which an agent can't view. Saves it next to the window
/// screenshots and answers its path instead, as Local threads get (#3799).
fn save_shots(stdout: Vec<u8>, id: &str) -> std::io::Result<Vec<u8>> {
    let Ok(mut value) = serde_json::from_slice::<Value>(&stdout) else {
        return Ok(stdout);
    };
    let mut count = 0;
    crate::mac::shots_to_files(&mut value, &format!("{STATE}/shots"), id, &mut count)?;
    if count == 0 {
        return Ok(stdout);
    }
    let mut saved = serde_json::to_vec_pretty(&value)?;
    saved.push(b'\n');
    Ok(saved)
}

/// Runs one `cua-driver call`. `None` when it doesn't answer within 10 minutes, well above the driver's longest own
/// budget (120 s for an accessibility walk); then it and the copy of itself it forks are stopped (#3226).
async fn run(
    socket: &str,
    tool: &str,
    args: &serde_json::Map<String, Value>,
    stderr: Stdio,
) -> std::io::Result<Option<std::process::Output>> {
    let mut command = Command::new(DRIVER);
    desktop_env(&mut command)
        .args([
            "call",
            "--socket",
            socket,
            tool,
            &Value::Object(args.clone()).to_string(),
        ])
        .stderr(stderr);
    let client = tokio::process::Command::from(command)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()?;
    let pid = client.id();
    // Pinned here, so the client still runs in the expiry branch below.
    let mut wait = std::pin::pin!(client.wait_with_output());
    let Ok(output) = tokio::time::timeout(Duration::from_secs(600), &mut wait).await else {
        // Stop the forked copy while its parent is still known, then the client.
        if let Some(pid) = pid.filter(|&pid| pid > 1) {
            let copy = format!("PPid:\t{pid}\n");
            for entry in std::fs::read_dir("/proc").into_iter().flatten().flatten() {
                let status = std::fs::read_to_string(entry.path().join("status"));
                if status.is_ok_and(|status| status.contains(&copy))
                    && let Some(id) = entry.file_name().to_str().and_then(|id| id.parse().ok())
                {
                    crate::runtime::linux::terminate(id);
                }
            }
            crate::runtime::linux::terminate(pid);
        }
        return Ok(None);
    };
    output.map(Some)
}

/// Whether every capture backend failed on X11's GetImage Match error, which a hidden, minimized, off-screen or
/// resizing window causes. Other capture failures, such as an unsupported pixel format, keep the driver's error.
fn x11_match(stdout: &[u8]) -> bool {
    let text = String::from_utf8_lossy(stdout);
    text.contains("window capture backends failed")
        && text.contains("GetImage")
        && (text.contains("error_kind: Match") || text.contains("X11 Match"))
}

const SCREENSHOT_ERROR: &str = "Screenshot failed: the window was hidden, minimized, off-screen or changing size. Call \
get_window_state again; if it keeps failing, show it or move it on screen with set_window_frame, or restore it with \
bring_to_front.";

/// Core pauses the shared browser while nothing uses it (#610). Every command, and browser-harness before each run,
/// resumes it through Core, which holds it outside a turn; directly when Core doesn't answer within 2 s (an older or
/// stuck Core), so no command ever waits on it.
async fn resume_browser(socket: &str) {
    let resume = crate::mac::request(socket, "POST", "/computer-use/resume", None);
    if !matches!(
        tokio::time::timeout(Duration::from_secs(2), resume).await,
        Ok(Ok(_))
    ) {
        crate::runtime::linux::pause_browser(false, None);
    }
}

pub async fn cli(args: &[String]) -> Result<i32, Error> {
    resume_browser(crate::mac::SOCKET).await;
    match args.first().map(String::as_str) {
        Some("status") => {
            let installed = Path::new(DRIVER).exists();
            let running = listening(&format!("{STATE}/driver.sock"));
            println!(
                "{}",
                serde_json::json!({ "installed": installed, "running": running, "display": DISPLAY, "screenshots": format!("{STATE}/shots") })
            );
            Ok(0)
        }
        Some("start") => {
            let (socket, _) = ensure_desktop()?;
            // A running driver keeps an ended label, and only start_session revives it (#1597). Idempotent; on
            // failure or after 5 s (a wedged driver), `start` still succeeds as before. No pipes, so a forked copy
            // of `cua-driver call` can't hold `start` open; the unreaped child's PID is safe to kill.
            let session = json!({ "session": SESSION }).to_string();
            let child = desktop_env(&mut Command::new(DRIVER))
                .args(["call", "--socket", &socket, "start_session", &session])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn();
            if let Ok(mut child) = child {
                let started = Instant::now();
                let status = loop {
                    match child.try_wait() {
                        Ok(None) if started.elapsed() < Duration::from_secs(5) => {
                            std::thread::sleep(Duration::from_millis(20))
                        }
                        Ok(None) => {
                            let _ = child.kill();
                            let _ = child.wait();
                            break None;
                        }
                        Ok(Some(status)) => break Some(status),
                        Err(_) => break None,
                    }
                };
                if !status.is_some_and(|status| status.success()) {
                    let note =
                        b"Could not revive the computer-use session; calls may say it has ended.\n";
                    let _ = std::io::Write::write_all(&mut std::io::stderr(), note);
                }
            }
            println!(
                "{}",
                serde_json::json!({ "running": true, "display": DISPLAY })
            );
            Ok(0)
        }
        Some("launch") => {
            let program = args.get(1).ok_or(USAGE)?;
            ensure_desktop()?;
            let rest: Vec<&str> = args[2..].iter().map(String::as_str).collect();
            let pid = detach(program, &rest, "launch")?.id();
            println!("{}", serde_json::json!({ "pid": pid, "display": DISPLAY }));
            Ok(0)
        }
        Some("tools") => {
            let mut command = Command::new(DRIVER);
            match args.get(1) {
                Some(tool) => command.args(["describe", tool]),
                None => command.arg("list-tools"),
            };
            Ok(desktop_env(&mut command).status()?.code().unwrap_or(1))
        }
        Some("call") => call(args.get(1).ok_or(USAGE)?, args.get(2)).await,
        // This screen needs no setup. The browser setup hint comes from the user's computer, so it runs there (#3183).
        Some("setup") => Ok(crate::mac::cli(&[&["computer-use".to_owned()], args].concat()).await?),
        _ => Err(USAGE.into()),
    }
}

/// The read tool a run_steps step only reads with, like Cua's `read_step` in batch_tools.rs.
fn read_step(step: &Value) -> Option<&str> {
    let object = step.as_object()?;
    if object.contains_key("wait_for") || object.contains_key("expect") {
        return None;
    }
    let name = match object.get("tool") {
        Some(tool) => tool.as_str()?,
        None => {
            let step_keys = ["args", "wait_for", "expect", "timeout_ms"];
            let mut keys = object
                .keys()
                .filter(|key| !step_keys.contains(&key.as_str()));
            let key = keys.next()?;
            if keys.next().is_some() {
                return None;
            }
            key.as_str()
        }
    };
    const READS: [&str; 6] = [
        "get_window_state",
        "get_desktop_state",
        "get_browser_state",
        "list_windows",
        "verify_state",
        "zoom",
    ];
    if READS.contains(&name) {
        Some(name)
    } else {
        name.to_ascii_lowercase()
            .contains("screenshot")
            .then_some("screenshot")
    }
}

/// Each zoom a run_steps call ends with sends its image inline, after the steps acted. Cua sends at most 8 images in
/// one reply (ring.rs SLOTS) and fails the whole reply past that; the end read can take one slot. Local's
/// `tooManyZooms` in steps.ts refuses the same.
fn too_many_zooms(args: &serde_json::Map<String, Value>) -> bool {
    let Some(mut steps) = args
        .get("steps")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
    else {
        return false;
    };
    let mut zooms = 0;
    while let [rest @ .., last] = steps {
        if !rest.iter().any(|step| read_step(step).is_none()) {
            break;
        }
        match read_step(last) {
            Some("zoom") => zooms += 1,
            Some(_) => {}
            None => break,
        }
        steps = rest;
    }
    zooms > 7
}

#[cfg(test)]
mod tests {
    #[test]
    fn refuses_more_zooms_than_one_reply_carries() {
        use serde_json::json;
        let call = |zooms: usize| {
            let mut steps = vec![json!({"type_text": {"text": "a"}})];
            steps.extend((0..zooms).map(|_| json!({"tool": "zoom", "args": {"x1": 0}})));
            steps.push(json!({"list_windows": {}}));
            json!({ "steps": steps }).as_object().unwrap().clone()
        };
        assert!(!super::too_many_zooms(&call(7)));
        assert!(super::too_many_zooms(&call(8)));
        // Zooms between actions are skipped, and a call of reads alone is Cua's to refuse.
        let skipped = json!({"steps": [{"zoom": {}}, {"zoom": {}}, {"zoom": {}}, {"zoom": {}}, {"zoom": {}}, {"zoom": {}}, {"zoom": {}}, {"zoom": {}}, {"click": {}}]});
        assert!(!super::too_many_zooms(skipped.as_object().unwrap()));
        let reads = json!({"steps": (0..9).map(|_| json!({"zoom": {}})).collect::<Vec<_>>()});
        assert!(!super::too_many_zooms(reads.as_object().unwrap()));
    }

    #[test]
    fn retries_only_on_x11_match() {
        let shm = "Capture error: window screenshot failed for window 8388610: all Linux window capture backends failed\n- XGetImage: get_image reply: X11 error X11Error { error_kind: Match, error_code: 8, request_name: Some(\"GetImage\") }";
        assert!(super::x11_match(shm.as_bytes()));
        let format = "Capture error: all Linux window capture backends failed\n- XGetImage: unsupported pixel format depth 30";
        assert!(!super::x11_match(format.as_bytes()));
    }

    #[test]
    fn steps_show_the_final_zoom_when_the_window_was_also_saved() {
        let reply = br#"{
            "steps": [], "total": 0, "screenshot_file": "/tmp/zoom.jpg",
            "observation": {"state": {"screenshot_file_path": "/tmp/window.png"}}
        }"#;
        assert!(
            super::steps_reply(reply)
                .unwrap()
                .contains("screenshot_file: /tmp/zoom.jpg")
        );
    }

    #[test]
    fn an_inline_zoom_image_becomes_a_file() {
        let id = format!("test-{}", std::process::id());
        let zoom = br#"{"format":"jpeg","screenshot_png_b64":"/9j/4A=="}"#.to_vec();
        let saved = super::save_shots(zoom, &id).unwrap();
        let saved: serde_json::Value = serde_json::from_slice(&saved).unwrap();
        let file = saved["screenshot_file"].as_str().unwrap();
        assert!(
            file.starts_with(super::STATE) && file.ends_with(".jpg"),
            "{file}"
        );
        assert!(saved.get("screenshot_png_b64").is_none());
        let _ = std::fs::remove_file(file);
        let plain = b"{\"windows\":[]}".to_vec();
        assert_eq!(super::save_shots(plain.clone(), &id).unwrap(), plain);
    }
}
