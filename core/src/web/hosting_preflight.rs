//! Internal selected-publication preflight. Not mounted by serve-web.
use super::{Accounts, HeaderMap, Role, normalize_email, unix_seconds};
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

// Private read-only proof. No provider call, credentials, plan or public
// response. Recheck the session, policy, selection and selected publication
// before returning, and never use this as paid authority.
fn verify_member_publication(
    accounts: &Accounts,
    headers: &HeaderMap,
    config: &PreflightConfig<'_>,
    selection: Selection<'_>,
) -> Result<PrivatePublicationReceipt, PreflightDecision> {
    let resolve = || {
        let principal = accounts
            .principal(headers)
            .filter(|principal| principal.role == Role::Member)
            .ok_or(PreflightDecision::Denied)?;
        // A current cookie alone is insufficient for hosting. Recheck the
        // durable registered account; a replacement account at the same
        // normalized identifier must not inherit this member UUID's scope.
        let identifier =
            normalize_email(&principal.identifier).map_err(|_| PreflightDecision::Denied)?;
        let records = accounts.read().map_err(|_| PreflightDecision::Denied)?;
        if identifier != principal.identifier
            || !records
                .members
                .get(&identifier)
                .is_some_and(|member| member.id == principal.id)
        {
            return Err(PreflightDecision::Denied);
        }
        let now = unix_seconds().map_err(|_| PreflightDecision::Denied)?;
        selected_publication(
            config.policy,
            config.selections,
            &principal.id,
            selection.business,
            selection.project,
            selection.site,
            now,
        )
        .map_err(|_| PreflightDecision::Denied)?
        .ok_or(PreflightDecision::Denied)
    };
    let read = |scope: &PublicationSelection| {
        config
            .store
            .confirmed_revision(&scope.site_grant())
            .map_err(|_| PreflightDecision::Denied)
    };
    let scope = resolve()?;
    let revision = read(&scope)?;
    let current = resolve()?;
    if current != scope || read(&current)? != revision || resolve()? != scope {
        return Err(PreflightDecision::Denied);
    }
    Ok(PrivatePublicationReceipt { scope, revision })
}
fn hosting_preflight(
    accounts: &Accounts,
    headers: &HeaderMap,
    config: &PreflightConfig<'_>,
    selection: Selection<'_>,
) -> PreflightDecision {
    // #198 has no authoritative settled paid grant yet. This enum has no
    // allowed variant, even for a valid private membership/publication proof.
    match verify_member_publication(accounts, headers, config, selection) {
        Ok(_) => PreflightDecision::EntitlementUnavailable,
        Err(reason) => reason,
    }
}

#[cfg(test)]
#[path = "hosting_preflight_tests.rs"]
mod tests;
