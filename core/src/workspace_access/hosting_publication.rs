//! Read-only selected-publication bindings. This is not a second membership
//! registry: only the current protected workspace policy can authorize a member.
//! No production reader or writer is configured. Old binaries continue to read
//! the untouched v1 workspace policy and do not consume this companion.

use super::{MAX_POLICY_BYTES, Policy, invalid, member_id, protected_policy_path, stable_id};
use crate::site_release::SiteGrant;
use serde::{Deserialize, de::DeserializeOwned};
use std::{
    collections::BTreeSet,
    fs::{self, OpenOptions},
    io::{self, Read},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Companion {
    version: u8,
    selections: Vec<Binding>,
}

// The operator provisions a fresh opaque generation for each new or replaced
// selection. This record deliberately has no member, role or entitlement field.
#[derive(Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Binding {
    business_id: String,
    project_id: String,
    core_id: String,
    workspace_id: String,
    account_namespace: String,
    site_slug: String,
    generation: String,
    expires_at_unix: u64,
}

#[derive(PartialEq, Eq)]
struct Stamp {
    device: u64,
    inode: u64,
    changed: (i64, i64),
    modified: (i64, i64),
    size: u64,
    owner: u32,
    mode: u32,
    links: u64,
}
impl Stamp {
    fn of(metadata: &fs::Metadata) -> Self {
        Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            changed: (metadata.ctime(), metadata.ctime_nsec()),
            modified: (metadata.mtime(), metadata.mtime_nsec()),
            size: metadata.len(),
            owner: metadata.uid(),
            mode: metadata.mode(),
            links: metadata.nlink(),
        }
    }
}

/// Non-exportable, current local selection proof. This cannot grant any paid
/// capacity, invoke a provider, or be serialized into a caller-supplied scope.
#[derive(PartialEq, Eq)]
pub(crate) struct PublicationSelection {
    member_id: String,
    core_origin: String,
    binding: Binding,
    policy_stamp: Stamp,
    selection_stamp: Stamp,
}

impl PublicationSelection {
    pub(crate) fn site_grant(&self) -> SiteGrant<'_> {
        SiteGrant {
            slug: &self.binding.site_slug,
            account: &self.binding.account_namespace,
            business: &self.binding.business_id,
            project: &self.binding.project_id,
        }
    }
}

/// Read both current protected files and use the canonical workspace member
/// lookup. Caller inputs are selectors only, not the storage namespace or owner.
pub(crate) fn selected_publication(
    policy_file: Option<&Path>,
    companion_file: Option<&Path>,
    verified_member: &str,
    business: &str,
    project: &str,
    site: &str,
    now: u64,
) -> io::Result<Option<PublicationSelection>> {
    let (Some(policy_file), Some(companion_file)) = (policy_file, companion_file) else {
        return Ok(None);
    };
    if !member_id(verified_member) || !stable_id(business) || !stable_id(project) || !slug(site) {
        return Ok(None);
    }
    let (policy, policy_stamp): (Policy, _) = read_current(policy_file)?;
    policy.validate()?;
    let Some(current) = policy.member_project(verified_member, business, project) else {
        return Ok(None);
    };
    let (companion, selection_stamp): (Companion, _) = read_current(companion_file)?;
    companion.validate()?;
    let Some(binding) = companion.selections.into_iter().find(|binding| {
        binding.business_id == business
            && binding.project_id == project
            && binding.core_id == current.core_id
            && binding.workspace_id == current.workspace_id
            && binding.site_slug == site
            && now < binding.expires_at_unix
    }) else {
        return Ok(None);
    };
    Ok(Some(PublicationSelection {
        member_id: verified_member.into(),
        core_origin: current.core_origin,
        binding,
        policy_stamp,
        selection_stamp,
    }))
}

impl Companion {
    fn validate(&self) -> io::Result<()> {
        if self.version != 1 {
            return Err(invalid("unsupported publication selection version"));
        }
        let mut projects = BTreeSet::new();
        let mut sites = BTreeSet::new();
        let mut generations = BTreeSet::new();
        for binding in &self.selections {
            if !stable_id(&binding.business_id)
                || !stable_id(&binding.project_id)
                || !stable_id(&binding.core_id)
                || binding.core_id.len() > 63
                || crate::workspace::valid_id(&binding.workspace_id).is_err()
                || matches!(
                    binding.workspace_id.as_str(),
                    crate::workspace::ROOT | "legacy"
                )
                || !stable_id(&binding.account_namespace)
                || !slug(&binding.site_slug)
                || !generation(&binding.generation)
                || binding.expires_at_unix == 0
                || !projects.insert((&binding.business_id, &binding.project_id))
                || !sites.insert(&binding.site_slug)
                || !generations.insert(&binding.generation)
            {
                return Err(invalid("invalid or repeated publication selection"));
            }
        }
        Ok(())
    }
}

fn slug(value: &str) -> bool {
    stable_id(value)
        && value.len() <= 63
        && value
            .as_bytes()
            .last()
            .is_some_and(u8::is_ascii_alphanumeric)
}

fn generation(value: &str) -> bool {
    value.len() == 32
        && value.bytes().any(|byte| byte != b'0')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

// Use the same protected ancestor and size constraints as workspace access.
// Capture the opened file identity before/after read and require that the
// current path still names that file. An atomic replacement invalidates the
// receipt even when another grant has the same visible IDs.
fn read_current<T: DeserializeOwned>(path: &Path) -> io::Result<(T, Stamp)> {
    // SAFETY: geteuid has no arguments and does not modify process state.
    let euid = unsafe { libc::geteuid() };
    let path = protected_policy_path(path, euid)?;
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file()
        || metadata.uid() != euid
        || metadata.mode() & 0o077 != 0
        || metadata.nlink() != 1
    {
        return Err(invalid("publication authority files must be private"));
    }
    let stamp = Stamp::of(&metadata);
    let mut bytes = Vec::new();
    (&file)
        .take((MAX_POLICY_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    let current = fs::symlink_metadata(path)?;
    if bytes.len() > MAX_POLICY_BYTES
        || !current.is_file()
        || Stamp::of(&file.metadata()?) != stamp
        || Stamp::of(&current) != stamp
    {
        return Err(invalid("publication authority changed during read"));
    }
    let value = serde_json::from_slice(&bytes)
        .map_err(|_| invalid("invalid publication authority JSON"))?;
    Ok((value, stamp))
}
