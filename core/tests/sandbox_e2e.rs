//! Real-engine end-to-end checks for one container per session (adr/0002-container-per-session.md).
//!
//! These call `runtime::sandbox` directly, the way a container `Workload` does, bypassing `Policy::load`, `Guard`
//! and the HTTP service entirely: no second system account, no delegated cgroup and no disk-protection host setup
//! is needed. Only a real `docker` (or `podman`, same arguments) and the built `cloudroom-sandbox` image.
//!
//! `#[ignore]`: `cargo test --locked --all-targets` must pass on a machine with neither, so these never run by
//! default. Run them on purpose, one at a time (several real containers at once is slower to debug, not faster):
//!   cargo test --locked --test sandbox_e2e -- --ignored --test-threads=1
//!
//! `CLOUDROOM_TEST_SANDBOX_ENGINE` (default `docker`), `CLOUDROOM_TEST_SANDBOX_IMAGE` (default
//! `cloudroom-sandbox:<this crate's version>`, what `install/sandbox/build.sh docker cloudroom-sandbox:<version>
//! <uid> <gid>` tags). Each test removes its own container(s) even when an assertion fails; a run killed outright
//! (SIGKILL on the test process) can leave one behind, named `cloudroom-sandbox-e2e-<test>-<pid>` — remove it with
//! `docker rm -f` or the next `clear` test, which cleans up anything with the `cloudroom.session` label.

use cloudroom::{
    config::Config,
    runtime::sandbox,
    workspace::storage::{Policy, Sandbox},
};
use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
    process::Command as StdCommand,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::process::Command;

fn sandbox_under_test() -> Sandbox {
    Sandbox {
        engine: std::env::var("CLOUDROOM_TEST_SANDBOX_ENGINE").unwrap_or_else(|_| "docker".into()),
        image: std::env::var("CLOUDROOM_TEST_SANDBOX_IMAGE")
            .unwrap_or_else(|_| format!("cloudroom-sandbox:{}", env!("CARGO_PKG_VERSION"))),
        memory: Some("256m".into()),
        cpus: Some(1.0),
        pids: Some(256),
        network: "bridge".into(),
    }
}

/// A fresh root under the host's own /tmp: these tests bypass `check_filesystems`, which never runs outside the
/// HTTP service's `Guard::new`, so nothing here needs to share a filesystem with `/code`.
fn root(test: &str) -> PathBuf {
    let root = std::env::temp_dir().join(format!(
        "cloudroom-sandbox-e2e-{test}-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos(),
    ));
    for name in ["repo", "home", "cache", "state"] {
        fs::create_dir_all(root.join(name)).unwrap();
    }
    root
}

fn policy(root: &Path, sandbox: Sandbox) -> Policy {
    Policy {
        // Arbitrary and unprivileged: the engine accepts any numeric `--user`, and the host never needs a real
        // account by this uid (no workload here ever calls `as_agent`/setuid; only sandbox.rs's own engine CLI).
        agent_uid: 61234,
        agent_gid: 61234,
        cache_dir: root.join("cache"),
        cgroup_root: None, // Unused: these functions never touch cgroup_root, only the container's own cgroup.
        agent_sudo: false,
        warning_bytes: 5_000_000_000,
        pause_bytes: 2_000_000_000,
        resume_bytes: 2_500_000_000,
        sandbox: Some(sandbox),
        scope: None,
    }
}

fn config(root: &Path, policy: Policy) -> Config {
    Config {
        listen: "127.0.0.1:0".parse().unwrap(),
        token: "x".repeat(32),
        state_dir: root.join("state"),
        repository: root.join("repo"),
        api_url: None,
        store: "sandbox-e2e".into(),
        instance: None,
        account_home: root.join("home"),
        default_harness: cloudroom::runtime::Kind::Codex,
        harnesses: BTreeMap::new(),
        storage: Some(policy),
        rpc_timeout: std::time::Duration::from_secs(30),
        diagnostic_upload: std::time::Duration::from_secs(300),
        previous_exit_wait: std::time::Duration::from_secs(1),
    }
}

/// Runs a shell command inside the session's container through `sandbox::exec`, the same way a container
/// `Workload::attach` would build the command a harness or terminal actually runs.
async fn shell(
    sandbox: &Sandbox,
    config: &Config,
    container: &sandbox::Container,
    cwd: &str,
    script: &str,
) -> io::Result<(i32, String)> {
    let mut base = Command::new("sh");
    base.args(["-c", script]).current_dir(cwd);
    let mut exec = sandbox::exec(
        sandbox,
        config.storage.as_ref().unwrap(),
        container,
        &base,
        false,
    )?;
    let output = exec.output().await?;
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    Ok((output.status.code().unwrap_or(-1), text.trim().to_owned()))
}

fn docker(sandbox: &Sandbox, args: &[&str]) -> io::Result<(bool, String)> {
    let output = StdCommand::new(sandbox.engine.as_str())
        .args(args)
        .output()?;
    Ok((
        output.status.success(),
        format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )
        .trim()
        .to_owned(),
    ))
}

fn container_exists(sandbox: &Sandbox, name: &str) -> bool {
    docker(sandbox, &["inspect", "--type", "container", name]).is_ok_and(|(ok, _)| ok)
}

/// Removes every container these tests may have left under `session`, ignoring errors: best-effort, run whether
/// the test's own checks passed or failed.
async fn teardown(sandbox: &Sandbox, sessions: &[&str]) {
    for session in sessions {
        let _ = sandbox::remove(sandbox, session).await;
    }
}

#[tokio::test]
#[ignore]
async fn two_sessions_get_two_containers_with_isolated_tmp_and_project_files() {
    let sandbox = sandbox_under_test();
    let (session_a, session_b) = ("cloudroom-sandbox-e2e-iso-a", "cloudroom-sandbox-e2e-iso-b");
    let result: io::Result<()> = async {
        let root_a = root("iso-a");
        let root_b = root("iso-b");
        let config_a = config(&root_a, policy(&root_a, sandbox.clone()));
        let config_b = config(&root_b, policy(&root_b, sandbox.clone()));
        let container_a = sandbox::ensure(&sandbox, &config_a, session_a).await?;
        let container_b = sandbox::ensure(&sandbox, &config_b, session_b).await?;
        if container_a.name == container_b.name || container_a.cgroup == container_b.cgroup {
            return Err(io::Error::other(
                "two sessions did not get distinct containers",
            ));
        }

        // Each container's hostname defaults to its own (short) container ID: a cheap, independent proof that
        // commands really run in two different containers, not the same one twice.
        let (_, host_a) = shell(&sandbox, &config_a, &container_a, "/", "hostname").await?;
        let (_, host_b) = shell(&sandbox, &config_b, &container_b, "/", "hostname").await?;
        if host_a.is_empty() || host_a == host_b {
            return Err(io::Error::other(format!(
                "containers did not report distinct hostnames: {host_a:?} vs {host_b:?}"
            )));
        }

        // /tmp is each container's own writable layer, never the host's and never shared with another session.
        shell(
            &sandbox,
            &config_a,
            &container_a,
            "/",
            "echo from-a > /tmp/marker",
        )
        .await?;
        let (code, out) = shell(&sandbox, &config_b, &container_b, "/", "cat /tmp/marker").await?;
        if code == 0 || !out.contains("No such file") {
            return Err(io::Error::other(format!(
                "session B could read session A's /tmp marker: exit {code}, {out:?}"
            )));
        }

        // The project folder is mounted at the same path as on the host, and is this session's own.
        fs::write(root_a.join("repo/only-in-a.txt"), b"a").unwrap();
        let (code, out) = shell(
            &sandbox,
            &config_b,
            &container_b,
            "/",
            &format!("cat {}", root_a.join("repo/only-in-a.txt").display()),
        )
        .await?;
        if code == 0 || !out.contains("No such file") {
            return Err(io::Error::other(format!(
                "session B could read session A's project file: exit {code}, {out:?}"
            )));
        }
        let (code, out) = shell(
            &sandbox,
            &config_a,
            &container_a,
            "/",
            &format!("cat {}", root_a.join("repo/only-in-a.txt").display()),
        )
        .await?;
        if code != 0 || out != "a" {
            return Err(io::Error::other(format!(
                "session A could not read its own mounted project file: exit {code}, {out:?}"
            )));
        }
        Ok(())
    }
    .await;
    teardown(&sandbox, &[session_a, session_b]).await;
    result.unwrap();
}

#[tokio::test]
#[ignore]
async fn sleep_stops_the_container_and_wake_resumes_the_same_one() {
    let sandbox = sandbox_under_test();
    let session = "cloudroom-sandbox-e2e-sleep";
    let result: io::Result<()> = async {
        let r = root("sleep");
        let config = config(&r, policy(&r, sandbox.clone()));
        let container = sandbox::ensure(&sandbox, &config, session).await?;
        shell(
            &sandbox,
            &config,
            &container,
            "/",
            "echo kept > /tmp/marker",
        )
        .await?;
        let (_, id_before) = docker(
            &sandbox,
            &["inspect", "--format", "{{.Id}}", &container.name],
        )?;

        sandbox::stop(&sandbox, session).await?;
        let (_, running) = docker(
            &sandbox,
            &["inspect", "--format", "{{.State.Running}}", &container.name],
        )?;
        if running != "false" {
            return Err(io::Error::other("sleep did not stop the container"));
        }

        // The next prompt: `ensure` again finds the same (stopped) container and starts it, rather than making a
        // new one, and the session's conversation (here, a file in its /tmp) is the one it left behind.
        let resumed = sandbox::ensure(&sandbox, &config, session).await?;
        let (_, id_after) = docker(
            &sandbox,
            &["inspect", "--format", "{{.Id}}", &container.name],
        )?;
        if id_before != id_after || resumed.name != container.name {
            return Err(io::Error::other(
                "wake made a new container instead of resuming the old one",
            ));
        }
        let (code, out) = shell(&sandbox, &config, &resumed, "/", "cat /tmp/marker").await?;
        if code != 0 || out != "kept" {
            return Err(io::Error::other(format!(
                "the woken container lost its state: exit {code}, {out:?}"
            )));
        }

        sandbox::remove(&sandbox, session).await?;
        if container_exists(&sandbox, &container.name) {
            return Err(io::Error::other("close did not remove the container"));
        }
        Ok(())
    }
    .await;
    teardown(&sandbox, &[session]).await;
    result.unwrap();
}

/// Calls `clear`, which stops every `cloudroom.session` container on this engine and removes all but this test's
/// kept one. Never run it on a machine whose Core runs sessions in containers: it would end and delete theirs.
#[tokio::test]
#[ignore]
async fn restart_cleanup_stops_and_removes_what_is_no_longer_a_live_session() {
    let sandbox = sandbox_under_test();
    let (keep, orphan) = ("cloudroom-sandbox-e2e-keep", "cloudroom-sandbox-e2e-orphan");
    let result: io::Result<()> = async {
        let root_keep = root("keep");
        let root_orphan = root("orphan");
        let config_keep = config(&root_keep, policy(&root_keep, sandbox.clone()));
        let config_orphan = config(&root_orphan, policy(&root_orphan, sandbox.clone()));
        let container_keep = sandbox::ensure(&sandbox, &config_keep, keep).await?;
        let container_orphan = sandbox::ensure(&sandbox, &config_orphan, orphan).await?;

        // At Core's start: every live session's ID in `keep`, exactly as `clear_containers` builds it from the
        // session list (session/sleep.rs).
        sandbox::clear(&sandbox, &[keep.to_owned()]).await?;

        if container_exists(&sandbox, &container_orphan.name) {
            return Err(io::Error::other(
                "the orphaned container was not removed on restart",
            ));
        }
        // The live session's container is stopped (every container is, at a restart) but kept, not removed.
        if !container_exists(&sandbox, &container_keep.name) {
            return Err(io::Error::other(
                "restart cleanup removed a still-live session's container",
            ));
        }
        let (_, running) = docker(
            &sandbox,
            &[
                "inspect",
                "--format",
                "{{.State.Running}}",
                &container_keep.name,
            ],
        )?;
        if running != "false" {
            return Err(io::Error::other("restart cleanup left a container running"));
        }
        Ok(())
    }
    .await;
    teardown(&sandbox, &[keep, orphan]).await;
    result.unwrap();
}

#[tokio::test]
#[ignore]
async fn two_sessions_run_their_own_virtual_screen_at_once() {
    let sandbox = sandbox_under_test();
    let (session_a, session_b) = (
        "cloudroom-sandbox-e2e-screen-a",
        "cloudroom-sandbox-e2e-screen-b",
    );
    let result: io::Result<()> = async {
        let root_a = root("screen-a");
        let root_b = root("screen-b");
        let config_a = config(&root_a, policy(&root_a, sandbox.clone()));
        let config_b = config(&root_b, policy(&root_b, sandbox.clone()));
        let container_a = sandbox::ensure(&sandbox, &config_a, session_a).await?;
        let container_b = sandbox::ensure(&sandbox, &config_b, session_b).await?;

        // Backgrounded: each `exec` returns as soon as Xvfb forks, so starting both does not wait in turn.
        let start = "Xvfb :99 -screen 0 1024x768x16 >/tmp/xvfb.log 2>&1 & for n in $(seq 1 50); do \
            [ -e /tmp/.X11-unix/X99 ] && break; sleep 0.1; done; echo -n started";
        let (code_a, out_a) = shell(&sandbox, &config_a, &container_a, "/", start).await?;
        let (code_b, out_b) = shell(&sandbox, &config_b, &container_b, "/", start).await?;
        if code_a != 0 || out_a != "started" {
            return Err(io::Error::other(format!(
                "session A's screen did not start: {out_a:?}"
            )));
        }
        if code_b != 0 || out_b != "started" {
            return Err(io::Error::other(format!(
                "session B's screen did not start: {out_b:?}"
            )));
        }

        // Each container's own :99, not shared: both are up, concurrently, each in its own /tmp.
        let check = "[ -e /tmp/.X11-unix/X99 ] && echo yes || echo no";
        let (_, a) = shell(&sandbox, &config_a, &container_a, "/", check).await?;
        let (_, b) = shell(&sandbox, &config_b, &container_b, "/", check).await?;
        if a != "yes" || b != "yes" {
            return Err(io::Error::other(format!(
                "both screens were not up at once: a={a:?} b={b:?}"
            )));
        }

        // Stopping one's screen never touches the other's.
        shell(&sandbox, &config_a, &container_a, "/", "pkill Xvfb").await?;
        let (_, a) = shell(&sandbox, &config_a, &container_a, "/", check).await?;
        let (_, b) = shell(&sandbox, &config_b, &container_b, "/", check).await?;
        if a != "no" || b != "yes" {
            return Err(io::Error::other(format!(
                "stopping session A's screen affected session B: a={a:?} b={b:?}"
            )));
        }
        Ok(())
    }
    .await;
    teardown(&sandbox, &[session_a, session_b]).await;
    result.unwrap();
}
