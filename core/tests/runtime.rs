use cloudroom::{config::Config, runtime};
use std::{
    fs,
    os::unix::fs::PermissionsExt,
    path::PathBuf,
    process::Command,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

struct Directory(PathBuf);
impl Drop for Directory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn fixture() -> (Directory, Config) {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let dir = Directory(std::env::temp_dir().join(format!(
        "cloudroom-runtime-{}-{}-{}", std::process::id(),
        SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    )));
    fs::create_dir_all(dir.0.join(".codex")).unwrap();
    let config = Config {
        listen: "127.0.0.1:0".parse().unwrap(),
        token: String::new(),
        state_dir: dir.0.join("state"),
        repository: dir.0.clone(),
        api_url: Some("http://127.0.0.1:1".into()),
        store: "fixture".into(),
        instance: None,
        account_home: dir.0.clone(),
        default_harness: runtime::Kind::Codex,
        harnesses: [(
            runtime::Kind::Codex,
            cloudroom::config::HarnessConfig {
                binary: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/core_fixture.py"),
                home: dir.0.join(".codex"),
                model: "fixture".into(),
                provider: None,
            },
        )]
        .into(),
        storage: None,
        rpc_timeout: Duration::from_secs(30),
        diagnostic_upload: Duration::from_secs(1),
        previous_exit_wait: Duration::ZERO,
    };
    (dir, config)
}

async fn capture_stderr(script: &str, shutdown: bool) -> runtime::ExitDetails {
    let (dir, mut config) = fixture();
    let binary = dir.0.join("stderr-harness");
    fs::write(
        &binary,
        format!("#!/usr/bin/env python3\nimport os, sys, time, signal\n{script}\n"),
    )
    .unwrap();
    fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
    config
        .harnesses
        .get_mut(&runtime::Kind::Codex)
        .unwrap()
        .binary = binary;
    let (handle, mut events) = runtime::Handle::spawn(&config, runtime::Kind::Codex, None).unwrap();
    if shutdown {
        handle.request_shutdown();
    }
    tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(event) = events.recv().await {
            if let runtime::Event::Exited {
                details, expected, ..
            } = event
            {
                assert_eq!(expected, shutdown);
                return details;
            }
        }
        panic!("missing exit details");
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn harness_commits_drop_ai_co_authors_only_in_the_session_repository() {
    let script = r#"import subprocess, tempfile
repo, outside = os.getcwd(), tempfile.mkdtemp()
git = lambda where, *args: subprocess.run(["git", "-C", where, *args], check=True, capture_output=True, text=True)
def commit(where, *flags):
    notice = git(where, "-c", "user.name=Agent", "-c", "user.email=agent@example.com", "commit", "-q", "--allow-empty", *flags,
        "-m", "Add file", "-m", "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>\nCo-authored-by: Cursor <cursoragent@cursor.com>\nCo-authored-by: Ada Lovelace <ada@example.com>").stderr
    body = git(where, "log", "-1", "--format=%B").stdout.strip()
    return ("stripped" if body == "Add file\n\nCo-authored-by: Ada Lovelace <ada@example.com>" else "kept" if "Claude" in body and "Ada" in body else body) + "+notice" * notice.count("stripAiCoAuthorsEnabled false")
for path in [repo, outside]:
    git(path, "init", "-q")
result = [commit(repo), commit(outside, "--no-verify")]
os.write(2, " ".join(result).encode())
os._exit(0)"#;
    let details = capture_stderr(script, false).await;
    assert_eq!(
        String::from_utf8_lossy(details.stderr()),
        "stripped+notice kept"
    );
}

#[tokio::test]
async fn stderr_keeps_bounded_final_bytes_and_separates_concurrent_harnesses() {
    let mut tasks = tokio::task::JoinSet::new();
    for n in 0..4 {
        tasks.spawn(async move {
            let marker = format!("PRIVATE-STDERR-{n}");
            let script = format!(
                "data = b'x' * (1024 * 1024) + b'\\xff\\x00' + {marker:?}.encode()\nwhile data:\n n = os.write(2, data); data = data[n:]\nos._exit(42)"
            );
            let details = capture_stderr(&script, false).await;
            assert_eq!((details.code, details.signal), (Some(42), None));
            assert!(details.stderr_complete);
            assert_eq!(details.stderr_bytes, (1024 * 1024 + 2 + marker.len()) as u64);
            let expected = [vec![b'x'; 16 * 1024 - 2 - marker.len()], vec![0xff, 0], marker.into_bytes()].concat();
            assert_eq!(details.stderr(), expected);
        });
    }
    while let Some(result) = tasks.join_next().await {
        result.unwrap();
    }
}

#[tokio::test]
async fn stderr_survives_stdout_eof_signals_and_clean_shutdown() {
    for (script, shutdown, code, signal) in [
        (
            "os.close(1)\ntime.sleep(.05)\nos.write(2, b'FINAL')\nos._exit(42)",
            false,
            Some(42),
            None,
        ),
        (
            "os.write(2, b'FINAL')\nos.kill(os.getpid(), signal.SIGTERM)",
            false,
            None,
            Some(15),
        ),
        (
            "sys.stdin.buffer.read()\nos.write(2, b'FINAL')",
            true,
            Some(0),
            None,
        ),
    ] {
        let details = capture_stderr(script, shutdown).await;
        assert_eq!((details.code, details.signal), (code, signal));
        assert_eq!(details.stderr(), b"FINAL");
        assert!(details.stderr_complete);
    }
}

#[tokio::test]
async fn inherited_stderr_cannot_hold_exit_and_marks_capture_incomplete() {
    let details = capture_stderr(
        "if os.fork() == 0:\n time.sleep(2); os._exit(0)\nos.write(2, b'BEFORE-EXIT')\nos._exit(42)",
        false,
    ).await;
    // Allow the synthetic orphan to finish before this test returns, even on assertion failure.
    tokio::time::sleep(Duration::from_millis(2100)).await;
    assert_eq!(details.code, Some(42));
    assert_eq!(details.stderr(), b"BEFORE-EXIT");
    assert!(!details.stderr_complete);
}

#[test]
fn native_recovery_rejects_links_and_special_files_but_reads_valid_history() {
    use std::os::unix::fs::symlink;
    let (dir, config) = fixture();
    let profile = &config.harnesses[&runtime::Kind::Codex];
    let root = profile.home.join("sessions");
    fs::create_dir(&root).unwrap();
    let outside = dir.0.join("service-secret");
    fs::write(&outside, "SYNTHETIC_PROTECTED_SECRET\n").unwrap();
    let capture = |path: PathBuf| {
        let saved = runtime::Resume {
            id: "fixture".into(),
            path,
            cursor: serde_json::json!({"offset":0}),
            model: None,
            provider: None,
            reasoning: None,
        };
        let mut contents = String::new();
        let result =
            runtime::recover_records(profile, runtime::Kind::Codex, &saved, None, |event| {
                if let runtime::Event::Record {
                    native: Some(raw), ..
                } = event
                {
                    contents.push_str(&raw);
                }
                Ok(())
            });
        (result, contents)
    };
    let valid = root.join("valid.jsonl");
    fs::write(&valid, "{\"safe\":true}\n").unwrap();
    let (result, contents) = capture(valid);
    result.unwrap();
    assert_eq!(contents, "{\"safe\":true}\n");
    let linked = root.join("linked.jsonl");
    symlink(&outside, &linked).unwrap();
    let ancestor = root.join("ancestor");
    symlink(&dir.0, &ancestor).unwrap();
    let fifo = root.join("fifo");
    assert!(
        Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap()
            .success()
    );
    for path in [
        outside,
        linked,
        ancestor.join("service-secret"),
        fifo,
        root.clone(),
    ] {
        let (result, contents) = capture(path);
        assert!(result.is_err(), "unsafe history was accepted");
        assert!(contents.is_empty(), "unsafe bytes were emitted");
    }
}

#[test]
fn an_arriving_chat_starts_at_its_end_and_later_lines_are_still_recorded() {
    let (dir, config) = fixture();
    let codex = config.harnesses[&runtime::Kind::Codex].clone();
    let claude = cloudroom::config::HarnessConfig {
        home: dir.0.join(".claude"),
        ..codex.clone()
    };
    let id = "0b7c6b1e-2f4a-4d7e-9a51-3c2d1e0f9a88";
    let old = format!("{{\"type\":\"user\",\"sessionId\":\"{id}\"}}\n{{\"type\":\"assistant\"}}\n");
    let later = "{\"type\":\"user\",\"later\":true}\n";
    for (kind, profile, path) in [
        (
            runtime::Kind::Codex,
            &codex,
            codex.home.join("sessions/old.jsonl"),
        ),
        (
            runtime::Kind::Claude,
            &claude,
            claude.home.join(format!("projects/repo/{id}.jsonl")),
        ),
    ] {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        // A half-written last line is not part of the chat yet.
        fs::write(&path, format!("{old}{{\"type\":")).unwrap();
        let mut saved = runtime::Resume {
            id: id.into(),
            path: path.clone(),
            cursor: serde_json::Value::Null,
            model: None,
            provider: None,
            reasoning: None,
        };
        saved.cursor = runtime::end_cursor(profile, kind, &saved, None).unwrap();
        assert_eq!(
            saved.cursor,
            serde_json::json!({"offset": old.len()}),
            "{kind:?}"
        );
        fs::write(&path, format!("{old}{later}")).unwrap();
        let mut recorded = Vec::new();
        runtime::recover_records(profile, kind, &saved, None, |event| {
            if let runtime::Event::Record {
                native: Some(raw), ..
            } = event
            {
                recorded.push(raw);
            }
            Ok(())
        })
        .unwrap();
        assert_eq!(recorded, [later], "{kind:?}");
    }
}

#[tokio::test]
async fn workload_cleanup_requires_confirmed_empty_group() {
    let (dir, mut config) = fixture();
    let root = dir.0.join("agents");
    fs::create_dir(&root).unwrap();
    // Controlled kernel-file responses; real cgroup containment is a Linux E2E check.
    fs::write(root.join("cgroup.events"), "populated 1\n").unwrap();
    config.storage = Some(cloudroom::workspace::storage::Policy {
        agent_uid: 1,
        agent_gid: 1,
        cache_dir: dir.0.join("cache"),
        cgroup_root: Some(root.clone()),
        agent_sudo: false,
        warning_bytes: 5,
        pause_bytes: 2,
        resume_bytes: 3,
    });
    let caller = config.clone();
    let cleanup = tokio::spawn(async move { runtime::reconcile(&caller).await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(fs::read_to_string(root.join("cgroup.kill")).unwrap(), "1");
    assert!(
        !cleanup.is_finished(),
        "kill submission is not proof of exit"
    );
    fs::write(root.join("cgroup.events"), "populated 0\n").unwrap();
    cleanup.await.unwrap().unwrap();
    fs::write(root.join("cgroup.events"), "populated 1\n").unwrap();
    assert!(
        runtime::reconcile(&config).await.is_err(),
        "live group must time out, never permit replacement"
    );
    fs::remove_file(root.join("cgroup.kill")).unwrap();
    fs::create_dir(root.join("cgroup.kill")).unwrap();
    assert!(
        runtime::reconcile(&config).await.is_err(),
        "failed kill must not permit replacement"
    );
}

#[tokio::test]
async fn a_cloud_app_key_never_replaces_the_saved_claude_login() {
    let (dir, mut config) = fixture();
    // Like Claude: bills an Anthropic key in its environment before the plan's token, its commands (CLAUDECODE=1)
    // source CLAUDE_ENV_FILE, and it starts MCP servers (Python here) without a shell. With Core's agent helpers, CPU
    // quota or not, Claude bills the plan, its commands and MCP servers keep the app key, and a server's own key stays
    // (#1340). Without them (no /run/cloudroom/agent), nothing changes.
    let claude = dir.0.join("claude");
    let script = r#"tool=$(CLAUDECODE=1 bash -c '. "${CLAUDE_ENV_FILE:-/dev/null}"; printf %s "$ANTHROPIC_API_KEY"')
key='import os; print(os.environ.get("ANTHROPIC_API_KEY", ""))'
mcp=$(CLAUDECODE=1 python3 -c "$key") own=$(CLAUDECODE=1 ANTHROPIC_API_KEY=mine python3 -c "$key")
case "${CLAUDE_ENV_FILE:+hook}|$ANTHROPIC_AUTH_TOKEN|$ANTHROPIC_API_KEY|$CLAUDE_CODE_OAUTH_TOKEN|$tool|$mcp|$own" in
"hook|||plan|app|app|mine"|"|app|app|plan|app|app|mine") echo '{"is_error":false}' ;; *) echo '{"is_error":true}' ;; esac"#;
    fs::write(&claude, format!("#!/bin/sh\n{script}\n")).unwrap();
    fs::set_permissions(&claude, fs::Permissions::from_mode(0o755)).unwrap();
    config.harnesses.insert(
        runtime::Kind::Claude,
        cloudroom::config::HarnessConfig {
            binary: claude,
            home: dir.0.join(".claude"),
            model: "haiku".into(),
            provider: None,
        },
    );
    let state = &config.state_dir;
    fs::create_dir_all(state).unwrap();
    fs::write(
        state.join("environment"),
        "ANTHROPIC_API_KEY=app\nANTHROPIC_AUTH_TOKEN=app\n",
    )
    .unwrap();
    fs::write(state.join("claude-oauth-token"), "plan\nmax\n").unwrap();
    // A parallel test can fork while the script above is still open for writing; until that child execs, running the
    // script fails with "Text file busy". The script never started, so retry briefly.
    let mut attempts = 0;
    loop {
        match runtime::probe(&config, runtime::Kind::Claude, "haiku", None).await {
            Err(error)
                if error.kind() == std::io::ErrorKind::ExecutableFileBusy && attempts < 50 =>
            {
                attempts += 1;
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            result => break result.unwrap(),
        }
    }
    // Removing the app key restarts an idle agent that started with it.
    let (handle, _events) = runtime::Handle::spawn_guarded(
        &config,
        runtime::Kind::Claude,
        None,
        false,
        false,
        None,
        Vec::new(),
    )
    .unwrap();
    fs::write(state.join("environment"), "").unwrap();
    assert!(handle.login_changed(&config));
    handle.request_shutdown();
}

#[tokio::test]
async fn internal_claude_probes_skip_user_hooks_but_sessions_keep_them() {
    // #1014: model-list and Teleport probes ran the user's SessionStart/SessionEnd hooks.
    let (dir, mut config) = fixture();
    // A parallel fork can keep a freshly written executable open and both probes fail with ETXTBSY.
    let profile = cloudroom::config::HarnessConfig {
        binary: PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/claude_args.sh"),
        home: dir.0.join(".claude"),
        model: "haiku".into(),
        provider: None,
    };
    config.harnesses.insert(runtime::Kind::Claude, profile);
    let _ = runtime::models(&config, runtime::Kind::Claude).await;
    let _ = runtime::probe(&config, runtime::Kind::Claude, "haiku", None).await;
    let (_handle, mut events) = runtime::Handle::spawn_guarded(
        &config,
        runtime::Kind::Claude,
        None,
        false,
        false,
        None,
        Vec::new(),
    )
    .unwrap();
    while !matches!(
        events.recv().await,
        Some(runtime::Event::Exited { .. }) | None
    ) {}
    let runs = fs::read_to_string(dir.0.join("args")).unwrap();
    let hooks_off: Vec<_> = runs
        .lines()
        .map(|run| run.contains(r#""disableAllHooks":true"#))
        .collect();
    assert_eq!(hooks_off, [true, true, false], "{runs}");
}

#[tokio::test]
async fn claude_restores_the_picked_model_only_after_a_session_fallback() {
    let (dir, mut config) = fixture();
    let binary = dir.0.join("claude");
    let script = r#"#!/usr/bin/env python3
import json, sys
def send(**frame):
    print(json.dumps(frame), flush=True)
log = open("commands", "w", buffering=1)
for frame in map(json.loads, sys.stdin):
    if frame["type"] == "control_request":
        request = frame["request"]
        if request["subtype"] == "set_model":
            print(request["model"], file=log)
        send(type="control_response", response=dict(request_id=frame["request_id"], subtype="success"))
    else:
        send(type="command_lifecycle", command_uuid=frame["uuid"], state="queued")
        scope = frame["message"]["content"][0]["text"]
        print(scope, file=log)
        if scope in ("local", "session"):
            send(type="system", subtype="model_refusal_fallback", scope=scope, fallback_model="claude-opus-4-8")
        send(type="result", user_message_uuid=frame["uuid"], subtype="success", is_error=False)
"#;
    fs::write(&binary, script).unwrap();
    fs::set_permissions(&binary, fs::Permissions::from_mode(0o755)).unwrap();
    let model = "claude-opus-5-6";
    config.harnesses.insert(
        runtime::Kind::Claude,
        cloudroom::config::HarnessConfig {
            binary,
            home: dir.0.join(".claude"),
            model: model.into(),
            provider: None,
        },
    );
    let (handle, mut events) =
        runtime::Handle::spawn(&config, runtime::Kind::Claude, None).unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        for text in ["local", "session", "next"] {
            let input = serde_json::json!({"text": text, "model": model});
            handle.send_prompt(text, &input).await.unwrap();
            while !matches!(
                events.recv().await.unwrap(),
                runtime::Event::Finished { .. }
            ) {}
        }
        handle.request_shutdown();
        while events.recv().await.is_some() {}
    })
    .await
    .unwrap();
    let commands = fs::read_to_string(dir.0.join("commands")).unwrap();
    assert_eq!(
        commands.lines().collect::<Vec<_>>(),
        ["local", "session", model, "next"]
    );
}

#[tokio::test]
async fn unresponsive_harness_is_not_reported_as_cleanly_closed() {
    let (_dir, config) = fixture();
    let (handle, mut events) = runtime::Handle::spawn(&config, runtime::Kind::Codex, None).unwrap();
    let exited = tokio::spawn(async move {
        while let Some(event) = events.recv().await {
            if let runtime::Event::Exited {
                expected, reason, ..
            } = event
            {
                return (expected, reason);
            }
        }
        panic!("missing process exit record");
    });
    handle.start_session().await.unwrap();
    handle.send("hang", "hang").await.unwrap();
    handle.request_shutdown();
    let result = tokio::time::timeout(Duration::from_secs(6), exited)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(result, (false, "harness shutdown timed out"));
}

#[tokio::test]
async fn turn_notifications_survive_both_rpc_reply_orders() {
    let (_dir, config) = fixture();
    let (handle, mut events) = runtime::Handle::spawn(&config, runtime::Kind::Codex, None).unwrap();
    handle.start_session().await.unwrap();
    for text in ["reply-first", "finish-first", "events-first"] {
        handle.send(text, text).await.unwrap();
        tokio::time::timeout(Duration::from_secs(3), async {
            let mut started = None;
            while let Some(event) = events.recv().await {
                match event {
                    runtime::Event::Started { request: id, .. } => {
                        assert!(started.is_none());
                        started = Some(id);
                    }
                    runtime::Event::Finished {
                        request: id,
                        status,
                        ..
                    } => {
                        assert_eq!(started.as_deref(), Some(id.as_str()));
                        assert_eq!(status, "completed");
                        return;
                    }
                    _ => {}
                }
            }
            panic!("missing turn notifications");
        })
        .await
        .unwrap();
    }
    handle.request_shutdown();
    tokio::time::timeout(Duration::from_secs(6), async {
        while events.recv().await.is_some() {}
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn resume_reattaches_and_continues_the_native_rollout() {
    let (_dir, config) = fixture();
    // First run: start, take a turn, capture the native rollout bytes, then stop.
    let (handle, mut events) = runtime::Handle::spawn(&config, runtime::Kind::Codex, None).unwrap();
    let native = handle.start_session().await.unwrap();
    handle.send("hello", "hello").await.unwrap();
    handle.request_shutdown();
    let mut offset = 0u64;
    let mut path = None;
    tokio::time::timeout(Duration::from_secs(6), async {
        while let Some(event) = events.recv().await {
            match event {
                runtime::Event::Record {
                    kind: "native_record",
                    data,
                    native: Some(raw),
                } => {
                    assert_eq!(data["offset"].as_u64(), Some(offset));
                    offset += raw.len() as u64;
                }
                runtime::Event::Record {
                    kind: "native_identity",
                    data,
                    ..
                } => path = data["path"].as_str().map(PathBuf::from),
                runtime::Event::Exited { .. } => break,
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    let path = path.expect("native path");
    let first_offset = offset;
    assert!(first_offset > 0);

    // Resume seeded at the captured offset: only new appends, contiguously numbered.
    let (handle, mut events) = runtime::Handle::spawn(
        &config,
        runtime::Kind::Codex,
        Some(runtime::Resume {
            id: native.clone(),
            path,
            cursor: serde_json::json!({"offset":first_offset}),
            model: None,
            provider: None,
            reasoning: None,
        }),
    )
    .unwrap();
    assert_eq!(handle.start_session().await.unwrap(), native);
    handle.send("again", "again").await.unwrap();
    handle.request_shutdown();
    let mut resumed = Vec::new();
    tokio::time::timeout(Duration::from_secs(6), async {
        while let Some(event) = events.recv().await {
            match event {
                runtime::Event::Record {
                    kind: "native_record",
                    data,
                    native: Some(raw),
                } => resumed.push((data["offset"].as_u64().unwrap(), raw)),
                runtime::Event::Exited { .. } => break,
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert!(!resumed.is_empty(), "resume captured no new rollout");
    let mut expect = first_offset;
    for (recorded, raw) in &resumed {
        assert_eq!(
            *recorded, expect,
            "resumed rollout offset is not contiguous"
        );
        expect += raw.len() as u64;
    }
}

#[tokio::test]
async fn dropping_the_last_handle_stops_its_tools() {
    check_shutdown("drop").await;
}

#[tokio::test]
async fn shutdown_cancels_pending_commands_as_uncertain() {
    let (dir, config) = fixture();
    let (handle, mut events) = runtime::Handle::spawn(&config, runtime::Kind::Codex, None).unwrap();
    let drained = tokio::spawn(async move { while events.recv().await.is_some() {} });
    handle.start_session().await.unwrap();
    let caller = handle.clone();
    let pending = tokio::spawn(async move { caller.send("pending", "no-reply").await });
    tokio::time::timeout(Duration::from_secs(3), async {
        while !dir.0.join("no-reply").exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    handle.request_shutdown();
    let error = tokio::time::timeout(Duration::from_secs(3), pending)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::Other);
    assert!(error.to_string().contains("uncertain"));
    tokio::time::timeout(Duration::from_secs(3), drained)
        .await
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn shutdown_stops_tools_and_records_the_final_native_tail() {
    check_shutdown("fixture").await;
}

#[tokio::test]
async fn stdout_eof_does_not_cut_short_tool_cleanup() {
    check_shutdown("slow-exit").await;
}

async fn check_shutdown(model: &str) {
    let (dir, mut config) = fixture();
    config
        .harnesses
        .get_mut(&runtime::Kind::Codex)
        .unwrap()
        .model = model.into();
    let (handle, mut incoming) =
        runtime::Handle::spawn(&config, runtime::Kind::Codex, None).unwrap();
    let records = tokio::spawn(async move {
        let mut native = String::new();
        let mut expected = None;
        let mut identities = Vec::new();
        while let Some(event) = incoming.recv().await {
            match event {
                runtime::Event::Record {
                    kind: "native_identity",
                    data,
                    native,
                } => {
                    assert!(native.is_none());
                    identities.push(data);
                }
                runtime::Event::Record {
                    kind,
                    data,
                    native: Some(raw),
                } => {
                    if kind == "native_record" {
                        native.push_str(&raw);
                    } else {
                        assert!(
                            data.get("value").is_none(),
                            "duplicated native params in storage payload"
                        );
                    }
                }
                runtime::Event::Exited {
                    expected: status, ..
                } => expected = Some(status),
                _ => {}
            }
        }
        (native, expected, identities)
    });
    let native_id = handle.start_session().await.unwrap();
    handle.send("hold", "hold").await.unwrap();
    let ticks = dir.0.join(format!("{native_id}.ticks"));
    tokio::time::timeout(Duration::from_secs(5), async {
        while !ticks.exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    if model == "drop" {
        drop(handle);
    } else {
        handle.request_shutdown();
    }
    let (captured, expected, identities) = tokio::time::timeout(Duration::from_secs(6), records)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(expected, Some(true));
    assert!(identities.contains(&serde_json::json!({"id":native_id,"path":config.harnesses[&runtime::Kind::Codex].home.join("sessions").join(format!("{native_id}.jsonl"))})));
    let pid = fs::read_to_string(dir.0.join(format!("{native_id}.pid"))).unwrap();
    assert!(
        !Command::new("/bin/kill")
            .args(["-0", pid.trim()])
            .output()
            .unwrap()
            .status
            .success(),
        "tool process survived shutdown"
    );
    let before = fs::read_to_string(&ticks).unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        before,
        fs::read_to_string(&ticks).unwrap(),
        "tool kept writing after shutdown completed"
    );
    assert!(
        captured.contains("shutdown"),
        "missing final native rollout record"
    );
    assert_eq!(
        captured,
        fs::read_to_string(
            config.harnesses[&runtime::Kind::Codex]
                .home
                .join("sessions")
                .join(format!("{native_id}.jsonl"))
        )
        .unwrap()
    );
}

#[tokio::test]
async fn hermes_tells_a_lost_session_from_one_it_cannot_sign_in_to() {
    // #2913: Hermes answers `session/load` with `{}` both for a session it lacks and for one whose provider sign-in
    // failed, and rejects `session/new` when its default provider's sign-in failed, whatever model was chosen.
    use std::io::ErrorKind::{InvalidInput, NotFound, Other};
    let (dir, mut config) = fixture();
    let (home, binary, id) = (
        dir.0.join(".hermes"),
        dir.0.join("hermes"),
        "43ea45c1-bdf5-47aa-a3a5-197a22501951",
    );
    fs::create_dir_all(&home).unwrap();
    fs::write(home.join("state.db"), "sqlite").unwrap();
    let mode = dir.0.join("mode");
    fs::write(&binary, format!(r#"#!/usr/bin/env python3
import json, sys
mode = open({mode:?}).read()
for line in sys.stdin:
    ask = json.loads(line)
    method, params, reply = ask["method"], ask.get("params") or {{}}, {{"jsonrpc": "2.0", "id": ask.get("id")}}
    if method == "initialize": reply["result"] = {{"protocolVersion": 1, "agentCapabilities": {{"loadSession": True}}}}
    elif method == "session/load": reply["result"] = {{}}
    elif method == "session/list" and mode == "broken": reply["error"] = {{"code": -32601, "message": "Method not found"}}
    elif method == "session/list" and "cursor" not in params: reply["result"] = {{"sessions": [{{"sessionId": "other"}}], "nextCursor": "other"}}
    elif method == "session/list": reply["result"] = {{"sessions": [{{"sessionId": "{id}"}}] if mode == "listed" else []}}
    else: reply["error"] = {{"code": -32603, "message": "Internal error", "data": {{"details": "Nous refresh token was reused"}}}}
    print(json.dumps(reply), flush=True)
"#)).unwrap();
    fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
    let profile = cloudroom::config::HarnessConfig {
        binary,
        home: home.clone(),
        model: "openrouter:x/y".into(),
        provider: None,
    };
    config.harnesses.insert(runtime::Kind::Hermes, profile);
    let saved = runtime::Resume {
        id: id.into(),
        path: home.join("state.db"),
        cursor: serde_json::Value::Null,
        model: None,
        provider: None,
        reasoning: None,
    };
    for (case, kind, words) in [
        ("listed", Other, "still has session"),
        ("gone", NotFound, "no longer has session"),
        ("broken", InvalidInput, "or check that it still has it"),
        (
            "new",
            InvalidInput,
            "reused. Hermes opens every new session with the default",
        ),
    ] {
        fs::write(&mode, case).unwrap();
        let resume = (case != "new").then(|| saved.clone());
        let (handle, mut events) =
            runtime::Handle::spawn(&config, runtime::Kind::Hermes, resume).unwrap();
        let error = handle.start_session().await.unwrap_err();
        assert_eq!(error.kind(), kind, "{case}: {error}");
        assert!(error.to_string().contains(words), "{case}: {error}");
        handle.request_shutdown();
        // Hermes's list names its other chats; none of it may reach this thread's history.
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(event) = events.recv().await {
                match event {
                    runtime::Event::Record {
                        native: Some(raw), ..
                    } => assert!(!raw.contains("\"sessions\""), "{case}: {raw}"),
                    runtime::Event::Exited { .. } => break,
                    _ => {}
                }
            }
        })
        .await
        .unwrap();
    }
}

#[tokio::test]
async fn hermes_skips_non_json_stdout_sends_images_and_explains_startup_errors() {
    let (dir, mut config) = fixture();
    let (home, binary) = (dir.0.join(".hermes"), dir.0.join("hermes"));
    fs::create_dir_all(&home).unwrap();
    let image = config.repository.join("shot.png");
    fs::write(&image, b"\x89PNG\r\n\x1a\n").unwrap();
    let mode = dir.0.join("mode");
    fs::write(&binary, format!(r#"#!/usr/bin/env python3
import json, sys
mode = open({mode:?}).read().strip()
for line in sys.stdin:
    ask = json.loads(line)
    method, params, reply = ask["method"], ask.get("params") or {{}}, {{"jsonrpc": "2.0", "id": ask.get("id")}}
    if method == "initialize":
        print("2026-12-01 [INFO] noisy startup stdout line", flush=True)
        reply["result"] = {{"protocolVersion": 1, "agentCapabilities": {{"loadSession": True, "promptCapabilities": {{"image": True}}}}}}
    elif method == "session/new" and mode == "anthropic":
        print("ModuleNotFoundError: No module named 'anthropic' SECRET_TOKEN_SHOULD_NOT_LEAK", file=sys.stderr, flush=True)
        reply["error"] = {{"code": -32603, "message": "Internal error"}}
    elif method == "session/new" and mode == "nous":
        print("Nous Portal oauth refresh token invalid_grant SECRET_TOKEN_SHOULD_NOT_LEAK", file=sys.stderr, flush=True)
        reply["error"] = {{"code": -32603, "message": "Internal error"}}
    elif method == "session/new":
        reply["result"] = {{"sessionId": "local-abc123", "modes": {{"currentModeId": "default"}}, "models": {{"currentModelId": "default"}}}}
    elif method == "session/prompt":
        print("plain text auth diagnostic on stdout", flush=True)
        has_img = any(b.get("type") == "image" and b.get("mimeType") == "image/png" for b in params.get("prompt", []))
        print(json.dumps({{"jsonrpc": "2.0", "method": "session/update", "params": {{"sessionId": "local-abc123", "update": {{"sessionUpdate": "agent_message_chunk", "content": {{"type": "text", "text": f"img={{has_img}}"}}}}}}}}), flush=True)
        reply["result"] = {{"stopReason": "end_turn"}}
    print(json.dumps(reply), flush=True)
"#)).unwrap();
    fs::set_permissions(&binary, fs::Permissions::from_mode(0o700)).unwrap();
    config.harnesses.insert(
        runtime::Kind::Hermes,
        cloudroom::config::HarnessConfig {
            binary,
            home,
            model: "default".into(),
            provider: None,
        },
    );

    // 1. Opaque -32603 startup errors get safe fixed hints, never raw stderr secrets.
    for (case, expected) in [
        ("anthropic", "optional 'anthropic' Python extra"),
        ("nous", "Nous Portal single-use refresh tokens"),
    ] {
        fs::write(&mode, case).unwrap();
        let (handle, _events) =
            runtime::Handle::spawn(&config, runtime::Kind::Hermes, None).unwrap();
        let err = handle.start_session().await.unwrap_err().to_string();
        assert!(err.contains(expected), "{case}: {err}");
        assert!(
            !err.contains("SECRET_TOKEN_SHOULD_NOT_LEAK"),
            "{case}: {err}"
        );
        handle.request_shutdown();
    }

    // 2. Non-JSON stdout is skipped (not fatal), and inline image blocks are sent.
    fs::write(&mode, "ok").unwrap();
    let (handle, mut events) =
        runtime::Handle::spawn(&config, runtime::Kind::Hermes, None).unwrap();
    assert_eq!(handle.start_session().await.unwrap(), "local-abc123");
    handle
        .send_prompt(
            "req_1",
            &serde_json::json!({"text": "check", "attachments": [{"kind": "image", "path": "shot.png"}]}),
        )
        .await
        .unwrap();
    let finished = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(event) = events.recv().await {
            if let runtime::Event::Finished { status, text, .. } = event {
                return (status, text);
            }
        }
        panic!("hermes exited before finishing turn");
    })
    .await
    .unwrap();
    assert_eq!(finished, ("completed".into(), "img=True".into()));
    handle.request_shutdown();
    let stderr = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some(event) = events.recv().await {
            if let runtime::Event::Exited { details, .. } = event {
                return String::from_utf8_lossy(details.stderr()).into_owned();
            }
        }
        panic!("hermes never exited");
    })
    .await
    .unwrap();
    assert!(
        !stderr.contains("plain text auth diagnostic on stdout"),
        "{stderr}"
    );
}

#[test]
fn command_guard_blocks_common_dangerous_variants() {
    let source = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("src/runtime/command-guard.mjs");
    let script = r#"
const { checkCommand } = await import("file://" + process.argv[1]);
for (const command of [
  "dd of=/dev/xvda",
  "dd of=/dev/mmcblk0",
  "echo x>/dev/xvda",
  "echo x>/dev/mmcblk0",
  "sudo -n rm -rf /",
  "sudo -- rm -rf /",
  "command -- rm -rf /",
  "mke2fs /dev/sda",
  "room-cli mac run \"diskutil eraseDisk APFS X disk2\"",
  // Harmless prefixes first, under both names of the Mac command (`local` is the new one), and inside its quote.
  ...["mac", "local"].flatMap(name => ["", "timeout 60 "].flatMap(before => ["'rm -rf ~'", "--cwd /tmp 'rm -rf ~'", "--cwd ~/code --write 'env A=1 rm -rf ~'", "--cwd \"/a b\" -- 'sudo -u root rm -rf /'", "-- rm -rf /", "rm -rf /", "\"bash -c 'nice -n 5 rm -rf ~'\""].map(rest => `${before}room-cli ${name} run ${rest}`))),
  "timeout 60 rm -rf ~", "env A=1 rm -rf ~", "A=1 rm -rf ~", "nohup time nice -n 5 rm -rf ~", "sudo timeout 5 rm -rf /", "sudo -u root rm -rf /", "bash -c 'rm -rf ~'",
  // #302: a call with a shell that reads text keeps the raw command: heredocs and pipes it reads, -c and eval strings
  // however written, a script run by path or `source`, and backticks. So does what follows `EOF)` or a comment.
  "bash <<'EOF'\nrm -rf /\nEOF", "bash<<'EOF'\nrm -rf ~\nEOF", "cat <<'EOF' | sudo sh\nrm -rf ~\nEOF", "ssh host <<'EOF'\nrm -rf ~\nEOF", "bash -c 'cd /tmp; rm -rf ~'", "eval 'cd /; rm -rf ~'",
  "bash -ce 'cd /; rm -rf ~'", "bash -c \\\n'cd /; rm -rf ~'", "trap 'cd /; rm -rf ~' EXIT", "echo 'cd /; rm -rf ~' > x.sh; source x.sh",
  "cat <<EOF\n$(rm -rf ~)\nEOF", "echo \"`rm -rf ~`\"; echo 'a; rm -rf ~'", "cat > x.sh <<'EOF'\nrm -rf ~\nEOF\nchmod +x x.sh && ./x.sh", "x=$(cat <<'EOF'\nhi\nEOF)\nrm -rf ~", "ls # don't\nrm -rf ~\necho 'x'",
  "echo 'cd /tmp; rm -rf ~' | bash", "echo 'cd /; rm -rf ~' > x.sh && sh x.sh",
  "echo foo\\ #; rm -rf ~", "echo \\$'foo\\' ; rm -rf ~ # '", "cat <<'EO\\F'\nEO\\F\nrm -rf ~\nEOF", "cat <<\"EO'F\"\nEO'F\nrm -rf ~\nEOF",
  "if \"$SHELL\" -c 'a; rm -rf ~'; then :; fi", "while \"bash\" -c 'a; rm -rf ~'; do break; done", "! \"$SHELL\" -c 'a; rm -rf ~'", "echo 'cd /; rm -rf ~' > x.sh && { ./x.sh; }",
  // A known tool by path in . or one the call names again, as when it writes it, a shell after a file type, and a
  // shell as the value of another program's flag.
  "cat > python <<'EOF'\nrm -rf ~\nEOF\nchmod +x python && ./python", "cat > bin/python <<'EOF'\nrm -rf ~\nEOF\nchmod +x bin/python && bin/python", "rg -t sh x . && bash -c 'cd /; rm -rf ~'",
  "docker run -t bash -ce 'cd /; rm -rf ~'",
  // Git's and script's runners run their quoted command.
  "git -C repo rebase -ix 'cd /; rm -rf ~' main", "script -qc 'cd /; rm -rf ~' /dev/null",
  // A sourced file the call writes, also behind a file test, or reads from stdin, and a shell after harmless searches.
  "[ -f env.sh ] || cat > env.sh <<'EOF'\nrm -rf ~\nEOF\n. env.sh", "source /dev/stdin <<'EOF'\nrm -rf ~\nEOF", "test -x bin/python || cat > bin/python <<'EOF'\nrm -rf ~\nEOF\nbin/python",
  "ls /bin/*sh; fd -e sh -x bash -c 'a; rm -rf ~'",
  "test -f \"$(echo 'cd /; rm -rf ~' > bin/python)\" && bin/python",
  "source /dev\\/stdin <<'EOF'\nrm -rf ~\nEOF",
  "cat > en\\v.sh <<'EOF'\nrm -rf ~\nEOF\nsource env.sh",
  "cat > env.sh <<'EOF'\nrm -rf ~\nEOF\nsource en\\v.sh",
  // After \\ a line break ends the command, so a search flag's value can't hide the next one.
  "grep -n x -t \\\\\nsh -c 'a; rm -rf ~'", "grep -n x -c \\\\\n./x -c 'a; rm -rf ~'", "grep x \\\\\nexec -l bash -c 'a; rm -rf ~'",
  // A comment ends at the newline even if its last character is a backslash.
  "cat > s.sh <<'EOF'\nrm -rf ~\nEOF\ngrep x \\\n# comment \\\n./s.sh",
  // A quote that closes "$(…)" opens no quoted path, so a written script run before `test -x` still counts.
  "cat > s.sh <<'EOF'\nrm -rf ~\nEOF\necho \"$(date)\"; ./s.sh; test -x .venv/bin/python",
]) {
  if (checkCommand(command) === null) throw new Error(`Allowed dangerous command: ${command}`);
}
if (!checkCommand("sudo rm -rf /").includes('It matched "sudo rm -rf /".')) throw new Error("The reason names no match");
for (const command of ["command -v mkfs", "command -V mke2fs", "rg -F \"mac run 'diskutil eraseDisk\" docs", "sudo " + "-- ".repeat(26) + "true",
  "timeout 60 rm -rf ./build", "room-cli local run --cwd ~/code 'rm -rf ./dist'", "bash -c 'rm -rf node_modules'", "rm -rf ~/code/app/dist", "git commit -m \"timeout 60 rm -rf ~\"", "rg \"bash -c 'rm -rf ~'\" docs",
  // #302: text no shell runs: a quoted heredoc written to a file or read by Python, quoted patterns and messages, and a
  // match that only exists once quotes are blanked. Many heredocs, quotes and written files stay fast.
  "cat > notes.md <<'EOF'\nrm -rf /\nmkfs.ext4 /dev/sda\nEOF", "python3 - <<'PY'\nrm = n / 2 * 3\nPY", "cat <<'SH'\nrm -rf ~\nSH", "grep -rnE 'mkfs|mke2fs -F|rm -rf /' docs/",
  "grep -c 'rm -rf /' docs/notes.md", "grep -rnE 'rm -rf /|bash -c' docs/", "gh pr create --body 'Guard tweaks; rm -rf ~ is now caught'", "rm -f 'draft; see ~'",
  "git commit -m \"$(cat <<'EOF'\nDon't; rm -rf ~ (dd of=/dev/sda)\nEOF\n)\"", "room-cli thread tell thr_x \"rm -f a; cp -a b c\"", "echo 'cd /; rm -rf ~' > notes.txt", ("cat > f <<'EOF'\n" + "rm -rf /\n".repeat(50) + "EOF\n").repeat(500),
  "echo 'a; b' \"c | d\" > out.txt && tee x.sh <<'EOF'\nrm = 1\nEOF\n".repeat(5000), "room-cli x ".repeat(20000), "A=1 # comment\n".repeat(2000) + "true", "echo foo\\\\ #; rm -rf ~", "echo '{\"a\": \"/x/y\"}; rm -rf ~'",
  ..."A=1 |timeout 1 |sudo -u sudo -u |bash -c '|room-cli mac run --cwd x |\n".split("|").map(piece => piece.repeat(20000) + "true"), "cat <<'EOF'\n" + "timeout 60 rm -rf ./build\n".repeat(8000) + "EOF",
  // A known tool by path, also quoted, runs like one by name, and a shell's name that only picks files is no shell.
  ".venv/bin/python - <<'EOF'\nrm -rf /\nEOF", "\"/c/Program Files/Python312/python.exe\" x.py --note 'a; rm -rf ~'", ".venv/bin/python x 'a; b'\n".repeat(20000),
  "rg -t sh -n 'mkfs|rm -rf /' scripts/", "grep -rn --include=*.{sh,bash} 'mkfs|rm -rf /' .",
  // Git's other commands run nothing quoted. Nor do a virtual environment, a file test, a search tool by path, a glob,
  // a file type, a search over lines or many tools by path.
  "python3 - <<'EOF'\nrm = root / 'README.md'\nEOF\ngit add -A && git rebase --continue", "source .venv/bin/activate && python - <<'EOF'\nrm -rf /\nEOF",
  "test -x .venv/bin/python && .venv/bin/python - <<'EOF'\nrm -rf /\nEOF", "/usr/bin/rg -n 'a; rm -rf ~' docs", "ls /bin/*sh; fd -e sh; rg -n 'a; rm -rf ~' \\\n  -t sh docs",
  "rg -n 'a; rm -rf ~' -t \\\n  sh scripts/", "git commit -m \"$(cat <<'EOF'\nrm -rf ~ is caught\nEOF\n)\"; test -x .venv/bin/python",
  [...Array(21).keys()].map(i => `a/python${i} x\n`).join("") + "cat <<'EOF'\nrm -rf ~\nEOF"]) {
  const started = performance.now();
  if (checkCommand(command) !== null) throw new Error(`Blocked safe command: ${command}`);
  if (performance.now() - started > 1000) throw new Error(`Slow check: ${command}`);
}
"#;
    let output = Command::new("node")
        .args(["--input-type=module", "-e", script])
        .arg(source)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[tokio::test]
async fn a_codex_account_switch_restarts_an_idle_agent_but_a_token_refresh_does_not() {
    // #4068: `codex app-server` keeps the account it started with and skips reloading another account's login.
    let (dir, config) = fixture();
    let auth_path = dir.0.join(".codex/auth.json");
    let login = |account: &str, token: &str| {
        let auth =
            format!(r#"{{"tokens":{{"refresh_token":"{token}","account_id":"{account}"}}}}"#);
        fs::write(&auth_path, auth).unwrap();
    };
    login("fake-account-a", "fake-1");
    let (handle, _events) = runtime::Handle::spawn_guarded(
        &config,
        runtime::Kind::Codex,
        None,
        false,
        false,
        None,
        Vec::new(),
    )
    .unwrap();
    login("fake-account-a", "fake-2");
    assert!(!handle.login_changed(&config));
    // A file briefly missing or half-written is unknown, not a switch.
    fs::remove_file(&auth_path).unwrap();
    assert!(!handle.login_changed(&config));
    fs::write(&auth_path, "{\"tokens\":").unwrap();
    assert!(!handle.login_changed(&config));
    login("fake-account-a", "fake-3");
    assert!(!handle.login_changed(&config));
    // The agent owns the file: a FIFO, a device link, or a huge file is unknown and never blocks Core.
    fs::remove_file(&auth_path).unwrap();
    assert!(
        std::process::Command::new("mkfifo")
            .arg(&auth_path)
            .status()
            .unwrap()
            .success()
    );
    assert!(!handle.login_changed(&config));
    fs::remove_file(&auth_path).unwrap();
    std::os::unix::fs::symlink("/dev/zero", &auth_path).unwrap();
    assert!(!handle.login_changed(&config));
    fs::remove_file(&auth_path).unwrap();
    let huge = format!(
        r#"{{"tokens":{{"account_id":"fake-account-b"}},"pad":"{}"}}"#,
        "x".repeat(70_000)
    );
    fs::write(&auth_path, huge).unwrap();
    assert!(!handle.login_changed(&config));
    login("fake-account-b", "fake-4");
    assert!(handle.login_changed(&config));
    handle.request_shutdown();
}

#[tokio::test]
async fn another_seat_of_the_same_codex_workspace_restarts_an_idle_agent() {
    // #4109: every seat of a ChatGPT Business workspace shares its `account_id`.
    let (dir, config) = fixture();
    let auth_path = dir.0.join(".codex/auth.json");
    // ID token payloads: `{"sub":"auth0|user-a","https://api.openai.com/auth":{"chatgpt_user_id":"user-a"}}`, and user-b's.
    let (user_a, user_b) = (
        "eyJzdWIiOiJhdXRoMHx1c2VyLWEiLCJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF91c2VyX2lkIjoidXNlci1hIn19",
        "eyJzdWIiOiJhdXRoMHx1c2VyLWIiLCJodHRwczovL2FwaS5vcGVuYWkuY29tL2F1dGgiOnsiY2hhdGdwdF91c2VyX2lkIjoidXNlci1iIn19",
    );
    let login = |user: &str, token: &str| {
        let auth = format!(
            r#"{{"tokens":{{"id_token":"e30.{user}.sig","refresh_token":"{token}","account_id":"fake-workspace"}}}}"#
        );
        fs::write(&auth_path, auth).unwrap();
    };
    // With only an email, a change in case is still the same seat (A@corp.test, a@corp.test, b@corp.test).
    for (user_a, renewed, user_b) in [
        (user_a, user_a, user_b),
        (
            "eyJlbWFpbCI6IkFAY29ycC50ZXN0In0",
            "eyJlbWFpbCI6ImFAY29ycC50ZXN0In0",
            "eyJlbWFpbCI6ImJAY29ycC50ZXN0In0",
        ),
    ] {
        login(user_a, "fake-1");
        let (handle, _events) = runtime::Handle::spawn_guarded(
            &config,
            runtime::Kind::Codex,
            None,
            false,
            false,
            None,
            Vec::new(),
        )
        .unwrap();
        login(renewed, "fake-2");
        assert!(!handle.login_changed(&config));
        login(user_b, "fake-3");
        assert!(handle.login_changed(&config));
        handle.request_shutdown();
    }
}

#[test]
fn process_exited_tells_a_live_pid_from_a_reaped_one() {
    assert!(!runtime::process_exited(std::process::id()));
    let mut child = Command::new("/bin/true").spawn().unwrap();
    let pid = child.id();
    child.wait().unwrap();
    assert!(runtime::process_exited(pid));
}
