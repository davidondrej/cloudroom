//! Explicitly isolated Hestia HTTPS transport; never constructed by production APIs.

use super::{
    DomainRead, HESTIA_SOURCE_PIN, HestiaReadTransport, MAX_PROVIDER_RESPONSE_BYTES,
    NativeReadResponse, ProviderEvidence, ProviderRuntimeEvidence, ReadError, TransportFailure,
    read_native,
};
use reqwest::{Certificate, Url, redirect::Policy};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::Read,
    net::SocketAddr,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
    thread,
    time::Duration,
};

const COMMAND: &str = "v-list-web-domain";
const MAX_PROOF_BYTES: u64 = 8 * 1024;
const MAX_CERT_BYTES: u64 = 64 * 1024;
const DEADLINE: Duration = Duration::from_secs(8);

/// Produced only by the isolated Hestia provisioner, from native key owner,
/// root user and named permission-profile evidence. Not self-attestation by a
/// tenant, and not a replacement for native owner checks. No Debug/Serialize.
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CredentialProof {
    source_revision: String,
    native_owner: String,
    native_root_user: String,
    native_commands: Vec<String>,
    access_key: String,
    secret_key: String,
    hostname: String,
}

impl CredentialProof {
    fn valid(&self) -> bool {
        self.source_revision == HESTIA_SOURCE_PIN
            && panel_user(&self.native_owner)
            && panel_user(&self.native_root_user)
            && self.native_owner != self.native_root_user
            && !matches!(self.native_owner.as_str(), "admin" | "root")
            && self.native_commands == [COMMAND]
            && key_part(&self.access_key)
            && key_part(&self.secret_key)
            && fixture_name(&self.hostname)
    }
}

fn panel_user(name: &str) -> bool {
    name.len() <= 32
        && name.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
}

fn key_part(value: &str) -> bool {
    !value.is_empty() && value.len() <= 512 && value.bytes().all(|b| b.is_ascii_graphic())
}

fn fixture_name(value: &str) -> bool {
    value.len() <= 253
        && value.ends_with(".test")
        && value.split('.').all(|part| {
            !part.is_empty()
                && part.len() <= 63
                && part.as_bytes()[0].is_ascii_alphanumeric()
                && part.as_bytes()[part.len() - 1].is_ascii_alphanumeric()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

/// A loopback-only, pinned-private-CA transport. Both endpoint and credential
/// mapping are operator-provisioned in the disposable fixture. No public
/// provider endpoint, credential, caller-controlled URL or network proxy.
struct StagingTransport {
    proof: CredentialProof,
    address: SocketAddr,
    tls_name: String,
    ca: Certificate,
}

impl StagingTransport {
    fn new(
        proof: CredentialProof,
        address: SocketAddr,
        tls_name: &str,
        ca_pem: &[u8],
    ) -> Result<Self, ReadError> {
        if !proof.valid()
            || !address.ip().is_loopback()
            || address.port() == 0
            || !(fixture_name(tls_name) || tls_name == "localhost")
            || ca_pem.is_empty()
            || ca_pem.len() as u64 > MAX_CERT_BYTES
        {
            return Err(ReadError::ProviderUnverified);
        }
        let ca = Certificate::from_pem(ca_pem).map_err(|_| ReadError::ProviderUnverified)?;
        Ok(Self {
            proof,
            address,
            tls_name: tls_name.into(),
            ca,
        })
    }

    async fn request(&self) -> Result<NativeReadResponse, TransportFailure> {
        let endpoint = Url::parse(&format!(
            "https://{}:{}/api/",
            self.tls_name,
            self.address.port()
        ))
        .map_err(|_| TransportFailure)?;
        let client = reqwest::Client::builder()
            .https_only(true)
            .no_proxy()
            .redirect(Policy::none())
            .resolve(&self.tls_name, self.address)
            .tls_built_in_root_certs(false)
            .add_root_certificate(self.ca.clone())
            .connect_timeout(DEADLINE)
            .timeout(DEADLINE)
            .build()
            .map_err(|_| TransportFailure)?;
        let mut response = client
            .post(endpoint)
            .form(&[
                ("access_key", self.proof.access_key.as_str()),
                ("secret_key", self.proof.secret_key.as_str()),
                ("cmd", COMMAND),
                ("arg1", self.proof.native_owner.as_str()),
                ("arg2", self.proof.hostname.as_str()),
                ("arg3", "json"),
                ("returncode", "no"),
            ])
            .send()
            .await
            .map_err(|_| TransportFailure)?;
        let http_status = response.status().as_u16();
        let exit_headers = response.headers().get_all("Hestia-Exit-Code");
        let mut values = exit_headers.iter();
        let hestia_exit_code = values.next().and_then(|value| value.to_str().ok());
        let hestia_exit_code = if values.next().is_none() {
            hestia_exit_code.map(str::to_owned)
        } else {
            None
        };
        if response
            .content_length()
            .is_some_and(|size| size > MAX_PROVIDER_RESPONSE_BYTES as u64)
        {
            return Err(TransportFailure);
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| TransportFailure)? {
            if chunk.len() > MAX_PROVIDER_RESPONSE_BYTES.saturating_sub(body.len()) {
                return Err(TransportFailure);
            }
            body.extend_from_slice(&chunk);
        }
        Ok(NativeReadResponse {
            http_status,
            hestia_exit_code,
            body,
        })
    }
}

impl HestiaReadTransport for StagingTransport {
    fn evidence(&self) -> ProviderEvidence {
        ProviderEvidence {
            source_revision: self.proof.source_revision.clone(),
            // Even an exact reviewed source pin and valid native fixture key
            // are not an installed-runtime attestation for managed hosting.
            runtime: ProviderRuntimeEvidence::DisposableFixture,
            read_only_access_key: self.proof.native_commands == [COMMAND],
        }
    }

    fn read_domain(&self, request: DomainRead<'_>) -> Result<NativeReadResponse, TransportFailure> {
        if request.command() != COMMAND
            || request.arguments()
                != [
                    self.proof.native_owner.as_str(),
                    self.proof.hostname.as_str(),
                    "json",
                ]
        {
            return Err(TransportFailure);
        }
        // The reusable service boundary is synchronous. Use a disposable
        // worker runtime so this also works when called from async fixtures.
        thread::scope(|scope| {
            scope
                .spawn(|| {
                    tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                        .map_err(|_| TransportFailure)?
                        .block_on(self.request())
                })
                .join()
                .unwrap_or(Err(TransportFailure))
        })
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeReceipt {
    provider_source_revision: &'static str,
    hostname: String,
    suspended: bool,
    ssl_configured: bool,
    https_verified: bool,
    provider_exit_code: u8,
}

fn probe(transport: &StagingTransport) -> Result<ProbeReceipt, ReadError> {
    let response = transport
        .read_domain(DomainRead {
            user: &transport.proof.native_owner,
            hostname: &transport.proof.hostname,
        })
        .map_err(|_| ReadError::ProviderTransportFailed)?;
    let row = read_native(response, &transport.proof.hostname)?;
    Ok(ProbeReceipt {
        provider_source_revision: HESTIA_SOURCE_PIN,
        hostname: transport.proof.hostname.clone(),
        suspended: row.suspended.yes(),
        ssl_configured: row.ssl.yes(),
        https_verified: false,
        provider_exit_code: 0,
    })
}

fn read_proof(path: &Path) -> Result<CredentialProof, ReadError> {
    let denied = |_| ReadError::ProviderUnverified;
    let parent = path
        .parent()
        .filter(|p| p.is_absolute())
        .ok_or(ReadError::ProviderUnverified)?
        .canonicalize()
        .map_err(denied)?;
    let metadata = parent.symlink_metadata().map_err(denied)?;
    // SAFETY: geteuid reads the current process's effective UID.
    let uid = unsafe { libc::geteuid() };
    if !metadata.is_dir() || metadata.uid() != uid || metadata.mode() & 0o077 != 0 {
        return Err(ReadError::ProviderUnverified);
    }
    for directory in parent.ancestors() {
        if directory.join(".git").try_exists().map_err(denied)? {
            return Err(ReadError::ProviderUnverified);
        }
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(parent.join(path.file_name().ok_or(ReadError::ProviderUnverified)?))
        .map_err(denied)?;
    let metadata = file.metadata().map_err(denied)?;
    if !metadata.is_file()
        || metadata.uid() != uid
        || metadata.nlink() != 1
        || metadata.mode() & 0o077 != 0
        || metadata.len() > MAX_PROOF_BYTES
    {
        return Err(ReadError::ProviderUnverified);
    }
    let mut bytes = Vec::new();
    file.take(MAX_PROOF_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(denied)?;
    if bytes.len() as u64 > MAX_PROOF_BYTES {
        return Err(ReadError::ProviderUnverified);
    }
    serde_json::from_slice(&bytes).map_err(|_| ReadError::ProviderUnverified)
}

/// Operator-only standalone fixture probe, deliberately not a managed grant
/// or paid entitlement. Reads one fictional .test domain via a loopback TLS
/// provider. Credentials come from a private, provisioner-created file.
pub fn probe_fixture(
    address: SocketAddr,
    tls_name: &str,
    ca_path: &Path,
    proof_path: &Path,
) -> Result<ProbeReceipt, ReadError> {
    let metadata = fs::symlink_metadata(ca_path).map_err(|_| ReadError::ProviderUnverified)?;
    if !metadata.is_file() || metadata.len() > MAX_CERT_BYTES || metadata.len() == 0 {
        return Err(ReadError::ProviderUnverified);
    }
    let mut pem = Vec::new();
    File::open(ca_path)
        .map_err(|_| ReadError::ProviderUnverified)?
        .take(MAX_CERT_BYTES + 1)
        .read_to_end(&mut pem)
        .map_err(|_| ReadError::ProviderUnverified)?;
    let proof = read_proof(proof_path)?;
    probe(&StagingTransport::new(proof, address, tls_name, &pem)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        os::unix::fs::{DirBuilderExt, PermissionsExt, symlink},
        path::PathBuf,
        process::Command,
        sync::{
            Arc,
            atomic::{AtomicU64, Ordering},
        },
    };
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
        time::timeout,
    };
    use tokio_rustls::{
        TlsAcceptor,
        rustls::{
            ServerConfig,
            pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer},
        },
    };

    fn proof() -> CredentialProof {
        CredentialProof {
            source_revision: HESTIA_SOURCE_PIN.into(),
            native_owner: "fixture-a".into(),
            native_root_user: "admin".into(),
            native_commands: vec![COMMAND.into()],
            access_key: "fixture-access".into(),
            secret_key: "fixture-secret+encoded".into(),
            hostname: "fixture.test".into(),
        }
    }

    struct Certs(PathBuf);

    impl Certs {
        fn new() -> Self {
            static ID: AtomicU64 = AtomicU64::new(0);
            let p = std::env::temp_dir().join(format!(
                "bapx-hestia-staging-{}-{}",
                std::process::id(),
                ID.fetch_add(1, Ordering::Relaxed)
            ));
            fs::DirBuilder::new().mode(0o700).create(&p).unwrap();
            let certs = Self(p);
            fs::write(
                certs.0.join("leaf.ext"),
                "basicConstraints=critical,CA:FALSE\nsubjectAltName=DNS:hestia.local.test\nextendedKeyUsage=serverAuth\n",
            )
        .unwrap();
            certs.openssl(&[
                "req",
                "-x509",
                "-new",
                "-newkey",
                "ec",
                "-pkeyopt",
                "ec_paramgen_curve:prime256v1",
                "-nodes",
                "-days",
                "1",
                "-subj",
                "/CN=Disposable Hestia CA",
                "-addext",
                "basicConstraints=critical,CA:TRUE",
                "-keyout",
                "ca.key",
                "-out",
                "ca.pem",
            ]);
            certs.openssl(&[
                "req",
                "-new",
                "-newkey",
                "ec",
                "-pkeyopt",
                "ec_paramgen_curve:prime256v1",
                "-nodes",
                "-subj",
                "/CN=hestia.local.test",
                "-keyout",
                "leaf.key",
                "-out",
                "leaf.csr",
            ]);
            certs.openssl(&[
                "x509",
                "-req",
                "-in",
                "leaf.csr",
                "-CA",
                "ca.pem",
                "-CAkey",
                "ca.key",
                "-set_serial",
                "1",
                "-days",
                "1",
                "-extfile",
                "leaf.ext",
                "-outform",
                "DER",
                "-out",
                "leaf.der",
            ]);
            certs.openssl(&[
                "pkcs8",
                "-topk8",
                "-nocrypt",
                "-in",
                "leaf.key",
                "-outform",
                "DER",
                "-out",
                "leaf-key.der",
            ]);
            certs
        }

        fn openssl(&self, args: &[&str]) {
            let output = Command::new("openssl")
                .args(args)
                .current_dir(&self.0)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "fixture certificate generation failed"
            );
        }

        fn acceptor(&self) -> TlsAcceptor {
            let cert = CertificateDer::from(fs::read(self.0.join("leaf.der")).unwrap());
            let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(
                fs::read(self.0.join("leaf-key.der")).unwrap(),
            ));
            let provider = Arc::new(tokio_rustls::rustls::crypto::ring::default_provider());
            let config = ServerConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(vec![cert], key)
                .unwrap();
            TlsAcceptor::from(Arc::new(config))
        }

        fn ca(&self) -> Vec<u8> {
            fs::read(self.0.join("ca.pem")).unwrap()
        }
    }

    impl Drop for Certs {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    async fn serve(listener: TcpListener, acceptor: TlsAcceptor, answer: String, valid_tls: bool) {
        let (tcp, _) = listener.accept().await.unwrap();
        let handshake = acceptor.accept(tcp).await;
        if !valid_tls {
            assert!(handshake.is_err());
            return;
        }
        let mut stream = handshake.unwrap();
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") && head.len() < 4096 {
            head.push(stream.read_u8().await.unwrap());
        }
        let headers = String::from_utf8(head).unwrap();
        assert!(headers.starts_with("POST /api/ HTTP/1.1\r\n"));
        let length: usize = headers
            .lines()
            .find_map(|line| {
                line.to_ascii_lowercase()
                    .strip_prefix("content-length:")
                    .map(str::trim)
                    .map(str::to_owned)
            })
            .unwrap()
            .parse()
            .unwrap();
        assert!(length < 4096);
        let mut body = vec![0; length];
        stream.read_exact(&mut body).await.unwrap();
        let query = Url::parse(&format!(
            "https://fixture.test/?{}",
            String::from_utf8(body).unwrap()
        ))
        .unwrap();
        let pairs: std::collections::BTreeMap<_, _> = query.query_pairs().into_owned().collect();
        let expected = proof();
        assert_eq!(pairs.len(), 7);
        assert_eq!(pairs.get("access_key"), Some(&expected.access_key));
        assert_eq!(pairs.get("secret_key"), Some(&expected.secret_key));
        assert_eq!(pairs.get("cmd").map(String::as_str), Some(COMMAND));
        assert_eq!(pairs.get("arg1"), Some(&expected.native_owner));
        assert_eq!(pairs.get("arg2"), Some(&expected.hostname));
        assert_eq!(pairs.get("arg3").map(String::as_str), Some("json"));
        assert_eq!(pairs.get("returncode").map(String::as_str), Some("no"));
        stream.write_all(answer.as_bytes()).await.unwrap();
        stream.shutdown().await.unwrap();
    }

    async fn exchange(
        certs: &Certs,
        ca: &[u8],
        answer: String,
        valid_tls: bool,
    ) -> Result<ProbeReceipt, ReadError> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(serve(listener, certs.acceptor(), answer, valid_tls));
        let transport = StagingTransport::new(proof(), address, "hestia.local.test", ca).unwrap();
        let result = tokio::task::spawn_blocking(move || probe(&transport))
            .await
            .unwrap();
        timeout(DEADLINE, server).await.unwrap().unwrap();
        result
    }

    fn http_answer(status: &str, headers: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n{body}",
            body.len()
        )
    }

    #[test]
    fn private_proof_rejects_unsafe_paths_and_permissions() {
        let certs = Certs::new();
        let path = certs.0.join("proof.json");
        let sample = serde_json::json!({
            "sourceRevision": HESTIA_SOURCE_PIN,
            "nativeOwner": "fixture-a",
            "nativeRootUser": "admin",
            "nativeCommands": [COMMAND],
            "accessKey": "fictional-access",
            "secretKey": "fictional-secret",
            "hostname": "fixture.test"
        });
        fs::write(&path, sample.to_string()).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(read_proof(&path).is_ok_and(|proof| proof.valid()));

        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(read_proof(&path).is_err());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        fs::set_permissions(&certs.0, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(read_proof(&path).is_err());
        fs::set_permissions(&certs.0, fs::Permissions::from_mode(0o700)).unwrap();

        let alias = certs.0.join("alias.json");
        symlink(&path, &alias).unwrap();
        assert!(read_proof(&alias).is_err());
        fs::remove_file(&alias).unwrap();
        fs::hard_link(&path, &alias).unwrap();
        assert!(read_proof(&path).is_err());
        assert!(read_proof(&alias).is_err());
        fs::remove_file(&alias).unwrap();

        let git = certs.0.join(".git");
        fs::create_dir(&git).unwrap();
        assert!(read_proof(&path).is_err());
        fs::remove_dir(&git).unwrap();
        fs::write(&path, vec![b'x'; MAX_PROOF_BYTES as usize + 1]).unwrap();
        assert!(read_proof(&path).is_err());
        fs::write(&path, b"{ malformed").unwrap();
        assert!(read_proof(&path).is_err());
    }

    #[test]
    fn isolated_release_candidate_does_not_promote_production_contract_pin() {
        let certs = Certs::new();
        let address = "127.0.0.1:8083".parse().unwrap();
        let transport =
            StagingTransport::new(proof(), address, "hestia.local.test", &certs.ca()).unwrap();
        let evidence = transport.evidence();
        assert_eq!(evidence.source_revision, HESTIA_SOURCE_PIN);
        assert!(evidence.read_only_access_key);
        assert!(!super::super::verified_provider(&evidence));

        for source in [
            "6e1d84cb7a64f9840e8f702e0f31fc17c8127bc0",
            "7f61ab55ac505503bb0ef685b8a920ad83094694",
            "unreviewed-source",
        ] {
            let mut candidate = proof();
            candidate.source_revision = source.into();
            let rejected =
                StagingTransport::new(candidate, address, "hestia.local.test", &certs.ca());
            assert!(rejected.is_err());
        }

        // A private credential JSON record cannot claim official runtime
        // verification, even if it includes the reviewed source and pin.
        let mut forged = serde_json::json!({
            "sourceRevision": HESTIA_SOURCE_PIN,
            "nativeOwner": "fixture-a",
            "nativeRootUser": "admin",
            "nativeCommands": [COMMAND],
            "accessKey": "fictional-access",
            "secretKey": "fictional-secret",
            "hostname": "fixture.test"
        });
        forged["verifiedRuntime"] = true.into();
        assert!(serde_json::from_value::<CredentialProof>(forged.clone()).is_err());
        forged.as_object_mut().unwrap().remove("verifiedRuntime");
        forged["officialStockRuntime"] = serde_json::json!({
            "overlaySourceRevision": HESTIA_SOURCE_PIN,
            "publisherFingerprint": "159F0BD6EC2656F183BFD07BA189E93654F0B0E5"
        });
        assert!(serde_json::from_value::<CredentialProof>(forged).is_err());
    }

    #[test]
    fn fixture_transport_rejects_non_loopback_and_real_customer_names() {
        let certs = Certs::new();
        for (address, name) in [
            ("192.0.2.1:8083", "hestia.local.test"),
            ("127.0.0.1:0", "hestia.local.test"),
            ("127.0.0.1:8083", "bapx.in"),
            ("127.0.0.1:8083", "hestia.local.test/api/"),
        ] {
            let address = address.parse().unwrap();
            let rejected = StagingTransport::new(proof(), address, name, &certs.ca());
            assert!(rejected.is_err());
        }
        let mut real_site = proof();
        real_site.hostname = "customer.app.bapx.in".into();
        assert!(
            StagingTransport::new(
                real_site,
                "127.0.0.1:8083".parse().unwrap(),
                "hestia.local.test",
                &certs.ca(),
            )
            .is_err()
        );
    }

    #[tokio::test]
    async fn exact_https_form_receipt_and_invalid_native_results() {
        let certs = Certs::new();
        let ca = certs.ca();
        let body = r#"{"fixture.test":{"SSL":"yes","SUSPENDED":"no","DOCUMENT_ROOT":"/private"}}"#;
        let receipt = exchange(
            &certs,
            &ca,
            http_answer("200 OK", "Hestia-Exit-Code: 0\r\n", body),
            true,
        )
        .await
        .unwrap();
        let receipt = serde_json::to_value(receipt).unwrap();
        assert_eq!(receipt["hostname"], "fixture.test");
        assert_eq!(receipt["sslConfigured"], true);
        assert_eq!(receipt["httpsVerified"], false);
        assert!(!receipt.to_string().contains("private"));
        for answer in [
            http_answer("200 OK", "Hestia-Exit-Code: 10\r\n", body),
            http_answer(
                "200 OK",
                "Hestia-Exit-Code: 0\r\nHestia-Exit-Code: 0\r\n",
                body,
            ),
            http_answer(
                "302 Found",
                "Location: https://other.test/\r\nHestia-Exit-Code: 0\r\n",
                body,
            ),
        ] {
            assert_eq!(
                exchange(&certs, &ca, answer, true).await.err(),
                Some(ReadError::ProviderResponseInvalid)
            );
        }
    }

    #[tokio::test]
    async fn rejects_untrusted_tls_and_refuses_mismatched_owner_or_domain_without_network() {
        let certs = Certs::new();
        let wrong = Certs::new();
        assert_eq!(
            exchange(&certs, &wrong.ca(), String::new(), false)
                .await
                .err(),
            Some(ReadError::ProviderTransportFailed)
        );
        let transport = StagingTransport::new(
            proof(),
            "127.0.0.1:1".parse().unwrap(),
            "hestia.local.test",
            &certs.ca(),
        )
        .unwrap();
        assert!(
            transport
                .read_domain(DomainRead {
                    user: "fixture-b",
                    hostname: "fixture.test",
                })
                .is_err()
        );
        assert!(
            transport
                .read_domain(DomainRead {
                    user: "fixture-a",
                    hostname: "sibling.test",
                })
                .is_err()
        );
        let mut root = proof();
        root.native_owner = root.native_root_user.clone();
        assert!(!root.valid());
        let mut write = proof();
        write.native_commands.push("v-add-web-domain".into());
        assert!(!write.valid());
        let mut wrong_pin = proof();
        wrong_pin.source_revision = "wrong".into();
        assert!(!wrong_pin.valid());
    }
}
