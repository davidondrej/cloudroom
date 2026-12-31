use super::*;

const A: SiteGrant<'_> = SiteGrant {
    slug: "managed-a",
    account: "tenant-a",
    business: "business",
    project: "project-a",
};
const B: SiteGrant<'_> = SiteGrant {
    slug: "managed-b",
    account: "tenant-b",
    business: "business",
    project: "project-b",
};
const SIBLING: SiteGrant<'_> = SiteGrant {
    slug: "sibling-a",
    account: "tenant-a",
    business: "business",
    project: "sibling",
};

struct Fixture {
    root: Temporary,
    store: SiteStore,
    snapshot: PathBuf,
    first: String,
    other: String,
    sibling: String,
}

impl Fixture {
    fn new() -> Self {
        let root = Temporary(std::env::temp_dir().join(format!(
            "bapx-managed-site-test-{}",
            new_revision().unwrap()
        )));
        fs::create_dir(&root.0).unwrap();
        fs::set_permissions(&root.0, fs::Permissions::from_mode(0o700)).unwrap();
        let published = root.0.join("published");
        fs::create_dir(&published).unwrap();
        let snapshot = root.0.join("snapshot");
        fs::create_dir(&snapshot).unwrap();
        fs::write(snapshot.join("index.html"), "verified A").unwrap();
        fs::create_dir(snapshot.join("assets")).unwrap();
        fs::write(snapshot.join("assets/app.js"), "asset A").unwrap();
        let store = SiteStore::open(&published).unwrap();
        let first = store.publish(&snapshot, &A).unwrap();
        let other = store.publish(&snapshot, &B).unwrap();
        let sibling = store.publish(&snapshot, &SIBLING).unwrap();
        Self {
            root,
            store,
            snapshot,
            first,
            other,
            sibling,
        }
    }

    fn reopen(&self) -> SiteStore {
        SiteStore::open(&self.store.published).unwrap()
    }

    fn set_b(&self) {
        fs::write(self.snapshot.join("index.html"), "verified B").unwrap();
        fs::write(self.snapshot.join("assets/app.js"), "asset B").unwrap();
    }

    fn set_a(&self) {
        fs::write(self.snapshot.join("index.html"), "verified A").unwrap();
        fs::write(self.snapshot.join("assets/app.js"), "asset A").unwrap();
    }

    fn auth(&self, expected: &str, generation: &str) -> ManagedReleaseAuthorization {
        ManagedReleaseAuthorization {
            account: A.account.into(),
            business: A.business.into(),
            project: A.project.into(),
            site: A.slug.into(),
            generation: generation.into(),
            scope_fingerprint: "b".repeat(64),
            expected_current: expected.into(),
            approved_manifest: manifest(&open_reference(&self.snapshot).unwrap(), false).unwrap(),
            expires_at_unix: now().unwrap() + 3600,
        }
    }

    fn text(&self, grant: &SiteGrant<'_>) -> String {
        let mut asset = self
            .store
            .resolve(&format!("{}{}", grant.slug, SITE_SUFFIX), "/")
            .unwrap();
        let mut text = String::new();
        asset.file.read_to_string(&mut text).unwrap();
        text
    }
}

// This is synthetic evidence for the pure SiteStore contract, not native
// Hestia/HTTPS proof. No production constructor or native request exists.
fn evidence(
    auth: &ManagedReleaseAuthorization,
    intent: &ManagedReleaseIntent,
) -> VerifiedReleaseReadback {
    VerifiedReleaseReadback {
        site: auth.site.clone(),
        owner_identity: auth.owner_identity(),
        hostname: format!("{}{}", auth.site, SITE_SUFFIX),
        generation: auth.generation.clone(),
        scope_fingerprint: auth.scope_fingerprint.clone(),
        revision: intent.candidate_revision.clone(),
        manifest: intent.candidate_manifest.clone(),
        native_selected_verified: true,
        https_assets_verified: true,
    }
}

#[test]
fn prepared_revision_does_not_select_and_claim_survives_reopen() {
    let f = Fixture::new();
    f.set_b();
    let auth = f.auth(&f.first, &"1".repeat(32));
    let intent = f.store.prepare_managed(&f.snapshot, &auth).unwrap();
    assert_ne!(intent.candidate_revision, f.first);
    assert_eq!(f.store.confirmed_revision(&A).unwrap(), f.first);
    assert_eq!(f.text(&A), "verified A");
    assert!(f.store.publish(&f.snapshot, &A).is_err());
    let mut opened = File::open(
        f.store
            .published
            .join(A.slug)
            .join("revisions")
            .join(&intent.candidate_revision)
            .join("index.html"),
    )
    .unwrap();
    let mut content = String::new();
    opened.read_to_string(&mut content).unwrap();
    assert_eq!(content, "verified B");

    let reopened = f.reopen();
    assert_eq!(
        reopened
            .claim_managed(&auth, &intent.candidate_revision)
            .unwrap(),
        ClaimDisposition::ClaimedOnce
    );
    let restarted = f.reopen();
    assert_eq!(
        restarted
            .claim_managed(&auth, &intent.candidate_revision)
            .unwrap(),
        ClaimDisposition::ReadbackOnly
    );
    assert_eq!(restarted.confirmed_revision(&A).unwrap(), f.first);
    let proof = evidence(&auth, &intent);
    assert_eq!(
        restarted
            .finish_managed(&auth, &intent.candidate_revision, Some(&proof))
            .unwrap(),
        CommitDisposition::Committed
    );
    assert_eq!(f.text(&A), "verified B");
    assert_eq!(
        f.store.confirmed_revision(&A).unwrap(),
        intent.candidate_revision
    );
    assert!(
        f.store
            .claim_managed(&auth, &intent.candidate_revision)
            .is_err()
    );
    assert!(f.store.prepare_managed(&f.snapshot, &auth).is_err());
}

#[test]
fn absent_or_wrong_readback_blocks_without_retrying_a_claim() {
    for wrong_proof in [false, true] {
        let f = Fixture::new();
        f.set_b();
        let auth = f.auth(&f.first, &"1".repeat(32));
        let intent = f.store.prepare_managed(&f.snapshot, &auth).unwrap();
        assert_eq!(
            f.store
                .claim_managed(&auth, &intent.candidate_revision)
                .unwrap(),
            ClaimDisposition::ClaimedOnce
        );
        let restarted = f.reopen();
        let mut proof = evidence(&auth, &intent);
        proof.https_assets_verified = false;
        assert!(
            restarted
                .finish_managed(
                    &auth,
                    &intent.candidate_revision,
                    wrong_proof.then_some(&proof)
                )
                .is_err()
        );
        assert_eq!(
            f.reopen()
                .claim_managed(&auth, &intent.candidate_revision)
                .unwrap(),
            ClaimDisposition::Blocked
        );
        assert_eq!(f.store.confirmed_revision(&A).unwrap(), f.first);
        assert!(f.store.publish(&f.snapshot, &A).is_err());
        assert!(f.store.prepare_managed(&f.snapshot, &auth).is_err());
    }
}

#[test]
fn wrong_generation_expired_scope_and_manifest_drift_cannot_advance_current() {
    let f = Fixture::new();
    f.set_b();
    let auth = f.auth(&f.first, &"1".repeat(32));
    let intent = f.store.prepare_managed(&f.snapshot, &auth).unwrap();
    let mut replacement = f.auth(&f.first, &"2".repeat(32));
    assert!(
        f.store
            .claim_managed(&replacement, &intent.candidate_revision)
            .is_err()
    );
    replacement.generation = auth.generation.clone();
    replacement.expires_at_unix = 0;
    assert!(
        f.store
            .claim_managed(&replacement, &intent.candidate_revision)
            .is_err()
    );
    assert_eq!(
        f.store
            .claim_managed(&auth, &intent.candidate_revision)
            .unwrap(),
        ClaimDisposition::ClaimedOnce
    );
    let proof = evidence(&auth, &intent);
    assert!(
        f.store
            .finish_managed(&replacement, &intent.candidate_revision, Some(&proof))
            .is_err()
    );
    let candidate = f
        .store
        .published
        .join(A.slug)
        .join("revisions")
        .join(&intent.candidate_revision);
    fs::write(candidate.join("index.html"), "changed after approval").unwrap();
    assert!(
        f.store
            .finish_managed(&auth, &intent.candidate_revision, Some(&proof))
            .is_err()
    );
    assert_eq!(f.store.confirmed_revision(&A).unwrap(), f.first);
    assert_eq!(f.text(&A), "verified A");
}

#[test]
fn recover_after_pointer_cas_does_not_reselect_or_reissue() {
    let f = Fixture::new();
    f.set_b();
    let auth = f.auth(&f.first, &"1".repeat(32));
    let intent = f.store.prepare_managed(&f.snapshot, &auth).unwrap();
    assert_eq!(
        f.store
            .claim_managed(&auth, &intent.candidate_revision)
            .unwrap(),
        ClaimDisposition::ClaimedOnce
    );
    // Simulate a crash after durable pointer CAS but before journal cleanup.
    {
        let locked = f.store.lock_managed_site(&auth).unwrap();
        f.store
            .select_revision(&locked, &intent.candidate_revision)
            .unwrap();
    }
    let restarted = f.reopen();
    assert_eq!(
        restarted
            .claim_managed(&auth, &intent.candidate_revision)
            .unwrap(),
        ClaimDisposition::ReadbackOnly
    );
    let proof = evidence(&auth, &intent);
    assert_eq!(
        restarted
            .finish_managed(&auth, &intent.candidate_revision, Some(&proof))
            .unwrap(),
        CommitDisposition::AlreadySelected
    );
    assert_eq!(f.text(&A), "verified B");
    assert!(
        restarted
            .claim_managed(&auth, &intent.candidate_revision)
            .is_err()
    );
}

#[test]
fn two_concurrent_claimers_one_claim_and_rollback_uses_fresh_revision() {
    let f = Fixture::new();
    f.set_b();
    let auth = f.auth(&f.first, &"1".repeat(32));
    let intent = f.store.prepare_managed(&f.snapshot, &auth).unwrap();
    let barrier = std::sync::Barrier::new(2);
    let claims = std::thread::scope(|scope| {
        let claim = || {
            barrier.wait();
            f.store
                .claim_managed(&auth, &intent.candidate_revision)
                .unwrap()
        };
        let peer = scope.spawn(claim);
        [claim(), peer.join().unwrap()]
    });
    assert_eq!(
        claims
            .iter()
            .filter(|c| **c == ClaimDisposition::ClaimedOnce)
            .count(),
        1
    );
    assert_eq!(
        claims
            .iter()
            .filter(|c| **c == ClaimDisposition::ReadbackOnly)
            .count(),
        1
    );
    let proof = evidence(&auth, &intent);
    f.store
        .finish_managed(&auth, &intent.candidate_revision, Some(&proof))
        .unwrap();

    // Private state lives outside the immutable publication store.
    let private = f.root.0.join("private-tenant-a");
    fs::write(&private, "new business data written after B").unwrap();
    f.set_a();
    let rollback = f.auth(&intent.candidate_revision, &"2".repeat(32));
    let restored = f.store.prepare_managed(&f.snapshot, &rollback).unwrap();
    assert_ne!(restored.candidate_revision, f.first);
    assert_ne!(restored.candidate_revision, intent.candidate_revision);
    assert_eq!(restored.candidate_manifest, intent.prior_manifest);
    assert_eq!(
        f.store
            .claim_managed(&rollback, &restored.candidate_revision)
            .unwrap(),
        ClaimDisposition::ClaimedOnce
    );
    let proof = evidence(&rollback, &restored);
    f.store
        .finish_managed(&rollback, &restored.candidate_revision, Some(&proof))
        .unwrap();
    assert_eq!(f.text(&A), "verified A");
    assert_eq!(f.store.confirmed_revision(&B).unwrap(), f.other);
    assert_eq!(f.store.confirmed_revision(&SIBLING).unwrap(), f.sibling);
    assert_eq!(
        fs::read_to_string(&private).unwrap(),
        "new business data written after B"
    );
    assert!(f.store.prepare_managed(&f.snapshot, &auth).is_err());
    assert!(f.store.publish(&f.snapshot, &B).is_ok());
}

#[test]
fn private_journal_and_lock_links_or_permissions_fail_closed() {
    let f = Fixture::new();
    f.set_b();
    let auth = f.auth(&f.first, &"1".repeat(32));
    let intent = f.store.prepare_managed(&f.snapshot, &auth).unwrap();
    let site = f.store.published.join(A.slug);
    let journal = site.join(MANAGED_INTENT);
    let saved = site.join(".held-intent");
    fs::rename(&journal, &saved).unwrap();
    std::os::unix::fs::symlink(&saved, &journal).unwrap();
    assert!(
        f.store
            .claim_managed(&auth, &intent.candidate_revision)
            .is_err()
    );
    assert!(f.store.publish(&f.snapshot, &A).is_err());
    fs::remove_file(&journal).unwrap();
    fs::rename(saved, &journal).unwrap();
    fs::set_permissions(&journal, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(
        f.store
            .claim_managed(&auth, &intent.candidate_revision)
            .is_err()
    );
    fs::set_permissions(&journal, fs::Permissions::from_mode(0o600)).unwrap();
    let alias = site.join(".linked-intent");
    fs::hard_link(&journal, &alias).unwrap();
    assert!(
        f.store
            .claim_managed(&auth, &intent.candidate_revision)
            .is_err()
    );
    fs::remove_file(alias).unwrap();

    let lock = site.join(SITE_WRITER_LOCK);
    let held = site.join(".held-lock");
    fs::rename(&lock, &held).unwrap();
    std::os::unix::fs::symlink(&held, &lock).unwrap();
    assert!(
        f.store
            .claim_managed(&auth, &intent.candidate_revision)
            .is_err()
    );
    assert!(f.store.publish(&f.snapshot, &A).is_err());
    fs::remove_file(&lock).unwrap();
    fs::rename(held, &lock).unwrap();
    fs::set_permissions(&lock, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(
        f.store
            .claim_managed(&auth, &intent.candidate_revision)
            .is_err()
    );
    assert_eq!(f.store.confirmed_revision(&A).unwrap(), f.first);
}

#[test]
fn stale_uncooperative_selection_is_never_overwritten_by_cas() {
    let f = Fixture::new();
    f.set_b();
    let newer = f.store.publish(&f.snapshot, &A).unwrap();
    f.set_a();
    let auth = f.auth(&newer, &"1".repeat(32));
    let intent = f.store.prepare_managed(&f.snapshot, &auth).unwrap();
    assert_eq!(
        f.store
            .claim_managed(&auth, &intent.candidate_revision)
            .unwrap(),
        ClaimDisposition::ClaimedOnce
    );
    // Stand-in for an older binary/operator that ignores the managed lock.
    // Detect the conflict, but do not pretend this makes that writer safe.
    fs::write(
        f.store.published.join(A.slug).join("current"),
        format!("{}\n", f.first),
    )
    .unwrap();
    let proof = evidence(&auth, &intent);
    assert!(
        f.store
            .finish_managed(&auth, &intent.candidate_revision, Some(&proof))
            .is_err()
    );
    assert_eq!(f.store.confirmed_revision(&A).unwrap(), f.first);
    assert_eq!(f.text(&A), "verified A");
    assert!(f.store.publish(&f.snapshot, &A).is_err());
}

#[test]
fn wrong_owner_or_unapproved_manifest_cannot_reserve_site() {
    let f = Fixture::new();
    f.set_b();
    let mut auth = f.auth(&f.first, &"1".repeat(32));
    auth.account = B.account.into();
    assert!(f.store.prepare_managed(&f.snapshot, &auth).is_err());
    auth.account = A.account.into();
    auth.approved_manifest = "c".repeat(64);
    assert!(f.store.prepare_managed(&f.snapshot, &auth).is_err());
    assert_eq!(f.store.confirmed_revision(&A).unwrap(), f.first);
    assert!(!f.store.published.join(A.slug).join(MANAGED_INTENT).exists());
    assert!(
        f.store
            .resolve("managed-a.app.bapx.in", "/.managed-release-intent")
            .is_err()
    );
    assert!(
        f.store
            .resolve("managed-a.app.bapx.in", "/.site-release-lock")
            .is_err()
    );
}

#[test]
fn managed_claim_crash_worker() {
    let Ok(root) = std::env::var("BAPX_TEST_MANAGED_CLAIM_ROOT") else {
        return;
    };
    let root = PathBuf::from(root);
    assert!(root.starts_with(std::env::temp_dir()));
    assert!(
        root.file_name()
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("bapx-managed-site-test-")
    );
    assert_eq!(root.metadata().unwrap().mode() & 0o077, 0);
    let store = SiteStore::open(&root.join("published")).unwrap();
    let auth = ManagedReleaseAuthorization {
        account: A.account.into(),
        business: A.business.into(),
        project: A.project.into(),
        site: A.slug.into(),
        generation: "1".repeat(32),
        scope_fingerprint: "b".repeat(64),
        expected_current: std::env::var("BAPX_TEST_MANAGED_EXPECTED").unwrap(),
        approved_manifest: manifest(&open_reference(&root.join("snapshot")).unwrap(), false)
            .unwrap(),
        expires_at_unix: std::env::var("BAPX_TEST_MANAGED_EXPIRY")
            .unwrap()
            .parse()
            .unwrap(),
    };
    let candidate = std::env::var("BAPX_TEST_MANAGED_CANDIDATE").unwrap();
    assert_eq!(
        store.claim_managed(&auth, &candidate).unwrap(),
        ClaimDisposition::ClaimedOnce
    );
    // The claim is durable before this checkpoint. The supervisor kills us.
    let mut ready = create_file(&root.join("claim-durable"), 0o600).unwrap();
    ready.write_all(b"ready").unwrap();
    ready.sync_all().unwrap();
    sync_directory(&root).unwrap();
    std::thread::sleep(std::time::Duration::from_secs(30));
    panic!("crash supervisor did not stop the worker");
}

#[test]
fn process_kill_after_claim_recovers_readback_only() {
    use std::process::{Command, Stdio};
    use std::time::Duration;
    let f = Fixture::new();
    f.set_b();
    let auth = f.auth(&f.first, &"1".repeat(32));
    let intent = f.store.prepare_managed(&f.snapshot, &auth).unwrap();
    let mut child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "site_release::managed::tests::managed_claim_crash_worker",
        ])
        .env("BAPX_TEST_MANAGED_CLAIM_ROOT", &f.root.0)
        .env("BAPX_TEST_MANAGED_EXPECTED", &auth.expected_current)
        .env("BAPX_TEST_MANAGED_CANDIDATE", &intent.candidate_revision)
        .env("BAPX_TEST_MANAGED_EXPIRY", auth.expires_at_unix.to_string())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut ready = false;
    for _ in 0..100 {
        if f.root.0.join("claim-durable").exists() {
            ready = true;
            break;
        }
        if child.try_wait().unwrap().is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
    assert!(ready, "child did not reach durable claim checkpoint");
    assert_eq!(
        f.reopen()
            .claim_managed(&auth, &intent.candidate_revision)
            .unwrap(),
        ClaimDisposition::ReadbackOnly
    );
    assert_eq!(f.store.confirmed_revision(&A).unwrap(), f.first);
    assert!(f.store.publish(&f.snapshot, &A).is_err());
}
