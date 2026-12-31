//! Linux static publication through an operator-assigned project grant.

use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::{
        fd::AsRawFd,
        unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    },
    path::{Path, PathBuf},
};

const SITE_SUFFIX: &str = ".app.bapx.in";
const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_RELEASE_BYTES: u64 = 128 * 1024 * 1024;
const MAX_ENTRIES: usize = 8192;
const MAX_DEPTH: usize = 12;
const SITE_WRITER_LOCK: &str = ".site-release-lock";
const MANAGED_INTENT: &str = ".managed-release-intent";

// Internal transaction primitives have no production authorization issuer or
// native switch adapter. A reviewed future managed writer must supply both.
#[allow(dead_code)]
mod managed;
const USAGE: &str = "Usage: cloudroom publish-site stage USERS_ROOT SNAPSHOT SLUG ACCOUNT BUSINESS PROJECT\n       cloudroom publish-site release SNAPSHOT RELEASE_ROOT SLUG ACCOUNT BUSINESS PROJECT\n       cloudroom publish-site status RELEASE_ROOT SLUG ACCOUNT BUSINESS PROJECT";

/// Taken from the operator's authorization mapping, never from an HTTP request.
pub struct SiteGrant<'a> {
    pub slug: &'a str,
    pub account: &'a str,
    pub business: &'a str,
    pub project: &'a str,
}

pub struct SiteStore {
    published: PathBuf,
}

pub struct SiteAsset {
    pub file: File,
    pub length: u64,
    pub path: PathBuf,
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

fn missing() -> io::Error {
    io::Error::from(io::ErrorKind::NotFound)
}

fn slug(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 63
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value.as_bytes()[value.len() - 1].is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
}

fn component(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 255
        && !value.starts_with('.')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
}

/// Static releases never execute PHP. Do not publish known PHP-family source
/// as an ordinary downloadable asset merely because it has no registered MIME
/// type. Explicit documentation such as example.php.txt remains a static file.
fn php_runtime_source(name: &str) -> bool {
    let Some((_, extension)) = name.rsplit_once('.') else {
        return false;
    };
    let extension = extension.to_ascii_lowercase();
    matches!(
        extension.as_str(),
        "php" | "phtml" | "pht" | "phtm" | "phar" | "phps"
    ) || extension.strip_prefix("php").is_some_and(|version| {
        !version.is_empty() && version.bytes().all(|byte| byte.is_ascii_digit())
    })
}

fn revision_id(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn new_revision() -> io::Result<String> {
    let mut bytes = [0u8; 16];
    File::open("/dev/urandom")?.read_exact(&mut bytes)?;
    Ok(bytes.map(|byte| format!("{byte:02x}")).join(""))
}

fn ref_path(file: &File) -> PathBuf {
    PathBuf::from(format!("/proc/self/fd/{}", file.as_raw_fd()))
}

fn open_reference(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_NOFOLLOW)
        .open(path)
}

fn child(directory: &File, name: &str) -> io::Result<File> {
    if !component(name) {
        return Err(invalid("Unsupported site path"));
    }
    open_reference(&ref_path(directory).join(name))
}

fn child_directory(directory: &File, name: &str) -> io::Result<File> {
    let entry = child(directory, name)?;
    if !entry.metadata()?.is_dir() {
        return Err(invalid("Site path is not a real directory"));
    }
    Ok(entry)
}

fn file_stamp(metadata: &fs::Metadata) -> (u64, u64, i64, i64, i64, i64, u64) {
    (
        metadata.ino(),
        metadata.dev(),
        metadata.mtime(),
        metadata.mtime_nsec(),
        metadata.ctime(),
        metadata.ctime_nsec(),
        metadata.nlink(),
    )
}

fn create_file(path: &Path, mode: u32) -> io::Result<File> {
    OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(mode)
        .open(path)
}

fn sync_directory(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}

struct Temporary(PathBuf);

impl Temporary {
    fn keep(mut self) {
        self.0.clear();
    }
}

impl Drop for Temporary {
    fn drop(&mut self) {
        if self.0.as_os_str().is_empty() {
            return;
        }
        if self.0.is_dir() {
            let _ = fs::remove_dir_all(&self.0);
        } else {
            let _ = fs::remove_file(&self.0);
        }
    }
}

/// All current SiteStore writers acquire the same persistent per-site lock.
/// A first site creates the lock inside its hidden staging directory before
/// the atomic rename, so the winning directory carries the same lock inode.
struct LockedSite {
    directory: File,
    lock: File,
}

impl LockedSite {
    fn acquire(directory: File) -> io::Result<Self> {
        let metadata = directory.metadata()?;
        // SAFETY: geteuid has no arguments and does not modify process state.
        let uid = unsafe { libc::geteuid() };
        if !metadata.is_dir() || metadata.uid() != uid || metadata.mode() & 0o022 != 0 {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        let path = ref_path(&directory).join(SITE_WRITER_LOCK);
        let lock = OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)?;
        let before = lock.metadata()?;
        if !before.is_file()
            || before.uid() != uid
            || before.mode() & 0o077 != 0
            || before.nlink() != 1
        {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        lock.lock()?;
        // Reject a replaced or linked lock after waiting. Never publish with
        // a best-effort or missing lock, and never remove the persistent file.
        if file_stamp(&fs::symlink_metadata(&path)?) != file_stamp(&before)
            || file_stamp(&lock.metadata()?) != file_stamp(&before)
        {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        lock.sync_all()?;
        sync_directory(&ref_path(&directory))?;
        Ok(Self { directory, lock })
    }

    fn path(&self) -> PathBuf {
        ref_path(&self.directory)
    }

    // A cooperating writer never unlinks the lock. Detect replaced or
    // permission-changed lock files before any further durable state change.
    fn ensure_current(&self) -> io::Result<()> {
        let locked = self.lock.metadata()?;
        let current = fs::symlink_metadata(self.path().join(SITE_WRITER_LOCK))?;
        if !current.is_file()
            || locked.nlink() != 1
            || locked.mode() & 0o077 != 0
            || current.uid() != self.directory.metadata()?.uid()
            || file_stamp(&current) != file_stamp(&locked)
        {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        Ok(())
    }

    fn ensure_named(&self, site: &Path) -> io::Result<()> {
        let named = open_reference(site)?.metadata()?;
        let locked = self.directory.metadata()?;
        if !named.is_dir() || named.dev() != locked.dev() || named.ino() != locked.ino() {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        self.ensure_current()
    }

    fn require_unreserved(&self) -> io::Result<()> {
        match fs::symlink_metadata(self.path().join(MANAGED_INTENT)) {
            Ok(_) => Err(io::Error::new(
                io::ErrorKind::WouldBlock,
                "Website publication has a pending managed release",
            )),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }
}

#[derive(Default)]
struct Budget {
    bytes: u64,
    entries: usize,
}

pub fn is_site_host(name: &str) -> bool {
    name.trim_end_matches('.').ends_with(SITE_SUFFIX)
}

pub fn cli(args: &[String]) -> io::Result<()> {
    if matches!(args, [arg] if arg == "--help") {
        println!("{USAGE}");
        return Ok(());
    }
    if let [operation, root, slug, account, business, project] = args
        && operation == "status"
    {
        let grant = SiteGrant {
            slug,
            account,
            business,
            project,
        };
        let store = SiteStore::open(Path::new(root))?;
        match store.active_revision(&grant)? {
            Some(revision) => {
                println!("Published snapshot for https://{slug}{SITE_SUFFIX}/: {revision}");
                println!("Public reachability is not checked.");
            }
            None => println!("No published snapshot for this site."),
        }
        return Ok(());
    }
    let [operation, source, target, slug, account, business, project] = args else {
        return Err(invalid(USAGE));
    };
    let grant = SiteGrant {
        slug,
        account,
        business,
        project,
    };
    match operation.as_str() {
        "stage" => stage(Path::new(source), Path::new(target), &grant)?,
        "release" => {
            let store = SiteStore::open(Path::new(target))?;
            let revision = store.publish(Path::new(source), &grant)?;
            println!("https://{slug}{SITE_SUFFIX}/ {revision}");
        }
        _ => return Err(invalid(USAGE)),
    }
    Ok(())
}

fn validate_grant(grant: &SiteGrant<'_>) -> io::Result<()> {
    if slug(grant.slug)
        && [grant.account, grant.business, grant.project]
            .iter()
            .all(|part| component(part))
    {
        Ok(())
    } else {
        Err(invalid("Invalid website grant"))
    }
}

fn separate(first: &Path, second: &Path) -> io::Result<()> {
    if first.starts_with(second) || second.starts_with(first) {
        return Err(invalid(
            "Website release storage and workspace output must be separate",
        ));
    }
    Ok(())
}

fn new_snapshot(source: &File, destination: &Path) -> io::Result<Temporary> {
    fs::create_dir(destination)?;
    let stage = Temporary(destination.into());
    fs::set_permissions(&stage.0, fs::Permissions::from_mode(0o755))?;
    copy_build(source, &stage.0, 0, &mut Budget::default())?;
    if !stage.0.join("index.html").is_file() {
        return Err(invalid("The built static site must contain an index.html"));
    }
    Ok(stage)
}

/// Copy the grant's build output into a protected, operator-created directory
/// before the Docker daemon resolves its bind-mount source.
pub fn stage(users_root: &Path, destination: &Path, grant: &SiteGrant<'_>) -> io::Result<()> {
    validate_grant(grant)?;
    let users = open_reference(users_root)?;
    if !users.metadata()?.is_dir() {
        return Err(invalid("Workspace source root must be a real directory"));
    }
    let parent = destination
        .parent()
        .ok_or_else(|| invalid("Snapshot destination must have an operator-owned parent"))?;
    let parent = parent.canonicalize()?;
    if parent.metadata()?.mode() & 0o077 != 0 {
        return Err(invalid("Snapshot parent must be private (0700)"));
    }
    let name = destination
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| component(name))
        .ok_or_else(|| invalid("Invalid snapshot name"))?;
    let destination = parent.join(name);
    separate(&ref_path(&users).canonicalize()?, &destination)?;
    let account = child_directory(&users, grant.account)?;
    let business = child_directory(&account, grant.business)?;
    let projects = child_directory(&business, "projects")?;
    let project = child_directory(&projects, grant.project)?;
    let output = child_directory(&project, "dist")?;
    let snapshot = new_snapshot(&output, &destination)?;
    sync_directory(&parent)?;
    // The operator retains the completed snapshot until Docker exits.
    snapshot.keep();
    Ok(())
}

fn copy_build(source: &File, target: &Path, depth: usize, budget: &mut Budget) -> io::Result<()> {
    if depth > MAX_DEPTH {
        return Err(invalid("Site exceeds maximum directory depth"));
    }
    let metadata = source.metadata()?;
    let directory = ref_path(source);
    for entry in fs::read_dir(directory)? {
        budget.entries += 1;
        if budget.entries > MAX_ENTRIES {
            return Err(invalid("Site exceeds maximum entry count"));
        }
        let entry = entry?;
        let name = entry.file_name();
        let name = name
            .to_str()
            .ok_or_else(|| invalid("Site path must be UTF-8"))?;
        let input = child(source, name)?;
        let before = input.metadata()?;
        if before.dev() != metadata.dev() {
            return Err(invalid("Site cannot contain mounted content"));
        }
        let output = target.join(name);
        if before.is_dir() {
            fs::create_dir(&output)?;
            fs::set_permissions(&output, fs::Permissions::from_mode(0o755))?;
            copy_build(&input, &output, depth + 1, budget)?;
            continue;
        }
        if !before.is_file() || before.nlink() != 1 {
            return Err(invalid("Site can contain only regular, unlinked files"));
        }
        if php_runtime_source(name) {
            return Err(invalid("PHP source requires a dynamic hosting target"));
        }
        let remaining = MAX_RELEASE_BYTES - budget.bytes;
        let limit = remaining.min(MAX_FILE_BYTES);
        if before.len() > limit {
            return Err(invalid("Site exceeds maximum file or release size"));
        }
        // Open only the checked inode. A rename to a symlink cannot redirect this read.
        let reader = File::open(ref_path(&input))?;
        let mut file = create_file(&output, 0o644)?;
        file.set_permissions(fs::Permissions::from_mode(0o644))?;
        let size = io::copy(&mut (&reader).take(limit + 1), &mut file)?;
        let after = reader.metadata()?;
        if size > limit || size != before.len() || file_stamp(&before) != file_stamp(&after) {
            return Err(invalid("Build output changed during publication"));
        }
        file.sync_all()?;
        budget.bytes += size;
    }
    if file_stamp(&metadata) != file_stamp(&source.metadata()?) {
        return Err(invalid("Build directory changed during publication"));
    }
    sync_directory(target)
}

fn selected_revision(site: &File) -> io::Result<(String, File)> {
    let pointer = child(site, "current").map_err(|_| missing())?;
    let metadata = pointer.metadata()?;
    if !metadata.is_file() || metadata.nlink() != 1 || metadata.len() != 33 {
        return Err(missing());
    }
    let mut current = String::new();
    File::open(ref_path(&pointer))?
        .take(33)
        .read_to_string(&mut current)?;
    let revision = current
        .strip_suffix('\n')
        .filter(|id| revision_id(id))
        .ok_or_else(missing)?;
    let revisions = child_directory(site, "revisions").map_err(|_| missing())?;
    let entry = child_directory(&revisions, revision).map_err(|_| missing())?;
    Ok((revision.to_owned(), entry))
}

impl SiteStore {
    /// The public reader receives only this separate publication store.
    pub fn open(published_root: &Path) -> io::Result<Self> {
        let published = open_reference(published_root)?;
        let metadata = published.metadata()?;
        if !metadata.is_dir() || metadata.mode() & 0o022 != 0 {
            return Err(invalid(
                "Website publication storage must be a real directory owned by the operator",
            ));
        }
        Ok(Self {
            published: published_root.canonicalize()?,
        })
    }

    /// Promote a validated build from the operator's protected staging area.
    pub fn publish(&self, snapshot: &Path, grant: &SiteGrant<'_>) -> io::Result<String> {
        validate_grant(grant)?;
        let site = self.published.join(grant.slug);
        let identity = format!("{}/{}/{}\n", grant.account, grant.business, grant.project);
        if site.try_exists()? {
            return self.update_release(snapshot, &site, &identity);
        }

        // Keep the entire first release out of the reader's namespace until its
        // owner, selected revision and index are all durable.
        let first = self.published.join(format!(".site-{}", new_revision()?));
        fs::create_dir(&first)?;
        let first = Temporary(first);
        let locked = LockedSite::acquire(open_reference(&first.0)?)?;
        locked.require_unreserved()?;
        let mut owner = create_file(&locked.path().join("owner"), 0o600)?;
        owner.write_all(identity.as_bytes())?;
        owner.sync_all()?;
        let revision = self.write_revision(snapshot, &locked, &identity)?;
        match fs::rename(&first.0, &site) {
            Ok(()) => {
                sync_directory(&self.published)?;
                Ok(revision)
            }
            Err(error) if matches!(error.raw_os_error(), Some(libc::ENOTEMPTY | libc::EEXIST)) => {
                // Another first publication won. Enforce its ownership.
                self.update_release(snapshot, &site, &identity)
            }
            Err(error) => Err(error),
        }
    }

    fn update_release(&self, snapshot: &Path, site: &Path, identity: &str) -> io::Result<String> {
        let directory = open_reference(site)?;
        if !directory.metadata()?.is_dir() || Self::owner(&directory)? != identity {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        let locked = LockedSite::acquire(directory)?;
        locked.require_unreserved()?;
        if Self::owner(&locked.directory)? != identity {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        locked.ensure_named(site)?;
        let revision = self.write_revision(snapshot, &locked, identity)?;
        locked.ensure_named(site)?;
        Ok(revision)
    }

    fn write_revision(
        &self,
        snapshot: &Path,
        locked: &LockedSite,
        identity: &str,
    ) -> io::Result<String> {
        locked.ensure_current()?;
        let revision = self.prepare_revision(snapshot, &locked.path(), identity)?;
        locked.ensure_current()?;
        locked.require_unreserved()?;
        if Self::owner(&locked.directory)? != identity {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        self.select_revision(locked, &revision)?;
        Ok(revision)
    }

    /// Copy an approved immutable revision without changing the reader's
    /// pointer. The caller owns the persistent site writer lock.
    fn prepare_revision(&self, snapshot: &Path, site: &Path, identity: &str) -> io::Result<String> {
        let source = open_reference(snapshot)?;
        if !source.metadata()?.is_dir() {
            return Err(invalid("Website snapshot must be a real directory"));
        }
        separate(&ref_path(&source).canonicalize()?, &self.published)?;

        let revisions = site.join("revisions");
        match fs::create_dir(&revisions) {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
            Err(error) => return Err(error),
        }
        let directory = open_reference(&revisions)?;
        if !directory.metadata()?.is_dir() {
            return Err(invalid("Website revisions must be a real directory"));
        }
        let revisions = ref_path(&directory);
        let revision = new_revision()?;
        let staged = new_snapshot(&source, &revisions.join(format!(".build-{revision}")))?;

        // Dot-prefixed names are rejected in both workspace inputs and public
        // requests. Record the operator-supplied grant beside this snapshot.
        let mut binding = create_file(&staged.0.join(".bapx-owner"), 0o600)?;
        binding.write_all(identity.as_bytes())?;
        binding.sync_all()?;
        sync_directory(&staged.0)?;
        fs::rename(&staged.0, revisions.join(&revision))?;
        sync_directory(&revisions)?;
        Ok(revision)
    }

    fn select_revision(&self, locked: &LockedSite, revision: &str) -> io::Result<()> {
        if !revision_id(revision) {
            return Err(invalid("Invalid website release revision"));
        }
        locked.ensure_current()?;
        let site = locked.path();
        let revisions = child_directory(&locked.directory, "revisions")?;
        let entry = child_directory(&revisions, revision)?;
        let index = child(&entry, "index.html")?;
        let metadata = index.metadata()?;
        if !metadata.is_file() || metadata.nlink() != 1 || metadata.len() > MAX_FILE_BYTES {
            return Err(missing());
        }
        // A prior crash may have left a temporary pointer for this same
        // prepared revision. Use a fresh hidden name, never delete that state.
        let pointer = Temporary(site.join(format!(".current-{revision}-{}", new_revision()?)));
        let mut pointer_file = create_file(&pointer.0, 0o644)?;
        writeln!(pointer_file, "{revision}")?;
        pointer_file.sync_all()?;
        fs::rename(&pointer.0, site.join("current"))?;
        sync_directory(&site)?;
        Ok(())
    }

    /// Inspect the local release store for an operator-approved binding.
    /// This neither checks public routing nor contacts the site's HTTPS origin.
    pub fn active_revision(&self, grant: &SiteGrant<'_>) -> io::Result<Option<String>> {
        self.scoped_revision(grant)
            .map(|result| result.map(|(revision, _)| revision))
    }

    /// Connectors can report only a release with its own matching ownership record.
    pub(crate) fn confirmed_revision(&self, grant: &SiteGrant<'_>) -> io::Result<String> {
        match self.scoped_revision(grant)? {
            Some((revision, true)) => Ok(revision),
            _ => Err(missing()),
        }
    }

    fn scoped_revision(&self, grant: &SiteGrant<'_>) -> io::Result<Option<(String, bool)>> {
        validate_grant(grant)?;
        let directory = open_reference(&self.published)?;
        let site = match child_directory(&directory, grant.slug) {
            Ok(site) => site,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };

        let expected = format!("{}/{}/{}\n", grant.account, grant.business, grant.project);
        if Self::owner(&site)? != expected {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }

        Self::inspect_index(&site, &expected).map(Some)
    }

    /// Read the routed pilot's selected index for an authenticated operator.
    pub(crate) fn pilot_revision(&self) -> io::Result<Option<(String, bool)>> {
        let root = open_reference(&self.published)?;
        match child_directory(&root, "sandbox-check") {
            Ok(site) => {
                let owner = Self::owner(&site)?;
                Self::inspect_index(&site, &owner).map(Some)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn owner(site: &File) -> io::Result<String> {
        let owner = child(site, "owner")?;
        Self::read_owner(&owner)
    }

    fn read_owner(owner: &File) -> io::Result<String> {
        let metadata = owner.metadata()?;
        // Three 255-byte components, two slashes and a newline.
        const MAX_IDENTITY: u64 = 768;
        if !metadata.is_file() || metadata.nlink() != 1 || metadata.len() > MAX_IDENTITY {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        let mut identity = String::new();
        File::open(ref_path(owner))?
            .take(MAX_IDENTITY + 1)
            .read_to_string(&mut identity)?;
        let parts: Vec<_> = identity
            .strip_suffix('\n')
            .unwrap_or("")
            .split('/')
            .collect();
        if parts.len() != 3 || !parts.into_iter().all(component) {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        Ok(identity)
    }

    fn inspect_index(site: &File, owner: &str) -> io::Result<(String, bool)> {
        let (revision, entry) = selected_revision(site)?;
        let index = child(&entry, "index.html")?;
        let metadata = index.metadata()?;
        if !metadata.is_file() || metadata.nlink() != 1 || metadata.len() > MAX_FILE_BYTES {
            return Err(missing());
        }
        File::open(ref_path(&index))?;
        let confirmed = match open_reference(&ref_path(&entry).join(".bapx-owner")) {
            Ok(binding) if Self::read_owner(&binding)? == owner => true,
            Ok(_) => return Err(io::Error::from(io::ErrorKind::PermissionDenied)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => false,
            Err(error) => return Err(error),
        };
        Ok((revision, confirmed))
    }

    /// Resolve only an exact hostname and the immutable published revision.
    /// The HTTP router owns GET/HEAD enforcement, MIME selection and response headers.
    pub fn resolve(&self, hostname: &str, request_path: &str) -> io::Result<SiteAsset> {
        if hostname.len() > 63 + SITE_SUFFIX.len() || request_path.len() > (MAX_DEPTH + 1) * 256 {
            return Err(missing());
        }
        let name = hostname.to_ascii_lowercase();
        let host_slug = name
            .strip_suffix(SITE_SUFFIX)
            .filter(|name| slug(name))
            .ok_or_else(missing)?;
        let path = request_path.strip_prefix('/').ok_or_else(missing)?;
        let mut path = path.to_owned();
        if path.is_empty() || path.ends_with('/') {
            path.push_str("index.html");
        }
        let segments: Vec<_> = path.split('/').collect();
        if segments.len() > MAX_DEPTH + 1 || !segments.iter().all(|part| component(part)) {
            return Err(missing());
        }

        let directory = open_reference(&self.published)?;
        let site = child_directory(&directory, host_slug).map_err(|_| missing())?;
        let (_, mut entry) = selected_revision(&site)?;
        for (index, segment) in segments.iter().enumerate() {
            if index + 1 == segments.len() {
                // Older releases could have accepted PHP-family source. Keep
                // serving their approved static assets, but do not expose those
                // runtime files even if the operator has not republished yet.
                if php_runtime_source(segment) {
                    return Err(missing());
                }
                let asset = child(&entry, segment).map_err(|_| missing())?;
                let metadata = asset.metadata()?;
                if !metadata.is_file() || metadata.nlink() != 1 || metadata.len() > MAX_FILE_BYTES {
                    return Err(missing());
                }
                return Ok(SiteAsset {
                    file: File::open(ref_path(&asset))?,
                    length: metadata.len(),
                    path: path.into(),
                });
            }
            entry = child_directory(&entry, segment).map_err(|_| missing())?;
        }
        Err(missing())
    }
}

#[cfg(test)]
#[path = "site_release_tests.rs"]
mod tests;
