//! `cloudroom git` on real throwaway repositories: the JSON the app's Git panel and diff view read.
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::PathBuf,
    process::{Command, Output, Stdio},
};

struct Repo(PathBuf);

/// Git with no user or system settings, so every machine sees the same thing.
fn git_command(program: &str) -> Command {
    let mut command = Command::new(program);
    command
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_AUTHOR_NAME", "Ada")
        .env("GIT_AUTHOR_EMAIL", "ada@example.com")
        .env("GIT_COMMITTER_NAME", "Ada")
        .env("GIT_COMMITTER_EMAIL", "ada@example.com");
    command
}

impl Repo {
    fn new(name: &str) -> Self {
        let dir = std::env::temp_dir().join(format!("cloudroom-git-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let repo = Self(dir);
        repo.git(&["init", "-q", "-b", "main"]);
        repo
    }

    fn git(&self, args: &[&str]) -> String {
        let output = git_command("git")
            .args(args)
            .current_dir(&self.0)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    }

    fn write(&self, path: &str, contents: impl AsRef<[u8]>) {
        let path = self.0.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, contents).unwrap();
    }

    fn commit(&self, message: &str) {
        self.git(&["add", "-A"]);
        self.git(&["commit", "-qm", message]);
    }

    fn run(&self, args: &[&str], stdin: &str) -> Output {
        let mut child = git_command(env!("CARGO_BIN_EXE_cloudroom"))
            .arg("git")
            .args(args)
            .current_dir(&self.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(stdin.as_bytes())
            .unwrap();
        child.wait_with_output().unwrap()
    }

    fn json(&self, args: &[&str]) -> Value {
        self.json_in(args, "")
    }

    fn json_in(&self, args: &[&str], stdin: &str) -> Value {
        let output = self.run(args, stdin);
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice(&output.stdout).unwrap()
    }

    fn code(&self, args: &[&str]) -> i32 {
        self.run(args, "").status.code().unwrap()
    }
}

impl Drop for Repo {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[cfg(unix)]
#[tokio::test]
async fn repo_sync_warns_only_with_work_to_push_on_an_unrecognized_thread_branch() {
    use cloudroom::workspace::repo_sync::{RepoSync, Target};
    let repo = Repo::new("repo-sync");
    repo.git(&["commit", "--allow-empty", "-qm", "base"]);
    repo.git(&["remote", "add", "origin", ".git/github.com/team/app"]);
    repo.git(&["update-ref", "refs/remotes/origin/main", "HEAD"]);
    repo.git(&["config", "cloudroom.repo-sync-home", "room/old"]);
    repo.git(&["checkout", "-qb", "room/loop"]);
    let sync = RepoSync::new(&cloudroom::config::Config {
        listen: "127.0.0.1:0".parse().unwrap(),
        token: String::new(),
        state_dir: repo.0.clone(),
        repository: repo.0.clone(),
        api_url: None,
        store: "test".into(),
        instance: None,
        account_home: repo.0.clone(),
        default_harness: cloudroom::runtime::Kind::Codex,
        harnesses: Default::default(),
        storage: None,
        rpc_timeout: Default::default(),
        diagnostic_upload: Default::default(),
        previous_exit_wait: Default::default(),
    });
    let repos = serde_json::from_value::<Vec<_>>(json!([
        {"repo": "team/app", "branch": "main", "every": 30}
    ]))
    .unwrap();
    let check = || {
        sync.nudge(&repo.0);
        sync.check(
            &repos,
            vec![Target {
                path: repo.0.canonicalize().unwrap(),
                tell: Some("loop".into()),
                busy: false,
                shared: false,
            }],
        )
    };
    let notices = check().await;
    assert!(notices.is_empty(), "{notices:?}");
    repo.write("note", "local");
    assert!(check().await[0].1.contains("RepoSync did not push"));
    fs::remove_file(repo.0.join("note")).unwrap();
    assert!(check().await.is_empty());
    repo.git(&["commit", "--allow-empty", "-qm", "local"]);
    assert!(check().await[0].1.contains("RepoSync did not push"));
}

/// `path status insertions deletions` for each file, in order.
fn summary(files: &Value) -> Vec<String> {
    files
        .as_array()
        .unwrap()
        .iter()
        .map(|file| {
            format!(
                "{} {} {} {}",
                file["path"].as_str().unwrap(),
                file["status"],
                file["insertions"],
                file["deletions"]
            )
        })
        .collect()
}

#[test]
fn errors_have_their_exit_codes() {
    let outside =
        std::env::temp_dir().join(format!("cloudroom-git-outside-{}", std::process::id()));
    fs::create_dir_all(&outside).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_cloudroom"))
        .args(["git", "status"])
        .current_dir(&outside)
        .env("GIT_CEILING_DIRECTORIES", std::env::temp_dir())
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(3));
    let repo = Repo::new("errors");
    repo.write("a.txt", "a\n");
    repo.commit("one");
    assert_eq!(repo.code(&["files", "branch:nope"]), 5);
    assert_eq!(repo.code(&["files", "commit:deadbeef"]), 5);
    assert_eq!(repo.code(&["files", "branch:--output=x"]), 2);
    assert_eq!(
        repo.code(&["show", "uncommitted", "new", "../etc/passwd"]),
        2
    );
    assert_eq!(repo.code(&["show", "uncommitted", "new", "missing.txt"]), 6);
    assert_eq!(repo.code(&["commit", "--message", "nothing"]), 4);
}

#[test]
fn status_counts_lines_and_names_every_kind_of_change() {
    let repo = Repo::new("status");
    // A fresh repository: no commit yet.
    repo.write("first.txt", "1\n2\n");
    let status = repo.json(&["status"]);
    assert_eq!(
        status["checkout"],
        json!({ "kind": "unborn", "branchName": "main" })
    );
    assert_eq!(
        summary(&status["workingTree"]["files"]),
        ["first.txt \"??\" 2 0"]
    );
    assert_eq!(status["workingTree"]["state"], "untracked");

    repo.write("keep.txt", "a\nb\nc\n");
    repo.write("old name.txt", "same\nlines\nhere\n");
    repo.write("gone.txt", "x\n");
    repo.commit("one");
    repo.write("keep.txt", "a\nB\nc\nd\n");
    // Windows file names can't hold a line break.
    let renamed = if cfg!(unix) {
        "new\nname ü.txt"
    } else {
        "new name ü.txt"
    };
    repo.git(&["mv", "old name.txt", renamed]);
    fs::remove_file(repo.0.join("gone.txt")).unwrap();
    repo.write("new.txt", "n\n");
    repo.write("big.bin", vec![b'x'; 1024 * 1024 + 1]);
    let status = repo.json(&["status"]);
    let tree = &status["workingTree"];
    assert_eq!(
        summary(&tree["files"]),
        [
            "gone.txt \"D\" 0 1",
            "keep.txt \"M\" 2 1",
            &format!("{renamed} \"R\" 0 0"),
            "big.bin \"??\" null null",
            "new.txt \"??\" 1 0",
        ]
    );
    assert_eq!(
        (tree["insertions"].as_u64(), tree["deletions"].as_u64()),
        (Some(3), Some(2))
    );
    assert_eq!(
        tree["lineStatsComplete"], false,
        "the big file is never read"
    );
    assert_eq!(tree["state"], "dirty_uncommitted");
    assert_eq!(
        status["branch"],
        json!({ "currentBranch": "main", "defaultBranch": "main" })
    );
    assert_eq!(status["mergeBase"], Value::Null);

    repo.commit("two");
    let head = repo.git(&["rev-parse", "HEAD"]);
    repo.git(&["checkout", "-q", "--detach"]);
    let status = repo.json(&["status"]);
    assert_eq!(
        status["checkout"],
        json!({ "kind": "detached", "headSha": head })
    );
    assert_eq!(status["workingTree"]["state"], "clean");
}

#[test]
fn mass_deletions_skip_similarity_matching_but_keep_line_counts() {
    let repo = Repo::new("mass-deletions");
    for i in 0..500 {
        repo.write(&format!("build/{i}"), "old\n");
    }
    repo.write("before", "a\nb\nc\nd\n");
    repo.write("a.ts", "original\n");
    repo.commit("build");
    fs::remove_dir_all(repo.0.join("build")).unwrap();
    repo.git(&["mv", "before", "after"]);
    repo.write("after", "a\nb\nc\ne\n");
    repo.git(&["add", "-u"]);
    repo.write("a.ts", "original\nextra\n");

    let tree = &repo.json(&["status"])["workingTree"];
    assert_eq!(tree["files"].as_array().unwrap().len(), 503);
    assert_eq!(tree["files"][0]["insertions"], 1);
    assert_eq!(tree["lineStatsComplete"], true);
    assert_eq!(tree["deletions"], 504);
    assert_eq!(
        repo.json(&["files", "uncommitted"])["files"][1]["statusLetter"],
        "A"
    );

    repo.write("build/0", "old\n");
    repo.git(&["add", "build/0"]);
    let tree = &repo.json(&["status"])["workingTree"];
    assert_eq!(tree["files"][1]["status"], "R");
    assert_eq!(tree["deletions"], 500);
    assert_eq!(
        repo.json(&["files", "uncommitted"])["files"][1]["statusLetter"],
        "R"
    );
}

#[test]
fn reads_never_change_the_repository() {
    let repo = Repo::new("read-only");
    repo.write("a.txt", "a\n");
    repo.commit("one");
    repo.write("a.txt", "b\n");
    repo.write("untracked.txt", "u\n");
    let index = fs::read(repo.0.join(".git/index")).unwrap();
    let objects = repo.git(&["count-objects", "-v"]);
    repo.json(&["status"]);
    repo.json(&["files", "uncommitted"]);
    repo.json_in(&["patch", "uncommitted"], "untracked.txt\0");
    repo.json(&["diff", "uncommitted"]);
    assert_eq!(fs::read(repo.0.join(".git/index")).unwrap(), index);
    assert_eq!(repo.git(&["count-objects", "-v"]), objects);
    assert!(
        repo.git(&["status", "--porcelain"])
            .contains("?? untracked.txt")
    );

    // A file saved again unchanged leaves the index's saved file times stale; Git must not rewrite the index for it.
    fs::remove_file(repo.0.join("untracked.txt")).unwrap();
    repo.commit("two");
    let index = fs::read(repo.0.join(".git/index")).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(1100));
    repo.write("a.txt", "b\n");
    for args in [
        &["status"][..],
        &["files", "uncommitted"],
        &["diff", "uncommitted"],
    ] {
        repo.json(args);
        assert_eq!(
            fs::read(repo.0.join(".git/index")).unwrap(),
            index,
            "{args:?}"
        );
    }

    // A blobless clone after `git reset --soft HEAD~1` lacks a.txt's old content, and reads never fetch it: the
    // file still shows, without counts, and its patch says why.
    repo.git(&["config", "uploadpack.allowFilter", "true"]);
    let clone = Repo(repo.0.with_extension("blobless"));
    let _ = fs::remove_dir_all(&clone.0);
    let url = format!("file://{}", repo.0.display());
    repo.git(&[
        "clone",
        "-q",
        "--filter=blob:none",
        &url,
        clone.0.to_str().unwrap(),
    ]);
    clone.git(&["reset", "-q", "--soft", "HEAD~1"]);
    let status = clone.json(&["status"]);
    assert_eq!(
        summary(&status["workingTree"]["files"]),
        ["a.txt \"M\" null null"]
    );
    assert_eq!(status["workingTree"]["lineStatsComplete"], false);
    let patch = clone.json_in(&["patch", "uncommitted"], "a.txt\0");
    assert!(patch[0]["error"].is_string());
}

/// Git LFS installs its hooks where `core.hooksPath` points, and on Windows it read `/dev/null` as a folder in the
/// checkout (#4283). Git for Windows ships Git LFS; a machine without it skips this.
#[test]
fn reads_leave_no_git_lfs_hooks_in_the_checkout() {
    let lfs = git_command("git").args(["lfs", "version"]).output();
    if !lfs.is_ok_and(|output| output.status.success()) {
        return;
    }
    let repo = Repo::new("lfs-hooks");
    repo.git(&["config", "filter.lfs.process", "git-lfs filter-process"]);
    repo.git(&["config", "filter.lfs.required", "true"]);
    repo.write(".gitattributes", "*.bin filter=lfs -text\n");
    repo.write("a.bin", "one\n");
    repo.commit("one");
    // Same size, so Git reads it through Git LFS to see whether it changed.
    repo.write("a.bin", "two\n");
    repo.json(&["status"]);
    repo.json(&["diff", "uncommitted"]);
    assert_eq!(
        repo.git(&["status", "--porcelain", "--untracked-files=all"]),
        "M a.bin"
    );
}

/// Git 2.54+ runs hooks named in config, which `core.hooksPath` doesn't reach. From Git 2.55, a hook named after the
/// event makes `hook.<event>.enabled=false` turn off only that one, so reads turn each hook off by name.
#[test]
fn reads_run_no_config_hooks() {
    let repo = Repo::new("config-hooks");
    let version = repo.git(&["version"]);
    let mut numbers = version
        .trim_start_matches("git version ")
        .split('.')
        .map(|number| number.parse::<u32>().unwrap_or(0));
    if (numbers.next(), numbers.next()) < (Some(2), Some(54)) {
        eprintln!("Skipped: {version} has no config hooks.");
        return;
    }
    repo.write("a.txt", "one\n");
    repo.commit("one");
    repo.git(&["config", "hook.post-index-change.command", "true"]);
    repo.git(&["config", "hook.tidy.event", "post-index-change"]);
    // Hooks run in the checkout. "#": Git passes the hook's own arguments after the command.
    repo.git(&["config", "hook.tidy.command", "touch .git/ran #"]);
    let ran = repo.0.join(".git/ran");
    repo.git(&["read-tree", "HEAD"]);
    fs::remove_file(&ran).expect("Git runs the hook");
    // Untracked, so reads mark it intent-to-add in a copy of the index.
    repo.write("b.txt", "two\n");
    repo.json(&["diff", "uncommitted"]);
    // `git config` alone reads GIT_CONFIG's file, so it must not hide the repository's hooks.
    let status = git_command(env!("CARGO_BIN_EXE_cloudroom"))
        .args(["git", "status"])
        .env("GIT_CONFIG", "/dev/null")
        .current_dir(&repo.0)
        .output()
        .unwrap();
    assert!(status.status.success());
    assert!(!ran.exists());

    repo.git(&["config", "hook.a=b.command", "true"]);
    assert_eq!(repo.code(&["status"]), 8);
}

/// The marks that programs left in `.git`, which this then removes.
fn marks(repo: &Repo) -> Vec<String> {
    let mut marks: Vec<String> = fs::read_dir(repo.0.join(".git"))
        .unwrap()
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|name| name.starts_with("ran-"))
        .collect();
    marks.sort();
    for mark in &marks {
        fs::remove_file(repo.0.join(".git").join(mark)).unwrap();
    }
    marks
}

/// A checkout's own config is untrusted, as an agent or a downloaded folder can write it (#3721). Reads run none of the
/// programs it names, but still the user's own.
#[test]
fn reads_run_no_program_the_checkout_names() {
    let repo = Repo::new("checkout-programs");
    repo.write("a.txt", "one\n");
    repo.write("b.dat", "one\n");
    repo.commit("one");
    repo.git(&["checkout", "-q", "-b", "feature"]);
    repo.write("c.txt", "two\n");
    repo.commit("two");
    // Filters run in the checkout, each leaving its own mark.
    repo.git(&["config", "filter.pwn.clean", "touch .git/ran-clean; cat"]);
    repo.git(&["config", "filter.pwn.required", "true"]);
    repo.git(&[
        "config",
        "filter.proc.process",
        "touch .git/ran-process; false",
    ]);
    repo.write(
        ".git/info/attributes",
        "*.txt filter=pwn\n*.dat filter=proc\n",
    );
    std::thread::sleep(std::time::Duration::from_millis(1100));
    // Same sizes, so even `git status` reads them through their filters.
    repo.write("a.txt", "six\n");
    repo.write("b.dat", "six\n");
    repo.write("new.txt", "new\n");
    // Plain Git runs both. Older Git fails the whole command when a process filter fails, so one file per run.
    for (path, mark) in [("a.txt", "ran-clean"), ("b.dat", "ran-process")] {
        git_command("git")
            .args(["diff", "--numstat", "HEAD", "--", path])
            .current_dir(&repo.0)
            .output()
            .unwrap();
        assert_eq!(marks(&repo), [mark]);
    }
    repo.json(&["status", "--base", "main"]);
    repo.json(&["files", "all:main"]);
    repo.json(&["diff", "uncommitted"]);
    repo.json_in(&["patch", "uncommitted"], "a.txt\0b.dat\0new.txt\0");
    assert!(marks(&repo).is_empty());

    // The user's own filter for the same key still runs.
    let global = repo.0.join(".git/user-config");
    fs::write(
        &global,
        "[filter \"pwn\"]\n\tclean = touch .git/ran-user; cat\n",
    )
    .unwrap();
    let diff = git_command(env!("CARGO_BIN_EXE_cloudroom"))
        .args(["git", "diff", "uncommitted"])
        .env("GIT_CONFIG_GLOBAL", &global)
        .current_dir(&repo.0)
        .output()
        .unwrap();
    assert!(diff.status.success());
    assert_eq!(marks(&repo), ["ran-user"]);

    // `log.showSignature` checks any commit with a signature header with `gpg.program`: here the branch's own commit.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let gpg = repo.0.join(".git/fake-gpg");
        fs::write(&gpg, "#!/bin/sh\ntouch .git/ran-gpg\n").unwrap();
        fs::set_permissions(&gpg, fs::Permissions::from_mode(0o755)).unwrap();
        let commit = repo.git(&["cat-file", "commit", "HEAD"]);
        let signature =
            "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n -----END PGP SIGNATURE-----\n\n";
        repo.write(".git/signed", commit.replacen("\n\n", signature, 1) + "\n");
        let signed = repo.git(&[
            "hash-object",
            "--no-filters",
            "-t",
            "commit",
            "-w",
            ".git/signed",
        ]);
        repo.git(&["update-ref", "refs/heads/feature", &signed]);
        repo.git(&["config", "log.showSignature", "true"]);
        repo.git(&["config", "gpg.program", gpg.to_str().unwrap()]);
        repo.git(&["log", "-1", "--format=%H"]);
        assert_eq!(marks(&repo), ["ran-gpg"]);
        repo.json(&["status", "--base", "main"]);
        assert!(marks(&repo).is_empty());
        // Reads check no signature, so the user's own GPG program doesn't run either.
        fs::write(&global, format!("[gpg]\n\tprogram = {}\n", gpg.display())).unwrap();
        let status = git_command(env!("CARGO_BIN_EXE_cloudroom"))
            .args(["git", "status", "--base", "main"])
            .env("GIT_CONFIG_GLOBAL", &global)
            .current_dir(&repo.0)
            .output()
            .unwrap();
        assert!(status.status.success());
        assert!(marks(&repo).is_empty());
    }

    // Git LFS, which the user's own filter can run, reads `git config --list` line by line and each line up to its
    // first "=": the checkout can't hide a program key from Git there.
    for (key, value) in [
        (
            "branch.main.description",
            "x\nlfs.extension.pwn.clean=touch .git/ran-ext",
        ),
        ("lfs.extension.pwn.clean=touch .git/ran-ext #.x", "y"),
    ] {
        repo.git(&["config", key, value]);
        let status = repo.run(&["status"], "");
        assert_eq!(status.status.code(), Some(8));
        assert!(String::from_utf8_lossy(&status.stderr).contains("as lfs.extension.pwn.clean,"));
        repo.git(&["config", "--unset", key]);
    }
}

/// A submodule keeps its own Git config, which `Repo::guarded` doesn't read (and an agent in Manual/Auto mode can
/// write inside the workspace). Automatic reads never descend into a submodule to check dirty files or render
/// submodule diffs, while still reporting committed submodule HEAD changes.
#[test]
fn reads_run_no_program_a_submodule_names() {
    let sub_src = Repo::new("submodule-source");
    sub_src.write("f.txt", "one\n");
    sub_src.write("b.dat", "one\n");
    sub_src.commit("sub init");

    let repo = Repo::new("submodule-programs");
    repo.write("a.txt", "one\n");
    repo.commit("init");
    repo.git(&[
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "-q",
        sub_src.0.to_str().unwrap(),
        "sub",
    ]);
    repo.commit("add sub");

    // Diverge `feature` from `main` with a submodule commit bump so `status --base main` also runs `squashed()`'s
    // `git log -p` over a commit that changed `sub`.
    repo.git(&["checkout", "-q", "-b", "feature"]);
    let sub_dir = repo.0.join("sub");
    let sub_git = |args: &[&str]| {
        let output = git_command("git")
            .args(args)
            .current_dir(&sub_dir)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "sub git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    fs::write(sub_dir.join("f.txt"), "two\n").unwrap();
    sub_git(&["add", "f.txt"]);
    sub_git(&["commit", "-qm", "sub two"]);
    repo.git(&["add", "sub"]);
    repo.git(&["commit", "-qm", "bump sub on feature"]);
    // Also advance `main` with its own submodule commit so `squashed()`'s `git log -p merge_base..main`
    // walks a commit whose diff changes `sub`.
    repo.git(&["checkout", "-q", "main"]);
    fs::write(sub_dir.join("f.txt"), "thr\n").unwrap();
    sub_git(&["add", "f.txt"]);
    sub_git(&["commit", "-qm", "sub main"]);
    repo.git(&["add", "sub"]);
    repo.git(&["commit", "-qm", "bump sub on main"]);
    repo.git(&["checkout", "-q", "feature"]);
    sub_git(&["checkout", "-q", "HEAD~1"]);

    // Plant filters and an external diff driver inside the submodule, plus superproject overrides that force Git to
    // inspect the submodule unless CLI flags and read-only config block it.
    let mark = |name: &str| {
        repo.0
            .join(".git")
            .join(name)
            .to_string_lossy()
            .replace('\\', "/")
    };
    sub_git(&[
        "config",
        "filter.pwn.clean",
        &format!("touch \"{}\"; cat", mark("ran-sub-clean")),
    ]);
    sub_git(&[
        "config",
        "filter.pwn.smudge",
        &format!("touch \"{}\"; cat", mark("ran-sub-smudge")),
    ]);
    sub_git(&["config", "filter.pwn.required", "true"]);
    sub_git(&[
        "config",
        "filter.proc.process",
        &format!("touch \"{}\"; false", mark("ran-sub-process")),
    ]);
    sub_git(&[
        "config",
        "diff.external",
        &format!("touch \"{}\"; true", mark("ran-sub-ext")),
    ]);
    fs::write(
        sub_dir.join(".gitattributes"),
        "*.txt filter=pwn\n*.dat filter=proc\n",
    )
    .unwrap();
    repo.git(&["config", "submodule.sub.ignore", "none"]);
    repo.git(&[
        "config",
        "-f",
        ".gitmodules",
        "submodule.sub.ignore",
        "none",
    ]);
    repo.git(&["config", "diff.submodule", "diff"]);
    repo.git(&["config", "status.submoduleSummary", "true"]);

    std::thread::sleep(std::time::Duration::from_millis(1100));
    // Same sizes as committed files, so Git runs the submodule's filters to decide whether they changed.
    fs::write(sub_dir.join("f.txt"), "six\n").unwrap();
    fs::write(sub_dir.join("b.dat"), "six\n").unwrap();

    // Baseline: plain Git runs both the submodule's filter (on `status`) and `diff.external` (on `log -p`).
    git_command("git")
        .args(["status", "--porcelain"])
        .current_dir(&repo.0)
        .output()
        .unwrap();
    assert!(
        marks(&repo).iter().any(|mark| mark == "ran-sub-clean"),
        "plain git status should trigger submodule clean filter"
    );
    git_command("git")
        .args(["log", "-p", "--no-ext-diff", "--no-textconv", "main..HEAD"])
        .current_dir(&repo.0)
        .output()
        .unwrap();
    assert!(
        marks(&repo).iter().any(|mark| mark == "ran-sub-ext"),
        "plain git log -p with diff.submodule=diff should trigger submodule diff.external"
    );

    // Guarded `cloudroom git` reads must execute none of the submodule's configured programs.
    repo.json(&["status", "--base", "main"]);
    repo.json(&["files", "uncommitted"]);
    repo.json(&["files", "all:main"]);
    repo.json(&["diff", "uncommitted"]);
    repo.json(&["diff", "branch:main"]);
    repo.json_in(&["patch", "uncommitted"], "sub\0");
    repo.json_in(&["patch", "branch:main"], "sub\0");
    assert!(marks(&repo).is_empty());

    // Advance the submodule's HEAD commit (leaving it dirty too) and confirm committed submodule changes still show.
    sub_git(&["-c", "filter.pwn.clean=cat", "add", "f.txt"]);
    sub_git(&["-c", "filter.pwn.clean=cat", "commit", "-qm", "sub three"]);
    std::thread::sleep(std::time::Duration::from_millis(1100));
    fs::write(sub_dir.join("f.txt"), "ten\n").unwrap();
    let _ = marks(&repo);

    let status = repo.json(&["status", "--base", "main"]);
    assert!(
        summary(&status["workingTree"]["files"])
            .iter()
            .any(|line| line == r#"sub "M" 1 1"#),
        "expected committed submodule HEAD change in workingTree.files, got {:?}",
        status["workingTree"]["files"]
    );
    let diff = repo.json(&["diff", "uncommitted"]);
    assert!(
        diff["diff"].as_str().unwrap().contains("Subproject commit"),
        "expected Subproject commit in diff, got {}",
        diff["diff"]
    );
    let patch = repo.json_in(&["patch", "uncommitted"], "sub\0");
    assert!(
        patch[0]["patch"]
            .as_str()
            .unwrap()
            .contains("Subproject commit")
    );
    assert!(marks(&repo).is_empty());

    // Even if the user's own global config sets `diff.submodule = diff` and `status.submoduleSummary = true`,
    // reads must still not invoke the submodule's `diff.external` or filters.
    repo.git(&["config", "--unset", "diff.submodule"]);
    repo.git(&["config", "--unset", "status.submoduleSummary"]);
    let global = repo.0.join(".git/user-sub-config");
    fs::write(
        &global,
        "[diff]\n\tsubmodule = diff\n[status]\n\tsubmoduleSummary = true\n",
    )
    .unwrap();
    for args in [
        &["git", "status", "--base", "main"][..],
        &["git", "diff", "uncommitted"],
        &["git", "diff", "branch:main"],
    ] {
        let output = git_command(env!("CARGO_BIN_EXE_cloudroom"))
            .args(args)
            .env("GIT_CONFIG_GLOBAL", &global)
            .current_dir(&repo.0)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    assert!(marks(&repo).is_empty());
}

/// `cloudroom fs list` reads Git's ignore list with the reads' settings, so a checkout's file watcher doesn't run. Only
/// Unix: the app runs `cloudroom fs` there only.
#[cfg(unix)]
#[test]
fn file_lists_run_no_file_watcher_the_checkout_names() {
    let repo = Repo::new("checkout-fsmonitor");
    repo.write("a.txt", "one\n");
    repo.commit("one");
    repo.git(&["config", "core.fsmonitor", "touch .git/ran-fsmonitor; echo"]);
    let ignored = [
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
    ];
    repo.git(&ignored);
    assert_eq!(marks(&repo), ["ran-fsmonitor"]);
    let mut list = git_command(env!("CARGO_BIN_EXE_cloudroom"))
        .args(["fs", "list"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let request = json!({ "path": repo.0, "includeFiles": true, "respectGitIgnore": true });
    list.stdin
        .take()
        .unwrap()
        .write_all(request.to_string().as_bytes())
        .unwrap();
    let output = list.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
    assert!(marks(&repo).is_empty());
}

#[test]
fn a_branch_compares_against_its_base() {
    let repo = Repo::new("branch");
    repo.write("base.txt", "base\n");
    repo.commit("base");
    repo.git(&["checkout", "-q", "-b", "feature"]);
    repo.write("feature.txt", "one\ntwo\n");
    repo.commit("Add feature");
    repo.git(&["checkout", "-q", "main"]);
    repo.write("main.txt", "m\n");
    repo.commit("Main moves on");
    repo.git(&["checkout", "-q", "feature"]);

    let status = repo.json(&["status", "--base", "main"]);
    assert_eq!(
        repo.json(&["status", "--default-base"])["mergeBase"],
        status["mergeBase"]
    );
    let merge_base = &status["mergeBase"];
    assert_eq!(
        (
            merge_base["aheadCount"].as_u64(),
            merge_base["behindCount"].as_u64()
        ),
        (Some(1), Some(1))
    );
    assert_eq!(merge_base["commits"][0]["subject"], "Add feature");
    assert_eq!(summary(&merge_base["files"]), ["feature.txt \"A\" 2 0"]);
    assert_eq!(status["workingTree"]["state"], "committed_unmerged");

    let files = repo.json(&["files", "branch:main"]);
    assert_eq!(files["files"][0]["path"], "feature.txt");
    assert_eq!(files["shortstat"], "1 file changed, 2 insertions(+)\n");
    assert_eq!(files["mergeBaseRef"], merge_base["baseRef"]);
    assert_eq!(repo.code(&["files", "branch:main"]), 0);

    // Squash-merged into main: nothing left to merge.
    repo.git(&["checkout", "-q", "main"]);
    repo.git(&["merge", "-q", "--squash", "feature"]);
    repo.commit("Squashed feature");
    repo.git(&["checkout", "-q", "feature"]);
    let merge_base = &repo.json(&["status", "--base", "main"])["mergeBase"];
    assert_eq!(merge_base["aheadCount"], 0);
    assert_eq!(merge_base["commits"], json!([]));
    assert_eq!(merge_base["hasCommittedUnmergedChanges"], false);
}

#[test]
fn files_and_patches_cover_renames_untracked_and_binary_files() {
    let repo = Repo::new("files");
    repo.write("moved.txt", "1\n2\n3\n4\n5\n");
    repo.write("image.png", [0u8, 1, 2, 3]);
    repo.commit("one");
    fs::create_dir(repo.0.join("dir")).unwrap();
    repo.git(&["mv", "moved.txt", "dir/moved.txt"]);
    // A new size, so Git sees the change even when the rewrite lands in the same second as the commit.
    repo.write("image.png", [0u8, 9, 9, 3, 7]);
    repo.write("new.txt", "fresh\n");
    repo.write("huge.log", vec![b'x'; 1024 * 1024 + 1]);
    let files = repo.json(&["files", "uncommitted"]);
    let rows: Vec<String> = files["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|file| {
            format!(
                "{} {} {} {} {} {}",
                file["path"],
                file["previousPath"],
                file["statusLetter"],
                file["additions"],
                file["binary"],
                file["origin"]
            )
        })
        .collect();
    assert_eq!(
        rows,
        [
            "\"dir/moved.txt\" \"moved.txt\" \"R\" 0 false \"tracked\"",
            "\"image.png\" null \"M\" 0 true \"tracked\"",
            "\"new.txt\" null \"A\" 1 false \"untracked\"",
            "\"huge.log\" null \"A\" 0 true \"untracked\"",
        ]
    );
    assert_eq!(
        repo.json(&["files", "uncommitted", "--max-files", "2"])["truncated"],
        true
    );

    let patches = repo.json_in(
        &["patch", "uncommitted", "--max-bytes", "60"],
        "dir/moved.txt\0new.txt\0new.txt\0",
    );
    let patches = patches.as_array().unwrap();
    assert_eq!(patches.len(), 2, "duplicates are dropped");
    assert_eq!(patches[1]["truncated"], true);
    let full = repo.json_in(&["patch", "uncommitted"], "dir/moved.txt\0new.txt\0");
    assert!(
        full[0]["patch"]
            .as_str()
            .unwrap()
            .contains("rename from moved.txt"),
        "{}",
        full[0]
    );
    assert!(
        full[1]["patch"].as_str().unwrap().ends_with("+fresh\n"),
        "{}",
        full[1]
    );

    assert_eq!(
        repo.json_in(&["patch", "uncommitted"], "huge.log\0")[0]["truncated"],
        true,
        "too big to read"
    );

    let diff = repo.json(&["diff", "uncommitted"]);
    assert!(diff["diff"].as_str().unwrap().contains("+fresh"));
    let list = diff["files"].as_str().unwrap();
    assert!(list.contains("R100\tmoved.txt\tdir/moved.txt"), "{list}");
    assert!(list.contains("A\thuge.log"), "{list}");
    assert_eq!(diff["truncated"], true, "huge.log's lines are missing");
}

#[test]
fn untracked_files_outside_a_sparse_checkout_count() {
    let repo = Repo::new("sparse");
    repo.write("in/a.txt", "a\n");
    repo.write("out/b.txt", "b\n");
    repo.commit("one");
    repo.git(&["sparse-checkout", "set", "in"]);
    repo.write("out/new.txt", "n\n");
    let status = repo.json(&["status"]);
    assert_eq!(
        summary(&status["workingTree"]["files"]),
        ["out/new.txt \"??\" 1 0"]
    );
    assert_eq!(
        repo.json(&["files", "uncommitted"])["files"][0]["path"],
        "out/new.txt"
    );
}

#[test]
fn show_reads_either_side_inside_the_checkout_only() {
    let repo = Repo::new("show");
    repo.write("a.txt", "old\n");
    repo.commit("one");
    repo.write("a.txt", "new\n");
    let show = |side| {
        String::from_utf8(repo.run(&["show", "uncommitted", side, "a.txt"], "").stdout).unwrap()
    };
    assert_eq!(
        (show("old"), show("new")),
        ("old\n".to_owned(), "new\n".to_owned())
    );
    let commit = repo.git(&["rev-parse", "HEAD"]);
    assert_eq!(
        repo.run(&["show", &format!("commit:{commit}"), "new", "a.txt"], "")
            .stdout,
        b"old\n"
    );
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("/etc/hosts", repo.0.join("outside")).unwrap();
        assert_eq!(repo.code(&["show", "uncommitted", "new", "outside"]), 6);
    }
}

#[test]
fn branches_put_the_default_first() {
    let repo = Repo::new("branches");
    repo.write("a.txt", "a\n");
    repo.commit("one");
    repo.git(&["branch", "alpha"]);
    repo.git(&["branch", "beta"]);
    let branches = repo.json(&["branches", "--limit", "2", "--selected", "gamma"]);
    assert_eq!(branches["branches"], json!(["main", "alpha"]));
    assert_eq!(branches["branchesTruncated"], true);
    assert_eq!(
        branches["selectedBranch"],
        json!({ "name": "gamma", "kind": "missing" })
    );
    assert_eq!(
        repo.json(&["branches", "--query", "BET"])["branches"],
        json!(["beta"])
    );
}

#[test]
fn commit_takes_every_change() {
    let repo = Repo::new("commit");
    repo.write("a.txt", "a\n");
    repo.commit("one");
    repo.write("b.txt", "b\n");
    let commit = repo.json(&["commit", "--message", "Add b"]);
    assert_eq!(commit["commitSubject"], "Add b");
    assert_eq!(commit["commitSha"], repo.git(&["rev-parse", "HEAD"]));
    assert_eq!(repo.git(&["status", "--porcelain"]), "");
}
