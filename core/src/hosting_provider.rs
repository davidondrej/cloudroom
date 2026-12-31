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

/// Reviewed stable source and active overlay pin, not installation evidence.
pub const HESTIA_SOURCE_PIN: &str = "d84cc0afba6e5ee785009aa04569d8a017e86a4a";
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

/// Reviewed publisher/package identity from disposable signed-stock proofs.
/// The values are public version pins, not an installation attestation. A
/// future trusted issuer must actually verify the signature and all archive,
/// installed source, binary, version and active-overlay bytes before issuing
/// a witness. Changing any pin requires a new review and installed-runtime proof.
#[derive(Clone, PartialEq, Eq)]
struct OfficialStockIdentity {
    stock_source_revision: String,
    overlay_source_revision: String,
    suite: String,
    architecture: String,
    publisher_fingerprint: String,
    publisher_key_sha256: String,
    in_release_sha256: String,
    packages_sha256: String,
    // Fixed order: hestia, hestia-nginx, hestia-php, hestia-web-terminal.
    // The terminal archive is verified, not installed.
    archive_sha256: [String; 4],
    // Fixed order: hestia, hestia-nginx, hestia-php.
    installed_versions: [String; 3],
    // Fixed order: native nginx binary, PHP CLI, PHP-FPM.
    installed_binary_sha256: [String; 3],
    stock_quota_sha256: String,
    active_quota_sha256: String,
    native_source_entries: usize,
    api_source_entries: usize,
}

fn reviewed_official_stock() -> OfficialStockIdentity {
    OfficialStockIdentity {
        stock_source_revision: "7f61ab55ac505503bb0ef685b8a920ad83094694".into(),
        overlay_source_revision: HESTIA_SOURCE_PIN.into(),
        suite: "resolute".into(),
        architecture: "amd64".into(),
        publisher_fingerprint: "159F0BD6EC2656F183BFD07BA189E93654F0B0E5".into(),
        publisher_key_sha256: "0020f1fb33bc0c53062a967b5c87fb51fd42550ab7ada15824cc1e4882b40dea"
            .into(),
        in_release_sha256: "41f99e1fa3af825d63ab4617dd824227b1f6415270123c1b8c6f1fcb564f4f31"
            .into(),
        packages_sha256: "dd09e4c1c869f1c5108f31a18a7b2a81cb115a0ca004dd172eb9ff99b17b92e1".into(),
        archive_sha256: [
            "fbc4f6f0449bffcc5980527b821076e37643c8467810008670b07567bf427e2a",
            "55b191402f0a62dcd39c52a265dcbf2f84a034002bd0186eb41c5e99360050ae",
            "e0d59746de664f806bc9b06ea028ab9a7888187383b3d454361bd444403dbe9e",
            "544b5d95b64e6a22fa80a335c981d20cb872a68a184cf6cf4c02f33f9f3b7327",
        ]
        .map(str::to_owned),
        installed_versions: [
            "1.10.11-1+ubuntu26.04",
            "1.30.9-1+ubuntu26.04",
            "8.5.14-1+ubuntu26.04",
        ]
        .map(str::to_owned),
        installed_binary_sha256: [
            "9ca23693be94834adc7310ef5310650a501259dd362507ed127eb2d76b9a357c",
            "034f1569aec8f65ebf5b6b1f020a0a12ab6b9a8608be8dd5531729ac6246f0ad",
            "36337de964790cfb8a62b06a296e67313d7a03a8caca3ceb69e310be7ba3cbaa",
        ]
        .map(str::to_owned),
        stock_quota_sha256: "452c3f6b23b793e37dc7b243b68a205413c04c1b36043ececf565d5afb902089"
            .into(),
        active_quota_sha256: "88a6d7c52fa4f530857ba05e2a49abdb0549afb5167d85fb3a649f9ebe989bab"
            .into(),
        native_source_entries: 962,
        api_source_entries: 3,
    }
}

/// Opaque internal witness. There is intentionally no production issuer,
/// deserializer or constructor in this source-only increment. The exact
/// identity alone (or a copied fixture receipt) cannot create this witness.
/// Counts do not prove bytes: a future issuer must verify every native and
/// API source entry as well as the actual installed runtime.
#[derive(Clone)]
struct VerifiedOfficialStockRuntime {
    identity: OfficialStockIdentity,
    publisher_signature_verified: bool,
    archive_bytes_verified: bool,
    installed_runtime_verified: bool,
    native_and_api_source_bytes_verified: bool,
    active_overlay_verified: bool,
    terminal_not_installed: bool,
}

impl VerifiedOfficialStockRuntime {
    fn is_reviewed(&self) -> bool {
        self.identity == reviewed_official_stock()
            && self.publisher_signature_verified
            && self.archive_bytes_verified
            && self.installed_runtime_verified
            && self.native_and_api_source_bytes_verified
            && self.active_overlay_verified
            && self.terminal_not_installed
    }
}

enum ProviderRuntimeEvidence {
    Unverified,
    #[cfg(any(test, feature = "hosting-read-staging"))]
    DisposableFixture,
    // No production issuer exists yet. Only the synthetic contract tests
    // construct this variant; adding a real issuer requires separate review.
    #[allow(dead_code)]
    VerifiedOfficialStock(Box<VerifiedOfficialStockRuntime>),
}

/// Independent runtime evidence is distinct from a source checkout or a
/// fixture's native key record. No key, endpoint or credential is exposed.
/// The future transport must also prove the native owner matches the mapped
/// non-admin site user; read-only access is necessary, not sufficient.
pub struct ProviderEvidence {
    source_revision: String,
    runtime: ProviderRuntimeEvidence,
    read_only_access_key: bool,
}

impl ProviderEvidence {
    /// A transport without an independently verified runtime can only fail
    /// closed. This constructor cannot confer trust.
    pub fn unverified(source_revision: String) -> Self {
        Self {
            source_revision,
            runtime: ProviderRuntimeEvidence::Unverified,
            read_only_access_key: false,
        }
    }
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
        && evidence.read_only_access_key
        && matches!(
            &evidence.runtime,
            ProviderRuntimeEvidence::VerifiedOfficialStock(runtime) if runtime.is_reviewed()
        )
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

    // Synthetic positive control only: no production code can issue this
    // witness, and these literals do not attest any installed provider.
    fn synthetic_runtime() -> VerifiedOfficialStockRuntime {
        VerifiedOfficialStockRuntime {
            identity: reviewed_official_stock(),
            publisher_signature_verified: true,
            archive_bytes_verified: true,
            installed_runtime_verified: true,
            native_and_api_source_bytes_verified: true,
            active_overlay_verified: true,
            terminal_not_installed: true,
        }
    }

    struct MockProvider<'a> {
        calls: Cell<usize>,
        verified: bool,
        fixture_only: bool,
        witness: VerifiedOfficialStockRuntime,
        pin: &'static str,
        read_only: bool,
        status: u16,
        exit: Option<&'static str>,
        body: String,
        on_read: Option<&'a dyn Fn()>,
        degrade_evidence: bool,
        drift_overlay_after_read: bool,
    }

    impl MockProvider<'_> {
        fn new() -> Self {
            Self {
                calls: Cell::new(0),
                verified: true,
                fixture_only: false,
                witness: synthetic_runtime(),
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
                drift_overlay_after_read: false,
            }
        }
    }

    impl HestiaReadTransport for MockProvider<'_> {
        fn evidence(&self) -> ProviderEvidence {
            ProviderEvidence {
                source_revision: self.pin.into(),
                runtime: if !self.verified || (self.degrade_evidence && self.calls.get() != 0) {
                    ProviderRuntimeEvidence::Unverified
                } else if self.fixture_only {
                    ProviderRuntimeEvidence::DisposableFixture
                } else {
                    let mut runtime = self.witness.clone();
                    if self.drift_overlay_after_read && self.calls.get() != 0 {
                        runtime.identity.active_quota_sha256 =
                            runtime.identity.stock_quota_sha256.clone();
                    }
                    ProviderRuntimeEvidence::VerifiedOfficialStock(Box::new(runtime))
                },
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
                pin: "6e1d84cb7a64f9840e8f702e0f31fc17c8127bc0",
                ..MockProvider::new()
            },
            MockProvider {
                pin: "7f61ab55ac505503bb0ef685b8a920ad83094694",
                ..MockProvider::new()
            },
            MockProvider {
                fixture_only: true,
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
    fn official_stock_provenance_mismatch_or_missing_verification_never_calls_provider() {
        let fixture = Fixture::new();
        let authority = Authority::new(good_scope());
        let identity_mutations: &[fn(&mut OfficialStockIdentity)] = &[
            |id| id.stock_source_revision = "6e1d84cb7a64f9840e8f702e0f31fc17c8127bc0".into(),
            |id| id.overlay_source_revision = id.stock_source_revision.clone(),
            |id| id.suite = "wrong-suite".into(),
            |id| id.architecture = "arm64".into(),
            |id| id.publisher_fingerprint = "forged-fingerprint".into(),
            |id| id.publisher_key_sha256 = "forged-key".into(),
            |id| id.in_release_sha256 = "wrong-release".into(),
            |id| id.packages_sha256 = "wrong-packages".into(),
            |id| id.archive_sha256[0] = "wrong-hestia".into(),
            |id| id.archive_sha256[1] = "wrong-nginx".into(),
            |id| id.archive_sha256[2] = "wrong-php".into(),
            |id| id.archive_sha256[3] = "wrong-terminal".into(),
            |id| id.installed_versions[0] = "1.10.11-99+ubuntu26.04".into(),
            |id| id.installed_versions[1] = "wrong-nginx-version".into(),
            |id| id.installed_versions[2] = "wrong-php-version".into(),
            |id| id.installed_binary_sha256[0] = "wrong-nginx-binary".into(),
            |id| id.installed_binary_sha256[1] = "wrong-php-binary".into(),
            |id| id.installed_binary_sha256[2] = "wrong-php-fpm-binary".into(),
            |id| id.stock_quota_sha256 = "wrong-stock-template".into(),
            |id| id.active_quota_sha256 = id.stock_quota_sha256.clone(),
            |id| id.native_source_entries -= 1,
            |id| id.api_source_entries -= 1,
        ];
        for mutate in identity_mutations {
            let mut provider = MockProvider::new();
            mutate(&mut provider.witness.identity);
            denied(
                read(&fixture, &authority, Some(&provider), ReadOperation::Status),
                ReadError::ProviderUnverified,
                &provider,
            );
        }

        let verification_mutations: &[fn(&mut VerifiedOfficialStockRuntime)] = &[
            |proof| proof.publisher_signature_verified = false,
            |proof| proof.archive_bytes_verified = false,
            |proof| proof.installed_runtime_verified = false,
            |proof| proof.native_and_api_source_bytes_verified = false,
            |proof| proof.active_overlay_verified = false,
            |proof| proof.terminal_not_installed = false,
        ];
        for mutate in verification_mutations {
            let mut provider = MockProvider::new();
            mutate(&mut provider.witness);
            denied(
                read(&fixture, &authority, Some(&provider), ReadOperation::Status),
                ReadError::ProviderUnverified,
                &provider,
            );
        }

        // A copied matching version pin or disposable proof is not an issuer.
        let unverified = ProviderEvidence::unverified(HESTIA_SOURCE_PIN.into());
        assert!(!verified_provider(&unverified));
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
    fn changed_official_overlay_during_read_drops_the_receipt() {
        let fixture = Fixture::new();
        let authority = Authority::new(good_scope());
        let provider = MockProvider {
            drift_overlay_after_read: true,
            ..MockProvider::new()
        };
        assert_eq!(
            read(&fixture, &authority, Some(&provider), ReadOperation::Status).err(),
            Some(ReadError::ProviderUnverified)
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
