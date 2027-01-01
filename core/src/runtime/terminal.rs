//! Interactive terminals for the app: a shell on a PTY in a session's workspace that keeps running while the
//! app reconnects. After `101 Switching Protocols` both sides send frames: a kind byte, a big-endian u32
//! length, then the data. With `Sec-WebSocket-Key`, those frames ride inside RFC 6455 binary WebSocket frames;
//! without it (older apps), they ride raw on the upgraded stream. To the app: OUTPUT bytes, EXIT `{"code"}`,
//! HELLO `{"offset","cwd","shell"}` (first, and again after skipped output), PING. From the app: INPUT bytes,
//! RESIZE (cols, rows as u16), PING.
//!
//! `cloudroom terminal` runs one program on a new terminal for the app's Local terminals and installs, with the same
//! frames on stdin and stdout (see `local_cli`).
use super::{Kind, linux};
use crate::{config::Config, session::Manager};
use axum::{
    Json, Router,
    body::Body,
    extract::{Path as RoutePath, Query, Request, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    ffi::{CStr, c_char},
    fs::{File, OpenOptions},
    io::{self, Read, Write},
    os::{
        fd::AsRawFd,
        unix::{fs::OpenOptionsExt, process::CommandExt},
    },
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, unix::AsyncFd},
    sync::watch,
};

/// Output kept for a reconnecting app. The app keeps the long scrollback; this covers dropped connections.
const REPLAY: usize = 1024 * 1024;
const MAX_FRAME: usize = 1024 * 1024;
/// Keeps each WebSocket message well under Cloudflare Workers' 1 MiB limit during 1 MiB reconnect replays.
const OUTPUT_CHUNK: usize = 64 * 1024;
const MAX_WS_PAYLOAD: usize = MAX_FRAME + 64 * 1024;
const WS_GUID: &str = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
/// Keeps sandbox proxies from closing a quiet connection, and finds dead ones.
const PING: Duration = Duration::from_secs(25);
const WRITE_TIMEOUT: Duration = Duration::from_secs(30);
const OUTPUT: u8 = 0;
const EXIT: u8 = 1;
const HELLO: u8 = 2;
const PING_FRAME: u8 = 3;
const INPUT: u8 = 0;
const RESIZE: u8 = 1;

#[cfg(all(target_os = "linux", target_env = "musl"))]
type IoctlRequest = i32;
#[cfg(not(all(target_os = "linux", target_env = "musl")))]
type IoctlRequest = std::ffi::c_ulong;
#[cfg(target_os = "linux")]
mod sys {
    pub const TIOCSCTTY: super::IoctlRequest = 0x540E;
    pub const TIOCSWINSZ: super::IoctlRequest = 0x5414;
    pub const O_NOCTTY: i32 = 0o400;
    pub const O_NONBLOCK: i32 = 0o4000;
}
#[cfg(not(target_os = "linux"))]
mod sys {
    pub const TIOCSCTTY: super::IoctlRequest = 0x2000_7461;
    pub const TIOCSWINSZ: super::IoctlRequest = 0x8008_7467;
    pub const O_NOCTTY: i32 = 0x20000;
    pub const O_NONBLOCK: i32 = 0x4;
}
unsafe extern "C" {
    fn grantpt(fd: i32) -> i32;
    fn unlockpt(fd: i32) -> i32;
    fn ptsname_r(fd: i32, buf: *mut c_char, len: usize) -> i32;
    fn ioctl(fd: i32, request: IoctlRequest, ...) -> i32;
    fn fcntl(fd: i32, command: i32, argument: i32) -> i32;
    fn setsid() -> i32;
    fn geteuid() -> u32;
    fn kill(pid: i32, signal: i32) -> i32;
}

#[repr(C)]
struct WindowSize {
    rows: u16,
    cols: u16,
    width: u16,
    height: u16,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// The master side and the shell's side. Both close on exec, so no other child keeps the terminal open.
fn open_pty() -> io::Result<(File, File)> {
    let open = |path: &str| {
        OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(sys::O_NOCTTY)
            .open(path)
    };
    let master = open("/dev/ptmx")?;
    let fd = master.as_raw_fd();
    let mut name: [c_char; 128] = [0; 128];
    if unsafe { grantpt(fd) } != 0 || unsafe { unlockpt(fd) } != 0 {
        return Err(io::Error::last_os_error());
    }
    if unsafe { ptsname_r(fd, name.as_mut_ptr(), name.len()) } != 0 {
        return Err(io::Error::other("the new terminal has no device name"));
    }
    let path = unsafe { CStr::from_ptr(name.as_ptr()) }
        .to_str()
        .map_err(|_| io::Error::other("the new terminal has an invalid device name"))?
        .to_owned();
    Ok((master, open(&path)?))
}

/// The program leads its own session, with its terminal as its own: only system calls after fork.
fn lead_session(process: &mut std::process::Command) {
    unsafe {
        process.pre_exec(|| {
            if setsid() < 0 || ioctl(0, sys::TIOCSCTTY, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

fn set_size(pty: &impl AsRawFd, cols: u16, rows: u16) -> io::Result<()> {
    let size = WindowSize {
        rows: rows.max(1),
        cols: cols.max(1),
        width: 0,
        height: 0,
    };
    if unsafe { ioctl(pty.as_raw_fd(), sys::TIOCSWINSZ, &size) } < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// `claude`, `codex` and `cursor-agent` start signed in with the logins Core gives its agents, read once when
/// the shell starts. Only this shell's variables change; the agents' own logins are untouched.
fn logins(process: &mut tokio::process::Command, config: &Config) {
    if let Some(profile) = config.harnesses.get(&Kind::Claude) {
        super::claude::profile_env(process, config, profile, true);
    }
    if let Some(profile) = config.harnesses.get(&Kind::Codex) {
        process.env("CODEX_HOME", &profile.home);
    }
    if config.harnesses.contains_key(&Kind::Cursor) {
        // A missing or unreadable key still opens the shell; Cursor then uses its own login file.
        let _ = super::cursor_auth::apply_key(process, config);
    }
}

struct Output {
    replay: VecDeque<u8>,
    written: u64,
    exit: Option<Option<i32>>,
}
impl Output {
    fn start(&self) -> u64 {
        self.written - self.replay.len() as u64
    }
}

pub struct Terminal {
    pty: AsyncFd<File>,
    pid: u32,
    shell: &'static str,
    cwd: PathBuf,
    /// Dropping it ends every process the shell started.
    group: Mutex<Option<linux::Workload>>,
    output: Mutex<Output>,
    changed: watch::Sender<u64>,
    /// The newest connection wins; older ones leave.
    viewer: AtomicU64,
    /// Last input or output, so an open but quiet terminal lets the sandbox sleep.
    active: AtomicU64,
}

impl Terminal {
    fn spawn(
        config: &Config,
        cwd: PathBuf,
        cols: u16,
        rows: u16,
        command: Option<&str>,
    ) -> io::Result<(Self, tokio::process::Child)> {
        let (master, slave) = open_pty()?;
        set_size(&master, cols, rows)?;
        let shell = ["/bin/bash", "/bin/sh"]
            .into_iter()
            .find(|shell| Path::new(shell).exists())
            .unwrap_or("/bin/sh");
        let mut process = super::command(Path::new(shell), config);
        if let Some(command) = command {
            process.arg("-c").arg(command);
        }
        process
            .env("TERM", "xterm-256color")
            .env("COLORTERM", "truecolor")
            .env("SHELL", shell)
            .current_dir(&cwd);
        logins(&mut process, config);
        let group = match &config.storage {
            Some(policy) => {
                // The shell owns its terminal, as on any login.
                if unsafe { geteuid() } == 0 {
                    std::os::unix::fs::fchown(&slave, Some(policy.agent_uid), None)?;
                }
                let group = linux::Workload::create(policy)?;
                group.attach(&mut process, policy)?;
                process.env("npm_config_cache", policy.cache_dir.join("npm"));
                Some(group)
            }
            None => None,
        };
        process
            .stdin(Stdio::from(slave.try_clone()?))
            .stdout(Stdio::from(slave.try_clone()?))
            .stderr(Stdio::from(slave));
        lead_session(process.as_std_mut());
        let child = process.spawn()?;
        // Closes this side's copies of the shell's terminal, so reading ends when the shell's processes do.
        drop(process);
        let fd = master.as_raw_fd();
        let flags = unsafe { fcntl(fd, 3, 0) }; // F_GETFL
        if flags < 0 || unsafe { fcntl(fd, 4, flags | sys::O_NONBLOCK) } < 0 {
            return Err(io::Error::last_os_error());
        }
        let pid = child
            .id()
            .ok_or_else(|| io::Error::other("the shell has no process ID"))?;
        let terminal = Self {
            // SAFETY: AsyncFd owns the master File and keeps its descriptor open until drop.
            pty: unsafe { AsyncFd::register(master) }?,
            pid,
            shell,
            cwd,
            group: Mutex::new(group),
            output: Mutex::new(Output {
                replay: VecDeque::new(),
                written: 0,
                exit: None,
            }),
            changed: watch::channel(0).0,
            viewer: AtomicU64::new(0),
            active: AtomicU64::new(now_ms()),
        };
        Ok((terminal, child))
    }

    fn changed(&self) {
        self.changed.send_modify(|n| *n += 1);
    }

    fn append(&self, bytes: &[u8]) {
        let mut output = self.output.lock().unwrap();
        output.replay.extend(bytes);
        let excess = output.replay.len().saturating_sub(REPLAY);
        output.replay.drain(..excess);
        output.written += bytes.len() as u64;
        drop(output);
        self.active.store(now_ms(), Ordering::Relaxed);
        self.changed();
    }

    /// Reads until every process has closed the terminal.
    async fn pump(&self) {
        let mut buffer = vec![0; 64 * 1024];
        loop {
            let Ok(mut ready) = self.pty.readable().await else {
                return;
            };
            match ready.try_io(|pty| pty.get_ref().read(&mut buffer)) {
                Ok(Ok(0)) | Ok(Err(_)) => return, // Linux reports EIO once the shell's side is closed.
                Ok(Ok(n)) => self.append(&buffer[..n]),
                Err(_would_block) => {}
            }
        }
    }

    async fn write(&self, mut bytes: &[u8]) -> io::Result<()> {
        while !bytes.is_empty() {
            let mut ready = self.pty.writable().await?;
            match ready.try_io(|pty| pty.get_ref().write(bytes)) {
                Ok(written) => bytes = &bytes[written?..],
                Err(_would_block) => {}
            }
        }
        self.active.store(now_ms(), Ordering::Relaxed);
        Ok(())
    }

    fn kill(&self) {
        match self.group.lock().unwrap().take() {
            Some(group) => drop(group),
            // Unprotected test mode: the shell leads its own process group.
            None => unsafe {
                kill(-(self.pid as i32), 9);
            },
        }
    }

    fn finish(&self, code: Option<i32>) {
        // Background jobs the shell left behind end with it.
        self.group.lock().unwrap().take();
        self.output.lock().unwrap().exit = Some(code);
        self.changed();
    }

    /// One app connection: replay output since `since`, then stream until the shell exits, the app goes
    /// away, or a newer connection takes over.
    pub async fn serve<S>(self: Arc<Self>, stream: S, since: u64)
    where
        S: AsyncRead + AsyncWrite + Send + 'static,
    {
        self.serve_wire(stream, since, false).await;
    }

    /// Same terminal protocol over RFC 6455 binary WebSocket frames (used when the client sends
    /// `Sec-WebSocket-Key`, required by Cloudflare Workers for BYO VPS relays).
    pub async fn serve_websocket<S>(self: Arc<Self>, stream: S, since: u64)
    where
        S: AsyncRead + AsyncWrite + Send + 'static,
    {
        self.serve_wire(stream, since, true).await;
    }

    async fn serve_wire<S>(self: Arc<Self>, stream: S, since: u64, ws: bool)
    where
        S: AsyncRead + AsyncWrite + Send + 'static,
    {
        let me = self.viewer.fetch_add(1, Ordering::SeqCst) + 1;
        self.changed();
        let (from_app, to_app) = tokio::io::split(stream);
        let to_app = Sender {
            out: Arc::new(tokio::sync::Mutex::new(to_app)),
            ws,
        };
        let mut from_app = Reader {
            input: from_app,
            pong: ws.then(|| to_app.clone()),
            buf: Vec::new(),
            in_message: false,
        };
        let terminal = self.clone();
        let mut input = tokio::spawn(async move { terminal.input(&mut from_app).await });
        tokio::select! {
            _ = &mut input => {}
            _ = self.output(&to_app, me, since) => {}
        }
        input.abort();
        if to_app.ws {
            let _ = to_app.write_ws(0x8, &1000u16.to_be_bytes()).await;
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            to_app.out.lock().await.shutdown().await
        })
        .await;
    }

    async fn input<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
        &self,
        from_app: &mut Reader<R, W>,
    ) -> io::Result<()> {
        loop {
            let mut header = [0u8; 5];
            from_app.read_exact(&mut header).await?;
            let length = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
            if length > MAX_FRAME {
                return Err(io::Error::other("terminal frame is too large"));
            }
            let mut data = vec![0; length];
            from_app.read_exact(&mut data).await?;
            match (header[0], data.as_slice()) {
                (INPUT, bytes) => self.write(bytes).await?,
                (RESIZE, [c1, c2, r1, r2]) => set_size(
                    self.pty.get_ref(),
                    u16::from_be_bytes([*c1, *c2]),
                    u16::from_be_bytes([*r1, *r2]),
                )?,
                (PING_FRAME, _) => {}
                _ => return Err(io::Error::other("unknown terminal frame")),
            }
        }
    }

    async fn output<W: AsyncWrite + Unpin>(
        &self,
        to_app: &Sender<W>,
        me: u64,
        since: u64,
    ) -> io::Result<()> {
        let mut changed = self.changed.subscribe();
        let mut sent = None;
        let mut ping = tokio::time::interval(PING);
        ping.tick().await;
        loop {
            let (skipped, bytes, exit) = {
                let output = self.output.lock().unwrap();
                if self.viewer.load(Ordering::SeqCst) != me {
                    return Ok(());
                }
                let from = sent.unwrap_or(since).clamp(output.start(), output.written);
                let skip = (from - output.start()) as usize;
                let bytes: Vec<u8> = output.replay.range(skip..).copied().collect();
                let skipped = (sent != Some(from)).then_some(from);
                sent = Some(output.written);
                (skipped, bytes, output.exit)
            };
            if let Some(offset) = skipped {
                let hello = json!({"offset":offset,"cwd":self.cwd,"shell":self.shell});
                to_app.frame(HELLO, &serde_json::to_vec(&hello)?).await?;
            }
            for chunk in bytes.chunks(OUTPUT_CHUNK) {
                to_app.frame(OUTPUT, chunk).await?;
            }
            if let Some(code) = exit {
                return to_app
                    .frame(EXIT, &serde_json::to_vec(&json!({"code":code}))?)
                    .await;
            }
            tokio::select! {
                result = changed.changed() => if result.is_err() { return Ok(()) },
                _ = ping.tick() => to_app.frame(PING_FRAME, &[]).await?,
            }
        }
    }
}

pub(crate) struct Sender<W> {
    out: Arc<tokio::sync::Mutex<W>>,
    ws: bool,
}

type Halves<S> = (
    Reader<tokio::io::ReadHalf<S>, tokio::io::WriteHalf<S>>,
    Sender<tokio::io::WriteHalf<S>>,
);

/// A stream after an RFC 6455 handshake, as the server: the client's masked frames in, plain frames out. Preview
/// tunnels use it too, behind relays that carry only WebSocket messages (#1798).
pub(crate) fn websocket<S: AsyncRead + AsyncWrite>(stream: S) -> Halves<S> {
    let (input, out) = tokio::io::split(stream);
    let sender = Sender {
        out: Arc::new(tokio::sync::Mutex::new(out)),
        ws: true,
    };
    let reader = Reader {
        input,
        pong: Some(sender.clone()),
        buf: Vec::new(),
        in_message: false,
    };
    (reader, sender)
}

impl<W> Clone for Sender<W> {
    fn clone(&self) -> Self {
        Self {
            out: Arc::clone(&self.out),
            ws: self.ws,
        }
    }
}

impl<W: AsyncWrite + Unpin> Sender<W> {
    async fn write_bytes(&self, bytes: &[u8]) -> io::Result<()> {
        tokio::time::timeout(WRITE_TIMEOUT, async {
            let mut out = self.out.lock().await;
            out.write_all(bytes).await?;
            out.flush().await
        })
        .await
        .map_err(|_| io::Error::other("the app stopped reading the terminal"))?
    }

    pub(crate) async fn write_ws(&self, opcode: u8, payload: &[u8]) -> io::Result<()> {
        let mut frame = Vec::with_capacity(10 + payload.len());
        frame.push(0x80 | opcode);
        match payload.len() {
            n @ 0..=125 => frame.push(n as u8),
            n @ 126..=65535 => {
                frame.push(126);
                frame.extend_from_slice(&(n as u16).to_be_bytes());
            }
            n => {
                frame.push(127);
                frame.extend_from_slice(&(n as u64).to_be_bytes());
            }
        }
        frame.extend_from_slice(payload);
        self.write_bytes(&frame).await
    }

    /// A close frame with `code` and up to 123 bytes of `reason`, then the end of the stream.
    pub(crate) async fn close(&self, code: u16, reason: &str) {
        let mut end = reason.len().min(123);
        while !reason.is_char_boundary(end) {
            end -= 1;
        }
        let mut payload = code.to_be_bytes().to_vec();
        payload.extend_from_slice(&reason.as_bytes()[..end]);
        let _ = self.write_ws(0x8, &payload).await;
        let _ = tokio::time::timeout(Duration::from_secs(2), async {
            self.out.lock().await.shutdown().await
        })
        .await;
    }

    async fn frame(&self, kind: u8, data: &[u8]) -> io::Result<()> {
        let mut bytes = Vec::with_capacity(5 + data.len());
        bytes.push(kind);
        bytes.extend_from_slice(&(data.len() as u32).to_be_bytes());
        bytes.extend_from_slice(data);
        if self.ws {
            self.write_ws(0x2, &bytes).await
        } else {
            self.write_bytes(&bytes).await
        }
    }
}

pub(crate) struct Reader<R, W> {
    input: R,
    pong: Option<Sender<W>>,
    buf: Vec<u8>,
    in_message: bool,
}

impl<R: AsyncRead + Unpin, W: AsyncWrite + Unpin> Reader<R, W> {
    /// WebSocket only: up to `dest.len()` bytes of the client's binary messages, or 0 once it closes or leaves.
    pub(crate) async fn read_some(&mut self, dest: &mut [u8]) -> io::Result<usize> {
        if self.buf.is_empty() {
            match self.fill(1).await {
                Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(0),
                other => other?,
            }
        }
        let read = dest.len().min(self.buf.len());
        dest[..read].copy_from_slice(&self.buf[..read]);
        self.buf.drain(..read);
        Ok(read)
    }

    async fn read_exact(&mut self, dest: &mut [u8]) -> io::Result<()> {
        if self.pong.is_none() {
            self.input.read_exact(dest).await?;
            return Ok(());
        }
        self.fill(dest.len()).await?;
        dest.copy_from_slice(&self.buf[..dest.len()]);
        self.buf.drain(..dest.len());
        Ok(())
    }

    /// Reads WebSocket frames until `want` bytes of messages wait in `buf`, answering pings.
    async fn fill(&mut self, want: usize) -> io::Result<()> {
        let Some(pong) = &self.pong else {
            return Err(io::Error::other("not a websocket"));
        };
        while self.buf.len() < want {
            let mut head = [0u8; 2];
            self.input.read_exact(&mut head).await?;
            let (fin, opcode) = ((head[0] & 0x80) != 0, head[0] & 0x0f);
            if (head[0] & 0x70) != 0 || (head[1] & 0x80) == 0 {
                return Err(io::Error::other("invalid client websocket frame"));
            }
            let len = match head[1] & 0x7f {
                n @ 0..=125 => usize::from(n),
                126 => usize::from(self.input.read_u16().await?),
                _ => usize::try_from(self.input.read_u64().await?.min(MAX_WS_PAYLOAD as u64 + 1))
                    .unwrap_or(MAX_WS_PAYLOAD + 1),
            };
            if len > MAX_WS_PAYLOAD || (opcode >= 0x8 && (!fin || len > 125)) {
                return Err(io::Error::other("invalid websocket frame length"));
            }
            let mut mask = [0u8; 4];
            self.input.read_exact(&mut mask).await?;
            let mut payload = vec![0u8; len];
            self.input.read_exact(&mut payload).await?;
            for (i, byte) in payload.iter_mut().enumerate() {
                *byte ^= mask[i & 3];
            }
            match opcode {
                0x2 if !self.in_message => {
                    self.in_message = !fin;
                    self.buf.extend_from_slice(&payload);
                }
                0x0 if self.in_message => {
                    self.in_message = !fin;
                    self.buf.extend_from_slice(&payload);
                }
                0x8 => return Err(io::Error::from(io::ErrorKind::UnexpectedEof)),
                0x9 => pong.write_ws(0xA, &payload).await?,
                0xA => {}
                _ => return Err(io::Error::other("unsupported websocket frame")),
            }
        }
        Ok(())
    }
}

pub(crate) fn ws_accept(key: &str) -> String {
    let digest = ring::digest::digest(
        &ring::digest::SHA1_FOR_LEGACY_USE_ONLY,
        format!("{key}{WS_GUID}").as_bytes(),
    );
    crate::fs::base64(digest.as_ref())
}

/// Every terminal in this sandbox, by the app's terminal ID.
#[derive(Default)]
pub struct Terminals {
    open: Mutex<HashMap<String, Arc<Terminal>>>,
}

impl Terminals {
    pub fn get(&self, id: &str) -> Option<Arc<Terminal>> {
        self.open.lock().unwrap().get(id).cloned()
    }

    /// Starts the shell unless this ID already has one.
    pub fn open(
        &self,
        config: &Config,
        id: &str,
        cwd: PathBuf,
        cols: u16,
        rows: u16,
        command: Option<&str>,
    ) -> io::Result<Arc<Terminal>> {
        let mut open = self.open.lock().unwrap();
        if let Some(terminal) = open.get(id) {
            return Ok(terminal.clone());
        }
        let (terminal, mut child) = Terminal::spawn(config, cwd, cols, rows, command)?;
        let terminal = Arc::new(terminal);
        open.insert(id.to_owned(), terminal.clone());
        let owner = terminal.clone();
        tokio::spawn(async move {
            let reading = owner.pump();
            tokio::pin!(reading);
            let (status, read) = tokio::select! {
                status = child.wait() => (status, false),
                () = &mut reading => (child.wait().await, true),
            };
            // Keep what the shell wrote, without waiting on background jobs that still hold the terminal.
            if !read {
                let _ = tokio::time::timeout(Duration::from_millis(250), &mut reading).await;
            }
            owner.finish(status.ok().and_then(|status| status.code()));
        });
        Ok(terminal)
    }

    pub fn close(&self, id: &str) {
        if let Some(terminal) = self.open.lock().unwrap().remove(id) {
            terminal.kill();
        }
    }

    /// Whether any open terminal runs a command beyond its shell, which may use the shared browser (#610).
    pub fn running(&self) -> bool {
        self.open.lock().unwrap().values().any(|t| {
            t.output.lock().unwrap().exit.is_none()
                && (t.group.lock().unwrap().as_ref())
                    .and_then(|group| group.process_count())
                    .is_some_and(|count| count > 1)
        })
    }

    pub fn summary(&self) -> Value {
        let open = self.open.lock().unwrap();
        let running = open
            .values()
            .filter(|t| t.output.lock().unwrap().exit.is_none())
            .count();
        let last = open
            .values()
            .map(|t| t.active.load(Ordering::Relaxed))
            .max();
        json!({"open":running,"lastActivity":last})
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Attach {
    session: Option<String>,
    cols: u16,
    rows: u16,
    #[serde(default)]
    since: u64,
    command: Option<String>,
}

fn refuse(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({"error":message.into()}))).into_response()
}

pub fn routes() -> Router<Arc<Manager>> {
    Router::new().route("/v1/terminals/{id}", get(attach).delete(close))
}

async fn attach(
    State(manager): State<Arc<Manager>>,
    RoutePath(id): RoutePath<String>,
    Query(input): Query<Attach>,
    mut request: Request,
) -> Response {
    if crate::workspace::valid_id(&id).is_err()
        || input
            .session
            .as_deref()
            .is_some_and(|s| crate::workspace::valid_id(s).is_err())
    {
        return refuse(StatusCode::BAD_REQUEST, "Invalid terminal or session ID");
    }
    if input
        .command
        .as_deref()
        .is_some_and(|c| c.is_empty() || c.len() > 32 * 1024 || c.contains('\0'))
    {
        return refuse(StatusCode::BAD_REQUEST, "The command must be 1-32768 bytes");
    }
    let protocol = match request
        .headers()
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
    {
        Some(v) if v.eq_ignore_ascii_case("cloudroom-tunnel") => "cloudroom-tunnel",
        Some(v) if v.eq_ignore_ascii_case("websocket") => "websocket",
        _ => {
            return refuse(
                StatusCode::BAD_REQUEST,
                "Send Upgrade: websocket or cloudroom-tunnel",
            );
        }
    };
    let accept = match request.headers().get("sec-websocket-key") {
        Some(value) if protocol == "websocket" => {
            let key = value.to_str().map(str::trim).unwrap_or("");
            if key.is_empty() || key.len() > 256 || !key.bytes().all(|b| b.is_ascii_graphic()) {
                return refuse(StatusCode::BAD_REQUEST, "Invalid Sec-WebSocket-Key");
            }
            if request
                .headers()
                .get("sec-websocket-version")
                .is_some_and(|v| v != "13")
            {
                return (
                    StatusCode::UPGRADE_REQUIRED,
                    [("sec-websocket-version", "13")],
                    Json(json!({"error": "Unsupported WebSocket version"})),
                )
                    .into_response();
            }
            Some(ws_accept(key))
        }
        _ => None,
    };
    let terminal = match manager.terminals.get(&id) {
        Some(terminal) => terminal,
        None if input.since > 0 => {
            return refuse(
                StatusCode::GONE,
                "This terminal's shell ended when its cloud sandbox restarted. Open a new terminal.",
            );
        }
        None => {
            let cwd = match &input.session {
                Some(session) => match manager.session(session).await {
                    Ok(session) => session.workspace.map(|w| w.path),
                    Err(_) => {
                        return refuse(StatusCode::NOT_FOUND, "No such session in this sandbox");
                    }
                },
                None => None,
            }
            .filter(|path| path.is_dir())
            .unwrap_or_else(|| manager.config.repository.clone());
            match manager.terminals.open(
                &manager.config,
                &id,
                cwd,
                input.cols,
                input.rows,
                input.command.as_deref(),
            ) {
                Ok(terminal) => terminal,
                Err(error) => {
                    return refuse(
                        StatusCode::SERVICE_UNAVAILABLE,
                        format!("The shell could not start: {error}"),
                    );
                }
            }
        }
    };
    let ws = accept.is_some();
    let upgrade = hyper::upgrade::on(&mut request);
    tokio::spawn(async move {
        if let Ok(upgraded) = upgrade.await {
            terminal
                .serve_wire(hyper_util::rt::TokioIo::new(upgraded), input.since, ws)
                .await;
        }
    });
    let mut response = Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::CONNECTION, "Upgrade")
        .header(header::UPGRADE, protocol);
    if let Some(accept) = accept {
        response = response.header("sec-websocket-accept", accept);
    }
    response.body(Body::empty()).unwrap()
}

async fn close(
    State(manager): State<Arc<Manager>>,
    RoutePath(id): RoutePath<String>,
) -> Json<Value> {
    manager.terminals.close(&id);
    Json(json!({"closed":true}))
}

/// From the caller of `cloudroom terminal`: a signal number for the program's process group.
const SIGNAL: u8 = 2;
/// How long output may keep coming after the program exits, as node-pty waits: background jobs can hold the
/// terminal open for good.
const EXIT_DRAIN: Duration = Duration::from_millis(200);
const LOCAL_USAGE: &str = "Usage: cloudroom terminal --cwd DIR --cols N --rows N -- PROGRAM [ARGS]
Runs PROGRAM on a new terminal, in its own session, with this process's environment. Frames on stdin and stdout:
a kind byte, a big-endian u32 length, then the data. In: 0 input, 1 resize (cols, rows as u16), 2 signal (one byte,
sent to the program's process group). Out: 0 output, 1 exit {\"code\",\"signal\"}. Closing stdin hangs up.";

/// `cloudroom terminal`: one program on a new terminal for the app's Local terminals and installs. Unlike Cloud
/// terminals there is no replay here; the app keeps the scrollback.
pub fn local_cli(args: &[String]) -> i32 {
    let mut options = HashMap::new();
    let mut rest = args;
    while let [flag, value, tail @ ..] = rest
        && flag.starts_with("--")
        && flag != "--"
    {
        options.insert(flag.as_str(), value.as_str());
        rest = tail;
    }
    let (Some(cwd), Some(Ok(cols)), Some(Ok(rows)), [separator, program, program_args @ ..]) = (
        options.get("--cwd"),
        options.get("--cols").map(|n| n.parse::<u16>()),
        options.get("--rows").map(|n| n.parse::<u16>()),
        rest,
    ) else {
        eprintln!("{LOCAL_USAGE}");
        return 2;
    };
    if separator != "--" {
        eprintln!("{LOCAL_USAGE}");
        return 2;
    };
    match run_local(Path::new(cwd), cols, rows, program, program_args) {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("cloudroom terminal: {error}");
            1
        }
    }
}

fn run_local(cwd: &Path, cols: u16, rows: u16, program: &str, args: &[String]) -> io::Result<()> {
    let (master, slave) = open_pty()?;
    set_size(&master, cols, rows)?;
    let mut process = std::process::Command::new(program);
    process
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::from(slave.try_clone()?))
        .stdout(Stdio::from(slave.try_clone()?))
        .stderr(Stdio::from(slave));
    lead_session(&mut process);
    let mut child = process.spawn()?;
    // Closes this side's copies of the program's terminal, so reading ends when its processes do.
    drop(process);
    let group = -(child.id() as i32);
    let out = Arc::new(Mutex::new(io::stdout()));

    let (drained, output_done) = std::sync::mpsc::channel();
    let mut reader = master.try_clone()?;
    let to_caller = out.clone();
    std::thread::spawn(move || {
        let mut buffer = vec![0; 64 * 1024];
        // Linux reports EIO once the program's side is closed.
        while let Ok(n @ 1..) = reader.read(&mut buffer) {
            if local_frame(&to_caller, OUTPUT, &buffer[..n]).is_err() {
                unsafe { kill(group, 1) }; // The caller is gone: hang up, as closing a terminal does.
                break;
            }
        }
        let _ = drained.send(());
    });

    let mut writer = master.try_clone()?;
    std::thread::spawn(move || {
        let mut from_caller = io::stdin().lock();
        loop {
            let mut header = [0; 5];
            if from_caller.read_exact(&mut header).is_err() {
                break;
            }
            let length = u32::from_be_bytes([header[1], header[2], header[3], header[4]]) as usize;
            if length > MAX_FRAME {
                break;
            }
            let mut data = vec![0; length];
            if from_caller.read_exact(&mut data).is_err() {
                break;
            }
            let _ = match (header[0], data.as_slice()) {
                (INPUT, bytes) => writer.write_all(bytes),
                (RESIZE, [c1, c2, r1, r2]) => set_size(
                    &writer,
                    u16::from_be_bytes([*c1, *c2]),
                    u16::from_be_bytes([*r1, *r2]),
                ),
                (SIGNAL, [signal]) => {
                    unsafe { kill(group, i32::from(*signal)) };
                    Ok(())
                }
                _ => Ok(()),
            };
        }
        unsafe { kill(group, 1) }; // stdin closed: hang up.
    });

    let status = child.wait()?;
    let _ = output_done.recv_timeout(EXIT_DRAIN);
    let exit = json!({
        "code": status.code().unwrap_or(0),
        "signal": std::os::unix::process::ExitStatusExt::signal(&status),
    });
    local_frame(&out, EXIT, &serde_json::to_vec(&exit)?)
}

fn local_frame(out: &Mutex<io::Stdout>, kind: u8, data: &[u8]) -> io::Result<()> {
    let mut out = out.lock().unwrap();
    out.write_all(&[kind])?;
    out.write_all(&(data.len() as u32).to_be_bytes())?;
    out.write_all(data)?;
    out.flush()
}

#[cfg(test)]
#[test]
fn rfc6455_accept_vector() {
    assert_eq!(
        ws_accept("dGhlIHNhbXBsZSBub25jZQ=="),
        "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
    );
}
