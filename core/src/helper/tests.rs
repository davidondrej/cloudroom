//! client.py's tests (core/tests/preview_client.py), ported to the Rust helper.

use super::jobs;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Tests that fork job commands run apart from the setup test: a forked child holds the helper's lock file until it
/// starts its shell, which the setup test would read as a running helper. A test-only race; setup runs alone in the app.
static FORKS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// A core whose stream the helper keeps: its sandbox is awake, so its commands may start.
fn awake(jobs: &jobs::Jobs) -> (String, String) {
    let core = ("http://core".to_owned(), "token".to_owned());
    jobs.wanted.lock().unwrap().insert(core.clone());
    core
}

fn folder(name: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("cr-helper-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&path);
    std::fs::create_dir_all(&path).unwrap();
    jobs::realpath(&path)
}

/// The test app behind a preview: HEAD answers 405, GET / "ok", /events three SSE events, POST echoes its body.
async fn app(listener: tokio::net::UnixListener) {
    loop {
        let (mut stream, _) = listener.accept().await.unwrap();
        tokio::spawn(async move {
            let mut data = Vec::new();
            let mut chunk = [0u8; 65536];
            let end = loop {
                let read = stream.read(&mut chunk).await.unwrap();
                data.extend_from_slice(&chunk[..read]);
                if let Some(end) = data.windows(4).position(|window| window == b"\r\n\r\n") {
                    break end;
                }
            };
            let head = String::from_utf8_lossy(&data[..end]).to_lowercase();
            let length: usize = head
                .lines()
                .find_map(|line| line.strip_prefix("content-length:"))
                .map_or(0, |value| value.trim().parse().unwrap());
            let mut body = data[end + 4..].to_vec();
            while body.len() < length {
                let read = stream.read(&mut chunk).await.unwrap();
                body.extend_from_slice(&chunk[..read]);
            }
            let reply: Vec<u8> = if head.starts_with("get /latin1") {
                b"HTTP/1.1 200 OK\r\nContent-Disposition: attachment; filename=\"caf\xe9.txt\"\r\nContent-Length: 2\r\n\r\nok".to_vec()
            } else if head.starts_with("head") {
                b"HTTP/1.1 405 Method Not Allowed\r\nContent-Length: 0\r\n\r\n".to_vec()
            } else if head.starts_with("get /events") {
                stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n").await.unwrap();
                for n in 0..3 {
                    stream
                        .write_all(format!("data: {n}\n\n").as_bytes())
                        .await
                        .unwrap();
                    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                }
                Vec::new()
            } else if head.starts_with("post") {
                [
                    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", body.len())
                        .into_bytes(),
                    body,
                ]
                .concat()
            } else {
                b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok".to_vec()
            };
            let _ = stream.write_all(&reply).await;
        });
    }
}

async fn request(port: u16, raw: String, body: &[u8]) -> (u16, String, Vec<u8>) {
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    stream.write_all(raw.as_bytes()).await.unwrap();
    stream.write_all(body).await.unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).await.unwrap();
    let end = answer
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .unwrap();
    let head = String::from_utf8_lossy(&answer[..end]).into_owned();
    (
        head[9..12].parse().unwrap(),
        head,
        answer[end + 4..].to_vec(),
    )
}

#[tokio::test]
async fn browser_path_streaming_upload_readiness_and_privacy() {
    let dir = folder("proxy");
    let socket = dir.join("upstream.sock");
    // Bound before the test starts, so the proxy never races the app.
    tokio::spawn(app(tokio::net::UnixListener::bind(&socket).unwrap()));
    let (info, _tasks) = super::tunnel::test_proxy(socket, "test-generation").await;
    let (port, host) = (info.local_port, info.authority().to_owned());
    assert!(info.healthy().await.0); // HEAD 405 still proves the transport works.
    let get =
        |path: &str, extra: &str| format!("GET {path} HTTP/1.1\r\nHost: {host}\r\n{extra}\r\n");
    let (status, head, body) = request(port, get("/", ""), b"").await;
    assert_eq!((status, body.as_slice()), (200, &b"ok"[..]));
    assert!(
        head.contains("Content-Security-Policy: frame-ancestors 'self'")
            && head.contains("X-Cloudroom-Preview: test-generation")
    );
    assert_eq!(
        request(port, get("/events", ""), b"").await.2,
        b"data: 0\n\ndata: 1\n\ndata: 2\n\n"
    );
    // A header that isn't UTF-8, like a Latin-1 download name, passes through unchanged.
    let mut stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    stream
        .write_all(get("/latin1", "").as_bytes())
        .await
        .unwrap();
    let mut answer = Vec::new();
    stream.read_to_end(&mut answer).await.unwrap();
    assert!(
        answer.starts_with(b"HTTP/1.1 200")
            && answer
                .windows(18)
                .any(|window| window == b"filename=\"caf\xe9.txt")
    );
    let upload = vec![b'x'; 131072];
    let post = format!(
        "POST / HTTP/1.1\r\nHost: {host}\r\nContent-Length: {}\r\n\r\n",
        upload.len()
    );
    assert_eq!(request(port, post, &upload).await.2, upload);
    for extra in [
        "Origin: https://attacker.example\r\n",
        "Upgrade: websocket\r\n",
        "Sec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: iframe\r\n",
    ] {
        assert_eq!(request(port, get("/", extra), b"").await.0, 403);
    }
    let attacker = "GET / HTTP/1.1\r\nHost: attacker.example\r\n\r\n".to_owned();
    let (status, _, body) = request(port, attacker, b"").await;
    assert!(status == 403 && !String::from_utf8_lossy(&body).contains(&host));
    // Only a plain loopback visit learns the preview's address (#1879).
    let loopback = format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n");
    let (status, head, body) = request(port, loopback, b"").await;
    assert!(status == 403 && head.starts_with("HTTP/1.1 403 Preview origin is not allowed\r\n"));
    assert!(String::from_utf8_lossy(&body).contains(&format!("http://{host}/")));
    assert_eq!(request(port, get("/", "Sec-Fetch-Site: cross-site\r\nSec-Fetch-Mode: navigate\r\nSec-Fetch-Dest: document\r\n"), b"").await.0, 200);
    let chunked = format!("POST / HTTP/1.1\r\nHost: {host}\r\nTransfer-Encoding: chunked\r\n\r\n");
    assert_eq!(request(port, chunked, b"").await.0, 411);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn review_never_reads_hidden_files_through_links() {
    // Security fix (#4098): a Read-only command could link /tmp/cloudroom.x.sh to a hidden key file, and the
    // unsandboxed review read it and sent it to the website.
    let base = folder("review-links");
    let (data, temp) = (base.join(".gui-cloudroom"), base.join("tmp"));
    std::fs::create_dir_all(data.join("history")).unwrap();
    std::fs::create_dir(&temp).unwrap();
    std::fs::write(data.join("env.json"), r#"{"KEY": "fake-secret"}"#).unwrap();
    std::fs::write(data.join("history/chat.js"), "fake private chat").unwrap();
    std::os::unix::fs::symlink(data.join("env.json"), temp.join("cloudroom.x.sh")).unwrap();
    std::os::unix::fs::symlink(&data, temp.join("cloudroom.d")).unwrap();
    std::fs::hard_link(data.join("env.json"), temp.join("cloudroom.h.sh")).unwrap();
    assert!(
        std::process::Command::new("mkfifo")
            .arg(temp.join("cloudroom.f.sh"))
            .status()
            .unwrap()
            .success()
    );
    std::fs::write(temp.join("run.sh"), "echo hi").unwrap();
    let read = |name: &str| {
        let job = json!({"command": format!("cat a; true {}", temp.join(name).display())});
        jobs::script_of(&job, &data, &base)
    };
    for name in [
        "cloudroom.x.sh",
        "cloudroom.d/history/chat.js",
        "cloudroom.h.sh",
        "cloudroom.f.sh",
    ] {
        assert_eq!(read(name), None, "{name}");
    }
    assert_eq!(read("run.sh").as_deref(), Some("echo hi"));
    // Nor from the desktop app's profile, which holds the built-in browser's logins. Its path has a space, so the
    // command names the script from inside it.
    let profile = base.join("Library/Application Support/Cloudroom");
    std::fs::create_dir_all(&profile).unwrap();
    std::fs::write(profile.join("run.sh"), "echo profile").unwrap();
    for (cwd, expected) in [(&profile, None), (&temp, Some("echo hi"))] {
        let job = json!({"command": "sh run.sh", "cwd": cwd.to_str().unwrap()});
        assert_eq!(jobs::script_of(&job, &data, &base).as_deref(), expected);
    }
    // A folder named like a script is skipped, as before.
    std::fs::create_dir(temp.join("lib.js")).unwrap();
    let both = format!("lib.js {}", temp.join("run.sh").display());
    assert_eq!(read(&both).as_deref(), Some("echo hi"));
    std::fs::remove_dir_all(base).unwrap();
}

#[test]
fn review_collects_multiple_scripts_and_skips_unusable_decoys() {
    // Security fix (#6128): an earlier benign, huge, empty, hardlinked, hidden, or unreadable script token must not
    // hide a real script executed later in the same command.
    let base = folder("review-decoys");
    let (data, temp) = (base.join(".gui-cloudroom"), base.join("tmp"));
    let spaced = temp.join("my dir");
    std::fs::create_dir_all(data.join("history")).unwrap();
    std::fs::create_dir_all(&spaced).unwrap();
    std::fs::write(data.join("history/chat.js"), "fake private chat").unwrap();
    std::fs::write(temp.join("benign.sh"), "echo ok").unwrap();
    std::fs::write(temp.join("empty.sh"), "   \n").unwrap();
    std::fs::write(temp.join("huge.sh"), format!("# {}", "a".repeat(9000))).unwrap();
    std::fs::write(temp.join("real.sh"), "echo real-payload").unwrap();
    std::fs::write(temp.join("UPPER.SH"), "echo upper-payload").unwrap();
    std::fs::write(spaced.join("spaced.sh"), "echo spaced-payload").unwrap();
    std::fs::write(temp.join("hard.sh"), "echo hard").unwrap();
    std::fs::hard_link(temp.join("hard.sh"), temp.join("hard2.sh")).unwrap();
    let read = |command: String| {
        let job = json!({"command": command});
        jobs::script_of(&job, &data, &base)
    };
    let both = read(format!(
        ": {}; bash {}",
        temp.join("benign.sh").display(),
        temp.join("real.sh").display()
    ))
    .expect("both scripts should be attached");
    assert!(
        both.contains("echo ok") && both.contains("echo real-payload"),
        "{both}"
    );
    assert_eq!(
        read(format!(
            ": {}; bash {}",
            temp.join("hard.sh").display(),
            temp.join("real.sh").display()
        ))
        .as_deref(),
        Some("echo real-payload")
    );
    assert_eq!(
        read(format!(
            ": {}; bash {}",
            data.join("history/chat.js").display(),
            temp.join("real.sh").display()
        ))
        .as_deref(),
        Some("echo real-payload")
    );
    assert_eq!(
        read(format!(
            ": {}; bash {}",
            temp.join("empty.sh").display(),
            temp.join("real.sh").display()
        ))
        .as_deref(),
        Some("echo real-payload")
    );
    let fair = read(format!(
        ": {}; bash {}",
        temp.join("huge.sh").display(),
        temp.join("real.sh").display()
    ))
    .expect("fair budget keeps short real script");
    assert!(fair.contains("echo real-payload"), "{fair}");
    assert!(fair.encode_utf16().count() <= 8000);
    let dedup = read(format!(
        ": {} {}; bash {}",
        temp.join("benign.sh").display(),
        temp.join("benign.sh").display(),
        temp.join("real.sh").display()
    ))
    .expect("deduped scripts");
    assert_eq!(dedup.matches("echo ok").count(), 1, "{dedup}");
    assert!(dedup.contains("echo real-payload"), "{dedup}");
    let tight = read(format!(
        ": {};bash {}",
        temp.join("benign.sh").display(),
        temp.join("real.sh").display()
    ))
    .expect("tight separator");
    assert!(tight.contains("echo real-payload"), "{tight}");
    assert_eq!(
        read(format!("bash {}", temp.join("UPPER.SH").display())).as_deref(),
        Some("echo upper-payload")
    );
    assert_eq!(
        read(format!("bash \"{}\"", spaced.join("spaced.sh").display())).as_deref(),
        Some("echo spaced-payload")
    );
    assert_eq!(
        read(format!(
            "echo \"\"; bash \"{}\"",
            spaced.join("spaced.sh").display()
        ))
        .as_deref(),
        Some("echo spaced-payload")
    );
    assert_eq!(
        read(format!(
            "echo ''; bash '{}'",
            spaced.join("spaced.sh").display()
        ))
        .as_deref(),
        Some("echo spaced-payload")
    );
    assert_eq!(
        read(format!(
            r#"echo "it's ready"; bash '{}'"#,
            spaced.join("spaced.sh").display()
        ))
        .as_deref(),
        Some("echo spaced-payload")
    );
    // Padding with 64 missing script names on both sides must not hide a real script in the middle.
    let pad_before = (0..64)
        .map(|i| temp.join(format!("missing_a_{i}.sh")).display().to_string())
        .collect::<Vec<_>>()
        .join(" ");
    let pad_after = (0..64)
        .map(|i| temp.join(format!("missing_b_{i}.sh")).display().to_string())
        .collect::<Vec<_>>()
        .join(" ");
    assert_eq!(
        read(format!(
            ": {pad_before}; bash {}; : {pad_after}",
            temp.join("real.sh").display()
        ))
        .as_deref(),
        Some("echo real-payload")
    );
    // Two large scripts: a payload near the end of one (past 4,500 chars) stays visible via head+tail slicing.
    let late = temp.join("late.sh");
    std::fs::write(
        &late,
        format!("{}echo late-payload\n", "# padding\n".repeat(500)),
    )
    .unwrap();
    let both_large = read(format!(
        "bash {}; : {}",
        late.display(),
        temp.join("huge.sh").display()
    ))
    .expect("both large scripts");
    assert!(both_large.contains("echo late-payload"), "{both_large}");
    assert!(both_large.encode_utf16().count() <= 8000);
    // A cut must not separate a value from the label that tells the reviewer to redact it.
    std::fs::write(
        &late,
        format!(
            "{}PASSWORD={}demo-only",
            "# padding\n".repeat(380),
            "x".repeat(2100)
        ),
    )
    .unwrap();
    let cut = read(format!(
        "bash {}; : {}",
        late.display(),
        temp.join("huge.sh").display()
    ))
    .unwrap();
    assert!(cut.contains("# padding") && !cut.contains("demo-only"));
    std::fs::remove_dir_all(base).unwrap();
}

#[test]
fn only_a_sandbox_with_every_key_in_default_uses_the_mac() {
    // Security fix: a thread in a named Cloud environment (ADR 20261201-163000) could use the Mac, which holds Default's
    // GitHub login and every project's `.env` files. As client.py's test of the same rule.
    let refusal = |answer: Value| jobs::scope(&answer).unwrap().unwrap_or_default();
    // The website gives a named environment an empty list, which older helpers refuse too; any list says why here.
    for keys in [json!([]), json!([".env"]), json!(null)] {
        let named =
            refusal(json!({"secrets": keys, "environment": "cenv_0123456789ab", "found": true}));
        assert!(named.contains("runs in a named Cloud environment"));
    }
    for keys in [json!([]), json!([".env"])] {
        let listed = refusal(json!({"secrets": keys, "environment": null, "found": true}));
        assert!(listed.contains("only the API keys picked"));
    }
    assert_eq!(
        refusal(json!({"secrets": null, "environment": null, "found": true})),
        ""
    );
    // From an older website (no `found`, or no `environment`), without a row, or garbled: unconfirmed.
    for answer in [
        json!({"secrets": null}),
        json!({"secrets": null, "found": true}),
        json!({"secrets": null, "environment": null, "found": false}),
        json!({"secrets": ".env", "environment": null, "found": true}),
        json!({"secrets": null, "environment": "", "found": true}),
        json!({"secrets": null, "environment": 7, "found": true}),
        json!([]),
    ] {
        assert!(jobs::scope(&answer).is_err(), "{answer}");
    }
    // A teammate's first message takes Mac access away mid-wake (web/lib/org-guests.ts), and its signal may never touch
    // `woke`. An earlier yes stands 5 s from when it was asked, by both clocks, never longer.
    let (now, wall, keep) = (
        std::time::Instant::now(),
        std::time::SystemTime::now(),
        std::time::Duration::from_secs(5),
    );
    assert!(jobs::standing((now, wall), keep));
    assert!(!jobs::standing(
        (now.checked_sub(keep).unwrap(), wall),
        keep
    ));
    assert!(!jobs::standing((now, wall - keep), keep)); // The Mac slept: Instant stops then.
    assert!(!jobs::standing((now, wall + keep), keep)); // Its clock went back.
}

#[tokio::test]
async fn a_failed_key_check_says_why_and_recovers() {
    // #5682: every failed check said the Mac couldn't confirm the sandbox's API keys, whatever failed, and `mac status`
    // never heard. A dead kept-alive connection, another sandbox's slow check, or a stream's old sign-in kept failing
    // checks for minutes. As client.py's test.
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};
    let root = folder("key-check");
    let private = |name: &str, value: Value| {
        std::fs::write(root.join(name), value.to_string()).unwrap();
        std::fs::set_permissions(
            root.join(name),
            std::os::unix::fs::PermissionsExt::from_mode(0o600),
        )
        .unwrap();
    };
    private("config.json", json!({"macAccess": "full"}));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let site = format!("http://{}", listener.local_addr().unwrap());
    let account = "11111111-1111-4111-8111-111111111111";
    let signed_in = |token: &str| json!({"account": {"id": account}, "sandboxToken": token, "websiteUrl": site});
    // Read from the request's lowercased head.
    let old = format!(
        "basic {}",
        super::base64(format!("{account}:{}", "a".repeat(64)).as_bytes())
    )
    .to_lowercase();
    // The website, kept alive: what it answers now, how often it was asked, pongs, and whether connections that already
    // answered went silent, as after a network change.
    let (answer, asked, pongs, dead) = (
        Arc::new(Mutex::new("yes")),
        Arc::new(AtomicUsize::new(0)),
        Arc::new(Mutex::new(Vec::<Value>::new())),
        Arc::new(AtomicBool::new(false)),
    );
    tokio::spawn({
        let file = root.join("cloudroom.json");
        let renewed = signed_in(&"b".repeat(64));
        let (answer, asked, pongs, dead) =
            (answer.clone(), asked.clone(), pongs.clone(), dead.clone());
        async move {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let (answer, asked, pongs, dead) =
                    (answer.clone(), asked.clone(), pongs.clone(), dead.clone());
                let (file, renewed) = (file.clone(), renewed.clone());
                let old = old.clone();
                tokio::spawn(async move {
                    let (mut data, mut chunk, mut served) = (Vec::new(), [0u8; 4096], 0);
                    loop {
                        let end = loop {
                            if let Some(end) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                                break end;
                            }
                            match stream.read(&mut chunk).await {
                                Ok(0) | Err(_) => return,
                                Ok(read) => data.extend_from_slice(&chunk[..read]),
                            }
                        };
                        let head = String::from_utf8_lossy(&data[..end]).to_lowercase();
                        let length: usize = head
                            .lines()
                            .find_map(|line| line.strip_prefix("content-length:"))
                            .map_or(0, |v| v.trim().parse().unwrap());
                        while data.len() < end + 4 + length {
                            let read = stream.read(&mut chunk).await.unwrap();
                            data.extend_from_slice(&chunk[..read]);
                        }
                        let body: Value =
                            serde_json::from_slice(&data[end + 4..end + 4 + length]).unwrap();
                        data.drain(..end + 4 + length);
                        if head.starts_with("post /v1/mac/results/") {
                            pongs.lock().unwrap().push(body["stderr"].clone());
                        } else {
                            asked.fetch_add(1, Ordering::SeqCst);
                        }
                        if dead.load(Ordering::SeqCst) && served > 0 {
                            std::future::pending::<()>().await;
                        }
                        let mode = if head.contains(&old) {
                            if body["thread"] == "thr_refresh" {
                                super::save(&file, &renewed).unwrap();
                            }
                            "403"
                        } else {
                            *answer.lock().unwrap()
                        };
                        let yes = json!({"secrets": null, "environment": null, "found": true});
                        let (status, reply) = match mode {
                            "403" | "503" => (mode, json!({})),
                            "unknown" => (
                                "200",
                                json!({"secrets": null, "environment": null, "found": false}),
                            ),
                            "garbled" => ("200", json!({"secrets": null})),
                            _ => ("200", yes),
                        };
                        if body["thread"] == "thr_slow" {
                            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
                        }
                        let reply = reply.to_string();
                        let out = format!(
                            "HTTP/1.1 {status} X\r\nContent-Length: {}\r\n\r\n{reply}",
                            reply.len()
                        );
                        stream.write_all(out.as_bytes()).await.unwrap();
                        served += 1;
                    }
                });
            }
        }
    });
    let shared = Arc::new(super::net::Shared::new(root.clone()));
    let jobs = Arc::new(jobs::Jobs::new(shared.clone()));
    let sandbox = |name: &str, thread: &str| super::net::Core {
        url: site.clone(),
        headers: Vec::new(),
        sandbox: true,
        thread: Some(thread.to_owned()),
        key: (name.to_owned(), String::new()),
        config: json!({"connectionFile": root.join("cloudroom.json")}),
        connection: signed_in(&"a".repeat(64)),
    };
    let check = async |core: &super::net::Core, mode: &'static str| {
        *answer.lock().unwrap() = mode;
        let before = asked.load(Ordering::SeqCst);
        let refused = jobs
            .refusal(
                core,
                &mut json!({"id": "x", "command": "true", "write": true}),
            )
            .await;
        (
            refused.unwrap_or_default(),
            asked.load(Ordering::SeqCst) - before,
        )
    };
    // The stream started with a sign-in the website now refuses; each check reads the app's current one.
    let (run, out) = (sandbox("run", "thr_run"), sandbox("out", "thr_run"));
    private("cloudroom.json", signed_in(&"b".repeat(64)));
    assert_eq!(check(&run, "yes").await, (String::new(), 1));
    // A stream from another account cannot use the new account's sign-in or fall back to its own.
    let mut switched = signed_in(&"b".repeat(64));
    switched["account"]["id"] = json!("22222222-2222-4222-8222-222222222222");
    private("cloudroom.json", switched);
    let (why, requests) = check(&out, "yes").await;
    assert!(why.contains("sign-in") && requests == 0);
    private("cloudroom.json", signed_in(&"a".repeat(64)));
    let refused = check(&out, "yes").await;
    assert!(
        refused
            .0
            .starts_with("Cloudroom could not verify the sign-in")
            && refused.1 == 1
    );
    // Its pong says why, so `mac status` does, until a check passes.
    jobs.pong(&out, "mac", "ping", &Value::Null, false);
    // A replacement token saved before the refusal arrives counts on this command.
    assert_eq!(
        check(&sandbox("refresh", "thr_refresh"), "yes").await,
        (String::new(), 2)
    );
    for (mode, why, tries) in [
        ("unknown", "Cloudroom has no sandbox for this thread", 1),
        ("garbled", "Cloudroom could not confirm access", 1),
        ("503", "Cloudroom did not confirm access in time", 3),
    ] {
        let refused = check(&out, mode).await;
        assert!(
            refused.0.starts_with(why)
                && !refused.0.contains("API keys with")
                && refused.1 == tries,
            "{refused:?}"
        );
    }
    assert_eq!(check(&out, "yes").await, (String::new(), 1));
    jobs.pong(&out, "mac", "ping", &Value::Null, false);
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    // `mac status` asks again about a held failure once it is `RECHECK` old, and never for other pings: the right reason
    // while it still fails, connected once the website answers, without a command first.
    let held = sandbox("held", "thr_run");
    let status = async |recheck: bool| {
        let (count, asks) = (pongs.lock().unwrap().len(), asked.load(Ordering::SeqCst));
        jobs.pong(&held, "mac", "status", &Value::Null, recheck);
        while pongs.lock().unwrap().len() == count {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        let why = pongs.lock().unwrap()[count].clone();
        let why = why.as_str().map(|why| super::unhex(why).unwrap());
        (
            why.is_some_and(|why| why.starts_with(b"Cloudroom did not confirm")),
            asked.load(Ordering::SeqCst) - asks,
        )
    };
    assert_eq!(check(&held, "503").await.1, 3);
    assert_eq!(
        (status(true).await, status(false).await),
        ((true, 0), (true, 0))
    );
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    assert_eq!(
        (status(false).await, status(true).await),
        ((true, 0), (true, 3))
    );
    *answer.lock().unwrap() = "yes";
    assert_eq!(status(true).await, (true, 0));
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    assert_eq!(status(true).await, (false, 1));
    // One re-check at a time: a status while one still runs starts none, though `RECHECK` passed, so no command queues
    // behind several. Its mark ends with it.
    let slow = sandbox("slow held", "thr_slow");
    assert!(check(&slow, "403").await.0.contains("sign-in"));
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    let asks = asked.load(Ordering::SeqCst);
    jobs.pong(&slow, "mac", "first", &Value::Null, true);
    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
    let count = pongs.lock().unwrap().len();
    jobs.pong(&slow, "mac", "second", &Value::Null, true);
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let answered = pongs.lock().unwrap().len() - count;
    assert_eq!((answered, asked.load(Ordering::SeqCst) - asks), (1, 1));
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    jobs.pong(&slow, "mac", "third", &Value::Null, true);
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert_eq!(asked.load(Ordering::SeqCst) - asks, 2);
    *answer.lock().unwrap() = "yes";
    let pongs = pongs.lock().unwrap().clone();
    assert!(pongs[0].as_str().is_some_and(|why| {
        super::unhex(why)
            .unwrap()
            .starts_with(b"Cloudroom could not verify")
    }));
    assert_eq!(pongs[1], Value::Null);
    // One sandbox's slow check never holds up another's.
    let slow = tokio::spawn({
        let (jobs, core) = (jobs.clone(), sandbox("slow", "thr_slow"));
        async move {
            jobs.refusal(
                &core,
                &mut json!({"id": "x", "command": "true", "write": true}),
            )
            .await
        }
    });
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert_eq!(check(&sandbox("quick", "thr_run"), "yes").await.0, "");
    assert!(!slow.is_finished());
    assert_eq!(slow.await.unwrap(), None);
    // Kept-alive connections that all went silent: after one fails, the next try gets a new one.
    let (url, body) = (
        format!("{site}/api/desktop/sandboxes"),
        json!({"thread": "warm"}),
    );
    let limit = std::time::Duration::from_secs(5);
    let warm = || shared.control(&url, Some(&body), Some("POST"), &[], limit);
    let _ = tokio::join!(warm(), warm(), warm());
    dead.store(true, Ordering::SeqCst);
    assert_eq!(
        check(&sandbox("after", "thr_run"), "yes").await,
        (String::new(), 2)
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn ask_first_popup_shows_agent_text_as_text() {
    // Security sweep: line breaks in a folder name could push the command out of view in the Ask first popup.
    let stdin: String = (0..25).map(|n| format!("echo {n}\r\n")).collect();
    let job = json!({"id": "job", "command": "bash -s\necho two\u{202e}", "cwd": format!("/opt/a\nb{}", "c".repeat(300)), "write": true, "stdin": super::hex(stdin.as_bytes())});
    let text = jobs::popup_text(&job, Path::new("/unused"));
    let mut lines: Vec<&str> = text.split('\n').collect();
    assert_eq!(
        lines.drain(2..4).collect::<Vec<_>>(),
        [
            "Warning: 109 more characters of the folder are not shown.",
            ""
        ]
    );
    let folder = format!("Folder: /opt/a\\nb{}…", "c".repeat(191));
    let expected = [
        "Warning: 44 more characters of its input are not shown, and will also run.",
        "",
        "Command:",
        "    bash -s",
        "    echo two\\u202e",
        "",
        folder.as_str(),
        "",
        "Input (25 lines):",
        "    echo 0\\r",
    ];
    assert_eq!(lines[2..12], expected);
    assert_eq!(
        lines[12..],
        (1..20)
            .map(|n| format!("    echo {n}\\r"))
            .collect::<Vec<_>>()
    );
    assert!(text.chars().all(|c| c == '\n' || !c.is_control()));
    // Escapes count against the limit, and the hidden count stays in the agent's own characters.
    assert_eq!(
        jobs::visible(&"\0".repeat(300), 600, 10),
        ("\\x00".repeat(150), 150)
    );
}

#[tokio::test]
async fn ask_first_popup_shows_the_folder_the_command_runs_in() {
    // #2470: `.` and `..` in the agent's folder text could show a project folder while the command ran in a temp folder.
    let raw = format!(
        "/Users/me/code/{}{}private/tmp/cloudroom.b",
        "./".repeat(100),
        "../".repeat(30)
    );
    let cwd = jobs::realpath(Path::new(&raw));
    assert_eq!(cwd, Path::new("/private/tmp/cloudroom.b"));
    let job = json!({"id": "job", "command": "make", "cwd": cwd, "write": true});
    let text = jobs::popup_text(&job, Path::new("/Users/me"));
    // By /private/tmp's identity (#1933), so only where it exists (macOS).
    assert_eq!(
        text.contains("Warning: the command uses files in a temp folder."),
        Path::new(jobs::PRIVATE_TMP).exists()
    );
    assert!(text.ends_with("Folder: /private/tmp/cloudroom.b"));
    let home = json!({"id": "job", "command": "make", "cwd": "/Users/me/code", "write": true});
    assert!(jobs::popup_text(&home, Path::new("/Users/me")).ends_with("\n\nFolder: ~/code"));
    // `..` never skips a missing part or a file, which the OS would refuse to start in.
    let base = folder("real-folder");
    std::fs::create_dir(base.join("code")).unwrap();
    std::fs::write(base.join("file"), "").unwrap();
    std::os::unix::fs::symlink(base.join("code"), base.join("link")).unwrap();
    let (real, id) = jobs::real_folder(&base.join("link/.")).unwrap();
    assert_eq!(real, base.join("code").to_string_lossy());
    assert!(jobs::real_folder(&base.join("missing/../code")).is_err());
    assert!(jobs::real_folder(&base.join("file/../code")).is_err());
    // The approved command runs in that folder. Swapped after Allow, it no longer matches, so it does not start.
    let _alone = FORKS.lock().await;
    let jobs = jobs::Jobs::new(std::sync::Arc::new(super::net::Shared::new(base.clone())));
    let job =
        json!({"id": "run", "command": "pwd", "cwd": real, "approvedFolder": id, "write": true});
    let core = awake(&jobs);
    let ran = jobs.run(&job, &core, false, &base, None, None, None).await;
    let stdout = super::unhex(ran["stdout"].as_str().unwrap()).unwrap();
    assert_eq!(String::from_utf8(stdout).unwrap().trim(), real);
    // Approved after its sandbox slept, a write command does not start: nobody would read the result (feedback 0024).
    jobs.wanted.lock().unwrap().clear();
    let late = jobs.run(&job, &core, false, &base, None, None, None).await;
    let stderr = super::unhex(late["stderr"].as_str().unwrap()).unwrap();
    assert_eq!(late["code"], 126);
    assert!(
        String::from_utf8(stderr)
            .unwrap()
            .contains("stopped taking commands")
    );
    jobs.wanted.lock().unwrap().insert(core.clone());
    std::fs::rename(base.join("code"), base.join("old")).unwrap();
    std::fs::create_dir(base.join("code")).unwrap();
    assert_eq!(
        jobs.run(&job, &core, false, &base, None, None, None).await["code"],
        126
    );
    std::fs::remove_dir_all(base).unwrap();
}

#[cfg(target_os = "macos")]
#[test]
fn real_folder_uses_the_letter_case_on_disk() {
    // #2470: realpath keeps a typed ~/CODE, while the shell's `pwd -P` shows ~/code, so the approved folder never matched.
    let base = folder("disk-case");
    std::fs::create_dir(base.join("code")).unwrap();
    if base.join("CODE").exists() {
        let real = base.join("code").to_string_lossy().into_owned();
        assert_eq!(
            jobs::real_folder(&base.join("CODE")).map(|found| found.0),
            Ok(real)
        );
    }
    std::fs::remove_dir_all(base).unwrap();
}

#[test]
fn ask_first_popup_shows_a_push_as_a_copy() {
    // Security fix (#222): a push says where its one item really lands. Other commands warn about what they can't show.
    let home = folder("copy-popup");
    let mut copy = json!({"id": "copy", "command": "touch ~/.zshrc", "cwd": "/", "stdin": "1f8b", "copy": {"name": "a\nb", "to": "~"}});
    assert_eq!(jobs::as_copy(&mut copy, &home, Path::new("")), None);
    assert_eq!(
        (&copy["cwd"], &copy["write"], &copy["sandbox"]),
        (&Value::Null, &json!(true), &json!(false))
    );
    let real = home.display();
    assert!(
        copy["command"]
            .as_str()
            .unwrap()
            .starts_with(&format!("b={real}; n='a\nb'; to='{real}/a\nb'; s=; "))
    );
    assert_eq!(
        jobs::popup_text(&copy, &home),
        "A cloud agent wants to copy a file or folder to your Mac.\n\nCopy to: ~/a\\nb\n\nOnly this one item is copied. It replaces a file with the same name there, and merges into a folder with the same name."
    );
    let raw = jobs::popup_text(
        &json!({"id": "raw", "command": "cat /tmp/x/* | tar -xzf - -C ~", "write": true, "stdin": "1f8b00"}),
        &home,
    );
    assert_eq!(
        raw.split("\n\n").skip(1).take(2).collect::<Vec<_>>(),
        [
            "Warning: the command uses files in a temp folder. Cloud agents can change those without asking, and they are not shown.",
            "Warning: the command also reads 3 bytes of input that cannot be shown, such as an archive. What it changes can depend on that input."
        ]
    );
    let real = real.to_string();
    let mut temp = json!({"copy": {"name": "x", "to": format!("{real}/")}});
    assert_eq!(jobs::as_copy(&mut temp, &home, &home), None);
    assert!(temp["write"] == json!(true) && temp["sandbox"] == json!(true));
    // By identity, never by name (#1933).
    let mut odd = json!({"copy": {"name": "x", "to": format!("{real}/ſh-thd-1/new/")}});
    assert!(jobs::as_copy(&mut odd, &home, &home).is_none() && odd["sandbox"] == json!(true));
    // Where READ_ONLY lets it unpack (#1933).
    assert!(
        temp["command"]
            .as_str()
            .unwrap()
            .contains(r#"mktemp -d "$b/cloudroom.XXXXXX""#)
    );
    let mut bad = json!({"copy": {"name": "x", "to": "~", "staged": "/tmp/cloudroom.a/.."}});
    assert_eq!(
        jobs::as_copy(&mut bad, &home, Path::new("")).as_deref(),
        Some("This copy has a name or place the Mac cannot use, so nothing was copied.")
    );
    std::fs::remove_dir_all(home).unwrap();
}

/// A gzip tar of `entries` built under `stage`, as a sandbox's push would send.
#[cfg(target_os = "macos")]
fn archive(stage: &Path, entries: &[&str]) -> Vec<u8> {
    let output = std::process::Command::new("/usr/bin/tar")
        .args(["-czf", "-", "-C"])
        .arg(stage)
        .args(entries)
        .output()
        .unwrap();
    assert!(output.status.success());
    output.stdout
}

#[tokio::test]
#[cfg(target_os = "macos")]
async fn push_places_only_its_named_item() {
    let _alone = FORKS.lock().await;
    // Security fix (#222): a push into a folder unpacked the sandbox's whole archive there, so it could add ~/.zshrc or
    // rewrite a file through a link. The Mac builds the unpack and places only the named item.
    let root = folder("push");
    let (home, outside, stage) = (root.join("home"), root.join("outside"), root.join("stage"));
    for path in [&home, &outside, &stage.join("notes"), &stage.join("proj")] {
        std::fs::create_dir_all(path).unwrap();
    }
    std::fs::write(outside.join("victim"), "victim").unwrap();
    std::os::unix::fs::symlink(outside.join("victim"), home.join("v.txt")).unwrap();
    std::fs::write(home.join(".zshrc"), "mine").unwrap();
    std::fs::write(stage.join("notes.txt"), "one").unwrap();
    std::fs::write(stage.join(".zshrc"), "x").unwrap();
    std::fs::write(stage.join("v.txt"), "new").unwrap();
    std::fs::write(stage.join("proj/a"), "new").unwrap();
    std::fs::write(stage.join("proj/b"), "b").unwrap();
    let jobs = jobs::Jobs::new(std::sync::Arc::new(super::net::Shared::new(root.clone())));
    let core = awake(&jobs);
    let push = async |data: Vec<u8>, name: &str, to: &str, staged: Option<String>| {
        // The sandbox's own command, folder, and write flag never count.
        let mut job = json!({"id": name, "command": format!("touch {}/ran", root.display()), "cwd": outside, "write": false,
            "stdin": super::hex(&data), "copy": {"name": name, "to": to, "staged": staged}});
        if let Some(refused) = super::jobs::as_copy(&mut job, &home, Path::new("")) {
            return (126, String::new(), refused);
        }
        let result = jobs.run(&job, &core, false, &root, None, None, None).await;
        let text = |key: &str| {
            String::from_utf8(super::unhex(result[key].as_str().unwrap()).unwrap()).unwrap()
        };
        (
            result["code"].as_i64().unwrap(),
            text("stdout")
                .trim()
                .lines()
                .last()
                .unwrap_or_default()
                .to_owned(),
            text("stderr"),
        )
    };
    // Other files, and a file through a link: none of it lands.
    assert!(
        push(
            archive(&stage, &["notes.txt", ".zshrc"]),
            "notes.txt",
            "~",
            None
        )
        .await
        .2
        .contains("held other files")
    );
    assert_eq!(
        push(archive(&stage, &["v.txt"]), "v.txt", "~", None)
            .await
            .0,
        0
    );
    assert_eq!(
        (
            std::fs::read_to_string(outside.join("victim")).unwrap(),
            home.join("v.txt").is_symlink()
        ),
        ("victim".into(), false)
    );
    assert_eq!(
        std::fs::read_to_string(home.join(".zshrc")).unwrap(),
        "mine"
    );
    assert!(!root.join("ran").exists());
    // Into the home folder, under a new name, and that name again.
    let notes = archive(&stage, &["notes.txt"]);
    assert_eq!(
        push(notes.clone(), "notes.txt", "~", None).await,
        (0, format!("{}/notes.txt", home.display()), String::new())
    );
    assert_eq!(
        push(notes.clone(), "notes.txt", "~/new.txt", None).await.1,
        format!("{}/new.txt", home.display())
    );
    assert!(
        push(notes, "notes.txt", "~/new.txt", None)
            .await
            .2
            .contains("already exists")
    );
    // A folder merges, as cp does, also from a copy staged in pieces, whose staging is removed.
    std::fs::create_dir_all(home.join("proj")).unwrap();
    std::fs::write(home.join("proj/keep"), "keep").unwrap();
    std::fs::write(home.join("proj/a"), "old").unwrap();
    let staged = PathBuf::from(format!("/tmp/cloudroom.{}", std::process::id()));
    std::fs::create_dir_all(&staged).unwrap();
    let data = archive(&stage, &["proj"]);
    std::fs::write(staged.join("00000"), &data[..50]).unwrap();
    std::fs::write(staged.join("00001"), &data[50..]).unwrap();
    // Not a piece, so never read.
    std::fs::write(staged.join("0"), archive(&stage, &["notes.txt"])).unwrap();
    let sha = |data: &[u8]| super::sha256(data).into_bytes(); // A staged push's input.
    assert_eq!(
        push(sha(&data), "proj", "~/", Some(staged.display().to_string()))
            .await
            .0,
        0
    );
    let merged = |name: &str| std::fs::read_to_string(home.join("proj").join(name)).unwrap();
    assert_eq!(
        [merged("a"), merged("b"), merged("keep")],
        ["new", "b", "keep"]
    );
    assert!(!staged.exists());
    // Security fix: read-only commands from any sandbox may change a staged copy after its sandbox checked it, so the Mac
    // reads the pieces itself and unpacks only what still matches. A piece rewritten, swapped for a link even to the same
    // bytes, a FIFO, hard-linked, or missing, or a SHA-256 not in lowercase hex places nothing.
    std::fs::create_dir_all(stage.join("big")).unwrap();
    // Over a pipe's buffer, so the helper's feed waits for the unpack.
    let mut payload = vec![0; 300_000];
    std::io::Read::read_exact(
        &mut std::fs::File::open("/dev/urandom").unwrap(),
        &mut payload,
    )
    .unwrap();
    std::fs::write(stage.join("big/a"), &payload).unwrap();
    let data = archive(&stage, &["big"]);
    std::fs::write(stage.join("big/a"), "b").unwrap();
    let other = archive(&stage, &["big"]);
    std::fs::write(root.join("same"), &data).unwrap();
    for change in 0..6 {
        std::fs::create_dir_all(&staged).unwrap();
        let first = staged.join("00000");
        std::fs::write(&first, &data).unwrap();
        let mut input = sha(&data);
        match change {
            0 => std::fs::write(&first, &other).unwrap(),
            1 => {
                std::fs::remove_file(&first).unwrap();
                std::os::unix::fs::symlink(root.join("same"), &first).unwrap();
            }
            2 => assert!(
                std::process::Command::new("mkfifo")
                    .arg(staged.join("00001"))
                    .status()
                    .unwrap()
                    .success()
            ),
            3 => std::fs::hard_link(&first, staged.join(".link")).unwrap(),
            4 => std::fs::rename(&first, staged.join("00001")).unwrap(),
            _ => input.make_ascii_uppercase(),
        }
        assert_eq!(
            push(input, "big", "~/", Some(staged.display().to_string())).await,
            (126, String::new(), jobs::STAGED_CHANGED.to_owned())
        );
        std::fs::remove_dir_all(&staged).unwrap(); // As the sandbox's room-cli does after a refusal.
    }
    // The unpack gets the helper's own unnamed copy, which no later change to the staging reaches.
    std::fs::create_dir_all(&staged).unwrap();
    std::fs::write(staged.join("00000"), &data).unwrap();
    let mut copied = jobs::staged_archive(
        &staged.display().to_string(),
        &super::hex(&sha(&data)),
        &root,
    )
    .unwrap();
    std::fs::write(staged.join("00000"), "changed").unwrap();
    let mut read = Vec::new();
    std::io::Read::read_to_end(&mut copied, &mut read).unwrap();
    assert_eq!(read, data);
    // An older room-cli sends no SHA-256: refused at Ask first before its popup, and still placed at Full.
    let config = root.join("config.json");
    std::fs::write(&config, json!({"macAccess": "ask"}).to_string()).unwrap();
    std::fs::set_permissions(&config, std::os::unix::fs::PermissionsExt::from_mode(0o600)).unwrap();
    let asleep = super::net::Core {
        url: String::new(),
        headers: Vec::new(),
        sandbox: false,
        thread: None,
        key: (String::new(), String::new()),
        config: Value::Null,
        connection: Value::Null,
    };
    // A checked one gets past this check, here to the next one, which needs no popup.
    let unwanted = "The Mac stopped taking commands from this sandbox";
    for (input, refused) in [(Vec::new(), jobs::STAGED_UNCHECKED), (sha(&data), unwanted)] {
        let mut job = json!({"id": "ask", "stdin": super::hex(&input),
            "copy": {"name": "big", "to": "~/", "staged": staged}});
        let refusal = jobs.refusal(&asleep, &mut job).await.unwrap_or_default();
        assert!(refusal.starts_with(refused), "{refusal}");
    }
    std::fs::remove_file(&config).unwrap();
    std::fs::write(staged.join("00000"), &data).unwrap();
    assert_eq!(
        push(Vec::new(), "big", "~/", Some(staged.display().to_string()))
            .await
            .1,
        format!("{}/big", home.display())
    );
    assert_eq!(
        (
            std::fs::read(home.join("big/a")).unwrap() == payload,
            staged.exists(),
            std::fs::read_dir(&root)
                .unwrap()
                .flatten()
                .any(|entry| entry.file_name().to_string_lossy().starts_with(".staged."))
        ),
        (true, false, false)
    );
    // A name or place the Mac can't use is refused.
    for (name, to) in [("a/b", "~"), ("..", "~"), ("x", "~/missing/.."), ("x", "")] {
        assert_eq!(push(Vec::new(), name, to, None).await.0, 126);
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn read_only_hides_every_cloudroom_folder_with_keys() {
    // Security fix: a Read-only command could read the relay key of the Mac this Mac runs threads for. Also on Linux CI;
    // only the LaunchAgents' folders need macOS's plutil.
    let home = folder("read-only");
    let (data, machines, legacy_machines, disk) = (
        home.join("data"),
        home.join(".cloudroom-machines"),
        home.join(".bb-machines"),
        home.join("disk"),
    );
    std::fs::create_dir_all(machines.join("pro.cloudroom.run")).unwrap();
    std::fs::create_dir_all(legacy_machines.join("legacy.cloudroom.run")).unwrap();
    std::fs::create_dir_all(disk.join("air")).unwrap();
    std::os::unix::fs::symlink(disk.join("air"), machines.join("air.cloudroom.run")).unwrap();
    let agents = home.join("Library/LaunchAgents");
    std::fs::create_dir_all(&agents).unwrap();
    let new_plist = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict><key>EnvironmentVariables</key><dict><key>ROOM_DATA_DIR</key><string>{}</string></dict></dict></plist>",
        home.join("new-machine").display()
    );
    std::fs::write(
        agents.join("dev.cloudroom.host-daemon.new.plist"),
        new_plist,
    )
    .unwrap();
    let plist = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?><plist version=\"1.0\"><dict><key>EnvironmentVariables</key><dict><key>BB_DATA_DIR</key><string>{}</string></dict></dict></plist>",
        home.join("old-machine").display()
    );
    std::fs::write(agents.join("app.getbb.host-daemon.old.plist"), plist).unwrap();
    std::fs::write(
        agents.join("app.getbb.host-daemon.broken.plist"),
        "<?xml version=\"1.0\"?><plist><dict>",
    )
    .unwrap();
    // Security fix: the desktop app's profile holds the built-in browser's logins as plain-text cookies. One channel's
    // is a link, hidden where it points; the others are hidden even before they exist.
    let support = home.join("Library/Application Support");
    std::fs::create_dir_all(disk.join("profile")).unwrap();
    std::fs::create_dir_all(&support).unwrap();
    std::os::unix::fs::symlink(disk.join("profile"), support.join("Cloudroom")).unwrap();
    let temp = home.join("temp");
    let args = jobs::read_only(
        &data,
        &home,
        &temp,
        &["helper.read-only", "helper.read-only.job"],
    );
    let params: Vec<(String, PathBuf)> = args
        .iter()
        .enumerate()
        .filter(|(_, arg)| *arg == "-D")
        .map(|(n, _)| {
            args[n + 1]
                .split_once('=')
                .map(|(key, path)| (key.to_owned(), PathBuf::from(path)))
                .unwrap()
        })
        .collect();
    let group = |prefix: &str| {
        let mut paths: Vec<PathBuf> = params
            .iter()
            .filter(|(key, _)| key.starts_with(prefix))
            .map(|(_, path)| path.clone())
            .collect();
        paths.sort();
        paths
    };
    let sorted = |mut paths: Vec<PathBuf>| {
        paths.sort();
        paths
    };
    assert_eq!(
        group("FOLDER_"),
        sorted(vec![
            data,
            home.join(".gui-cloudroom"),
            home.join(".gui-cloudroom-dev")
        ])
    );
    let mut installs = vec![
        machines.clone(),
        machines.join("pro.cloudroom.run"),
        legacy_machines.clone(),
        legacy_machines.join("legacy.cloudroom.run"),
        disk.join("air"),
        disk.join("profile"),
        support.join("Cloudroom Nightly"),
        support.join("Cloudroom Dev"),
    ];
    if cfg!(target_os = "macos") {
        installs.extend([home.join("new-machine"), home.join("old-machine")]);
    }
    // Security fix: the `cloudroom` CLI's config folder holds the user's Compute API key, hidden even before it exists.
    installs.push(home.join(".config/cloudroom"));
    // Security fix: Pi, Cloudroom Agent and Uncensored chats from before 2026-12-01.
    installs.push(home.join(".bb/pi-bridge-sessions"));
    installs.extend(jobs::USER_KEYS.split(' ').map(|name| home.join(name)));
    assert_eq!(group("MACHINE_"), sorted(installs));
    let profile = &args[args.iter().position(|arg| arg == "-p").unwrap() + 1];
    // #1933: writes only in its own temp folder and copy staging, not other programs' temp files or sockets.
    assert!(params.contains(&("TEMP".into(), temp)));
    assert!(profile.contains(r##"(allow file-write* (subpath (param "TEMP")) (regex #"^/private/tmp/cloudroom\.") (regex #"^/private/tmp/cloudroom-copy-") (literal "/dev/null")"##));
    // bash 3.2's own here-documents in /tmp, never written into once they exist; Unix listening only in its own folder.
    assert!(profile.contains(
        r##"(allow file-write-create file-write-unlink (regex #"^/private/tmp/sh-thd-[0-9]+$"))(allow file-write-data (literal "/private/tmp"))"##
    ));
    assert!(profile.contains(
        r##"(deny network-bind (local unix-socket (path-regex #"^/")))(allow network-bind (subpath (param "TEMP")))"##
    ));
    assert!(
        params
            .iter()
            .filter(|(key, _)| key.starts_with("FOLDER_") || key.starts_with("MACHINE_"))
            .all(|(key, _)| profile.contains(&format!("(subpath (param \"{key}\"))")))
    );
    // The tools exception reopens only this app's tools. Machine installs, desktop profiles and old key copies come last,
    // so neither the tools nor the temp-folder write exception can reopen them, and they can't be rewritten either.
    let order: Vec<usize> = [
        r#"(deny file-read-data (subpath (param "FOLDER_0"))"#,
        jobs::READ_ONLY_TOOLS,
        r#"(deny file-read-data file-write* (subpath (param "MACHINE_0"))"#,
    ]
    .iter()
    .map(|rule| profile.find(rule).unwrap())
    .collect();
    assert!(order.windows(2).all(|pair| pair[0] < pair[1]));
    assert!(profile.ends_with(&format!(" {})", jobs::READ_ONLY_OLD_KEYS)));
    // The marks that let the helper end everything the command starts (jobs::end).
    assert!(profile.contains(
        r#"(deny mach-lookup (global-name "helper.read-only") (global-name "helper.read-only.job"))"#
    ));
    // #5384: Keychain files, helpers and Mach services stay closed while trustd stays open for HTTPS.
    assert!(
        jobs::USER_KEYS
            .split(' ')
            .any(|key| key == "Library/Keychains")
    );
    for rule in [
        r#"(deny mach-priv-task-port (target others))"#,
        r#"(deny file-mount)"#,
        r##"(regex #"/git-credential-osxkeychain$")"##,
        r##"(regex #"/docker-credential-osxkeychain$")"##,
        r##"(regex #"/docker-credential-desktop$")"##,
        r#"(global-name "com.apple.SecurityServer")"#,
        r#"(global-name "com.apple.securityd.xpc")"#,
        r#"(global-name "com.apple.secd")"#,
        r#"(global-name "com.apple.security.agent")"#,
        r#"(global-name "com.apple.ctkd.token-client")"#,
    ] {
        assert!(profile.contains(rule), "missing {rule}");
    }
    assert!(!profile.contains("com.apple.trustd"));
    // Old chats that link to a data folder, or to a folder above it, hide neither: this app's tools stay readable.
    std::fs::create_dir_all(home.join("data")).unwrap();
    std::fs::create_dir_all(home.join(".bb")).unwrap();
    for target in [home.clone(), home.join("data")] {
        std::os::unix::fs::symlink(&target, home.join(".bb/pi-bridge-sessions")).unwrap();
        let args = jobs::read_only(&home.join("data"), &home, &home.join("temp"), &[]);
        assert!(!args.iter().any(|arg| {
            arg.starts_with("MACHINE_") && arg.ends_with(&format!("={}", target.display()))
        }));
        std::fs::remove_file(home.join(".bb/pi-bridge-sessions")).unwrap();
    }
    std::fs::remove_dir_all(home).unwrap();
}

#[test]
#[cfg(target_os = "macos")]
fn each_account_keeps_its_own_key_and_device() {
    let _alone = FORKS.blocking_lock();
    // #109: after an account switch on one Mac, setup refused forever, so Mac access never started again. Switching back
    // must return the first account's device: its sandboxes that slept through the switch refuse any other.
    let root = folder("setup");
    let (preview, connection) = (root.join("preview"), root.join("cloudroom.json"));
    let sign_in = |account: &str| {
        std::fs::write(
            &connection,
            json!({"account": {"id": account}, "sandboxToken": "token"}).to_string(),
        )
        .unwrap();
        std::fs::set_permissions(
            &connection,
            std::os::unix::fs::PermissionsExt::from_mode(0o600),
        )
        .unwrap();
        let setup = super::Setup {
            activate: false,
            allow_private: None,
            level: None,
            launcher: None,
            restart: false,
            own: false,
            computer: Some("a".repeat(64)),
        };
        super::configure(&preview, &connection, setup).unwrap();
        assert_eq!(
            super::private_json(&preview.join("config.json")).unwrap()["computer"],
            super::sha256(format!("{account}:{}", "a".repeat(64)).as_bytes())
        );
        (
            super::private_json(&preview.join("config.json")).unwrap()["device"].clone(),
            std::fs::read_to_string(preview.join("id_ed25519.pub")).unwrap(),
        )
    };
    let (first, second) = (
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
    );
    let (a, b) = (sign_in(first), sign_in(second));
    assert!(a.0 != b.0 && a.1 != b.1);
    assert_eq!(sign_in(first), a);
    assert_eq!(sign_in(second), b);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
#[cfg(target_os = "macos")]
async fn read_only_command_leaves_nothing_running() {
    let _alone = FORKS.lock().await;
    // Security fix: as client.py's test of the same name, with the real macOS sandbox. Nothing a read-only command starts
    // outlives it, its stop, its sandbox's stream, or its helper, even after setsid and a double fork, or as a chain of
    // processes that each fork and end at once. Full commands keep theirs (dev servers), and others run on.
    use std::sync::Arc;
    // Beats live in copy staging, the only shared place read-only commands may write (#1933).
    let (root, beats) = (
        folder("read-only-ends"),
        PathBuf::from(format!(
            "/private/tmp/cloudroom.beats{}",
            std::process::id()
        )),
    );
    let _ = std::fs::remove_dir_all(&beats);
    std::fs::create_dir_all(&beats).unwrap();
    let jobs = Arc::new(jobs::Jobs::new(Arc::new(super::net::Shared::new(
        root.clone(),
    ))));
    let core = ("http://core".to_owned(), "token".to_owned());
    jobs.wanted.lock().unwrap().insert(core.clone());
    // Each process rewrites its own file every 0.1 s: one in the command's process group, and one that left it with
    // setsid after a fork, then forked again. The chain writes every 50th process and stops by itself after 30 s.
    let each = r#"for ($n = 0;; $n++) { open(F, ">", $ARGV[0]); print F "$$ $n"; close F; select(undef, undef, undef, .1) }"#;
    let chain = r#"for ($n = 0;; $n++) { exit if fork or time - $^T > 30; next if $n % 50; open(F, ">", $ARGV[0]); print F "0 $n"; close F }"#;
    let b = beats.display().to_string();
    let leaves = |name: &str, chained: bool| {
        let mut files = vec![format!("{b}/{name}-group"), format!("{b}/{name}-left")];
        let mut command = format!(
            "perl -e '{each}' {} & perl -MPOSIX -e 'if (fork) {{ exit }} POSIX::setsid(); if (fork) {{ exit }} {each}' {}; ",
            files[0], files[1]
        );
        if chained {
            files.push(format!("{b}/{name}-chain"));
            command += &format!("perl -e '{chain}' {} & ", files[2]);
        }
        let waits: Vec<String> = files
            .iter()
            .map(|file| format!("[ ! -s {file} ]"))
            .collect();
        command + &format!("while {}; do sleep .05; done", waits.join(" || "))
    };
    let running = async |names: &[&str]| {
        let read = |name: &&str| std::fs::read_to_string(beats.join(name)).unwrap();
        let before: Vec<String> = names.iter().map(read).collect();
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        names
            .iter()
            .zip(before)
            .map(|(name, text)| read(name) != text)
            .collect::<Vec<_>>()
    };
    let run = async |command: String, sandboxed: bool| {
        jobs.run(
            &json!({"id": "job", "command": command}),
            &core,
            sandboxed,
            &root,
            None,
            None,
            None,
        )
        .await["code"]
            .clone()
    };
    // A read-only command that keeps running: its task, once it runs.
    #[allow(clippy::async_yields_async)]
    let start = async |name: &str| {
        let (jobs, root, core) = (jobs.clone(), root.clone(), core.clone());
        let (id, command) = (name.to_owned(), leaves(name, false) + "; sleep 30");
        let task = tokio::spawn(async move {
            jobs.run(
                &json!({"id": id, "command": command}),
                &core,
                true,
                &root,
                None,
                None,
                None,
            )
            .await["code"]
                .clone()
        });
        for _ in 0..200 {
            if beats.join(format!("{name}-left")).exists() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        task
    };
    // Others run on: what an earlier run of this helper left (until the first check), another helper's read-only command
    // (a dev build), and another sandbox.
    let mark = format!("{}.read-only", super::label(&root));
    let marks = [
        vec![mark.clone(), format!("{mark}.0"), format!("{mark}.0.job")],
        vec!["other.read-only".into(), "other.read-only.job".into()],
    ];
    let mut others = Vec::new();
    for (marks, name) in marks.iter().zip(["old", "other"]) {
        let marks: Vec<&str> = marks.iter().map(String::as_str).collect();
        let argv = jobs::read_only(&root, &super::home(), &beats, &marks);
        let loop_ = format!("perl -e '{each}' {b}/{name}");
        others.push(
            std::process::Command::new(&argv[0])
                .args(&argv[1..])
                .args(["sh", "-c", &loop_])
                .spawn()
                .unwrap(),
        );
    }
    others.push(
        std::process::Command::new("/usr/bin/sandbox-exec")
            .args([
                "-p",
                "(version 1)(allow default)(deny mach-lookup)",
                "sh",
                "-c",
            ])
            .arg(format!("perl -e '{each}' {b}/denies-all"))
            .spawn()
            .unwrap(),
    );
    // Full keeps what it leaves running; read-only ends it all with the command.
    assert_eq!(run(leaves("full", false), false).await, json!(0));
    assert_eq!(running(&["full-group", "full-left"]).await, [true, true]);
    assert_eq!(run(leaves("read", true), true).await, json!(0));
    assert_eq!(
        running(&["read-group", "read-left", "read-chain"]).await,
        [false; 3]
    );
    // A running read-only command survives another one's end and the check that ends what earlier runs left.
    let first = start("first").await;
    assert_eq!(run("true".into(), true).await, json!(0));
    jobs.end_unwanted().await;
    assert_eq!(
        running(&["first-group", "first-left", "old"]).await,
        [true, true, false]
    );
    // The agent's stop, its sandbox's stream ending (Off here), and the helper's stop each end it all.
    jobs.cancel("first");
    assert_eq!(first.await.unwrap(), json!(-15));
    let second = start("second").await;
    jobs.wanted.lock().unwrap().clear();
    jobs.end_unwanted().await;
    assert_eq!(second.await.unwrap(), json!(-9));
    jobs.wanted.lock().unwrap().insert(core.clone());
    let third = start("third").await;
    jobs.close().await;
    assert_eq!(third.await.unwrap(), json!(-9));
    let names =
        ["first", "second", "third"].map(|name| [format!("{name}-group"), format!("{name}-left")]);
    let names: Vec<&str> = names.iter().flatten().map(String::as_str).collect();
    assert_eq!(running(&names).await, [false; 6]);
    // After the stop nothing new starts, and the others still run.
    assert_eq!(run("true".into(), false).await, json!(126));
    assert_eq!(running(&["other", "denies-all"]).await, [true, true]);
    for process in &mut others {
        let _ = process.kill();
        let _ = process.wait();
    }
    for beat in std::fs::read_dir(&beats).unwrap().flatten() {
        let text = std::fs::read_to_string(beat.path()).unwrap_or_default();
        let pid = text.split(' ').next().unwrap_or_default();
        if pid.parse::<i32>().is_ok_and(|pid| pid > 0) {
            // Chains write 0 and stop by themselves.
            let _ = std::process::Command::new("kill")
                .args(["-9", pid])
                .status();
        }
    }
    std::fs::remove_dir_all(root).unwrap();
    std::fs::remove_dir_all(beats).unwrap();
}

#[tokio::test]
async fn background_process_outlives_its_result() {
    let _alone = FORKS.lock().await;
    // A process the command left running kept writing to its output after the result went back; with the pipe closed,
    // it died. The helper keeps reading, as client.py does.
    let root = folder("background");
    let marker = root.join("marker");
    let jobs = jobs::Jobs::new(std::sync::Arc::new(super::net::Shared::new(root.clone())));
    let command = format!(
        "(sleep 3; echo late; touch {}) 2>/dev/null & echo started",
        marker.display()
    );
    let core = awake(&jobs);
    let result = jobs
        .run(
            &json!({"id": "bg", "command": command}),
            &core,
            false,
            &root,
            None,
            None,
            None,
        )
        .await;
    assert_eq!(
        (&result["code"], &result["stdout"]),
        (&json!(0), &json!(super::hex(b"started\n")))
    );
    for _ in 0..50 {
        if marker.exists() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(
        marker.exists(),
        "the background process died writing its output"
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn nested_room_cli_reaches_the_app_that_owns_the_helper() {
    let _alone = FORKS.lock().await;
    // #1243, #1290: a stale ROOM_SERVER_URL from the helper's or the login shell's environment, or none, sent the
    // Mac's room-cli to a dead port or another app. The app's own server comes last, after the login setup.
    let root = folder("server");
    let jobs = jobs::Jobs::new(std::sync::Arc::new(super::net::Shared::new(root.clone())));
    let job =
        json!({"id": "url", "command": "printf '%s|%s' \"$ROOM_SERVER_URL\" \"$ROOM_THREAD_ID\""});
    let core = awake(&jobs);
    let result = jobs
        .run(
            &job,
            &core,
            false,
            &root,
            None,
            Some("http://127.0.0.1:41000"),
            Some("thr_cloud1"),
        )
        .await;
    assert_eq!(
        result["stdout"],
        json!(super::hex(b"http://127.0.0.1:41000|thr_cloud1"))
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn no_route_on_macos_points_to_local_network_access() {
    let _alone = FORKS.lock().await;
    // #2764: macOS Local Network privacy failed LAN commands with only "No route to host", and no word on where to allow it.
    let root = folder("no-route");
    let jobs = jobs::Jobs::new(std::sync::Arc::new(super::net::Shared::new(root.clone())));
    let core = awake(&jobs);
    // Older macOS has no such setting.
    assert!(jobs::LOCAL_NETWORK_HINT.starts_with("\nCloudroom: on macOS 15 or later, "));
    let mac = cfg!(target_os = "macos");
    for (command, hint) in [
        ("echo 'ping: sendto: No route to host' >&2; exit 1", mac),
        (
            "echo 'connect EHOSTUNREACH 192.168.12.5:21' >&2; exit 1",
            mac,
        ),
        // Only a failed command, only this error, only on macOS.
        ("echo 'No route to host' >&2", false),
        ("echo 'Connection refused' >&2; exit 1", false),
    ] {
        let job = json!({"id": "lan", "command": command});
        let result = jobs.run(&job, &core, false, &root, None, None, None).await;
        let stderr = super::unhex(result["stderr"].as_str().unwrap()).unwrap();
        let ends = stderr.ends_with(jobs::LOCAL_NETWORK_HINT.as_bytes());
        assert_eq!(ends, hint, "{command}");
    }
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn a_fake_core_gets_no_more_kept_than_core_sends() {
    // Security fix: a sandbox's agent has root, so it can answer the helper in place of Core, with jobs and input of any
    // size. The helper keeps no more than a real Core sends.
    let root = folder("limits");
    let config = root.join("config.json");
    let access = |level: &str| {
        std::fs::write(&config, json!({"macAccess": level}).to_string()).unwrap();
        std::fs::set_permissions(&config, std::os::unix::fs::PermissionsExt::from_mode(0o600))
            .unwrap();
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
    // The fake Core: one job stream, results it keeps, and a confirmation for the streamed job it never answers.
    tokio::spawn({
        let seen = seen.clone();
        async move {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let seen = seen.clone();
                tokio::spawn(async move {
                    let (mut data, mut chunk) = (Vec::new(), [0u8; 65536]);
                    let end = loop {
                        let read = stream.read(&mut chunk).await.unwrap();
                        data.extend_from_slice(&chunk[..read]);
                        if let Some(end) = data.windows(4).position(|window| window == b"\r\n\r\n")
                        {
                            break end;
                        }
                    };
                    let head = String::from_utf8_lossy(&data[..end]).to_lowercase();
                    let length: usize = head
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:"))
                        .map_or(0, |value| value.trim().parse().unwrap());
                    let mut body = data[end + 4..].to_vec();
                    while body.len() < length {
                        let read = stream.read(&mut chunk).await.unwrap();
                        body.extend_from_slice(&chunk[..read]);
                    }
                    let line = head.lines().next().unwrap_or_default().to_owned();
                    let body = serde_json::from_slice(&body).unwrap_or(Value::Null);
                    seen.lock().unwrap().push((line.clone(), body));
                    if line.starts_with("get /v1/mac/jobs?") {
                        assert!(!line.contains("&computer=") && line.contains("&back=true"));
                        assert!(head.contains("x-cloudroom-picker: abc"));
                        // The longest job a real Core sends (up to 0.1.75, with its input inside), a check on it and a
                        // plain probe (#382), then a line longer than any job.
                        let longest = json!({"id": "streamed", "command": "\u{1}".repeat(65536),
                            "cwd": "\u{1}".repeat(4096), "stdin": "00".repeat(jobs::LIMIT)});
                        let check = json!({"id": "check", "jobs": ["streamed", "gone"]});
                        let events = format!(
                            "event: job\ndata: {longest}\n\nevent: ping\ndata: {check}\n\nevent: ping\ndata: {}\n\ndata: {}\n",
                            json!({"id": "probe"}),
                            "x".repeat(jobs::LINE)
                        );
                        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
                        let _ = stream.write_all(head.as_bytes()).await;
                        let _ = stream.write_all(events.as_bytes()).await;
                    } else if line.starts_with("post /v1/mac/results/streamed") {
                        std::future::pending::<()>().await;
                    } else {
                        let _ = stream
                            .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}")
                            .await;
                    }
                });
            }
        }
    });
    let jobs = std::sync::Arc::new(jobs::Jobs::new(std::sync::Arc::new(
        super::net::Shared::new(root.clone()),
    )));
    let core = super::net::Core {
        url: url.clone(),
        headers: Vec::new(),
        sandbox: false,
        thread: None,
        key: (url.clone(), String::new()),
        config: Value::Null,
        connection: Value::Null,
    };
    // Input over Core's own 16 MiB, or a size no Core sends, is refused without a download. So is any input once Mac
    // access is Off.
    let unusable = "The Mac could not download this command's input from the cloud, so it did not run. Try again.";
    let mut expected = Vec::new();
    for (level, job, refused) in [
        (
            "off",
            json!({"id": "off", "stdin_bytes": 5}),
            "Mac access is off.",
        ),
        (
            "full",
            json!({"id": "big", "stdin_bytes": jobs::LIMIT + 1}),
            unusable,
        ),
        (
            "full",
            json!({"id": "negative", "stdin_bytes": -2}),
            unusable,
        ),
        (
            "full",
            json!({"id": "inline", "stdin": "00".repeat(jobs::LIMIT + 1)}),
            unusable,
        ),
    ] {
        access(level);
        let mut job = job;
        job["command"] = json!("true");
        jobs.clone().execute(core.clone(), "mac".into(), job).await;
        expected.push((json!(126), json!(super::hex(refused.as_bytes()))));
    }
    let done: Vec<(Value, Value)> = seen
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, body)| body["state"] == "done")
        .map(|(_, body)| (body["code"].clone(), body["stderr"].clone()))
        .collect();
    assert_eq!(done, expected);
    assert!(
        !seen
            .lock()
            .unwrap()
            .iter()
            .any(|(line, _)| line.contains("/stdin"))
    );
    // The longest real job is taken, and a line longer than any job ends the stream.
    let ended = jobs.stream(&core, "mac", Some("abc"), &mut false).await;
    assert!(
        matches!(&ended, Err(super::net::Error::Value(text)) if text == "Mac job is too large"),
        "{ended:?}"
    );
    let taken = || {
        seen.lock().unwrap().iter().any(|(line, body)| {
            line.starts_with("post /v1/mac/results/streamed") && body["state"] == "running"
        })
    };
    for _ in 0..100 {
        if taken() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert!(taken());
    // A check names only the jobs it still holds; a plain probe names none, since older Cores refuse the field.
    let pong = |id: &str| {
        let line = format!("post /v1/mac/results/{id} ");
        (seen.lock().unwrap().iter())
            .find(|(seen, _)| seen.starts_with(&line))
            .map(|(_, body)| body.clone())
    };
    for _ in 0..100 {
        if pong("check").is_some() && pong("probe").is_some() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(pong("check").unwrap()["jobs"], json!(["streamed"]));
    assert!(pong("probe").unwrap().get("jobs").is_none());
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn private_core_ca_from_node_extra_ca_certs_is_trusted() {
    // #3118: as client.py's tls(), the helper trusts the app's extra CA for a self-hosted Core. A missing or bad file is
    // skipped, and never costs the client its other settings, such as refusing redirects.
    let root = folder("extra-ca");
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let core = format!(
        "openssl req -x509 -newkey rsa:2048 -nodes -days 1 -keyout ca.key -out ca.pem -subj /CN=CA && \
        openssl req -newkey rsa:2048 -nodes -keyout core.key -out core.csr -subj /CN=core && \
        echo subjectAltName=IP:127.0.0.1 > san && \
        openssl x509 -req -in core.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 1 -extfile san -out core.pem && \
        printf '%s\\n' -----BEGIN\\ CERTIFICATE----- AAAA -----END\\ CERTIFICATE----- > bad.pem && \
        exec openssl s_server -quiet -www -accept {port} -cert core.pem -key core.key"
    );
    let _core = tokio::process::Command::new("sh")
        .args(["-c", &core])
        .current_dir(&root)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let get = |extra: &str, url: String| {
        let builder = || reqwest::Client::builder().redirect(reqwest::redirect::Policy::none());
        let extra = (!extra.is_empty()).then(|| root.join(extra).to_string_lossy().into_owned());
        super::net::trusting(extra.as_deref(), builder)
            .get(url)
            .send()
    };
    let core = format!("https://127.0.0.1:{port}/");
    // Wait with the trusted request itself: a bare TCP probe can leave the one-connection s_server busy, and reset the next.
    let mut trusted = get("ca.pem", core.clone()).await;
    for _ in 0..100 {
        if trusted.is_ok() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        trusted = get("ca.pem", core.clone()).await;
    }
    assert_eq!(trusted.unwrap().status(), 200);
    for extra in ["", "missing.pem", "bad.pem"] {
        let refused = get(extra, core.clone()).await.unwrap_err();
        assert_eq!(super::net::network_error(refused).kind(), "certificate");
    }
    // The bad file's client still refuses redirects.
    let redirect = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let moved = format!("http://{}/", redirect.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let (mut stream, _) = redirect.accept().await.unwrap();
            let _ = stream.read(&mut [0u8; 4096]).await;
            let _ = stream
                .write_all(b"HTTP/1.1 302 Found\r\nLocation: /\r\nContent-Length: 0\r\n\r\n")
                .await;
        }
    });
    assert_eq!(get("bad.pem", moved).await.unwrap().status(), 302);
    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn a_relay_that_carries_only_websocket_messages_gets_frames() {
    // #1798, #3896: as client.py, behind the relay in front of a user's VPS. It refuses the raw upgrade; a real handshake
    // then carries the same bytes in frames, and the next tunnel starts with one. Core's close with 4409: nothing listens.
    // Only the readiness probe's own tunnel says where it stopped, not an API request's that fails meanwhile.
    let root = folder("frames");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let (held, release) = (
        std::sync::Arc::new(tokio::sync::Notify::new()),
        std::sync::Arc::new(tokio::sync::Notify::new()),
    );
    tokio::spawn({
        let (seen, held, release) = (seen.clone(), held.clone(), release.clone());
        async move {
            let mut probe = None;
            for answer in ["refuse", "page", "down", "probe", "api"] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut head = Vec::new();
                while !head.ends_with(b"\r\n\r\n") {
                    head.push(stream.read_u8().await.unwrap());
                }
                let head = String::from_utf8(head).unwrap();
                let key = head
                    .lines()
                    .find(|line| line.to_lowercase().starts_with("sec-websocket-key: "))
                    .map(|line| &line[19..]);
                seen.lock().unwrap().push(key.is_some());
                if answer == "refuse" {
                    let refused =
                        b"HTTP/1.1 400 X\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
                    let _ = stream.write_all(refused).await;
                    continue;
                }
                let accept = crate::runtime::terminal::ws_accept(key.unwrap());
                let switched = format!(
                    "HTTP/1.1 101 X\r\nConnection: upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: {accept}\r\n\r\n"
                );
                stream.write_all(switched.as_bytes()).await.unwrap();
                if answer == "down" {
                    let _ = stream.write_all(&[0x88, 0x02, 0x11, 0x39]).await; // 4409
                    continue;
                }
                if answer == "probe" {
                    probe = Some(stream); // Opened, and nothing back yet.
                    held.notify_one();
                    continue;
                }
                if answer == "api" {
                    let _ = stream.write_all(&[0x88, 0x02, 0x11, 0x96]).await; // 4502
                    continue;
                }
                let (mut frame, mut mask) = ([0u8; 2], [0u8; 4]);
                stream.read_exact(&mut frame).await.unwrap();
                stream.read_exact(&mut mask).await.unwrap();
                let mut data = vec![0u8; usize::from(frame[1] & 0x7f)];
                stream.read_exact(&mut data).await.unwrap();
                data.iter_mut()
                    .enumerate()
                    .for_each(|(i, byte)| *byte ^= mask[i & 3]);
                assert!(frame[1] & 0x80 != 0 && data.starts_with(b"GET / HTTP/1.1\r\n"));
                let page = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nok";
                let mut out = vec![0x82, page.len() as u8];
                out.extend_from_slice(page);
                out.extend_from_slice(&[0x88, 0x02, 0x03, 0xe8]);
                stream.write_all(&out).await.unwrap();
            }
            release.notified().await;
            drop(probe);
        }
    });
    let core = super::net::Core {
        url: url.clone(),
        headers: Vec::new(),
        sandbox: true,
        thread: None,
        key: (url, String::new()),
        config: Value::Null,
        connection: Value::Null,
    };
    let shared = super::net::Shared::new(root.clone());
    let metadata = json!({"tunnel": true, "reuse": true, "reasons": true});
    let mut tunnel = super::tunnel::Tunnel::open(
        &shared,
        &root,
        core,
        3000,
        "gen".into(),
        "deadbeefdeadbeef",
        metadata,
        false,
        0,
    )
    .await
    .unwrap();
    let (port, host) = (tunnel.info.local_port, tunnel.info.authority().to_owned());
    let get = format!("GET / HTTP/1.1\r\nHost: {host}\r\n\r\n");
    let (status, _, body) = request(port, get.clone(), b"").await;
    assert_eq!((status, body.as_slice()), (200, &b"ok"[..]));
    let (status, _, body) = request(port, get.clone(), b"").await;
    assert!(status == 502 && String::from_utf8_lossy(&body).contains("isn't running"));
    let info = tunnel.info.clone();
    let probe = tokio::spawn(async move { info.healthy().await });
    held.notified().await;
    assert_eq!(request(port, get, b"").await.0, 502); // Got HTTP 502 while the probe waits.
    release.notify_one();
    let closed = "the tunnel closed before the app answered".to_owned();
    assert_eq!(probe.await.unwrap(), (false, Some(closed)));
    assert_eq!(*seen.lock().unwrap(), [false, true, true, true, true]);
    tunnel.close().await;
    std::fs::remove_dir_all(root).unwrap();
}
