use super::*;
use std::{os::unix::fs::symlink, process::Command};

const GRANT: SiteGrant<'_> = SiteGrant {
    slug: "pilot",
    account: "qa-user",
    business: "qa-business",
    project: "qa-project",
};

struct Fixture {
    _root: Temporary,
    users: PathBuf,
    store: SiteStore,
    source: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let root = Temporary(
            std::env::temp_dir().join(format!("bapx-site-test-{}", new_revision().unwrap())),
        );
        fs::create_dir(&root.0).unwrap();
        fs::set_permissions(&root.0, fs::Permissions::from_mode(0o700)).unwrap();
        let users = root.0.join("users");
        let source = users.join("qa-user/qa-business/projects/qa-project/dist");
        fs::create_dir_all(source.join("assets")).unwrap();
        fs::write(source.join("index.html"), "first revision").unwrap();
        fs::write(source.join("assets/index.html"), "nested index").unwrap();
        fs::write(source.join("assets/app.js"), "console.log('published');").unwrap();
        let published = root.0.join("published");
        fs::create_dir(&published).unwrap();
        let store = SiteStore::open(&published).unwrap();
        Self {
            _root: root,
            users,
            store,
            source,
        }
    }

    fn publish(&self) -> io::Result<String> {
        self.publish_grant(&GRANT)
    }

    fn publish_grant(&self, grant: &SiteGrant<'_>) -> io::Result<String> {
        let staged = Temporary(self._root.0.join("staged"));
        stage(&self.users, &staged.0, grant)?;
        self.store.publish(&staged.0, grant)
    }

    fn text(&self, path: &str) -> io::Result<String> {
        let mut asset = self.store.resolve("pilot.app.bapx.in", path)?;
        let mut body = String::new();
        asset.file.read_to_string(&mut body)?;
        assert_eq!(asset.length, body.len() as u64);
        assert!(!asset.path.is_absolute());
        Ok(body)
    }
}

#[test]
fn publishes_complete_revisions_and_reads_only_the_bound_host() {
    let fixture = Fixture::new();
    assert!(fixture.text("/").is_err());
    let first = fixture.publish().unwrap();
    assert!(revision_id(&first));
    assert_eq!(fixture.text("/").unwrap(), "first revision");
    assert_eq!(fixture.text("/assets/").unwrap(), "nested index");
    assert_eq!(
        fixture.text("/assets/app.js").unwrap(),
        "console.log('published');"
    );

    let mut old_asset = fixture.store.resolve("PILOT.app.bapx.in", "/").unwrap();
    fs::write(fixture.source.join("index.html"), "second revision").unwrap();
    assert_eq!(fixture.text("/").unwrap(), "first revision");
    let second = fixture.publish().unwrap();
    assert_ne!(first, second);
    assert_eq!(fixture.text("/").unwrap(), "second revision");
    let mut old_body = String::new();
    old_asset.file.read_to_string(&mut old_body).unwrap();
    assert_eq!(old_body, "first revision");

    for host in [
        "app.bapx.in",
        "pilot.evil.app.bapx.in",
        "pilot.app.bapx.in.example.test",
        "different.app.bapx.in",
        "pilot.app.bapx.in:443",
    ] {
        assert!(fixture.store.resolve(host, "/").is_err(), "{host}");
    }
    for path in [
        "/../index.html",
        "/%2e%2e/index.html",
        "/assets//",
        "/.git/config",
        "/owner",
        "/current",
    ] {
        assert!(fixture.text(path).is_err(), "{path}");
    }
}

#[test]
fn static_release_rejects_php_family_at_staging_and_promotion() {
    let fixture = Fixture::new();
    let selected = fixture.publish().unwrap();
    let old = fixture.store.published.join("pilot/current");
    let legacy_snapshot = fixture._root.0.join("legacy-snapshot");
    fs::create_dir(&legacy_snapshot).unwrap();
    fs::write(legacy_snapshot.join("index.html"), "unsafe candidate").unwrap();
    let payload = "<?php echo 'synthetic-only';";

    for filename in [
        "index.php",
        "admin.PHP",
        "legacy.pHp8",
        "legacy.php82",
        "sample.phtml",
        "sample.PHT",
        "sample.phtm",
        "archive.PHAR",
        "source.phps",
    ] {
        let workspace_file = fixture.source.join("assets").join(filename);
        fs::write(&workspace_file, payload).unwrap();
        let staged = fixture._root.0.join("blocked-stage");
        assert_eq!(
            stage(&fixture.users, &staged, &GRANT).unwrap_err().kind(),
            io::ErrorKind::InvalidInput
        );
        assert!(!staged.exists(), "{filename} left a partial stage");
        fs::remove_file(workspace_file).unwrap();

        let snapshot_file = legacy_snapshot.join(filename);
        fs::write(&snapshot_file, payload).unwrap();
        assert_eq!(
            fixture
                .store
                .publish(&legacy_snapshot, &GRANT)
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidInput
        );
        fs::remove_file(snapshot_file).unwrap();
        assert_eq!(fs::read_to_string(&old).unwrap(), format!("{selected}\n"));
        assert_eq!(fixture.text("/").unwrap(), "first revision");
        assert_eq!(
            fixture.text(&format!("/{filename}")).unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
    }

    // Previously approved revision remains immutable even when a candidate
    // is invalid. No rejected revision should have been added.
    assert_eq!(
        fs::read_dir(fixture.store.published.join("pilot/revisions"))
            .unwrap()
            .count(),
        1
    );
}

#[test]
fn static_release_keeps_deliberately_static_examples_and_downloads() {
    let fixture = Fixture::new();
    for filename in [
        "example.php.txt",
        "guide.zip",
        "data.blob",
        "styles.css",
        "bundle.js",
        "bundle.js.map",
        "module.wasm",
        "README",
    ] {
        fs::write(fixture.source.join("assets").join(filename), filename).unwrap();
    }
    fixture.publish().unwrap();
    for filename in [
        "example.php.txt",
        "guide.zip",
        "data.blob",
        "styles.css",
        "bundle.js",
        "bundle.js.map",
        "module.wasm",
        "README",
    ] {
        assert_eq!(
            fixture.text(&format!("/assets/{filename}")).unwrap(),
            filename
        );
    }
}

#[test]
fn legacy_publication_refuses_reserved_site_without_affecting_sibling() {
    let fixture = Fixture::new();
    let first = fixture.publish().unwrap();
    let sibling = SiteGrant {
        slug: "sibling",
        ..GRANT
    };
    let sibling_first = fixture.publish_grant(&sibling).unwrap();
    let site = fixture.store.published.join("pilot");
    // A protected recovery record (even an unreadable or unknown version)
    // must fence ordinary publication rather than be silently ignored.
    let reservation = site.join(".managed-release-intent");
    let mut intent = create_file(&reservation, 0o600).unwrap();
    intent
        .write_all(b"unknown managed release reservation")
        .unwrap();
    intent.sync_all().unwrap();
    sync_directory(&site).unwrap();

    fs::write(fixture.source.join("index.html"), "new candidate").unwrap();
    assert!(
        fixture.publish().is_err(),
        "legacy publication advanced while a managed release reservation existed"
    );
    assert_eq!(fixture.store.confirmed_revision(&GRANT).unwrap(), first);
    assert_eq!(fixture.text("/").unwrap(), "first revision");
    let sibling_current = fixture.store.confirmed_revision(&sibling).unwrap();
    assert_eq!(sibling_current, sibling_first);
    assert_ne!(fixture.publish_grant(&sibling).unwrap(), sibling_first);
    let retained = fs::read(&reservation).unwrap();
    assert_eq!(retained, b"unknown managed release reservation");
}

#[test]
fn assigned_slug_cannot_be_taken_by_another_project() {
    let fixture = Fixture::new();
    fixture.publish().unwrap();
    let other = fixture
        .users
        .join("another/qa-business/projects/qa-project/dist");
    fs::create_dir_all(&other).unwrap();
    fs::write(other.join("index.html"), "other").unwrap();
    assert_eq!(
        fixture
            .publish_grant(&SiteGrant {
                account: "another",
                ..GRANT
            })
            .unwrap_err()
            .kind(),
        io::ErrorKind::PermissionDenied
    );
    assert!(
        fixture
            .publish_grant(&SiteGrant {
                project: "..",
                ..GRANT
            })
            .is_err()
    );
    assert_eq!(fixture.text("/").unwrap(), "first revision");
}

#[test]
fn rejects_symlinks_hardlinks_and_special_files_without_advancing_current() {
    let fixture = Fixture::new();
    fixture.publish().unwrap();
    let private = fixture._root.0.join("private");
    fs::write(&private, "unpublished content").unwrap();
    let entry = fixture.source.join("bad.txt");

    symlink(&private, &entry).unwrap();
    assert!(fixture.publish().is_err());
    fs::remove_file(&entry).unwrap();
    fs::hard_link(&private, &entry).unwrap();
    assert!(fixture.publish().is_err());
    fs::remove_file(&entry).unwrap();
    assert!(
        Command::new("mkfifo")
            .arg(&entry)
            .status()
            .unwrap()
            .success()
    );
    assert!(fixture.publish().is_err());
    fs::remove_file(&entry).unwrap();

    fs::rename(&fixture.source, fixture.source.with_extension("moved")).unwrap();
    symlink(fixture.source.with_extension("moved"), &fixture.source).unwrap();
    assert!(fixture.publish().is_err());
    assert_eq!(fixture.text("/").unwrap(), "first revision");
}

#[test]
fn replacing_a_checked_input_after_open_never_redirects_the_copy() {
    let fixture = Fixture::new();
    let output = open_reference(&fixture.source).unwrap();
    let anchored = child(&output, "index.html").unwrap();
    let private = fixture._root.0.join("private");
    fs::write(&private, "unpublished content").unwrap();

    fs::rename(
        fixture.source.join("index.html"),
        fixture.source.join("old.html"),
    )
    .unwrap();
    symlink(private, fixture.source.join("index.html")).unwrap();
    let mut body = String::new();
    File::open(ref_path(&anchored))
        .unwrap()
        .read_to_string(&mut body)
        .unwrap();
    assert_eq!(body, "first revision");
    assert!(fixture.publish().is_err());
    assert!(fixture.text("/").is_err());
}

#[test]
fn rejects_parent_directory_symlinks_and_unpublished_output() {
    let fixture = Fixture::new();
    let nested = fixture.users.join("qa-user/qa-business/projects");
    let moved = nested.with_extension("hidden");
    fs::rename(&nested, &moved).unwrap();
    symlink(&moved, &nested).unwrap();
    assert!(fixture.publish().is_err());
    fs::remove_file(&nested).unwrap();
    fs::rename(moved, nested).unwrap();

    fs::remove_file(fixture.source.join("index.html")).unwrap();
    assert!(fixture.publish().is_err());
    assert!(fixture.text("/").is_err());
}

#[test]
fn stale_or_tampered_public_pointer_and_assets_fail_closed() {
    let fixture = Fixture::new();
    let revision = fixture.publish().unwrap();
    let site = fixture.store.published.join("pilot");
    fs::write(site.join("current"), "../../owner").unwrap();
    assert!(fixture.text("/").is_err());
    fs::write(site.join("current"), format!("{revision}\n")).unwrap();
    let snapshot = site.join("revisions").join(revision);
    let private = fixture._root.0.join("private");
    fs::write(&private, "unpublished content").unwrap();
    fs::remove_file(snapshot.join("index.html")).unwrap();
    symlink(private, snapshot.join("index.html")).unwrap();
    assert!(fixture.text("/").is_err());
}

#[test]
fn oversized_release_fails_while_the_prior_revision_stays_readable() {
    let fixture = Fixture::new();
    fixture.publish().unwrap();
    let too_big = File::create(fixture.source.join("too-large.bin")).unwrap();
    too_big.set_len(MAX_FILE_BYTES + 1).unwrap();
    assert_eq!(
        fixture.publish().unwrap_err().kind(),
        io::ErrorKind::InvalidInput
    );
    assert_eq!(fixture.text("/").unwrap(), "first revision");
}

#[test]
fn operator_status_reports_only_the_selected_revision_without_writing() {
    let fixture = Fixture::new();
    assert_eq!(fixture.store.active_revision(&GRANT).unwrap(), None);
    assert!(!fixture.store.published.join(GRANT.slug).exists());
    let first = fixture.publish().unwrap();
    assert_eq!(
        fixture.store.active_revision(&GRANT).unwrap().as_deref(),
        Some(first.as_str())
    );
    let prior = fixture.store.published.join("pilot/current");
    let metadata = fs::metadata(&prior).unwrap();
    let first_stamp = file_stamp(&metadata);
    assert_eq!(fixture.store.active_revision(&GRANT).unwrap(), Some(first));
    assert_eq!(file_stamp(&fs::metadata(prior).unwrap()), first_stamp);

    let second = fixture.publish().unwrap();
    assert_eq!(fixture.store.active_revision(&GRANT).unwrap(), Some(second));
}

#[test]
fn operator_status_rejects_wrong_owner_and_incomplete_or_tampered_publication() {
    let fixture = Fixture::new();
    let revision = fixture.publish().unwrap();
    let site = fixture.store.published.join("pilot");
    let mismatch = SiteGrant {
        business: "not-ours",
        ..GRANT
    };
    assert_eq!(
        fixture.store.active_revision(&mismatch).unwrap_err().kind(),
        io::ErrorKind::PermissionDenied
    );

    let pointer = site.join("current");
    fs::write(&pointer, "malformed").unwrap();
    assert!(fixture.store.active_revision(&GRANT).is_err());
    fs::write(&pointer, format!("{revision}\n")).unwrap();
    let index = site.join("revisions").join(&revision).join("index.html");
    fs::remove_file(&index).unwrap();
    assert!(fixture.store.active_revision(&GRANT).is_err());
    fs::remove_file(&pointer).unwrap();
    assert!(fixture.store.active_revision(&GRANT).is_err());
}

#[test]
fn operator_status_rejects_symlinked_site_metadata() {
    let fixture = Fixture::new();
    fixture.publish().unwrap();
    let site = fixture.store.published.join("pilot");
    for name in ["owner", "current"] {
        let path = site.join(name);
        let original = site.join(format!("{name}-original"));
        fs::rename(&path, &original).unwrap();
        symlink(&original, &path).unwrap();
        assert!(fixture.store.active_revision(&GRANT).is_err());
        fs::remove_file(&path).unwrap();
        fs::rename(original, path).unwrap();
        assert!(fixture.store.active_revision(&GRANT).unwrap().is_some());
    }
}

#[test]
fn failed_first_publication_leaves_empty_pilot_then_owner_is_checked() {
    let fixture = Fixture::new();
    let pilot = SiteGrant {
        slug: "sandbox-check",
        ..GRANT
    };
    fs::remove_file(fixture.source.join("index.html")).unwrap();
    assert!(fixture.store.publish(&fixture.source, &pilot).is_err());
    assert_eq!(fixture.store.pilot_revision().unwrap(), None);
    assert_eq!(fs::read_dir(&fixture.store.published).unwrap().count(), 0);
    fs::write(fixture.source.join("index.html"), "recovered").unwrap();
    let selected = fixture.store.publish(&fixture.source, &pilot).unwrap();
    assert_eq!(
        fixture.store.pilot_revision().unwrap(),
        Some((selected.clone(), true))
    );
    let owner = fixture.store.published.join("sandbox-check/owner");
    fs::write(&owner, "other/business/project\n").unwrap();
    assert!(fixture.store.pilot_revision().is_err());
    fs::write(&owner, "qa-user/qa-business/qa-project\n").unwrap();
    assert!(
        fixture
            .store
            .resolve("sandbox-check.app.bapx.in", "/.bapx-owner")
            .is_err()
    );
    fs::remove_file(
        fixture
            .store
            .published
            .join("sandbox-check/revisions")
            .join(&selected)
            .join(".bapx-owner"),
    )
    .unwrap();
    assert_eq!(
        fixture.store.pilot_revision().unwrap(),
        Some((selected, false))
    );
    for malformed in ["", "../biz/proj\n", "a/b/c/d\n", "a/b/c"] {
        fs::write(&owner, malformed).unwrap();
        assert!(fixture.store.pilot_revision().is_err());
    }
    fs::remove_file(&owner).unwrap();
    assert!(fixture.store.pilot_revision().is_err());
    assert!(fixture.store.publish(&fixture.source, &pilot).is_err());
}

#[test]
fn concurrent_first_publications_preserve_the_winners_project_grant() {
    let fixture = Fixture::new();
    let barrier = std::sync::Barrier::new(2);
    let outcomes = std::thread::scope(|scope| {
        let publish = |account| {
            barrier.wait();
            fixture.store.publish(
                &fixture.source,
                &SiteGrant {
                    slug: "sandbox-check",
                    account,
                    ..GRANT
                },
            )
        };
        let other = scope.spawn(move || publish("owner-b"));
        [publish("owner-a"), other.join().unwrap()]
    });
    assert_eq!(outcomes.iter().filter(|result| result.is_ok()).count(), 1);
    let winner = outcomes.iter().flatten().next().unwrap();
    assert_eq!(
        fixture.store.pilot_revision().unwrap(),
        Some((winner.clone(), true))
    );
    assert_eq!(fs::read_dir(&fixture.store.published).unwrap().count(), 1);
}
