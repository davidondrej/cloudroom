//! Internal selected-publication preflight. Not mounted by serve-web.
use super::{Accounts, HeaderMap, Role, unix_seconds};
use crate::site_release::SiteStore;
use crate::workspace_access::hosting_publication::{PublicationSelection, selected_publication};
use std::path::Path;

struct PreflightConfig<'a> {
    policy: Option<&'a Path>,
    selections: Option<&'a Path>,
    store: &'a SiteStore,
}
#[derive(Clone, Copy)]
struct Selection<'a> {
    business: &'a str,
    project: &'a str,
    site: &'a str,
}

#[derive(PartialEq, Eq)]
struct PrivatePublicationReceipt {
    scope: PublicationSelection,
    revision: String,
}

#[derive(Debug, PartialEq, Eq)]
enum PreflightDecision {
    Denied,
    EntitlementUnavailable,
}

// Test-first stub intentionally has no authorization path.
fn verify_member_publication(
    _accounts: &Accounts,
    _headers: &HeaderMap,
    _config: &PreflightConfig<'_>,
    _selection: Selection<'_>,
) -> Result<PrivatePublicationReceipt, PreflightDecision> {
    Err(PreflightDecision::Denied)
}
fn hosting_preflight(
    accounts: &Accounts,
    headers: &HeaderMap,
    config: &PreflightConfig<'_>,
    selection: Selection<'_>,
) -> PreflightDecision {
    match verify_member_publication(accounts, headers, config, selection) {
        Ok(_) => PreflightDecision::EntitlementUnavailable,
        Err(reason) => reason,
    }
}

#[cfg(test)]
#[path = "hosting_preflight_tests.rs"]
mod tests;
