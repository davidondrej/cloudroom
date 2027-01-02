//! Linux workload containment. The installer delegates only this service's cgroup. Containers without
//! cgroups (a policy without `cgroup_root`) mark each workload's processes with an inherited variable instead.
use crate::workspace::storage::Policy;
use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
    time::Duration,
};
use tokio::{process::Command, sync::watch};

/// Agent helpers live beside Core's sockets: readable by the agent, writable only by Core's account.
const AGENT_DIR: &str = "/run/cloudroom/agent";
/// Run by non-interactive bash through BASH_ENV and by Claude Code through CLAUDE_ENV_FILE,
/// so each command an agent runs, and all it starts, is what the kernel kills first when
/// memory runs out, never the agent or Core. A harness launched through a bash wrapper (its parent is Core) keeps 0.
/// It runs after login startup files, so a Mac environment they set (#1034, #1033) can't hide tools or logins: the
/// system tool folders go back on PATH, last, at login and in Claude's first shell. Nested non-login bash keeps
/// the command's own PATH (#5641), unless that names Mac folders: Codex runs commands in one, with the PATH from its
/// config. HOME, XDG_CONFIG_HOME and GH_CONFIG_DIR change only when they name a missing Mac folder. Plain sh, since
/// CLAUDE_ENV_FILE may meet zsh.
/// Commands Claude runs (CLAUDECODE, which Claude sets only for them) get back the Anthropic keys Core hid from Claude
/// itself under CLOUDROOM_APP_ names, once and only where unset: deeper shells keep what the command set or unset,
/// and a key the command's own settings set stays (#1340). Tracing (`bash -x`) pauses there, so it never prints them.
/// The same way, the first bash under Claude (CLOUDROOM_LOGIN_ENV, set by Core) gets what a login shell exports, as
/// Codex's `bash -lc` does, but only names still unset and without its output: deeper shells keep their own (#4247).
/// The snapshot goes to a private file, unlinked as soon as it opens (fd 9), so no kill leaves it on disk and a helper the
/// profile leaves running can't hold the read open. The profile never gets fd 9 (it writes through /proc), so it can't
/// redirect the snapshot. It has a hard 3 s cap, can't fail an `errexit` shell, and every tool has an absolute path,
/// since PATH may still be the Mac's here.
const BASH_ENV: &str = r#"{ read -r _cloudroom_parent < /proc/$PPID/comm; } 2>/dev/null
[ "$_cloudroom_parent" = cloudroom ] || { echo 500 > /proc/$$/oom_score_adj; } 2>/dev/null
if [ -z "${BASH_VERSION-}" ] || [ -z "${BASH_SOURCE-}" ] || [ -n "${CLOUDROOM_LOGIN_ENV-}" ] || shopt -q login_shell ||
  case ":${PATH-}:" in *:/Users/*|*:/opt/homebrew/*) ;; *) false ;; esac; then
  for _cloudroom_dir in /usr/local/bin /usr/bin /bin; do
    case ":${PATH-}:" in *":$_cloudroom_dir:"*) ;; *) PATH="${PATH:+$PATH:}$_cloudroom_dir" ;; esac
  done
fi
if [ -n "${CLAUDECODE-}" ]; then
  case $- in *x*) _cloudroom_x=1; { set +x; } 2>/dev/null ;; *) _cloudroom_x= ;; esac
  [ -n "${ANTHROPIC_API_KEY+x}" ] || [ -z "${CLOUDROOM_APP_ANTHROPIC_API_KEY+x}" ] || export ANTHROPIC_API_KEY="$CLOUDROOM_APP_ANTHROPIC_API_KEY"
  [ -n "${ANTHROPIC_AUTH_TOKEN+x}" ] || [ -z "${CLOUDROOM_APP_ANTHROPIC_AUTH_TOKEN+x}" ] || export ANTHROPIC_AUTH_TOKEN="$CLOUDROOM_APP_ANTHROPIC_AUTH_TOKEN"
  _cloudroom_login=${BASH_VERSION:+${CLOUDROOM_LOGIN_ENV-}}
  unset CLOUDROOM_APP_ANTHROPIC_API_KEY CLOUDROOM_APP_ANTHROPIC_AUTH_TOKEN CLOUDROOM_LOGIN_ENV
  [ -z "$_cloudroom_login" ] || [ ! -x /usr/bin/timeout ] || [ ! -x /bin/bash ] || [ ! -x /usr/bin/env ] || [ ! -x /bin/rm ] ||
    ! _cloudroom_login=$(/usr/bin/mktemp /tmp/cloudroom-env.XXXXXXXX 2>/dev/null) || eval '{
  /bin/rm -f "$_cloudroom_login"
  /usr/bin/timeout -k 1 2 /bin/bash -lc "/usr/bin/env -0 >| /proc/$BASHPID/fd/9" >/dev/null </dev/null 9>&-
  while IFS= read -r -d "" _cloudroom_var; do
    _cloudroom_name=${_cloudroom_var%%=*}
    case $_cloudroom_name in _|[0-9]*|*[!A-Za-z0-9_]*) continue ;; esac
    [ -n "${!_cloudroom_name+x}" ] || export "$_cloudroom_var"
  done < /dev/fd/9; } 9<>"$_cloudroom_login" 2>/dev/null; unset _cloudroom_var _cloudroom_name' || :
  [ -z "$_cloudroom_x" ] || set -x
fi
case "${HOME-}" in /Users/*|/Volumes/*)
  if [ ! -e "$HOME" ] && _cloudroom_dir=$(getent passwd "$(id -u)" | cut -d: -f6) && [ -d "$_cloudroom_dir" ]; then HOME=$_cloudroom_dir; fi ;;
esac
case "${XDG_CONFIG_HOME-}" in /Users/*|/Volumes/*) [ -e "$XDG_CONFIG_HOME" ] || unset XDG_CONFIG_HOME ;; esac
case "${GH_CONFIG_DIR-}" in /Users/*|/Volumes/*) [ -e "$GH_CONFIG_DIR" ] || unset GH_CONFIG_DIR ;; esac
unset _cloudroom_parent _cloudroom_dir _cloudroom_x _cloudroom_login
"#;
/// Deno runs NODE_OPTIONS preloads too, and a denied permission makes these calls throw before the user's code runs.
/// Unless Deno grants each one the preload uses (the memory info, CLAUDECODE, with it both aliases, and each key whose
/// alias is set), the whole preload is skipped: no caps and no keys, never half of them (#3628). Node never sets
/// `process.versions.deno`.
macro_rules! node_deno {
    () => {
        r#"if (process.versions.deno) {
  const granted = (descriptor) => globalThis.Deno?.permissions?.querySync?.(descriptor)?.state === 'granted';
  if (!granted({ name: 'sys', kind: 'systemMemoryInfo' }) || !granted({ name: 'env', variable: 'CLAUDECODE' })) return;
  if (process.env.CLAUDECODE && !['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].every((name) => granted({ name: 'env', variable: 'CLOUDROOM_APP_' + name }) && (!('CLOUDROOM_APP_' + name in process.env) || granted({ name: 'env', variable: name })))) return;
}
"#
    };
}
/// Like BASH_ENV, gives the Anthropic keys back once to Node that Claude starts without a shell, such as an MCP server,
/// unless its own settings set one (#1340).
macro_rules! node_keys {
    () => {
        r#"for (const name of process.env.CLAUDECODE ? ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'] : []) {
  const alias = 'CLOUDROOM_APP_' + name;
  if (alias in process.env && !(name in process.env)) process.env[name] = process.env[alias];
  delete process.env[alias];
}
"#
    };
}
/// A container's `os.totalmem()` and `os.freemem()` read the host's RAM, and `next dev` gives its server half of
/// that as a heap limit, far past the container's (#2571). Capped only where Node knows a smaller cgroup limit.
macro_rules! node_memory {
    () => {
        r#"{ const os = require('node:os'), limit = process.constrainedMemory?.(), total = os.totalmem, free = os.freemem;
  if (limit > 0 && limit < total()) {
    os.totalmem = () => Math.min(total(), limit);
    os.freemem = () => Math.min(free(), limit, process.availableMemory?.() ?? limit);
    require('node:module').syncBuiltinESMExports();
  } }
"#
    };
}
const NODE_KEYS: &str = concat!(node_deno!(), node_memory!(), node_keys!());
/// A container's `os.cpus()` lists every host CPU, and tools such as Next.js start a worker per CPU. Older Node (20.19,
/// 22.4) ignores the quota in `os.availableParallelism()` too, so with a readable quota both return min(current count,
/// quota) on each call (#2583). Without one (`node --permission` can't read it), `os.cpus()` keeps the count from
/// startup as before. It restores the keys itself, without requiring keys.cjs: `node --permission` may read only the
/// preload it was given (#2225).
const NODE_CPUS: &str = concat!(
    node_deno!(),
    r#"const os = require('node:os'), cpus = os.cpus, parallelism = os.availableParallelism, usable = parallelism?.();
let quota;
try { const [max, period] = require('node:fs').readFileSync('/sys/fs/cgroup/cpu.max', 'utf8').split(' ').map(Number); quota = Math.max(1, Math.ceil(max / period)); } catch {}
if (quota < Infinity) {
  const capped = () => Math.min(parallelism?.() ?? quota, quota);
  os.cpus = () => cpus().slice(0, capped());
  if (parallelism) os.availableParallelism = capped;
  require('node:module').syncBuiltinESMExports();
} else if (usable) { os.cpus = () => cpus().slice(0, usable); require('node:module').syncBuiltinESMExports(); }
"#,
    node_memory!(),
    node_keys!()
);
/// Python 3.13 reads PYTHON_CPU_COUNT itself; older versions count every host CPU for worker pools. Then it runs the
/// `sitecustomize` this one hides (the user's or the system's), since Python loads only the first it finds. Like
/// NODE_KEYS, it gives the Anthropic keys back once to Python that Claude starts without a shell (#1340).
const PYTHON_CPUS: &str = r#"import importlib.machinery, importlib.util, os, sys
if sys.version_info < (3, 13) and os.environ.get('PYTHON_CPU_COUNT', '').isdigit():
    _count = int(os.environ['PYTHON_CPU_COUNT'])
    os.cpu_count = lambda: _count
for _name in ('ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN') if os.environ.get('CLAUDECODE') else ():
    _app = os.environ.pop('CLOUDROOM_APP_' + _name, None)
    if _app is not None:
        os.environ.setdefault(_name, _app)
_here = os.path.dirname(os.path.abspath(__file__))
_next = importlib.machinery.PathFinder.find_spec('sitecustomize', [p for p in sys.path if os.path.abspath(p or '.') != _here])
if _next and _next.loader:
    _next.loader.exec_module(importlib.util.module_from_spec(_next))
"#;

/// Settings for every harness so one agent fits a container with no swap: commands die before the agent, and tools
/// see the CPUs the container may use instead of the host's. Written once per Core start; nothing outside Linux.
pub(crate) fn agent_env() -> &'static [(&'static str, String)] {
    static ENV: std::sync::OnceLock<Vec<(&'static str, String)>> = std::sync::OnceLock::new();
    ENV.get_or_init(|| {
        let dir = Path::new(AGENT_DIR);
        let helpers = write_helpers(dir).is_ok();
        let mut env = Vec::new();
        if helpers {
            let hook = dir.join("bash-env.sh").display().to_string();
            env.extend([("BASH_ENV", hook.clone()), ("CLAUDE_ENV_FILE", hook)]);
        }
        let quota = cpu_quota();
        if let Some(cpus) = quota {
            env.push(("OMP_NUM_THREADS", cpus.to_string())); // nproc, make -j$(nproc), OpenMP and BLAS
            env.push(("PYTHON_CPU_COUNT", cpus.to_string()));
        }
        // The CPU limits apply only with a quota; the Anthropic keys come back with or without one (#1340).
        if helpers {
            env.push(("NODE_OPTIONS", node_options(dir, quota.is_some())));
            env.push(("PYTHONPATH", dir.display().to_string()));
        }
        env
    })
}

/// One `--require`, since Next.js workers fold repeated ones into a single missing path (#1632): cpus.cjs holds
/// keys.cjs's code too, so the keys come back with or without a quota.
fn node_options(dir: &Path, quota: bool) -> String {
    let file = if quota { "cpus.cjs" } else { "keys.cjs" };
    format!("--require {}", dir.join(file).display())
}

const HELPERS: [(&str, &str); 4] = [
    ("bash-env.sh", BASH_ENV),
    ("cpus.cjs", NODE_CPUS),
    ("keys.cjs", NODE_KEYS),
    ("sitecustomize.py", PYTHON_CPUS),
];

/// Whether the helpers are on disk for the next launch, written again if one went missing (a cleaned /run). Without
/// them, a launch gets none of the variables that name them: Node would fail on a missing `--require` (#1340).
pub(crate) fn helpers_ready() -> bool {
    let dir = Path::new(AGENT_DIR);
    HELPERS.iter().all(|(name, _)| dir.join(name).is_file()) || write_helpers(dir).is_ok()
}

fn write_helpers(dir: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    // One writer at a time: launches starting together share the temporary names, and a lost race in `agent_env`
    // would leave every launch until Core restarts without the hook (#1340).
    static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _writing = WRITING
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    fs::create_dir_all(dir)?;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o755))?;
    for (name, text) in HELPERS {
        // Replaced whole, so an agent already running never reads half a file.
        let temporary = dir.join(format!(".{name}"));
        fs::write(&temporary, text)?;
        fs::set_permissions(&temporary, fs::Permissions::from_mode(0o644))?;
        fs::rename(temporary, dir.join(name))?;
    }
    Ok(())
}

/// The container's CPU quota, rounded up. None without one, where the CPU count tools see is already right.
fn cpu_quota() -> Option<u64> {
    let max = fs::read_to_string("/sys/fs/cgroup/cpu.max").ok()?;
    let mut parts = max.split_whitespace();
    let quota: u64 = parts.next()?.parse().ok()?;
    let period: u64 = parts.next()?.parse().ok()?;
    (period > 0).then(|| quota.div_ceil(period).max(1))
}

static NEXT: AtomicU64 = AtomicU64::new(0);
const MARKER: &[u8] = b"CLOUDROOM_WORKLOAD=";
/// Set on the virtual screen and everything computer use starts on it (see `desktop`).
pub(crate) const DESKTOP_MARKER: &str = "CLOUDROOM_DESKTOP";
const SIGKILL: i32 = 9;
const SIGCONT: i32 = 18;
const SIGSTOP: i32 = 19;

enum Group {
    /// A delegated cgroup: freeze and kill are atomic, and no descendant escapes.
    Cgroup(PathBuf),
    /// Every process carrying `CLOUDROOM_WORKLOAD=<id>`. Core shares the agent's account here, so it may signal
    /// them. Processes that clear their environment or switch user (sudo) escape; the sandbox is the boundary.
    Marked(String),
}

pub struct Workload {
    group: Group,
    paused: watch::Sender<bool>,
    /// The agent account (uid, gid), whose write counters Core may read as that account (`written`).
    agent: Option<(u32, u32)>,
}

/// A process group's disk writes, and the command line of its heaviest member.
pub struct Writer {
    pub bytes: u64,
    pids: Vec<i32>,
    pub command: String,
}
impl Writer {
    pub fn kill(&self) {
        self.pids.iter().for_each(|pid| signal(*pid, SIGKILL));
    }
}

impl Workload {
    pub fn create(policy: &Policy) -> io::Result<Self> {
        let id = format!(
            "agent-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        let group = match &policy.cgroup_root {
            Some(root) => {
                let directory = root.join(id);
                fs::create_dir(&directory)?;
                Group::Cgroup(directory)
            }
            None => Group::Marked(id),
        };
        let (paused, _) = watch::channel(false);
        Ok(Self {
            group,
            paused,
            agent: Some((policy.agent_uid, policy.agent_gid)),
        })
    }
    pub fn attach(&self, command: &mut Command, policy: &Policy) -> io::Result<()> {
        let (uid, gid) = (policy.agent_uid, policy.agent_gid);
        let directory = match &self.group {
            Group::Cgroup(directory) => Some(directory.as_path()),
            Group::Marked(id) => {
                command.env("CLOUDROOM_WORKLOAD", id);
                None
            }
        };
        as_agent(command, uid, gid, directory, !policy.agent_sudo)
    }
    pub fn paused(&self) -> watch::Receiver<bool> {
        self.paused.subscribe()
    }
    pub async fn freeze(&self, frozen: bool) -> io::Result<()> {
        // Never thaw a group this owner did not request to freeze.
        if !frozen && !*self.paused.borrow() {
            return Ok(());
        }
        if let Group::Cgroup(directory) = &self.group {
            fs::write(
                directory.join("cgroup.freeze"),
                if frozen { "1" } else { "0" },
            )?;
        }
        if frozen {
            self.paused.send_replace(true);
        }
        tokio::time::timeout(Duration::from_secs(2), async {
            while !self.settled(frozen)? {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            Ok::<_, io::Error>(())
        })
        .await
        .map_err(|_| io::Error::other("workload freeze state unconfirmed"))??;
        if !frozen {
            self.paused.send_replace(false);
        }
        Ok(())
    }
    /// Whether every process reached the requested state. Marked groups are signalled again on each check,
    /// so processes forked during a freeze are stopped too.
    fn settled(&self, frozen: bool) -> io::Result<bool> {
        match &self.group {
            Group::Cgroup(directory) => Ok(fs::read_to_string(directory.join("cgroup.events"))?
                .lines()
                .any(|l| l == if frozen { "frozen 1" } else { "frozen 0" })),
            Group::Marked(id) => {
                let pending: Vec<_> = members(Some(id))?
                    .into_iter()
                    .filter(|m| m.stopped != frozen)
                    .collect();
                for m in &pending {
                    signal(m.pid, if frozen { SIGSTOP } else { SIGCONT });
                }
                Ok(pending.is_empty())
            }
        }
    }
    fn pids(&self) -> io::Result<Vec<i32>> {
        Ok(match &self.group {
            Group::Cgroup(directory) => fs::read_to_string(directory.join("cgroup.procs"))?
                .lines()
                .filter_map(|line| line.parse().ok())
                .collect(),
            Group::Marked(id) => members(Some(id))?.into_iter().map(|m| m.pid).collect(),
        })
    }
    /// Idle sleep treats processes beyond the launch count as background jobs. Codex starts its code-mode
    /// host on the first command and keeps it for the session, so it is harness, not a background job. The
    /// virtual screen and its browser are neither: an open page alone never keeps the sandbox awake (ADR 0272).
    pub fn process_count(&self) -> Option<usize> {
        Some(
            self.pids()
                .ok()?
                .iter()
                .filter(|pid| !helper(**pid) && !desktop(**pid))
                .count(),
        )
    }
    /// The process group, other than the harness's own, that wrote the most to disk: a tool command, never the
    /// harness or its helpers. The youngest group wins ties. None when nothing but the harness remains.
    pub fn top_writer(&self, harness: u32) -> io::Result<Option<Writer>> {
        let tools = self.tools(harness)?;
        let bytes = written(tools.iter().map(|(pid, ..)| *pid).collect(), self.agent);
        let mut groups: std::collections::HashMap<i32, Vec<(i32, u64, u64)>> = Default::default();
        for ((pid, group, started), bytes) in tools.into_iter().zip(bytes) {
            groups.entry(group).or_default().push((pid, bytes, started));
        }
        let Some(members) = groups.into_values().max_by_key(|m| {
            (
                m.iter().map(|p| p.1).sum::<u64>(),
                m.iter().map(|p| p.2).max(),
            )
        }) else {
            return Ok(None);
        };
        let heaviest = members.iter().max_by_key(|p| (p.1, p.2)).map(|p| p.0);
        let command = heaviest
            .and_then(|pid| fs::read(format!("/proc/{pid}/cmdline")).ok())
            .map(|raw| {
                String::from_utf8_lossy(&raw)
                    .replace('\0', " ")
                    .trim()
                    .to_owned()
            })
            .unwrap_or_default();
        Ok(Some(Writer {
            bytes: members.iter().map(|p| p.1).sum(),
            pids: members.iter().map(|p| p.0).collect(),
            command,
        }))
    }
    /// Kills every tool command group, leaving the harness and its helpers: a stop on a full disk then wakes only the
    /// agent, never what filled the disk (#606). Never the virtual screen or the shared browser, which other agents use.
    pub fn stop_commands(&self, harness: u32) -> io::Result<()> {
        for (pid, ..) in self.tools(harness)? {
            if !desktop(pid) {
                signal(pid, SIGKILL);
            }
        }
        Ok(())
    }
    /// Its processes outside the harness's own group, other than helpers (tool commands): pid, group, start time.
    fn tools(&self, harness: u32) -> io::Result<Vec<(i32, i32, u64)>> {
        let own_group = stat(harness as i32).map(|(_, group, _)| group);
        Ok((self.pids()?.into_iter())
            .filter_map(|pid| stat(pid).map(|(_, group, started)| (pid, group, started)))
            .filter(|(pid, group, _)| {
                *pid != harness as i32 && Some(*group) != own_group && !helper(*pid)
            })
            .collect())
    }
    pub fn terminate(&self) -> io::Result<()> {
        match &self.group {
            // The directory is created exclusively by this Runtime, never supplied by a client.
            Group::Cgroup(directory) => fs::write(directory.join("cgroup.kill"), "1"),
            Group::Marked(id) => {
                members(Some(id))?
                    .iter()
                    .for_each(|m| signal(m.pid, SIGKILL));
                Ok(())
            }
        }
    }
    pub async fn stop(&self) -> io::Result<()> {
        match &self.group {
            Group::Cgroup(directory) => clear_cgroup(directory).await,
            Group::Marked(id) => clear_marked(Some(id)).await,
        }
    }
    /// At startup: ends every workload an earlier run of this service left behind.
    pub async fn clear(policy: &Policy) -> io::Result<()> {
        match &policy.cgroup_root {
            Some(root) => clear_cgroup(root).await,
            None => clear_marked(None).await,
        }
    }
}
impl Drop for Workload {
    fn drop(&mut self) {
        let _ = self.terminate();
        if let Group::Cgroup(directory) = &self.group {
            let _ = fs::remove_dir(directory); // Busy kernel groups are left intact, never recursively deleted.
        }
    }
}

/// Only Runtime-created groups, or the validated service root at startup.
async fn clear_cgroup(directory: &Path) -> io::Result<()> {
    fs::write(directory.join("cgroup.kill"), "1")?;
    tokio::time::timeout(super::SHUTDOWN_GRACE, async {
        loop {
            let events = fs::read_to_string(directory.join("cgroup.events"))?;
            if events.lines().any(|line| line == "populated 0") {
                return Ok(());
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .map_err(|_| io::Error::other("workload exit unconfirmed; refusing replacement"))?
}

/// Kills one marked workload, or every one (`None`), until none of its processes remain. On a loaded sandbox, slow
/// `/proc` scans can use up the grace while the last killed processes still exit (F#2015): one more scan decides.
async fn clear_marked(id: Option<&str>) -> io::Result<()> {
    let cleared = tokio::time::timeout(super::SHUTDOWN_GRACE, async {
        loop {
            let found = members(id)?;
            if found.is_empty() {
                return Ok(());
            }
            found.iter().for_each(|m| signal(m.pid, SIGKILL));
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await;
    if let Ok(result) = cleared {
        return result;
    }
    let left = members(id)?;
    left.iter().for_each(|m| signal(m.pid, SIGKILL));
    if left.is_empty() {
        return Ok(());
    }
    Err(io::Error::other(
        "workload exit unconfirmed; refusing replacement",
    ))
}

struct Member {
    pid: i32,
    stopped: bool,
}
/// Live processes carrying this workload's marker, or any marker. Other users' processes are unreadable and skipped.
fn members(id: Option<&str>) -> io::Result<Vec<Member>> {
    let own = std::process::id();
    let mut found = Vec::new();
    for entry in fs::read_dir("/proc")?.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|s| s.parse::<u32>().ok())
        else {
            continue;
        };
        let Ok(environ) = fs::read(entry.path().join("environ")) else {
            continue;
        };
        let marked = environ.split(|b| *b == 0).any(|var| {
            var.strip_prefix(MARKER)
                .is_some_and(|value| id.is_none_or(|id| value == id.as_bytes()))
        });
        // Exited processes (zombies) have no environment left and hold nothing.
        let state = fs::read_to_string(entry.path().join("stat"))
            .ok()
            .and_then(|stat| stat.rsplit_once(") ")?.1.chars().next());
        if marked
            && pid != own
            && let Some(state) = state.filter(|s| !matches!(s, 'Z' | 'X'))
        {
            found.push(Member {
                pid: pid as i32,
                stopped: matches!(state, 'T' | 't'),
            });
        }
    }
    // A Core started by an agent shares its sandbox. It cannot claim other workloads as leftovers.
    if id.is_none() && !found.is_empty() && std::env::var_os("CLOUDROOM_WORKLOAD").is_some() {
        return Err(io::Error::other(
            "Cannot start Core inside an agent while other workloads are running",
        ));
    }
    Ok(found)
}
/// Codex's code-mode host runs in its own group but holds session state, so it counts as harness.
fn helper(pid: i32) -> bool {
    program(pid, b"codex-code-mode-host")
}
fn program(pid: i32, name: &[u8]) -> bool {
    fs::read(format!("/proc/{pid}/cmdline")).is_ok_and(|cmdline| {
        let program = cmdline.split(|b| *b == 0).next().unwrap_or_default();
        program.rsplit(|b| *b == b'/').next() == Some(name)
    })
}
/// Computer use marks the virtual screen, its helpers and the apps it launches with `CLOUDROOM_DESKTOP=1`; the
/// shared browser is matched by `browser`, and Chromium's crash reporter is never real work. For idle sleep and burn:
/// the disk guard still sees them. An unreadable environment counts as a background job, as before.
fn desktop(pid: i32) -> bool {
    let marked = fs::read(format!("/proc/{pid}/environ")).is_ok_and(|environ| {
        environ
            .split(|b| *b == 0)
            .any(|var| var.strip_prefix(DESKTOP_MARKER.as_bytes()) == Some(b"=1".as_slice()))
    });
    marked || browser(pid) || program(pid, b"chrome_crashpad_handler")
}
/// The shared browser: browser-harness's daemons (`python -m browser_harness.daemon`) and every process of the
/// Chromium its wrapper starts with `--user-data-dir=$HOME/.config/chromium-agent` (web/browser.sh). Chromium wipes
/// its environment and rewrites its command line as one space-joined title, so only a substring can tell (#610).
/// Only those programs match: another process carrying the same words is never paused.
fn browser(pid: i32) -> bool {
    fs::read(format!("/proc/{pid}/cmdline")).is_ok_and(|cmdline| {
        let mut words = cmdline.split(|b| *b == 0 || *b == b' ');
        let program = words.next().unwrap_or_default();
        match program.rsplit(|b| *b == b'/').next().unwrap_or_default() {
            b"chromium" => words.any(|word| {
                word.starts_with(b"--user-data-dir=") && word.ends_with(b"/.config/chromium-agent")
            }),
            name => {
                name.starts_with(b"python")
                    && words
                        .take(2)
                        .eq([b"-m".as_slice(), b"browser_harness.daemon".as_slice()])
            }
        }
    })
}
/// Pauses (SIGSTOP) or resumes (SIGCONT) the shared browser, so an open page burns no Cloud Credits while nothing
/// uses it (#610). Tabs, logins and page state stay; its daemons pause too, so their connection to Chromium survives.
/// Resuming is harmless when nothing is paused. Only the idle sleeper pauses (session `Browser`).
/// Only the agent account's browser: `owner` is its uid, or Core's own when agents share it. Another account's
/// browser on the same server is never touched, even though Core may signal it (`CAP_KILL`).
pub(crate) fn pause_browser(paused: bool, owner: Option<u32>) {
    let owner = owner.unwrap_or_else(|| {
        unsafe extern "C" {
            fn geteuid() -> u32;
        }
        unsafe { geteuid() }
    });
    let Ok(entries) = fs::read_dir("/proc") else {
        return;
    };
    for entry in entries.flatten() {
        if let Some(pid) = entry.file_name().to_str().and_then(|s| s.parse().ok())
            && pid != std::process::id() as i32
            && uid(pid) == Some(owner)
            && browser(pid)
        {
            signal(pid, if paused { SIGSTOP } else { SIGCONT });
        }
    }
}
/// Where a process comes from, for idle burn (docs/scopes/credit-burn.md). Only the agent account's processes are
/// jobs or strays.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Origin {
    /// Core, and what runs in the process group of one of its direct children: harnesses and their helpers, sync,
    /// terminal shells.
    Core(i32),
    /// A command a harness or terminal started in a group of its own, or anything in a live workload: builds, tests,
    /// downloads, servers. Never stopped.
    Job,
    /// Nothing tracks it: orphaned, outside every workload, and started after Core, as are all its descendants.
    Stray,
    /// Other accounts, the virtual screen and shared browser, Codex's host, and anything uncertain.
    Other,
}

/// Sorts processes by origin, each once. Make a new one for each reading: pids are reused.
pub(crate) struct Origins {
    agent: u32,
    core: u32,
    started: u64,
    /// Core's own cgroup, which holds every workload. None where workloads are marked instead.
    cgroup: Option<PathBuf>,
    known: std::collections::HashMap<u32, Origin>,
}

impl Origins {
    pub fn new(policy: &Policy) -> Self {
        let core = std::process::id();
        Self {
            agent: policy.agent_uid,
            core,
            started: stat(core as i32).map_or(u64::MAX, |(_, _, start)| start),
            // Unreadable means everything is in it, so nothing is a stray.
            cgroup: (policy.cgroup_root.is_some())
                .then(|| cgroup(core).unwrap_or_else(|| PathBuf::from("/"))),
            known: Default::default(),
        }
    }

    /// The origin of the process that started at `start` (ticks after boot); `Other` once that process is gone.
    pub fn of(&mut self, pid: u32, start: u64) -> Origin {
        match stat(pid as i32) {
            Some((_, _, now)) if now == start => self.find(pid),
            _ => Origin::Other,
        }
    }

    fn find(&mut self, pid: u32) -> Origin {
        if let Some(origin) = self.known.get(&pid) {
            return *origin;
        }
        // A pid reused mid-walk can't loop.
        self.known.insert(pid, Origin::Other);
        let origin = self.sort(pid).unwrap_or(Origin::Other);
        self.known.insert(pid, origin);
        origin
    }

    fn sort(&mut self, pid: u32) -> Option<Origin> {
        let (parent, group, start) = stat(pid as i32)?;
        if pid == self.core {
            return Some(Origin::Core(group));
        }
        let id = pid as i32;
        if pid <= 1 || uid(id)? != self.agent || desktop(id) || helper(id) {
            return Some(Origin::Other);
        }
        if parent == self.core {
            return Some(Origin::Core(group));
        }
        Some(match (self.find(parent), self.workload(pid)) {
            (Origin::Core(own), _) if own == group => Origin::Core(own),
            (Origin::Core(_) | Origin::Job, _) | (_, Some(true)) => Origin::Job,
            // Chromium's helpers overwrite their environment, so they follow their parent.
            (Origin::Stray, _) => Origin::Stray,
            (_, Some(false)) if parent == 1 && start > self.started => Origin::Stray,
            _ => Origin::Other,
        })
    }

    /// Whether a process runs in Core's cgroup or carries a workload marker. None when unreadable.
    fn workload(&self, pid: u32) -> Option<bool> {
        match &self.cgroup {
            Some(own) => Some(cgroup(pid)?.starts_with(own)),
            None => {
                let environ = fs::read(format!("/proc/{pid}/environ")).ok()?;
                Some(
                    environ
                        .split(|b| *b == 0)
                        .any(|var| var.starts_with(MARKER)),
                )
            }
        }
    }
}

/// A process's cgroup v2 path, from `/proc/PID/cgroup`.
fn cgroup(pid: u32) -> Option<PathBuf> {
    let groups = fs::read_to_string(format!("/proc/{pid}/cgroup")).ok()?;
    groups
        .lines()
        .find_map(|line| line.strip_prefix("0::"))
        .map(PathBuf::from)
}

/// Stops strays: asks each to quit (SIGTERM), then kills what is left 5 s later (SIGKILL). Only the same processes:
/// a pid whose start time changed belongs to another one now.
pub(crate) async fn stop(strays: Vec<(u32, u64)>) {
    let signal = |number| {
        for (pid, start) in &strays {
            if stat(*pid as i32).is_some_and(|(_, _, now)| now == *start) {
                send(*pid as i32, number);
            }
        }
    };
    signal(15);
    tokio::time::sleep(Duration::from_secs(5)).await;
    signal(SIGKILL);
}

/// A process's real uid, from `/proc/PID/status`. Readable even when the process isn't dumpable, unlike the
/// owner of `/proc/PID`, which is then root.
fn uid(pid: i32) -> Option<u32> {
    let status = fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    status.lines().find_map(|line| {
        line.strip_prefix("Uid:")?
            .split_whitespace()
            .next()?
            .parse()
            .ok()
    })
}
/// A process's parent, group and start time, from `/proc/PID/stat`.
fn stat(pid: i32) -> Option<(u32, i32, u64)> {
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let fields: Vec<&str> = stat.rsplit_once(") ")?.1.split_whitespace().collect();
    Some((
        fields.get(1)?.parse().ok()?,
        fields.get(2)?.parse().ok()?,
        fields.get(19)?.parse().ok()?,
    ))
}
/// Processes' disk writes, zero where unreadable. The agent account's counters need ptrace rights, which Core lacks when it runs as another
/// account (cgroups): those are read on a short-lived thread whose file system identity is the agent's (CAP_SETUID,
/// CAP_SETGID), so no other thread's identity or capabilities change. Never as anyone else, root included (#606).
fn written(pids: Vec<i32>, agent: Option<(u32, u32)>) -> Vec<u64> {
    use std::os::unix::fs::MetadataExt;
    fn read(pid: i32) -> Option<u64> {
        let io = fs::read_to_string(format!("/proc/{pid}/io")).ok()?;
        io.lines()
            .find_map(|line| line.strip_prefix("write_bytes: ")?.parse().ok())
    }
    let mut bytes: Vec<_> = pids.iter().map(|pid| read(*pid)).collect();
    let Some((uid, gid)) = agent else {
        return bytes.into_iter().map(Option::unwrap_or_default).collect();
    };
    let agents: Vec<_> = (pids.iter().zip(&bytes))
        .filter(|(pid, b)| {
            b.is_none() && fs::metadata(format!("/proc/{pid}")).is_ok_and(|m| m.uid() == uid)
        })
        .map(|(pid, _)| *pid)
        .collect();
    // A thread that can't start (the process limit) leaves them unread, never panics the disk guard.
    let read_as_agent = (!agents.is_empty())
        .then(|| std::thread::Builder::new().spawn(move || read_as(uid, gid, &agents, read)))
        .and_then(Result::ok);
    if let Some(read_as_agent) = read_as_agent {
        for (pid, found) in read_as_agent.join().unwrap_or_default() {
            if let Some(i) = pids.iter().position(|p| *p == pid) {
                bytes[i] = found;
            }
        }
    }
    bytes.into_iter().map(Option::unwrap_or_default).collect()
}
/// Reads `pids` with this thread's file system identity set to `uid`/`gid`, then sets it back and restores the
/// process's dumpable flag, which a changed identity clears and crash dumps need. Only on a thread of its own.
#[cfg(target_os = "linux")]
fn read_as(
    uid: u32,
    gid: u32,
    pids: &[i32],
    read: fn(i32) -> Option<u64>,
) -> Vec<(i32, Option<u64>)> {
    unsafe extern "C" {
        fn setfsuid(uid: u32) -> i32;
        fn setfsgid(gid: u32) -> i32;
        fn prctl(option: i32, ...) -> i32;
    }
    const PR_GET_DUMPABLE: i32 = 3;
    const PR_SET_DUMPABLE: i32 = 4;
    let dumpable = unsafe { prctl(PR_GET_DUMPABLE) };
    let (own_gid, own_uid) = unsafe { (setfsgid(gid), setfsuid(uid)) };
    let found = pids.iter().map(|pid| (*pid, read(*pid))).collect();
    unsafe {
        setfsuid(own_uid as u32);
        setfsgid(own_gid as u32);
        if (0..=1).contains(&dumpable) {
            prctl(PR_SET_DUMPABLE, dumpable as std::ffi::c_ulong);
        }
    }
    found
}
#[cfg(not(target_os = "linux"))]
fn read_as(_: u32, _: u32, _: &[i32], _: fn(i32) -> Option<u64>) -> Vec<(i32, Option<u64>)> {
    Vec::new()
}
fn signal(pid: i32, number: i32) {
    send(pid, number);
}
/// Asks a process to stop (SIGTERM). False when Core cannot signal it, such as another account's process.
pub(crate) fn terminate(pid: u32) -> bool {
    send(pid as i32, 15)
}
fn send(pid: i32, number: i32) -> bool {
    unsafe extern "C" {
        fn kill(pid: i32, signal: i32) -> i32;
    }
    unsafe { kill(pid, number) == 0 }
}

#[cfg(target_os = "linux")]
pub(crate) fn as_agent(
    command: &mut Command,
    uid: u32,
    gid: u32,
    group: Option<&Path>,
    no_new_privs: bool,
) -> io::Result<()> {
    use std::{io::Write, os::unix::process::CommandExt};
    unsafe extern "C" {
        fn setgroups(size: usize, list: *const u32) -> i32;
        fn setgid(gid: u32) -> i32;
        fn setuid(uid: u32) -> i32;
        fn prctl(option: i32, ...) -> i32;
        fn capset(header: *const [u32; 2], data: *const [u32; 6]) -> i32;
        fn getuid() -> u32;
        fn getgid() -> u32;
    }
    if uid == 0 || gid == 0 {
        return Err(io::Error::other("agent identity must be unprivileged"));
    }
    // In a container without cgroups, Core already runs as the agent and has no right to change identity.
    let switch = unsafe { getuid() != uid || getgid() != gid };
    let mut membership = group
        .map(|g| {
            fs::OpenOptions::new()
                .write(true)
                .open(g.join("cgroup.procs"))
        })
        .transpose()?;
    // Only pre-opened fd writes and Linux syscalls after fork: no allocation or locks.
    // Attach before dropping identity; descendants inherit containment even after setsid().
    unsafe {
        command.as_std_mut().pre_exec(move || {
            if let Some(file) = membership.as_mut() {
                file.write_all(b"0")?;
            }
            if (no_new_privs && prctl(38, 1_u64, 0_u64, 0_u64, 0_u64) != 0) // PR_SET_NO_NEW_PRIVS
            || (switch && (setgroups(0, std::ptr::null()) != 0 || setgid(gid) != 0 || setuid(uid) != 0))
            || prctl(47, 4_u64, 0_u64, 0_u64, 0_u64) != 0 // clear ambient capabilities
            || capset(&[0x20080522, 0], &[0; 6]) != 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(())
}
#[cfg(not(target_os = "linux"))]
pub(crate) fn as_agent(
    _: &mut Command,
    _: u32,
    _: u32,
    _: Option<&Path>,
    _: bool,
) -> io::Result<()> {
    Err(io::Error::other("disk protection requires Linux"))
}

/// Pausing work must not turn an in-flight native RPC into a timeout/replayed task.
pub(super) async fn reply<T>(
    mut result: tokio::sync::oneshot::Receiver<T>,
    mut paused: watch::Receiver<bool>,
    timeout: Duration,
) -> io::Result<T> {
    let mut remaining = timeout;
    loop {
        if *paused.borrow() {
            tokio::select! {
                value = &mut result => return value.map_err(|_| io::Error::other("harness response lost; outcome uncertain")),
                changed = paused.changed() => if changed.is_err() { return Err(io::Error::other("workload owner lost")); },
            }
        } else {
            let start = tokio::time::Instant::now();
            tokio::select! {
                value = &mut result => return value.map_err(|_| io::Error::other("harness response lost; outcome uncertain")),
                _ = tokio::time::sleep(remaining) => return Err(io::Error::new(io::ErrorKind::TimedOut, "harness response timed out; outcome uncertain")),
                changed = paused.changed() => if changed.is_err() { return Err(io::Error::other("workload owner lost")); },
            }
            remaining = remaining.saturating_sub(start.elapsed());
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn nested_bash_keeps_an_explicit_search_path() {
        let home = std::env::temp_dir().join(format!("bash-path-test-{}", std::process::id()));
        fs::create_dir(&home).unwrap();
        fs::write(home.join("hook.sh"), BASH_ENV).unwrap();
        // Claude can restore a snapshot and paste CLAUDE_ENV_FILE after Bash already read BASH_ENV.
        let script = format!(
            r#"export PATH=/Users/me/bin
{BASH_ENV}
command -v ls >/dev/null && PATH="$HOME" /bin/bash -c 'printf %s "$PATH"'"#
        );
        let output = std::process::Command::new("/bin/bash")
            .args(["-c", &script])
            .env_clear()
            .env("HOME", &home)
            .env("CLAUDECODE", "1")
            .env("CLOUDROOM_LOGIN_ENV", "1")
            .env("BASH_ENV", home.join("hook.sh"))
            .output()
            .unwrap();
        // Codex runs commands in a nested bash too, with a PATH its config may take from a Mac.
        let codex = std::process::Command::new("/bin/bash")
            .args(["-c", "command -v ls"])
            .env_clear()
            .env("PATH", "/opt/homebrew/bin:/Users/me/bin")
            .env("BASH_ENV", home.join("hook.sh"))
            .output()
            .unwrap();
        fs::remove_dir_all(&home).unwrap();
        assert!(output.status.success());
        assert_eq!(output.stdout, home.as_os_str().as_encoded_bytes());
        assert!(codex.status.success());
    }

    #[test]
    fn login_startup_files_never_hide_the_system_tools_or_home() {
        let home = std::env::temp_dir().join(format!("bash-env-test-{}", std::process::id()));
        fs::create_dir_all(&home).unwrap();
        fs::write(home.join("hook.sh"), BASH_ENV).unwrap();
        let account = std::process::Command::new("sh")
            .args(["-c", "getent passwd \"$(id -u)\" | cut -d: -f6"])
            .output()
            .unwrap();
        let account = String::from_utf8_lossy(&account.stdout).trim().to_owned();
        for (startup, expected) in [
            (
                "PATH=/opt/homebrew/bin:/usr/bin HOME=/Users/a GH_CONFIG_DIR=/Users/a/gh",
                format!("/opt/homebrew/bin:/usr/bin:/usr/local/bin:/bin|{account}|-"),
            ),
            (
                "PATH=/a/bin:/usr/local/bin:/usr/bin:/bin GH_CONFIG_DIR=/tmp/no-gh",
                format!(
                    "/a/bin:/usr/local/bin:/usr/bin:/bin|{}|/tmp/no-gh",
                    home.display()
                ),
            ),
            (
                "set -eu; unset HOME PATH",
                "/usr/local/bin:/usr/bin:/bin||-".into(),
            ),
        ] {
            fs::write(home.join(".bash_profile"), format!("{startup}\n")).unwrap();
            let output = std::process::Command::new("/bin/bash")
                .args(["-lc", "printf %s \"${PATH-}|${HOME-}|${GH_CONFIG_DIR--}\""])
                .env_clear()
                .env("HOME", &home)
                .env("BASH_ENV", home.join("hook.sh"))
                .output()
                .unwrap();
            assert_eq!(String::from_utf8_lossy(&output.stdout), expected);
        }
        // An app's Anthropic key, hidden from Claude itself, is back in its commands once: a deeper shell keeps the
        // command's own value, a key already set stays, and shells outside Claude (no CLAUDECODE) never get it (#1340).
        let keys = r#"printf %s "${ANTHROPIC_API_KEY-unset}|${CLOUDROOM_APP_ANTHROPIC_API_KEY-gone}|"
ANTHROPIC_API_KEY=temp bash -c 'printf %s "$ANTHROPIC_API_KEY|"'; unset ANTHROPIC_API_KEY
bash -c 'printf %s "${ANTHROPIC_API_KEY-unset}"'"#;
        for (claude, own, expected) in [
            ("1", None, "app|gone|temp|unset"),
            ("1", Some("own"), "own|gone|temp|unset"),
            ("", None, "unset|app|temp|unset"),
        ] {
            let mut command = std::process::Command::new("/bin/bash");
            command
                .args(["-c", keys])
                .env_clear()
                .env("PATH", "/usr/bin:/bin")
                .env("CLAUDECODE", claude)
                .env("CLOUDROOM_APP_ANTHROPIC_API_KEY", "app")
                .env("BASH_ENV", home.join("hook.sh"));
            if let Some(own) = own {
                command.env("ANTHROPIC_API_KEY", own);
            }
            let output = command.output().unwrap();
            assert_eq!(String::from_utf8_lossy(&output.stdout), expected);
        }
        // A traced launcher (`bash -x`) never prints the keys, and is still traced afterwards.
        let output = std::process::Command::new("/bin/bash")
            .args([
                "-xc",
                "printenv ANTHROPIC_API_KEY > /dev/null && case $- in *x*) printf on ;; esac",
            ])
            .env_clear()
            .env("PATH", "/usr/bin:/bin")
            .env("CLAUDECODE", "1")
            .env("CLOUDROOM_APP_ANTHROPIC_API_KEY", "sk-app-secret")
            .env("CLOUDROOM_APP_ANTHROPIC_AUTH_TOKEN", "sk-token-secret")
            .env("BASH_ENV", home.join("hook.sh"))
            .output()
            .unwrap();
        let trace = String::from_utf8_lossy(&output.stderr);
        assert_eq!(String::from_utf8_lossy(&output.stdout), "on");
        assert!(
            !trace.contains("secret") && trace.contains("printf"),
            "{trace}"
        );
        // The first shell under Claude gets what a login shell exports, as Codex's `bash -lc` does: only names still
        // unset, without its output, and a deeper shell keeps what the command unset (#4247).
        // A Mac-only PATH, a helper left running, or a profile that ignores SIGTERM can't drop the exports or hang
        // the command past the 3 s cap (the last one gets nothing, as before).
        // Sourced under errexit, as CLAUDE_ENV_FILE is; the deeper shell gets the hook through BASH_ENV.
        let script = r#". "$HOME/hook.sh"; printf %s "$FOO|$OWN|"; unset FOO
BASH_ENV=$HOME/hook.sh exec bash -c 'printf %s "${FOO-unset}"'"#;
        for (startup, path, expected) in [
            ("echo noisy", "/usr/bin:/bin", "login|own|unset"),
            (
                "PATH=/Users/me/bin; /bin/sleep 9 &",
                "/Users/me/bin",
                "login|own|unset",
            ),
            ("trap '' TERM; /bin/sleep 9", "/usr/bin:/bin", "|own|unset"),
        ] {
            let profile = format!("export FOO=login OWN=login; {startup}\n");
            fs::write(home.join(".bash_profile"), profile).unwrap();
            let started = std::time::Instant::now();
            let output = std::process::Command::new("/bin/bash")
                .args(["-ec", script])
                .env_clear()
                .env("HOME", &home)
                .env("PATH", path)
                .env("CLAUDECODE", "1")
                .env("OWN", "own")
                .env("CLOUDROOM_LOGIN_ENV", "1")
                .output()
                .unwrap();
            assert_eq!(
                String::from_utf8_lossy(&output.stdout),
                expected,
                "{startup}"
            );
            assert!(started.elapsed() < Duration::from_secs(5), "{startup}");
        }
        let _ = fs::remove_dir_all(home);
    }

    #[test]
    fn node_gets_one_preload_that_caps_cpus_and_restores_keys() {
        // Next.js workers fold repeated `--require`s into one missing path, so Core passes one (#1632). Permission
        // mode lets Node read only that preload and the script (#2225), not the quota: `os.cpus()` keeps its startup
        // count and `os.availableParallelism()` stays Node's own, as before #2583.
        let dir = std::env::temp_dir().join(format!("node-preload-test-{}", std::process::id()));
        write_helpers(&dir).unwrap();
        let script = dir.join("check.js");
        fs::write(&script, "const os = require('node:os'); process.stdout.write(`${os.cpus.toString() === '() => cpus().slice(0, usable)' && os.availableParallelism.toString().includes('native')}|${process.env.ANTHROPIC_API_KEY}|${process.env.CLOUDROOM_APP_ANTHROPIC_API_KEY}`)").unwrap();
        for (quota, expected) in [(true, "true|app|undefined"), (false, "false|app|undefined")] {
            let options = node_options(&dir, quota);
            assert_eq!(options.matches("--require").count(), 1, "{options}");
            let output = std::process::Command::new("node")
                .arg("--permission")
                .arg(&script)
                .env_clear()
                .env("PATH", std::env::var_os("PATH").unwrap_or_default())
                .env("NODE_OPTIONS", options)
                .env("CLAUDECODE", "1")
                .env("CLOUDROOM_APP_ANTHROPIC_API_KEY", "app")
                .output()
                .unwrap();
            assert_eq!(
                String::from_utf8_lossy(&output.stdout),
                expected,
                "{}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        // A readable quota below the CPU count caps both counts, in Node and the Node it starts (#2583).
        let quota = dir.join("cpu.max");
        fs::write(&quota, "100000 100000\n").unwrap();
        let preload = NODE_CPUS.replace("/sys/fs/cgroup/cpu.max", &quota.display().to_string());
        fs::write(dir.join("cpus.cjs"), preload).unwrap();
        fs::write(&script, "const os = require('node:os'), own = `${os.availableParallelism()}/${os.cpus().length}`; process.stdout.write(process.argv[2] ? own : `${own}|${require('node:child_process').execFileSync(process.execPath, [__filename, 'child'])}`)").unwrap();
        let output = std::process::Command::new("node")
            .arg(&script)
            .env("NODE_OPTIONS", node_options(&dir, true))
            .output()
            .unwrap();
        assert_eq!(
            String::from_utf8_lossy(&output.stdout),
            "1/1|1/1",
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn node_sees_the_cgroup_memory_limit_not_the_hosts() {
        // A stub stands in for a 1 MiB cgroup limit; with none (0), Node's own figures stay (#2571).
        let dir = std::env::temp_dir().join(format!("node-memory-test-{}", std::process::id()));
        write_helpers(&dir).unwrap();
        let stub = dir.join("limit.cjs");
        let script = "const os = require('node:os'); process.stdout.write(`${os.totalmem() === 2 ** 20}|${os.freemem() <= 2 ** 20}`)";
        for (limit, expected) in [("2 ** 20", "true|true"), ("0", "false|false")] {
            fs::write(&stub, format!("process.constrainedMemory = () => {limit};")).unwrap();
            for file in ["cpus.cjs", "keys.cjs"] {
                let output = std::process::Command::new("node")
                    .args([
                        "-r",
                        &stub.display().to_string(),
                        "-r",
                        &dir.join(file).display().to_string(),
                    ])
                    .args(["-e", script])
                    .env_clear()
                    .env("PATH", std::env::var_os("PATH").unwrap_or_default())
                    .output()
                    .unwrap();
                assert_eq!(String::from_utf8_lossy(&output.stdout), expected, "{file}");
            }
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn deno_runs_the_preload_only_with_each_access_it_uses() {
        // A stub plays Deno: it grants only the listed permissions ('*' for all), and the memory info throws when
        // denied, as without --allow-sys. Missing any access the preload uses skips all of it, so no keys come back;
        // scoped grants run it as before. Node ignores a user's `Deno` global (#3628).
        let dir = std::env::temp_dir().join(format!("node-deno-test-{}", std::process::id()));
        write_helpers(&dir).unwrap();
        let stub = dir.join("deno.cjs");
        let deno = "process.versions.deno = '2';";
        let script = "process.stdout.write(`${process.env.ANTHROPIC_API_KEY}|${process.env.CLOUDROOM_APP_ANTHROPIC_API_KEY}`)";
        for (setup, granted, expected) in [
            (deno, "", "undefined|app"),
            (deno, "env:*", "undefined|app"),
            (
                deno,
                "sys:systemMemoryInfo env:CLAUDECODE env:ANTHROPIC_API_KEY env:CLOUDROOM_APP_ANTHROPIC_API_KEY",
                "undefined|app",
            ),
            (deno, "sys:systemMemoryInfo env:*", "app|undefined"),
            (
                deno,
                "sys:systemMemoryInfo env:CLAUDECODE env:ANTHROPIC_API_KEY env:CLOUDROOM_APP_ANTHROPIC_API_KEY env:CLOUDROOM_APP_ANTHROPIC_AUTH_TOKEN",
                "app|undefined",
            ),
            ("globalThis.Deno = {};", "", "app|undefined"),
            ("globalThis.Deno = null;", "", "app|undefined"),
        ] {
            fs::write(&stub, format!("{setup}\nconst os = require('node:os'), ok = ({{ name, kind, variable }}) => [`${{name}}:*`, `${{name}}:${{kind ?? variable}}`].some((key) => ' {granted} '.includes(` ${{key}} `));\nif (process.versions.deno) globalThis.Deno = {{ permissions: {{ querySync: (descriptor) => ({{ state: ok(descriptor) ? 'granted' : 'prompt' }}) }} }};\nif (process.versions.deno && !ok({{ name: 'sys', kind: 'systemMemoryInfo' }})) process.constrainedMemory = os.totalmem = () => {{ throw new Error('NotCapable'); }};")).unwrap();
            for file in ["cpus.cjs", "keys.cjs"] {
                let output = std::process::Command::new("node")
                    .args(["-r", &stub.display().to_string()])
                    .args(["-r", &dir.join(file).display().to_string()])
                    .args(["-e", script])
                    .env_clear()
                    .env("PATH", std::env::var_os("PATH").unwrap_or_default())
                    .env("CLAUDECODE", "1")
                    .env("CLOUDROOM_APP_ANTHROPIC_API_KEY", "app")
                    .output()
                    .unwrap();
                assert_eq!(
                    String::from_utf8_lossy(&output.stdout),
                    expected,
                    "{file} {setup} {granted}: {}",
                    String::from_utf8_lossy(&output.stderr)
                );
            }
        }
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn nested_core_cannot_target_every_marked_workload() {
        // Run with an inherited marker without changing the environment of parallel tests.
        if std::env::var("CLOUDROOM_WORKLOAD").as_deref() != Ok("nested-core-test") {
            let status = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", std::thread::current().name().unwrap()])
                .env("CLOUDROOM_WORKLOAD", "nested-core-test")
                .status()
                .unwrap();
            assert!(status.success());
            return;
        }
        let mut peer = std::process::Command::new("sleep")
            .arg("30")
            .env("CLOUDROOM_WORKLOAD", "peer-test")
            .spawn()
            .unwrap();
        // Inspect cleanup targets without ever sending signals to other workloads.
        let startup = members(None);
        let targeted = members(Some("peer-test")).unwrap();
        let _ = peer.kill();
        let _ = peer.wait();
        assert!(targeted.iter().any(|m| m.pid == peer.id() as i32));
        assert!(startup.is_err(), "startup would kill a live peer");
    }

    #[test]
    fn idle_burn_never_calls_a_tracked_job_a_stray() {
        // Marked workloads, as in a container. Both orphans' shells exit; only the job keeps its marker.
        let uid = uid(std::process::id() as i32).unwrap();
        let policy: Policy = serde_json::from_value(serde_json::json!({"agent_uid": uid,
            "agent_gid": uid, "cache_dir": "/tmp", "cgroup_root": null, "agent_sudo": true}))
        .unwrap();
        std::thread::sleep(Duration::from_millis(20)); // Start times count 10 ms ticks.
        let orphan = |marked: bool| {
            let mut command = std::process::Command::new("sh");
            command.args(["-c", "sleep 30 > /dev/null 2>&1 & echo $!"]);
            command.env_clear().env("PATH", "/usr/bin:/bin");
            if marked {
                command.env("CLOUDROOM_WORKLOAD", "idle-test");
            }
            let output = command.output().unwrap();
            let pid: u32 = String::from_utf8_lossy(&output.stdout)
                .trim()
                .parse()
                .unwrap();
            (pid, stat(pid as i32).unwrap())
        };
        let (job, (_, _, job_start)) = orphan(true);
        let (stray, (parent, _, stray_start)) = orphan(false);
        let mut harness = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .unwrap();
        let harness_start = stat(harness.id() as i32).unwrap().2;
        let mut origins = Origins::new(&policy);
        assert_eq!(origins.of(job, job_start), Origin::Job);
        assert!(matches!(
            origins.of(harness.id(), harness_start),
            Origin::Core(_)
        ));
        // A reaper other than init in between (some CI containers) leaves it uncertain.
        let expected = if parent == 1 {
            Origin::Stray
        } else {
            Origin::Other
        };
        assert_eq!(origins.of(stray, stray_start), expected);
        assert_eq!(origins.of(stray, stray_start + 1), Origin::Other);
        for pid in [job, stray] {
            send(pid as i32, SIGKILL);
        }
        let _ = harness.kill();
        let _ = harness.wait();
    }

    #[test]
    fn a_full_disk_stops_the_writing_tool_command_not_the_harness() {
        let id = format!("disk-test-{}", std::process::id());
        // A real disk: writes to a memory disk are not counted as disk writes.
        let file = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(&id);
        let spawn = |script: String, detach: bool| {
            use std::os::unix::process::CommandExt;
            let mut command = std::process::Command::new("sh");
            command.args(["-c", &script]).env("CLOUDROOM_WORKLOAD", &id);
            if detach {
                command.process_group(0);
            }
            command.spawn().unwrap()
        };
        let mut harness = spawn("sleep 30".into(), false);
        // The shell itself writes 64 MB, then stays alive. The idle group starts last, so only the
        // write counts can single out the writer.
        let mut writer = spawn(
            format!(
                "i=0; while [ $i -lt 1000 ]; do printf '%065536d' 0; i=$((i+1)); done > {}; sleep 30",
                file.display()
            ),
            true,
        );
        std::thread::sleep(Duration::from_secs(3));
        let mut idle = spawn("sleep 30".into(), true);
        std::thread::sleep(Duration::from_millis(200));
        let workload = Workload {
            group: Group::Marked(id),
            paused: watch::channel(false).0,
            agent: None,
        };
        let top = workload.top_writer(harness.id()).unwrap().unwrap();
        assert!(top.command.starts_with("sh -c i=0"), "{}", top.command);
        assert!(top.bytes >= 64_000_000, "{}", top.bytes);
        top.kill();
        assert!(
            writer.wait().unwrap().code().is_none(),
            "the writer was killed"
        );
        assert!(harness.try_wait().unwrap().is_none() && idle.try_wait().unwrap().is_none());
        for mut child in [harness, idle] {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = fs::remove_file(file);
    }
}
