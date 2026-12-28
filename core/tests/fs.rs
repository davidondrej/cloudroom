//! `cloudroom fs` reads with a root, as file previews send them: they run outside every sandbox, in a folder an agent
//! can write (docs/scopes/security.md). Only Unix: the app runs `cloudroom fs` there only.
#![cfg(unix)]
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::symlink,
    process::{Command, Stdio},
};

fn run(command: &str, request: &Value) -> Value {
    let mut child = Command::new(env!("CARGO_BIN_EXE_cloudroom"))
        .args(["fs", command])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(request.to_string().as_bytes())
        .unwrap();
    serde_json::from_slice(&child.wait_with_output().unwrap().stdout).unwrap()
}

fn refusal(reply: &Value) -> &str {
    reply["error"]["message"].as_str().unwrap_or("no refusal")
}

#[test]
fn rooted_reads_open_only_one_named_file_with_no_link_in_its_path() {
    let base = std::env::temp_dir().join(format!("cloudroom-fs-{}", std::process::id()));
    let _ = fs::remove_dir_all(&base);
    fs::create_dir_all(&base).unwrap();
    let base = fs::canonicalize(&base).unwrap();
    let root = base.join("real/proj");
    fs::create_dir_all(root.join("sub")).unwrap();
    fs::write(root.join("page.html"), "page").unwrap();
    fs::write(root.join("sub/inner.html"), "inner").unwrap();
    symlink("sub/inner.html", root.join("link.html")).unwrap();
    fs::write(base.join("auth.json"), "SECRET").unwrap();
    fs::hard_link(base.join("auth.json"), root.join("hard.html")).unwrap();
    symlink(base.join("auth.json"), root.join("out.html")).unwrap();
    let root_path = root.to_str().unwrap();
    let read = |name: &str| {
        run(
            "read",
            &json!({"path": root.join(name), "rootPath": root_path, "pinnedRoot": true}),
        )
    };

    assert_eq!(read("page.html")["content"], "page");
    // A link that stays inside the root still works.
    assert_eq!(read("link.html")["content"], "inner");
    assert!(refusal(&read("hard.html")).contains("more than one name"));
    assert!(refusal(&read("out.html")).contains("escapes read root"));
    let relative = run(
        "read-relative",
        &json!({"rootPath": root_path, "path": "hard.html"}),
    );
    assert!(refusal(&relative).contains("more than one name"));
    let metadata = run(
        "metadata",
        &json!({"path": root.join("hard.html"), "rootPath": root_path}),
    );
    assert!(refusal(&metadata).contains("more than one name"));

    // An agent swaps a folder above the pinned root for a link to another folder.
    fs::rename(base.join("real"), base.join("real-old")).unwrap();
    fs::create_dir_all(base.join("other/proj")).unwrap();
    fs::write(base.join("other/proj/page.html"), "SECRET").unwrap();
    symlink(base.join("other"), base.join("real")).unwrap();
    assert!(refusal(&read("page.html")).contains("changed"));
    fs::remove_dir_all(&base).unwrap();
}
