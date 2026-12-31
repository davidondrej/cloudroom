//! Internal managed publication transaction primitives.
//!
//! There is deliberately no production authorization/readback issuer, native
//! writer or route. A future managed coordinator must independently fence old
//! and out-of-band writers, resolve a current paid site grant, and prove actual
//! native selection and HTTPS bytes. A persisted claim never authorizes retry.

use super::*;
use ring::digest;
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_INTENT_BYTES: u64 = 8 * 1024;

#[derive(PartialEq, Eq)]
struct ManagedReleaseAuthorization {
    account: String,
    business: String,
    project: String,
    site: String,
    generation: String,
    scope_fingerprint: String,
    expected_current: String,
    approved_manifest: String,
    expires_at_unix: u64,
}

// No constructor or deserializer. Unit tests can construct synthetic
// witnesses; an actual issuer requires separate authority and review.
impl ManagedReleaseAuthorization {
    fn grant(&self) -> SiteGrant<'_> {
        SiteGrant {
            account: &self.account,
            business: &self.business,
            project: &self.project,
            slug: &self.site,
        }
    }

    fn owner_identity(&self) -> String {
        format!("{}/{}/{}\n", self.account, self.business, self.project)
    }

    fn require_active(&self) -> io::Result<()> {
        validate_grant(&self.grant())?;
        if !generation(&self.generation)
            || !hash(&self.scope_fingerprint)
            || !revision_id(&self.expected_current)
            || !hash(&self.approved_manifest)
            || now()? >= self.expires_at_unix
        {
            return Err(denied());
        }
        Ok(())
    }
}

// This non-serializable, opaque evidence is separate from the durable
// intent. Production issuance must prove the mapped native owner, selected
// root and every manifest asset over strict HTTPS. Public values are not proof.
struct VerifiedReleaseReadback {
    site: String,
    owner_identity: String,
    hostname: String,
    generation: String,
    scope_fingerprint: String,
    revision: String,
    manifest: String,
    native_selected_verified: bool,
    https_assets_verified: bool,
}

impl VerifiedReleaseReadback {
    fn matches(&self, auth: &ManagedReleaseAuthorization, intent: &ManagedReleaseIntent) -> bool {
        self.site == auth.site
            && self.owner_identity == auth.owner_identity()
            && self.hostname == format!("{}{}", auth.site, SITE_SUFFIX)
            && self.generation == auth.generation
            && self.scope_fingerprint == auth.scope_fingerprint
            && self.revision == intent.candidate_revision
            && self.manifest == intent.candidate_manifest
            && self.native_selected_verified
            && self.https_assets_verified
    }
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Prepared,
    Claimed,
    Blocked,
}

/// The only additional durable site state. Candidate revision is the unique
/// operation identity; no separate run ledger or authorization registry.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ManagedReleaseIntent {
    version: u8,
    owner_identity: String,
    site: String,
    generation: String,
    scope_fingerprint: String,
    expires_at_unix: u64,
    prior_revision: String,
    prior_manifest: String,
    candidate_revision: String,
    candidate_manifest: String,
    phase: Phase,
}

impl ManagedReleaseIntent {
    fn valid(&self) -> bool {
        self.version == 1
            && slug(&self.site)
            && generation(&self.generation)
            && hash(&self.scope_fingerprint)
            && self.expires_at_unix != 0
            && revision_id(&self.prior_revision)
            && revision_id(&self.candidate_revision)
            && self.prior_revision != self.candidate_revision
            && hash(&self.prior_manifest)
            && hash(&self.candidate_manifest)
    }

    fn matches(&self, auth: &ManagedReleaseAuthorization, candidate: &str) -> bool {
        self.valid()
            && self.site == auth.site
            && self.owner_identity == auth.owner_identity()
            && self.generation == auth.generation
            && self.scope_fingerprint == auth.scope_fingerprint
            && self.expires_at_unix == auth.expires_at_unix
            && self.prior_revision == auth.expected_current
            && self.candidate_revision == candidate
            && self.candidate_manifest == auth.approved_manifest
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ClaimDisposition {
    ClaimedOnce,
    ReadbackOnly,
    Blocked,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CommitDisposition {
    Committed,
    AlreadySelected,
}

fn denied() -> io::Error {
    io::Error::from(io::ErrorKind::PermissionDenied)
}

fn now() -> io::Result<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs())
        .map_err(|_| denied())
}

fn generation(value: &str) -> bool {
    revision_id(value) && value.bytes().any(|byte| byte != b'0')
}

fn hash(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Stream and hash the same bounded, sorted, regular static assets. The
/// protected per-revision ownership record is verified separately and never
/// treated as an asset. No private state or duplicate manifest is published.
fn manifest(root: &File, has_binding: bool) -> io::Result<String> {
    let mut context = digest::Context::new(&digest::SHA256);
    context.update(b"bapx-static-release-v1\0");
    manifest_dir(
        root,
        "",
        0,
        has_binding,
        &mut Budget::default(),
        &mut context,
    )?;
    Ok(hex(context.finish().as_ref()))
}

fn manifest_dir(
    directory: &File,
    prefix: &str,
    depth: usize,
    has_binding: bool,
    budget: &mut Budget,
    context: &mut digest::Context,
) -> io::Result<()> {
    if depth > MAX_DEPTH {
        return Err(invalid("Website manifest exceeds depth"));
    }
    let before_dir = directory.metadata()?;
    if !before_dir.is_dir() {
        return Err(invalid("Website manifest entry is not a directory"));
    }
    let mut names = Vec::new();
    for entry in fs::read_dir(ref_path(directory))? {
        let name = entry?
            .file_name()
            .into_string()
            .map_err(|_| invalid("Website manifest path must be UTF-8"))?;
        if has_binding && depth == 0 && name == ".bapx-owner" {
            continue;
        }
        if !component(&name) {
            return Err(invalid("Website manifest has unsupported path"));
        }
        budget.entries += 1;
        if budget.entries > MAX_ENTRIES {
            return Err(invalid("Website manifest exceeds entry count"));
        }
        names.push(name);
    }
    names.sort_unstable();
    for name in names {
        let entry = child(directory, &name)?;
        let before = entry.metadata()?;
        if before.dev() != before_dir.dev() {
            return Err(invalid("Website manifest cannot include mounted content"));
        }
        let path = if prefix.is_empty() {
            name.clone()
        } else {
            format!("{prefix}/{name}")
        };
        if before.is_dir() {
            manifest_dir(&entry, &path, depth + 1, false, budget, context)?;
            continue;
        }
        let limit = (MAX_RELEASE_BYTES - budget.bytes).min(MAX_FILE_BYTES);
        if !before.is_file()
            || before.nlink() != 1
            || php_runtime_source(&name)
            || before.len() > limit
        {
            return Err(invalid("Invalid website manifest asset"));
        }
        let reader = File::open(ref_path(&entry))?;
        let mut bytes = digest::Context::new(&digest::SHA256);
        let mut size = 0;
        let mut buffer = [0u8; 16 * 1024];
        let mut input = (&reader).take(limit + 1);
        loop {
            let count = input.read(&mut buffer)?;
            if count == 0 {
                break;
            }
            size += count as u64;
            bytes.update(&buffer[..count]);
        }
        if size > limit
            || size != before.len()
            || file_stamp(&before) != file_stamp(&reader.metadata()?)
        {
            return Err(invalid("Website manifest changed during verification"));
        }
        context.update(&(path.len() as u32).to_be_bytes());
        context.update(path.as_bytes());
        context.update(&size.to_be_bytes());
        context.update(bytes.finish().as_ref());
        budget.bytes += size;
    }
    if file_stamp(&before_dir) != file_stamp(&directory.metadata()?) {
        return Err(invalid(
            "Website manifest directory changed during verification",
        ));
    }
    Ok(())
}

fn revision_manifest(locked: &LockedSite, revision: &str, owner: &str) -> io::Result<String> {
    if !revision_id(revision) {
        return Err(invalid("Invalid managed release revision"));
    }
    let revisions = child_directory(&locked.directory, "revisions")?;
    let entry = child_directory(&revisions, revision)?;
    let binding = open_reference(&ref_path(&entry).join(".bapx-owner"))?;
    if SiteStore::read_owner(&binding)? != owner {
        return Err(denied());
    }
    let index = child(&entry, "index.html")?;
    let metadata = index.metadata()?;
    if !metadata.is_file() || metadata.nlink() != 1 || metadata.len() > MAX_FILE_BYTES {
        return Err(missing());
    }
    manifest(&entry, true)
}

fn confirmed(locked: &LockedSite, owner: &str) -> io::Result<String> {
    match SiteStore::inspect_index(&locked.directory, owner)? {
        (revision, true) => Ok(revision),
        _ => Err(missing()),
    }
}

fn read_intent(locked: &LockedSite) -> io::Result<ManagedReleaseIntent> {
    let path = locked.path().join(MANAGED_INTENT);
    let file = open_reference(&path)?;
    let metadata = file.metadata()?;
    // SAFETY: geteuid has no arguments and does not modify process state.
    let uid = unsafe { libc::geteuid() };
    if !metadata.is_file()
        || metadata.uid() != uid
        || metadata.mode() & 0o077 != 0
        || metadata.nlink() != 1
        || metadata.len() > MAX_INTENT_BYTES
    {
        return Err(denied());
    }
    let reader = File::open(ref_path(&file))?;
    let mut bytes = Vec::new();
    (&reader)
        .take(MAX_INTENT_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 != metadata.len()
        || file_stamp(&metadata) != file_stamp(&reader.metadata()?)
        || file_stamp(&metadata) != file_stamp(&fs::symlink_metadata(&path)?)
    {
        return Err(denied());
    }
    let intent: ManagedReleaseIntent = serde_json::from_slice(&bytes)
        .map_err(|_| invalid("Invalid managed release reservation"))?;
    if !intent.valid() || intent.owner_identity != SiteStore::owner(&locked.directory)? {
        return Err(denied());
    }
    Ok(intent)
}

fn write_intent(locked: &LockedSite, intent: &ManagedReleaseIntent) -> io::Result<()> {
    locked.ensure_current()?;
    let data =
        serde_json::to_vec(intent).map_err(|_| invalid("Invalid managed release reservation"))?;
    if data.len() as u64 > MAX_INTENT_BYTES || !intent.valid() {
        return Err(invalid("Invalid managed release reservation"));
    }
    let temporary = Temporary(
        locked
            .path()
            .join(format!(".managed-intent-{}", new_revision()?)),
    );
    let mut file = create_file(&temporary.0, 0o600)?;
    file.write_all(&data)?;
    file.sync_all()?;
    locked.ensure_current()?;
    fs::rename(&temporary.0, locked.path().join(MANAGED_INTENT))?;
    sync_directory(&locked.path())
}

fn block(locked: &LockedSite, intent: &mut ManagedReleaseIntent) -> io::Result<()> {
    intent.phase = Phase::Blocked;
    write_intent(locked, intent)
}

fn verify_manifests(locked: &LockedSite, intent: &ManagedReleaseIntent) -> io::Result<()> {
    if revision_manifest(locked, &intent.prior_revision, &intent.owner_identity)?
        != intent.prior_manifest
        || revision_manifest(locked, &intent.candidate_revision, &intent.owner_identity)?
            != intent.candidate_manifest
    {
        return Err(denied());
    }
    Ok(())
}

impl SiteStore {
    fn lock_managed_site(&self, auth: &ManagedReleaseAuthorization) -> io::Result<LockedSite> {
        auth.require_active()?;
        let root = open_reference(&self.published)?;
        let site = child_directory(&root, &auth.site)?;
        let owner = auth.owner_identity();
        if Self::owner(&site)? != owner {
            return Err(denied());
        }
        let locked = LockedSite::acquire(site)?;
        if Self::owner(&locked.directory)? != owner {
            return Err(denied());
        }
        locked.ensure_named(&self.published.join(&auth.site))?;
        Ok(locked)
    }

    fn prepare_managed(
        &self,
        snapshot: &Path,
        auth: &ManagedReleaseAuthorization,
    ) -> io::Result<ManagedReleaseIntent> {
        let locked = self.lock_managed_site(auth)?;
        locked.require_unreserved()?;
        let owner = auth.owner_identity();
        let prior_revision = confirmed(&locked, &owner)?;
        if prior_revision != auth.expected_current {
            return Err(denied());
        }
        let prior_manifest = revision_manifest(&locked, &prior_revision, &owner)?;
        locked.ensure_named(&self.published.join(&auth.site))?;
        let candidate_revision = self.prepare_revision(snapshot, &locked.path(), &owner)?;
        let candidate_manifest = revision_manifest(&locked, &candidate_revision, &owner)?;
        if candidate_manifest != auth.approved_manifest {
            return Err(denied());
        }
        auth.require_active()?;
        let intent = ManagedReleaseIntent {
            version: 1,
            owner_identity: owner,
            site: auth.site.clone(),
            generation: auth.generation.clone(),
            scope_fingerprint: auth.scope_fingerprint.clone(),
            expires_at_unix: auth.expires_at_unix,
            prior_revision,
            prior_manifest,
            candidate_revision,
            candidate_manifest,
            phase: Phase::Prepared,
        };
        locked.ensure_named(&self.published.join(&auth.site))?;
        write_intent(&locked, &intent)?;
        Ok(intent)
    }

    fn claim_managed(
        &self,
        auth: &ManagedReleaseAuthorization,
        candidate: &str,
    ) -> io::Result<ClaimDisposition> {
        let locked = self.lock_managed_site(auth)?;
        let mut intent = read_intent(&locked)?;
        if !intent.matches(auth, candidate) {
            return Err(denied());
        }
        if intent.phase == Phase::Blocked {
            return Ok(ClaimDisposition::Blocked);
        }
        let current = confirmed(&locked, &intent.owner_identity)?;
        if current != intent.prior_revision
            && !(intent.phase == Phase::Claimed && current == intent.candidate_revision)
        {
            block(&locked, &mut intent)?;
            return Err(denied());
        }
        if verify_manifests(&locked, &intent).is_err() {
            block(&locked, &mut intent)?;
            return Err(denied());
        }
        if intent.phase == Phase::Claimed {
            // Even if the prior site is still served, the earlier dispatch
            // might have escaped before the crash. Never claim again.
            return Ok(ClaimDisposition::ReadbackOnly);
        }
        auth.require_active()?;
        intent.phase = Phase::Claimed;
        locked.ensure_named(&self.published.join(&auth.site))?;
        write_intent(&locked, &intent)?;
        Ok(ClaimDisposition::ClaimedOnce)
    }

    fn finish_managed(
        &self,
        auth: &ManagedReleaseAuthorization,
        candidate: &str,
        readback: Option<&VerifiedReleaseReadback>,
    ) -> io::Result<CommitDisposition> {
        let locked = self.lock_managed_site(auth)?;
        let mut intent = read_intent(&locked)?;
        if !intent.matches(auth, candidate) || intent.phase != Phase::Claimed {
            return Err(denied());
        }
        if !readback.is_some_and(|proof| proof.matches(auth, &intent))
            || verify_manifests(&locked, &intent).is_err()
        {
            block(&locked, &mut intent)?;
            return Err(denied());
        }
        let current = confirmed(&locked, &intent.owner_identity)?;
        auth.require_active()?;
        locked.ensure_named(&self.published.join(&auth.site))?;
        let result = if current == intent.prior_revision {
            // This is a compare-and-select among cooperating SiteStore
            // writers. It cannot fence an older binary or out-of-band panel.
            self.select_revision(&locked, &intent.candidate_revision)?;
            CommitDisposition::Committed
        } else if current == intent.candidate_revision {
            // Crash after the durable pointer write. Do not reselect.
            CommitDisposition::AlreadySelected
        } else {
            block(&locked, &mut intent)?;
            return Err(denied());
        };
        if confirmed(&locked, &intent.owner_identity)? != intent.candidate_revision {
            block(&locked, &mut intent)?;
            return Err(denied());
        }
        // An expired scope after a committed pointer never receives success.
        // Retain the intent for separately authorized operator reconciliation.
        auth.require_active()?;
        locked.ensure_named(&self.published.join(&auth.site))?;
        fs::remove_file(locked.path().join(MANAGED_INTENT))?;
        sync_directory(&locked.path())?;
        Ok(result)
    }
}

#[cfg(test)]
#[path = "managed_tests.rs"]
mod tests;
