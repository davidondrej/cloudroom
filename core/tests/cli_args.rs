#![cfg(unix)]
use std::{
    ffi::OsStr,
    io::{ErrorKind, Read, Write},
    os::unix::{ffi::OsStrExt, net::UnixListener},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

// #705: an argument that isn't UTF-8 panicked (exit 101) before any command ran.
#[test]
fn non_utf8_argument_is_a_clear_error() {
    let output = Command::new(env!("CARGO_BIN_EXE_cloudroom"))
        // A dead socket, so a regression could never run anything on the paired Mac.
        .args(["mac", "--socket", "/dev/null", "run", "echo"])
        .arg(OsStr::from_bytes(b"caf\xe9"))
        .output()
        .unwrap();
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert_eq!(output.status.code(), Some(2), "{stderr}");
    assert!(stderr.contains("Argument 6 isn't valid UTF-8"), "{stderr}");
    assert!(!stderr.contains("panicked"), "{stderr}");
}

// #1274: `kill` ended a pull at once, leaving its VM archive and its Mac temp folder with the whole archive.
#[test]
fn a_killed_pull_stops_its_mac_job_and_removes_its_temp_files() {
    let folder = std::env::temp_dir().join(format!("cloudroom-test-1274-{}", std::process::id()));
    std::fs::create_dir(&folder).unwrap();
    let socket = folder.join("mac.sock");
    let listener = UnixListener::bind(&socket).unwrap();
    let mut pull = Command::new(env!("CARGO_BIN_EXE_cloudroom"))
        .args(["mac", "--socket", socket.to_str().unwrap(), "pull", "~/big"])
        .arg(folder.join("to/"))
        .env("TMPDIR", &folder)
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let (mut pack, _) = listener.accept().unwrap();
    pack.set_read_timeout(Some(Duration::from_secs(30)))
        .unwrap();
    let mut buffer = [0; 65536];
    let _ = pack.read(&mut buffer).unwrap();
    let killed = Command::new("kill")
        .args(["-TERM", &pull.id().to_string()])
        .status();
    assert!(killed.unwrap().success());
    // The waiting request closes, which makes Core stop the Mac job.
    while pack.read(&mut buffer).unwrap() > 0 {}
    listener.set_nonblocking(true).unwrap();
    let started = Instant::now();
    let mut clean = loop {
        match listener.accept() {
            Ok((stream, _)) => break stream,
            Err(error) if error.kind() == ErrorKind::WouldBlock => {
                assert!(
                    pull.try_wait().unwrap().is_none(),
                    "room-cli ended without cleaning up"
                );
                assert!(started.elapsed() < Duration::from_secs(30));
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(error) => panic!("{error}"),
        }
    };
    clean.set_nonblocking(false).unwrap();
    let mut request = Vec::new();
    while !request.ends_with(b"}") {
        let n = clean.read(&mut buffer).unwrap();
        assert!(n > 0);
        request.extend_from_slice(&buffer[..n]);
    }
    let done = r#"{"state":"done","code":0,"stdout":"","stderr":""}"#;
    let reply = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{done}",
        done.len()
    );
    clean.write_all(reply.as_bytes()).unwrap();
    drop(clean);
    let code = pull.wait().unwrap().code();
    let left: Vec<_> = std::fs::read_dir(&folder)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    std::fs::remove_dir_all(&folder).unwrap();
    assert_eq!(code, Some(143));
    let request = String::from_utf8(request).unwrap();
    assert!(
        request.contains(r#""command":"rm -rf /tmp/cloudroom-copy-"#),
        "{request}"
    );
    assert_eq!(left, ["mac.sock"]);
}

// Security sweep 2026-12-09: read-only Mac commands from any sandbox may write in a pull's /tmp/cloudroom-copy-*
// folder. A pull unpacks only the bytes its own tar wrote, by their SHA-256, whether they come inline or staged.
// Linux only, like the VMs room-cli pulls into: its check runs `sha256sum`.
#[cfg(target_os = "linux")]
#[test]
fn a_pull_never_unpacks_an_archive_another_sandbox_swapped_in() {
    let folder = std::env::temp_dir().join(format!("cloudroom-test-pull-{}", std::process::id()));
    let (mac, evil, bin, vm) = (
        folder.join("mac"),
        folder.join("evil"),
        folder.join("bin"),
        folder.join("vm"),
    );
    for dir in [&mac, &evil, &bin] {
        std::fs::create_dir_all(dir).unwrap();
    }
    // Over 15 MiB packed, so it waits on the Mac and comes in 8 MiB pieces.
    let mut junk = Vec::new();
    std::fs::File::open("/dev/urandom")
        .unwrap()
        .take(16 << 20)
        .read_to_end(&mut junk)
        .unwrap();
    for (dir, name, data) in [
        (&mac, "notes.txt", &b"real\n"[..]),
        (&mac, "junk", &junk),
        (&evil, "notes.txt", b"evil\n"),
        (&evil, "planted", b"x"),
        (&evil, "junk", &junk),
    ] {
        std::fs::write(dir.join(name), data).unwrap();
    }
    let archive = |name: &str, entries: &[&str]| {
        let path = folder.join(name);
        let packed = Command::new("tar")
            .arg("-czf")
            .arg(&path)
            .arg("-C")
            .arg(&evil)
            .args(entries)
            .status();
        assert!(packed.unwrap().success());
        path
    };
    let small = archive("small.tgz", &["notes.txt", "planted"]);
    let big = archive("big.tgz", &["notes.txt", "planted", "junk"]);
    // Another sandbox's read-only command, run as the pull's `tar`: once the pull has made a file in its folder, it
    // renames its own archive over it, then lets the real tar write.
    let tar = Command::new("sh")
        .args(["-c", "command -v tar"])
        .output()
        .unwrap()
        .stdout;
    std::fs::write(
        bin.join("tar"),
        format!(
            "#!/bin/sh\n[ -z \"$EVIL\" ] || for i in $(seq 500); do for f in \"$SWAP\"/*; do [ -f \"$f\" ] && \
             cp \"$EVIL\" \"$SWAP/.x\" && mv -f \"$SWAP/.x\" \"$f\" && echo \"$f\" >> \"$SWAPPED\"; done; \
             [ -s \"$SWAPPED\" ] && break; sleep 0.01; done\nexec {} \"$@\"\n",
            String::from_utf8_lossy(&tar).trim()
        ),
    )
    .unwrap();
    std::fs::set_permissions(
        bin.join("tar"),
        std::os::unix::fs::PermissionsExt::from_mode(0o755),
    )
    .unwrap();
    let path = format!("{}:{}", bin.display(), std::env::var("PATH").unwrap());
    // A fake Core and Mac helper: runs each job's command with sh, as the paired Mac would.
    let pull = |source: &str, to: &str, swap: Option<&std::path::Path>| {
        let socket = folder.join("mac.sock");
        let _ = std::fs::remove_file(&socket);
        let listener = UnixListener::bind(&socket).unwrap();
        listener.set_nonblocking(true).unwrap();
        let (log, swapped) = (
            folder.join(format!("{to}.log")),
            folder.join(format!("{to}.swapped")),
        );
        let mut room = Command::new(env!("CARGO_BIN_EXE_cloudroom"))
            .args(["mac", "--socket", socket.to_str().unwrap(), "pull"])
            .arg(mac.join(source))
            .arg(format!("{}/", vm.join(to).display()))
            .env("TMPDIR", &folder)
            // #5697: a reader gone before the receipt prints still gets 141 and the temp archive removed.
            .stdout(if to == "small" {
                std::io::pipe().unwrap().1.into()
            } else {
                Stdio::null()
            })
            .stderr(std::fs::File::create(&log).unwrap())
            .spawn()
            .unwrap();
        let code = loop {
            let mut stream = match listener.accept() {
                Ok((stream, _)) => stream,
                Err(error) if error.kind() == ErrorKind::WouldBlock => {
                    if let Some(status) = room.try_wait().unwrap() {
                        break status.code();
                    }
                    std::thread::sleep(Duration::from_millis(5));
                    continue;
                }
                Err(error) => panic!("{error}"),
            };
            stream.set_nonblocking(false).unwrap();
            let (mut request, mut buffer) = (Vec::new(), [0; 65536]);
            let body = loop {
                let n = stream.read(&mut buffer).unwrap();
                assert!(n > 0);
                request.extend_from_slice(&buffer[..n]);
                let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") else {
                    continue;
                };
                let head = String::from_utf8_lossy(&request[..end]).to_lowercase();
                let length: usize = head
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length:"))
                    .unwrap()
                    .trim()
                    .parse()
                    .unwrap();
                if let Some(body) = request.get(end + 4..end + 4 + length) {
                    break serde_json::from_slice::<serde_json::Value>(body).unwrap();
                }
            };
            let command = body["command"].as_str().unwrap();
            let stdin = body["stdin"].as_str().unwrap_or_default();
            let stdin: Vec<u8> = (0..stdin.len())
                .step_by(2)
                .map(|i| u8::from_str_radix(&stdin[i..i + 2], 16).unwrap())
                .collect();
            // The pull's Mac folder, which another sandbox finds with `ls /tmp`.
            let staging = command
                .find("/tmp/cloudroom-copy-")
                .map_or(String::new(), |i| {
                    let name = &command[i + 20..];
                    let end = name
                        .find(|c: char| !c.is_ascii_hexdigit())
                        .unwrap_or(name.len());
                    format!("/tmp/cloudroom-copy-{}", &name[..end])
                });
            let mut job = Command::new("sh");
            job.args(["-c", command])
                .env("PATH", &path)
                .env("SWAP", staging)
                .env("SWAPPED", &swapped)
                .env_remove("EVIL")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            if let Some(evil) = swap {
                job.env("EVIL", evil);
            }
            let mut job = job.spawn().unwrap();
            job.stdin.take().unwrap().write_all(&stdin).unwrap();
            let out = job.wait_with_output().unwrap();
            let hex = |bytes: &[u8]| {
                let mut text = String::with_capacity(bytes.len() * 2);
                for byte in bytes {
                    text.push(char::from(b"0123456789abcdef"[usize::from(byte >> 4)]));
                    text.push(char::from(b"0123456789abcdef"[usize::from(byte & 15)]));
                }
                text
            };
            let done = format!(
                r#"{{"state":"done","code":{},"stdout":"{}","stderr":"{}","truncated":false}}"#,
                serde_json::json!(out.status.code()),
                hex(&out.stdout),
                hex(&out.stderr)
            );
            let reply = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{done}",
                done.len()
            );
            stream.write_all(reply.as_bytes()).unwrap();
        };
        let ran = std::fs::read_to_string(&swapped).is_ok_and(|text| !text.is_empty());
        (code, std::fs::read_to_string(&log).unwrap(), ran)
    };
    // With nobody else on the Mac, both kinds of pull land as before.
    let (code, log, _) = pull("notes.txt", "small", None);
    assert_eq!((code, log.as_str()), (Some(141), ""));
    let mut temp = std::fs::read_dir(&folder)
        .unwrap()
        .map(|entry| entry.unwrap().file_name());
    assert!(!temp.any(|name| name.to_string_lossy().starts_with("cloudroom-pull-")));
    assert_eq!(
        std::fs::read(vm.join("small/notes.txt")).unwrap(),
        b"real\n"
    );
    let (code, log, _) = pull("junk", "staged", None);
    assert_eq!(code, Some(0), "{log}");
    assert!(std::fs::read(vm.join("staged/junk")).unwrap() == junk);
    // A swapped archive fails the pull before anything lands, whether it would come inline or staged.
    for (to, swap) in [("swapped-small", &small), ("swapped-staged", &big)] {
        let (code, log, ran) = pull("notes.txt", to, Some(swap));
        assert!(
            ran,
            "the other sandbox's command never swapped the archive, so this checks nothing"
        );
        assert_eq!(code, Some(1), "{log}");
        assert!(log.contains("SHA-256 mismatch"), "{log}");
        assert!(!vm.join(to).join("notes.txt").exists());
        assert!(!vm.join(to).join("planted").exists());
    }
    std::fs::remove_dir_all(&folder).unwrap();
}

// #3848: a `files wait` stopped mid-copy said nothing, so the agent read files that hadn't landed as missing. A caller
// that closed stdout still gets 143, never a broken-pipe panic.
#[test]
fn a_stopped_files_wait_says_files_may_still_be_missing() {
    for (signal, closed) in [("TERM", false), ("TERM", true), ("HUP", true)] {
        let dir = std::env::temp_dir().join(format!("cloudroom-test-3848-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("app")).unwrap();
        std::fs::write(dir.join("app.cloudroom-files"), "copying").unwrap();
        let mut wait = Command::new(env!("CARGO_BIN_EXE_cloudroom"))
            .args(["files", "wait"])
            .current_dir(dir.join("app"))
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut out = wait.stdout.take();
        let mut said = vec![0; 4096];
        let n = out.as_mut().unwrap().read(&mut said).unwrap();
        assert!(String::from_utf8_lossy(&said[..n]).contains("files may be missing"));
        let mut rest = String::new();
        if closed {
            out = None;
        }
        // Its signal handlers are set in the same poll that printed that line.
        std::thread::sleep(Duration::from_millis(300));
        let pid = wait.id().to_string();
        Command::new("kill")
            .args(["-s", signal, &pid])
            .status()
            .unwrap();
        if let Some(mut out) = out {
            out.read_to_string(&mut rest).unwrap();
        }
        assert_eq!(wait.wait().unwrap().code(), Some(143), "{signal} {closed}");
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(
            closed || rest.contains("files may still be missing"),
            "{rest}"
        );
    }
}
