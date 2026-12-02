//! Disk policy and explicitly disposable npm download-cache cleanup, not history retention.
use crate::{config::Config, observability::now_ms, runtime::linux};
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::process::Command;

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    pub agent_uid: u32,
    pub agent_gid: u32,
    pub cache_dir: PathBuf,
    /// Null in a container without cgroups or capabilities (see `container`).
    pub cgroup_root: Option<PathBuf>,
    /// Sandbox deployments give agents sudo: the sandbox itself is the security boundary.
    #[serde(default)]
    pub agent_sudo: bool,
    #[serde(default = "warning")]
    pub warning_bytes: u64,
    #[serde(default = "pause")]
    pub pause_bytes: u64,
    #[serde(default = "resume")]
    pub resume_bytes: u64,
    /// One container per session (adr/0002-container-per-session.md). None keeps every agent on the host.
    #[serde(default)]
    pub sandbox: Option<Sandbox>,
    /// The session container a launch runs in. Set by the session manager after `sandbox::ensure`, never read from
    /// the file. None runs on the host even with `sandbox`: Core's own probes, logins and disk-gated commands.
    #[serde(skip)]
    pub scope: Option<crate::runtime::sandbox::Container>,
}

/// The `sandbox` entry of storage.json. A missing limit means none.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Sandbox {
    /// The engine's binary name, found on PATH: `docker` or `podman`, which take the same arguments.
    pub engine: String,
    pub image: String,
    /// `--memory`, such as `2g`.
    #[serde(default)]
    pub memory: Option<String>,
    /// `--cpus`.
    #[serde(default)]
    pub cpus: Option<f64>,
    /// `--pids-limit`.
    #[serde(default)]
    pub pids: Option<u32>,
    /// `--network`. Never `host`: Xvfb's abstract socket and every port would be shared again.
    #[serde(default = "bridge")]
    pub network: String,
}
fn bridge() -> String {
    "bridge".into()
}

impl Sandbox {
    /// Every value goes on the engine's command line, so none may start an option or hold a space.
    pub fn validate(&self) -> io::Result<()> {
        let word = |value: &str| {
            !value.is_empty()
                && !value.starts_with('-')
                && value.bytes().all(|b| b.is_ascii_graphic() && b != b'=')
        };
        let memory = self.memory.as_deref().is_none_or(|memory| {
            let digits = memory.trim_end_matches(['b', 'k', 'm', 'g', 'B', 'K', 'M', 'G']);
            !digits.is_empty()
                && memory.len() - digits.len() <= 1
                && digits.bytes().all(|b| b.is_ascii_digit())
        });
        let valid = matches!(self.engine.as_str(), "docker" | "podman")
            && word(&self.image)
            && memory
            && self.cpus.is_none_or(|cpus| cpus.is_finite() && cpus > 0.0)
            && self.pids.is_none_or(|pids| pids > 0)
            && word(&self.network)
            && self.network != "host"
            // `host`, `container:…`, Podman's `ns:…`: anything naming another namespace shares its ports again.
            && !self.network.contains(':');
        if !valid {
            return Err(io::Error::other("invalid sandbox policy"));
        }
        Ok(())
    }

    /// The `sandbox` field of /v1/capabilities.
    pub fn capability(&self) -> serde_json::Value {
        serde_json::json!({"engine": self.engine, "image": self.image})
    }
}
fn warning() -> u64 {
    5_000_000_000
}
fn pause() -> u64 {
    2_000_000_000
}
fn resume() -> u64 {
    2_500_000_000
}

impl Policy {
    pub fn load(path: &Path) -> io::Result<Self> {
        let policy: Self = serde_json::from_slice(&fs::read(path)?)?;
        if policy.agent_uid == 0
            || policy.agent_gid == 0
            || !(0 < policy.pause_bytes
                && policy.pause_bytes < policy.resume_bytes
                && policy.resume_bytes < policy.warning_bytes)
        {
            return Err(io::Error::other("invalid disk protection policy"));
        }
        if policy.container() && !policy.agent_sudo {
            return Err(io::Error::other(
                "cgroups are required unless the sandbox is the security boundary (agent_sudo)",
            ));
        }
        if let Some(sandbox) = &policy.sandbox {
            // Containers need the service's delegated cgroup: Core's own launches stay contained beside them.
            if policy.container() {
                return Err(io::Error::other("a sandbox needs cgroup_root"));
            }
            sandbox.validate()?;
        }
        // Neither the policy nor its ancestors may be replaced by agent writes.
        for part in path.ancestors() {
            let m = fs::symlink_metadata(part)?;
            if m.file_type().is_symlink() || m.uid() == policy.agent_uid || m.mode() & 0o022 != 0 {
                return Err(io::Error::other(
                    "disk policy must be protected from agent writes",
                ));
            }
        }
        Ok(policy)
    }

    /// A container without cgroups or capabilities, whose agents have sudo: Core runs as the agent account and
    /// contains work by marking its processes (runtime/linux.rs). Its /var/tmp may be a memory disk.
    pub fn container(&self) -> bool {
        self.cgroup_root.is_none()
    }

    fn check_filesystems(&self, config: &Config) -> io::Result<()> {
        let mount = fs::metadata(&config.repository)?;
        let var_tmp = (!self.container()).then_some(Path::new("/var/tmp"));
        for path in [
            &config.repository,
            &config.state_dir,
            &config.account_home,
            &self.cache_dir,
            Path::new("/tmp"),
            Path::new("/code"),
        ]
        .into_iter()
        .chain(var_tmp)
        .chain(
            config
                .harnesses
                .values()
                .map(|profile| profile.home.as_path()),
        ) {
            if fs::metadata(path)?.dev() != mount.dev() {
                return Err(io::Error::other(
                    "agent paths must share the monitored filesystem",
                ));
            }
        }
        Ok(())
    }

    pub fn prepare(&self, config: &Config) -> io::Result<()> {
        if !cfg!(target_os = "linux") {
            return Err(io::Error::other("disk protection requires Linux"));
        }
        self.check_filesystems(config)?;
        if !self.container() && fs::metadata(&config.state_dir)?.uid() == self.agent_uid {
            return Err(io::Error::other(
                "history must belong to the protected service account",
            ));
        }
        let parent = self
            .cache_dir
            .parent()
            .ok_or_else(|| io::Error::other("invalid cache root"))?;
        for part in parent.ancestors() {
            let m = fs::symlink_metadata(part)?;
            if m.file_type().is_symlink() || m.uid() == self.agent_uid || m.mode() & 0o022 != 0 {
                return Err(io::Error::other("cache root requires protected ancestors"));
            }
        }
        let Some(root) = &self.cgroup_root else {
            return Ok(());
        };
        let current = fs::read_to_string("/proc/self/cgroup")?;
        let current = current
            .lines()
            .find_map(|l| l.strip_prefix("0::"))
            .ok_or_else(|| io::Error::other("cgroup v2 is required"))?;
        let owner = Path::new("/sys/fs/cgroup").join(current.trim_start_matches('/'));
        if *root != owner.join("agents") {
            return Err(io::Error::other(
                "agent cgroups must be inside the core's delegated service",
            ));
        }
        if !root.exists() {
            fs::create_dir(root)?;
        }
        if !root.join("cgroup.freeze").is_file() || !root.join("cgroup.kill").is_file() {
            return Err(io::Error::other(
                "workload freeze and kill controls are required",
            ));
        }
        Ok(())
    }

    /// `floor` replaces the pause threshold after a rescue (`Guard::rescue`).
    fn level(&self, available: u64, previous: Level, floor: Option<u64>) -> Level {
        let blocked = match floor {
            Some(floor) => available < floor,
            None => {
                available < self.pause_bytes
                    || (previous == Level::Blocked && available <= self.resume_bytes)
            }
        };
        // Low space ends a fifth above the warning line, so space hovering at the line
        // (a build writing and deleting files) does not repeat the warning.
        if blocked {
            Level::Blocked
        } else if available <= self.warning_bytes
            || (previous != Level::Normal && available <= self.warning_bytes / 5 * 6)
        {
            Level::LowSpace
        } else {
            Level::Normal
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Level {
    Normal,
    LowSpace,
    Blocked,
}
#[derive(Clone, Serialize)]
pub struct Snapshot {
    pub enabled: bool,
    pub level: Level,
    pub workspace_available_bytes: Option<u64>,
    pub history_available_bytes: Option<u64>,
    pub workspace_total_bytes: Option<u64>,
    pub history_total_bytes: Option<u64>,
    pub sampled_at: Option<u64>,
    pub reason: &'static str,
}
impl Snapshot {
    fn unavailable(enabled: bool) -> Self {
        Self {
            enabled,
            level: if enabled {
                Level::Blocked
            } else {
                Level::Normal
            },
            workspace_available_bytes: None,
            history_available_bytes: None,
            workspace_total_bytes: None,
            history_total_bytes: None,
            sampled_at: None,
            reason: if enabled {
                "measurement_unavailable"
            } else {
                "unprotected_test_mode"
            },
        }
    }
}

/// The file in the history folder that keeps space for history (`Guard::reserve`), and its size: twice the largest
/// record a harness can send (16 MiB lines).
pub(crate) const RESERVE: &str = "reserve";
const RESERVE_BYTES: u64 = 32 << 20;

/// Written into sandboxes on the user's own VPS (`web/lib/sandbox/runtime.ts`).
const VPS_MARKER: &str = "/etc/cloudroom/vps";
/// How long a guard-loop measurement stays valid.
pub(crate) const FRESH: Duration = Duration::from_secs(5);

pub struct Guard {
    policy: Option<Policy>,
    history: PathBuf,
    value: Mutex<(Snapshot, Instant)>,
    writers: Mutex<Vec<Weak<linux::Workload>>>,
    floor: Mutex<Option<u64>>,
    /// The last real reading's level. Normal at boot: the blocked placeholder is no reading (#1188).
    last: Mutex<Level>,
    /// Space history is owed: a missing reserve (`reserve`). Readings count it as used.
    owed: AtomicU64,
    /// The filesystem can't preallocate a reserve, so it keeps none.
    no_reserve: AtomicBool,
}
impl Guard {
    pub fn new(config: &Config) -> io::Result<Self> {
        if let Some(p) = &config.storage {
            p.prepare(config)?;
        }
        Ok(Self {
            policy: config.storage.clone(),
            history: config.state_dir.clone(),
            writers: Mutex::new(Vec::new()),
            floor: Mutex::new(None),
            last: Mutex::new(Level::Normal),
            owed: AtomicU64::new(0),
            no_reserve: AtomicBool::new(false),
            value: Mutex::new((
                Snapshot::unavailable(config.storage.is_some()),
                Instant::now(),
            )),
        })
    }
    pub fn snapshot(&self) -> Snapshot {
        let (value, sampled) = &*self.value.lock().unwrap();
        if !value.enabled || sampled.elapsed() <= FRESH {
            return value.clone();
        }
        // A busy core can delay the guard loop. Re-measure instead of blocking on a stale reading.
        // History shares the workspace filesystem (`check_filesystems`); failed checks stay blocked.
        let measured = (self.policy.as_ref())
            .filter(|_| value.reason == "disk_capacity")
            .and_then(|p| Some((p, disk(&self.history).ok()?)));
        let Some((p, d)) = measured else {
            return Snapshot::unavailable(true);
        };
        let available = d
            .available_bytes
            .saturating_sub(self.owed.load(Ordering::Relaxed));
        Snapshot {
            level: p.level(available, value.level, *self.floor.lock().unwrap()),
            workspace_available_bytes: Some(d.available_bytes),
            history_available_bytes: Some(d.available_bytes),
            sampled_at: Some(now_ms()),
            ..value.clone()
        }
    }
    pub fn blocks(&self) -> bool {
        self.snapshot().level == Level::Blocked
    }
    /// The reading behind a warning or pause, for its notice and record (#1188): free space on the workspace (history
    /// shares its disk), the line that ends or extends the state, and when. In GiB, as `df -h` shows it.
    pub fn measured(&self, s: &Snapshot, workspace: &Path) -> String {
        self.reading(s, workspace, Path::new(VPS_MARKER))
    }
    /// On a VPS (`marker` exists) the disk is the host's, so the agent may see only a small part of what fills it
    /// (#3210).
    fn reading(&self, s: &Snapshot, workspace: &Path, marker: &Path) -> String {
        let (Some(p), Some(w), Some(h), Some(at)) = (
            &self.policy,
            s.workspace_available_bytes,
            s.history_available_bytes,
            s.sampled_at,
        ) else {
            return String::new();
        };
        let (free, owed) = (w.min(h), self.owed.load(Ordering::Relaxed));
        // A pause lasts until space passes the resume line, and a warning until a fifth above its line (`level`). Space
        // owed to history (`reserve`) raises a pause line.
        let (name, line) = match (s.level, *self.floor.lock().unwrap()) {
            (Level::Blocked, Some(floor)) => ("pause line", floor + owed),
            (Level::Blocked, None) if free < p.pause_bytes + owed => {
                ("pause line", p.pause_bytes + owed)
            }
            (Level::Blocked, None) => ("resumes above", p.resume_bytes + owed),
            _ if free <= p.warning_bytes => ("warning line", p.warning_bytes),
            _ => ("warning ends above", p.warning_bytes / 5 * 6),
        };
        let owed = match (s.level, owed >> 20) {
            (Level::Blocked, mib) if mib > 0 => {
                format!(", counting {mib} MiB kept for chat history")
            }
            _ => String::new(),
        };
        let (gib, secs) = (|n: u64| n as f64 / (1u64 << 30) as f64, at / 1000 % 86_400);
        format!(
            " Measured {:02}:{:02}:{:02} UTC: {:.2} GiB free on {}, {name} {:.2} GiB{owed}.{}",
            secs / 3600,
            secs / 60 % 60,
            secs % 60,
            gib(free),
            workspace.display(),
            gib(line),
            if marker.exists() {
                " This thread runs on the user's VPS, and the VPS's other files share this disk. If deleting files here doesn't free enough, ask the user to free space on the VPS, like other projects, Docker images, or logs."
            } else {
                ""
            }
        )
    }
    /// Frozen work never frees space. Once Cloudroom has stopped the command filling the disk, work continues
    /// until half of the space left is used, then pauses again. Space above `resume_bytes` ends the rescue.
    /// The pause line never drops below an eighth of `pause_bytes` (250 MB on a 20 GB box), so agents can't fill
    /// the space Core needs to save history. Returns false at that line: work stays paused until space is freed.
    pub fn rescue(&self) -> bool {
        let Some((available, minimum)) = self.lowest() else {
            return false;
        };
        if available <= minimum {
            return false;
        }
        *self.floor.lock().unwrap() = Some((available / 2).max(minimum));
        true
    }
    /// At or under the lowest pause line, where no rescue wins space: only freed space resumes work (#606).
    pub fn stuck(&self) -> bool {
        self.lowest()
            .is_some_and(|(available, minimum)| available <= minimum)
    }
    /// Keeps RESERVE_BYTES of the disk for history in a file of its own, which a history write refused for space deletes
    /// before it tries again (`Journal::append`), so the reserve holds whatever agents write. Made again once it fits
    /// above the lowest pause line. Until then readings count it as used, so every agent stays paused (#606).
    pub fn reserve(&self) {
        let Some(p) = &self.policy else {
            return;
        };
        let path = self.history.join(RESERVE);
        let missing = !self.no_reserve.load(Ordering::Relaxed)
            && !fs::metadata(&path).is_ok_and(|m| m.len() >= RESERVE_BYTES)
            && (!disk(&self.history)
                .is_ok_and(|d| d.available_bytes >= p.pause_bytes / 8 + RESERVE_BYTES)
                || !self.make_reserve(&path));
        self.owed
            .store(if missing { RESERVE_BYTES } else { 0 }, Ordering::Relaxed);
    }
    /// False if the disk refused it for space. Any other failure means this filesystem can't keep one.
    fn make_reserve(&self, path: &Path) -> bool {
        use std::os::unix::fs::OpenOptionsExt;
        let made = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
            .and_then(|file| allocate(&file, RESERVE_BYTES));
        let Err(error) = made else {
            return true;
        };
        let _ = fs::remove_file(path);
        if matches!(
            error.kind(),
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded
        ) {
            return false;
        }
        self.no_reserve.store(true, Ordering::Relaxed);
        true
    }
    /// The last reading's free space, less what history is owed (`reserve`), and the lowest pause line.
    fn lowest(&self) -> Option<(u64, u64)> {
        let (s, _) = &*self.value.lock().unwrap();
        Some((
            (s.workspace_available_bytes?.min(s.history_available_bytes?))
                .saturating_sub(self.owed.load(Ordering::Relaxed)),
            self.policy.as_ref().map_or(0, |p| p.pause_bytes / 8),
        ))
    }
    pub(crate) fn spawn_writer(
        &self,
        command: &mut Command,
    ) -> io::Result<(tokio::process::Child, Option<Arc<linux::Workload>>)> {
        self.spawn(command, true)
    }

    /// Emergency operator access: runs while storage is blocked and is never frozen,
    /// so a person can read work back and free space.
    pub(crate) fn spawn_operator(
        &self,
        command: &mut Command,
    ) -> io::Result<(tokio::process::Child, Option<Arc<linux::Workload>>)> {
        self.spawn(command, false)
    }

    fn spawn(
        &self,
        command: &mut Command,
        gated: bool,
    ) -> io::Result<(tokio::process::Child, Option<Arc<linux::Workload>>)> {
        // Serialize admission with pause snapshots so a just-started writer is never missed.
        let mut writers = self.writers.lock().unwrap();
        if gated && self.blocks() {
            return Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "storage unsafe; file writes are blocked",
            ));
        }
        let workload = self
            .policy
            .as_ref()
            .map(|policy| {
                let group = Arc::new(linux::Workload::create(policy)?);
                group.attach(command, policy)?;
                Ok::<_, io::Error>(group)
            })
            .transpose()?;
        let child = command.spawn()?;
        writers.retain(|writer| writer.strong_count() > 0);
        if let Some(group) = workload.as_ref().filter(|_| gated) {
            writers.push(Arc::downgrade(group));
        }
        Ok((child, workload))
    }

    pub(crate) async fn pause_writers(&self, paused: bool) -> io::Result<()> {
        let writers: Vec<_> = self
            .writers
            .lock()
            .unwrap()
            .iter()
            .filter_map(Weak::upgrade)
            .collect();
        let mut result = Ok(());
        for writer in writers {
            if let Err(error) = writer.freeze(paused).await {
                result = Err(error);
            }
        }
        result
    }

    pub async fn refresh(&self, config: &Config, workspaces: &super::Workspaces) -> Snapshot {
        let Some(p) = &self.policy else {
            return self.snapshot();
        };
        // Not the stored value's level: Core boots with a blocked placeholder, which paused a fresh Core with 2-2.5 GB free.
        let previous = *self.last.lock().unwrap();
        let measured = async {
            p.check_filesystems(config)?;
            workspaces.check_filesystems()?;
            let (workspace, history) = (disk(workspaces.root())?, disk(&config.state_dir)?);
            let available = (workspace.available_bytes.min(history.available_bytes))
                .saturating_sub(self.owed.load(Ordering::Relaxed));
            let level = {
                let mut floor = self.floor.lock().unwrap();
                if available > p.resume_bytes {
                    *floor = None;
                }
                p.level(available, previous, *floor)
            };
            *self.last.lock().unwrap() = level;
            Ok::<_, io::Error>(Snapshot {
                enabled: true,
                level,
                workspace_available_bytes: Some(workspace.available_bytes),
                history_available_bytes: Some(history.available_bytes),
                workspace_total_bytes: Some(workspace.total_bytes),
                history_total_bytes: Some(history.total_bytes),
                sampled_at: Some(now_ms()),
                reason: "disk_capacity",
            })
        }
        .await
        .unwrap_or_else(|_| Snapshot::unavailable(true));
        *self.value.lock().unwrap() = (measured.clone(), Instant::now());
        measured
    }
    pub async fn clean(&self) -> io::Result<()> {
        let Some(p) = &self.policy else {
            return Ok(());
        };
        // Cleanup proves quiescence through frozen cgroups, so containers without them skip it.
        let Some(groups) = &p.cgroup_root else {
            return Ok(());
        };
        let mut command = Command::new(std::env::current_exe()?);
        command
            .env_clear()
            .arg("--clean-npm-cache")
            .arg(&p.cache_dir)
            .arg(groups)
            .kill_on_drop(true);
        linux::as_agent(&mut command, p.agent_uid, p.agent_gid, None, true)?;
        let result = tokio::time::timeout(Duration::from_secs(5), command.output())
            .await
            .map_err(|_| io::Error::other("cache cleanup timed out"))??;
        if !result.status.success() {
            return Err(io::Error::other("cache cleanup refused"));
        }
        Ok(())
    }
}

#[derive(Clone, Serialize)]
pub(crate) struct Disk {
    pub total_bytes: u64,
    pub used_bytes: u64,
    pub available_bytes: u64,
}
/// A system call, not `df`: when agents fill the process table, starting `df` fails,
/// and an unmeasurable disk pauses all work.
#[cfg(target_os = "linux")]
pub(crate) fn disk(path: &Path) -> io::Result<Disk> {
    use std::os::unix::ffi::OsStrExt;
    unsafe extern "C" {
        fn statvfs(path: *const std::ffi::c_char, buf: *mut u64) -> i32;
    }
    let path = std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(io::Error::other)?;
    // 64-bit Linux `struct statvfs` begins f_bsize, f_frsize, f_blocks, f_bfree, f_bavail, each
    // 8 bytes. The buffer is larger than the whole struct.
    let mut buf = [0u64; 32];
    if unsafe { statvfs(path.as_ptr(), buf.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let [_, unit, blocks, free, available, ..] = buf;
    let bytes = |n: u64| {
        n.checked_mul(unit)
            .ok_or_else(|| io::Error::other("invalid filesystem measurement"))
    };
    Ok(Disk {
        total_bytes: bytes(blocks)?,
        used_bytes: bytes(blocks.saturating_sub(free))?,
        available_bytes: bytes(available)?,
    })
}
#[cfg(not(target_os = "linux"))]
pub(crate) fn disk(_: &Path) -> io::Result<Disk> {
    Err(io::Error::other("disk measurement requires Linux"))
}
/// Allocated blocks, not a sparse file: deleting it must free real space.
#[cfg(target_os = "linux")]
fn allocate(file: &fs::File, bytes: u64) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    unsafe extern "C" {
        fn fallocate(fd: i32, mode: i32, offset: i64, len: i64) -> i32;
    }
    if unsafe { fallocate(file.as_raw_fd(), 0, 0, bytes as i64) } != 0 {
        return Err(io::Error::last_os_error());
    }
    file.sync_all()
}
#[cfg(not(target_os = "linux"))]
fn allocate(_: &fs::File, _: u64) -> io::Result<()> {
    Err(io::Error::other("a reserve requires Linux"))
}

/// Runs only as the agent account, while workloads are frozen or absent. Never traverses
/// arbitrary projects, npm's executable _npx cache, histories, or symlinked directories.
#[cfg(target_os = "linux")]
pub fn clean_npm_cache(root: &Path, groups: &Path) -> io::Result<usize> {
    use std::{
        collections::HashSet,
        os::{fd::AsRawFd, unix::fs::OpenOptionsExt},
    };
    // Linux numbers open flags per CPU: x86_64's O_NOFOLLOW | O_DIRECTORY means O_LARGEFILE | O_DIRECT on aarch64.
    #[cfg(target_arch = "x86_64")]
    const NOFOLLOW: i32 = 0x20000;
    #[cfg(target_arch = "x86_64")]
    const DIRECTORY: i32 = 0x10000;
    #[cfg(target_arch = "aarch64")]
    const NOFOLLOW: i32 = 0x8000;
    #[cfg(target_arch = "aarch64")]
    const DIRECTORY: i32 = 0x4000;
    let open = |path: &Path| {
        fs::OpenOptions::new()
            .read(true)
            .custom_flags(NOFOLLOW | DIRECTORY)
            .open(path)
    };
    let mut dir = open(root)?;
    for name in ["npm", "_cacache", "content-v2", "sha512"] {
        let next = PathBuf::from(format!("/proc/self/fd/{}/{}", dir.as_raw_fd(), name));
        match open(&next) {
            Ok(d) => dir = d,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
            Err(e) => return Err(e),
        }
    }
    let uid = fs::metadata(root)?.uid();
    let mut active = HashSet::new();
    for proc in fs::read_dir("/proc")? {
        let proc = proc?;
        if !proc
            .file_name()
            .to_string_lossy()
            .bytes()
            .all(|b| b.is_ascii_digit())
        {
            continue;
        }
        let Ok(meta) = proc.metadata() else {
            continue;
        };
        if meta.uid() != uid || proc.file_name().to_string_lossy() == std::process::id().to_string()
        {
            continue;
        }
        let membership = fs::read_to_string(proc.path().join("cgroup"))?;
        let relative = membership
            .lines()
            .find_map(|l| l.strip_prefix("0::"))
            .ok_or_else(|| io::Error::other("unknown agent containment"))?;
        let group = Path::new("/sys/fs/cgroup").join(relative.trim_start_matches('/'));
        if !group.starts_with(groups)
            || !fs::read_to_string(group.join("cgroup.events"))?
                .lines()
                .any(|l| l == "frozen 1")
        {
            return Err(io::Error::other(
                "cleanup requires all agent processes to be quiescent",
            ));
        }
        // Mapped files can remain active after their file descriptor is closed.
        // Refuse this cleanup pass if any process maps content from the cache.
        let maps = fs::read_to_string(proc.path().join("maps"))?;
        if maps.contains(root.to_string_lossy().as_ref()) {
            return Err(io::Error::other("cache has active memory mappings"));
        }
        match fs::read_dir(proc.path().join("fd")) {
            Ok(fds) => {
                for fd in fds.flatten() {
                    if let Ok(m) = fs::metadata(fd.path()) {
                        active.insert((m.dev(), m.ino()));
                    }
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(e) => return Err(e), // Unverifiable active users mean no cleanup.
        }
    }
    let hex = |s: &str, len: usize| {
        s.len() == len
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    };
    let mut removed = 0;
    for a in fs::read_dir(format!("/proc/self/fd/{}", dir.as_raw_fd()))? {
        let a = a?;
        if !hex(&a.file_name().to_string_lossy(), 2) {
            continue;
        }
        let Ok(a) = open(&a.path()) else {
            continue;
        };
        for b in fs::read_dir(format!("/proc/self/fd/{}", a.as_raw_fd()))? {
            let b = b?;
            if !hex(&b.file_name().to_string_lossy(), 2) {
                continue;
            }
            let Ok(b) = open(&b.path()) else {
                continue;
            };
            for leaf in fs::read_dir(format!("/proc/self/fd/{}", b.as_raw_fd()))? {
                let leaf = leaf?;
                if !hex(&leaf.file_name().to_string_lossy(), 124) {
                    continue;
                }
                let m = fs::symlink_metadata(leaf.path())?;
                if m.is_file()
                    && m.uid() == uid
                    && m.nlink() == 1
                    && !active.contains(&(m.dev(), m.ino()))
                {
                    // A cache-shaped filename alone never makes customer data disposable.
                    let file = fs::OpenOptions::new()
                        .read(true)
                        .custom_flags(NOFOLLOW)
                        .open(leaf.path())?;
                    let opened = file.metadata()?;
                    if (opened.dev(), opened.ino()) != (m.dev(), m.ino()) {
                        continue;
                    }
                    let digest = std::process::Command::new("/usr/bin/sha512sum")
                        .env_clear()
                        .stdin(file)
                        .output()?;
                    let digest = String::from_utf8_lossy(&digest.stdout);
                    let expected = format!(
                        "{}{}{}",
                        a_name(&a)?,
                        a_name(&b)?,
                        leaf.file_name().to_string_lossy()
                    );
                    if !digest
                        .split_whitespace()
                        .next()
                        .is_some_and(|d| d == expected)
                    {
                        continue;
                    }
                    fs::remove_file(leaf.path())?;
                    removed += 1;
                    if removed >= 512 {
                        return Ok(removed);
                    }
                }
            }
        }
    }
    Ok(removed)
}
#[cfg(target_os = "linux")]
fn a_name(file: &fs::File) -> io::Result<String> {
    use std::os::fd::AsRawFd;
    let path = fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))?;
    path.file_name()
        .and_then(|s| s.to_str())
        .map(str::to_owned)
        .ok_or_else(|| io::Error::other("invalid cache directory"))
}
#[cfg(not(target_os = "linux"))]
pub fn clean_npm_cache(_: &Path, _: &Path) -> io::Result<usize> {
    Err(io::Error::other("cache cleanup requires Linux"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn actual_free_space_warns_without_blocking_and_resumes_below_warning() {
        let policy: Policy = serde_json::from_str(
            r#"{"agent_uid":1001,"agent_gid":1001,"cache_dir":"/cache","cgroup_root":"/agents"}"#,
        )
        .unwrap();
        for (available, before, expected) in [
            (20_000_000_000, Level::Normal, Level::Normal),
            (5_000_000_001, Level::Normal, Level::Normal),
            (5_000_000_001, Level::LowSpace, Level::LowSpace),
            (6_000_000_000, Level::LowSpace, Level::LowSpace),
            (6_000_000_001, Level::LowSpace, Level::Normal),
            (5_000_000_000, Level::Normal, Level::LowSpace),
            (4_999_999_999, Level::Normal, Level::LowSpace),
            (3_000_000_000, Level::LowSpace, Level::LowSpace),
            (2_500_000_001, Level::Normal, Level::LowSpace),
            (2_500_000_001, Level::Blocked, Level::LowSpace),
            (2_500_000_000, Level::Blocked, Level::Blocked),
            (2_499_999_999, Level::Blocked, Level::Blocked),
            (2_000_000_001, Level::Normal, Level::LowSpace),
            (2_000_000_000, Level::Normal, Level::LowSpace),
            (1_999_999_999, Level::LowSpace, Level::Blocked),
            (512_000_000, Level::Normal, Level::Blocked),
            (0, Level::Normal, Level::Blocked),
            (5_000_000_000, Level::Blocked, Level::LowSpace),
            (5_000_000_001, Level::Blocked, Level::LowSpace),
            (6_000_000_001, Level::Blocked, Level::Normal),
        ] {
            let level = policy.level(available, before, None);
            assert_eq!(level, expected, "{available} bytes, previously {before:?}");
            let guard = Guard {
                policy: None,
                history: PathBuf::new(),
                writers: Mutex::new(Vec::new()),
                floor: Mutex::new(None),
                last: Mutex::new(Level::Normal),
                owed: AtomicU64::new(0),
                no_reserve: AtomicBool::new(false),
                value: Mutex::new((
                    Snapshot {
                        enabled: true,
                        level,
                        workspace_available_bytes: Some(available),
                        history_available_bytes: Some(available),
                        reason: "disk_capacity",
                        ..Snapshot::unavailable(true)
                    },
                    Instant::now(),
                )),
            };
            assert_eq!(guard.blocks(), expected == Level::Blocked);
        }
    }

    #[test]
    fn a_rescue_resumes_work_until_half_the_space_left_is_used() {
        let policy: Policy = serde_json::from_str(
            r#"{"agent_uid":1001,"agent_gid":1001,"cache_dir":"/cache","cgroup_root":"/agents"}"#,
        )
        .unwrap();
        let floor = Some(900_000_000);
        assert_eq!(
            policy.level(1_800_000_000, Level::Blocked, floor),
            Level::LowSpace
        );
        assert_eq!(
            policy.level(900_000_000, Level::Blocked, floor),
            Level::LowSpace
        );
        assert_eq!(
            policy.level(899_999_999, Level::LowSpace, floor),
            Level::Blocked
        );
        let guard = Guard {
            policy: None,
            history: PathBuf::new(),
            writers: Mutex::new(Vec::new()),
            floor: Mutex::new(None),
            last: Mutex::new(Level::Normal),
            owed: AtomicU64::new(0),
            no_reserve: AtomicBool::new(false),
            value: Mutex::new((
                Snapshot {
                    enabled: true,
                    level: Level::Blocked,
                    workspace_available_bytes: Some(1_900_000_000),
                    history_available_bytes: Some(1_800_000_000),
                    reason: "disk_capacity",
                    ..Snapshot::unavailable(true)
                },
                Instant::now(),
            )),
        };
        assert!(guard.rescue());
        assert_eq!(*guard.floor.lock().unwrap(), floor);
        // A 20 GB box's pause line stops at 250 MB, and work stays paused below it.
        let guard = Guard {
            policy: Some(policy),
            ..guard
        };
        // A pause names its reading (#1188): the lower free space, the rescue's pause line, and the time.
        let reading = Snapshot {
            sampled_at: Some(37_083_000),
            ..guard.value.lock().unwrap().0.clone()
        };
        let (code, no_vps) = (Path::new("/code"), Path::new("/code/no-vps-marker"));
        assert_eq!(
            guard.reading(&reading, code, no_vps),
            " Measured 10:18:03 UTC: 1.68 GiB free on /code, pause line 0.84 GiB."
        );
        // Still paused above the pause line: it names the line that ends the pause.
        *guard.floor.lock().unwrap() = None;
        let paused = Snapshot {
            workspace_available_bytes: Some(2_300_000_000),
            history_available_bytes: Some(2_300_000_000),
            ..reading
        };
        let line = guard.reading(&paused, code, no_vps);
        assert!(line.ends_with("2.14 GiB free on /code, resumes above 2.33 GiB."));
        // On a VPS the host shares the disk, so the notice names the user's way out (#3210).
        assert_eq!(
            guard.reading(&paused, code, Path::new(env!("CARGO_MANIFEST_DIR"))),
            format!(
                "{} This thread runs on the user's VPS, and the VPS's other files share this disk. If deleting files here doesn't free enough, ask the user to free space on the VPS, like other projects, Docker images, or logs.",
                line
            )
        );
        for (available, rescued, floor) in [
            (400_000_000, true, Some(250_000_000)),
            (250_000_000, false, Some(250_000_000)),
            (4_000_000, false, Some(250_000_000)),
        ] {
            guard.value.lock().unwrap().0.workspace_available_bytes = Some(available);
            guard.value.lock().unwrap().0.history_available_bytes = Some(available);
            assert_eq!(guard.rescue(), rescued, "{available} bytes");
            assert_eq!(*guard.floor.lock().unwrap(), floor);
            // Only there does a prompt to a paused agent wait instead of being refused (#606).
            assert_eq!(guard.stuck(), !rescued, "{available} bytes");
        }
    }

    #[test]
    fn missing_or_stale_measurements_do_not_authorize_writes() {
        let guard = Guard {
            policy: None,
            history: PathBuf::new(),
            writers: Mutex::new(Vec::new()),
            floor: Mutex::new(None),
            last: Mutex::new(Level::Normal),
            owed: AtomicU64::new(0),
            no_reserve: AtomicBool::new(false),
            value: Mutex::new((Snapshot::unavailable(true), Instant::now())),
        };
        assert!(guard.blocks());
        let mut snapshot = Snapshot::unavailable(true);
        snapshot.level = Level::Normal;
        *guard.value.lock().unwrap() = (snapshot, Instant::now() - Duration::from_secs(6));
        assert!(guard.blocks());
    }
}
