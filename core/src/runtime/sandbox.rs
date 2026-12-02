//! One container per session (adr/0002-container-per-session.md). Core drives the engine (`docker`, or `podman`
//! with the same arguments) through its CLI as the service account; agents never get the engine's socket.
//!
//! A session's container starts on its first launch (`ensure`), runs `sleep infinity` under the engine's init, and
//! receives the agent through `exec`. It stops when the session sleeps, starts again on the next prompt, and is
//! removed on close. Core reads the container's processes from its cgroup on the host, read-only, and signals them
//! by host PID (CAP_KILL), so freeze, process counts and the disk guard work as for any other workload.
use crate::{
    config::Config,
    workspace::storage::{Policy, Sandbox},
};
use std::{
    fs, io,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::process::Command;

/// Every container Core starts carries this label, set to its session ID. `clear` finds them by it.
pub const LABEL: &str = "cloudroom.session";
/// A hash of the rest of a container's `run` arguments. A stopped container whose settings changed since (an upgrade's
/// image, new limits or mounts) is made again on its next start; a running one keeps its own until it stops.
const SETTINGS: &str = "cloudroom.settings";
/// Agent helpers (runtime/linux.rs) and Core's sockets (`mac.sock`, `preview.sock`) beside them. The folder, not the
/// files, so sockets Core recreates show up.
const AGENT_DIR: &str = "/run/cloudroom";
/// Core's binary, which is also `room-cli`. Only the file: the image keeps its own Cua Driver beside it.
const CORE: &str = "/usr/local/lib/cloudroom/cloudroom";

/// A session's container as `ensure` left it: running, with its cgroup found.
#[derive(Clone, Debug, PartialEq)]
pub struct Container {
    pub session: String,
    /// `name(session)`.
    pub name: String,
    /// The session's working directory, mounted at the same path.
    pub directory: PathBuf,
    /// The container's cgroup directory on the host, read-only to Core: `cgroup.procs` and `cgroup.events`.
    pub cgroup: PathBuf,
    /// Host PIDs of the engine's init and its `sleep infinity`: never counted, frozen apart or killed as work.
    pub init: Vec<i32>,
}

/// The container's name: `cloudroom-<session>`, with every character outside `[A-Za-z0-9_.-]` replaced by `-`.
pub fn name(session: &str) -> String {
    let session: String = session
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
                c
            } else {
                '-'
            }
        })
        .collect();
    format!("cloudroom-{session}")
}

/// Folders the image has its own of.
fn system(path: &Path) -> bool {
    ["/usr", "/bin", "/sbin", "/lib"]
        .iter()
        .any(|system| path.starts_with(system))
}

/// The npm package folder holding `binary`: `node_modules/<name>` or `node_modules/@scope/<name>`.
fn package(binary: &Path) -> Option<PathBuf> {
    let parts: Vec<_> = binary.components().collect();
    let at = parts
        .iter()
        .rposition(|part| part.as_os_str() == "node_modules")?;
    let scoped = parts
        .get(at + 1)?
        .as_os_str()
        .as_encoded_bytes()
        .starts_with(b"@");
    let end = at + if scoped { 3 } else { 2 };
    (end < parts.len()).then(|| parts[..end].iter().collect())
}

/// The full `run` arguments (after the engine binary) for a session's container: `run -d --init --name ... --label
/// cloudroom.session=<id>`, the limits, the network, the mounts, the image and `sleep infinity`. Separate from
/// `ensure` so tests check them exactly.
pub fn run_args(sandbox: &Sandbox, policy: &Policy, config: &Config, session: &str) -> Vec<String> {
    let mut args: Vec<String> = ["run", "-d", "--init", "--name"].map(String::from).into();
    args.push(name(session));
    args.extend(["--label".into(), format!("{LABEL}={session}")]);
    if let Some(memory) = &sandbox.memory {
        args.extend(["--memory".into(), memory.clone()]);
    }
    if let Some(cpus) = sandbox.cpus {
        args.extend(["--cpus".into(), cpus.to_string()]);
    }
    if let Some(pids) = sandbox.pids {
        args.extend(["--pids-limit".into(), pids.to_string()]);
    }
    args.extend(["--network".into(), sandbox.network.clone()]);
    // The mounts are the host's own folders without user remapping: root in the container could leave a setuid-root
    // file or a device node there. No capabilities and no new privileges keep everything in it the agent's uid.
    // A missing image is an error to fix, never a registry pull (or Podman's short-name search) on a launch.
    args.extend(
        [
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--pull",
            "never",
        ]
        .map(String::from),
    );
    // Same path inside as outside, so every path Core hands the agent stays true. A path already inside a mount
    // as writable (or both read-only) is covered: the engine refuses the same destination twice.
    let mut mounts: Vec<(PathBuf, bool)> = Vec::new();
    let mut mount = |path: PathBuf, read_only: bool| {
        let covered = mounts
            .iter()
            .any(|(outer, ro)| path.starts_with(outer) && (!ro || read_only));
        if !covered && path.exists() {
            mounts.push((path, read_only));
        }
    };
    mount(config.repository.clone(), false);
    mount(config.account_home.clone(), false);
    mount(AGENT_DIR.into(), true);
    mount(CORE.into(), true);
    mount(policy.cache_dir.clone(), false);
    for profile in config.harnesses.values() {
        // A harness home outside the agent home (CODEX_HOME and the like) holds its login.
        mount(profile.home.clone(), false);
        // A relative binary is found on the container's PATH; canonicalizing it would resolve against Core's cwd.
        if profile.binary.is_absolute()
            && let Ok(binary) = fs::canonicalize(&profile.binary)
            && let Some(folder) = binary.parent()
        {
            // A system folder would hide the image's own (its Node in /usr/local/bin, its Cua Driver beside Core):
            // there only the binary goes in, or the npm package it belongs to (`npm --global --prefix /usr/local`
            // links bin/codex into node_modules/@openai/codex, whose platform package npm may hoist beside it).
            // `exec` runs such a link's target, since the link itself isn't mounted.
            if !system(folder) {
                mount(folder.to_owned(), true);
            } else if let Some(package) = package(&binary) {
                if let (Some(parent), Some(stem)) = (package.parent(), package.file_name()) {
                    let mut stem = stem.to_owned();
                    stem.push("-");
                    let mut siblings: Vec<_> = fs::read_dir(parent)
                        .into_iter()
                        .flatten()
                        .flatten()
                        .filter(|entry| {
                            entry
                                .file_name()
                                .as_encoded_bytes()
                                .starts_with(stem.as_encoded_bytes())
                        })
                        .map(|entry| entry.path())
                        .collect();
                    siblings.sort();
                    siblings
                        .into_iter()
                        .for_each(|sibling| mount(sibling, true));
                }
                mount(package, true);
            } else {
                mount(binary, true);
            }
        }
    }
    for (path, read_only) in mounts {
        let path = path.to_string_lossy();
        args.extend([
            "-v".into(),
            format!("{path}:{path}{}", if read_only { ":ro" } else { "" }),
        ]);
    }
    args.extend([
        "--user".into(),
        format!("{}:{}", policy.agent_uid, policy.agent_gid),
        sandbox.image.clone(),
        "sleep".into(),
        "infinity".into(),
    ]);
    let settings = format!("{SETTINGS}={}", settings(&args));
    args.splice(7..7, ["--label".into(), settings]);
    args
}

/// The longest any engine command may take. `run` never pulls (`--pull=never`), so none waits on a registry.
const ENGINE_TIMEOUT: Duration = Duration::from_secs(120);

/// State, host PID and settings of a container.
const INSPECT: &str =
    "{{.State.Status}} {{.State.Pid}} {{index .Config.Labels \"cloudroom.settings\"}}";

/// The `SETTINGS` label's value for `run` arguments without it.
fn settings(args: &[String]) -> String {
    let digest = ring::digest::digest(&ring::digest::SHA256, args.join("\0").as_bytes());
    digest.as_ref()[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Creates the session's container, or starts it when it exists stopped, and returns it running. Called by the session
/// manager before it takes its lock for a launch; slow when the engine is.
pub async fn ensure(sandbox: &Sandbox, config: &Config, session: &str) -> io::Result<Container> {
    let policy = config
        .storage
        .as_ref()
        .ok_or_else(|| io::Error::other("a sandbox needs the storage policy"))?;
    let name = name(session);
    // Another launch of the same session may act between our inspect and our action: each conflict looks again.
    for _ in 0..20 {
        let state = match engine(
            sandbox,
            ["inspect", "--type", "container", "--format", INSPECT, &name],
        )
        .await
        {
            Ok(state) => state,
            Err(e) if e.kind() == io::ErrorKind::NotFound => "missing 0".into(),
            Err(e) => return Err(e),
        };
        let mut fields = state.split_whitespace();
        let (status, pid) = (fields.next().unwrap_or_default(), fields.next());
        let pid: i32 = pid.and_then(|pid| pid.parse().ok()).unwrap_or(0);
        let current = fields.next().unwrap_or_default();
        let wanted = run_args(sandbox, policy, config, session);
        let stale = !wanted
            .iter()
            .any(|arg| arg.strip_prefix(&format!("{SETTINGS}=")) == Some(current));
        let action: Vec<String> = match status {
            "running" if pid > 0 => return found(config, session, name, pid).await,
            "missing" => wanted,
            // Podman's stopped states besides Docker's.
            "created" | "exited" | "stopped" | "configured" | "initialized" if stale => {
                vec!["rm".into(), "-f".into(), name.clone()]
            }
            "created" | "exited" | "stopped" | "configured" | "initialized" => {
                vec!["start".into(), name.clone()]
            }
            "paused" => vec!["unpause".into(), name.clone()],
            "dead" => vec!["rm".into(), "-f".into(), name.clone()],
            // Restarting, stopping, removing: wait for it to settle.
            _ => {
                tokio::time::sleep(Duration::from_millis(250)).await;
                continue;
            }
        };
        match engine(sandbox, &action).await {
            Err(e)
                if !matches!(
                    e.kind(),
                    io::ErrorKind::AlreadyExists | io::ErrorKind::NotFound
                ) && !settled(&e) =>
            {
                return Err(e);
            }
            _ => {}
        }
    }
    Err(io::Error::other(format!("container {name} did not start")))
}

/// A running container's cgroup and init, from its init's host PID.
async fn found(config: &Config, session: &str, name: String, pid: i32) -> io::Result<Container> {
    let cgroup = fs::read_to_string(format!("/proc/{pid}/cgroup"))?
        .lines()
        .find_map(|line| line.strip_prefix("0::"))
        .map(|path| Path::new("/sys/fs/cgroup").join(path.trim_start_matches('/')))
        .ok_or_else(|| io::Error::other("the container's cgroup is not on cgroup v2"))?;
    let mut init = vec![pid];
    // A container just started may not have forked `sleep` yet. Orphans also reparent to init: only `sleep
    // infinity` is init's own.
    for _ in 0..40 {
        let sleepers: Vec<i32> = fs::read_to_string(format!("/proc/{pid}/task/{pid}/children"))
            .unwrap_or_default()
            .split_whitespace()
            .filter_map(|child| child.parse().ok())
            .filter(|child| {
                fs::read(format!("/proc/{child}/cmdline")).is_ok_and(|c| c == b"sleep\0infinity\0")
            })
            .collect();
        if !sleepers.is_empty() {
            init.extend(sleepers);
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Ok(Container {
        session: session.into(),
        name,
        directory: config.repository.clone(),
        cgroup,
        init,
    })
}

/// `command`, rewritten to run inside the container: the engine with `exec -i [-t] -u <agent_uid>:<agent_gid> -w
/// <cwd> -e NAME... <container> <program> <args>`. Variables are passed by name only and set on the engine's own
/// process, so no secret appears on a command line. Stdio is piped and `kill_on_drop` set as `runtime::command` does;
/// a terminal sets its own after. `tty` adds `-t`.
pub fn exec(
    sandbox: &Sandbox,
    policy: &Policy,
    container: &Container,
    command: &Command,
    tty: bool,
) -> io::Result<Command> {
    let command = command.as_std();
    let mut exec = base(sandbox)?;
    exec.args(["exec", "-i"]);
    if tty {
        exec.arg("-t");
    }
    exec.arg("-u")
        .arg(format!("{}:{}", policy.agent_uid, policy.agent_gid))
        .arg("-w")
        .arg(
            command
                .get_current_dir()
                .unwrap_or(container.directory.as_path()),
        );
    for (variable, value) in command.get_envs() {
        let Some(value) = value else {
            continue;
        };
        exec.arg("-e");
        if variable.to_str().is_some_and(engine_reads) {
            let mut pair = variable.to_owned();
            pair.push("=");
            pair.push(value);
            exec.arg(pair);
        } else {
            exec.arg(variable).env(variable, value);
        }
    }
    exec.arg(&container.name)
        .arg(program(command.get_program()))
        .args(command.get_args())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    Ok(exec)
}

/// Host PIDs of the container's processes, without `init`.
pub fn pids(container: &Container) -> io::Result<Vec<i32>> {
    let mut found = Vec::new();
    let mut folders = vec![container.cgroup.clone()];
    while let Some(folder) = folders.pop() {
        // A child cgroup may vanish while we walk; the container's own may not.
        let gone = |e: io::Error| match e.kind() {
            io::ErrorKind::NotFound if folder != container.cgroup => Ok(()),
            _ => Err(e),
        };
        match fs::read_to_string(folder.join("cgroup.procs")) {
            Ok(procs) => found.extend(
                procs
                    .split_whitespace()
                    .filter_map(|pid| pid.parse::<i32>().ok())
                    .filter(|pid| !container.init.contains(pid)),
            ),
            Err(e) => gone(e)?,
        }
        match fs::read_dir(&folder) {
            Ok(entries) => folders.extend(
                entries
                    .flatten()
                    .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
                    .map(|entry| entry.path()),
            ),
            Err(e) => gone(e)?,
        }
    }
    found.sort_unstable();
    Ok(found)
}

/// Freezes (`pause`) or thaws (`unpause`) the whole container through the engine.
pub async fn pause(sandbox: &Sandbox, container: &Container, paused: bool) -> io::Result<()> {
    let verb = if paused { "pause" } else { "unpause" };
    match engine(sandbox, [verb, container.name.as_str()]).await {
        Err(e) if !settled(&e) => Err(e),
        _ => Ok(()),
    }
}

/// Stops the session's container (`stop`), when it exists: the session sleeps. Its files stay.
pub async fn stop(sandbox: &Sandbox, session: &str) -> io::Result<()> {
    missing_is_done(engine(sandbox, ["stop", "-t", "5", &name(session)]).await)
}

/// Removes the session's container (`rm -f`), when it exists: the session closed or was archived.
pub async fn remove(sandbox: &Sandbox, session: &str) -> io::Result<()> {
    missing_is_done(engine(sandbox, ["rm", "-f", &name(session)]).await)
}

/// At Core's start: stops every labelled container, and removes those whose session is not in `keep`.
pub async fn clear(sandbox: &Sandbox, keep: &[String]) -> io::Result<()> {
    let listed = engine(
        sandbox,
        [
            "ps",
            "-a",
            "--filter",
            &format!("label={LABEL}"),
            "--format",
            &format!("{{{{.Names}}}}\t{{{{.Label \"{LABEL}\"}}}}"),
        ],
    )
    .await?;
    let containers: Vec<(&str, &str)> = listed
        .lines()
        .filter_map(|line| line.split_once('\t'))
        .collect();
    if containers.is_empty() {
        return Ok(());
    }
    // One call each: the engine stops them in parallel, so a start with many sessions waits one timeout, not many.
    let mut args = vec!["stop", "-t", "5"];
    args.extend(containers.iter().map(|(name, _)| *name));
    missing_is_done(engine(sandbox, &args).await)?;
    let mut args = vec!["rm", "-f"];
    args.extend(
        containers
            .iter()
            .filter(|(_, session)| !keep.iter().any(|keep| keep == session))
            .map(|(name, _)| *name),
    );
    if args.len() > 2 {
        missing_is_done(engine(sandbox, &args).await)?;
    }
    Ok(())
}

/// Whether the engine refused a pause or unpause because the container already was in that state.
fn settled(e: &io::Error) -> bool {
    let message = e.to_string().to_ascii_lowercase();
    message.contains("already paused") || message.contains("not paused")
}

fn missing_is_done(result: io::Result<String>) -> io::Result<()> {
    match result {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// Runs the engine to completion and returns its standard output. Its error carries the engine's trimmed stderr, with
/// NotFound for a missing container and AlreadyExists for a name taken meanwhile.
async fn engine<I, S>(sandbox: &Sandbox, args: I) -> io::Result<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    let mut command = base(sandbox)?;
    command.args(args).stdin(Stdio::null()).kill_on_drop(true);
    let verb = command
        .as_std()
        .get_args()
        .next()
        .map(|verb| verb.to_string_lossy().into_owned())
        .unwrap_or_default();
    // A hung engine (an upgrade, a wedged containerd) must not hold a launch's startup permit and session lock for
    // ever: the CLI is killed and the launch fails with a reason.
    let output = tokio::time::timeout(ENGINE_TIMEOUT, command.output())
        .await
        .map_err(|_| {
            io::Error::other(format!(
                "{} {verb}: no answer within {}s",
                sandbox.engine,
                ENGINE_TIMEOUT.as_secs()
            ))
        })?
        .map_err(|e| io::Error::other(format!("{} {verb}: {e}", sandbox.engine)))?;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stderr = stderr.trim();
    let lower = stderr.to_ascii_lowercase();
    let kind = if lower.contains("no such container") || lower.contains("no such object") {
        io::ErrorKind::NotFound
    } else if lower.contains("already in use") {
        io::ErrorKind::AlreadyExists
    } else {
        io::ErrorKind::Other
    };
    let detail = if stderr.is_empty() {
        output.status.to_string()
    } else {
        stderr.to_owned()
    };
    Err(io::Error::new(
        kind,
        format!("{} {verb}: {detail}", sandbox.engine),
    ))
}

/// The engine with Core's own environment for what it reads itself, and nothing else of Core's.
fn base(sandbox: &Sandbox) -> io::Result<Command> {
    let mut command = Command::new(binary(sandbox)?);
    command.env_clear().kill_on_drop(true);
    for (variable, value) in std::env::vars_os() {
        if variable.to_str().is_some_and(engine_reads) {
            command.env(variable, value);
        }
    }
    Ok(command)
}

/// A link in a system folder into an npm package (`/usr/local/bin/codex`) isn't mounted: `run_args` mounts the
/// package, so run its script. Only that case: any other program (`/bin/sh`, a link to `/usr/bin/dash`) is the
/// image's own and keeps its path, which process tracking matches (linux.rs `wrapped`).
pub(crate) fn program(program: &std::ffi::OsStr) -> std::ffi::OsString {
    let path = Path::new(program);
    match fs::canonicalize(path) {
        Ok(target)
            if path.is_absolute()
                && path.is_symlink()
                && path.parent().is_some_and(system)
                && system(&target)
                && package(&target).is_some() =>
        {
            target.into_os_string()
        }
        _ => program.to_owned(),
    }
}

/// Variables the engine's CLI (or the Go runtime under it) reads itself. The engine keeps Core's values for them and
/// an agent's own goes to the container in argv, so it can't steer the engine. None of them should hold a secret.
fn engine_reads(variable: &str) -> bool {
    matches!(
        variable,
        "HOME"
            | "PATH"
            | "TMPDIR"
            | "NOTIFY_SOCKET"
            | "CONTAINER_HOST"
            | "CONTAINER_CONNECTION"
            | "CONTAINER_SSHKEY"
            | "REGISTRY_AUTH_FILE"
            | "STORAGE_DRIVER"
            | "STORAGE_OPTS"
            | "SSL_CERT_FILE"
            | "SSL_CERT_DIR"
            | "GODEBUG"
            | "GOGC"
            | "GOMAXPROCS"
            | "GOMEMLIMIT"
            | "GOTRACEBACK"
    ) || [
        "XDG_",
        "DOCKER_",
        "CONTAINERS_",
        "_CONTAINERS_",
        "BUILDKIT_",
        "BUILDX_",
        "LD_",
    ]
    .iter()
    .any(|prefix| variable.starts_with(prefix))
}

#[cfg(test)]
thread_local! {
    /// A fake engine for this test thread.
    static FAKE: std::cell::RefCell<Option<PathBuf>> = const { std::cell::RefCell::new(None) };
}

/// Points this test thread's engine at `path`, for tests outside this module.
#[cfg(test)]
pub(crate) fn fake_engine(path: PathBuf) {
    FAKE.with_borrow_mut(|fake| *fake = Some(path));
}

/// The engine's binary on Core's PATH.
fn binary(sandbox: &Sandbox) -> io::Result<PathBuf> {
    #[cfg(test)]
    if let Some(fake) = FAKE.with_borrow(Clone::clone) {
        return Ok(fake);
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .map(|folder| folder.join(&sandbox.engine))
        .find(|binary| {
            fs::metadata(binary).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
        .ok_or_else(|| io::Error::other(format!("{} is not on PATH", sandbox.engine)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::HarnessConfig;

    #[test]
    fn an_npm_binary_mounts_its_package() {
        let package = |path: &str| super::package(Path::new(path));
        assert_eq!(
            package("/usr/local/lib/node_modules/@openai/codex/bin/codex.js"),
            Some("/usr/local/lib/node_modules/@openai/codex".into())
        );
        assert_eq!(
            package("/usr/lib/node_modules/opencode-ai/bin/opencode"),
            Some("/usr/lib/node_modules/opencode-ai".into())
        );
        assert_eq!(package("/usr/local/bin/claude"), None);
        assert_eq!(package("/usr/lib/node_modules/@scope"), None);
        assert!(system(Path::new("/usr/local/bin")) && !system(Path::new("/opt/codex/bin")));
    }

    /// A temporary folder holding a fake engine that logs each call's arguments (one line, fields separated by
    /// \x1f) and answers from files: `inspect` pops a line (`missing` fails as Docker does), `<verb>.err` makes that
    /// verb fail once with its contents, `ps` prints `ps`, `exec` saves its environment.
    struct Fake(PathBuf);
    impl Fake {
        fn new(test: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "cloudroom-sandbox-{test}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir_all(&dir).unwrap();
            let script = dir.join("docker");
            fs::write(
                &script,
                r#"#!/bin/sh
dir=$(dirname "$0")
for arg in "$@"; do printf '%s\037' "$arg"; done >> "$dir/log"
echo >> "$dir/log"
if [ -f "$dir/$1.err" ]; then cat "$dir/$1.err" >&2; rm "$dir/$1.err"; exit 1; fi
case "$1" in
inspect)
  line=$(head -n 1 "$dir/inspect"); sed -i 1d "$dir/inspect"
  if [ "$line" = missing ]; then echo "Error: No such object: $7" >&2; exit 1; fi
  echo "$line" ;;
ps) cat "$dir/ps" ;;
run) echo 0123456789abcdef ;;
exec) env > "$dir/env" ;;
esac
"#,
            )
            .unwrap();
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
            FAKE.with_borrow_mut(|fake| *fake = Some(script));
            Self(dir)
        }
        fn write(&self, file: &str, text: &str) {
            fs::write(self.0.join(file), text).unwrap();
        }
        /// Each call's arguments, then forgets them.
        fn calls(&self) -> Vec<Vec<String>> {
            let log = fs::read_to_string(self.0.join("log")).unwrap_or_default();
            let _ = fs::remove_file(self.0.join("log"));
            log.lines()
                .map(|line| {
                    line.split_terminator('\x1f')
                        .map(String::from)
                        .collect::<Vec<_>>()
                })
                .collect()
        }
    }
    impl Drop for Fake {
        fn drop(&mut self) {
            FAKE.with_borrow_mut(|fake| *fake = None);
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn sandbox() -> Sandbox {
        Sandbox {
            engine: "docker".into(),
            image: "cloudroom-sandbox:0.1.136".into(),
            memory: Some("2g".into()),
            cpus: Some(1.5),
            pids: Some(1024),
            network: "bridge".into(),
        }
    }

    fn config(dir: &Path) -> Config {
        for folder in ["home/project", "cache", "opt/codex/bin"] {
            fs::create_dir_all(dir.join(folder)).unwrap();
        }
        fs::write(dir.join("opt/codex/bin/codex"), "").unwrap();
        fs::write(dir.join("home/claude"), "").unwrap();
        let harness = |binary: PathBuf| HarnessConfig {
            binary,
            home: dir.join("home"),
            model: "default".into(),
            provider: None,
        };
        Config {
            listen: "127.0.0.1:0".parse().unwrap(),
            token: String::new(),
            state_dir: dir.join("state"),
            repository: dir.join("home/project"),
            api_url: None,
            store: "test".into(),
            instance: None,
            account_home: dir.join("home"),
            default_harness: super::super::Kind::Codex,
            harnesses: [
                (
                    super::super::Kind::Codex,
                    harness(dir.join("opt/codex/bin/codex")),
                ),
                (super::super::Kind::Claude, harness(dir.join("home/claude"))),
                (
                    super::super::Kind::Cursor,
                    harness(dir.join("missing/cursor")),
                ),
                (super::super::Kind::Pi, harness("pi".into())),
            ]
            .into(),
            storage: Some(Policy {
                agent_uid: 1001,
                agent_gid: 1002,
                cache_dir: dir.join("cache"),
                cgroup_root: Some("/sys/fs/cgroup/cloudroom".into()),
                agent_sudo: false,
                warning_bytes: 5,
                pause_bytes: 2,
                resume_bytes: 3,
                sandbox: Some(sandbox()),
                scope: None,
            }),
            rpc_timeout: Duration::from_secs(1),
            diagnostic_upload: Duration::from_secs(1),
            previous_exit_wait: Duration::ZERO,
        }
    }

    fn strings(args: &[&str]) -> Vec<String> {
        args.iter().map(|arg| arg.to_string()).collect()
    }

    #[test]
    fn names_keep_only_safe_characters() {
        assert_eq!(name("thr_ab-C.9"), "cloudroom-thr_ab-C.9");
        assert_eq!(name("a/b c:é"), "cloudroom-a-b-c--");
    }

    #[test]
    fn run_mounts_agent_paths_at_the_same_place() {
        let fake = Fake::new("run-args");
        let dir = fs::canonicalize(&fake.0).unwrap();
        let config = config(&dir);
        let policy = config.storage.as_ref().unwrap();
        let path = |p: &str| dir.join(p).to_string_lossy().into_owned();
        let mut expected = strings(&[
            "run",
            "-d",
            "--init",
            "--name",
            "cloudroom-s1",
            "--label",
            "cloudroom.session=s1",
            "--label",
            "cloudroom.settings=",
            "--memory",
            "2g",
            "--cpus",
            "1.5",
            "--pids-limit",
            "1024",
            "--network",
            "bridge",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--pull",
            "never",
            "-v",
            &format!("{0}:{0}", path("home/project")),
            "-v",
            &format!("{0}:{0}", path("home")),
        ]);
        // Present on Cloudroom's own hosts only.
        for host in [AGENT_DIR, CORE] {
            if Path::new(host).exists() {
                expected.extend(strings(&["-v", &format!("{host}:{host}:ro")]));
            }
        }
        // The harness inside the agent home is covered by its mount; a missing one and one found on PATH add none.
        expected.extend(strings(&[
            "-v",
            &format!("{0}:{0}", path("cache")),
            "-v",
            &format!("{0}:{0}:ro", path("opt/codex/bin")),
            "--user",
            "1001:1002",
            "cloudroom-sandbox:0.1.136",
            "sleep",
            "infinity",
        ]));
        let args = run_args(&sandbox(), policy, &config, "s1");
        // The settings label hashes the rest; any change to them changes it.
        let label = args[8].clone();
        expected[8] = label.clone();
        assert_eq!(args, expected);
        let mut rest = args.clone();
        rest.drain(7..9);
        assert_eq!(label, format!("cloudroom.settings={}", settings(&rest)));
        let limited = Sandbox {
            pids: Some(512),
            ..sandbox()
        };
        assert_ne!(run_args(&limited, policy, &config, "s1")[8], label);

        let bare = Sandbox {
            memory: None,
            cpus: Some(2.0),
            pids: None,
            network: "none".into(),
            ..sandbox()
        };
        let args = run_args(&bare, policy, &config, "s1");
        assert_eq!(
            args[9..19],
            strings(&[
                "--cpus",
                "2",
                "--network",
                "none",
                "--cap-drop",
                "ALL",
                "--security-opt",
                "no-new-privileges",
                "--pull",
                "never"
            ])
        );
        // The agent home is the repository's default: one mount, not two for the same destination.
        let config = Config {
            repository: dir.join("home"),
            ..config.clone()
        };
        let args = run_args(&sandbox(), policy, &config, "s1");
        let home = format!("{0}:{0}", path("home"));
        assert_eq!(args.iter().filter(|arg| **arg == home).count(), 1);
    }

    /// A process shaped like the engine's init: a shell whose child is `sleep infinity`.
    struct Init(std::process::Child);
    impl Init {
        fn start() -> Self {
            Self(
                std::process::Command::new("/bin/sh")
                    .args(["-c", "sleep infinity & wait"])
                    .spawn()
                    .unwrap(),
            )
        }
        fn pid(&self) -> i32 {
            self.0.id() as i32
        }
    }
    impl Drop for Init {
        fn drop(&mut self) {
            let children = fs::read_to_string(format!("/proc/{0}/task/{0}/children", self.pid()))
                .unwrap_or_default();
            for child in children.split_whitespace() {
                let _ = std::process::Command::new("kill").arg(child).status();
            }
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[tokio::test]
    async fn ensure_creates_starts_or_thaws_as_needed() {
        let fake = Fake::new("ensure");
        let config = config(&fake.0);
        let init = Init::start();
        let pid = init.pid();
        let running = format!("running {pid}");
        let inspect = strings(&[
            "inspect",
            "--type",
            "container",
            "--format",
            INSPECT,
            "cloudroom-s1",
        ]);
        let run = run_args(&sandbox(), config.storage.as_ref().unwrap(), &config, "s1");
        let current = run[8].strip_prefix("cloudroom.settings=").unwrap();
        let (exited, created) = (
            format!("exited 0 {current}"),
            format!("created 0 {current}"),
        );
        let verb = |verb: &str| strings(&[verb, "cloudroom-s1"]);
        for (states, error, expected) in [
            (
                vec!["missing", &running],
                None,
                vec![inspect.clone(), run.clone(), inspect.clone()],
            ),
            (
                vec![&exited, &running],
                None,
                vec![inspect.clone(), verb("start"), inspect.clone()],
            ),
            (
                vec![&created, &running],
                None,
                vec![inspect.clone(), verb("start"), inspect.clone()],
            ),
            // Stopped with older settings (an upgrade's image): made again rather than started.
            (
                vec!["exited 0 0123456789abcdef", "missing", &running],
                None,
                vec![
                    inspect.clone(),
                    strings(&["rm", "-f", "cloudroom-s1"]),
                    inspect.clone(),
                    run.clone(),
                    inspect.clone(),
                ],
            ),
            (
                vec!["paused 77", &running],
                None,
                vec![inspect.clone(), verb("unpause"), inspect.clone()],
            ),
            (vec![&running], None, vec![inspect.clone()]),
            // A concurrent launch created it first: look again instead of failing.
            (
                vec!["missing", &running],
                Some((
                    "run",
                    "docker: Error response from daemon: Conflict. The container name \"/cloudroom-s1\" is already in use by container \"abc\".",
                )),
                vec![inspect.clone(), run.clone(), inspect.clone()],
            ),
            // ...or thawed it.
            (
                vec!["paused 77", &running],
                Some((
                    "unpause",
                    "Error response from daemon: Container cloudroom-s1 is not paused",
                )),
                vec![inspect.clone(), verb("unpause"), inspect.clone()],
            ),
        ] {
            fake.write("inspect", &(states.join("\n") + "\n"));
            if let Some((verb, message)) = error {
                fake.write(&format!("{verb}.err"), message);
            }
            let container = ensure(&sandbox(), &config, "s1").await.unwrap();
            assert_eq!(fake.calls(), expected, "{states:?}");
            let path = fs::read_to_string(format!("/proc/{pid}/cgroup")).unwrap();
            let path = path.lines().find_map(|l| l.strip_prefix("0::")).unwrap();
            assert_eq!(
                container.cgroup,
                Path::new("/sys/fs/cgroup").join(&path[1..])
            );
            assert_eq!(container.name, "cloudroom-s1");
            assert_eq!(container.session, "s1");
            assert_eq!(container.directory, config.repository);
            assert_eq!(container.init.len(), 2, "init and its sleep");
            assert_eq!(container.init[0], pid);
            assert_eq!(
                fs::read(format!("/proc/{}/cmdline", container.init[1])).unwrap(),
                b"sleep\0infinity\0"
            );
        }

        // Any other engine failure is the launch's error, with the engine's own words.
        fake.write("inspect", "missing\n");
        fake.write(
            "run.err",
            "  Unable to find image 'cloudroom-sandbox:0.1.136' locally\n",
        );
        let error = ensure(&sandbox(), &config, "s1").await.unwrap_err();
        assert_eq!(
            error.to_string(),
            "docker run: Unable to find image 'cloudroom-sandbox:0.1.136' locally"
        );
        fake.write(
            "inspect.err",
            "permission denied while trying to connect to the Docker daemon socket",
        );
        let error = ensure(&sandbox(), &config, "s1").await.unwrap_err();
        assert!(
            error
                .to_string()
                .starts_with("docker inspect: permission denied"),
            "{error}"
        );
    }

    #[tokio::test]
    async fn exec_passes_variables_by_name_only() {
        let fake = Fake::new("exec");
        let config = config(&fake.0);
        let policy = config.storage.as_ref().unwrap();
        let container = Container {
            session: "s1".into(),
            name: "cloudroom-s1".into(),
            directory: config.repository.clone(),
            cgroup: "/sys/fs/cgroup/x".into(),
            init: vec![1],
        };
        let mut command = Command::new("/home/agent/.local/bin/codex");
        command
            .args(["app-server", "--listen", "stdio://"])
            .env_clear()
            .env("OPENAI_API_KEY", "sk-secret-value")
            .env("HOME", "/home/agent")
            .env("XDG_CONFIG_HOME", "/home/agent/.config")
            .env("LANG", "C.UTF-8")
            .env_remove("GONE")
            .current_dir("/work/tree");
        let exec = exec(&sandbox(), policy, &container, &command, false).unwrap();
        let args: Vec<String> = exec
            .as_std()
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            strings(&[
                "exec",
                "-i",
                "-u",
                "1001:1002",
                "-w",
                "/work/tree",
                "-e",
                "HOME=/home/agent",
                "-e",
                "LANG",
                "-e",
                "OPENAI_API_KEY",
                "-e",
                "XDG_CONFIG_HOME=/home/agent/.config",
                "cloudroom-s1",
                "/home/agent/.local/bin/codex",
                "app-server",
                "--listen",
                "stdio://",
            ])
        );
        assert!(!args.iter().any(|arg| arg.contains("sk-secret")));
        // The engine itself gets the secret and Core's own HOME, never the agent's.
        let mut exec = exec;
        exec.spawn().unwrap().wait().await.unwrap();
        let env = fs::read_to_string(fake.0.join("env")).unwrap();
        assert!(
            env.lines()
                .any(|line| line == "OPENAI_API_KEY=sk-secret-value"),
            "{env}"
        );
        assert!(env.lines().any(|line| line == "LANG=C.UTF-8"), "{env}");
        assert!(!env.contains("/home/agent"), "{env}");
        if let Some(home) = std::env::var_os("HOME") {
            let home = format!("HOME={}", home.to_string_lossy());
            assert!(env.lines().any(|line| line == home), "{env}");
        }
        assert!(!env.contains("XDG_CONFIG_HOME=/home/agent"));

        // A terminal adds -t; without a current dir the agent starts in the session's folder.
        let command = Command::new("bash");
        let exec = super::exec(&sandbox(), policy, &container, &command, true).unwrap();
        let args: Vec<String> = exec
            .as_std()
            .get_args()
            .map(|arg| arg.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            strings(&[
                "exec",
                "-i",
                "-t",
                "-u",
                "1001:1002",
                "-w",
                &config.repository.to_string_lossy(),
                "cloudroom-s1",
                "bash",
            ])
        );
    }

    #[tokio::test]
    async fn stop_remove_and_pause_accept_what_is_already_done() {
        let fake = Fake::new("lifecycle");
        let container = Container {
            session: "s/1".into(),
            name: "cloudroom-s-1".into(),
            directory: "/w".into(),
            cgroup: "/sys/fs/cgroup/x".into(),
            init: vec![1],
        };
        stop(&sandbox(), "s/1").await.unwrap();
        remove(&sandbox(), "s/1").await.unwrap();
        pause(&sandbox(), &container, true).await.unwrap();
        pause(&sandbox(), &container, false).await.unwrap();
        assert_eq!(
            fake.calls(),
            [
                strings(&["stop", "-t", "5", "cloudroom-s-1"]),
                strings(&["rm", "-f", "cloudroom-s-1"]),
                strings(&["pause", "cloudroom-s-1"]),
                strings(&["unpause", "cloudroom-s-1"]),
            ]
        );
        fake.write(
            "stop.err",
            "Error response from daemon: No such container: cloudroom-s-1",
        );
        stop(&sandbox(), "s/1").await.unwrap();
        fake.write(
            "rm.err",
            "Error: no container with name or ID \"cloudroom-s-1\" found: no such container",
        );
        remove(&sandbox(), "s/1").await.unwrap();
        fake.write(
            "pause.err",
            "Error response from daemon: Container cloudroom-s-1 is already paused",
        );
        pause(&sandbox(), &container, true).await.unwrap();
        fake.write(
            "unpause.err",
            "Error response from daemon: Container cloudroom-s-1 is not paused",
        );
        pause(&sandbox(), &container, false).await.unwrap();
        for verb in ["stop", "rm", "pause"] {
            fake.write(
                &format!("{verb}.err"),
                "Cannot connect to the Docker daemon\n",
            );
        }
        assert!(stop(&sandbox(), "s/1").await.is_err());
        assert!(remove(&sandbox(), "s/1").await.is_err());
        let error = pause(&sandbox(), &container, true).await.unwrap_err();
        assert_eq!(
            error.to_string(),
            "docker pause: Cannot connect to the Docker daemon"
        );
    }

    #[tokio::test]
    async fn clear_stops_all_and_removes_the_closed() {
        let fake = Fake::new("clear");
        fake.write("ps", "cloudroom-a\ta\ncloudroom-b\tb\ncloudroom-c\tc\n");
        clear(&sandbox(), &["a".into(), "c".into()]).await.unwrap();
        let list = strings(&[
            "ps",
            "-a",
            "--filter",
            "label=cloudroom.session",
            "--format",
            "{{.Names}}\t{{.Label \"cloudroom.session\"}}",
        ]);
        assert_eq!(
            fake.calls(),
            [
                list.clone(),
                strings(&[
                    "stop",
                    "-t",
                    "5",
                    "cloudroom-a",
                    "cloudroom-b",
                    "cloudroom-c"
                ]),
                strings(&["rm", "-f", "cloudroom-b"]),
            ]
        );
        // Every session still live: stopped, none removed. None at all: nothing more to do.
        clear(&sandbox(), &["a".into(), "b".into(), "c".into()])
            .await
            .unwrap();
        assert_eq!(fake.calls().len(), 2);
        fake.write("ps", "");
        clear(&sandbox(), &[]).await.unwrap();
        assert_eq!(fake.calls(), [list]);
    }

    #[test]
    fn pids_walk_the_cgroup_without_init() {
        let fake = Fake::new("pids");
        let root = fake.0.join("cgroup");
        fs::create_dir_all(root.join("a/b")).unwrap();
        fs::create_dir_all(root.join("empty")).unwrap();
        fs::write(root.join("cgroup.procs"), "10\n11\n12\n").unwrap();
        fs::write(root.join("a/cgroup.procs"), "20\n").unwrap();
        fs::write(root.join("a/b/cgroup.procs"), "30\n31\n").unwrap();
        fs::write(root.join("empty/cgroup.procs"), "").unwrap();
        let container = Container {
            session: "s".into(),
            name: "cloudroom-s".into(),
            directory: "/w".into(),
            cgroup: root.clone(),
            init: vec![10, 11],
        };
        assert_eq!(pids(&container).unwrap(), [12, 20, 30, 31]);
        // A container whose cgroup is gone has stopped: say so, don't report no processes.
        let gone = Container {
            cgroup: root.join("missing"),
            ..container
        };
        assert!(pids(&gone).is_err());
    }
}
