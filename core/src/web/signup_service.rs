//! Email-verified registration. Mutation routes are mounted only by the isolated harness.
//! One portal/account writer, stable operator-provisioned key, private local filesystem.
use super::*;
use axum::{Extension, http::Uri};
use ring::hmac;
use std::{fs, os::unix::fs::OpenOptionsExt};

const COOLDOWN: u64 = 60;
const LIFETIME: u64 = 600;
const WINDOW: u64 = 3600;
const ADDRESS_SENDS: usize = 3;
const ADDRESS_GUESSES: usize = 5;
const PORTAL_SENDS: usize = 120;
const MAX_LEDGER: u64 = 128 * 1024;
const KEY_CHECK: &[u8] = b"bapx-email-signup/v2/key";
const CODE_INVALID: Failure = Failure(
    StatusCode::BAD_REQUEST,
    "This signup code is invalid or expired.",
);

const BROWSER_COOKIE: &str = "__Host-bapx-signup";
const BROWSER_TTL: u64 = 900;
const SESSION_SIGNING: &[u8] = b"bapx-email-signup/browser/v1\0";
const FLOW_SIGNING: &[u8] = b"bapx-email-signup/browser-flow/v1\0";

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Availability {
    pub(super) email_code_signup: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RequestCode {
    email: String,
}

#[derive(Serialize)]
struct Receipt {
    flow: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FinishCode {
    email: String,
    flow: String,
    code: String,
    password: String,
}

pub(super) fn code_routes(signup: Arc<Signup>) -> Router<Arc<Site>> {
    Router::new()
        .route("/signup/code/request", post(request_code))
        .route("/signup/code/finish", post(finish_code))
        .layer(Extension(signup))
}

async fn request_code(
    Extension(signup): Extension<Arc<Signup>>,
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
    uri: Uri,
    input: Result<Json<RequestCode>, JsonRejection>,
) -> Result<Response, Failure> {
    if !signup.is_for_site(&site) {
        return Err(MISSING);
    }
    if uri.query().is_some() {
        return Err(INVALID);
    }
    let RequestCode { email } = body(input)?;
    let now = unix_seconds()?;
    let browser = cookie_token(&headers)
        .and_then(|token| signup.parse_browser(&token, now))
        .map(Ok)
        .unwrap_or_else(|| signup.fresh_browser(now))?;
    let flow = signup.begin(&browser, &email)?;
    Ok((
        StatusCode::ACCEPTED,
        [(
            header::SET_COOKIE,
            signup_cookie(&browser.token, browser.expires - now),
        )],
        Json(Receipt { flow }),
    )
        .into_response())
}

async fn finish_code(
    Extension(signup): Extension<Arc<Signup>>,
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
    uri: Uri,
    input: Result<Json<FinishCode>, JsonRejection>,
) -> Result<Response, Failure> {
    if !signup.is_for_site(&site) {
        return Err(MISSING);
    }
    if uri.query().is_some() {
        return Err(INVALID);
    }
    let FinishCode {
        email,
        flow,
        code,
        password,
    } = body(input)?;
    let now = unix_seconds()?;
    let browser = cookie_token(&headers)
        .and_then(|token| signup.parse_browser(&token, now))
        .ok_or(CODE_INVALID)?;
    let member = signup.finish(&browser, email, flow, code, password).await?;
    Ok((
        StatusCode::CREATED,
        [(header::SET_COOKIE, signup_cookie("", 0))],
        Json(member),
    )
        .into_response())
}

fn signup_cookie(token: &str, ttl: u64) -> String {
    format!("{BROWSER_COOKIE}={token}; Max-Age={ttl}; {COOKIE_ATTRIBUTES}")
}

fn cookie_token(headers: &HeaderMap) -> Option<String> {
    let mut values = headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|cookies| cookies.split(';'))
        .filter_map(|cookie| cookie.trim().split_once('='))
        .filter(|(name, _)| *name == BROWSER_COOKIE);
    let (_, first) = values.next()?;
    values.next().is_none().then(|| first.to_owned())
}

struct Browser {
    token: String,
    expires: u64,
}

fn hex_char(value: u8) -> bool {
    value.is_ascii_digit() || (b'a'..=b'f').contains(&value)
}

/// Transactional signup delivery, not hosted customer mail. An implementation
/// must enforce its own bounded timeouts and must not log/retain the plaintext code.
pub(super) trait Sender: Send + Sync {
    fn send_code(
        &self,
        address: &str,
        flow: &str,
        attempt_id: &str,
        code: &str,
    ) -> Result<(), DeliveryFailed>;
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum DeliveryFailed {
    /// A definite refusal, or a failure before a message could be submitted.
    Rejected,
    /// Submission may have happened but no acceptance was witnessed.
    Indeterminate,
}

#[cfg(any(test, feature = "signup-smtp-staging"))]
#[path = "signup_service/smtp.rs"]
mod smtp;

#[cfg(any(test, feature = "signup-smtp-staging"))]
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::web) struct RelayAccount {
    pub recipient: String,
    pub username: String,
    pub password: String,
}

#[cfg(any(test, feature = "signup-smtp-staging"))]
pub(super) fn open_staging(
    site: Arc<Site>,
    relay: std::net::SocketAddr,
    ca_pem: &[u8],
    account: Option<RelayAccount>,
) -> io::Result<Arc<Signup>> {
    let sender = match account {
        Some(account) => smtp::SignupSmtpSender::for_vps_relay(relay, ca_pem, account),
        None => smtp::SignupSmtpSender::for_catcher(relay, ca_pem),
    }
    .map_err(|_| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            "Invalid staging SMTP configuration",
        )
    })?;
    let key = random_bytes::<32>().map_err(|_| invalid_store())?;
    Signup::open(
        site,
        Setup::Enabled {
            key,
            sender: Arc::new(sender),
        },
    )?
    .ok_or_else(invalid_store)
}

#[derive(Default)]
pub(super) enum Setup {
    #[default]
    Disabled,
    Enabled {
        key: [u8; 32],
        sender: Arc<dyn Sender>,
    },
}

pub(super) struct Signup {
    // Bind the ledger, operator and one account writer at construction. The
    // eventual router should hold this service separately from Site (no cycle).
    site: Arc<Site>,
    ledger: ProofStore,
    sender: Arc<dyn Sender>,
    requests: Arc<Semaphore>,
    confirmations: Arc<Semaphore>,
}

impl Signup {
    pub(super) fn open(site: Arc<Site>, setup: Setup) -> io::Result<Option<Arc<Self>>> {
        let Setup::Enabled { key, sender } = setup else {
            return Ok(None);
        };
        if key == [0; 32] {
            return Err(invalid_store());
        }
        let account_dir = site
            .accounts
            .as_ref()
            .and_then(|accounts| accounts.file.parent())
            .ok_or_else(invalid_store)?;
        let ledger = ProofStore::open(account_dir, key)?;
        Ok(Some(Arc::new(Self {
            site,
            ledger,
            sender,
            requests: Arc::new(Semaphore::new(2)),
            confirmations: Arc::new(Semaphore::new(2)),
        })))
    }

    pub(super) fn is_for_site(&self, site: &Arc<Site>) -> bool {
        Arc::ptr_eq(&self.site, site)
    }

    fn fresh_browser(&self, now: u64) -> Result<Browser, Failure> {
        let expires = now.checked_add(BROWSER_TTL).ok_or(UNAVAILABLE)?;
        let claims = format!("{expires:016x}{}", hex(&random_bytes::<32>()?));
        let digest = hex(&self
            .ledger
            .tag(&[SESSION_SIGNING, claims.as_bytes()].concat()));
        Ok(Browser {
            token: format!("{claims}{digest}"),
            expires,
        })
    }

    fn parse_browser(&self, token: &str, now: u64) -> Option<Browser> {
        if token.len() != 144 || !token.bytes().all(hex_char) {
            return None;
        }
        let (claims, mac) = token.split_at(80);
        let expires = u64::from_str_radix(&claims[..16], 16).ok()?;
        if expires <= now || expires - now > BROWSER_TTL {
            return None;
        }
        let mut signature = [0u8; 32];
        for (i, byte) in signature.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&mac[i * 2..i * 2 + 2], 16).ok()?;
        }
        hmac::verify(
            &self.ledger.key,
            &[SESSION_SIGNING, claims.as_bytes()].concat(),
            &signature,
        )
        .ok()?;
        Some(Browser {
            token: token.to_owned(),
            expires,
        })
    }

    fn flow(&self, browser: &Browser, address: &str) -> String {
        // The signed browser token is fixed-width, and the address is canonical.
        // The flow is stable for this address/browser even when signup is suppressed.
        hex(&self
            .ledger
            .tag(&[FLOW_SIGNING, browser.token.as_bytes(), address.as_bytes()].concat())[..16])
    }

    /// Starts work if capacity exists. The opaque receipt is not a promise of
    /// admission or mail delivery. Only call from the guarded first-party router.
    fn begin(self: &Arc<Self>, browser: &Browser, email: &str) -> Result<String, Failure> {
        let address = normalize_email(email).ok_or(INVALID)?;
        let flow = self.flow(browser, &address);
        let expires = browser.expires;
        if let Ok(permit) = Arc::clone(&self.requests).try_acquire_owned() {
            let signup = Arc::clone(self);
            let handle = flow.clone();
            tokio::task::spawn_blocking(move || {
                let _permit = permit;
                // Nothing below this line determines the HTTP response. Never
                // expose account existence or per-recipient sender errors.
                if signup.send(&address, &handle, expires).is_err() {
                    eprintln!(
                        "Signup delivery failed to access the private account or proof store."
                    );
                }
            });
        }
        Ok(flow)
    }

    fn send(&self, address: &str, flow: &str, browser_expires: u64) -> io::Result<()> {
        let site = &self.site;
        let accounts = site.accounts.as_ref().ok_or_else(invalid_store)?;
        let operator = site.admin.as_ref().map(|admin| admin.operator_username());
        if reserved(address, operator) || accounts.read()?.members.contains_key(address) {
            return Ok(());
        }
        let Some(stage) = self.ledger.stage(address, flow, browser_expires)? else {
            return Ok(());
        };
        match self
            .sender
            .send_code(address, flow, &stage.attempt_id, &stage.code)
        {
            Ok(()) => {
                // The relay already accepted the message. Retry only the
                // idempotent local acknowledgment, never the SMTP submission.
                for delay_ms in [25, 100] {
                    if self
                        .ledger
                        .delivery_result(address, flow, &stage.attempt_id, true)
                        .is_ok()
                    {
                        return Ok(());
                    }
                    std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                }
                self.ledger
                    .delivery_result(address, flow, &stage.attempt_id, true)
            }
            Err(DeliveryFailed::Rejected) => {
                eprintln!("Signup relay rejected the submission or could not be reached.");
                self.ledger
                    .delivery_result(address, flow, &stage.attempt_id, false)
            }
            // Keep the unverifiable attempt until proof expiry. The code cannot
            // redeem, and another request cannot trigger an immediate duplicate.
            Err(DeliveryFailed::Indeterminate) => {
                eprintln!("Signup relay acceptance was unconfirmed.");
                Ok(())
            }
        }
    }

    /// Confirms only an accepted, unused proof. Does not sign in, elevate, or provision.
    async fn finish(
        self: &Arc<Self>,
        browser: &Browser,
        email: String,
        flow: String,
        code: String,
        password: String,
    ) -> Result<Principal, Failure> {
        let email = normalize_email(&email).ok_or(INVALID)?;
        if flow.len() != 32
            || !flow
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || code.len() != 6
            || !code.bytes().all(|b| b.is_ascii_digit())
            || !valid_registration_password(&password)
        {
            return Err(INVALID);
        }
        if self.flow(browser, &email) != flow || browser.expires <= unix_seconds()? {
            return Err(CODE_INVALID);
        }
        let browser_expires = browser.expires;
        let permit = Arc::clone(&self.confirmations)
            .try_acquire_owned()
            .map_err(|_| LIMITED)?;
        let signup = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let site = &signup.site;
            let accounts = site.accounts.as_ref().ok_or(UNAVAILABLE)?;
            let operator = site.admin.as_ref().map(|admin| admin.operator_username());
            if browser_expires <= unix_seconds()?
                || reserved(&email, operator)
                || !signup
                    .ledger
                    .consume(&email, &flow, &code)
                    .map_err(|_| UNAVAILABLE)?
            {
                return Err(CODE_INVALID);
            }
            // Consume before expensive hashing and before taking the Account writer.
            // A failed account write may burn the proof; the inverse ordering could
            // create a member without durably consuming it.
            let password = PasswordHash::derive(&password)?;
            accounts
                .update(|records| insert_member(records, email, password, operator, CODE_INVALID))
        })
        .await
        .map_err(|_| UNAVAILABLE)?
    }
}

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Recipient {
    sent: Vec<u64>,
    failed: Vec<u64>,
    proof: Option<Proof>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Proof {
    flow: String,
    attempt_id: String,
    expires: u64,
    tag: [u8; 32],
    delivered: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Ledger {
    version: u8,
    key_check: [u8; 32],
    last_write: u64,
    sent: Vec<u64>,
    recipients: BTreeMap<String, Recipient>,
}

impl Ledger {
    fn prune(&mut self, now: u64) -> bool {
        let fresh = |stamp: &u64| now.saturating_sub(*stamp) < WINDOW;
        let sends = self.sent.len();
        self.sent.retain(fresh);
        let mut changed = self.sent.len() != sends;
        self.recipients.retain(|_, entry| {
            let count = entry.sent.len() + entry.failed.len();
            entry.sent.retain(fresh);
            entry.failed.retain(fresh);
            changed |= count != entry.sent.len() + entry.failed.len();
            if entry.proof.as_ref().is_some_and(|p| now >= p.expires) {
                entry.proof = None;
                changed = true;
            }
            let keep = !entry.sent.is_empty() || !entry.failed.is_empty() || entry.proof.is_some();
            changed |= !keep;
            keep
        });
        changed
    }
}

// Intentionally not serialized or debug-printed; the code only goes to Sender.
struct Stage {
    attempt_id: String,
    code: String,
}

struct ProofStore {
    directory: PathBuf,
    key: hmac::Key,
}

impl ProofStore {
    fn open(data: &Path, key: [u8; 32]) -> io::Result<Self> {
        let directory = data.join("signup-proofs");
        match DirBuilder::new().mode(0o700).create(&directory) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
        let info = directory.symlink_metadata()?;
        if !info.is_dir() || info.permissions().mode() & 0o077 != 0 {
            return Err(invalid_store());
        }
        let store = Self {
            directory,
            key: hmac::Key::new(hmac::HMAC_SHA256, &key),
        };
        // Validate initialized state/key before activation, never discard corrupt data.
        store.transaction(|_, _| Ok(((), false)))?;
        Ok(store)
    }

    fn tag(&self, input: &[u8]) -> [u8; 32] {
        hmac::sign(&self.key, input)
            .as_ref()
            .try_into()
            .expect("SHA-256 tag size")
    }

    fn recipient(&self, address: &str) -> String {
        hex(&self.tag(&[b"bapx-email-signup/v1/recipient\0", address.as_bytes()].concat()))
    }

    fn transaction<T>(
        &self,
        mutate: impl FnOnce(&mut Ledger, u64) -> io::Result<(T, bool)>,
    ) -> io::Result<T> {
        // Lock the stable sidecar, not the replaced JSON inode.
        let lock_path = self.directory.join("proofs.lock");
        match lock_path.symlink_metadata() {
            Ok(node) if node.is_file() && node.permissions().mode() & 0o077 == 0 => {}
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            _ => return Err(invalid_store()),
        }
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .mode(0o600)
            .open(&lock_path)?;
        lock.lock()?;
        let path = self.directory.join("proofs.json");
        let mut state: Ledger = match path.symlink_metadata() {
            Ok(info)
                if info.is_file()
                    && info.permissions().mode() & 0o077 == 0
                    && info.len() <= MAX_LEDGER =>
            {
                let mut bytes = Vec::new();
                File::open(&path)?
                    .take(MAX_LEDGER + 1)
                    .read_to_end(&mut bytes)?;
                if bytes.len() as u64 > MAX_LEDGER {
                    return Err(invalid_store());
                }
                serde_json::from_slice(&bytes).map_err(|_| invalid_store())?
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ledger {
                version: 2,
                key_check: self.tag(KEY_CHECK),
                last_write: 0,
                sent: Vec::new(),
                recipients: BTreeMap::new(),
            },
            _ => return Err(invalid_store()),
        };
        let now = unix_seconds().map_err(|_| invalid_store())?;
        if state.version != 2
            || now < state.last_write
            || hmac::verify(&self.key, KEY_CHECK, &state.key_check).is_err()
        {
            return Err(invalid_store());
        }
        let pruned = state.prune(now);
        let (result, changed) = mutate(&mut state, now)?;
        if pruned || changed {
            state.last_write = now;
            admin_store::write_json(&path, &state)?;
        }
        Ok(result)
    }

    fn stage(&self, address: &str, flow: &str, browser_expires: u64) -> io::Result<Option<Stage>> {
        let recipient = self.recipient(address);
        self.transaction(|state, now| {
            if browser_expires <= now
                || state.sent.len() >= PORTAL_SENDS
                || state.recipients.get(&recipient).is_some_and(|entry| {
                    entry.proof.is_some()
                        || entry.sent.len() >= ADDRESS_SENDS
                        || entry.failed.len() >= ADDRESS_GUESSES
                        || entry
                            .sent
                            .last()
                            .is_some_and(|stamp| now.saturating_sub(*stamp) < COOLDOWN)
                })
            {
                return Ok((None, false));
            }
            let code = decimal_code()?;
            let attempt_id = hex(&random_bytes::<16>().map_err(|_| invalid_store())?);
            let proof = Proof {
                flow: flow.to_owned(),
                attempt_id: attempt_id.clone(),
                expires: now
                    .checked_add(LIFETIME)
                    .ok_or_else(invalid_store)?
                    .min(browser_expires),
                tag: self.tag(&proof_input(&recipient, flow, &attempt_id, &code)),
                delivered: false,
            };
            let row = state.recipients.entry(recipient).or_default();
            row.proof = Some(proof);
            row.sent.push(now);
            state.sent.push(now);
            Ok((Some(Stage { attempt_id, code }), true))
        })
    }

    fn delivery_result(
        &self,
        address: &str,
        flow: &str,
        attempt_id: &str,
        delivered: bool,
    ) -> io::Result<()> {
        let recipient = self.recipient(address);
        self.transaction(|state, _| {
            let Some(row) = state.recipients.get_mut(&recipient) else {
                return Ok(((), false));
            };
            let Some(proof) = row.proof.as_mut().filter(|proof| {
                proof.flow == flow && proof.attempt_id == attempt_id && !proof.delivered
            }) else {
                return Ok(((), false));
            };
            if delivered {
                proof.delivered = true;
            } else {
                row.proof = None;
            }
            Ok(((), true))
        })
    }

    fn consume(&self, address: &str, flow: &str, code: &str) -> io::Result<bool> {
        let recipient = self.recipient(address);
        self.transaction(|state, now| {
            let Some(row) = state.recipients.get_mut(&recipient) else {
                return Ok((false, false));
            };
            let Some(proof) = row.proof.as_ref().filter(|p| p.flow == flow && p.delivered) else {
                return Ok((false, false));
            };
            let valid = hmac::verify(
                &self.key,
                &proof_input(&recipient, flow, &proof.attempt_id, code),
                &proof.tag,
            )
            .is_ok();
            if !valid {
                row.failed.push(now);
            }
            if valid || row.failed.len() >= ADDRESS_GUESSES {
                row.proof = None;
            }
            Ok((valid, true))
        })
    }
}

fn proof_input(recipient: &str, flow: &str, attempt_id: &str, code: &str) -> Vec<u8> {
    // Recipient, flow and delivery attempt are fixed-width hex; codes have six digits.
    [
        b"bapx-email-signup/v2/proof\0",
        recipient.as_bytes(),
        flow.as_bytes(),
        attempt_id.as_bytes(),
        code.as_bytes(),
    ]
    .concat()
}

fn decimal_code() -> io::Result<String> {
    const VALUES: u32 = 1_000_000;
    const BOUND: u32 = u32::MAX - u32::MAX % VALUES;
    loop {
        let draw = u32::from_be_bytes(random_bytes().map_err(|_| invalid_store())?);
        if draw < BOUND {
            return Ok(format!("{:06}", draw % VALUES));
        }
    }
}

fn invalid_store() -> io::Error {
    io::Error::other("Unusable signup proof store")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    const EMAIL: &str = "member@example.test";
    const PASS: &str = "disposable new member password";
    const OPERATOR: &str = "operator@example.test";

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!(
                "signup-prerequisite-{}",
                hex(&random_bytes::<16>().unwrap())
            )))
        }

        fn site(&self) -> Arc<Site> {
            let root = self.0.join("site");
            let data = self.0.join("data");
            for page in [
                "index.html",
                "privacy/index.html",
                "mediahub/index.html",
                "docs/index.html",
            ] {
                let path = root.join(page);
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::write(path, "fixture").unwrap();
            }
            let mut site = Site::open(&root, &data).unwrap();
            site.accounts = Some(Accounts::open(&data).unwrap());
            site.admin = Some(
                crate::web::admin::Admin::new(
                    OPERATOR.to_owned(),
                    "fixture-only-operator-password-long-enough",
                )
                .unwrap(),
            );
            Arc::new(site)
        }

        fn signup(&self, site: Arc<Site>, sender: Arc<Mailbox>) -> Arc<Signup> {
            Signup::open(
                site,
                Setup::Enabled {
                    key: [0x65; 32],
                    sender,
                },
            )
            .unwrap()
            .unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[derive(Default)]
    struct Mailbox {
        items: Mutex<BTreeMap<String, String>>,
        fails: AtomicBool,
    }
    impl Sender for Mailbox {
        fn send_code(
            &self,
            _address: &str,
            flow: &str,
            _attempt_id: &str,
            code: &str,
        ) -> Result<(), DeliveryFailed> {
            self.items
                .lock()
                .unwrap()
                .insert(flow.to_owned(), code.to_owned());
            if self.fails.load(Ordering::Relaxed) {
                Err(DeliveryFailed::Rejected)
            } else {
                Ok(())
            }
        }
    }

    #[test]
    fn disabled_signup_never_creates_state() {
        let fixture = Fixture::new();
        assert!(
            Signup::open(fixture.site(), Setup::default())
                .unwrap()
                .is_none()
        );
        assert!(!fixture.0.join("data/accounts/signup-proofs").exists());
    }

    #[tokio::test]
    async fn proven_normalized_address_creates_only_one_durable_ordinary_member() {
        let fixture = Fixture::new();
        let site = fixture.site();
        let mail = Arc::new(Mailbox::default());
        let signup = fixture.signup(Arc::clone(&site), Arc::clone(&mail));
        let accounts = site.accounts.as_ref().unwrap();
        let invite = token_digest(&accounts.invite(EMAIL.to_owned()).unwrap());
        let browser = signup.fresh_browser(unix_seconds().unwrap()).unwrap();
        let flow = signup.begin(&browser, " Member@Example.TEST ").unwrap();
        let code = delivered(&signup, &mail, &flow).await;
        assert!(
            signup
                .finish(
                    &browser,
                    "wrong@example.test".into(),
                    flow.clone(),
                    code.clone(),
                    PASS.into()
                )
                .await
                .is_err()
        );
        let principal = signup
            .finish(
                &browser,
                EMAIL.into(),
                flow.clone(),
                code.clone(),
                PASS.into(),
            )
            .await
            .unwrap();
        assert_eq!(principal.identifier, EMAIL);
        assert_eq!(principal.role, Role::Member);
        assert_ne!(principal.id, OPERATOR_ID);
        assert!(accounts.sessions.lock().unwrap().is_empty());
        assert!(
            signup
                .finish(&browser, EMAIL.into(), flow, code, PASS.into())
                .await
                .is_err()
        );
        assert!(
            accounts
                .accept_invite(
                    &invite,
                    PasswordHash::derive("different fixture password").unwrap(),
                    None
                )
                .is_err()
        );
        let accounts = Accounts::open(&fixture.0.join("data")).unwrap();
        let persisted = accounts.read().unwrap();
        assert_eq!(persisted.members.len(), 1);
        assert_eq!(persisted.members[EMAIL].id, principal.id);
        assert!(PasswordHash::verify(
            PASS,
            Some(&persisted.members[EMAIL].password)
        ));
    }

    #[tokio::test]
    async fn failed_delivery_and_reserved_operator_do_not_grant_accounts() {
        let fixture = Fixture::new();
        let site = fixture.site();
        let mail = Arc::new(Mailbox::default());
        mail.fails.store(true, Ordering::Relaxed);
        let signup = fixture.signup(Arc::clone(&site), Arc::clone(&mail));
        let browser = signup.fresh_browser(unix_seconds().unwrap()).unwrap();
        let operator_flow = signup.begin(&browser, OPERATOR).unwrap();
        idle(&signup).await;
        assert!(!mail.items.lock().unwrap().contains_key(&operator_flow));
        let failed_flow = signup.begin(&browser, EMAIL).unwrap();
        let observed = delivered(&signup, &mail, &failed_flow).await;
        assert!(
            signup
                .finish(&browser, EMAIL.into(), failed_flow, observed, PASS.into())
                .await
                .is_err()
        );
        assert!(
            site.accounts
                .as_ref()
                .unwrap()
                .read()
                .unwrap()
                .members
                .is_empty()
        );
    }

    #[test]
    fn indeterminate_delivery_is_unusable_and_does_not_trigger_a_second_send() {
        struct AmbiguousMailbox(Mutex<Vec<String>>);
        impl Sender for AmbiguousMailbox {
            fn send_code(
                &self,
                _address: &str,
                _flow: &str,
                _attempt_id: &str,
                code: &str,
            ) -> Result<(), DeliveryFailed> {
                self.0.lock().unwrap().push(code.to_owned());
                Err(DeliveryFailed::Indeterminate)
            }
        }
        let fixture = Fixture::new();
        let mail = Arc::new(AmbiguousMailbox(Mutex::new(Vec::new())));
        let signup = Signup::open(
            fixture.site(),
            Setup::Enabled {
                key: [0x65; 32],
                sender: Arc::clone(&mail) as Arc<dyn Sender>,
            },
        )
        .unwrap()
        .unwrap();
        let flow = "00112233445566778899aabbccddeeff";
        signup.send(EMAIL, flow, u64::MAX).unwrap();
        let code = mail.0.lock().unwrap()[0].clone();
        assert!(!signup.ledger.consume(EMAIL, flow, &code).unwrap());
        signup
            .ledger
            .transaction(|state, now| {
                let row = state
                    .recipients
                    .get_mut(&signup.ledger.recipient(EMAIL))
                    .unwrap();
                row.sent[0] = now.saturating_sub(COOLDOWN);
                state.sent[0] = now.saturating_sub(COOLDOWN);
                assert!(!row.proof.as_ref().unwrap().delivered);
                Ok(((), true))
            })
            .unwrap();
        signup.send(EMAIL, flow, u64::MAX).unwrap();
        assert_eq!(mail.0.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_signup_service_is_bound_to_the_site_account_writer() {
        let first = Fixture::new();
        let second = Fixture::new();
        let a = first.site();
        let b = second.site();
        let mail = Arc::new(Mailbox::default());
        let origin = first.signup(Arc::clone(&a), Arc::clone(&mail));
        let other = second.signup(Arc::clone(&b), Arc::clone(&mail));
        let browser = origin.fresh_browser(unix_seconds().unwrap()).unwrap();
        let flow = origin.begin(&browser, EMAIL).unwrap();
        let code = delivered(&origin, &mail, &flow).await;
        assert!(
            other
                .finish(
                    &browser,
                    EMAIL.into(),
                    flow.clone(),
                    code.clone(),
                    PASS.into()
                )
                .await
                .is_err()
        );
        assert!(
            origin
                .finish(&browser, EMAIL.into(), flow, code, PASS.into())
                .await
                .is_ok()
        );
        assert_eq!(
            a.accounts.as_ref().unwrap().read().unwrap().members.len(),
            1
        );
        assert!(
            b.accounts
                .as_ref()
                .unwrap()
                .read()
                .unwrap()
                .members
                .is_empty()
        );
    }

    #[test]
    fn only_delivered_unexpired_proofs_redeem_and_ledger_reopens_with_same_key() {
        let fixture = Fixture::new();
        let _site = fixture.site();
        let store = ProofStore::open(&fixture.0, [0xa1; 32]).unwrap();
        let flow = "00112233445566778899aabbccddeeff";
        let stage = store.stage(EMAIL, flow, u64::MAX).unwrap().unwrap();
        let code = stage.code;
        assert!(!store.consume(EMAIL, flow, &code).unwrap());
        assert!(
            store
                .stage(EMAIL, "11112233445566778899aabbccddeeff", u64::MAX)
                .unwrap()
                .is_none()
        );
        let wrong_code = if code == "000000" { "000001" } else { "000000" };
        store
            .delivery_result(EMAIL, flow, &stage.attempt_id, true)
            .unwrap();
        let path = fixture.0.join("signup-proofs/proofs.json");
        let on_disk = fs::read_to_string(&path).unwrap();
        assert!(!on_disk.contains(EMAIL));
        assert!(!on_disk.contains(&format!("\"{code}\"")));
        assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        assert!(ProofStore::open(&fixture.0, [0xa2; 32]).is_err());
        drop(store);
        let store = ProofStore::open(&fixture.0, [0xa1; 32]).unwrap();
        for _ in 0..ADDRESS_GUESSES {
            assert!(!store.consume(EMAIL, flow, wrong_code).unwrap());
        }
        assert!(!store.consume(EMAIL, flow, &code).unwrap());

        let other = "expires@example.test";
        let stage = store.stage(other, flow, u64::MAX).unwrap().unwrap();
        let code = stage.code;
        store
            .delivery_result(other, flow, &stage.attempt_id, true)
            .unwrap();
        store
            .transaction(|state, now| {
                state
                    .recipients
                    .get_mut(&store.recipient(other))
                    .unwrap()
                    .proof
                    .as_mut()
                    .unwrap()
                    .expires = now;
                Ok(((), true))
            })
            .unwrap();
        assert!(!store.consume(other, flow, &code).unwrap());
        let persisted: Ledger = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert!(
            persisted.recipients[&store.recipient(other)]
                .proof
                .is_none()
        );
    }

    #[tokio::test]
    async fn legacy_invite_and_verified_signup_race_keep_exactly_one_credential() {
        let fixture = Fixture::new();
        let site = fixture.site();
        let mail = Arc::new(Mailbox::default());
        let signup = fixture.signup(Arc::clone(&site), Arc::clone(&mail));
        let accounts = site.accounts.as_ref().unwrap();
        let invite = token_digest(&accounts.invite(EMAIL.to_owned()).unwrap());
        let browser = signup.fresh_browser(unix_seconds().unwrap()).unwrap();
        let flow = signup.begin(&browser, EMAIL).unwrap();
        let code = delivered(&signup, &mail, &flow).await;
        let invite_password = "other disposable member password";
        let site_for_invite = Arc::clone(&site);
        let invite = tokio::task::spawn_blocking(move || {
            let hash = PasswordHash::derive(invite_password).unwrap();
            site_for_invite
                .accounts
                .as_ref()
                .unwrap()
                .accept_invite(&invite, hash, None)
        });
        let (signup_result, invite_result) = tokio::join!(
            signup.finish(&browser, EMAIL.into(), flow, code, PASS.into()),
            invite,
        );
        let invite_result = invite_result.unwrap();
        assert_ne!(signup_result.is_ok(), invite_result.is_ok());
        let records = accounts.read().unwrap();
        assert_eq!(records.members.len(), 1);
        let member = &records.members[EMAIL];
        let (principal, expected) = match signup_result {
            Ok(principal) => (principal, PASS),
            Err(_) => (invite_result.unwrap(), invite_password),
        };
        assert_eq!(member.id, principal.id);
        assert_eq!(principal.role, Role::Member);
        assert!(PasswordHash::verify(expected, Some(&member.password)));
    }

    #[test]
    fn late_outcomes_cannot_confirm_or_cancel_a_new_stage_on_the_same_flow() {
        let fixture = Fixture::new();
        let _site = fixture.site();
        let store = ProofStore::open(&fixture.0, [0xa1; 32]).unwrap();
        let flow = "00112233445566778899aabbccddeeff";
        let old = store.stage(EMAIL, flow, u64::MAX).unwrap().unwrap();
        // Advance the first proof beyond its lifetime without a real wait.
        store
            .transaction(|state, now| {
                let row = state.recipients.get_mut(&store.recipient(EMAIL)).unwrap();
                row.proof.as_mut().unwrap().expires = now;
                row.sent[0] = now.saturating_sub(LIFETIME);
                state.sent[0] = now.saturating_sub(LIFETIME);
                Ok(((), true))
            })
            .unwrap();
        let newer = store.stage(EMAIL, flow, u64::MAX).unwrap().unwrap();
        assert_ne!(old.attempt_id, newer.attempt_id);
        store
            .delivery_result(EMAIL, flow, &old.attempt_id, true)
            .unwrap(); // delayed acceptance
        assert!(!store.consume(EMAIL, flow, &newer.code).unwrap());
        store
            .delivery_result(EMAIL, flow, &newer.attempt_id, true)
            .unwrap();
        store
            .delivery_result(EMAIL, flow, &old.attempt_id, false)
            .unwrap(); // delayed failure
        assert!(store.consume(EMAIL, flow, &newer.code).unwrap());
    }

    #[test]
    fn failed_delivery_can_be_retried_after_cooldown_without_changing_public_flow() {
        let fixture = Fixture::new();
        let _site = fixture.site();
        let store = ProofStore::open(&fixture.0, [0xa1; 32]).unwrap();
        let flow = "00112233445566778899aabbccddeeff";
        let failed = store.stage(EMAIL, flow, u64::MAX).unwrap().unwrap();
        store
            .delivery_result(EMAIL, flow, &failed.attempt_id, false)
            .unwrap();
        assert!(!store.consume(EMAIL, flow, &failed.code).unwrap());
        assert!(store.stage(EMAIL, flow, u64::MAX).unwrap().is_none());
        store
            .transaction(|state, now| {
                state
                    .recipients
                    .get_mut(&store.recipient(EMAIL))
                    .unwrap()
                    .sent[0] = now.saturating_sub(COOLDOWN);
                state.sent[0] = now.saturating_sub(COOLDOWN);
                Ok(((), true))
            })
            .unwrap();
        let newer = store.stage(EMAIL, flow, u64::MAX).unwrap().unwrap();
        assert_ne!(failed.attempt_id, newer.attempt_id);
        store
            .delivery_result(EMAIL, flow, &newer.attempt_id, true)
            .unwrap();
        assert!(store.consume(EMAIL, flow, &newer.code).unwrap());
    }

    #[test]
    fn hourly_recipient_and_portal_send_caps_hold_after_cooldown() {
        let fixture = Fixture::new();
        let _site = fixture.site();
        let store = ProofStore::open(&fixture.0, [0xa1; 32]).unwrap();
        let flow = "00112233445566778899aabbccddeeff";
        let other = "second@example.test";
        store
            .transaction(|state, now| {
                let sent = vec![now - COOLDOWN; ADDRESS_SENDS];
                state
                    .recipients
                    .entry(store.recipient(EMAIL))
                    .or_default()
                    .sent = sent.clone();
                state.sent = sent;
                Ok(((), true))
            })
            .unwrap();
        assert!(store.stage(EMAIL, flow, u64::MAX).unwrap().is_none());
        store
            .transaction(|state, now| {
                state.sent = vec![now - COOLDOWN; PORTAL_SENDS];
                Ok(((), true))
            })
            .unwrap();
        assert!(store.stage(other, flow, u64::MAX).unwrap().is_none());
        store
            .transaction(|state, now| {
                state.sent.fill(now - WINDOW);
                state
                    .recipients
                    .get_mut(&store.recipient(EMAIL))
                    .unwrap()
                    .sent
                    .fill(now - WINDOW);
                Ok(((), true))
            })
            .unwrap();
        assert!(store.stage(EMAIL, flow, u64::MAX).unwrap().is_some());
        assert!(store.stage(other, flow, u64::MAX).unwrap().is_some());
    }

    #[test]
    fn cookie_signature_and_short_server_expiry_are_checked() {
        let fixture = Fixture::new();
        let signup = fixture.signup(fixture.site(), Arc::new(Mailbox::default()));
        let now = unix_seconds().unwrap();
        let browser = signup.fresh_browser(now).unwrap();
        assert!(signup.parse_browser(&browser.token, now).is_some());
        assert!(
            signup
                .parse_browser(&browser.token, browser.expires - 1)
                .is_some()
        );
        assert!(
            signup
                .parse_browser(&browser.token, browser.expires)
                .is_none()
        );
        assert!(signup.parse_browser(&browser.token, now - 1).is_none());
        let mut edited = browser.token.clone();
        let next = if edited.ends_with('0') { "1" } else { "0" };
        edited.replace_range(143.., next);
        assert!(signup.parse_browser(&edited, now).is_none());
        assert_ne!(
            signup.flow(&browser, EMAIL),
            signup.flow(&browser, "other@example.test")
        );
    }

    #[tokio::test]
    async fn mismatched_injected_site_fails_closed() {
        let first = Fixture::new();
        let second = Fixture::new();
        let mail = Arc::new(Mailbox::default());
        let signup = first.signup(first.site(), Arc::clone(&mail));
        let (base, server) = start_router(second.site(), Some(signup)).await;
        let client = test_client();
        let response = client
            .get(format!("{base}/api/auth/signup/availability"))
            .header(header::HOST, APEX)
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.json::<serde_json::Value>().await.unwrap(),
            json!({"emailCodeSignup":false})
        );
        let rejected = code_post(
            &client,
            &base,
            "request",
            APEX_ORIGIN,
            json!({"email":EMAIL}),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(rejected.status(), StatusCode::NOT_FOUND);
        assert!(mail.items.lock().unwrap().is_empty());
        server.abort();
    }

    #[tokio::test]
    async fn default_router_reports_disabled_and_has_no_public_write_routes() {
        let fixture = Fixture::new();
        let site = fixture.site();
        let root = site
            .accounts
            .as_ref()
            .unwrap()
            .file
            .parent()
            .unwrap()
            .to_path_buf();
        let (base, server) = start_router(Arc::clone(&site), None).await;
        let client = test_client();
        let availability = client
            .get(format!("{base}/api/auth/signup/availability"))
            .header(header::HOST, APEX)
            .send()
            .await
            .unwrap();
        assert_eq!(availability.status(), StatusCode::OK);
        assert_eq!(availability.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(
            availability.json::<serde_json::Value>().await.unwrap(),
            json!({"emailCodeSignup":false})
        );
        for action in ["request", "finish"] {
            assert_eq!(
                code_post(&client, &base, action, APEX_ORIGIN, json!({"email":EMAIL}))
                    .send()
                    .await
                    .unwrap()
                    .status(),
                StatusCode::NOT_FOUND
            );
        }
        assert!(!root.join("signup-proofs").exists());
        server.abort();
    }

    #[tokio::test]
    async fn injected_site_accepts_only_the_bound_browser_and_creates_a_free_member() {
        let fixture = Fixture::new();
        let site = fixture.site();
        let mail = Arc::new(Mailbox::default());
        let signup = fixture.signup(Arc::clone(&site), Arc::clone(&mail));
        let (base, server) = start_router(Arc::clone(&site), Some(Arc::clone(&signup))).await;
        let client = test_client();
        let response = client
            .get(format!("{base}/api/auth/signup/availability"))
            .header(header::HOST, APEX)
            .send()
            .await
            .unwrap();
        assert_eq!(
            response.json::<serde_json::Value>().await.unwrap(),
            json!({"emailCodeSignup":true})
        );
        let bad_origin = code_post(
            &client,
            &base,
            "request",
            "https://other.example.test",
            json!({"email":EMAIL}),
        )
        .send()
        .await
        .unwrap();
        assert_eq!(bad_origin.status(), StatusCode::FORBIDDEN);
        assert!(!bad_origin.headers().contains_key(header::SET_COOKIE));
        assert!(mail.items.lock().unwrap().is_empty());

        let url_code = client
            .post(format!("{base}/api/auth/signup/code/request?code=fixture"))
            .header(header::HOST, APEX)
            .header(header::ORIGIN, APEX_ORIGIN)
            .json(&json!({"email":EMAIL}))
            .send()
            .await
            .unwrap();
        assert_eq!(url_code.status(), StatusCode::BAD_REQUEST);
        assert!(!url_code.headers().contains_key(header::SET_COOKIE));

        let request = |client: &reqwest::Client| {
            code_post(
                client,
                &base,
                "request",
                APEX_ORIGIN,
                json!({"email":" Member@Example.TEST "}),
            )
        };
        let first = request(&client).send().await.unwrap();
        assert_eq!(first.status(), StatusCode::ACCEPTED);
        assert_eq!(first.headers()[header::CACHE_CONTROL], "no-store");
        let cookie = first.headers()[header::SET_COOKIE].to_str().unwrap();
        assert!(cookie.starts_with("__Host-bapx-signup="));
        assert!(cookie.contains("Secure; HttpOnly; SameSite=Strict"));
        assert!(
            cookie.contains("Max-Age=") && cookie.contains("Path=/") && !cookie.contains("Domain=")
        );
        let cookie = cookie.split(';').next().unwrap().to_owned();
        let receipt = first.json::<serde_json::Value>().await.unwrap();
        let flow = receipt["flow"].as_str().unwrap();
        assert_eq!(receipt, json!({"flow":flow}));
        let code = delivered(&signup, &mail, flow).await;

        let retry = request(&client)
            .header(header::COOKIE, &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(retry.json::<serde_json::Value>().await.unwrap(), receipt);
        idle(&signup).await;
        assert!(mail.items.lock().unwrap().is_empty());

        let other = request(&client)
            .header(header::COOKIE, "__Host-bapx-signup=forged")
            .send()
            .await
            .unwrap();
        assert_eq!(other.status(), StatusCode::ACCEPTED);
        let other_cookie = other.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned();
        assert_ne!(other_cookie, cookie);
        assert_ne!(
            other.json::<serde_json::Value>().await.unwrap()["flow"],
            flow
        );
        idle(&signup).await;
        assert!(mail.items.lock().unwrap().is_empty());

        let finish_body = json!({"email":EMAIL,"flow":flow,"code":code,"password":PASS});
        let finish =
            |origin: &str| code_post(&client, &base, "finish", origin, finish_body.clone());
        for token in [
            None,
            Some(other_cookie.as_str()),
            Some("__Host-bapx-signup=forged"),
        ] {
            let mut attempt = finish(APEX_ORIGIN);
            if let Some(token) = token {
                attempt = attempt.header(header::COOKIE, token);
            }
            assert_eq!(
                attempt.send().await.unwrap().status(),
                StatusCode::BAD_REQUEST
            );
        }
        assert_eq!(
            finish("https://other.example.test")
                .header(header::COOKIE, &cookie)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        let response = finish(APEX_ORIGIN)
            .header(header::COOKIE, &cookie)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::CREATED);
        assert!(
            response.headers()[header::SET_COOKIE]
                .to_str()
                .unwrap()
                .contains("Max-Age=0")
        );
        let member = response.json::<serde_json::Value>().await.unwrap();
        assert_eq!(
            member,
            json!({"id":member["id"],"identifier":EMAIL,"role":"member"})
        );
        assert_eq!(
            finish(APEX_ORIGIN)
                .header(header::COOKIE, &cookie)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        let get = |path: &str, host: &str| {
            client
                .get(format!("{base}/api/{path}"))
                .header(header::HOST, host)
        };
        assert_eq!(
            get("auth/session", APEX).send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            get("admin/session", APEX).send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );

        let signed = client
            .post(format!("{base}/api/auth/sign-in"))
            .header(header::HOST, APEX)
            .header(header::ORIGIN, APEX_ORIGIN)
            .json(&json!({"identifier":EMAIL,"password":PASS}))
            .send()
            .await
            .unwrap();
        assert_eq!(signed.status(), StatusCode::OK);
        let session = signed.headers()[header::SET_COOKIE]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_owned();
        assert_eq!(signed.json::<serde_json::Value>().await.unwrap(), member);
        assert_eq!(
            get("admin/session", APEX)
                .header(header::COOKIE, &session)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            get("auth/session", crate::web::APP)
                .header(header::COOKIE, &session)
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(fs::read_dir(&site.inquiries).unwrap().count(), 0);
        server.abort();
    }

    fn test_client() -> reqwest::Client {
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap()
    }

    fn code_post(
        client: &reqwest::Client,
        base: &str,
        operation: &str,
        origin: &str,
        body: serde_json::Value,
    ) -> reqwest::RequestBuilder {
        client
            .post(format!("{base}/api/auth/signup/code/{operation}"))
            .header(header::HOST, APEX)
            .header(header::ORIGIN, origin)
            .json(&body)
    }

    async fn start_router(
        site: Arc<Site>,
        signup: Option<Arc<Signup>>,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let router = crate::web::router_with_accounts(site, super::super::signup_routes(signup));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let task = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        (url, task)
    }

    async fn idle(signup: &Signup) {
        drop(
            tokio::time::timeout(Duration::from_secs(5), signup.requests.acquire_many(2))
                .await
                .unwrap()
                .unwrap(),
        );
    }

    async fn delivered(signup: &Signup, mail: &Mailbox, flow: &str) -> String {
        idle(signup).await;
        mail.items.lock().unwrap().remove(flow).unwrap()
    }
}
