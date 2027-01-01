//! One preview: a browser-facing proxy on localhost (both loopbacks) that forwards each request to the agent's port,
//! through an HTTPS upgrade to a sandbox's core (relay) or an SSH forward to a VM's Unix socket.

use super::net::{Core, Error, Result, Shared};
use super::sha256;
use serde_json::Value;
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UnixStream};
use tokio::task::{JoinHandle, JoinSet};

const HOP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
];
const HEAD_LIMIT: usize = 64 * 1024;
const SECOND: Duration = Duration::from_secs(1);
/// A tunnel that opened but brought nothing back yet (#2016, #3896).
const OPENED: &str = "the tunnel opened, but nothing came back within 10 s";
#[cfg(target_os = "macos")]
const NO_IPV6: [i32; 3] = [49, 47, 43]; // EADDRNOTAVAIL, EAFNOSUPPORT, EPROTONOSUPPORT
#[cfg(not(target_os = "macos"))]
const NO_IPV6: [i32; 3] = [99, 97, 93];

trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}

/// What every connection of one preview needs.
pub(super) struct Info {
    pub core: Core,
    pub port: u16,
    pub generation: String,
    pub local_port: u16,
    pub relay: bool,
    /// A tunnel may carry a browser connection's next requests: SSH, or a Core that counts page loads on every read.
    reuse: bool,
    authority: String,
    loopbacks: Vec<IpAddr>,
    socket_path: PathBuf,
    device: String,
    direct: reqwest::Client,
    stopped: AtomicBool,
    /// Core found nothing listening on the port, as after a sleep.
    down: AtomicBool,
    /// What to ask for, the one that opened last first.
    names: Mutex<[&'static str; 3]>,
    /// The readiness probe's open connection and its own attempt, which no other connection fills (#3896).
    probe: Mutex<Option<(SocketAddr, Arc<Attempt>)>>,
}

/// One tunnel attempt (#3896): whether an answer came back and where it stopped. Nothing back: turned away, as by the
/// relay in front of a VPS (#1798), failed, or no app answer yet, as through a stalled sandbox (#2016). Core's 409 is an
/// answer: nothing listens on the port. Only the readiness probe's own attempt reaches the status, never a browser's.
#[derive(Default)]
struct Attempt {
    answered: AtomicBool,
    stage: Mutex<String>,
}

impl Attempt {
    fn fail(&self, why: impl Into<String>) {
        *self.stage.lock().unwrap() = why.into();
    }
}

/// Ends the probe's claim on its connection before the connection closes, on every path, so a later connection on its
/// port never fills its record.
struct Probing<'a>(&'a Mutex<Option<(SocketAddr, Arc<Attempt>)>>);

impl Drop for Probing<'_> {
    fn drop(&mut self) {
        *self.0.lock().unwrap() = None;
    }
}

pub(super) struct Tunnel {
    pub info: Arc<Info>,
    pub endpoint: Value,
    ssh: Option<(tokio::process::Child, Arc<Mutex<Vec<u8>>>)>,
    listeners: Vec<JoinHandle<()>>,
    log_path: PathBuf,
}

impl Tunnel {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn open(
        shared: &Shared,
        folder: &Path,
        core: Core,
        port: u16,
        generation: String,
        device: &str,
        metadata: Value,
        allow_private: bool,
        local_port: u16,
    ) -> Result<Tunnel> {
        let relay = metadata["tunnel"].as_bool().unwrap_or(false);
        let suffix = if core.sandbox {
            sha256(core.url.as_bytes())[..8].to_owned()
        } else {
            String::new()
        };
        let socket_path = folder.join(format!("p{port}{suffix}.sock"));
        let _ = std::fs::remove_file(&socket_path);
        let log_path = folder.join(format!("ssh-{port}{suffix}.log"));
        let mut ssh = if relay {
            None
        } else {
            Some(ssh(folder, port, &metadata, allow_private, &socket_path)?)
        };
        let (listeners, local_port) = match listen(local_port).await {
            Ok(found) => found,
            Err(error) => {
                if let Some((child, _)) = &mut ssh {
                    stop_child(child).await;
                }
                return Err(error.into());
            }
        };
        let loopbacks = listeners
            .iter()
            .filter_map(|listener| listener.local_addr().ok().map(|address| address.ip()))
            .collect();
        let info = Arc::new(Info {
            core,
            port,
            generation,
            local_port,
            relay,
            reuse: !relay || metadata["reuse"] == true,
            authority: format!(
                "p{port}-{}.localhost:{local_port}",
                &device[..device.len().min(8)]
            ),
            loopbacks,
            socket_path,
            device: device.to_owned(),
            direct: shared.direct.clone(),
            stopped: AtomicBool::new(false),
            down: AtomicBool::new(false),
            names: Mutex::new(["websocket", "frames", "cloudroom-tunnel"]),
            probe: Mutex::default(),
        });
        let listeners = listeners
            .into_iter()
            .map(|listener| tokio::spawn(serve(listener, info.clone())))
            .collect();
        Ok(Tunnel {
            info,
            endpoint: metadata,
            ssh,
            listeners,
            log_path,
        })
    }

    /// Whether its SSH process still runs; a relay runs until closed.
    pub(super) fn alive(&mut self) -> bool {
        match &mut self.ssh {
            Some((child, _)) => matches!(child.try_wait(), Ok(None)),
            None => !self.info.stopped.load(Ordering::SeqCst),
        }
    }

    pub(super) async fn close(&mut self) {
        self.info.stopped.store(true, Ordering::SeqCst);
        // Ending a listener's task drops every browser connection it serves, WebSockets included.
        for listener in self.listeners.drain(..) {
            listener.abort();
        }
        let mut log = Vec::new();
        if let Some((child, stderr)) = &mut self.ssh {
            stop_child(child).await;
            log = stderr.lock().unwrap().clone();
        }
        if std::fs::write(&self.log_path, log).is_ok() {
            let _ =
                std::fs::set_permissions(&self.log_path, std::fs::Permissions::from_mode(0o600));
        }
        let _ = std::fs::remove_file(&self.info.socket_path);
    }
}

async fn stop_child(child: &mut tokio::process::Child) {
    unsafe extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    if let Some(pid) = child.id() {
        unsafe { kill(pid as i32, 15) };
    }
    if tokio::time::timeout(Duration::from_secs(6), child.wait())
        .await
        .is_err()
    {
        let _ = child.kill().await;
    }
}

/// client.py's `is_global`, for a VM's SSH address.
fn global(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            !(ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_unspecified()
                || ip.is_broadcast()
                || ip.is_documentation()
                || a == 0
                || a >= 240
                || (a == 100 && (64..128).contains(&b))
                || (a == 192 && b == 0 && c == 0)
                || (a == 198 && (18..20).contains(&b)))
        }
        IpAddr::V6(ip) => {
            let first = ip.segments()[0];
            !(ip.is_loopback()
                || ip.is_unspecified()
                || (first & 0xfe00) == 0xfc00
                || (first & 0xffc0) == 0xfe80
                || (first == 0x2001 && ip.segments()[1] == 0xdb8)
                || ip.to_ipv4_mapped().is_some())
        }
    }
}

fn ssh(
    folder: &Path,
    port: u16,
    metadata: &Value,
    allow_private: bool,
    socket_path: &Path,
) -> Result<(tokio::process::Child, Arc<Mutex<Vec<u8>>>)> {
    let address: IpAddr = metadata["host"]
        .as_str()
        .and_then(|host| host.parse().ok())
        .ok_or_else(|| Error::value("Invalid preview SSH endpoint"))?;
    if !global(address) && !allow_private {
        return Err(Error::value(
            "Private SSH addresses require explicit self-hosted setup",
        ));
    }
    let ssh_port = metadata["port"]
        .as_u64()
        .filter(|port| (1..=65535).contains(port));
    let (Some(ssh_port), Some("cloudroom-preview")) = (ssh_port, metadata["user"].as_str()) else {
        return Err(Error::value("Invalid preview SSH endpoint"));
    };
    let key = metadata["host_key"].as_str().unwrap_or_default();
    let base64 = |c: char| c.is_ascii_alphanumeric() || "+/=".contains(c);
    if key.len() != 80 || !key.starts_with("ssh-ed25519 ") || !key[12..].chars().all(base64) {
        return Err(Error::value("Invalid SSH host identity"));
    }
    let known = folder.join("known_hosts");
    std::fs::write(&known, format!("cloudroom-preview {key}\n"))?;
    std::fs::set_permissions(&known, std::fs::Permissions::from_mode(0o600))?;
    let mut child = tokio::process::Command::new("/usr/bin/ssh")
        .args(["-F", "/dev/null", "-N", "-T", "-i"])
        .arg(folder.join("id_ed25519"))
        .args([
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "HostKeyAlias=cloudroom-preview",
        ])
        .arg("-o")
        .arg(format!("UserKnownHostsFile={}", known.display()))
        .args([
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "ConnectTimeout=5",
            "-o",
            "ServerAliveInterval=5",
            "-o",
            "ServerAliveCountMax=2",
        ])
        .arg("-L")
        .arg(format!("{}:127.0.0.1:{port}", socket_path.display()))
        .args([
            "-p",
            &ssh_port.to_string(),
            &format!("cloudroom-preview@{address}"),
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .spawn()?;
    let stderr = Arc::new(Mutex::new(Vec::new()));
    if let Some(mut pipe) = child.stderr.take() {
        let stderr = stderr.clone();
        tokio::spawn(async move {
            let mut chunk = [0u8; 1024];
            while let Ok(read @ 1..) = pipe.read(&mut chunk).await {
                let mut log = stderr.lock().unwrap();
                log.extend_from_slice(&chunk[..read]);
                let extra = log.len().saturating_sub(16384);
                log.drain(..extra);
            }
        });
    }
    Ok((child, stderr))
}

/// Binds a port only when nothing answers there: macOS lets a second program bind a port in use, which would take
/// over the user's own local server.
async fn bind(ip: IpAddr, port: u16) -> io::Result<TcpListener> {
    let address = SocketAddr::new(ip, port);
    if port != 0
        && tokio::time::timeout(Duration::from_millis(500), TcpStream::connect(address))
            .await
            .is_ok_and(|connected| connected.is_ok())
    {
        return Err(io::Error::other(format!(
            "Port {port} is in use by another program"
        )));
    }
    TcpListener::bind(address).await
}

/// Browsers try ::1 first for *.localhost, so hold the port on both loopbacks. Otherwise another app on [::1]:port
/// answers the browser while the IPv4 health check still passes (#837).
async fn listen(wanted: u16) -> io::Result<(Vec<TcpListener>, u16)> {
    for attempt in [wanted, 0, 0, 0] {
        let Ok(v4) = bind(Ipv4Addr::LOCALHOST.into(), attempt).await else {
            continue;
        };
        let port = v4.local_addr()?.port();
        match bind(Ipv6Addr::LOCALHOST.into(), port).await {
            Ok(v6) => return Ok((vec![v4, v6], port)),
            Err(error)
                if error
                    .raw_os_error()
                    .is_some_and(|code| NO_IPV6.contains(&code)) =>
            {
                return Ok((vec![v4], port));
            }
            Err(_) => continue,
        }
    }
    Err(io::Error::other("No free local preview port"))
}

async fn serve(listener: TcpListener, info: Arc<Info>) {
    let mut connections = JoinSet::new();
    loop {
        while connections.try_join_next().is_some() {}
        match listener.accept().await {
            Ok((stream, _)) => {
                // A head and its body go out as separate writes: Nagle would hold the body for the browser's ACK.
                let _ = stream.set_nodelay(true);
                connections.spawn(proxy(stream, info.clone()));
            }
            // A client that left first or a full file table passes; only close() ends a preview (#902).
            Err(_) => tokio::time::sleep(Duration::from_millis(100)).await,
        }
    }
}

/// HTTP heads travel as Latin-1, as in client.py: every byte maps to one character and back, so a header that isn't
/// UTF-8, like a Latin-1 download name, passes through unchanged.
fn latin1(text: &str) -> Vec<u8> {
    text.chars()
        .map(|c| u8::try_from(u32::from(c)).unwrap_or(b'?'))
        .collect()
}

/// An HTTP head (request or response) with its header lines in order.
struct Head {
    first: String,
    headers: Vec<(String, String)>,
}

impl Head {
    fn parse(bytes: &[u8]) -> Option<Head> {
        let text: String = bytes.iter().map(|byte| char::from(*byte)).collect();
        let mut lines = text
            .split("\r\n")
            .map(|line| line.strip_suffix('\r').unwrap_or(line));
        let first = lines.next()?.to_owned();
        let mut headers = Vec::new();
        for line in lines.filter(|line| !line.is_empty()) {
            let (name, value) = line.split_once(':')?;
            if name.is_empty() || name.contains(char::is_whitespace) {
                return None;
            }
            headers.push((name.to_owned(), value.trim_matches([' ', '\t']).to_owned()));
        }
        Some(Head { first, headers })
    }

    fn all(&self, name: &str) -> Vec<&str> {
        self.headers
            .iter()
            .filter(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
            .collect()
    }

    fn get(&self, name: &str) -> Option<&str> {
        self.all(name).first().copied()
    }

    /// Lower-cased names a Connection header lists, which are hop-by-hop too.
    fn connection_tokens(&self) -> Vec<String> {
        self.get("connection")
            .unwrap_or_default()
            .split(',')
            .map(|token| token.trim().to_lowercase())
            .collect()
    }
}

/// Reads up to the blank line after a head, starting with bytes already read; returns the head and any bytes past it.
async fn read_head(
    stream: &mut (impl AsyncRead + Unpin),
    mut buffer: Vec<u8>,
) -> io::Result<(Vec<u8>, Vec<u8>)> {
    let mut chunk = [0u8; 8192];
    loop {
        if let Some(end) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            let rest = buffer.split_off(end + 4);
            buffer.truncate(end);
            return Ok((buffer, rest));
        }
        if buffer.len() > HEAD_LIMIT {
            return Err(io::Error::other("HTTP head too large"));
        }
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
}

/// Text after a newline in `message` goes only into the page, like the `explain` of Python's `send_error`.
fn error_page(status: u16, message: &str, head_only: bool) -> Vec<u8> {
    let (message, explain) =
        message
            .split_once('\n')
            .map_or((message, String::new()), |(message, explain)| {
                (
                    message,
                    format!("<p>Error code explanation: {status} - {explain}.</p>"),
                )
            });
    let body = format!(
        "<!DOCTYPE HTML>\n<html><head><title>Error response</title></head><body><h1>Error response</h1><p>Error code: {status}</p><p>Message: {message}.</p>{explain}</body></html>\n"
    );
    let mut out = format!("HTTP/1.1 {status} {message}\r\nConnection: close\r\nContent-Type: text/html;charset=utf-8\r\nContent-Length: {}\r\n\r\n", body.len()).into_bytes();
    if !head_only {
        out.extend_from_slice(body.as_bytes());
    }
    out
}

async fn proxy(mut client: TcpStream, info: Arc<Info>) {
    // A browser connection keeps its tunnel for its next requests: a new tunnel per request cost every dev module its
    // own HTTPS upgrade (#2428). Bytes past one request start the next.
    let (mut rest, mut upstream): (_, Option<Box<dyn Stream>>) = (Vec::new(), None);
    loop {
        // 15 s for the browser to send its request head. A kept tunnel the app closed meanwhile ends this connection too,
        // so the browser's next request opens a new one.
        let next = tokio::time::timeout(Duration::from_secs(15), async {
            let mut probe = [0u8; 1];
            match upstream.as_mut() {
                Some(app) => tokio::select! {
                    head = read_head(&mut client, rest) => Some(head),
                    _ = app.read(&mut probe) => None,
                },
                None => Some(read_head(&mut client, rest).await),
            }
        });
        let Ok(Some(Ok((head, more)))) = next.await else {
            return;
        };
        let Some(request) = Head::parse(&head) else {
            let _ = client
                .write_all(&error_page(400, "Bad request syntax", false))
                .await;
            return;
        };
        let mut parts = request.first.split(' ');
        let (Some(method), Some(path), Some(version), None) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            let _ = client
                .write_all(&error_page(400, "Bad request syntax", false))
                .await;
            return;
        };
        if version == "HTTP/1.1"
            && request
                .get("expect")
                .is_some_and(|expect| expect.eq_ignore_ascii_case("100-continue"))
        {
            let _ = client.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await;
        }
        let keep =
            version == "HTTP/1.1" && !request.connection_tokens().iter().any(|t| t == "close");
        match forward(
            &mut client,
            &request,
            method,
            path,
            more,
            &info,
            &mut upstream,
        )
        .await
        {
            Ok(Some(next)) if keep => rest = next,
            Ok(_) => return,
            Err((status, message)) => {
                let _ = client
                    .write_all(&error_page(status, &message, method == "HEAD"))
                    .await;
                return;
            }
        }
    }
}

/// Checks a browser request and forwards it, through `upstream` when an earlier answer kept it. An error before any
/// answer was sent becomes an error page. Returns the bytes past this request when the tunnel can carry the next one.
async fn forward(
    client: &mut TcpStream,
    request: &Head,
    method: &str,
    path: &str,
    rest: Vec<u8>,
    info: &Arc<Info>,
    kept: &mut Option<Box<dyn Stream>>,
) -> std::result::Result<Option<Vec<u8>>, (u16, String)> {
    let deny = |status: u16, message: &str| Err((status, message.to_owned()));
    let expected = &info.authority;
    let origin = request.get("origin");
    let own = format!("http://{expected}");
    if request.all("host") != [expected.as_str()] || origin.is_some_and(|origin| origin != own) {
        // A plain loopback visit, like a Windows browser expecting an app in WSL on the same port, learns why (#1879).
        let port = info.local_port;
        let direct = ["localhost", "127.0.0.1", "[::1]"]
            .iter()
            .any(|host| request.all("host") == [format!("{host}:{port}").as_str()]);
        if origin.is_none() && direct {
            return deny(
                403,
                &format!(
                    "Preview origin is not allowed\nCloudroom's preview helper uses this port. Open http://{expected}/ for the preview, or run your own app on another port"
                ),
            );
        }
        return deny(403, "Preview origin is not allowed");
    }
    let navigation = ["GET", "HEAD"].contains(&method)
        && request.get("sec-fetch-mode") == Some("navigate")
        && request.get("sec-fetch-dest") == Some("document");
    if request.get("sec-fetch-site") == Some("cross-site") && !navigation {
        return deny(403, "Cross-site preview request blocked");
    }
    if !path.starts_with('/') || path.starts_with("//") || request.all("content-length").len() > 1 {
        return deny(400, "Invalid preview request");
    }
    if request
        .get("transfer-encoding")
        .is_some_and(|value| !value.is_empty())
    {
        return deny(411, "Use a content length for preview uploads");
    }
    let length: u64 = match request
        .get("content-length")
        .map(|value| value.trim().trim_start_matches('+').parse::<i64>())
    {
        None => 0,
        Some(Ok(length)) if length >= 0 => length as u64,
        Some(_) => return deny(400, "Invalid content length"),
    };
    let websocket = request
        .get("upgrade")
        .is_some_and(|upgrade| upgrade.eq_ignore_ascii_case("websocket"));
    if websocket && origin != Some(own.as_str()) {
        return deny(403, "WebSocket origin is required");
    }
    let unavailable = || {
        if info.down.load(Ordering::SeqCst) {
            (502, "Your app's server in the sandbox isn't running. A sleep stops every server: ask the agent to start it again".to_owned())
        } else {
            (502, "Cloud preview unavailable; reconnecting".to_owned())
        }
    };
    let reused = kept.is_some();
    let attempt = info.attempt(client.peer_addr().ok());
    let mut upstream = match kept.take() {
        Some(upstream) => upstream,
        None => info.upstream(&attempt).await.map_err(|_| unavailable())?,
    };
    let skip = request.connection_tokens();
    let mut out = format!("{method} {path} HTTP/1.1\r\n");
    for (name, value) in &request.headers {
        let lower = name.to_lowercase();
        if !HOP.contains(&lower.as_str()) && !skip.contains(&lower) {
            out += &format!("{name}: {value}\r\n");
        }
    }
    out += if websocket {
        "Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n"
    } else {
        "\r\n"
    };
    let sent: io::Result<Vec<u8>> = async {
        upstream.write_all(&latin1(&out)).await?;
        // The body: what came with the head, then the rest from the browser.
        let take = rest.len().min(length as usize);
        upstream.write_all(&rest[..take]).await?;
        let mut left = length - take as u64;
        let mut chunk = vec![0u8; 64 * 1024];
        while left > 0 {
            let wanted = left.min(chunk.len() as u64) as usize;
            let read = client.read(&mut chunk[..wanted]).await?;
            if read == 0 {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            upstream.write_all(&chunk[..read]).await?;
            left -= read as u64;
        }
        Ok(rest[take..].to_vec())
    }
    .await;
    let Ok(early) = sent else {
        return Ok(None); // The browser left mid-upload, or a kept tunnel ended.
    };
    // The app answers within 10 s, as client.py's upstream timeout. 1xx answers other than 101 come before the real one.
    let mut pending = Vec::new();
    let (response, body) = loop {
        let Ok(read) =
            tokio::time::timeout(Duration::from_secs(10), read_head(&mut upstream, pending)).await
        else {
            return Err(unavailable());
        };
        let Ok((head, rest)) = read else {
            if *attempt.stage.lock().unwrap() == OPENED {
                attempt.fail("the tunnel closed before the app answered");
            }
            // A kept tunnel the app just closed: the browser retries on a new connection, as after any keep-alive close.
            return if reused { Ok(None) } else { Err(unavailable()) };
        };
        attempt.answered.store(true, Ordering::SeqCst); // The app's answer came back through the tunnel.
        let Some(response) = Head::parse(&head) else {
            return Err(unavailable());
        };
        let status = response
            .first
            .split(' ')
            .nth(1)
            .and_then(|code| code.parse::<u16>().ok())
            .ok_or_else(unavailable)?;
        if !(100..200).contains(&status) || status == 101 {
            break (response, rest);
        }
        pending = rest;
    };
    let mut line = response.first.splitn(3, ' ');
    let (_, status, reason) = (
        line.next(),
        line.next().unwrap_or("502"),
        line.next().unwrap_or(""),
    );
    let upgraded = status == "101";
    // Transfer-Encoding stays: the body passes through as the app sent it, and the browser decodes it. A body whose
    // end is known, `Some(length)` or `Some(None)` for chunks, lets both connections carry the next request; any other
    // ends with the app's close.
    let skip: Vec<String> = response.connection_tokens();
    let lengths = response.all("content-length");
    let length = match response.all("transfer-encoding").last() {
        _ if method == "HEAD" || status == "204" || status == "304" => Some(Some(0)),
        Some(coding) => coding
            .rsplit(',')
            .next()
            .is_some_and(|last| last.trim().eq_ignore_ascii_case("chunked"))
            .then_some(None),
        None => match lengths[..] {
            [length] => length.parse::<u64>().ok().map(Some),
            _ => None,
        },
    };
    let keep = !upgraded && length.is_some();
    let mut out = format!("HTTP/1.1 {status} {reason}\r\n");
    for (name, value) in &response.headers {
        let lower = name.to_lowercase();
        if (lower == "transfer-encoding" || !HOP.contains(&lower.as_str()))
            && !skip.contains(&lower)
            && lower != "x-cloudroom-preview"
        {
            out += &format!("{name}: {value}\r\n");
        }
    }
    out += &format!(
        "X-Cloudroom-Preview: {}\r\nContent-Security-Policy: frame-ancestors 'self'\r\n",
        info.generation
    );
    out += if upgraded {
        "Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n"
    } else if keep {
        "\r\n"
    } else {
        "Connection: close\r\n\r\n"
    };
    if client.write_all(&latin1(&out)).await.is_err() || upgraded && !websocket {
        return Ok(None);
    }
    if let Some(length) = length.filter(|_| keep) {
        let ended = copy_body(&mut upstream, client, body, length).await.ok();
        // An HTTP/1.0 app, like `python3 -m http.server`, closes after its answer unless it says keep-alive.
        let closes = skip.iter().any(|token| token == "close")
            || response.first.starts_with("HTTP/1.0") && !skip.iter().any(|t| t == "keep-alive");
        if ended == Some(true) && info.reuse && !closes {
            *kept = Some(upstream);
        }
        return Ok(ended.map(|_| early));
    }
    if client.write_all(&body).await.is_err() {
        return Ok(None);
    }
    if upgraded {
        // A WebSocket: bytes both ways until either side ends it.
        let _ = upstream.write_all(&early).await;
        let (mut browser_read, mut browser_write) = client.split();
        let (mut app_read, mut app_write) = tokio::io::split(upstream);
        tokio::select! {
            _ = tokio::io::copy(&mut browser_read, &mut app_write) => {}
            _ = tokio::io::copy(&mut app_read, &mut browser_write) => {}
        }
    } else {
        // No length and no chunks: the app's close ends the body.
        let _ = tokio::io::copy(&mut upstream, client).await;
    }
    Ok(None)
}

/// Copies one body to the browser as it arrives, starting with bytes already read: `length` bytes, or with `None`
/// chunks up to the last one and its trailers. Returns whether it ended exactly, so the tunnel can carry more.
async fn copy_body(
    upstream: &mut Box<dyn Stream>,
    client: &mut TcpStream,
    mut have: Vec<u8>,
    length: Option<u64>,
) -> io::Result<bool> {
    // Copies `count` bytes and returns any read past them.
    async fn exact(
        upstream: &mut Box<dyn Stream>,
        client: &mut TcpStream,
        mut have: Vec<u8>,
        count: u64,
    ) -> io::Result<Vec<u8>> {
        let past = have.split_off(have.len().min(count as usize));
        client.write_all(&have).await?;
        let left = count - have.len() as u64;
        if tokio::io::copy(&mut upstream.take(left), client).await? < left {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        Ok(past)
    }
    // Copies one line of the chunk framing and returns it.
    async fn line(
        upstream: &mut Box<dyn Stream>,
        client: &mut TcpStream,
        have: &mut Vec<u8>,
    ) -> io::Result<Vec<u8>> {
        let mut chunk = [0u8; 8192];
        while !have.contains(&b'\n') {
            let read = upstream.read(&mut chunk).await?;
            if read == 0 || have.len() > HEAD_LIMIT {
                return Err(io::ErrorKind::UnexpectedEof.into());
            }
            have.extend_from_slice(&chunk[..read]);
        }
        let rest = have.split_off(have.iter().position(|byte| *byte == b'\n').unwrap() + 1);
        let line = std::mem::replace(have, rest);
        client.write_all(&line).await?;
        Ok(line)
    }
    let Some(length) = length else {
        loop {
            let size = line(upstream, client, &mut have).await?;
            let size = String::from_utf8_lossy(&size);
            let size = u64::from_str_radix(size.split(';').next().unwrap_or("").trim(), 16)
                .map_err(io::Error::other)?;
            if size == 0 {
                while line(upstream, client, &mut have).await?.len() > 2 {}
                return Ok(have.is_empty());
            }
            have = exact(upstream, client, have, size.saturating_add(2)).await?; // The data and its CRLF.
        }
    };
    Ok(exact(upstream, client, have, length).await?.is_empty())
}

impl Info {
    /// The tunnel's local end is there: the SSH forward's Unix socket, or a relay that is open.
    pub(super) fn reachable(&self) -> bool {
        if self.relay {
            !self.stopped.load(Ordering::SeqCst)
        } else {
            self.socket_path.exists()
        }
    }

    async fn upstream(self: &Arc<Self>, attempt: &Arc<Attempt>) -> io::Result<Box<dyn Stream>> {
        if !self.relay {
            let connected = tokio::time::timeout(
                Duration::from_secs(10),
                UnixStream::connect(&self.socket_path),
            )
            .await;
            return Ok(Box::new(
                connected.map_err(|_| io::Error::from(io::ErrorKind::TimedOut))??,
            ));
        }
        self.down.store(false, Ordering::SeqCst); // Only this attempt's answer counts, never an older one's.
        // Some sandbox proxies relay bytes only after a WebSocket handshake; cores before 0.1.35 know only cloudroom-tunnel.
        // The relay in front of a user's VPS carries only real WebSocket messages and refuses both (#1798): `frames` makes a
        // real handshake, and a Core that answers it sends the same bytes in WebSocket frames. A 400 tries the next name.
        let mut names = *self.names.lock().unwrap();
        for index in 0..names.len() {
            match self.connect(names[index], attempt).await {
                Err(Some(400)) if index + 1 < names.len() => {}
                Err(_) => break,
                Ok(stream) => {
                    names[..=index].rotate_right(1);
                    *self.names.lock().unwrap() = names;
                    return Ok(stream);
                }
            }
        }
        Err(io::Error::other("Preview tunnel refused"))
    }

    /// Each local connection becomes an HTTPS upgrade to the sandbox core, which joins it to the agent's port. The
    /// "websocket" name only gets it through proxies: the bytes are raw, with no WebSocket frames, unless Core answers
    /// `frames` with Sec-WebSocket-Accept (docs/previews.md).
    async fn connect(
        self: &Arc<Self>,
        name: &str,
        attempt: &Arc<Attempt>,
    ) -> std::result::Result<Box<dyn Stream>, Option<u16>> {
        let url = format!(
            "{}/v1/previews/{}/tunnel?device={}",
            self.core.url, self.port, self.device
        );
        let key = (name == "frames").then(|| crate::fs::base64(&random::<16>()));
        let mut request = self
            .direct
            .get(url)
            .header("Connection", "Upgrade")
            .header("Upgrade", if key.is_some() { "websocket" } else { name });
        if let Some(key) = &key {
            request =
                (request.header("Sec-WebSocket-Version", "13")).header("Sec-WebSocket-Key", key);
        }
        for (name, value) in &self.core.headers {
            request = request.header(name, value);
        }
        attempt.fail("the tunnel request got no answer within 10 s");
        let response = tokio::time::timeout(Duration::from_secs(10), request.send())
            .await
            .map_err(|_| None)?
            .map_err(|_| {
                attempt.fail("the tunnel request failed before any answer");
                None
            })?;
        let status = response.status().as_u16();
        attempt.answered.store(status == 409, Ordering::SeqCst);
        attempt.fail(format!("the tunnel request got HTTP {status}"));
        if status == 400 {
            return Err(Some(400));
        }
        self.down.store(status == 409, Ordering::SeqCst);
        if status != 101 {
            return Err(Some(status));
        }
        // A Core that knows frames answers the handshake; an older one opens the raw tunnel without a word.
        let accept = response.headers().get("sec-websocket-accept").cloned();
        let framed = match (&key, &accept) {
            (Some(key), Some(accept))
                if accept.as_bytes() != crate::runtime::terminal::ws_accept(key).as_bytes() =>
            {
                attempt.fail("the tunnel request got a wrong WebSocket answer");
                return Err(None);
            }
            (Some(_), Some(_)) => true,
            _ => false,
        };
        let upgraded = response.upgrade().await.map_err(|_| None)?;
        attempt.fail(OPENED);
        Ok(if framed {
            frames(upgraded, self.clone(), attempt.clone())
        } else {
            Box::new(upgraded)
        })
    }

    /// The readiness probe's own attempt for its connection, else a new one nobody reads (#3896).
    fn attempt(&self, peer: Option<SocketAddr>) -> Arc<Attempt> {
        match &*self.probe.lock().unwrap() {
            Some((probe, attempt)) if peer == Some(*probe) => attempt.clone(),
            _ => Arc::default(),
        }
    }

    /// Whether the browser-facing proxy answers on every loopback for this preview's generation, and what the probe's own
    /// tunnel attempt got (#3896): None once an answer came back, else where it stopped ("" if nowhere yet).
    pub(super) async fn healthy(&self) -> (bool, Option<String>) {
        let mut attempt = Arc::<Attempt>::default();
        let why = |attempt: &Attempt| {
            (!attempt.answered.load(Ordering::SeqCst))
                .then(|| attempt.stage.lock().unwrap().clone())
        };
        if !self.reachable() {
            return (false, why(&attempt));
        }
        for ip in &self.loopbacks {
            attempt = Arc::default();
            let mut stream = None;
            let _probing = Probing(&self.probe); // Dropped before `stream`.
            let check = async {
                let stream =
                    stream.insert(TcpStream::connect(SocketAddr::new(*ip, self.local_port)).await?);
                if self.relay {
                    *self.probe.lock().unwrap() = Some((stream.local_addr()?, attempt.clone()));
                }
                let request = format!(
                    "HEAD / HTTP/1.1\r\nHost: {}\r\nAccept-Encoding: identity\r\n\r\n",
                    self.authority
                );
                stream.write_all(request.as_bytes()).await?;
                let (head, _) = read_head(stream, Vec::new()).await?;
                Ok::<_, io::Error>(Head::parse(&head).is_some_and(|head| {
                    head.get("x-cloudroom-preview") == Some(self.generation.as_str())
                }))
            };
            if !tokio::time::timeout(10 * SECOND, check)
                .await
                .is_ok_and(|ok| ok.is_ok_and(|ok| ok))
            {
                return (false, why(&attempt));
            }
        }
        (true, None)
    }
}

fn random<const N: usize>() -> [u8; N] {
    let mut bytes = [0u8; N];
    let _ = ring::rand::SecureRandom::fill(&ring::rand::SystemRandom::new(), &mut bytes);
    bytes
}

/// One WebSocket frame from this helper, masked as RFC 6455 asks of every client.
fn masked(opcode: u8, data: &[u8]) -> Vec<u8> {
    let mask = random::<4>();
    let mut frame = vec![0x80 | opcode];
    match data.len() {
        size @ 0..=125 => frame.push(0x80 | size as u8),
        size @ 126..=65535 => {
            frame.push(0x80 | 126);
            frame.extend_from_slice(&(size as u16).to_be_bytes());
        }
        size => {
            frame.push(0x80 | 127);
            frame.extend_from_slice(&(size as u64).to_be_bytes());
        }
    }
    frame.extend_from_slice(&mask);
    frame.extend(data.iter().enumerate().map(|(i, byte)| byte ^ mask[i & 3]));
    frame
}

/// The tunnel behind a relay that carries only WebSocket messages (#1798): binary frames to Core, plain bytes to the proxy.
/// Core sends at most 64 KiB a message; a bigger or masked one is a broken relay and ends the tunnel. Nothing on this
/// path pings, so pings get no answer. Either side's close ends both: the relay passes no half-close on.
fn frames(ws: reqwest::Upgraded, info: Arc<Info>, attempt: Arc<Attempt>) -> Box<dyn Stream> {
    let (mine, theirs) = tokio::io::duplex(64 * 1024);
    tokio::spawn(async move {
        let (mut ws_read, mut ws_write) = tokio::io::split(ws);
        let (mut proxy_read, mut proxy_write) = tokio::io::split(theirs);
        // A relay that stops reading for 30 s ends the tunnel, as in Core: this task outlives the proxy's.
        let mut send = async |frame: Vec<u8>| {
            tokio::time::timeout(30 * SECOND, ws_write.write_all(&frame))
                .await
                .is_ok_and(|sent| sent.is_ok())
        };
        let out = async {
            let mut chunk = vec![0; 64 * 1024];
            while let Ok(read @ 1..) = proxy_read.read(&mut chunk).await {
                if !send(masked(0x2, &chunk[..read])).await {
                    return;
                }
            }
            send(masked(0x8, &1000u16.to_be_bytes())).await;
        };
        let back = async {
            let mut chunk = vec![0; 64 * 1024];
            loop {
                let mut head = [0u8; 2];
                ws_read.read_exact(&mut head).await?;
                let size = match head[1] & 0x7f {
                    126 => u64::from(ws_read.read_u16().await?),
                    127 => ws_read.read_u64().await?,
                    size => u64::from(size),
                };
                let opcode = head[0] & 0x0f;
                if head[1] & 0x80 != 0 || size > 1 << 20 || opcode >= 0x8 && size > 125 {
                    return io::Result::Ok(());
                }
                let mut left = size as usize;
                if opcode == 0x8 {
                    ws_read.read_exact(&mut chunk[..left]).await?;
                    let code = chunk[..left.min(2)]
                        .iter()
                        .fold(0u16, |code, byte| code << 8 | u16::from(*byte));
                    // Core's refusal: 4000 + the HTTP status, 4409 when nothing listens on the port.
                    if left >= 2 && (4100..4600).contains(&code) {
                        attempt.answered.store(code == 4409, Ordering::SeqCst);
                        info.down.store(code == 4409, Ordering::SeqCst);
                        attempt.fail(format!("the tunnel request got HTTP {}", code - 4000));
                    }
                    return Ok(());
                }
                while left > 0 {
                    let read = ws_read.read(&mut chunk[..left.min(64 * 1024)]).await?;
                    if read == 0 {
                        return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
                    }
                    if opcode < 0x3 {
                        proxy_write.write_all(&chunk[..read]).await?;
                    }
                    left -= read;
                }
            }
        };
        tokio::select! {
            _ = out => {}
            _ = back => {}
        }
    });
    Box::new(mine)
}

#[cfg(test)]
pub(super) async fn test_proxy(
    socket_path: PathBuf,
    generation: &str,
) -> (Arc<Info>, Vec<JoinHandle<()>>) {
    let (listeners, local_port) = listen(0).await.unwrap();
    let core = Core {
        url: "http://127.0.0.1:9".into(),
        headers: Vec::new(),
        sandbox: false,
        thread: None,
        key: (String::new(), String::new()),
        config: Value::Null,
        connection: Value::Null,
    };
    let info = Arc::new(Info {
        core,
        port: 3000,
        generation: generation.into(),
        local_port,
        relay: false,
        reuse: true,
        authority: format!("p3000-test.localhost:{local_port}"),
        loopbacks: listeners
            .iter()
            .map(|listener| listener.local_addr().unwrap().ip())
            .collect(),
        socket_path,
        device: "test".into(),
        direct: reqwest::Client::new(),
        stopped: AtomicBool::new(false),
        down: AtomicBool::new(false),
        names: Mutex::new(["websocket", "frames", "cloudroom-tunnel"]),
        probe: Mutex::default(),
    });
    let tasks = listeners
        .into_iter()
        .map(|listener| tokio::spawn(serve(listener, info.clone())))
        .collect();
    (info, tasks)
}

#[cfg(test)]
impl Info {
    pub(super) fn authority(&self) -> &str {
        &self.authority
    }
}
