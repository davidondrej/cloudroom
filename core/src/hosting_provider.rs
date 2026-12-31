//! Internal, read-only Hestia contract. Not an HTTP route or a tenant grant issuer.
//!
//! A trusted service must supply the managed session authority and separately
//! verified, site-read-only provider transport. The plugin's caller hints and
//! the operator publication/MCP grants alone cannot implement that authority.

use crate::site_release::{SiteGrant, SiteStore};
use serde::{
    Deserialize, Serialize,
    de::{self, MapAccess, Visitor},
};
use std::{
    fmt,
    time::{SystemTime, UNIX_EPOCH},
};

/// Reviewed source pin, not evidence that this provider has been installed.
pub const HESTIA_SOURCE_PIN: &str = "6e1d84cb7a64f9840e8f702e0f31fc17c8127bc0";
pub const MAX_PROVIDER_RESPONSE_BYTES: usize = 64 * 1024;

#[cfg(any(test, feature = "hosting-read-staging"))]
pub mod staging;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadError {
    ScopeUnavailable,
    Forbidden,
    PublicationUnavailable,
    ProviderUnconfigured,
    ProviderUnverified,
    ProviderTransportFailed,
    ProviderResponseInvalid,
}

/// Only an authenticated, authoritative server-side scope resolver may
/// construct this mapping. It is intentionally neither deserializable nor a
/// public request type. A caller cannot submit or override these fields.
#[derive(Clone, PartialEq, Eq)]
pub struct ManagedSiteScope {
    pub account: String,
    pub business: String,
    pub project: String,
    pub site_slug: String,
    /// Server-issued opaque generation, changes whenever a grant is replaced.
    pub grant_generation: String,
    pub expires_at_unix: u64,
    pub paid_hosting_entitled: bool,
    pub panel_user: String,
    pub panel_hostname: String,
}

impl ManagedSiteScope {
    fn publication_grant(&self) -> SiteGrant<'_> {
        SiteGrant {
            account: &self.account,
            business: &self.business,
            project: &self.project,
            slug: &self.site_slug,
        }
    }

    fn canonical_hostname(&self) -> String {
        format!("{}.app.bapx.in", self.site_slug)
    }

    fn valid_binding(&self) -> bool {
        let user = self.panel_user.as_bytes();
        !self.grant_generation.is_empty()
            && !user.is_empty()
            && user.len() <= 32
            && user[0].is_ascii_lowercase()
            && user
                .iter()
                .copied()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
            && !matches!(self.panel_user.as_str(), "root" | "admin")
            && self.panel_hostname == self.canonical_hostname()
    }

    fn active(&self) -> bool {
        self.paid_hosting_entitled
            && SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .is_ok_and(|now| now.as_secs() < self.expires_at_unix)
            && self.valid_binding()
    }
}

/// The session type belongs to a trusted internal authentication service,
/// not an argument to the CLI. A future implementation must resolve the
/// current authenticated principal, membership, entitlement and site grant
/// from authoritative storage on every call (including revocation).
pub trait ManagedHostingAuthority {
    type Session;

    fn resolve(&self, session: &Self::Session) -> Result<ManagedSiteScope, ReadError>;
}

/// Runtime verification is distinct from a source checkout. A transport is
/// usable only after the operator has proved the exact source pin and that
/// its credentials are restricted to the reviewed read command. No key,
/// endpoint, root path or credential is exposed in this evidence type.
/// These indicators do not attest native credential ownership; that is a
/// separate required check by the real transport against the mapped user.
pub struct ProviderEvidence {
    pub source_revision: String,
    pub verified_runtime: bool,
    pub read_only_access_key: bool,
}

/// Native command arguments come only from the validated server mapping.
/// This command lists one domain, never the panel user's sibling sites.
pub struct DomainRead<'a> {
    user: &'a str,
    hostname: &'a str,
}

impl<'a> DomainRead<'a> {
    pub fn command(&self) -> &'static str {
        "v-list-web-domain"
    }

    pub fn arguments(&self) -> [&'a str; 3] {
        [self.user, self.hostname, "json"]
    }
}

/// Hestia's native access-key API returns Hestia-Exit-Code even when
/// HTTP itself succeeds. Keep provider bytes private and never log them.
pub struct NativeReadResponse {
    pub http_status: u16,
    pub hestia_exit_code: Option<String>,
    pub body: Vec<u8>,
}

#[derive(Clone, Copy, Debug)]
pub struct TransportFailure;

/// Implementations must authenticate privately, enforce the exact command,
/// bound the response while reading, reject redirects, and validate TLS.
/// They must also verify the native access-key owner matches the request's
/// mapped non-admin panel user. Hestia's root key bypasses its USER check;
/// a read-only command allowlist alone does not establish tenant isolation.
/// No transport is configured by this module, and no network code runs here.
pub trait HestiaReadTransport {
    fn evidence(&self) -> ProviderEvidence;

    fn read_domain(&self, request: DomainRead<'_>) -> Result<NativeReadResponse, TransportFailure>;
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadOperation {
    Status,
    List,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteStatus {
    pub site_slug: String,
    pub hostname: String,
    pub selected_revision: String,
    pub suspended: bool,
    /// Panel configuration alone is not HTTPS reachability/certificate proof.
    pub ssl_configured: bool,
    pub https_verified: bool,
    pub provider_source_revision: &'static str,
    pub provider_exit_code: u8,
}

#[derive(Serialize)]
#[serde(tag = "operation", rename_all = "snake_case")]
pub enum HostingReadReceipt {
    Status { site: SiteStatus },
    List { sites: Vec<SiteStatus> },
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum YesNo {
    Yes,
    No,
}

impl YesNo {
    fn yes(&self) -> bool {
        matches!(self, Self::Yes)
    }
}

// Ignore all other native fields (document roots, user accounts, IPs, etc.).
// serde rejects duplicate known fields and invalid yes/no values.
#[derive(Deserialize)]
struct NativeDomain {
    #[serde(rename = "SSL")]
    ssl: YesNo,
    #[serde(rename = "SUSPENDED")]
    suspended: YesNo,
}

struct OneDomain(String, NativeDomain);

impl<'de> Deserialize<'de> for OneDomain {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct OneDomainVisitor;

        impl<'de> Visitor<'de> for OneDomainVisitor {
            type Value = OneDomain;

            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("one Hestia domain record")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
                let (name, row) = map
                    .next_entry::<String, NativeDomain>()?
                    .ok_or_else(|| de::Error::custom("empty Hestia result"))?;
                if map
                    .next_entry::<de::IgnoredAny, de::IgnoredAny>()?
                    .is_some()
                {
                    return Err(de::Error::custom("multiple Hestia domain records"));
                }
                Ok(OneDomain(name, row))
            }
        }

        deserializer.deserialize_map(OneDomainVisitor)
    }
}

fn read_native(response: NativeReadResponse, hostname: &str) -> Result<NativeDomain, ReadError> {
    if response.http_status != 200
        || response.hestia_exit_code.as_deref() != Some("0")
        || response.body.len() > MAX_PROVIDER_RESPONSE_BYTES
    {
        return Err(ReadError::ProviderResponseInvalid);
    }
    let OneDomain(domain, record) =
        serde_json::from_slice(&response.body).map_err(|_| ReadError::ProviderResponseInvalid)?;
    if domain != hostname {
        return Err(ReadError::ProviderResponseInvalid);
    }
    Ok(record)
}

fn verified_provider(evidence: &ProviderEvidence) -> bool {
    evidence.source_revision == HESTIA_SOURCE_PIN
        && evidence.verified_runtime
        && evidence.read_only_access_key
}

/// Single-site read, bound to an authenticated service session, with no
/// caller-supplied project selector. List is deliberately one authorized site
/// until a proper tenant-wide grant mechanism exists.
///
/// The grant is re-resolved and the selected publication rechecked after the
/// provider call, so a revocation or ownership change during a pending call
/// cannot return a stale data receipt. Do not expose this over HTTP or CLI
/// until a real authoritative session resolver and private transport exist.
pub fn read_hosting<A: ManagedHostingAuthority>(
    authority: &A,
    session: &A::Session,
    published: &SiteStore,
    transport: Option<&dyn HestiaReadTransport>,
    operation: ReadOperation,
) -> Result<HostingReadReceipt, ReadError> {
    let scope = authority.resolve(session)?;
    if !scope.active() {
        return Err(ReadError::Forbidden);
    }
    let revision = published
        .confirmed_revision(&scope.publication_grant())
        .map_err(|_| ReadError::PublicationUnavailable)?;
    let hostname = scope.canonical_hostname();
    let transport = transport.ok_or(ReadError::ProviderUnconfigured)?;
    if !verified_provider(&transport.evidence()) {
        return Err(ReadError::ProviderUnverified);
    }
    let response = transport
        .read_domain(DomainRead {
            user: &scope.panel_user,
            hostname: &hostname,
        })
        .map_err(|_| ReadError::ProviderTransportFailed)?;
    let record = read_native(response, &hostname)?;

    if !verified_provider(&transport.evidence()) {
        return Err(ReadError::ProviderUnverified);
    }
    let current = authority.resolve(session)?;
    if !current.active() || current != scope {
        return Err(ReadError::Forbidden);
    }
    let current_revision = published
        .confirmed_revision(&current.publication_grant())
        .map_err(|_| ReadError::PublicationUnavailable)?;
    if current_revision != revision {
        return Err(ReadError::PublicationUnavailable);
    }

    let site = SiteStatus {
        site_slug: scope.site_slug,
        hostname,
        selected_revision: revision,
        suspended: record.suspended.yes(),
        ssl_configured: record.ssl.yes(),
        https_verified: false,
        provider_source_revision: HESTIA_SOURCE_PIN,
        provider_exit_code: 0,
    };
    Ok(match operation {
        ReadOperation::Status => HostingReadReceipt::Status { site },
        ReadOperation::List => HostingReadReceipt::List { sites: vec![site] },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};
    use std::{
        cell::{Cell, RefCell},
        fs,
        os::unix::fs::PermissionsExt,
        path::PathBuf,
        sync::atomic::{AtomicU64, Ordering},
    };

    struct Fixture {
        root: PathBuf,
        store: SiteStore,
        selected: String,
    }

    impl Fixture {
        fn new() -> Self {
            static SEQUENCE: AtomicU64 = AtomicU64::new(0);
            let root = std::env::temp_dir().join(format!(
                "bapx-hosting-test-{}-{}",
                std::process::id(),
                SEQUENCE.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&root).unwrap();
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
            let published = root.join("published");
            let snapshot = root.join("snapshot");
            fs::create_dir(&published).unwrap();
            fs::create_dir(&snapshot).unwrap();
            fs::write(snapshot.join("index.html"), "fixture").unwrap();
            let store = SiteStore::open(&published).unwrap();
            let selected = store
                .publish(&snapshot, &good_scope().publication_grant())
                .unwrap();
            store
                .publish(
                    &snapshot,
                    &SiteGrant {
                        slug: "sibling",
                        account: "tenant-b",
                        business: "business-b",
                        project: "project-b",
                    },
                )
                .unwrap();
            Self {
                root,
                store,
                selected,
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.root).unwrap();
        }
    }

    fn good_scope() -> ManagedSiteScope {
        ManagedSiteScope {
            account: "tenant-a".into(),
            business: "business-a".into(),
            project: "project-a".into(),
            site_slug: "pilot".into(),
            grant_generation: "grant-1".into(),
            expires_at_unix: u64::MAX,
            paid_hosting_entitled: true,
            panel_user: "fixture-user".into(),
            panel_hostname: "pilot.app.bapx.in".into(),
        }
    }

    struct Authority {
        enabled: Cell<bool>,
        scope: RefCell<Option<ManagedSiteScope>>,
    }

    impl Authority {
        fn new(scope: ManagedSiteScope) -> Self {
            Self {
                enabled: Cell::new(true),
                scope: RefCell::new(Some(scope)),
            }
        }
    }

    impl ManagedHostingAuthority for Authority {
        type Session = &'static str;

        fn resolve(&self, session: &Self::Session) -> Result<ManagedSiteScope, ReadError> {
            if *session != "authenticated-a" || !self.enabled.get() {
                return Err(ReadError::Forbidden);
            }
            self.scope
                .borrow()
                .clone()
                .ok_or(ReadError::ScopeUnavailable)
        }
    }

    struct MockProvider<'a> {
        calls: Cell<usize>,
        verified: bool,
        pin: &'static str,
        read_only: bool,
        status: u16,
        exit: Option<&'static str>,
        body: String,
        on_read: Option<&'a dyn Fn()>,
        degrade_evidence: bool,
    }

    impl MockProvider<'_> {
        fn new() -> Self {
            Self {
                calls: Cell::new(0),
                verified: true,
                pin: HESTIA_SOURCE_PIN,
                read_only: true,
                status: 200,
                exit: Some("0"),
                body: json!({"pilot.app.bapx.in":{
                    "SSL":"yes","SUSPENDED":"no",
                    "DOCUMENT_ROOT":"/private/customer",
                    "FTP_USER":"hidden-fixture-user",
                    "AUTH_USER":"hidden-fixture-auth"
                }})
                .to_string(),
                on_read: None,
                degrade_evidence: false,
            }
        }
    }

    impl HestiaReadTransport for MockProvider<'_> {
        fn evidence(&self) -> ProviderEvidence {
            ProviderEvidence {
                source_revision: self.pin.into(),
                verified_runtime: self.verified
                    && !(self.degrade_evidence && self.calls.get() != 0),
                read_only_access_key: self.read_only,
            }
        }

        fn read_domain(
            &self,
            request: DomainRead<'_>,
        ) -> Result<NativeReadResponse, TransportFailure> {
            self.calls.set(self.calls.get() + 1);
            assert_eq!(request.command(), "v-list-web-domain");
            assert_eq!(
                request.arguments(),
                ["fixture-user", "pilot.app.bapx.in", "json"]
            );
            if let Some(on_read) = self.on_read {
                on_read();
            }
            Ok(NativeReadResponse {
                http_status: self.status,
                hestia_exit_code: self.exit.map(str::to_owned),
                body: self.body.as_bytes().to_vec(),
            })
        }
    }

    fn read(
        fixture: &Fixture,
        authority: &Authority,
        provider: Option<&dyn HestiaReadTransport>,
        operation: ReadOperation,
    ) -> Result<HostingReadReceipt, ReadError> {
        read_hosting(
            authority,
            &"authenticated-a",
            &fixture.store,
            provider,
            operation,
        )
    }

    fn denied(
        response: Result<HostingReadReceipt, ReadError>,
        error: ReadError,
        provider: &MockProvider<'_>,
    ) {
        assert_eq!(response.err(), Some(error));
        assert_eq!(provider.calls.get(), 0);
    }

    #[test]
    fn site_status_and_list_use_one_bound_publication_and_strip_private_fields() {
        let fixture = Fixture::new();
        let authority = Authority::new(good_scope());
        let provider = MockProvider::new();
        let status = read(&fixture, &authority, Some(&provider), ReadOperation::Status).unwrap();
        let value = serde_json::to_value(status).unwrap();
        assert_eq!(
            value,
            json!({"operation":"status","site":{
                "siteSlug":"pilot","hostname":"pilot.app.bapx.in",
                "selectedRevision":fixture.selected,"suspended":false,
                "sslConfigured":true,"httpsVerified":false,
                "providerSourceRevision":HESTIA_SOURCE_PIN,"providerExitCode":0
            }})
        );
        let list = read(&fixture, &authority, Some(&provider), ReadOperation::List).unwrap();
        let list = serde_json::to_value(list).unwrap();
        assert_eq!(list["sites"], Value::Array(vec![value["site"].clone()]));
        assert_eq!(provider.calls.get(), 2);
    }

    #[test]
    fn wrong_actor_project_tenant_site_and_expired_or_disabled_grants_never_call_provider() {
        let fixture = Fixture::new();
        let authority = Authority::new(good_scope());
        let provider = MockProvider::new();
        denied(
            read_hosting(
                &authority,
                &"forged-tenant-b",
                &fixture.store,
                Some(&provider),
                ReadOperation::Status,
            ),
            ReadError::Forbidden,
            &provider,
        );
        for (scope, error) in [
            (
                ManagedSiteScope {
                    account: "tenant-b".into(),
                    ..good_scope()
                },
                ReadError::PublicationUnavailable,
            ),
            (
                ManagedSiteScope {
                    project: "forged-project".into(),
                    ..good_scope()
                },
                ReadError::PublicationUnavailable,
            ),
            (
                ManagedSiteScope {
                    site_slug: "sibling".into(),
                    panel_hostname: "sibling.app.bapx.in".into(),
                    ..good_scope()
                },
                ReadError::PublicationUnavailable,
            ),
            (
                ManagedSiteScope {
                    paid_hosting_entitled: false,
                    ..good_scope()
                },
                ReadError::Forbidden,
            ),
            (
                ManagedSiteScope {
                    expires_at_unix: 0,
                    ..good_scope()
                },
                ReadError::Forbidden,
            ),
            (
                ManagedSiteScope {
                    panel_hostname: "sibling.app.bapx.in".into(),
                    ..good_scope()
                },
                ReadError::Forbidden,
            ),
            (
                ManagedSiteScope {
                    panel_user: "root".into(),
                    ..good_scope()
                },
                ReadError::Forbidden,
            ),
        ] {
            *authority.scope.borrow_mut() = Some(scope);
            denied(
                read(&fixture, &authority, Some(&provider), ReadOperation::Status),
                error,
                &provider,
            );
        }
        *authority.scope.borrow_mut() = None;
        denied(
            read(&fixture, &authority, Some(&provider), ReadOperation::Status),
            ReadError::ScopeUnavailable,
            &provider,
        );
        *authority.scope.borrow_mut() = Some(good_scope());
        authority.enabled.set(false);
        denied(
            read(&fixture, &authority, Some(&provider), ReadOperation::Status),
            ReadError::Forbidden,
            &provider,
        );
    }

    #[test]
    fn unconfigured_or_unverified_runtime_never_calls_provider() {
        let fixture = Fixture::new();
        let authority = Authority::new(good_scope());
        assert_eq!(
            read(&fixture, &authority, None, ReadOperation::Status).err(),
            Some(ReadError::ProviderUnconfigured)
        );
        for provider in [
            MockProvider {
                verified: false,
                ..MockProvider::new()
            },
            MockProvider {
                pin: "not-the-reviewed-source",
                ..MockProvider::new()
            },
            MockProvider {
                read_only: false,
                ..MockProvider::new()
            },
        ] {
            denied(
                read(&fixture, &authority, Some(&provider), ReadOperation::Status),
                ReadError::ProviderUnverified,
                &provider,
            );
        }
    }

    #[test]
    fn malformed_or_wrong_domain_and_native_exit_code_are_never_success() {
        let fixture = Fixture::new();
        let authority = Authority::new(good_scope());
        for provider in [
            MockProvider {
                status: 204,
                ..MockProvider::new()
            },
            MockProvider {
                exit: None,
                ..MockProvider::new()
            },
            MockProvider {
                exit: Some("1"),
                ..MockProvider::new()
            },
            MockProvider {
                body: "{}".into(),
                ..MockProvider::new()
            },
            MockProvider {
                body: r#"{"sibling.app.bapx.in":{"SSL":"yes","SUSPENDED":"no"}}"#.into(),
                ..MockProvider::new()
            },
            MockProvider {
                body: r#"{"pilot.app.bapx.in":{"SSL":"yes","SUSPENDED":"no"},"sibling.app.bapx.in":{"SSL":"no","SUSPENDED":"yes"}}"#.into(),
                ..MockProvider::new()
            },
            MockProvider {
                body: r#"{"pilot.app.bapx.in":{"SSL":"yes","SUSPENDED":"no"},"pilot.app.bapx.in":{"SSL":"no","SUSPENDED":"yes"}}"#.into(),
                ..MockProvider::new()
            },
            MockProvider {
                body: r#"{"pilot.app.bapx.in":{"SSL":"maybe","SUSPENDED":"no"}}"#.into(),
                ..MockProvider::new()
            },
            MockProvider {
                body: " ".repeat(MAX_PROVIDER_RESPONSE_BYTES + 1),
                ..MockProvider::new()
            },
        ] {
            assert_eq!(
                read(&fixture, &authority, Some(&provider), ReadOperation::Status).err(),
                Some(ReadError::ProviderResponseInvalid)
            );
            assert_eq!(provider.calls.get(), 1);
        }
    }

    #[test]
    fn revocation_during_provider_read_drops_the_receipt_and_denies_next_call() {
        let fixture = Fixture::new();
        let authority = Authority::new(good_scope());
        let revoke = || authority.enabled.set(false);
        let provider = MockProvider {
            on_read: Some(&revoke),
            ..MockProvider::new()
        };
        assert_eq!(
            read(&fixture, &authority, Some(&provider), ReadOperation::Status).err(),
            Some(ReadError::Forbidden)
        );
        assert_eq!(
            read(&fixture, &authority, Some(&provider), ReadOperation::List).err(),
            Some(ReadError::Forbidden)
        );
        assert_eq!(provider.calls.get(), 1);
    }

    #[test]
    fn reissued_grant_during_provider_read_drops_the_receipt() {
        let fixture = Fixture::new();
        let authority = Authority::new(good_scope());
        let reissue = || {
            authority
                .scope
                .borrow_mut()
                .as_mut()
                .unwrap()
                .grant_generation = "grant-2".into();
        };
        let provider = MockProvider {
            on_read: Some(&reissue),
            ..MockProvider::new()
        };
        assert_eq!(
            read(&fixture, &authority, Some(&provider), ReadOperation::Status).err(),
            Some(ReadError::Forbidden)
        );
        assert_eq!(provider.calls.get(), 1);
    }

    #[test]
    fn newly_selected_publication_during_provider_read_drops_the_receipt() {
        let fixture = Fixture::new();
        let authority = Authority::new(good_scope());
        let republish = || {
            let new_revision = fixture
                .store
                .publish(
                    &fixture.root.join("snapshot"),
                    &good_scope().publication_grant(),
                )
                .unwrap();
            assert_ne!(new_revision, fixture.selected);
        };
        let provider = MockProvider {
            on_read: Some(&republish),
            ..MockProvider::new()
        };
        assert_eq!(
            read(&fixture, &authority, Some(&provider), ReadOperation::List).err(),
            Some(ReadError::PublicationUnavailable)
        );
        assert_eq!(provider.calls.get(), 1);
    }

    #[test]
    fn degraded_provider_evidence_during_read_drops_the_receipt() {
        let fixture = Fixture::new();
        let authority = Authority::new(good_scope());
        let provider = MockProvider {
            degrade_evidence: true,
            ..MockProvider::new()
        };
        assert_eq!(
            read(&fixture, &authority, Some(&provider), ReadOperation::Status).err(),
            Some(ReadError::ProviderUnverified)
        );
        assert_eq!(
            read(&fixture, &authority, Some(&provider), ReadOperation::List).err(),
            Some(ReadError::ProviderUnverified)
        );
        assert_eq!(provider.calls.get(), 1);
    }
}
