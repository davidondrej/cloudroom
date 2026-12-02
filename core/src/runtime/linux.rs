//! Linux workload containment. The installer delegates only this service's cgroup. Containers without
//! cgroups (a policy without `cgroup_root`) mark each workload's processes with an inherited variable instead.
use super::sandbox::{self, Container};
use crate::workspace::storage::{Policy, Sandbox};
use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{process::Command, sync::watch};

/// Agent helpers live beside Core's sockets: readable by the agent, writable only by Core's account.
const AGENT_DIR: &str = "/run/cloudroom/agent";
/// Sourced by every non-interactive bash a harness starts (BASH_ENV; Claude Code's command shells skip it and source
/// CLAUDE_ENV_FILE instead), so each command an agent runs, and all it starts, is what the kernel kills first when
/// memory runs out, never the agent or Core. A harness launched through a bash wrapper (its parent is Core) keeps 0.
/// It runs after login startup files, so a Mac environment they set (#1034, #1033) can't hide tools or logins: the
/// system tool folders go back on PATH, last, so the user's own folders still win. HOME, XDG_CONFIG_HOME and
/// GH_CONFIG_DIR change only when they name a missing Mac folder. Plain sh, since CLAUDE_ENV_FILE may meet zsh.
/// Commands Claude runs (CLAUDECODE, which Claude sets only for them) get back the Anthropic keys Core hid from Claude
/// itself under CLOUDROOM_APP_ names, once and only where unset: deeper shells keep what the command set or unset,
/// and a key the command's own settings set stays (#1340). Tracing (`bash -x`) pauses there, so it never prints them.
const BASH_ENV: &str = r#"{ read -r _cloudroom_parent < /proc/$PPID/comm; } 2>/dev/null
[ "$_cloudroom_parent" = cloudroom ] || { echo 500 > /proc/$$/oom_score_adj; } 2>/dev/null
if [ -n "${CLAUDECODE-}" ]; then
  case $- in *x*) _cloudroom_x=1; { set +x; } 2>/dev/null ;; *) _cloudroom_x= ;; esac
  [ -n "${ANTHROPIC_API_KEY+x}" ] || [ -z "${CLOUDROOM_APP_ANTHROPIC_API_KEY+x}" ] || export ANTHROPIC_API_KEY="$CLOUDROOM_APP_ANTHROPIC_API_KEY"
  [ -n "${ANTHROPIC_AUTH_TOKEN+x}" ] || [ -z "${CLOUDROOM_APP_ANTHROPIC_AUTH_TOKEN+x}" ] || export ANTHROPIC_AUTH_TOKEN="$CLOUDROOM_APP_ANTHROPIC_AUTH_TOKEN"
  unset CLOUDROOM_APP_ANTHROPIC_API_KEY CLOUDROOM_APP_ANTHROPIC_AUTH_TOKEN
  [ -z "$_cloudroom_x" ] || set -x
fi
for _cloudroom_dir in /usr/local/bin /usr/bin /bin; do
  case ":${PATH-}:" in *":$_cloudroom_dir:"*) ;; *) PATH="${PATH:+$PATH:}$_cloudroom_dir" ;; esac
done
case "${HOME-}" in /Users/*|/Volumes/*)
  if [ ! -e "$HOME" ] && _cloudroom_dir=$(getent passwd "$(id -u)" | cut -d: -f6) && [ -d "$_cloudroom_dir" ]; then HOME=$_cloudroom_dir; fi ;;
esac
case "${XDG_CONFIG_HOME-}" in /Users/*|/Volumes/*) [ -e "$XDG_CONFIG_HOME" ] || unset XDG_CONFIG_HOME ;; esac
case "${GH_CONFIG_DIR-}" in /Users/*|/Volumes/*) [ -e "$GH_CONFIG_DIR" ] || unset GH_CONFIG_DIR ;; esac
unset _cloudroom_parent _cloudroom_dir _cloudroom_x
"#;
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
const NODE_KEYS: &str = concat!(node_memory!(), node_keys!());
/// A container's `os.cpus()` lists every host CPU, and tools such as Next.js start a worker per CPU. Older Node (20.19,
/// 22.4) ignores the quota in `os.availableParallelism()` too, so with a readable quota both return min(current count,
/// quota) on each call (#2583). Without one (`node --permission` can't read it), `os.cpus()` keeps the count from
/// startup as before. It restores the keys itself, without requiring keys.cjs: `node --permission` may read only the
/// preload it was given (#2225).
const NODE_CPUS: &str = concat!(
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
    /// One `exec` into a session's container (runtime/sandbox.rs), which other workloads share: see `Exec`.
    Container(Box<Exec>),
}

/// Runs each exec's program under `sh`, which stays as its parent: the only process an exec starts that Core can tell
/// apart, by its command line, since Core can't read the environment of the agent's processes in a container.
const WRAPPER: &str = r#""$@"; exit $?"#;
const WRAPPED: &str = "cloudroom-workload=";

/// A workload in a session's container. The agent, its terminals and a relaunch after a model switch share the
/// container, so each owns only its exec: the root (the `WRAPPER` shell whose parent, the engine's shim, is outside the
/// container), every descendant of it, and with a terminal of its own (`-t` makes the root a session leader) every
/// process still in its session, such as `nohup` jobs whose shell exited. The agent's exec also owns the orphans the
/// container's init adopted (daemons, `setsid` jobs), as its cgroup holds them on the host, and freezes the whole
/// container; a terminal's never touches another exec's processes, the agent's included.
struct Exec {
    sandbox: Sandbox,
    container: Container,
    id: String,
    /// False once attached as a terminal.
    agent: AtomicBool,
    /// The root's host PID and start time, once seen: its session outlives it.
    root: Mutex<Option<(i32, u64)>>,
}

/// A container process, from `/proc/PID/stat`.
struct Proc {
    pid: i32,
    parent: i32,
    session: i32,
    stopped: bool,
}

impl Exec {
    /// This exec's live processes, and its root's PID while it runs. Never the container's init.
    fn processes(&self) -> io::Result<(Option<i32>, Vec<Proc>)> {
        let all = processes(&self.container.cgroup)?;
        let inside: HashSet<i32> = all.iter().map(|p| p.pid).collect();
        let init = &self.container.init;
        let mut root = self.root.lock().unwrap();
        if root.is_none() {
            let marker = format!("{WRAPPED}{}", self.id);
            *root = all
                .iter()
                .filter(|p| !inside.contains(&p.parent) && !init.contains(&p.pid))
                .find(|p| wrapped(p.pid, marker.as_bytes()))
                .and_then(|p| Some((p.pid, stat(p.pid)?.2)));
        }
        // A PID reused after the root exited names another process, and its session someone else's.
        let live = root.filter(|(pid, start)| stat(*pid).is_none_or(|(_, _, now)| now == *start));
        let agent = self.agent.load(Ordering::Relaxed);
        let mut owned: HashSet<i32> = (all.iter())
            .filter(|p| {
                live.is_some_and(|(root, _)| p.pid == root || p.session == root)
                    || (agent && init.contains(&p.parent))
            })
            .map(|p| p.pid)
            .collect();
        loop {
            let before = owned.len();
            for p in &all {
                if owned.contains(&p.parent) {
                    owned.insert(p.pid);
                }
            }
            if owned.len() == before {
                break;
            }
        }
        let owned: Vec<Proc> = (all.into_iter())
            .filter(|p| owned.contains(&p.pid) && !init.contains(&p.pid))
            .collect();
        let root = live
            .map(|(pid, _)| pid)
            .filter(|pid| owned.iter().any(|p| p.pid == *pid));
        Ok((root, owned))
    }

    /// SIGKILLs this exec's processes. Each is stopped first, so none forks out of the tree between reading it and
    /// killing it; a child of a killed root would otherwise become an orphan, the agent's.
    fn kill(&self) -> io::Result<()> {
        let mut stopped = HashSet::new();
        for _ in 0..8 {
            let (_, found) = self.processes()?;
            let new: Vec<i32> = (found.iter().map(|p| p.pid))
                .filter(|pid| !stopped.contains(pid))
                .collect();
            if new.is_empty() {
                break;
            }
            for pid in new {
                signal(pid, SIGSTOP);
                stopped.insert(pid);
            }
        }
        stopped.into_iter().for_each(|pid| signal(pid, SIGKILL));
        Ok(())
    }
}

/// The live processes in a container's cgroup. A stopped container has no cgroup, and so none.
fn processes(cgroup: &Path) -> io::Result<Vec<Proc>> {
    let procs = match fs::read_to_string(cgroup.join("cgroup.procs")) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        procs => procs?,
    };
    Ok((procs.lines())
        .filter_map(|line| {
            let pid: i32 = line.parse().ok()?;
            let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
            let mut fields = stat.rsplit_once(") ")?.1.split_whitespace();
            let state = fields.next()?.chars().next()?;
            let mut number = || fields.next()?.parse::<i32>().ok();
            let (parent, _group, session) = (number()?, number()?, number()?);
            (!matches!(state, 'Z' | 'X')).then_some(Proc {
                pid,
                parent,
                session,
                stopped: matches!(state, 'T' | 't'),
            })
        })
        .collect())
}

/// Whether a process is an exec's `WRAPPER` with this marker.
fn wrapped(pid: i32, marker: &[u8]) -> bool {
    fs::read(format!("/proc/{pid}/cmdline")).is_ok_and(|cmdline| {
        let mut args = cmdline.split(|b| *b == 0);
        args.next() == Some(b"/bin/sh")
            && args.next() == Some(b"-c")
            && args.next() == Some(WRAPPER.as_bytes())
            && args.next() == Some(marker)
    })
}

/// `command` under `WRAPPER`, with the same variables and folder; `sandbox::exec` carries them into the container.
fn wrap(command: &Command, id: &str) -> Command {
    let own = command.as_std();
    let mut wrapped = Command::new("/bin/sh");
    wrapped
        .args(["-c", WRAPPER, &format!("{WRAPPED}{id}")])
        // The harness, not the wrapper, may be a link into an npm package that only its package is mounted for.
        .arg(super::sandbox::program(own.get_program()))
        .args(own.get_args())
        .env_clear();
    for (name, value) in own.get_envs() {
        match value {
            Some(value) => wrapped.env(name, value),
            None => wrapped.env_remove(name),
        };
    }
    if let Some(directory) = own.get_current_dir() {
        wrapped.current_dir(directory);
    }
    wrapped
}

/// Computer use's virtual screen and helpers in a container, by program: Core can't read their `CLOUDROOM_DESKTOP`
/// there. Apps it launches look like any background job.
fn screen(pid: i32) -> bool {
    [
        b"Xvfb".as_slice(),
        b"dbus-daemon",
        b"openbox",
        b"at-spi-bus-launcher",
        b"at-spi2-registryd",
        b"cua-driver",
    ]
    .iter()
    .any(|name| program(pid, name))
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
        let group = match (&policy.sandbox, &policy.scope, &policy.cgroup_root) {
            // Only a session's launch has a scope: Core's own commands stay on the host.
            (Some(sandbox), Some(container), _) => Group::Container(Box::new(Exec {
                sandbox: sandbox.clone(),
                container: container.clone(),
                id,
                agent: AtomicBool::new(true),
                root: Mutex::new(None),
            })),
            (.., Some(root)) => {
                let directory = root.join(id);
                fs::create_dir(&directory)?;
                Group::Cgroup(directory)
            }
            (.., None) => Group::Marked(id),
        };
        let (paused, _) = watch::channel(false);
        Ok(Self {
            group,
            paused,
            agent: Some((policy.agent_uid, policy.agent_gid)),
        })
    }
    /// Makes `command` start in this workload, as the agent. In a container it becomes the engine's `exec`, run as
    /// Core's account: only its program, arguments, variables and folder carry over, so set stdio and hooks after.
    pub fn attach(&self, command: &mut Command, policy: &Policy) -> io::Result<()> {
        self.enter(command, policy, false)
    }
    /// `attach` for a terminal's shell: in a container its exec gets a terminal (`-t`) and owns only its own processes.
    pub fn attach_terminal(&self, command: &mut Command, policy: &Policy) -> io::Result<()> {
        self.enter(command, policy, true)
    }
    fn enter(&self, command: &mut Command, policy: &Policy, terminal: bool) -> io::Result<()> {
        let (uid, gid) = (policy.agent_uid, policy.agent_gid);
        let directory = match &self.group {
            Group::Cgroup(directory) => Some(directory.as_path()),
            Group::Marked(id) => {
                command.env("CLOUDROOM_WORKLOAD", id);
                None
            }
            Group::Container(exec) => {
                exec.agent.store(!terminal, Ordering::Relaxed);
                let wrapped = wrap(command, &exec.id);
                *command =
                    sandbox::exec(&exec.sandbox, policy, &exec.container, &wrapped, terminal)?;
                return Ok(());
            }
        };
        as_agent(command, uid, gid, directory, !policy.agent_sudo)
    }
    /// The session container this workload runs in, if any.
    pub fn container(&self) -> Option<&str> {
        match &self.group {
            Group::Container(exec) => Some(&exec.container.name),
            _ => None,
        }
    }
    pub fn paused(&self) -> watch::Receiver<bool> {
        self.paused.subscribe()
    }
    pub async fn freeze(&self, frozen: bool) -> io::Result<()> {
        // Never thaw a group this owner did not request to freeze.
        if !frozen && !*self.paused.borrow() {
            return Ok(());
        }
        match &self.group {
            Group::Cgroup(directory) => fs::write(
                directory.join("cgroup.freeze"),
                if frozen { "1" } else { "0" },
            )?,
            // The engine freezes the container's cgroup; `settled` reads it back.
            Group::Container(exec) if exec.agent.load(Ordering::Relaxed) => {
                sandbox::pause(&exec.sandbox, &exec.container, frozen).await?
            }
            _ => {}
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
    /// Whether every process reached the requested state. Marked groups and a terminal's exec are signalled again
    /// on each check, so processes forked during a freeze are stopped too.
    fn settled(&self, frozen: bool) -> io::Result<bool> {
        let events = |directory: &Path| {
            Ok(fs::read_to_string(directory.join("cgroup.events"))?
                .lines()
                .any(|l| l == if frozen { "frozen 1" } else { "frozen 0" }))
        };
        let pending: Vec<_> = match &self.group {
            Group::Cgroup(directory) => return events(directory),
            Group::Container(exec) if exec.agent.load(Ordering::Relaxed) => {
                return events(&exec.container.cgroup);
            }
            Group::Container(exec) => (exec.processes()?.1.into_iter())
                .filter(|p| p.stopped != frozen)
                .map(|p| p.pid)
                .collect(),
            Group::Marked(id) => (members(Some(id))?.into_iter())
                .filter(|m| m.stopped != frozen)
                .map(|m| m.pid)
                .collect(),
        };
        for pid in &pending {
            signal(*pid, if frozen { SIGSTOP } else { SIGCONT });
        }
        Ok(pending.is_empty())
    }
    fn pids(&self) -> io::Result<Vec<i32>> {
        Ok(match &self.group {
            Group::Cgroup(directory) => fs::read_to_string(directory.join("cgroup.procs"))?
                .lines()
                .filter_map(|line| line.parse().ok())
                .collect(),
            Group::Marked(id) => members(Some(id))?.into_iter().map(|m| m.pid).collect(),
            // Without its root: the wrapper is the exec's plumbing, so counts match a launch on the host.
            Group::Container(exec) => {
                let (root, found) = exec.processes()?;
                (found.into_iter().map(|p| p.pid))
                    .filter(|pid| Some(*pid) != root)
                    .collect()
            }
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
                .filter(|pid| {
                    !helper(**pid)
                        && !desktop(**pid)
                        && !(matches!(self.group, Group::Container(_)) && screen(**pid))
                })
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
    /// In a container `harness` is the engine's client on the host, so the harness's group is its exec root's.
    fn tools(&self, harness: u32) -> io::Result<Vec<(i32, i32, u64)>> {
        let (harness, pids) = match &self.group {
            Group::Container(exec) => match exec.processes()? {
                (Some(root), found) => (root, found.into_iter().map(|p| p.pid).collect()),
                // No root, no harness group to spare: nothing is a tool command.
                (None, _) => return Ok(Vec::new()),
            },
            _ => (harness as i32, self.pids()?),
        };
        let own_group = stat(harness).map(|(_, group, _)| group);
        Ok((pids.into_iter())
            .filter_map(|pid| stat(pid).map(|(_, group, started)| (pid, group, started)))
            .filter(|(pid, group, _)| *pid != harness && Some(*group) != own_group && !helper(*pid))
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
            Group::Container(exec) => exec.kill(),
        }
    }
    pub async fn stop(&self) -> io::Result<()> {
        match &self.group {
            Group::Cgroup(directory) => clear_cgroup(directory).await,
            Group::Marked(id) => clear_marked(Some(id)).await,
            Group::Container(exec) => {
                tokio::time::timeout(super::SHUTDOWN_GRACE, async {
                    while !exec.processes()?.1.is_empty() {
                        exec.kill()?;
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                    Ok::<_, io::Error>(())
                })
                .await
                .map_err(|_| {
                    io::Error::other("workload exit unconfirmed; refusing replacement")
                })??;
                // Its paused container would refuse the next exec.
                if *self.paused.borrow() && exec.agent.load(Ordering::Relaxed) {
                    sandbox::pause(&exec.sandbox, &exec.container, false).await?;
                    self.paused.send_replace(false);
                }
                Ok(())
            }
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
        match &self.group {
            Group::Cgroup(directory) => {
                let _ = fs::remove_dir(directory); // Busy kernel groups are left intact, never recursively deleted.
            }
            // Its paused container would refuse the next exec; `stop` usually thawed it already.
            Group::Container(exec)
                if *self.paused.borrow() && exec.agent.load(Ordering::Relaxed) =>
            {
                if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                    let (sandbox, container) = (exec.sandbox.clone(), exec.container.clone());
                    runtime.spawn(async move { sandbox::pause(&sandbox, &container, false).await });
                }
            }
            _ => {}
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

    // Container workloads (sandbox). None of these call a real engine; tests/sandbox_e2e.rs and the ignored test below do.

    fn sandbox_policy(scope: Option<Container>, cgroup_root: Option<&Path>) -> Policy {
        let uid = uid(std::process::id() as i32).unwrap();
        let mut policy: Policy = serde_json::from_value(serde_json::json!({"agent_uid": uid,
            "agent_gid": uid, "cache_dir": "/tmp", "cgroup_root": cgroup_root, "agent_sudo": true,
            "sandbox": {"engine": "docker", "image": "cloudroom-sandbox:test"}}))
        .unwrap();
        policy.scope = scope;
        policy
    }

    fn fake_container(cgroup: &Path, init: Vec<i32>) -> Container {
        Container {
            session: "s1".into(),
            name: "cloudroom-s1".into(),
            directory: "/tmp".into(),
            cgroup: cgroup.into(),
            init,
        }
    }

    #[test]
    fn attach_runs_the_command_through_the_engine() {
        super::super::sandbox::fake_engine("/usr/bin/docker".into());
        let root = std::env::temp_dir().join(format!("sandbox-attach-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let policy = sandbox_policy(Some(fake_container(&root, vec![])), Some(&root));
        let mut command = Command::new("/bin/true");
        command.arg("--flag").env("SECRET", "sk-secret");
        Workload::create(&policy)
            .unwrap()
            .attach(&mut command, &policy)
            .unwrap();
        let command = command.as_std();
        assert_eq!(command.get_program(), "/usr/bin/docker");
        let args: Vec<_> = command
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert_eq!(args[..2], ["exec", "-i"]);
        assert!(!args.contains(&"-t".to_owned()));
        // The container runs the wrapper as `/bin/sh` exactly, the path `wrapped` matches: never a host link's target
        // (on Debian and Ubuntu /bin/sh links to /usr/bin/dash).
        let at = args.iter().position(|a| a == "cloudroom-s1").unwrap();
        assert_eq!(args[at + 1..at + 4], ["/bin/sh", "-c", WRAPPER]);
        assert!(args.ends_with(&["/bin/true".to_owned(), "--flag".to_owned()]));
        assert!(!args.iter().any(|a| a.contains("sk-secret")), "{args:?}");
        let _ = fs::remove_dir_all(&root);
    }

    /// Through `Workload` against a real engine: the exec's root is found (`wrapped`), its process counts, and `stop`
    /// really ends it inside the container. Needs Docker and the cloudroom-sandbox image, like tests/sandbox_e2e.rs:
    ///   cargo test --lib -- --ignored a_real_container_workload
    #[tokio::test]
    #[ignore]
    async fn a_real_container_workload_counts_and_stops_its_agent() {
        use crate::{runtime::sandbox, workspace::storage::Sandbox};
        let root =
            std::env::temp_dir().join(format!("cloudroom-workload-e2e-{}", std::process::id()));
        for name in ["repo", "home", "cache", "state"] {
            fs::create_dir_all(root.join(name)).unwrap();
        }
        let engine = Sandbox {
            engine: std::env::var("CLOUDROOM_TEST_SANDBOX_ENGINE")
                .unwrap_or_else(|_| "docker".into()),
            image: std::env::var("CLOUDROOM_TEST_SANDBOX_IMAGE")
                .unwrap_or_else(|_| format!("cloudroom-sandbox:{}", env!("CARGO_PKG_VERSION"))),
            memory: None,
            cpus: None,
            pids: None,
            network: "bridge".into(),
        };
        // The test's own account: the service signals container processes with CAP_KILL, a test only its own.
        let own = uid(std::process::id() as i32).unwrap();
        let mut policy: Policy = serde_json::from_value(serde_json::json!({"agent_uid": own,
            "agent_gid": own, "cache_dir": root.join("cache"), "cgroup_root": null, "agent_sudo": true}))
        .unwrap();
        policy.sandbox = Some(engine.clone());
        let config = crate::config::Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            token: "x".repeat(32),
            state_dir: root.join("state"),
            repository: root.join("repo"),
            api_url: None,
            store: "workload-e2e".into(),
            instance: None,
            account_home: root.join("home"),
            default_harness: crate::runtime::Kind::Codex,
            harnesses: Default::default(),
            storage: Some(policy.clone()),
            rpc_timeout: Duration::from_secs(30),
            diagnostic_upload: Duration::from_secs(300),
            previous_exit_wait: Duration::from_secs(1),
        };
        let session = "cloudroom-workload-e2e";
        let result: io::Result<()> = async {
            let container = sandbox::ensure(&engine, &config, session).await?;
            policy.scope = Some(container.clone());
            let workload = Workload::create(&policy)?;
            let mut command = Command::new("sleep");
            command.arg("300").current_dir(root.join("repo"));
            workload.attach(&mut command, &policy)?;
            let mut client = command.spawn()?;
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while workload.process_count().unwrap_or(0) == 0 {
                if std::time::Instant::now() > deadline {
                    return Err(io::Error::other(
                        "the agent's process was never found in its container",
                    ));
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            workload.stop().await?;
            let left = sandbox::pids(&container)?;
            let _ = client.kill().await;
            if !left.is_empty() {
                return Err(io::Error::other(format!(
                    "stop left processes in the container: {left:?}"
                )));
            }
            Ok(())
        }
        .await;
        let _ = sandbox::remove(&engine, session).await;
        let _ = fs::remove_dir_all(&root);
        result.unwrap();
    }

    #[test]
    fn only_a_launch_with_a_scope_runs_in_the_container() {
        let root = std::env::temp_dir().join(format!("sandbox-groups-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let scope = fake_container(&root, vec![]);
        let group = |policy: &Policy| match &Workload::create(policy).unwrap().group {
            Group::Container(exec) => format!("container {}", exec.container.name),
            Group::Cgroup(_) => "cgroup".into(),
            Group::Marked(_) => "marked".into(),
        };
        assert_eq!(
            group(&sandbox_policy(Some(scope.clone()), Some(&root))),
            "container cloudroom-s1"
        );
        // Core's own commands (no scope) stay on the host as before, as does a scope without a sandbox.
        assert_eq!(group(&sandbox_policy(None, Some(&root))), "cgroup");
        assert_eq!(group(&sandbox_policy(None, None)), "marked");
        let mut unsandboxed = sandbox_policy(Some(scope), None);
        unsandboxed.sandbox = None;
        assert_eq!(group(&unsandboxed), "marked");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn an_exec_keeps_its_program_variables_and_folder_under_the_wrapper() {
        let mut command = Command::new("/usr/bin/claude");
        command
            .args(["--print", "a b"])
            .env_clear()
            .env("SECRET", "value")
            .env_remove("GONE")
            .current_dir("/srv/work");
        let wrapped = wrap(&command, "agent-1-2");
        let std = wrapped.as_std();
        assert_eq!(std.get_program(), "/bin/sh");
        let args: Vec<_> = std.get_args().collect();
        assert_eq!(
            args,
            [
                "-c",
                WRAPPER,
                "cloudroom-workload=agent-1-2",
                "/usr/bin/claude",
                "--print",
                "a b"
            ]
        );
        let envs: Vec<_> = std.get_envs().collect();
        assert!(envs.contains(&("SECRET".as_ref(), Some("value".as_ref()))));
        assert!(envs.iter().all(|(name, _)| *name != "GONE"));
        assert_eq!(std.get_current_dir(), Some(Path::new("/srv/work")));
        // The wrapper runs the program with its arguments intact and passes its exit status on.
        let output = std::process::Command::new("/bin/sh")
            .args(["-c", WRAPPER, "cloudroom-workload=x", "sh", "-c"])
            .arg("printf '%s|' \"$@\"; exit 3")
            .args(["sh", "a b", "*"])
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&output.stdout), "a b|*|");
        assert_eq!(output.status.code(), Some(3));
    }

    /// Children of `pid`, or members of session `sid`, from /proc.
    fn related(field: usize, pid: i32) -> Vec<i32> {
        (fs::read_dir("/proc").unwrap().flatten())
            .filter_map(|entry| entry.file_name().to_str()?.parse::<i32>().ok())
            .filter(|child| {
                fs::read_to_string(format!("/proc/{child}/stat")).is_ok_and(|stat| {
                    stat.rsplit_once(") ")
                        .and_then(|(_, rest)| rest.split_whitespace().nth(field))
                        == Some(pid.to_string().as_str())
                })
            })
            .collect()
    }
    fn alive(pid: i32) -> bool {
        fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| {
            !matches!(
                stat.rsplit_once(") ")
                    .and_then(|(_, rest)| rest.chars().next()),
                Some('Z' | 'X') | None
            )
        })
    }
    fn state(pid: i32) -> char {
        let stat = fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
        stat.rsplit_once(") ").unwrap().1.chars().next().unwrap()
    }

    #[tokio::test]
    async fn a_terminals_workload_never_touches_the_agents_processes() {
        use std::os::unix::process::CommandExt;
        unsafe extern "C" {
            fn setsid() -> i32;
        }
        // A fake container: real processes listed in a cgroup.procs of our own. Its init has a child (an orphan the
        // container adopted); the agent's exec and a terminal's run under the wrapper with their real markers.
        let cgroup = std::env::temp_dir().join(format!("sandbox-exec-{}", std::process::id()));
        fs::create_dir_all(&cgroup).unwrap();
        let mut init = std::process::Command::new("sh")
            .args(["-c", "sleep 30 & wait; sleep 30"])
            .process_group(0)
            .spawn()
            .unwrap();
        let exec = |id: &str, script: &str, leader: bool| {
            let mut command = std::process::Command::new("/bin/sh");
            command.args(["-c", WRAPPER, &format!("{WRAPPED}{id}"), "sh", "-c", script]);
            if leader {
                // `-t` makes a terminal's exec lead its own session.
                unsafe {
                    command.pre_exec(|| match setsid() {
                        -1 => Err(io::Error::last_os_error()),
                        _ => Ok(()),
                    });
                }
            }
            command.spawn().unwrap()
        };
        let mut agent_root = exec("agent-test", "sleep 30; :", false);
        // The terminal's shell leaves a job that outlives its subshell, then runs a command.
        let mut terminal_root = exec("terminal-test", "(sleep 30 &); sleep 30; :", true);
        std::thread::sleep(Duration::from_millis(300));
        let init_pid = init.id() as i32;
        let (agent_pid, terminal_pid) = (agent_root.id() as i32, terminal_root.id() as i32);
        let orphan = related(1, init_pid);
        let agent_tree = related(1, agent_pid);
        let terminal_tree: Vec<i32> = related(3, terminal_pid);
        assert_eq!((orphan.len(), agent_tree.len()), (1, 1));
        // Its root, the command's shell and sleep, and the job that left the tree but not the session.
        assert_eq!(terminal_tree.len(), 4, "{terminal_tree:?}");
        let mut procs = vec![init_pid, agent_pid, terminal_pid];
        procs.extend(orphan.iter().chain(&agent_tree).chain(&terminal_tree));
        procs.sort();
        procs.dedup();
        let listed: String = procs.iter().map(|pid| format!("{pid}\n")).collect();
        fs::write(cgroup.join("cgroup.procs"), listed).unwrap();
        let workload = |id: &str, agent: bool| Workload {
            group: Group::Container(Box::new(Exec {
                sandbox: serde_json::from_value(
                    serde_json::json!({"engine": "docker", "image": "test"}),
                )
                .unwrap(),
                container: fake_container(&cgroup, vec![init_pid]),
                id: id.into(),
                agent: AtomicBool::new(agent),
                root: Mutex::new(None),
            })),
            paused: watch::channel(false).0,
            agent: None,
        };
        let agent = workload("agent-test", true);
        let terminal = workload("terminal-test", false);
        // Counts leave out the wrapper and init: the agent's sleep and the adopted orphan.
        assert_eq!(agent.process_count(), Some(2));
        // The harness's group is its exec root's: the orphan, in a group of its own, is a tool command.
        let tools: Vec<i32> = (agent.tools(0).unwrap().into_iter())
            .map(|(pid, ..)| pid)
            .collect();
        assert_eq!(tools, orphan);
        // A terminal's freeze stops only its own processes.
        terminal.freeze(true).await.unwrap();
        assert!(terminal_tree.iter().all(|pid| state(*pid) == 'T'));
        assert!(
            (agent_tree.iter().chain(&orphan).chain([&agent_pid])).all(|pid| state(*pid) != 'T')
        );
        terminal.freeze(false).await.unwrap();
        assert!(terminal_tree.iter().all(|pid| state(*pid) != 'T'));
        // Ending the terminal kills its tree and session, never the agent's exec, its orphans or init.
        drop(terminal);
        let _ = terminal_root.wait();
        std::thread::sleep(Duration::from_millis(100));
        assert!(
            terminal_tree.iter().all(|pid| !alive(*pid)),
            "{terminal_tree:?}"
        );
        assert!(agent_root.try_wait().unwrap().is_none());
        assert!((agent_tree.iter().chain(&orphan)).all(|pid| alive(*pid)));
        // The agent's stop ends its exec and the orphans, never init.
        agent.stop().await.unwrap();
        let _ = agent_root.wait();
        assert!((agent_tree.iter().chain(&orphan)).all(|pid| !alive(*pid)));
        assert!(init.try_wait().unwrap().is_none());
        let _ = init.kill();
        let _ = init.wait();
        let _ = fs::remove_dir_all(cgroup);
    }
}
