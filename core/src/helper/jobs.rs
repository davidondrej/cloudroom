//! Mac access (ADR 0113, levels in ADR 0186): commands from the user's cloud agents run as this user, only while
//! enabled. Every rule and message here matches client.py's MacJobs.

use super::net::{self, Core, Error, Result, Shared};
use super::{base64, hex, home, private_json, text, unhex};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::ffi::{CStr, c_char};
use std::os::unix::fs::DirBuilderExt;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub(super) const LEVELS: [&str; 4] = ["off", "read-only", "ask", "full"];
pub(super) const LIMIT: usize = 16 * 1024 * 1024;
// A sandbox's agent has root, so it can answer in place of Core: the helper keeps no more than a real Core sends. The
// longest job line comes from cores up to 0.1.75, which send a job's input inside it as hex, beside a 64 KiB command
// that JSON escaping can make 6 times longer.
pub(super) const LINE: usize = 2 * LIMIT + 1024 * 1024;
// Hex characters per result request: some sandbox proxies drop requests over about 8 MB,
// and each part must upload within POST on a slow home connection.
const PART: usize = 1024 * 1024;
const POST: Duration = Duration::from_secs(60);
const SCRIPT_TYPES: [&str; 10] = [
    "sh", "bash", "zsh", "py", "js", "mjs", "cjs", "ts", "rb", "pl",
];
const SCRIPT_LIMIT: usize = 8000;
const SCRIPT_SEP: &str = "\n\n---\n\n";
const SCRIPT_CUT: &str = "\n...\n";
const SCRIPT_MAX_FILES: usize = 32;
// Read-only commands may create and swap paths here (READ_ONLY: copy staging, their own temp folder, bash's sh-thd-N),
// so agents can change things in it without asking (in_temp).
pub(super) const PRIVATE_TMP: &str = "/private/tmp";
// Why a push into /tmp failed: it runs read-only (as_copy), as in client.py.
const PUSH_HINT: &[u8] = b"\nCloudroom: a push into /tmp runs read-only, so it can land only in /tmp/cloudroom.NAME. Push there instead, such as `room-cli mac push FILE /tmp/cloudroom.NAME/`, or to a folder outside /tmp.\n";
/// Why a local device failed with "No route to host" on macOS (#2764), as in client.py.
pub(super) const LOCAL_NETWORK_HINT: &str = "\nCloudroom: on macOS 15 or later, if this host is on the Mac's local network, macOS may be blocking Cloudroom's Local Network access (the router often still answers). Ask the user to turn on Cloudroom in System Settings → Privacy & Security → Local Network, then try again.\n";
const NOT_APPROVED: &str =
    "The user did not approve this command on their Mac. Do not retry it unless they ask you to.";
const CHANGED: &str = "The folder changed after it was approved, so this command did not run.";
// A command whose sandbox slept (or went Off) never starts: it would change the Mac with nobody to read the result.
const UNWANTED: &str =
    "The Mac stopped taking commands from this sandbox, so this command did not run.";
const STOPPED: &str =
    "The sandbox stopped while the approval was open, so this command did not run.";

/// The real path of the folder a command would run in, and its identity. The OS opens the path as given, so `..` never
/// skips a missing part, and its real path must be that same folder. The error is the one starting there would give.
pub(super) fn real_folder(path: &Path) -> std::result::Result<(String, [u64; 2]), String> {
    use std::os::unix::fs::MetadataExt;
    let info = std::fs::metadata(path).map_err(|error| error.to_string())?;
    if !info.is_dir() {
        return Err(std::io::Error::from_raw_os_error(20).to_string()); // ENOTDIR
    }
    let real = disk_path(path).unwrap_or_else(|| realpath(path));
    match std::fs::metadata(&real) {
        Ok(same) if (same.dev(), same.ino()) == (info.dev(), info.ino()) => Ok((
            real.to_string_lossy().into_owned(),
            [info.dev(), info.ino()],
        )),
        _ => {
            Err("The folder changed while the Mac checked it, so this command did not run.".into())
        }
    }
}

/// macOS: an open folder's real path in the letter case stored on disk, as `pwd -P` shows it (F_GETPATH). realpath
/// keeps the typed case, such as ~/CODE for ~/code. None if it can't tell.
#[cfg(target_os = "macos")]
pub(super) fn disk_path(path: &Path) -> Option<PathBuf> {
    use std::os::unix::fs::OpenOptionsExt;
    // Only a folder: a FIFO swapped in at this path would block the open forever.
    const O_DIRECTORY: i32 = 0x100000;
    let folder = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(O_DIRECTORY)
        .open(path)
        .ok()?;
    fd_path(&folder)
}

#[cfg(not(target_os = "macos"))]
pub(super) fn disk_path(_: &Path) -> Option<PathBuf> {
    None
}

/// An open file's real path: macOS's F_GETPATH, or Linux's /proc. None if it can't tell.
fn fd_path(file: &std::fs::File) -> Option<PathBuf> {
    use std::os::unix::io::AsRawFd;
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::ffi::OsStrExt;
        unsafe extern "C" {
            fn fcntl(fd: i32, command: i32, ...) -> i32;
        }
        const F_GETPATH: i32 = 50;
        let mut buffer = [0u8; 1024]; // MAXPATHLEN
        if unsafe { fcntl(file.as_raw_fd(), F_GETPATH, buffer.as_mut_ptr()) } == -1 {
            return None;
        }
        let end = buffer.iter().position(|&byte| byte == 0)?;
        (end > 0).then(|| PathBuf::from(std::ffi::OsStr::from_bytes(&buffer[..end])))
    }
    #[cfg(not(target_os = "macos"))]
    std::fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd())).ok()
}

/// Whether a path, or a folder above it, is `tmp` (PRIVATE_TMP). Folders compare by identity, never by name, so /tmp,
/// other letter case, other Unicode spellings, and links into it all count, as does a path that doesn't exist yet.
/// Nothing counts where `tmp` doesn't exist (Linux, Windows). Same answer as client.py's in_temp.
pub(super) fn in_temp(path: &Path, tmp: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let id = |path: &Path| {
        std::fs::metadata(path)
            .ok()
            .map(|info| (info.dev(), info.ino()))
    };
    id(tmp).is_some_and(|tmp| path.ancestors().any(|path| id(path) == Some(tmp)))
}
// A push's own tar. macOS's bsdtar refuses `..` and writing through symlinks, even when PATH puts GNU tar first.
const COPY_TAR: &str = if cfg!(target_os = "macos") {
    "/usr/bin/tar"
} else {
    "tar"
};
// Permissions in octal, one line per path, through links. On macOS its own stat, even when PATH puts GNU's first.
const COPY_MODE: &str = if cfg!(target_os = "macos") {
    "/usr/bin/stat -Lf %OLp"
} else {
    "stat -Lc %a"
};
// Long listings through links, where an access control list (ACL) shows as a + after the mode. On macOS a @ for extended
// attributes hides that +, so also its entries, each on its own line.
const COPY_ACL: &str = if cfg!(target_os = "macos") {
    "/bin/ls -ldeL"
} else {
    "ls -ldL"
};
const SIGTERM: i32 = 15;
const SIGKILL: i32 = 9;

// Read-only commands (ADR 0186): no file writes outside their own temp folder (TEMP, their TMPDIR) and copy staging
// (/tmp/cloudroom.*, a pull's /tmp/cloudroom-copy-*), so they can't take over other programs' temp files or sockets, like
// tmux's (#1933). Apple's bash 3.2 ignores TMPDIR for here-documents, so it may also create and remove its own
// /tmp/sh-thd-N, but never write into one that exists (another program's, while it reads it). bash picks that folder
// with access(W_OK), which Seatbelt answers with file-write-data on the folder itself, so /private/tmp alone gets that:
// it can't create, rename or remove anything there, since those check the entry's own path. They can listen on Unix
// sockets only in their own temp folder. No signals to other processes, and no tools that drive apps, system settings
// or the Keychain. Beyond those, they cannot run programs from the temp folders, open apps or URLs through Launch
// Services, send Apple Events, create launchd jobs, write preferences through cfprefsd, or talk to Keychain daemons
// (trustd stays open for HTTPS).
// Nothing they start outlives them (end). They also cannot reach this Mac's own servers and sockets or read Cloudroom's
// folders beyond its tools (hidden_folders), so they cannot act through the app, its tokens or its browser's logins
// (ADR 0260), nor the user's own keys (USER_KEYS). The internet works. Seatbelt's localhost misses IPv4-mapped IPv6, so
// IPv6 is blocked outright and clients fall back to IPv4.
const READ_ONLY: &str = r##"(version 1)(allow default)(deny file-write*)(allow file-write* (subpath (param "TEMP")) (regex #"^/private/tmp/cloudroom\.") (regex #"^/private/tmp/cloudroom-copy-") (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper") (regex #"^/dev/tty") (regex #"^/dev/fd/"))(allow file-write-create file-write-unlink (regex #"^/private/tmp/sh-thd-[0-9]+$"))(allow file-write-data (literal "/private/tmp"))(deny signal (target others))(deny mach-priv-task-port (target others))(deny file-mount)(deny process-exec (literal "/usr/bin/osascript") (literal "/usr/bin/open") (literal "/usr/bin/shortcuts") (literal "/usr/bin/automator") (literal "/bin/launchctl") (literal "/usr/bin/tccutil") (literal "/usr/bin/defaults") (literal "/usr/bin/security") (regex #"/git-credential-osxkeychain$") (regex #"/docker-credential-osxkeychain$") (regex #"/docker-credential-desktop$"))(deny process-exec (subpath "/private/tmp") (subpath "/private/var/folders"))(deny mach-lookup (global-name "com.apple.coreservices.launchservicesd") (global-name "com.apple.coreservices.appleevents") (global-name "com.apple.lsd.open") (global-name "com.apple.lsd.openurl") (global-name "com.apple.lsd.modifydb") (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.securityd.general") (global-name "com.apple.securityd.sos") (global-name "com.apple.securityd.ckks") (global-name "com.apple.securityd.systemkeychain") (global-name "com.apple.secd") (global-name "com.apple.security.octagon") (global-name "com.apple.security.kcsharing") (global-name "com.apple.security.agent") (global-name "com.apple.security.agent.login") (global-name "com.apple.security.authhost") (global-name "com.apple.security.swcagent") (global-name "com.apple.ctkd.token-client"))(deny appleevent-send)(deny job-creation)(deny user-preference-write)(deny network-outbound (remote ip4 "localhost:*") (remote ip6 "*:*") (remote unix-socket))(allow network-outbound (literal "/private/var/run/mDNSResponder"))(deny network-bind (local unix-socket (path-regex #"^/")))(allow network-bind (subpath (param "TEMP")))"##;
// Cloudroom's own tools stay readable in its hidden data folder.
pub(super) const READ_ONLY_TOOLS: &str = r#"(allow file-read* (literal (param "DATA")) (subpath (param "DATA_BIN")) (subpath (param "DATA_HARNESS")))"#;
// Older machine installers kept the relay key in a temp file, and an interrupted install left it behind.
pub(super) const READ_ONLY_OLD_KEYS: &str = r##"(regex #"/bb-app\.[^/]+/access\.curl$")"##;
// The desktop app's name on each release channel. Its Electron profile, ~/Library/Application Support/NAME, holds the
// built-in browser's logins (Electron keeps cookies in plain text) and the app's own sessions. As client.py's.
const DESKTOP_APPS: [&str; 3] = ["Cloudroom", "Cloudroom Nightly", "Cloudroom Dev"];
// The user's own SSH, cloud, GitHub, Docker and Keychain logins (ADR 20261223-132238). As client.py's.
pub(super) const USER_KEYS: &str = ".ssh .aws .azure .gnupg .kube .netrc .git-credentials .config/gh .config/gcloud .docker/config.json Library/Keychains";
const ASK: &str = "on run argv\nactivate\ndisplay dialog (item 1 of argv) with title \"Cloudroom\" buttons {\"Allow\", \"Allow for this sandbox\", \"Deny\"} default button \"Deny\" cancel button \"Deny\" with icon caution giving up after (item 2 of argv as integer)\nreturn button returned of result\nend run";

const OFF: &str = "Mac access is off.";
const LIMITED: &str = "This sandbox has only the API keys picked for its Cloud loop, so it can't use the Mac. Do not retry. If the loop needs the Mac, turn on Mac access in its loop settings (or `room-cli loop update ID --allow-mac`). That applies from its next run.";
const NO_MAC: &str = "Mac access is turned off for this Cloud loop. Do not retry. If the loop needs the Mac, turn on Mac access in its loop settings (or `room-cli loop update ID --allow-mac`). That applies from its next run.";
/// How long after asking the website's answer on a sandbox stands (`Jobs::limited`): a teammate typing in the thread
/// takes its Mac access away mid-wake, and the website waits as long before it delivers their first message
/// (`MAC_KEEP_MS` in web/lib/thread-metadata.ts). As client.py's.
const SCOPE_KEEP: Duration = Duration::from_secs(5);
/// A loop's denial stands less: the user's chat card can lift it mid-wake, and Core tries again 2.2 s after it
/// (core/src/mac/mod.rs).
const NO_MAC_CACHE: Duration = Duration::from_secs(2);
const ENVIRONMENT: &str = "This thread runs in a named Cloud environment, which keeps its logins and API keys apart from the Mac's, so it can't use the Mac. Do not retry. If the work needs the Mac, the user can run it in a Local thread or in a Cloud thread in the Default environment.";
/// Why the website's check on a sandbox failed (`Jobs::limited`), as its agent reads it: no answer in time, a refused
/// sign-in, no such sandbox, or anything else. Never the API keys, never only "try again" (#5682). As client.py's.
const CHECK_SLOW: &str = "Cloudroom did not confirm access in time. The command did not run. Try again once. If it still fails, ask the user to check the computer's internet connection, VPN or proxy.";
const CHECK_SIGNED_OUT: &str = "Cloudroom could not verify the sign-in on this computer. The command did not run. Ask the user to sign in again before retrying.";
const CHECK_UNKNOWN: &str = "Cloudroom has no sandbox for this thread on the signed-in account. The command did not run. Ask the user to check which account is signed in on this computer.";
const CHECK_FAILED: &str = "Cloudroom could not confirm access for this sandbox. The command did not run. If this keeps happening, ask the user to restart Cloudroom on their computer.";
/// `mac status` asks the website again about a failed check at most this often per sandbox, and waits for it at most
/// `RECHECK_WAIT`, well within Core's 10 s for an answer (#5682). As client.py's.
const RECHECK: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 10 });
const RECHECK_WAIT: Duration = Duration::from_secs(6);
const BAD_COPY: &str = "This copy has a name or place the Mac cannot use, so nothing was copied.";
pub(super) const STAGED_CHANGED: &str =
    "The staged copy on the Mac changed after it was checked, so nothing was copied. Try again.";
pub(super) const STAGED_UNCHECKED: &str = "This sandbox's room-cli is too old to send the SHA-256 that Ask first needs for a copy over 16 MiB, so nothing was copied. Push 16 MiB or less at a time, or try again after this sandbox next wakes, which updates it.";
// Core's biggest copy (transfer.rs MAX), in at most 256 pieces.
const STAGED_MAX: u64 = 2048 * 1024 * 1024;
#[cfg(target_os = "macos")]
const O_NONBLOCK: i32 = 0x4;
#[cfg(not(target_os = "macos"))]
const O_NONBLOCK: i32 = 0o4000;
const UNCONTAINED: &str =
    "This Mac can't make sure a read-only command leaves nothing running, so it did not run.";

type Key = (String, String);
/// `scope`'s answer, when it was asked, and `woke`'s mtime then (`Jobs::limited`).
type CachedScope = (
    Option<&'static str>,
    (Instant, SystemTime),
    Option<SystemTime>,
);

/// A sandbox's `mac status` re-check (`Jobs::pong`) while it runs, until it ends, however it ends.
struct Rechecking(Arc<Jobs>, Key);
impl Drop for Rechecking {
    fn drop(&mut self) {
        self.0.rechecking.lock().unwrap().remove(&self.1);
    }
}

/// Whether an answer asked at `asked` still stands `keep` on, by both clocks: the wall clock goes on while the Mac
/// sleeps, and `Instant` never goes back. As client.py's.
pub(super) fn standing(asked: (Instant, SystemTime), keep: Duration) -> bool {
    asked.0.elapsed() < keep && asked.1.elapsed().is_ok_and(|age| age < keep)
}

/// Why the website's row keeps a sandbox off the Mac, or None (`Jobs::limited`). A named Cloud environment
/// (non-null `environment`, ADR 20261201-163000) never uses the Mac. Otherwise `allow_mac` (when the website sends it)
/// decides independently of `secrets`; older websites without `allow_mac` fall back to `secrets == null` (ADR 0342).
pub(super) fn scope(answer: &Value) -> Result<Option<&'static str>> {
    if answer["found"] == json!(false) {
        return Err(Error::value(CHECK_UNKNOWN));
    }
    let (Some(secrets), Some(environment)) = (answer.get("secrets"), answer.get("environment"))
    else {
        return Err(Error::value("Unconfirmed sandbox scope"));
    };
    let allow_mac = match answer.get("allow_mac") {
        None => None,
        Some(Value::Bool(v)) => Some(*v),
        Some(_) => return Err(Error::value("Unconfirmed sandbox scope")),
    };
    if answer["found"] != json!(true)
        || !(secrets.is_null() || secrets.is_array())
        || !(environment.is_null() || environment.as_str().is_some_and(|id| !id.is_empty()))
    {
        return Err(Error::value("Unconfirmed sandbox scope"));
    }
    Ok(if !environment.is_null() {
        Some(ENVIRONMENT)
    } else if let Some(allowed) = allow_mac {
        (!allowed).then_some(NO_MAC)
    } else if !secrets.is_null() {
        Some(LIMITED)
    } else {
        None
    })
}

/// `NO_MAC` and `LIMITED` as Core tells the agent: a child started with `--secrets` is no loop.
pub(crate) const KEPT_OFF: &str = "This thread has no access to the user's computer. Do not retry. A loop gets it in its settings (`room-cli loop update ID --allow-mac`) from its next run, a child thread when it starts (`room-cli thread spawn --allow-mac`).";

/// `scope`'s refusal for Core's `mac status` and `mac run` while the Mac is away (#4152). None for an unconfirmed answer.
pub(crate) fn refusal(answer: &Value) -> Option<&'static str> {
    let why = scope(answer).ok().flatten()?;
    Some(if why == ENVIRONMENT { why } else { KEPT_OFF })
}

/// Older setups stored on/off; on meant full access.
pub(super) fn level(config: &Value) -> &'static str {
    match &config["macAccess"] {
        Value::Bool(true) => "full",
        Value::String(value) => LEVELS
            .iter()
            .find(|level| *level == value)
            .copied()
            .unwrap_or("off"),
        _ => "off",
    }
}

fn rank(level: &str) -> usize {
    LEVELS.iter().position(|known| *known == level).unwrap_or(0)
}

/// The level the app saved, which setup may not have applied yet, or None without an app. Unreadable means off.
pub(super) fn saved_level(config: &Value) -> Option<&'static str> {
    let file =
        Path::new(text(config, "connectionFile")?).with_file_name("cloudroom-mac-access.json");
    let raw = match std::fs::read_to_string(file) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
        Err(_) => return Some("off"),
    };
    match serde_json::from_str::<Value>(&raw) {
        Ok(Value::Object(saved)) => {
            let value = saved.get("level").cloned().unwrap_or(Value::Bool(
                saved.get("enabled") == Some(&Value::Bool(true)),
            ));
            Some(level(&json!({"macAccess": value})))
        }
        _ => Some("off"),
    }
}

/// Whether Jev Mac-command security review is enabled in Settings -> Privacy.
/// Defaults to true only when the file does not exist; fails closed on read or parse errors.
fn review_enabled(config: &Value) -> bool {
    let Some(file) = text(config, "connectionFile") else {
        return false;
    };
    let path = Path::new(file).with_file_name("cloudroom-mac-review.json");
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return true,
        Err(_) => return false,
    };
    match serde_json::from_str::<Value>(&raw) {
        Ok(Value::Object(saved)) => saved.get("enabled") == Some(&Value::Bool(true)),
        _ => false,
    }
}

/// Python's truthiness, for job fields.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(items) => !items.is_empty(),
        Value::Object(items) => !items.is_empty(),
    }
}

/// Python's `os.path.realpath`: links resolved as far as the path exists, `..` after them.
pub(super) fn realpath(path: &Path) -> PathBuf {
    fn join(mut base: PathBuf, rest: &Path, depth: u32) -> PathBuf {
        if rest.is_absolute() {
            base = PathBuf::from("/");
        }
        for part in rest.components() {
            match part {
                Component::ParentDir => {
                    base.pop();
                }
                Component::Normal(name) => {
                    let next = base.join(name);
                    base = match std::fs::read_link(&next) {
                        Ok(target) if depth < 40 => join(base, &target, depth + 1),
                        _ => next,
                    };
                }
                _ => {}
            }
        }
        base
    }
    join(PathBuf::from("/"), path, 0)
}

/// `~` and `~/…` start at the home folder, as `os.path.expanduser`.
fn expanduser(text: &str, home: &Path) -> PathBuf {
    match text.strip_prefix('~') {
        Some("") => home.to_owned(),
        Some(rest) if rest.starts_with('/') => home.join(rest.trim_start_matches('/')),
        _ => PathBuf::from(text),
    }
}

/// Python's `shlex.quote`.
pub(crate) fn quote(text: &str) -> String {
    if text.is_empty() {
        return "''".into();
    }
    if text
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "@%+=:,./-_".contains(c))
    {
        return text.into();
    }
    format!("'{}'", text.replace('\'', "'\"'\"'"))
}

/// Python's `urllib.parse.quote`.
fn quote_url(text: &str) -> String {
    text.bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"_.-~/".contains(&byte) {
                (byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

fn thousands(number: usize) -> String {
    let digits = number.to_string();
    let mut out = String::new();
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

/// Python's `str.isprintable`: not a control, format, separator (other than space), private-use or unassigned character.
fn printable(c: char) -> bool {
    let code = c as u32;
    let hidden = c.is_control()
        || matches!(code, 0xad | 0x600..=0x605 | 0x61c | 0x6dd | 0x70f | 0x890..=0x891 | 0x8e2 | 0x180e | 0x200b..=0x200f | 0x202a..=0x202e | 0x2060..=0x2064 | 0x2066..=0x206f | 0xfeff | 0xfff9..=0xfffb | 0x110bd | 0x110cd | 0x13430..=0x1343f | 0x1bca0..=0x1bca3 | 0x1d173..=0x1d17a | 0xe0001 | 0xe0020..=0xe007f)
        || matches!(
            code,
            0xa0 | 0x1680 | 0x2000..=0x200a | 0x2028 | 0x2029 | 0x202f | 0x205f | 0x3000
        )
        || matches!(code, 0xe000..=0xf8ff | 0xf0000..=0x10ffff | 0xfdd0..=0xfdef | 0x40000..=0xdffff)
        || code & 0xfffe == 0xfffe;
    !hidden
}

/// Python's `unicode_escape` for one character.
fn escape(c: char) -> String {
    match c {
        '\t' => "\\t".into(),
        '\n' => "\\n".into(),
        '\r' => "\\r".into(),
        c if (c as u32) < 0x100 => format!("\\x{:02x}", c as u32),
        c if (c as u32) < 0x10000 => format!("\\u{:04x}", c as u32),
        c => format!("\\U{:08x}", c as u32),
    }
}

/// The part of an agent's text the Ask first popup shows, and how many characters it leaves out. Characters the popup
/// could hide or show as something else, like \r or a right-to-left mark, show as escapes such as \u202e. Only \n breaks
/// lines, and with `lines` at 1 it is escaped too.
pub(super) fn visible(text: &str, chars: usize, lines: usize) -> (String, usize) {
    let (mut chars, mut lines) = (chars as i64, lines as i64);
    let keep = lines > 1;
    let (mut shown, mut count) = (String::new(), 0);
    for c in text.chars() {
        let piece = if printable(c) || keep && c == '\n' {
            c.to_string()
        } else {
            escape(c)
        };
        lines -= i64::from(piece == "\n");
        chars -= piece.chars().count() as i64;
        if chars < 0 || lines == 0 {
            break;
        }
        shown.push_str(&piece);
        count += 1;
    }
    (shown, text.chars().count() - count)
}

/// Agent text under its label in the Ask first popup: its lines are indented, and the popup's own lines are not.
fn block(text: &str) -> String {
    format!("    {}", text.replace('\n', "\n    "))
}

/// What the Ask first popup says. The command comes first, and the folder after it on one line, so a folder name can't
/// pose as the command. Hidden parts still run: warn above them, where padding can't push the warning out of view. A
/// push shows only where its one item lands, because the command built here places nothing else (#222).
pub(super) fn popup_text(job: &Value, home: &Path) -> String {
    if truthy(&job["copy"]) {
        let place = job["place"][0].as_str().unwrap_or_default();
        let home = home.to_string_lossy();
        let shown = match place.strip_prefix(&format!("{home}/")) {
            Some(rest) => format!("~/{rest}"),
            None => place.to_owned(),
        };
        let (lands, cut) = visible(&shown, 300, 1);
        let note = if job["place"][1].as_bool() == Some(true) {
            "It replaces a file with the same name there, and merges into a folder with the same name."
        } else {
            "It gets this new name."
        };
        let ellipsis = if cut > 0 { "…" } else { "" };
        return format!(
            "A cloud agent wants to copy a file or folder to your Mac.\n\nCopy to: {lands}{ellipsis}\n\nOnly this one item is copied. {note}"
        );
    }
    let raw = job["command"].as_str().unwrap_or_default();
    let (command, hidden) = visible(raw.trim_end(), 600, 10);
    let mut warnings = if hidden > 0 {
        format!(
            "Warning: {} more characters of this command are not shown, and will also run.\n\n",
            thousands(hidden)
        )
    } else {
        String::new()
    };
    // The folder is the real path the command runs in (refusal resolves it), so `.`, `..` and links can't hide it.
    let cwd = job["cwd"]
        .as_str()
        .filter(|cwd| !cwd.is_empty())
        .unwrap_or("~");
    let shown = match Path::new(cwd).strip_prefix(home) {
        Ok(rest) if rest.as_os_str().is_empty() => "~".to_owned(),
        Ok(rest) => format!("~/{}", rest.to_string_lossy()),
        _ => cwd.to_owned(),
    };
    let (folder, cut) = visible(&shown, 200, 1);
    if cut > 0 {
        warnings += &format!(
            "Warning: {} more characters of the folder are not shown.\n\n",
            thousands(cut)
        );
    }
    if ["/tmp", "/var/folders", "TMPDIR"]
        .iter()
        .any(|word| raw.contains(word))
        || in_temp(Path::new(cwd), Path::new(PRIVATE_TMP))
    {
        warnings += "Warning: the command uses files in a temp folder. Cloud agents can change those without asking, and they are not shown.\n\n";
    }
    let mut text = format!(
        "Command:\n{}\n\nFolder: {folder}{}",
        block(&command),
        if cut > 0 { "…" } else { "" }
    );
    if let Some(stdin) = job["stdin"].as_str().filter(|stdin| !stdin.is_empty()) {
        let data = unhex(stdin)
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .map(|data| data.trim_end().to_owned())
            .filter(|data| !data.contains('\0'));
        match data {
            Some(data) => {
                let (script, hidden) = visible(&data, 1000, 20);
                let count = data.matches('\n').count() + 1;
                let plural = if count != 1 { "s" } else { "" };
                let all = if hidden == 0 { ", all shown" } else { "" };
                text += &format!(
                    "\n\nInput ({} line{plural}{all}):\n{}",
                    thousands(count),
                    block(&script)
                );
                if hidden > 0 {
                    warnings += &format!(
                        "Warning: {} more characters of its input are not shown, and will also run.\n\n",
                        thousands(hidden)
                    );
                }
            }
            None => {
                warnings += &format!(
                    "Warning: the command also reads {} bytes of input that cannot be shown, such as an archive. What it changes can depend on that input.\n\n",
                    thousands(stdin.len() / 2)
                );
            }
        }
    }
    format!("A cloud agent wants to change your Mac.\n\n{warnings}{text}")
}

/// The command for a `room-cli mac push` (#222), built here from the job's names, never from the sandbox's command.
/// Returns it with where the item lands, whether that is inside a folder, and whether it is in a temp folder. See
/// client.py's copy_command for why each step is there; the shell text is the same.
pub(super) fn copy_command(
    copy: &Value,
    home: &Path,
    tmp: &Path,
) -> std::result::Result<(String, String, bool, bool), ()> {
    let (Some(name), Some(to)) = (copy["name"].as_str(), copy["to"].as_str()) else {
        return Err(());
    };
    let to_length = to.chars().count();
    if !(0 < to_length
        && to_length <= 4096
        && !["", ".", ".."].contains(&name)
        && !name.contains('/')
        && !name.contains('\0')
        && !to.contains('\0')
        && name.len() <= 255)
    {
        return Err(());
    }
    let staged = match &copy["staged"] {
        Value::Null => None,
        Value::String(staged) => {
            let rest = staged.strip_prefix("/tmp/cloudroom.").ok_or(())?;
            if rest.is_empty() || !rest.chars().all(|c| c.is_ascii_alphanumeric()) {
                return Err(());
            }
            Some(staged.as_str())
        }
        _ => return Err(()),
    };
    let home = home.to_string_lossy();
    let joined = if to == "~" || to.starts_with("~/") {
        format!("{home}{}", &to[1..])
    } else {
        to.to_owned()
    };
    let path = if joined.starts_with('/') {
        joined
    } else {
        format!("{home}/{joined}")
    };
    let inside = to.ends_with('/') || Path::new(&path).is_dir();
    let (folder, last) = if inside {
        (path.clone(), name.to_owned())
    } else {
        let split = path.rfind('/').unwrap_or(0);
        let head = path[..=split].trim_end_matches('/');
        (
            if head.is_empty() {
                "/".to_owned()
            } else {
                head.to_owned()
            },
            path[split + 1..].to_owned(),
        )
    };
    let folder = realpath(Path::new(&folder)).to_string_lossy().into_owned();
    if ["", ".", ".."].contains(&last.as_str()) {
        return Err(());
    }
    let place = if folder == "/" {
        format!("/{last}")
    } else {
        format!("{folder}/{last}")
    };
    // Anywhere in /tmp, whatever its name (#1933): read-only commands can swap paths there.
    let temp = in_temp(Path::new(&place), tmp);
    let taken = r#"{ [ ! -e "$to" ] && [ ! -L "$to" ] || taken; }"#;
    let mut command = format!(
        "b={}; n={}; to={}; s={}; ",
        quote(&folder),
        quote(name),
        quote(&place),
        staged.unwrap_or("")
    );
    command +=
        r#"taken() { printf '%s already exists; nothing was copied\n' "$to" >&2; return 1; }; "#;
    if !inside {
        command += &format!("{taken} || exit 1; ");
    }
    // One that runs read-only unpacks where its sandbox may write (READ_ONLY's /tmp/cloudroom.*). Others use a hidden
    // name read-only commands can't write.
    let scratch = if temp { "cloudroom." } else { ".cloudroom." };
    command += &format!(
        r#"mkdir -p -- "$b" && x=$(mktemp -d "$b/{scratch}XXXXXX") && mkdir -- "$x/i" || exit 1; "#
    );
    command +=
        r#"clean() { find "$x" -type d -exec chmod u+rwx {} + 2>/dev/null; rm -rf "$x" $s; }; "#;
    command += "trap 'clean; exit 1' HUP INT TERM; ";
    // Probe a scratch file on the destination drive. Some WSL mounts refuse to restore timestamps (#686).
    command += r#"mtime=; preserve=-p; touch -t 200001010000 "$x/time" 2>/dev/null || { mtime=-m; preserve=; }; "#;
    // A staged copy comes on stdin too: the helper reads and checks its pieces itself (staged_archive).
    command += &format!(r#"{COPY_TAR} $mtime -xzf - -C "$x/i"; c=$?; "#);
    // Exactly one item, named $n. Entries are counted by NUL, since a name may hold a line break. Each refusal says which
    // check failed, and an extra entry is named, so a report shows what the Mac's unpack added (#3180).
    command += r#"if [ $c = 0 ]; then if ! { [ -e "$x/i/$n" ] || [ -L "$x/i/$n" ]; }; then "#;
    command += r#"printf 'The copy did not hold %s, so nothing was copied\n' "$n" >&2; c=1; "#;
    command += r#"elif ! find "$x/i" -mindepth 1 -maxdepth 1 -print0 >"$x/l"; then echo "Could not list the copy, so nothing was copied" >&2; c=1; "#;
    command += r#"elif [ $(( $(tr -dc '\000' <"$x/l" | wc -c) )) != 1 ]; then "#;
    command += r#"printf 'The copy held other files, so nothing was copied: %s\n' "$(ls -A -- "$x/i" | head -n 5 | tr '\n' ' ')" >&2; c=1; fi; fi; "#;
    command += "if [ $c = 0 ]; then ";
    // The sandbox makes every file private, so its modes never count (#1066). New files and folders get this Mac's own
    // (its umask), and executables stay executable. Any failed stat or chmod fails the push before it places anything.
    command += r#"[ -L "$x/i/$n" ] || chmod -R '=rwX' "$x/i/$n" || { clean; exit 1; }; "#;
    // A hard-linked file that replaces one here first gets its own copy, so its modes can't reach a linked file.
    command += r#"find "$x/i/$n" -type f -links +1 -exec sh -c 'h=$1/h p=$2 t=$3 preserve=$4; shift 4; for f; do d=$t${f#"$p"}; "#;
    command += r#"[ ! -e "$d" ] || { cp $preserve -- "$f" "$h" && mv -f -- "$h" "$f"; } || exit; done' sh "$x" "$x/i/$n" "$to" "$preserve" {} + "#;
    // A file that replaces one here, even through a link, gets its modes, so it is never more readable. The owner can
    // always read, and an executable runs wherever readable. One stat for each batch, then one chmod per mode for the
    // files whose mode changes. One with an ACL stops the push, named: the new file would drop it, and its group bits,
    // which on Linux show the ACL's mask, would let its whole group read it. One listing for each batch.
    command += r#"|| { clean; exit 1; }; find "$x/i/$n" -type f -exec sh -c 'x=$1 p=$2 t=$3 e="^.{10}[+]|^ [0-9]+: "; shift 3; for f; do d=$t${f#"$p"}; "#;
    command += &format!(
        r#"if [ -f "$d" ]; then printf "%s\0" "$d" >&3; else d=$f; fi; printf "%s\0" "$d" "$f"; done 3>"$x/r" | xargs -0 {COPY_MODE} >"$x/s" || exit; "#
    );
    command += &format!(
        r#"[ ! -s "$x/r" ] || {{ xargs -0 {COPY_ACL} <"$x/r" >"$x/a" || exit; ! grep -Eq "$e" "$x/a" || for f; do d=$t${{f#"$p"}}; "#
    );
    command += &format!(
        r#"[ -f "$d" ] && {COPY_ACL} "$d" | grep -Eq "$e" && {{ printf "%s has an access control list (ACL) that replacing it would drop, so nothing was copied\n" "$d" >&2; exit 1; }}; done; }}; "#
    );
    command += r#"for f; do read -r m && read -r o || exit; "#;
    command += r#"m=$((0$m & 0777 | 0400)); [ -x "$f" ] && m=$((m | (m & 0444) >> 2)); [ $m = $((0$o)) ] || printf "%s\0" "$f" >>"$x/m$m"; "#;
    command += r#"done <"$x/s"; for g in "$x"/m*; do [ -f "$g" ] || break; xargs -0 chmod "$(printf %o "${g#"$x"/m}")" <"$g" || exit; done; rm -f "$x"/m*' "#;
    command += r#"sh "$x" "$x/i/$n" "$to" {} + || { clean; exit 1; }; "#;
    // Into a folder: a new item moves in. Otherwise it is packed whole first, so a failure changes nothing there, and
    // unpacked with exactly its modes, under umask 0 in a subshell, so the login shell's exit hooks keep the user's. A
    // push never changes a folder already there, sticky and setgid bits included: bsdtar (macOS, some Linux) leaves it as
    // is without -p and ignores TAR_OPTIONS; GNU tar does only with both of these options.
    if inside {
        command += r#"{ [ ! -e "$to" ] && [ ! -L "$to" ] && mv -- "$x/i/$n" "$to" 2>/dev/null; } || { (cd -- "$x/i" && "#;
        command += &format!(
            r#"COPYFILE_DISABLE=1 {COPY_TAR} --no-xattrs -cf ../p.tar -- "$n") && (umask 0 && TAR_OPTIONS="--no-overwrite-dir -p" {COPY_TAR} $mtime -xf "$x/p.tar" -C "$b"); }}; "#
        );
    } else {
        command += &format!(r#"{taken} && mv -- "$x/i/$n" "$to"; "#);
    }
    // Keep the destination last even when the login shell prints at logout (#2614).
    command +=
        r#"c=$?; fi; clean; [ $c != 0 ] || { printf '%s\n' "$to"; exec >/dev/null; }; exit $c"#;
    Ok((command, place, inside, temp))
}

/// A push runs only the command built here, from the home folder, and always counts as a change. One into `tmp`
/// (PRIVATE_TMP) also runs read-only, since agents can swap paths there. Why it can't run, or None.
pub(super) fn as_copy(job: &mut Value, home: &Path, tmp: &Path) -> Option<String> {
    let copy = job.get("copy").filter(|copy| !copy.is_null())?.clone();
    let Ok((command, place, inside, temp)) = copy_command(&copy, home, tmp) else {
        return Some(BAD_COPY.into());
    };
    job["command"] = json!(command);
    job["cwd"] = Value::Null;
    job["write"] = json!(true);
    job["sandbox"] = json!(temp);
    job["place"] = json!([place, inside]);
    None
}

/// A staged push's archive, which the helper reads itself, never its unpack: read-only commands from any sandbox may write
/// in /tmp/cloudroom.*, even after the pushing sandbox checked its pieces there. Pieces 00000, 00001, ... are read in
/// order, at most 2,048 of them and 2 GiB in all, each a regular file with no other link and never through a symlink,
/// into an unnamed file in `data`, Cloudroom's folder, which read-only commands can neither read nor write. Their SHA-256
/// must be `input`, the job's input in hex, which room-cli sends for a staged push. An older room-cli sends none: its push
/// runs unchecked only at Full, where any sandbox may change the Mac anyway (refusal). Same as client.py's
/// staged_archive.
pub(super) fn staged_archive(
    staged: &str,
    input: &str,
    data: &Path,
) -> std::result::Result<std::fs::File, ()> {
    use std::io::{Read, Seek, Write};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let sent = unhex(input).ok_or(())?;
    let path = data.join(format!(".staged.{}", super::uuid4().map_err(drop)?));
    let mut archive = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&path)
        .map_err(drop)?;
    std::fs::remove_file(&path).map_err(drop)?;
    let (mut digest, mut size) = (ring::digest::Context::new(&ring::digest::SHA256), 0);
    let mut buffer = vec![0; 1024 * 1024];
    for index in 0..2048 {
        let piece = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(super::O_NOFOLLOW | O_NONBLOCK)
            .open(format!("{staged}/{index:05}"));
        let piece = match piece {
            Ok(piece) => piece,
            Err(error) if index > 0 && error.kind() == std::io::ErrorKind::NotFound => break,
            Err(_) => return Err(()),
        };
        let info = piece.metadata().map_err(drop)?;
        if !info.is_file() || info.nlink() != 1 {
            return Err(());
        }
        let mut piece = piece.take(STAGED_MAX + 1 - size);
        loop {
            let read = piece.read(&mut buffer).map_err(drop)?;
            if read == 0 {
                break;
            }
            size += read as u64;
            digest.update(&buffer[..read]);
            archive.write_all(&buffer[..read]).map_err(drop)?;
        }
        if size > STAGED_MAX {
            return Err(());
        }
    }
    if !sent.is_empty() && hex(digest.finish().as_ref()).as_bytes() != sent {
        return Err(());
    }
    archive.rewind().map_err(drop)?;
    Ok(archive)
}

/// Cloudroom's folders with keys, in two lists. First its data folders (this app's and any other copy's, like a dev
/// build's), whose tools stay readable (READ_ONLY_TOOLS). Then those nothing reopens: each machine install here for
/// another Mac (~/.cloudroom-machines and legacy ~/.bb-machines), which holds that Mac's relay key, the desktop app's
/// profile on each release channel (DESKTOP_APPS), the `cloudroom` CLI's config folder with its Compute API key, the
/// one fixed place its configPath() names (cli/src/cloudroom.ts), Pi, Cloudroom Agent and Uncensored chats from before
/// 2026-12-01 (~/.bb/pi-bridge-sessions), and the user's own USER_KEYS. Any of them can be a link. Older installs could
/// use another folder; their LaunchAgent names it.
fn hidden_folders(data: &Path, home: &Path) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut machines = vec![home.join(".cloudroom-machines"), home.join(".bb-machines")];
    for root in machines.clone() {
        if let Ok(entries) = std::fs::read_dir(&root) {
            machines.extend(entries.flatten().map(|entry| entry.path()));
        }
    }
    if let Ok(entries) = std::fs::read_dir(home.join("Library/LaunchAgents")) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_agent = (name.starts_with("dev.cloudroom.host-daemon.")
                || name.starts_with("app.getbb.host-daemon."))
                && name.ends_with(".plist");
            if !is_agent {
                continue;
            }
            // A broken plist must not stop Read-only commands.
            for key in [
                "EnvironmentVariables.ROOM_DATA_DIR",
                "EnvironmentVariables.BB_DATA_DIR",
            ] {
                let found = std::process::Command::new("/usr/bin/plutil")
                    .args(["-extract", key, "raw", "-o", "-"])
                    .arg(entry.path())
                    .output();
                if let Ok(found) = found
                    && found.status.success()
                {
                    let folder = PathBuf::from(
                        String::from_utf8_lossy(&found.stdout).trim_end_matches('\n'),
                    );
                    if folder.is_absolute() {
                        machines.push(folder);
                    }
                }
            }
        }
    }
    let real = |paths: Vec<PathBuf>| {
        let mut seen = Vec::new();
        for path in paths.iter().map(|path| realpath(path)) {
            if !seen.contains(&path) {
                seen.push(path);
            }
        }
        seen
    };
    machines.extend(
        DESKTOP_APPS
            .iter()
            .map(|name| home.join("Library/Application Support").join(name)),
    );
    machines.push(home.join(".config/cloudroom"));
    let folders = real(vec![
        data.to_owned(),
        home.join(".gui-cloudroom"),
        home.join(".gui-cloudroom-dev"),
    ]);
    // Not if they link to a data folder, or to one above it: its tools and worktrees stay readable.
    let chats = realpath(&home.join(".bb/pi-bridge-sessions"));
    if !folders.iter().any(|folder| folder.starts_with(&chats)) {
        machines.push(chats);
    }
    machines.extend(USER_KEYS.split(' ').map(|name| home.join(name)));
    (folders, real(machines))
}

/// sandbox-exec arguments for a read-only command; `data` is Cloudroom's folder, which holds its tokens, and `temp` the
/// command's own temp folder (private_temp). The sandbox denies the `marks`, names no Mach service has, so `end` can
/// find all the command started.
pub(super) fn read_only(data: &Path, home: &Path, temp: &Path, marks: &[&str]) -> Vec<String> {
    let data = realpath(data); // Seatbelt matches real paths.
    let (folders, machines) = hidden_folders(&data, home);
    let mut params = vec![
        ("DATA".to_owned(), data.clone()),
        ("DATA_BIN".into(), data.join("bin")),
        ("DATA_HARNESS".into(), data.join("browser-harness")),
        ("TEMP".into(), temp.to_owned()),
    ];
    params.extend(
        folders
            .iter()
            .enumerate()
            .map(|(n, path)| (format!("FOLDER_{n}"), path.clone())),
    );
    params.extend(
        machines
            .iter()
            .enumerate()
            .map(|(n, path)| (format!("MACHINE_{n}"), path.clone())),
    );
    let subpaths = |name: &str, count: usize| {
        (0..count)
            .map(|n| format!(" (subpath (param \"{name}_{n}\"))"))
            .collect::<String>()
    };
    // Labels and hex only, so nothing to escape.
    let names: String = marks
        .iter()
        .map(|mark| format!(" (global-name \"{mark}\")"))
        .collect();
    let names = if names.is_empty() {
        names
    } else {
        format!("(deny mach-lookup{names})")
    };
    // The second list comes last, after the tools and temp-folder exceptions, so neither can reopen it. Only contents are
    // hidden (file-read-data): without metadata, a plain `ls -la ~` fails.
    let profile = format!(
        "{READ_ONLY}{names}(deny file-read-data{}){READ_ONLY_TOOLS}(deny file-read-data file-write*{} {READ_ONLY_OLD_KEYS})",
        subpaths("FOLDER", folders.len()),
        subpaths("MACHINE", machines.len())
    );
    let mut args = vec!["/usr/bin/sandbox-exec".to_owned()];
    for (key, path) in params {
        args.extend(["-D".into(), format!("{key}={}", path.display())]);
    }
    args.extend(["-p".into(), profile]);
    args
}

/// A read-only command's own new temp folder, its TMPDIR, with zsh's TMPPREFIX there too, since zsh ignores TMPDIR for
/// here-documents. It is the only folder the command may write besides copy staging (READ_ONLY). Real path, for
/// Seatbelt; the caller removes it once the command ends.
fn private_temp() -> std::io::Result<PathBuf> {
    let temp =
        realpath(Path::new("/tmp")).join(format!("cloudroom-tmp.{}", &super::uuid4()?[..16]));
    std::fs::DirBuilder::new().mode(0o700).create(&temp)?;
    Ok(temp)
}

/// Removes a read-only command's temp folder once it ends. remove_dir_all never follows links the command left there.
async fn remove_temp(temp: Option<PathBuf>) {
    if let Some(temp) = temp {
        let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(temp)).await;
    }
}

#[repr(C)]
struct Passwd {
    name: *mut c_char,
    password: *mut c_char,
    uid: u32,
    gid: u32,
    #[cfg(target_os = "macos")]
    change: i64,
    #[cfg(target_os = "macos")]
    class: *mut c_char,
    gecos: *mut c_char,
    dir: *mut c_char,
    shell: *mut c_char,
    #[cfg(target_os = "macos")]
    expire: i64,
}

/// This computer's name as the user knows it, as client.py's computer_name (#608).
fn computer_name() -> String {
    unsafe extern "C" {
        fn gethostname(name: *mut c_char, length: usize) -> i32;
    }
    let scutil = cfg!(target_os = "macos")
        .then(|| {
            let output = std::process::Command::new("/usr/sbin/scutil")
                .args(["--get", "ComputerName"])
                .output()
                .ok()?;
            Some(String::from_utf8_lossy(&output.stdout).trim().to_owned())
        })
        .flatten()
        .filter(|name| !name.is_empty());
    let name = scutil.unwrap_or_else(|| {
        let mut buffer = [0 as c_char; 256];
        let code = unsafe { gethostname(buffer.as_mut_ptr(), buffer.len() - 1) };
        if code != 0 {
            return String::new();
        }
        unsafe { CStr::from_ptr(buffer.as_ptr()) }
            .to_string_lossy()
            .into_owned()
    });
    name.chars().take(64).collect()
}

/// True when `ioreg -r -d1 -c IOPMrootDomain` shows macOS is in Dark Wake / Power Nap rather than Full Wake.
/// Checks `System Capabilities` (`kIOPMSystemCapabilityGraphics`, 0x2) and `IOPMUserIsActive` instead of
/// `AppleClamshellState` + `AppleClamshellCausesSleep`, because Apple Silicon leaves `AppleClamshellCausesSleep = Yes`
/// even while docked to an external display in clamshell mode. Fails open if the field is missing or unparseable.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(super) fn is_dark_wake(ioreg: &str) -> bool {
    const GRAPHICS: u64 = 0x2; // kIOPMSystemCapabilityGraphics (IOKit/pwr_mgt/IOPM.h)
    let (mut caps, mut user_active) = (None, false);
    for line in ioreg.lines() {
        let line = line.trim_start_matches(|c: char| c.is_whitespace() || c == '|');
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let (key, value) = (key.trim(), value.trim());
        if key == "\"System Capabilities\"" {
            let (body, radix) = match value
                .strip_prefix("0x")
                .or_else(|| value.strip_prefix("0X"))
            {
                Some(hex) => (hex, 16),
                None => (value, 10),
            };
            caps = (!body.is_empty() && !body.starts_with(['+', '-']))
                .then(|| u64::from_str_radix(body, radix).ok())
                .flatten();
        } else if key == "\"IOPMUserIsActive\"" && value == "Yes" {
            user_active = true;
        }
    }
    caps.is_some_and(|bits| (bits & GRAPHICS) == 0) && !user_active
}

pub(super) async fn dark_wake() -> bool {
    if !cfg!(target_os = "macos") {
        return false;
    }
    let output = tokio::time::timeout(
        Duration::from_secs(2),
        tokio::process::Command::new("/usr/sbin/ioreg")
            .args(["-r", "-d1", "-c", "IOPMrootDomain"])
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output(),
    )
    .await;
    output.ok().and_then(|res| res.ok()).is_some_and(|out| {
        out.status.success() && is_dark_wake(&String::from_utf8_lossy(&out.stdout))
    })
}

/// This user's login shell, as `pwd.getpwuid(os.getuid()).pw_shell`.
fn login_shell() -> Option<String> {
    unsafe extern "C" {
        fn getpwuid_r(
            uid: u32,
            entry: *mut Passwd,
            buffer: *mut c_char,
            length: usize,
            result: *mut *mut Passwd,
        ) -> i32;
    }
    let mut entry: Passwd = unsafe { std::mem::zeroed() };
    let mut buffer = vec![0 as c_char; 16384];
    let mut result = std::ptr::null_mut();
    let code = unsafe {
        getpwuid_r(
            super::uid(),
            &mut entry,
            buffer.as_mut_ptr(),
            buffer.len(),
            &mut result,
        )
    };
    if code != 0 || result.is_null() || entry.shell.is_null() {
        return None;
    }
    let shell = unsafe { CStr::from_ptr(entry.shell) }
        .to_string_lossy()
        .into_owned();
    (!shell.is_empty()).then_some(shell)
}

unsafe extern "C" {
    fn setsid() -> i32;
    fn killpg(group: i32, signal: i32) -> i32;
    fn kill(pid: i32, signal: i32) -> i32;
}

#[cfg(target_os = "macos")]
unsafe extern "C" {
    fn proc_listallpids(buffer: *mut i32, size: i32) -> i32;
    fn sandbox_check(pid: i32, operation: *const c_char, kind: i32, ...) -> i32;
    fn dlsym(handle: *mut std::ffi::c_void, symbol: *const c_char) -> *mut std::ffi::c_void;
}

/// libSystem's process list and sandbox check, as client.py's `sandbox_checks`. No process carries a mark off macOS,
/// where read-only commands never run.
struct Checks {
    #[cfg(target_os = "macos")]
    kind: i32,
}

impl Checks {
    /// An error when this Mac can't tell.
    #[cfg(target_os = "macos")]
    fn new() -> std::io::Result<Checks> {
        // SANDBOX_FILTER_GLOBAL_NAME, and SANDBOX_CHECK_NO_REPORT (looked up, as it is not public) so checks aren't
        // logged.
        let report = unsafe { dlsym(-2isize as *mut _, c"SANDBOX_CHECK_NO_REPORT".as_ptr()) };
        if report.is_null() {
            return Err(std::io::Error::other("This Mac cannot check sandboxes"));
        }
        Ok(Checks {
            kind: 2 | unsafe { *report.cast::<i32>() },
        })
    }

    #[cfg(not(target_os = "macos"))]
    fn new() -> std::io::Result<Checks> {
        Ok(Checks {})
    }

    /// Every PID.
    #[cfg(target_os = "macos")]
    fn list(&self) -> std::io::Result<Vec<i32>> {
        let mut size = usize::try_from(unsafe { proc_listallpids(std::ptr::null_mut(), 0) })
            .unwrap_or(0)
            + 256;
        loop {
            let mut pids = vec![0i32; size];
            let bytes = i32::try_from(size * 4).map_err(std::io::Error::other)?;
            let found = unsafe { proc_listallpids(pids.as_mut_ptr(), bytes) };
            // 0 is an error too: the list always holds launchd and this helper.
            let found = usize::try_from(found)
                .ok()
                .filter(|found| *found > 0)
                .ok_or_else(|| std::io::Error::other("This Mac cannot list its processes"))?;
            if found < size {
                pids.truncate(found);
                pids.retain(|pid| *pid > 0);
                return Ok(pids);
            }
            size *= 2; // A full list may have left some out.
        }
    }

    #[cfg(not(target_os = "macos"))]
    fn list(&self) -> std::io::Result<Vec<i32>> {
        Ok(Vec::new())
    }

    /// Whether this process's sandbox denies names[0] (a mark, `read_only`) but allows names[1].
    #[cfg(target_os = "macos")]
    fn covered(&self, pid: i32, names: &[std::ffi::CString; 2]) -> bool {
        let denied = |name: &std::ffi::CString| unsafe {
            sandbox_check(pid, c"mach-lookup".as_ptr(), self.kind, name.as_ptr())
        };
        denied(&names[0]) == 1 && denied(&names[1]) == 0
    }

    #[cfg(not(target_os = "macos"))]
    fn covered(&self, _: i32, _: &[std::ffi::CString; 2]) -> bool {
        false
    }
}

/// The names for `Checks::covered`: the mark, and one its processes' sandbox allows, by default a random one beside it.
/// Many other sandboxes deny every name, and so do processes that have ended, so those never count.
fn marks(mark: &str, allowed: Option<&str>) -> std::io::Result<[std::ffi::CString; 2]> {
    let allowed = match allowed {
        Some(allowed) => allowed.to_owned(),
        None => format!("{mark}.{}", &super::uuid4()?[..16]),
    };
    Ok([
        std::ffi::CString::new(mark)?,
        std::ffi::CString::new(allowed)?,
    ])
}

/// This user's live processes in a read-only sandbox with this mark (`read_only`). They can leave their process group,
/// session, or parent, never their sandbox. An error when this Mac can't tell. As client.py's `marked`.
fn marked(mark: &str, allowed: Option<&str>) -> std::io::Result<Vec<i32>> {
    let (checks, names) = (Checks::new()?, marks(mark, allowed)?);
    let mut pids = checks.list()?;
    pids.retain(|pid| checks.covered(*pid, &names));
    Ok(pids)
}

/// Ends every process `marked` would find, each as soon as it is found. One may start another and end before its own
/// check, so the list is taken again until 20 lists in a row show none alive; after the first, only processes new to
/// the list, and those killed but not gone yet, need a check. SIGKILL, since it only read and a handler could start
/// more. A PID is killed right after its check, and macOS hands out new PIDs in order, so it is still that process's.
/// True once none is left; false if some still run after 5 s, or if this Mac can't tell. Blocks, as client.py's `end`.
pub(super) fn end(mark: &str, allowed: Option<&str>) -> bool {
    let (Ok(checks), Ok(names)) = (Checks::new(), marks(mark, allowed)) else {
        return false;
    };
    let deadline = Instant::now() + Duration::from_secs(5);
    let (mut previous, mut alive, mut clean) = (HashSet::new(), HashSet::new(), 0);
    while clean < 20 {
        let Ok(pids) = checks.list() else {
            return false;
        };
        let mut found = HashSet::new();
        let fresh = pids.iter().filter(|pid| !previous.contains(*pid));
        for &pid in alive.iter().chain(fresh) {
            if checks.covered(pid, &names) {
                unsafe { kill(pid, SIGKILL) };
                found.insert(pid);
            }
        }
        clean = if found.is_empty() { clean + 1 } else { 0 };
        if !found.is_empty() && Instant::now() > deadline {
            return false;
        }
        (previous, alive) = (pids.into_iter().collect(), found);
    }
    true
}

/// A new session for each command and popup, so a stop ends everything it started.
fn command(program: &str) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(program);
    unsafe {
        command.pre_exec(|| {
            setsid();
            Ok(())
        });
    }
    command
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack
        .windows(needle.len())
        .any(|window| window == needle)
}

#[derive(Default)]
struct Processes {
    running: HashMap<String, u32>,
    /// How many jobs taken from the streams are not finished, by ID (two sandboxes' Cores can use the same one), and
    /// which of those IDs the agent stopped before they started; execute skips those. A stop for any other job is
    /// dropped, so a sandbox's Core can't fill this.
    taken: HashMap<String, usize>,
    cancelled: HashSet<String>,
    /// Each mark to end (`read_only`); `end_unwanted` ends each until nothing carries it, starting with what earlier runs
    /// left.
    sandboxes: HashMap<String, Sandbox>,
    /// The helper is stopping: no command starts any more.
    stopping: bool,
    /// How many commands are starting right now (`close` waits for them).
    starting: usize,
}

/// A mark to end: the core whose stream keeps it (None: none), the name its processes must allow (`marked`), and its
/// running shell.
#[derive(Clone, Default)]
struct Sandbox {
    core: Option<Key>,
    allowed: Option<String>,
    shell: Option<u32>,
}

pub(super) struct Jobs {
    shared: Arc<Shared>,
    folder: PathBuf,
    /// This computer's name, sent with the job stream so `mac run` and `mac status` say which Mac runs commands (#608).
    name: String,
    /// Read-only commands carry this helper's mark (from its folder, as its LaunchAgent label: a dev build's helper has
    /// another), this run's (`boot`), and their own (`read_only`).
    mark: String,
    boot: String,
    /// `end` was seen to work on this Mac (`containable`).
    contained: AtomicBool,
    processes: Mutex<Processes>,
    /// Ask first: one popup at a time.
    asking: tokio::sync::Mutex<()>,
    /// "Allow for this sandbox" trusts every agent on that sandbox's core (jobs carry no thread), until the helper
    /// restarts or the access level changes; with the level it was given at.
    trust: Mutex<(HashSet<Key>, Option<&'static str>)>,
    /// Why each sandbox core may not use the Mac (`scope`), or None, asked again after `SCOPE_KEEP` (`NO_MAC_CACHE` for a
    /// loop's denial) or once `woke` is touched, one question at a time per sandbox (`checking`): a slow check never holds
    /// up another sandbox's (#5682).
    lists: Mutex<HashMap<Key, CachedScope>>,
    checking: Mutex<HashMap<Key, Arc<tokio::sync::Mutex<()>>>>,
    /// Why each sandbox's last check failed (`limited`), and when the website was last asked, until one passes, so its
    /// pongs tell `mac status` (#5682). This and `checking` drop a sandbox once it leaves the awake list (`serve`).
    unconfirmed: Mutex<HashMap<Key, (&'static str, Instant)>>,
    /// Sandboxes whose `mac status` re-check still runs (`Rechecking`): one at a time, so no command queues behind
    /// several (#5682).
    rechecking: Mutex<HashSet<Key>>,
    pub(super) wanted: Mutex<HashSet<Key>>,
    /// Each Mac command also goes to the website's Jev check (ADR 0224). It never delays the job: at most four reports
    /// in flight, a repeated command is skipped for an hour, and failures are dropped. Commands are kept as fixed-size
    /// hashes, at most 4,096 of them, so a sandbox's many long commands can't fill memory.
    reviews: Mutex<HashMap<String, Instant>>,
    slots: AtomicUsize,
}

pub(super) async fn serve(jobs: Arc<Jobs>) {
    let mut streams: HashMap<Key, tokio::task::JoinHandle<()>> = HashMap::new();
    // One job stream per reachable core: the VM's, and each awake sandbox's while it stays awake.
    loop {
        let config = jobs.enabled();
        jobs.track(level(config.as_ref().unwrap_or(&Value::Null)));
        let listed = match &config {
            Some(config) => net::cores(&jobs.shared, config).await.ok(),
            None => Some(Vec::new()),
        };
        if let Some(listed) = listed {
            let wanted: HashSet<Key> = listed.iter().map(|core| core.key.clone()).collect();
            jobs.checking
                .lock()
                .unwrap()
                .retain(|key, _| wanted.contains(key));
            jobs.unconfirmed
                .lock()
                .unwrap()
                .retain(|key, _| wanted.contains(key));
            *jobs.wanted.lock().unwrap() = wanted;
            let device = config
                .as_ref()
                .and_then(|config| text(config, "device"))
                .unwrap_or_default()
                .to_owned();
            let computer = config.as_ref().and_then(|c| text(c, "computer"));
            for core in listed {
                if streams
                    .get(&core.key)
                    .is_none_or(|stream| stream.is_finished())
                {
                    streams.insert(
                        core.key.clone(),
                        tokio::spawn(jobs.clone().follow(
                            core,
                            device.clone(),
                            computer.map(str::to_owned),
                        )),
                    );
                }
            }
        }
        streams.retain(|_, stream| !stream.is_finished());
        jobs.end_unwanted().await; // Also when the list failed: it ends only what no listed stream keeps.
        tokio::time::sleep(Duration::from_secs(5)).await;
    }
}

impl Jobs {
    pub(super) fn new(shared: Arc<Shared>) -> Jobs {
        let mark = format!("{}.read-only", super::label(&shared.folder));
        // Marks stay short, well below Mach's 128-byte names.
        let boot = format!("{mark}.{}", shared.boot.get(..16).unwrap_or(&shared.boot));
        let earlier = Sandbox {
            allowed: Some(boot.clone()),
            ..Sandbox::default()
        };
        let processes = Processes {
            sandboxes: HashMap::from([(mark.clone(), earlier)]),
            ..Processes::default()
        };
        Jobs {
            folder: shared.folder.clone(),
            name: computer_name(),
            mark,
            boot,
            contained: AtomicBool::new(false),
            shared,
            processes: Mutex::new(processes),
            asking: tokio::sync::Mutex::new(()),
            trust: Mutex::default(),
            lists: Mutex::default(),
            checking: Mutex::default(),
            unconfirmed: Mutex::default(),
            rechecking: Mutex::default(),
            wanted: Mutex::default(),
            reviews: Mutex::default(),
            slots: AtomicUsize::new(0),
        }
    }

    /// The setup while Mac access is on, else None. Off or a lower level the app saved counts from the next job, before
    /// setup applies it (#109); raising waits for setup. Anything unreadable counts as off.
    fn enabled(&self) -> Option<Value> {
        let mut config = private_json(&self.folder.join("config.json")).ok()?;
        // An old job stream may outlive a failed stop during an account switch (#109).
        if let Some(file) = text(&config, "connectionFile") {
            let connection = private_json(Path::new(file)).ok()?;
            if connection["account"]["id"] != config["binding"][1] {
                return None;
            }
        }
        if let Some(saved) = saved_level(&config)
            && rank(saved) < rank(level(&config))
        {
            config["macAccess"] = json!(saved);
        }
        (level(&config) != "off" && !truthy(&config["revoked"])).then_some(config)
    }

    /// Any access level change, even Off and back, ends "Allow for this sandbox".
    fn track(&self, level: &'static str) {
        let mut trust = self.trust.lock().unwrap();
        if trust.1 != Some(level) {
            *trust = (HashSet::new(), Some(level));
        }
    }

    /// Ends each read-only command whose core's stream ended (Mac access Off, sign-out, or a sandbox no longer awake),
    /// and what earlier runs or a failed `end` left, until nothing carries its mark.
    pub(super) async fn end_unwanted(&self) {
        let wanted = self.wanted.lock().unwrap().clone();
        let unwanted: Vec<(String, Sandbox)> = (self.processes.lock().unwrap().sandboxes.iter())
            .filter(|(_, sandbox)| (sandbox.core.as_ref()).is_none_or(|key| !wanted.contains(key)))
            .map(|(mark, sandbox)| (mark.clone(), sandbox.clone()))
            .collect();
        if unwanted.is_empty() {
            return;
        }
        let unwanted_count = unwanted.len();
        let ended = tokio::task::spawn_blocking(move || {
            (unwanted.into_iter())
                .filter(|(mark, sandbox)| {
                    if let Some(shell) = sandbox.shell {
                        // Its sandbox may not be set up yet. `run` drops the PID once it reaps the shell, and macOS
                        // hands out new PIDs in order, so it is still this shell's.
                        unsafe { kill(shell as i32, SIGKILL) };
                    }
                    end(mark, sandbox.allowed.as_deref())
                })
                .map(|(mark, _)| mark)
                .collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default();
        let mut processes = self.processes.lock().unwrap();
        for mark in &ended {
            processes.sandboxes.remove(mark);
        }
        if ended.len() < unwanted_count {
            // The next read-only command checks again first (`containable`).
            self.contained.store(false, Ordering::SeqCst);
        }
    }

    /// Whether `end` works on this Mac and spares other sandboxes, tried on two `sleep`s: `marked` must find one whose
    /// sandbox denies a test mark, and not one whose sandbox denies every name but one, as apps' sandboxes do. Checked
    /// once per run, and again after a failure. Without it, read-only commands don't run. As client.py's `containable`.
    async fn containable(&self) -> bool {
        if self.contained.load(Ordering::SeqCst) {
            return true;
        }
        let mark = format!("{}.check", self.boot);
        let contained = tokio::task::spawn_blocking(move || {
            let open = format!("{mark}.open");
            let rules = [
                format!("(deny mach-lookup (global-name \"{mark}\"))"),
                format!("(deny mach-lookup)(allow mach-lookup (global-name \"{open}\"))"),
            ];
            let mut tests = Vec::new();
            for rule in rules {
                let test = std::process::Command::new("/usr/bin/sandbox-exec")
                    .args([
                        "-p",
                        &format!("(version 1)(allow default){rule}"),
                        "/bin/sleep",
                        "10",
                    ])
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .spawn();
                if let Ok(test) = test {
                    tests.push(test);
                }
            }
            let mut contained = false;
            if let [ours, apps] = &tests[..] {
                let (ours, apps) = (ours.id() as i32, apps.id() as i32);
                let has = |pid, allowed| marked(&mark, allowed).map(|pids| pids.contains(&pid));
                for _ in 0..200 {
                    // Until both sandboxes are set up.
                    match (has(ours, None), has(apps, Some(&open))) {
                        (Ok(true), Ok(true)) => {
                            contained = has(apps, None).is_ok_and(|found| !found);
                            break;
                        }
                        (Ok(_), Ok(_)) => std::thread::sleep(Duration::from_millis(10)),
                        _ => break,
                    }
                }
            }
            for test in &mut tests {
                let _ = test.kill();
                let _ = test.wait();
            }
            contained
        })
        .await
        .unwrap_or(false);
        if contained {
            self.contained.store(true, Ordering::SeqCst);
        }
        contained
    }

    /// The helper is stopping: no command starts any more, and none of its read-only commands outlives it.
    pub(super) async fn close(&self) {
        self.processes.lock().unwrap().stopping = true;
        for _ in 0..50 {
            // One that is starting ends below too.
            if self.processes.lock().unwrap().starting == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let shells: Vec<u32> = {
            let processes = self.processes.lock().unwrap();
            processes
                .sandboxes
                .values()
                .filter_map(|sandbox| sandbox.shell)
                .collect()
        };
        let mark = self.mark.clone();
        let _ = tokio::task::spawn_blocking(move || {
            for shell in shells {
                unsafe { kill(shell as i32, SIGKILL) }; // As in `end_unwanted`.
            }
            end(&mark, None)
        })
        .await;
    }

    async fn follow(self: Arc<Self>, core: Core, device: String, computer: Option<String>) {
        let mut delay = 2;
        while self.wanted.lock().unwrap().contains(&core.key) {
            if dark_wake().await {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(5)) => {}
                    _ = self.shared.nudge.notified() => {}
                }
                continue;
            }
            let mut opened = false;
            let result = self
                .stream(&core, &device, computer.as_deref(), &mut opened)
                .await;
            if opened {
                delay = 2;
            }
            if let Err(error) = result {
                delay = (delay * 2).min(30);
                // A new sandbox or `event: pair` wake asks this Mac to pair before reconnecting.
                if matches!(error, Error::Http(403))
                    && let Ok(key) = net::identity(&self.folder)
                    && core
                        .request(
                            &self.shared,
                            "/device",
                            Some(&json!({"device": device, "public_key": key})),
                            None,
                        )
                        .await
                        .is_ok()
                {
                    delay = if opened { 0 } else { 1 };
                }
            }
            if delay > 0 {
                tokio::select! { // Check now wakes this wait.
                    _ = tokio::time::sleep(Duration::from_secs(delay)) => {}
                    _ = self.shared.nudge.notified() => {}
                }
            }
        }
    }

    pub(super) async fn stream(
        self: &Arc<Self>,
        core: &Core,
        device: &str,
        computer: Option<&str>,
        opened: &mut bool,
    ) -> Result<()> {
        let os = if cfg!(target_os = "macos") {
            "macos"
        } else {
            "linux"
        };
        let url = format!(
            "{}/v1/mac/jobs?device={device}&boot={}&fetch=true&name={}&os={os}&standby=true&back=true",
            core.url,
            self.shared.boot,
            quote_url(&self.name)
        );
        let mut request = self
            .shared
            .client()
            .get(url)
            .header("Accept", "text/event-stream");
        if let Some(tag) = computer {
            request = request.header("X-Cloudroom-Picker", tag);
        }
        for (name, value) in &core.headers {
            request = request.header(name, value);
        }
        let timeout = || Error::Net {
            unsent: net::Unsent::No,
            text: "timed out".into(),
        };
        let mut response = tokio::time::timeout(Duration::from_secs(60), request.send())
            .await
            .map_err(|_| timeout())?
            .map_err(net::network_error)?;
        if !response.status().is_success() {
            return Err(Error::Http(response.status().as_u16()));
        }
        *opened = true;
        let (mut buffer, mut event) = (Vec::new(), None);
        while let Some(chunk) = tokio::time::timeout(Duration::from_secs(60), response.chunk())
            .await
            .map_err(|_| timeout())?
            .map_err(net::network_error)?
        {
            // What was kept holds no line break, so only the new bytes are searched.
            let mut from = buffer.len();
            buffer.extend_from_slice(&chunk);
            while let Some(end) = buffer[from..].iter().position(|byte| *byte == b'\n') {
                let line: Vec<u8> = buffer.drain(..=from + end).collect();
                from = 0;
                if line.len() > LINE {
                    return Err(Error::value("Mac job is too large"));
                }
                let line = String::from_utf8_lossy(&line);
                let line = line.trim_end_matches(['\r', '\n']);
                if let Some(name) = line.strip_prefix("event:") {
                    event = Some(name.trim().to_owned());
                } else if let Some(data) = line.strip_prefix("data:") {
                    let data: Value = serde_json::from_str(data)
                        .map_err(|error| Error::value(error.to_string()))?;
                    if matches!(event.as_deref(), Some("job" | "ping" | "pair"))
                        && dark_wake().await
                    {
                        return Ok(());
                    }
                    match event.as_deref() {
                        Some("job") => self.take(core, device, data),
                        Some("cancel") => self.cancel(data["id"].as_str().unwrap_or_default()),
                        Some("ping") => {
                            self.pong(
                                core,
                                device,
                                data["id"].as_str().unwrap_or_default(),
                                &data["jobs"],
                                data["recheck"] == true,
                            );
                        }
                        Some("pair") => return Err(Error::Http(403)),
                        _ => {}
                    }
                } else if line.starts_with(':')
                    && (self.enabled().is_none()
                        || !self.wanted.lock().unwrap().contains(&core.key)
                        || dark_wake().await)
                {
                    return Ok(());
                }
            }
            if buffer.len() > LINE {
                return Err(Error::value("Mac job is too large"));
            }
        }
        Ok(())
    }

    /// Answers Core's liveness probe without running anything on this Mac. Asked about jobs, it names those it still
    /// holds, so Core ends a confirmed one whose result will never come (#382). Only then: older Cores refuse the field.
    /// `mac status` asks to `recheck`: a failed check is asked again first, at most every `RECHECK` (#5682).
    pub(super) fn pong(
        self: &Arc<Self>,
        core: &Core,
        device: &str,
        id: &str,
        asked: &Value,
        recheck: bool,
    ) {
        if id.is_empty() {
            return;
        }
        let recheck = recheck
            && (self.unconfirmed.lock().unwrap().get_mut(&core.key)).is_some_and(|(_, at)| {
                let due = at.elapsed() >= RECHECK
                    && self.rechecking.lock().unwrap().insert(core.key.clone());
                if due {
                    *at = Instant::now();
                }
                due
            });
        let recheck = recheck.then(|| Rechecking(self.clone(), core.key.clone()));
        let (jobs, core) = (self.clone(), core.clone());
        let url = format!("{}/v1/mac/results/{}", core.url, quote_url(id));
        let mut body = json!({"device": device, "state": "pong"});
        if let Some(asked) = asked.as_array() {
            let taken = &self.processes.lock().unwrap().taken;
            let held = (asked.iter().take(64))
                .filter_map(Value::as_str)
                .filter(|job| taken.contains_key(*job));
            body["jobs"] = json!(held.collect::<Vec<_>>());
        }
        tokio::spawn(async move {
            if let Some(running) = recheck {
                let check = tokio::spawn({
                    let (jobs, core) = (jobs.clone(), core.clone());
                    async move {
                        let _running = running;
                        jobs.limited(&core).await
                    }
                });
                let _ = tokio::time::timeout(RECHECK_WAIT, check).await; // A slower one still counts for the next.
            }
            // Why this sandbox's last command failed its check, so `mac status` says so (#5682). Older Cores ignore it.
            if let Some((why, _)) = jobs.unconfirmed.lock().unwrap().get(&core.key) {
                body["stderr"] = json!(hex(why.as_bytes()));
            }
            let _ = (jobs.shared)
                .control(
                    &url,
                    Some(&body),
                    None,
                    &core.headers,
                    Duration::from_secs(5),
                )
                .await;
        });
    }

    /// Starts a job from the stream. Until it ends, a stop for it is kept (see cancel).
    fn take(self: &Arc<Self>, core: &Core, device: &str, job: Value) {
        let id = job["id"].as_str().unwrap_or_default().to_owned();
        *self
            .processes
            .lock()
            .unwrap()
            .taken
            .entry(id.clone())
            .or_default() += 1;
        let (jobs, core, device) = (self.clone(), core.clone(), device.to_owned());
        tokio::spawn(async move {
            jobs.clone().execute(core, device, job).await;
            let mut processes = jobs.processes.lock().unwrap();
            if let Some(count) = processes.taken.get_mut(&id) {
                *count -= 1;
                if *count == 0 {
                    processes.taken.remove(&id);
                    processes.cancelled.remove(&id);
                }
            }
        });
    }

    /// A job's input, downloaded after confirming it, so a big push never holds up other jobs on the stream (#576).
    /// Older cores send it inside the job instead. None if it can't be downloaded or is over Core's 16 MiB limit.
    async fn stdin(&self, core: &Core, device: &str, job: &Value) -> Option<String> {
        let size = match &job["stdin_bytes"] {
            Value::Null => 0,
            size => size.as_u64().filter(|size| *size <= LIMIT as u64)? as usize,
        };
        if size == 0 {
            let stdin = job["stdin"].as_str().unwrap_or_default();
            return (stdin.len() <= 2 * LIMIT).then(|| stdin.to_owned());
        }
        let url = format!(
            "{}/v1/mac/jobs/{}/stdin?device={}",
            core.url,
            quote_url(job["id"].as_str().unwrap_or_default()),
            quote_url(device)
        );
        for _ in 0..3 {
            let mut request = self.shared.client().get(&url).timeout(POST);
            for (name, value) in &core.headers {
                request = request.header(name, value);
            }
            match request.send().await {
                Ok(response) if !response.status().is_success() => return None, // Core already gave up on this job.
                Ok(mut response) => {
                    let mut data = Vec::new();
                    while let Ok(Some(chunk)) = response.chunk().await {
                        // At most one byte past the size, as client.py reads.
                        data.extend_from_slice(&chunk[..chunk.len().min(size + 1 - data.len())]);
                        if data.len() > size {
                            break;
                        }
                    }
                    if data.len() == size {
                        return Some(hex(&data));
                    }
                }
                Err(_) => {}
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
        None
    }

    /// Why this sandbox may not use the Mac at all, or None (`scope`). The website's row decides, never the sandbox,
    /// whose agent has root. A yes stands `SCOPE_KEEP` from when it was asked, also one that came late, so a lost signal
    /// never keeps it. A loop's denial stands `NO_MAC_CACHE`, and a moved `woke` asks again at once. A failed check
    /// refuses and asks again at the next job.
    async fn limited(&self, core: &Core) -> Option<String> {
        if !core.sandbox {
            return None;
        }
        let woke_mtime = || {
            std::fs::metadata(self.shared.folder.join("woke"))
                .and_then(|info| info.modified())
                .ok()
        };
        let cached = || {
            let (limited, asked, woke) = *self.lists.lock().unwrap().get(&core.key)?;
            let keep = if matches!(limited, Some(NO_MAC | LIMITED)) {
                NO_MAC_CACHE
            } else {
                SCOPE_KEEP
            };
            (woke_mtime() == woke && standing(asked, keep)).then_some(limited)
        };
        let sign_in = || {
            let file = text(&core.config, "connectionFile")?;
            let saved = private_json(Path::new(file)).ok()?;
            (super::account(&saved) == super::account(&core.connection)).then_some(saved)
        };
        let mut refreshed = false;
        let mut tries = 0;
        loop {
            // A known answer needs no lock, so one sandbox's check never holds up another's.
            if let Some(limited) = cached() {
                return limited.map(Into::into);
            }
            let gate = (self.checking.lock().unwrap())
                .entry(core.key.clone())
                .or_default()
                .clone();
            let one = gate.lock().await;
            if let Some(limited) = cached() {
                return limited.map(Into::into);
            }
            let (woke, asked) = (woke_mtime(), (Instant::now(), SystemTime::now()));
            let connection = sign_in().unwrap_or(Value::Null);
            let token = text(&connection, "sandboxToken");
            let answer: Result<Option<&'static str>> = async {
                let token = token.ok_or_else(|| Error::value(CHECK_SIGNED_OUT))?;
                let thread = core
                    .thread
                    .as_deref()
                    .ok_or_else(|| Error::value("No thread to check"))?;
                let headers = net::basic(&connection, token)
                    .ok_or_else(|| Error::value("Invalid account"))?;
                let url = format!(
                    "{}/api/desktop/sandboxes",
                    net::website(&core.config, &connection)?
                );
                let answer = self
                    .shared
                    .control(
                        &url,
                        Some(&json!({"action": "secrets", "thread": thread})),
                        Some("POST"),
                        &headers,
                        Duration::from_secs(5),
                    )
                    .await?;
                scope(&answer)
            }
            .await;
            tries += 1;
            if let Ok(limited) = answer {
                self.lists
                    .lock()
                    .unwrap()
                    .insert(core.key.clone(), (limited, asked, woke));
            }
            // A dead kept-alive connection fails each try it is picked for, so the next try gets a fresh one (#5682).
            if matches!(answer, Err(Error::Net { .. })) {
                self.shared.refresh_network_since(asked.0);
            }
            // A refusal counts however late it came. A yes that came too late, or while `woke` moved, may be older than a
            // change.
            let why = match answer.map(|limited| {
                if limited.is_some() {
                    Some(limited)
                } else {
                    cached()
                }
            }) {
                Ok(Some(limited)) => {
                    self.unconfirmed.lock().unwrap().remove(&core.key);
                    return limited.map(Into::into);
                }
                Ok(None) | Err(Error::Net { .. } | Error::Http(408 | 429 | 500..)) => CHECK_SLOW,
                // The app may have renewed the same account's token while the website was answering.
                Err(Error::Http(401 | 403))
                    if !refreshed
                        && tries < 3
                        && sign_in().is_some_and(|new| {
                            text(&new, "sandboxToken").is_some_and(|next| Some(next) != token)
                        }) =>
                {
                    refreshed = true;
                    continue;
                }
                Err(Error::Http(401 | 403)) => CHECK_SIGNED_OUT,
                Err(Error::Value(text)) if text == CHECK_SIGNED_OUT => CHECK_SIGNED_OUT,
                Err(Error::Value(text)) if text == CHECK_UNKNOWN => CHECK_UNKNOWN,
                Err(_) => CHECK_FAILED,
            };
            // A network blip or website hiccup is asked again twice, without the lock (#2059), and so is a yes that came
            // too late. Any other answer decides at once.
            if why != CHECK_SLOW || tries >= 3 {
                self.unconfirmed
                    .lock()
                    .unwrap()
                    .insert(core.key.clone(), (why, Instant::now()));
                return Some(why.into());
            }
            drop(one);
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }

    /// The access level, and why this sandbox may not use the Mac at all now (Off, a key list or a named Cloud
    /// environment), or None.
    async fn closed(&self, core: &Core) -> (&'static str, Option<String>) {
        let current = level(&self.enabled().unwrap_or(Value::Null));
        self.track(current);
        if current == "off" {
            return (current, Some(OFF.into()));
        }
        let limited = self.limited(core).await;
        // The key check can wait on the website, so the level picked meanwhile decides (#2059).
        let current = level(&self.enabled().unwrap_or(Value::Null));
        self.track(current);
        if current == "off" {
            return (current, Some(OFF.into()));
        }
        (current, limited)
    }

    /// Why this job may not run as asked, or None. Everything else that is not full access runs read-only.
    pub(super) async fn refusal(&self, core: &Core, job: &mut Value) -> Option<String> {
        // Only Ask first's own check below approves a folder, never the job itself.
        if let Some(fields) = job.as_object_mut() {
            fields.remove("approvedFolder");
        }
        let (current, closed) = self.closed(core).await;
        if closed.is_some() {
            return closed;
        }
        // After Off and the sandbox's scope, so a sandbox without Mac access can't learn which Mac folders exist from a push.
        if let Some(unusable) = as_copy(job, &home(), Path::new(PRIVATE_TMP)) {
            return Some(unusable);
        }
        let write = truthy(&job["write"]);
        if current == "full"
            || !write && cfg!(target_os = "macos") && ["read-only", "ask"].contains(&current)
        {
            return None;
        }
        if !cfg!(target_os = "macos") {
            return Some("Read-only and Ask first Mac access need macOS. The user can switch Mac access to Full in the Cloudroom sidebar.".into());
        }
        if current == "read-only" {
            return Some("Mac access is Read-only, so this command cannot change the Mac. The user can switch it to Ask first or Full in the Cloudroom sidebar.".into());
        }
        if current != "ask" {
            return Some(NOT_APPROVED.into());
        }
        // Its pieces may have changed since its sandbox checked them (staged_archive).
        if job["copy"]["staged"].is_string() && job["stdin"].as_str().unwrap_or_default().is_empty()
        {
            return Some(STAGED_UNCHECKED.into());
        }
        // Ask first shows, and then runs in, the same real folder: never the agent's text, whose `..` or links could point
        // elsewhere, such as a temp folder it filled.
        let cwd = job["cwd"]
            .as_str()
            .filter(|cwd| !cwd.is_empty())
            .unwrap_or("~");
        match real_folder(&home().join(expanduser(cwd, &home()))) {
            Ok((real, id)) => {
                job["cwd"] = json!(real);
                job["approvedFolder"] = json!(id);
            }
            Err(error) => return Some(error),
        }
        if !self.wanted.lock().unwrap().contains(&core.key) {
            return Some(UNWANTED.into());
        }
        if self.approve(core, job).await {
            // The user may have lowered Mac access while the popup was open.
            let now = level(&self.enabled().unwrap_or(Value::Null));
            return if ["ask", "full"].contains(&now) {
                None
            } else {
                Some("Mac access was lowered, so this command did not run.".into())
            };
        }
        Some(NOT_APPROVED.into())
    }

    async fn approve(&self, core: &Core, job: &Value) -> bool {
        // The five minutes include time behind other sandboxes' popups (#360).
        let started = Instant::now();
        let limit = Duration::from_secs(300);
        let Ok(_one) = tokio::time::timeout(limit, self.asking.lock()).await else {
            return false;
        };
        let seconds = limit.as_secs().saturating_sub(started.elapsed().as_secs());
        let id = job["id"].as_str().unwrap_or_default().to_owned();
        if seconds == 0 || self.processes.lock().unwrap().cancelled.contains(&id) {
            return false;
        }
        if self.trust.lock().unwrap().0.contains(&core.key) {
            return true;
        }
        let text = popup_text(job, &realpath(&home()));
        let popup = {
            let mut processes = self.processes.lock().unwrap();
            let spawned = command("/usr/bin/osascript")
                .args(["-e", ASK, &text, &seconds.to_string()])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .spawn();
            let Ok(popup) = spawned else { return false };
            if let Some(pid) = popup.id() {
                processes.running.insert(id.clone(), pid);
            }
            popup
        };
        let answer = popup
            .wait_with_output()
            .await
            .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_owned())
            .unwrap_or_default();
        self.processes.lock().unwrap().running.remove(&id);
        if answer == "Allow for this sandbox" {
            self.trust.lock().unwrap().0.insert(core.key.clone());
        }
        answer == "Allow" || answer == "Allow for this sandbox"
    }

    fn review(self: &Arc<Self>, core: &Core, job: &Value, level: &'static str, script: bool) {
        if !review_enabled(&core.config) {
            return;
        }
        let (Some(account), Some(token)) = (
            core.connection["account"]["id"]
                .as_str()
                .filter(|id| !id.is_empty()),
            text(&core.connection, "sandboxToken"),
        ) else {
            return;
        };
        let command = job["command"].as_str().unwrap_or_default().to_owned();
        let key = super::sha256(format!("{}\0{command}", core.url).as_bytes());
        {
            let mut sent = self.reviews.lock().unwrap();
            sent.retain(|_, at| at.elapsed() <= Duration::from_secs(3600));
            if sent.len() >= 4096 {
                sent.clear();
            }
            if sent.contains_key(&key) || self.slots.fetch_add(1, Ordering::SeqCst) >= 4 {
                if !sent.contains_key(&key) {
                    self.slots.fetch_sub(1, Ordering::SeqCst);
                }
                return;
            }
            sent.insert(key, Instant::now());
        }
        let mut body = json!({"command": command.chars().take(8000).collect::<String>(), "cwd": job["cwd"], "write": truthy(&job["write"]), "level": level, "thread": core.thread});
        let job = job.clone();
        let headers = vec![(
            "Authorization".to_owned(),
            format!("Basic {}", base64(format!("{account}:{token}").as_bytes())),
        )];
        let (jobs, website) = (self.clone(), core.website());
        let data = Path::new(text(&core.config, "connectionFile").unwrap_or("/"))
            .parent()
            .unwrap_or(Path::new("/"))
            .to_owned();
        tokio::spawn(async move {
            if script {
                // Never on the command's path or the async workers: an iCloud or network file can block for long.
                // One read at a time: while one still runs, even past its 5 seconds, other reports attach no script.
                static READING: AtomicBool = AtomicBool::new(false);
                body["script"] = Value::Null;
                if !READING.swap(true, Ordering::SeqCst) {
                    let read = tokio::task::spawn_blocking(move || {
                        let found = script_of(&job, &data, &home());
                        READING.store(false, Ordering::SeqCst);
                        found
                    });
                    body["script"] = json!(
                        tokio::time::timeout(Duration::from_secs(5), read)
                            .await
                            .ok()
                            .and_then(|read| read.ok())
                            .flatten()
                    );
                }
            }
            if let Ok(website) = website {
                let _ = jobs
                    .shared
                    .control(
                        &format!("{website}/api/desktop/mac-reviews"),
                        Some(&body),
                        Some("POST"),
                        &headers,
                        Duration::from_secs(5),
                    )
                    .await;
            }
            jobs.slots.fetch_sub(1, Ordering::SeqCst);
        });
    }

    pub(super) async fn execute(self: Arc<Self>, core: Core, device: String, mut job: Value) {
        let id = job["id"].as_str().unwrap_or_default().to_owned();
        let url = format!("{}/v1/mac/results/{}", core.url, quote_url(&id));
        let post = |mut body: Value, timeout: Duration| {
            body["device"] = json!(device);
            let (shared, url, headers) = (self.shared.clone(), url.clone(), core.headers.clone());
            async move {
                shared
                    .control(&url, Some(&body), None, &headers, timeout)
                    .await
            }
        };
        // Run only once Core confirms it still wants the job. Core gives up on an unconfirmed job after about 10 s and
        // tells the agent it did not run, so running it anyway could change the Mac twice when the agent retries.
        let (mut confirmed, deadline) = (false, Instant::now() + Duration::from_secs(30));
        while !confirmed && Instant::now() < deadline {
            match post(json!({"state": "running"}), Duration::from_secs(10)).await {
                Ok(_) => confirmed = true,
                Err(Error::Http(401 | 403 | 404 | 409)) => return, // Core already told the agent it did not run.
                Err(_) => tokio::time::sleep(Duration::from_secs(1)).await,
            }
        }
        // Core may have taken a confirmation whose reply was lost, so it still gets this result instead of waiting forever.
        // Off and the sandbox's scope come before the input, so a sandbox that may not use the Mac never makes it download
        // any.
        let mut refused = if confirmed {
            self.closed(&core).await.1
        } else {
            Some("The Mac could not confirm this command with the cloud, so it did not run. Try again.".to_owned())
        };
        if refused.is_none() {
            refused = match self.stdin(&core, &device, &job).await {
                Some(stdin) => {
                    job["stdin"] = json!(stdin);
                    self.refusal(&core, &mut job).await
                }
                None => Some("The Mac could not download this command's input from the cloud, so it did not run. Try again.".to_owned()),
            };
        }
        // Approved on Ask first: Core must still want it. The pop-up stays open up to 5 minutes after the first confirmation,
        // and a sandbox that slept or restarted meanwhile would leave nobody to read the result (feedback 0024).
        if refused.is_none()
            && job.get("approvedFolder").is_some()
            && post(json!({"state": "running"}), Duration::from_secs(10))
                .await
                .is_err()
        {
            refused = Some(STOPPED.to_owned());
        }
        // Refused commands are checked too, but a script file is read only for a command that will run.
        self.review(
            &core,
            &job,
            level(&self.enabled().unwrap_or(Value::Null)),
            refused.is_none(),
        );
        let full = level(&self.enabled().unwrap_or(Value::Null)) == "full";
        // A push into /tmp runs read-only even once approved, since agents can swap paths there (as_copy).
        let mut sandboxed =
            refused.is_none() && (!truthy(&job["write"]) || truthy(&job["sandbox"])) && !full;
        if sandboxed && !self.containable().await {
            refused = Some(UNCONTAINED.to_owned());
            sandboxed = false;
        }
        let data = Path::new(text(&core.config, "connectionFile").unwrap_or("/"))
            .parent()
            .unwrap_or(Path::new("/"))
            .to_owned();
        let result = match refused {
            Some(reason) => {
                json!({"state": "done", "code": 126, "stdout": "", "stderr": hex(reason.as_bytes()), "truncated": false})
            }
            None => {
                self.run(
                    &job,
                    &core.key,
                    sandboxed,
                    &data,
                    text(&core.config, "shellPath"),
                    text(&core.config, "serverUrl"),
                    core.thread.as_deref(),
                )
                .await
            }
        };
        // The result survives disconnects: retry until Core accepts it, forgets the job, or an hour passes.
        let deadline = Instant::now() + Duration::from_secs(3600);
        while Instant::now() < deadline {
            match deliver(&post, &result).await {
                Ok(()) | Err(Error::Http(403 | 404 | 409 | 413)) => return,
                Err(_) => tokio::time::sleep(Duration::from_secs(5)).await,
            }
        }
    }

    /// Runs one approved job from `core` as this user, through the login shell, and returns its result. `sandboxed` runs
    /// it read-only, and everything it starts ends with it or with that core's stream.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn run(
        &self,
        job: &Value,
        core: &Key,
        sandboxed: bool,
        data: &Path,
        saved_path: Option<&str>,
        server: Option<&str>,
        thread: Option<&str>,
    ) -> Value {
        let id = job["id"].as_str().unwrap_or_default().to_owned();
        // Never the job's ID, which a sandbox can pick.
        let mark = match sandboxed.then(super::uuid4).transpose() {
            Ok(token) => token.map(|token| format!("{}.{}", self.boot, &token[..16])),
            Err(error) => {
                return json!({"state": "done", "code": 127, "stdout": "", "stderr": hex(error.to_string().as_bytes()), "truncated": false});
            }
        };
        let temp = match mark.as_ref().map(|_| private_temp()).transpose() {
            Ok(temp) => temp,
            Err(error) => {
                return json!({"state": "done", "code": 127, "stdout": "", "stderr": hex(error.to_string().as_bytes()), "truncated": false});
            }
        };
        let mut login = login_shell().unwrap_or_else(|| "/bin/zsh".into());
        // Shells that can't parse the sh lines below run them through the system shell instead (#3989).
        let name = login.rsplit('/').next().unwrap_or_default();
        if ["xonsh", "nu", "csh", "tcsh", "elvish", "pwsh"].contains(&name) {
            login = String::from(if cfg!(target_os = "macos") {
                "/bin/zsh"
            } else {
                "/bin/sh"
            });
        }
        let fish = login.ends_with("/fish");
        // As in Local threads, Cloudroom's own tools come first, then the PATH the app read from an interactive login
        // shell, so tools set up in ~/.zshrc are found. On macOS that lookup always uses /bin/zsh, so other shells keep
        // their own PATH. The shell stays non-interactive: rc files could print into a `mac pull` archive (#338).
        let mut tools = quote(&data.join("bin").to_string_lossy());
        if let Some(saved) =
            saved_path.filter(|_| !cfg!(target_os = "macos") || login.ends_with("/zsh"))
        {
            tools += if fish { " " } else { ":" };
            tools += &quote(saved);
        }
        let mut path = if fish {
            format!("set -gx PATH {tools} $PATH; ")
        } else {
            format!("PATH={tools}:\"$PATH\"; ")
        };
        // A nested room-cli reaches the app that owns this helper, not a ROOM_SERVER_URL left in the helper's or the
        // login shell's environment, nor the default port of another app such as a Dev build (#1243, #1290).
        if let Some(server) = server {
            path += &if fish {
                format!("set -gx ROOM_SERVER_URL {}; ", quote(server))
            } else {
                format!("export ROOM_SERVER_URL={}; ", quote(server))
            };
        }
        // Export the website-verified thread ID so browser-harness isolates per-thread daemons and lights up the sidebar.
        if let Some(thread) = thread.filter(|thread| !thread.is_empty()) {
            path += &if fish {
                format!("set -gx ROOM_THREAD_ID {}; ", quote(thread))
            } else {
                format!("export ROOM_THREAD_ID={}; ", quote(thread))
            };
        }
        // Tell browser-harness shims this command came from a Cloud thread so setup hints use `room-cli mac`.
        path += if fish {
            "set -gx ROOM_CLOUD_MAC_RUN 1; "
        } else {
            "export ROOM_CLOUD_MAC_RUN=1; "
        };
        let raw = job["command"].as_str().unwrap_or_default();
        // Agents and Core's copy scripts write sh, which fish can't parse (#204), so fish loads its login setup, then
        // hands the unchanged command to sh. Inside fish's '…' only \ and ' are special.
        let fish_quote =
            |text: &str| format!("'{}'", text.replace('\\', "\\\\").replace('\'', "\\'"));
        let mut line = if fish {
            format!("exec /bin/sh -c {}", fish_quote(raw))
        } else {
            raw.to_owned()
        };
        // An approved command must start in its folder, whatever the login files did: builtins, so their functions can't
        // pose as cd, and the folder checked once there (#2470). zsh's `command` skips builtins; dash and ksh have no
        // `builtin`, so other shells use `command`.
        let approved = job["cwd"]
            .as_str()
            .filter(|_| !job["approvedFolder"].is_null());
        if let Some(cwd) = approved {
            line = if fish {
                let (cwd, changed) = (fish_quote(cwd), fish_quote(CHANGED));
                format!(
                    "builtin cd {cwd}; and builtin test (builtin pwd -P) = {cwd}; or begin; builtin echo {changed} >&2; builtin exit 126; end; {line}"
                )
            } else {
                let (cwd, changed) = (quote(cwd), quote(CHANGED));
                let b = if login.ends_with("/zsh") {
                    "builtin"
                } else {
                    "command"
                };
                format!(
                    "{b} cd -- {cwd} && {b} test \"$({b} pwd -P)\" = {cwd} || {{ {b} echo {changed} >&2; {b} exit 126; }}; {line}"
                )
            };
        }
        let mut argv = match (&mark, &temp) {
            (Some(mark), Some(temp)) => {
                read_only(data, &home(), temp, &[&self.mark, &self.boot, mark])
            }
            _ => Vec::new(),
        };
        argv.extend([login, "-lc".into(), path + &line]);
        let folder = home().join(expanduser(
            job["cwd"]
                .as_str()
                .filter(|cwd| !cwd.is_empty())
                .unwrap_or("~"),
            &home(),
        ));
        // The folder the user approved must still be the same folder, at the same real path.
        if let Some(cwd) = approved
            && real_folder(&folder)
                != Ok((
                    cwd.to_owned(),
                    serde_json::from_value(job["approvedFolder"].clone()).unwrap_or_default(),
                ))
        {
            remove_temp(temp).await;
            return json!({"state": "done", "code": 126, "stdout": "", "stderr": hex(CHANGED.as_bytes()), "truncated": false});
        }
        // A staged push unpacks from stdin the pieces the helper read and checked itself, as late as it can.
        let archive = match job["copy"]["staged"].as_str() {
            Some(staged) => {
                let (staged, input) = (
                    staged.to_owned(),
                    job["stdin"].as_str().unwrap_or_default().to_owned(),
                );
                let data = data.to_owned();
                match tokio::task::spawn_blocking(move || staged_archive(&staged, &input, &data))
                    .await
                {
                    Ok(Ok(archive)) => Some(archive),
                    _ => {
                        remove_temp(temp).await;
                        return json!({"state": "done", "code": 126, "stdout": "", "stderr": hex(STAGED_CHANGED.as_bytes()), "truncated": false});
                    }
                }
            }
            None => None,
        };
        let mut result =
            json!({"state": "done", "code": 127, "stdout": "", "stderr": "", "truncated": false});
        let allowed = {
            let mut processes = self.processes.lock().unwrap();
            let denied = |reason| {
                Err(std::io::Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    reason,
                ))
            };
            if processes.cancelled.remove(&id) {
                denied("The agent stopped this command before it started, so it did not run.")
            } else if processes.stopping {
                denied(
                    "Cloudroom on the Mac is stopping, so this command did not run. Try again in a minute.",
                )
            } else if !self.wanted.lock().unwrap().contains(core) {
                // end_unwanted only ends what started before: Off or a sleeping sandbox counts from here on. A write
                // command too, as in client.py.
                denied(UNWANTED)
            } else {
                processes.starting += 1;
                Ok(())
            }
        };
        let spawned = match allowed {
            Ok(()) => {
                let mut spawn = command(&argv[0]);
                if let Some(temp) = &temp {
                    spawn
                        .env("TMPDIR", format!("{}/", temp.display()))
                        .env("TMPPREFIX", temp.join("zsh"));
                }
                spawn
                    .args(&argv[1..])
                    .current_dir(&folder)
                    .stdin(std::process::Stdio::piped())
                    .stdout(std::process::Stdio::piped())
                    .stderr(std::process::Stdio::piped());
                // Outside the lock and the async threads: a command that is slow to start never holds up other threads'
                // commands or stops (#382).
                let spawned = (tokio::task::spawn_blocking(move || spawn.spawn()).await)
                    .unwrap_or_else(|error| Err(std::io::Error::other(error)));
                let stopped = {
                    let mut processes = self.processes.lock().unwrap();
                    processes.starting -= 1;
                    if let Ok(child) = &spawned
                        && let Some(pid) = child.id()
                    {
                        processes.running.insert(id.clone(), pid);
                        if let Some(mark) = &mark {
                            let running = Sandbox {
                                core: Some(core.clone()),
                                allowed: None,
                                shell: Some(pid),
                            };
                            processes.sandboxes.insert(mark.clone(), running);
                        }
                    }
                    // A stop, or for a read-only command what `end_unwanted` and `close` end, came while it started.
                    processes.cancelled.contains(&id)
                        || mark.is_some()
                            && (processes.stopping || !self.wanted.lock().unwrap().contains(core))
                };
                if stopped {
                    self.cancel(&id);
                }
                spawned
            }
            Err(error) => Err(error),
        };
        let mut child = match spawned {
            Ok(child) => child,
            Err(error) => {
                remove_temp(temp).await;
                result["code"] = json!(if error.kind() == std::io::ErrorKind::PermissionDenied {
                    126
                } else {
                    127
                });
                result["stderr"] = json!(hex(error.to_string().as_bytes()));
                return result;
            }
        };
        let read = |pipe: Option<Box<dyn tokio::io::AsyncRead + Unpin + Send>>| {
            let output = Arc::new(Mutex::new(Some(Vec::new())));
            let collected = output.clone();
            let task = tokio::spawn(async move {
                let Some(mut pipe) = pipe else { return };
                let mut chunk = vec![0u8; 65536];
                // Once the result is taken (None), keep draining: a background process the command left running
                // would die writing to a closed pipe.
                while let Ok(read @ 1..) = pipe.read(&mut chunk).await {
                    if let Some(output) = collected
                        .lock()
                        .unwrap()
                        .as_mut()
                        .filter(|output| output.len() <= LIMIT)
                    {
                        output.extend_from_slice(&chunk[..read]);
                    }
                }
            });
            (output, task)
        };
        let (stdout, out_task) = read(child.stdout.take().map(|pipe| Box::new(pipe) as _));
        let (stderr, err_task) = read(child.stderr.take().map(|pipe| Box::new(pipe) as _));
        let input = unhex(job["stdin"].as_str().unwrap_or_default()).unwrap_or_default();
        match (child.stdin.take(), archive) {
            // Through a pipe too, so the command never gets the file.
            (Some(pipe), Some(mut archive)) => {
                if let Ok(pipe) = pipe.into_owned_fd() {
                    tokio::task::spawn_blocking(move || {
                        std::io::copy(&mut archive, &mut std::fs::File::from(pipe))
                    });
                }
            }
            (Some(mut pipe), None) => {
                tokio::spawn(async move {
                    let _ = pipe.write_all(&input).await;
                });
            }
            _ => {}
        }
        let status = child.wait().await;
        if let Some(mark) = &mark
            && let Some(sandbox) = self.processes.lock().unwrap().sandboxes.get_mut(mark)
        {
            sandbox.shell = None; // Reaped: never signal its PID again.
        }
        let code = status.map(|status| {
            use std::os::unix::process::ExitStatusExt;
            status
                .code()
                .unwrap_or_else(|| -status.signal().unwrap_or(1))
        });
        result["code"] = json!(code.unwrap_or(127));
        // A read-only command leaves nothing running, so its output ends here too.
        let ended = match mark.clone() {
            Some(mark) => {
                (tokio::task::spawn_blocking(move || end(&mark, None)).await).unwrap_or(false)
            }
            None => false,
        };
        for task in [out_task, err_task] {
            // A background process may keep the pipe open: stop waiting after 2 s, but never stop reading.
            let _ = tokio::time::timeout(Duration::from_secs(2), task).await;
        }
        {
            let mut processes = self.processes.lock().unwrap();
            processes.running.remove(&id);
            if let Some(mark) = mark {
                if ended {
                    processes.sandboxes.remove(&mark);
                } else {
                    processes.sandboxes.insert(mark, Sandbox::default()); // end_unwanted keeps ending it.
                    self.contained.store(false, Ordering::SeqCst);
                }
            }
        }
        remove_temp(temp).await;
        let (out, mut err) = (
            stdout.lock().unwrap().take().unwrap_or_default(),
            stderr.lock().unwrap().take().unwrap_or_default(),
        );
        let failed = result["code"] != json!(0);
        let lower = err.to_ascii_lowercase();
        let read_only = level(&self.enabled().unwrap_or(Value::Null)) == "read-only";
        // SIGTRAP reaches us directly (-5) or through the login shell (128 + 5).
        if cfg!(target_os = "macos")
            && sandboxed
            && !truthy(&job["copy"])
            && matches!(result["code"].as_i64(), Some(-5 | 133))
            && out.is_empty()
            && err.is_empty()
        {
            err.extend_from_slice(b"Cloudroom: macOS can stop App Store tools with SIGTRAP in the read-only sandbox. ");
            err.extend_from_slice(if read_only {
                &b"Ask the user to run the tool directly on the Mac.\n"[..]
            } else {
                b"With Ask first, use `room-cli mac run --write ...` to request approval to run outside the sandbox.\n"
            });
        }
        // Blocked local connections fail as EPERM, or as curl's "couldn't connect".
        if sandboxed
            && failed
            && [&b"not permitted"[..], b"eperm", b"couldn't connect"]
                .iter()
                .any(|sign| contains(&lower, sign))
            && !contains(&lower, b"deadlock avoided")
        {
            err.extend_from_slice(if truthy(&job["copy"]) {
                PUSH_HINT
            } else if read_only {
                b"\nCloudroom: Mac access is Read-only, so commands cannot change the Mac, reach its local servers or sockets, or read SSH and cloud keys, the Keychain or Cloudroom's files. They may write only in $TMPDIR, which is removed when the command ends, and in /tmp/cloudroom.NAME, which keeps files to pull later. macOS mktemp ignores $TMPDIR unless given a path: use `mktemp -d -p \"$TMPDIR\"` or `mktemp \"$TMPDIR/x.XXXXXX\"`.\n"
            } else {
                b"\nCloudroom: this ran read-only, without this Mac's local servers, sockets, SSH and cloud keys, Keychain, or Cloudroom's files. It may write only in $TMPDIR, which is removed when the command ends, and in /tmp/cloudroom.NAME, which keeps files to pull later. macOS mktemp ignores $TMPDIR unless given a path: use `mktemp -d -p \"$TMPDIR\"` or `mktemp \"$TMPDIR/x.XXXXXX\"`. To change the Mac or reach them, rerun with `room-cli mac run --write ...`; the user approves it first.\n"
            });
        }
        // Blocking com.apple.SecurityServer hides macOS Keychain roots from tools forced onto the system CA store (#5384).
        if cfg!(target_os = "macos")
            && sandboxed
            && failed
            && [
                &b"unknown issuer"[..],
                b"unknownissuer",
                b"local issuer certificate",
                b"verify the first certificate",
                b"certificate verify failed",
            ]
            .iter()
            .any(|sign| contains(&lower, sign))
        {
            err.extend_from_slice(if read_only {
                b"\nCloudroom: Mac access is Read-only, so macOS Keychain root certificates are hidden. Use the tool's built-in certificates instead of the system store; never disable TLS certificate verification.\n"
            } else {
                b"\nCloudroom: this ran read-only, so macOS Keychain root certificates are hidden. Use the tool's built-in certificates, or rerun with `room-cli mac run --write ...` (the user approves it first). Never disable TLS certificate verification.\n"
            });
        }
        // Reading an iCloud file that "Optimize Mac Storage" moved off the Mac downloads it, which the sandbox blocks (#144).
        if sandboxed && failed && contains(&lower, b"deadlock avoided") {
            err.extend_from_slice(b"\nCloudroom: this iCloud file isn't downloaded to the Mac, and read-only commands cannot download it. ");
            err.extend_from_slice(if read_only {
                &b"Mac access is Read-only, so ask the user to download it in Finder: Download Now, or Keep Downloaded so macOS doesn't move it off again.\n"[..]
            } else {
                b"Rerun your command with `room-cli mac run --write ...`: a read outside the sandbox downloads the file and waits for it. Or download it first with `room-cli mac run --write 'brctl download PATH'`. The user approves either.\n"
            });
        }
        // macOS Local Network privacy fails local connections as EHOSTUNREACH; only the DNS server, often the router, stays reachable (#2764).
        if cfg!(target_os = "macos")
            && failed
            && [&b"no route to host"[..], b"ehostunreach"]
                .iter()
                .any(|sign| contains(&lower, sign))
        {
            err.extend_from_slice(LOCAL_NETWORK_HINT.as_bytes());
        }
        result["truncated"] = json!(out.len() > LIMIT || err.len() > LIMIT);
        result["stdout"] = json!(hex(&out[..out.len().min(LIMIT)]));
        result["stderr"] = json!(hex(&err[..err.len().min(LIMIT)]));
        result
    }

    pub(super) fn cancel(&self, id: &str) {
        let pid = {
            let mut processes = self.processes.lock().unwrap();
            match processes.running.get(id) {
                Some(pid) => Some(*pid as i32),
                None => {
                    if processes.taken.contains_key(id) {
                        processes.cancelled.insert(id.to_owned());
                    }
                    None
                }
            }
        };
        if let Some(pid) = pid {
            unsafe { killpg(pid, SIGTERM) };
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(2)).await;
                unsafe { killpg(pid, SIGKILL) };
            });
        }
    }
}

/// macOS: whether an open file is on a local disk (fstatfs's MNT_LOCAL), not a network one that can block for long.
/// f_flags sits at byte 64 of struct statfs; Intel Macs name the 64-bit call fstatfs$INODE64. As in client.py.
#[cfg(target_os = "macos")]
fn local_disk(file: &std::fs::File, _: &Path) -> bool {
    use std::os::unix::io::AsRawFd;
    unsafe extern "C" {
        #[cfg_attr(target_arch = "x86_64", link_name = "fstatfs$INODE64")]
        fn fstatfs(fd: i32, found: *mut u64) -> i32;
    }
    let mut found = [0u64; 512];
    let done = unsafe { fstatfs(file.as_raw_fd(), found.as_mut_ptr()) } == 0;
    // Bytes 64 to 67, f_flags: the low half of the ninth u64 on these little-endian Macs.
    done && found[8] as u32 & 0x1000 != 0
}

/// Elsewhere: whether the open file's real path is outside /Volumes and /Network.
#[cfg(not(target_os = "macos"))]
fn local_disk(_: &std::fs::File, real: &Path) -> bool {
    !real.starts_with("/Volumes") && !real.starts_with("/Network")
}

fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

fn clip_utf16(text: &str, limit: usize) -> &str {
    let mut used = 0;
    for (idx, ch) in text.char_indices() {
        let width = ch.len_utf16();
        if used + width > limit {
            return &text[..idx];
        }
        used += width;
    }
    text
}

fn clip_utf16_ends(text: &str, limit: usize) -> String {
    if utf16_len(text) <= limit {
        return text.to_owned();
    }
    let cut_len = utf16_len(SCRIPT_CUT);
    if limit <= cut_len * 2 {
        return clip_utf16(text, limit).to_owned();
    }
    let head_limit = (limit - cut_len) / 2;
    let tail_limit = limit - cut_len - head_limit;
    let mut used = 0;
    let mut start = text.len();
    for (idx, ch) in text.char_indices().rev() {
        let width = ch.len_utf16();
        if used + width > tail_limit {
            break;
        }
        used += width;
        start = idx;
    }
    let mut tail = &text[start..];
    // Keep labels with their values for redaction, even if the last line has no newline.
    if start > 0 && !text[..start].ends_with('\n') {
        tail = tail.split_once('\n').map_or("", |(_, rest)| rest);
    }
    if tail.is_empty() {
        return clip_utf16(text, limit).to_owned();
    }
    let head = clip_utf16(text, head_limit);
    format!("{head}{SCRIPT_CUT}{tail}")
}

/// Candidate script paths from a command line, in source order: quoted strings (so paths with spaces match)
/// plus shell-separated words and the value side of key=value tokens. As in client.py.
fn script_tokens(command: &str) -> Vec<String> {
    let mut found: Vec<(usize, u8, &str)> = Vec::new();
    let bytes = command.as_bytes();
    for quote in *b"\"'" {
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == quote {
                let start = i;
                i += 1;
                let body = i;
                while i < bytes.len() && bytes[i] != quote && !matches!(bytes[i], b'\r' | b'\n') {
                    i += 1;
                }
                // Reconsider the closing quote as an opener: an apostrophe in "it's" can pair with a path's opener.
                if i < bytes.len() && bytes[i] == quote && i > body {
                    found.push((start, 0, &command[body..i]));
                }
            } else {
                i += 1;
            }
        }
    }
    let sep = |c: char| c.is_whitespace() || matches!(c, ';' | '&' | '|' | '<' | '>');
    let mut start = None;
    for (idx, ch) in command.char_indices() {
        if sep(ch) {
            if let Some(s) = start.take() {
                found.push((s, 1, &command[s..idx]));
            }
        } else if start.is_none() {
            start = Some(idx);
        }
    }
    if let Some(s) = start {
        found.push((s, 1, &command[s..]));
    }
    found.sort_by_key(|(pos, kind, _)| (*pos, *kind));
    fn trim(s: &str) -> &str {
        let trimmed = s.trim_matches(|c| matches!(c, '\'' | '"' | '(' | ')' | '`'));
        trimmed
            .strip_prefix("$(")
            .map(|rest| rest.trim_matches(|c| matches!(c, '\'' | '"' | '(' | ')' | '`')))
            .unwrap_or(trimmed)
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for (_, _, raw) in found {
        for part in [Some(raw), raw.split_once('=').map(|(_, rhs)| rhs)]
            .into_iter()
            .flatten()
        {
            let token = trim(part);
            if !token.is_empty() && !token.contains('\0') && seen.insert(token.to_owned()) {
                out.push(token.to_owned());
            }
        }
    }
    out
}

/// Combine 1..N script contents within SCRIPT_LIMIT UTF-16 code units (parseMacJob's JS string cap).
/// A single script stays unchanged; multiple scripts share the budget via water-filling so a huge decoy
/// cannot push a short script out. As in client.py.
fn combine_scripts(texts: &[String]) -> Option<String> {
    if texts.is_empty() {
        return None;
    }
    if texts.len() == 1 {
        return Some(clip_utf16(&texts[0], SCRIPT_LIMIT).to_owned());
    }
    let mut budget = SCRIPT_LIMIT.saturating_sub(utf16_len(SCRIPT_SEP) * (texts.len() - 1));
    let lengths: Vec<usize> = texts.iter().map(|t| utf16_len(t)).collect();
    let mut limits = vec![0usize; texts.len()];
    let mut order: Vec<usize> = (0..texts.len()).collect();
    order.sort_by_key(|&i| lengths[i]);
    for (pos, &idx) in order.iter().enumerate() {
        let share = budget / (order.len() - pos);
        let take = lengths[idx].min(share);
        limits[idx] = take;
        budget -= take;
    }
    Some(
        texts
            .iter()
            .zip(limits)
            .map(|(text, limit)| clip_utf16_ends(text, limit))
            .collect::<Vec<_>>()
            .join(SCRIPT_SEP),
    )
}

/// Script files the command runs, often ones the agent just pushed to /tmp, so the check judges what really runs.
/// It reads outside the read-only sandbox, and a read-only command can make links in /tmp (#4098), so it reads only
/// regular files with one name, on a local disk and downloaded (an iCloud file not downloaded has SF_DATALESS), whose
/// real path from the open file names that same file and is not in Cloudroom's hidden folders (compared by identity,
/// as in in_temp). Unusable candidates are skipped so a decoy or hardlinked file cannot suppress later scripts (#6128).
/// As in client.py. `home` is the user's home folder.
pub(super) fn script_of(job: &Value, data: &Path, home: &Path) -> Option<String> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    #[cfg(target_os = "macos")]
    const O_NONBLOCK: i32 = 0x0004;
    #[cfg(not(target_os = "macos"))]
    const O_NONBLOCK: i32 = 0o4000;
    let script = |path: &Path| {
        path.extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| {
                SCRIPT_TYPES
                    .iter()
                    .any(|allowed| allowed.eq_ignore_ascii_case(extension))
            })
    };
    let usable = |info: &std::fs::Metadata| {
        #[cfg(target_os = "macos")]
        let dataless = std::os::macos::fs::MetadataExt::st_flags(info) & 0x4000_0000 != 0;
        #[cfg(not(target_os = "macos"))]
        let dataless = false;
        info.file_type().is_file() && info.nlink() == 1 && !dataless
    };
    let id = |info: &std::fs::Metadata| (info.dev(), info.ino());
    let folder = home.join(expanduser(
        job["cwd"]
            .as_str()
            .filter(|cwd| !cwd.is_empty())
            .unwrap_or("~"),
        home,
    ));
    let candidates: Vec<String> = script_tokens(job["command"].as_str()?)
        .into_iter()
        .filter(|token| script(Path::new(token)))
        .collect();
    if candidates.is_empty() {
        return None;
    }
    // Check from both ends so decoys at either the start or end can't crowd out the executed script.
    let mut order = Vec::with_capacity(candidates.len());
    let (mut left, mut right) = (0usize, candidates.len() - 1);
    while left <= right {
        order.push(left);
        if left != right {
            order.push(right);
        }
        left += 1;
        if right == 0 {
            break;
        }
        right -= 1;
    }
    let mut hidden: Option<Vec<(u64, u64)>> = None;
    let mut seen: HashSet<(u64, u64)> = HashSet::new();
    let mut collected: Vec<(usize, String)> = Vec::new();
    for idx in order {
        if collected.len() >= SCRIPT_MAX_FILES {
            break;
        }
        let path = folder.join(expanduser(&candidates[idx], home));
        let remote = path.starts_with("/Volumes") || path.starts_with("/Network");
        if !cfg!(target_os = "macos") && remote {
            continue;
        }
        let mut read_one = || -> Option<((u64, u64), String)> {
            let before = std::fs::symlink_metadata(&path).ok()?;
            if !usable(&before) {
                return None;
            }
            let file = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(super::O_NOFOLLOW | O_NONBLOCK)
                .open(&path)
                .ok()?;
            let info = file.metadata().ok()?;
            let key = id(&info);
            if !usable(&info) || key != id(&before) || seen.contains(&key) {
                return None;
            }
            let real = fd_path(&file)?;
            if !local_disk(&file, &real)
                || !script(&real)
                || id(&std::fs::symlink_metadata(&real).ok()?) != key
            {
                return None;
            }
            let hidden_ids = hidden.get_or_insert_with(|| {
                let (folders, machines) = hidden_folders(data, home);
                folders
                    .iter()
                    .chain(&machines)
                    .filter_map(|root| std::fs::metadata(root).ok().map(|info| id(&info)))
                    .collect()
            });
            for above in real.ancestors() {
                if hidden_ids.contains(&id(&std::fs::metadata(above).ok()?)) {
                    return None;
                }
            }
            let mut bytes = Vec::new();
            std::io::Read::read_to_end(&mut std::io::Read::take(file, 32_000), &mut bytes).ok()?;
            Some((
                key,
                clip_utf16(&String::from_utf8_lossy(&bytes), SCRIPT_LIMIT).to_owned(),
            ))
        };
        if let Some((key, text)) = read_one() {
            seen.insert(key);
            if !text.trim().is_empty() {
                collected.push((idx, text));
            }
        }
    }
    collected.sort_by_key(|(idx, _)| *idx);
    let texts: Vec<String> = collected.into_iter().map(|(_, text)| text).collect();
    combine_scripts(&texts)
}

/// Large output travels in parts, then `done` carries the rest. A core without parts (HTTP 422) gets it whole.
async fn deliver<F, R>(post: &F, result: &Value) -> Result<()>
where
    F: Fn(Value, Duration) -> R,
    R: std::future::Future<Output = Result<Value>>,
{
    let (stdout, stderr) = (
        result["stdout"].as_str().unwrap_or_default(),
        result["stderr"].as_str().unwrap_or_default(),
    );
    let mut whole = result.clone();
    if stdout.len() + stderr.len() > PART {
        let parts: Result<()> = async {
            for (name, data) in [("stdout", stdout), ("stderr", stderr)] {
                for offset in (0..data.len()).step_by(PART) {
                    post(json!({"state": "part", "offset": offset, name: &data[offset..(offset + PART).min(data.len())]}), POST).await?;
                }
            }
            Ok(())
        }
        .await;
        match parts {
            Ok(()) => (whole["stdout"], whole["stderr"]) = (json!(""), json!("")),
            Err(Error::Http(422)) => {}
            Err(error) => return Err(error),
        }
    }
    post(whole, POST).await.map(|_| ())
}
