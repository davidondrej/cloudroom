use cloudroom::workspace::storage::{Policy, Sandbox};
use std::{
    fs,
    time::{SystemTime, UNIX_EPOCH},
};

#[test]
fn storage_requires_protected_explicit_policy() {
    let path = std::env::temp_dir().join(format!(
        "cloudroom-policy-{}-{}.json",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::write(&path, r#"{"agent_uid":1001,"agent_gid":1001,"cache_dir":"/var/cache/cloudroom-agent","cgroup_root":"/sys/fs/cgroup/example/agents"}"#).unwrap();
    // /tmp is writable by agents: a policy placed here cannot establish trusted identities.
    assert!(Policy::load(&path).is_err());
    fs::remove_file(path).unwrap();
}

/// A folder for policies that no agent account could replace: Policy::load refuses one in /tmp.
fn protected(test: &str) -> std::path::PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let dir = std::path::Path::new(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("storage-{test}-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
    for part in dir.ancestors() {
        let mode = fs::metadata(part).unwrap().permissions().mode();
        assert!(
            mode & 0o022 == 0,
            "{} is writable by others: build in a folder only its owner can write",
            part.display()
        );
    }
    dir
}

/// Loads `extra` (more storage.json fields) beside a valid base policy, for an agent account that isn't ours.
fn load(dir: &std::path::Path, cgroup_root: &str, extra: &str) -> std::io::Result<Policy> {
    use std::os::unix::fs::MetadataExt;
    let agent = fs::metadata(dir).unwrap().uid() + 1;
    let path = dir.join("storage.json");
    fs::write(
        &path,
        format!(
            r#"{{"agent_uid":{agent},"agent_gid":{agent},"cache_dir":"/var/cache/cloudroom-agent","cgroup_root":{cgroup_root}{extra}}}"#
        ),
    )
    .unwrap();
    Policy::load(&path)
}

#[test]
fn storage_reads_an_optional_sandbox() {
    let dir = protected("sandbox");
    let root = r#""/sys/fs/cgroup/example/agents""#;
    let policy = load(&dir, root, "").unwrap();
    assert!(policy.sandbox.is_none() && policy.scope.is_none());

    let policy = load(
        &dir,
        root,
        r#","sandbox":{"engine":"docker","image":"cloudroom-sandbox:0.1.136","memory":"2g","cpus":2,"pids":1024,"network":"bridge"}"#,
    )
    .unwrap();
    assert_eq!(
        policy.sandbox,
        Some(Sandbox {
            engine: "docker".into(),
            image: "cloudroom-sandbox:0.1.136".into(),
            memory: Some("2g".into()),
            cpus: Some(2.0),
            pids: Some(1024),
            network: "bridge".into(),
        })
    );
    assert!(policy.scope.is_none());
    assert_eq!(
        policy.sandbox.unwrap().capability(),
        serde_json::json!({"engine": "docker", "image": "cloudroom-sandbox:0.1.136"})
    );
    // No limits, bridge by default; podman and another network are fine.
    let policy = load(
        &dir,
        root,
        r#","sandbox":{"engine":"podman","image":"cloudroom-sandbox:0.1.136"}"#,
    )
    .unwrap();
    let sandbox = policy.sandbox.unwrap();
    assert_eq!(
        (sandbox.memory, sandbox.cpus, sandbox.pids, sandbox.network),
        (None, None, None, "bridge".into())
    );
    for memory in ["512", "512m", "1b", "4k"] {
        let sandbox = format!(
            r#","sandbox":{{"engine":"docker","image":"i","memory":"{memory}","cpus":0.5,"network":"none"}}"#
        );
        assert!(load(&dir, root, &sandbox).is_ok(), "{memory}");
    }

    // A sandbox needs the service's cgroup, even where agents have sudo.
    let error = load(
        &dir,
        "null",
        r#","agent_sudo":true,"sandbox":{"engine":"docker","image":"i"}"#,
    )
    .err()
    .unwrap();
    assert_eq!(error.to_string(), "a sandbox needs cgroup_root");
    for (sandbox, reason) in [
        (r#"{"engine":"lxc","image":"i"}"#, "invalid sandbox policy"),
        (
            r#"{"engine":"docker","image":"i","network":"host"}"#,
            "invalid sandbox policy",
        ),
        (
            r#"{"engine":"docker","image":"i","network":"container:x"}"#,
            "invalid sandbox policy",
        ),
        (
            r#"{"engine":"podman","image":"i","network":"ns:/proc/1/ns/net"}"#,
            "invalid sandbox policy",
        ),
        (
            r#"{"engine":"docker","image":"-i"}"#,
            "invalid sandbox policy",
        ),
        (
            r#"{"engine":"docker","image":"a b"}"#,
            "invalid sandbox policy",
        ),
        (
            r#"{"engine":"docker","image":""}"#,
            "invalid sandbox policy",
        ),
        (
            r#"{"engine":"docker","image":"i","memory":"2x"}"#,
            "invalid sandbox policy",
        ),
        (
            r#"{"engine":"docker","image":"i","memory":"-1"}"#,
            "invalid sandbox policy",
        ),
        (
            r#"{"engine":"docker","image":"i","memory":"2gb"}"#,
            "invalid sandbox policy",
        ),
        (
            r#"{"engine":"docker","image":"i","memory":"g"}"#,
            "invalid sandbox policy",
        ),
        (
            r#"{"engine":"docker","image":"i","cpus":0}"#,
            "invalid sandbox policy",
        ),
        (
            r#"{"engine":"docker","image":"i","cpus":-1}"#,
            "invalid sandbox policy",
        ),
        (
            r#"{"engine":"docker","image":"i","pids":0}"#,
            "invalid sandbox policy",
        ),
        (
            r#"{"engine":"docker","image":"i","pids":-1}"#,
            "invalid value",
        ),
        (
            r#"{"engine":"docker","image":"i","privileged":true}"#,
            "unknown field `privileged`",
        ),
        (r#"{"image":"i"}"#, "missing field `engine`"),
    ] {
        let error = load(&dir, root, &format!(r#","sandbox":{sandbox}"#))
            .err()
            .unwrap_or_else(|| panic!("{sandbox} was accepted"));
        assert!(error.to_string().contains(reason), "{sandbox}: {error}");
    }
    fs::remove_dir_all(dir).unwrap();
}
