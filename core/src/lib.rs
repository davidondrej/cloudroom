// Only `git` (the app's Git panel), `fs` (its files) and `talk_key` (its talk bar) build on Windows; the rest needs Unix.
#[cfg(unix)]
pub mod api;
#[cfg(unix)]
pub mod compute;
#[cfg(unix)]
pub mod computer_use;
#[cfg(unix)]
pub mod config;
#[cfg(unix)]
pub mod connectors;
#[cfg(unix)]
pub mod decide;
pub mod fs;
pub mod git;
#[cfg(unix)]
pub mod gpu;
#[cfg(unix)]
pub mod helper;
#[cfg(unix)]
pub mod hosting;
#[cfg(unix)]
pub mod mac;
#[cfg(unix)]
mod observability;
#[cfg(unix)]
pub mod preview;
#[cfg(unix)]
pub mod runtime;
#[cfg(unix)]
pub mod sandbox;
#[cfg(unix)]
pub mod secrets;
#[cfg(unix)]
pub mod session;
#[cfg(unix)]
pub mod sync;
#[cfg(any(target_os = "macos", windows))]
pub mod talk_key;
#[cfg(unix)]
pub mod workspace;

/// Bumped by `tools/release-core.py` on every release (ADR 0120).
pub const VERSION: &str = env!("CARGO_PKG_VERSION");
/// The git commit this binary was built from, set by `build.rs`.
pub const COMMIT: &str = env!("CLOUDROOM_COMMIT");
/// Features `/v1/capabilities` always reports. Release pins record this list, so CI can
/// check that new VMs support everything the app uses.
pub const FEATURES: &[&str] = &[
    // Every computer follows a Cloud thread (#237): thread reports, `continue_from`, freeze, Stop `after`, the
    // session list's title, archive and `last_app_prompt`, and archive or unarchive of a session.
    "cloud_threads",
    "stop",
    "resume",
    "launch_settings",
    "prompt_reasoning",
    // `POST /v1/sessions/{id}/model` takes an effort without a model, for every agent that takes one per turn.
    "set_effort",
    "workspaces",
    "sync",
    "mcp_sync",
    "direct_workspaces",
    "root_workspace",
    "teleport",
    "teleport_lineage",
    "command_guard",
    "strip_ai_co_authors",
    "system_prompt",
    "computer_use",
    "gpu",
    // `room-cli macos` and its skill: a cloud Mac through the GPU tool.
    "macos",
    "hosting",
    "codex_auth",
    "codex_auth_import",
    "cursor_auth",
    "claude_auth",
    "pi_auth_import",
    "pi_setup",
    "structured_prompt",
    "queue_edit",
    "queue_cancel",
    "queue_reorder",
    "hard_queue",
    "resume_keep_paused",
    "steer",
    "steer_interrupt",
    "rewind",
    "fork",
    "side_chat",
    "side_chat_fresh",
    "side_chat_any_harness",
    "attachments",
    "upload_parts",
    "compact",
    // `thread compact` waits for a running turn to end, then queues its follow-up.
    "compact_after_turn",
    "clear_context",
    "auto_compact_window",
    "codex_context_window",
    "goal",
    "usage",
    "subagents",
    "child_threads",
    "relay",
    "session_list",
    "drain",
    "terminals",
    "files_wait",
    "long_prompts",
    "agent_limits",
    "plan_only",
    "loop_report",
    // `room-cli loop runs ID` in Cloud threads (ADR 20261127-143904): the website then points loop runs at it.
    "loop_runs",
    // `room-cli loop report --next` and `--if-changed`/`--backoff` (ADR 20261203-111112).
    "loop_pacing",
    // `room-cli wake list` and `wake cancel ID`: the website then names them, not the loop commands.
    "wake_events",
    // A start's `follow_model`, and a family name (`astra`) as its model (ADR 20261214-222358).
    "follow_model",
    "mac_device",
    "credits_usage",
    "room_ids",
    // `cloudroom fs` (the app's file commands) and `cloudroom terminal` (a program on a new terminal over stdio):
    // the host daemon checks these before using them, so a stale build falls back to the old TypeScript.
    "fs",
    // `cloudroom fs read|read-relative|metadata` with a root open the file with no link in its path, only a regular
    // file with one name, and honor `pinnedRoot`. The daemon sends reads only to a Core with this.
    "fs_no_links",
    "local_terminal",
    "director_scan",
    // A running `/v1/vm/run` keeps the sandbox awake (dashboard `vm`, drain): the Compute API's exec needs it.
    "vm_busy",
    // Native Compute API data-plane routes (`POST /v1/exec`, `GET`/`PUT /v1/files`).
    "compute",
    // Elastic Machines V1 (`room-cli sandbox status|resize`, ADR 20261215-164307).
    "sandbox_resize",
    // `continue_from` accepts `omit_last_reply` to strip a soft-refused assistant turn (ADR 20261216-203801).
    "continue_omit_last_reply",
];

/// The harness binary Core starts, resolved once here. A wake can switch OpenCode 1 to 2, another package behind the
/// same link, so OpenCode keeps its link (absolute, since agents start in the workspace) and each start follows it;
/// else OpenCode 1 opens the database OpenCode 2 made and exits (#2267). So does a link to the image's launcher, which
/// installs the agent its link names, then is replaced by it: resolved, it looked for an agent called "launch".
#[cfg(unix)]
fn launch_path(
    kind: runtime::Kind,
    binary: &std::path::Path,
) -> std::io::Result<std::path::PathBuf> {
    let resolved = binary.canonicalize()?;
    if kind == runtime::Kind::OpenCode || resolved == runtime::launcher() {
        return std::path::absolute(binary);
    }
    Ok(resolved)
}

#[cfg(unix)]
pub async fn serve(mut config: config::Config) -> Result<(), Box<dyn std::error::Error>> {
    use std::{future::IntoFuture, time::Duration};
    use tokio::signal::unix::{SignalKind, signal};
    config.account_home = config.account_home.canonicalize()?;
    config.repository = config.repository.canonicalize()?;
    for (kind, profile) in config.harnesses.iter_mut() {
        profile.home = profile.home.canonicalize()?;
        profile.binary = launch_path(*kind, &profile.binary)?;
    }
    // A stop during recovery must be delivered to graceful shutdown, even before the server is polled.
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    // A bind failure must not mutate saved sessions or claim their recovery. A restart's new Core can start while the
    // old one, on a stalled disk, still exits: it frees the port, then the state directory once its HTTP clients
    // drain. The new Core waits for both, or its exit 1 is blamed on the cut-off turns (#1968).
    let give_up = std::time::Instant::now() + config.previous_exit_wait;
    let (mut listener, mut waiting) = (None, false);
    let manager = loop {
        let attempt = match listener {
            Some(_) => session::Manager::open(config.clone()),
            None => match tokio::net::TcpListener::bind(config.listen).await {
                Ok(bound) => {
                    listener = Some(bound);
                    session::Manager::open(config.clone())
                }
                Err(error) => Err(error),
            },
        };
        let error = match attempt {
            Ok(manager) => break manager,
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::AddrInUse | std::io::ErrorKind::WouldBlock
                ) && std::time::Instant::now() < give_up =>
            {
                error
            }
            Err(error) => return Err(error.into()),
        };
        if !std::mem::replace(&mut waiting, true) {
            eprintln!(
                "Waiting up to {} s for the previous Core to exit: {error}",
                config.previous_exit_wait.as_secs()
            );
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(250)) => {}
            // Nothing was loaded or saved yet.
            _ = terminate.recv() => return Ok(()),
            _ = interrupt.recv() => return Ok(()),
        }
    };
    let listener = listener.expect("bound before the state directory opened");
    manager.check_storage().await;
    // Awaited, so no restored Claude start can sweep idle sessions first (#4148).
    if tokio::time::timeout(
        Duration::from_secs(5),
        runtime::keep_claude_sessions(config.clone()),
    )
    .await
    .is_err()
    {
        eprintln!("Claude's session retention was not set: timed out");
    }
    runtime::warm_codex(&config).await;
    // Reconcile previous workloads before the API or storage guard can start work.
    manager.restore_all().await?;
    manager.previews.listen().await?;
    if let Err(error) = mac::listen(&manager).await {
        eprintln!("Mac access unavailable: {error}");
    }
    manager.start_storage_guard();
    manager.start_idle_sleeper();
    manager.start_memory_guard();
    manager.start_limit_resumer();
    manager.start_uploader();
    manager.start_auth_monitor();
    manager.start_repo_sync();
    eprintln!("Cloudroom listening on {}", listener.local_addr()?);
    let shutdown = manager.clone();
    let mut changed = manager.subscribe();
    let server = axum::serve(listener, api::router(manager.clone(), config.token))
        .with_graceful_shutdown(async move {
            tokio::select! { _=interrupt.recv()=>{}, _=terminate.recv()=>{} }
            shutdown.shutdown().await;
        })
        .into_future();
    tokio::pin!(server);
    tokio::select! {
        result = &mut server => result?,
        _ = async {
            let _ = changed.wait_for(|_| manager.is_stopping()).await;
            // A peer may stop reading bytes already buffered by HTTP, outside the SSE queue.
            tokio::time::sleep(runtime::SHUTDOWN_GRACE + Duration::from_secs(2)).await;
        } => eprintln!("Cloudroom stopped waiting for unresponsive HTTP clients"),
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::{launch_path, runtime::Kind};
    use std::path::Path;

    #[test]
    fn opencode_keeps_its_link_as_an_absolute_path() {
        // Relative, as a relative account home gives it: agents start in the workspace, not Core's folder.
        let dir = Path::new("target").join(format!("launch-path-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("opencode-1"), "").unwrap();
        std::os::unix::fs::symlink("opencode-1", dir.join("opencode")).unwrap();
        let link = dir.join("opencode");
        let path = launch_path(Kind::OpenCode, &link).unwrap();
        assert_eq!(path, std::env::current_dir().unwrap().join(&link));
        let pinned = launch_path(Kind::Codex, &link).unwrap();
        assert_eq!(pinned, dir.join("opencode-1").canonicalize().unwrap());
        assert!(launch_path(Kind::OpenCode, &dir.join("missing")).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
