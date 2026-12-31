use super::*;
use std::collections::BTreeSet;

/// These descriptive fields are personal onboarding data. Only the authenticated
/// member identity determines the storage key. Memberships and grants live elsewhere.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Profile {
    organization_name: String,
    business_details: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Input {
    account_id: String,
    expected_revision: Option<u32>,
    organization_name: String,
    business_details: String,
}

impl Profile {
    fn validated(name: &str, details: &str) -> Result<Self, Failure> {
        let name = name.trim();
        let details = details.trim();
        if name.is_empty()
            || name.chars().count() > 100
            || details.is_empty()
            || details.chars().count() > 240
        {
            return Err(Failure(
                StatusCode::BAD_REQUEST,
                "Enter an organization name (up to 100 characters) and business description (up to 240 characters).",
            ));
        }
        if name.chars().any(char::is_control)
            || details.chars().any(|c| c.is_control() && c != '\n')
        {
            return Err(Failure(
                StatusCode::BAD_REQUEST,
                "Replace tabs with spaces and remove other control characters. Only the business description may contain line breaks.",
            ));
        }
        Ok(Self {
            organization_name: name.into(),
            business_details: details.into(),
        })
    }
}

fn member(site: &Site, headers: &HeaderMap) -> Result<Principal, Failure> {
    let accounts = site.accounts.as_ref().ok_or(UNAVAILABLE)?;
    let principal = accounts.principal(headers).ok_or(SIGN_IN)?;
    if principal.role != Role::Member {
        return Err(FORBIDDEN);
    }
    Ok(principal)
}

fn path(accounts: &Accounts, principal: &Principal) -> PathBuf {
    accounts.file.with_file_name(format!(
        "business-profile-{}.json",
        token_digest(&principal.id)
    ))
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Stored {
    revision: u32,
    profile: Profile,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Record {
    Versioned(Stored),
    Legacy(Profile),
}

fn read(path: &Path) -> io::Result<Option<Stored>> {
    match admin_store::read_json(path) {
        Ok(Record::Versioned(record)) => Ok(Some(record)),
        Ok(Record::Legacy(profile)) => Ok(Some(Stored {
            revision: 0,
            profile,
        })),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

const WRITE_UNCONFIRMED: Failure = Failure(
    StatusCode::SERVICE_UNAVAILABLE,
    "Could not confirm the save. Reload your profile before trying again.",
);
const PROFILE_CHANGED: Failure = Failure(
    StatusCode::CONFLICT,
    "Your profile changed. Reload to review the latest version before saving.",
);

pub(super) struct ProfileIo {
    workers: Arc<Semaphore>,
    active_writers: Mutex<BTreeSet<String>>,
    writes: Mutex<Attempts>,
}

// Only simultaneous writes to the same member's file need serialization. The
// active set is bounded by the dedicated profile workers, not account history.
struct ProfileWriter<'a> {
    active: &'a Mutex<BTreeSet<String>>,
    account_id: &'a str,
}

impl Drop for ProfileWriter<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.active.lock() {
            active.remove(self.account_id);
        }
    }
}

impl ProfileIo {
    pub(super) fn new() -> Self {
        Self {
            workers: Arc::new(Semaphore::new(2)),
            active_writers: Mutex::new(BTreeSet::new()),
            writes: Mutex::new(Attempts::new(Instant::now())),
        }
    }

    async fn run<T: Send + 'static>(
        self: &Arc<Self>,
        timeout: Duration,
        timeout_error: Failure,
        operation: impl FnOnce(&Self) -> Result<T, Failure> + Send + 'static,
    ) -> Result<T, Failure> {
        // Filesystem syscalls cannot be cancelled reliably. Hold a dedicated
        // profile permit until completion even when the HTTP request times out.
        // The shared login/registration workers are never borrowed here.
        let permit = self
            .workers
            .clone()
            .try_acquire_owned()
            .map_err(|_| LIMITED)?;
        let store = Arc::clone(self);
        let job = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            operation(&store)
        });
        tokio::time::timeout(timeout, job)
            .await
            .map_err(|_| timeout_error)?
            .map_err(|_| UNAVAILABLE)?
    }

    fn reserve_writer<'a>(&'a self, account_id: &'a str) -> Result<ProfileWriter<'a>, Failure> {
        let mut active = self.active_writers.lock().map_err(|_| UNAVAILABLE)?;
        if !active.insert(account_id.to_owned()) {
            return Err(LIMITED);
        }
        Ok(ProfileWriter {
            active: &self.active_writers,
            account_id,
        })
    }

    fn save(
        &self,
        path: &Path,
        account_id: &str,
        expected: Option<u32>,
        profile: Profile,
    ) -> Result<Json<serde_json::Value>, Failure> {
        let _writer = self.reserve_writer(account_id)?;
        let previous = read(path).map_err(|_| UNAVAILABLE)?;
        let revision = previous.as_ref().map(|value| value.revision);
        if let Some(current) = &previous
            && current.profile == profile
        {
            // A retried response or unchanged form has no new data to commit.
            return Ok(Json(
                json!({"revision": current.revision, "profile": current.profile, "state": "unchanged"}),
            ));
        }
        if revision != expected {
            return Err(PROFILE_CHANGED);
        }
        // Only an actual attempted mutation consumes this independent budget.
        self.writes
            .lock()
            .map_err(|_| UNAVAILABLE)?
            .check(account_id)?;
        let record = Stored {
            revision: revision.unwrap_or(0).checked_add(1).ok_or(UNAVAILABLE)?,
            profile,
        };
        let write = admin_store::write_json(path, &record);
        let state = write_state(path, &record, write)?;
        Ok(Json(
            json!({"revision": record.revision, "profile": record.profile, "state": state}),
        ))
    }
}

// A failure after rename may leave the candidate selected even though the
// directory sync failed. Report that distinction without promising durability.
fn write_state(
    path: &Path,
    wanted: &Stored,
    result: io::Result<()>,
) -> Result<&'static str, Failure> {
    if result.is_ok() {
        return Ok("saved");
    }
    if read(path).ok().flatten().is_some_and(|current| {
        current.revision == wanted.revision && current.profile == wanted.profile
    }) {
        return Ok("durabilityUnconfirmed");
    }
    Err(WRITE_UNCONFIRMED)
}

pub(super) async fn get(
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, Failure> {
    let principal = member(&site, &headers)?;
    let accounts = site.accounts.as_ref().ok_or(UNAVAILABLE)?;
    let path = path(accounts, &principal);
    accounts
        .profile_io
        .run(Duration::from_secs(3), UNAVAILABLE, move |_| {
            let current = read(&path).map_err(|_| UNAVAILABLE)?;
            Ok(Json(json!({"accountId": principal.id,
            "revision": current.as_ref().map(|value| value.revision),
            "profile": current.map(|value| value.profile)})))
        })
        .await
}

pub(super) async fn save(
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
    input: Result<Json<Input>, JsonRejection>,
) -> Result<Json<serde_json::Value>, Failure> {
    let principal = member(&site, &headers)?;
    let input = body(input)?;
    if input.account_id != principal.id {
        return Err(Failure(
            StatusCode::CONFLICT,
            "Your signed-in account changed. Refresh this page before saving.",
        ));
    }
    let profile = Profile::validated(&input.organization_name, &input.business_details)?;
    let accounts = site.accounts.as_ref().ok_or(UNAVAILABLE)?;
    let path = path(accounts, &principal);
    accounts
        .profile_io
        .run(Duration::from_secs(3), WRITE_UNCONFIRMED, move |store| {
            store.save(&path, &principal.id, input.expected_revision, profile)
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("bapx-profile-{}", member_id().unwrap())))
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn bounded_fields_keep_plain_text_and_reject_invalid_values() {
        assert!(Profile::validated(&"é".repeat(100), &"工".repeat(240)).is_ok());
        assert!(Profile::validated(&"😀".repeat(100), &"🪷".repeat(240)).is_ok());
        assert!(Profile::validated(&"😀".repeat(101), "Design").is_err());
        assert!(Profile::validated("Studio", &"🪷".repeat(241)).is_err());
        assert_eq!(
            Profile::validated("Studio", "Design\tprinting")
                .unwrap_err()
                .1,
            "Replace tabs with spaces and remove other control characters. Only the business description may contain line breaks."
        );
        for (name, detail) in [
            (" ", "Design"),
            ("Studio", "\n"),
            ("Line\nbreak", "Design"),
            ("Studio", "invalid\0control"),
            (&"名".repeat(101), "Design"),
            ("Studio", &"a".repeat(241)),
        ] {
            assert!(Profile::validated(name, detail).is_err());
        }
        let clean = Profile::validated("  Local & Co. ", " Designs\nand prints  ").unwrap();
        assert_eq!(clean.organization_name, "Local & Co.");
        assert_eq!(clean.business_details, "Designs\nand prints");
    }

    #[test]
    fn revision_and_independent_rate_budget_bound_profile_writes() {
        let fixture = Temp::new();
        let accounts = Accounts::open(&fixture.0).unwrap();
        let store = &accounts.profile_io;
        let file = fixture.0.join("profile");
        let initial = Profile::validated("Studio", "Design").unwrap();
        let saved = store.save(&file, "member", None, initial.clone()).unwrap();
        assert_eq!(saved.0["revision"], 1);
        // A lost response can be retried without another durable write.
        for _ in 0..12 {
            let retry = store.save(&file, "member", None, initial.clone()).unwrap();
            assert_eq!(retry.0["state"], "unchanged");
        }
        let edit = Profile::validated("Studio", "Newer edit").unwrap();
        let newer = store.save(&file, "member", Some(1), edit.clone()).unwrap();
        assert_eq!(newer.0["revision"], 2);
        assert_eq!(
            store
                .save(&file, "member", Some(1), initial.clone())
                .unwrap_err()
                .0,
            StatusCode::CONFLICT
        );
        assert_eq!(read(&file).unwrap().unwrap().profile, edit);
        for revision in 2..MAX_ATTEMPTS_PER_IDENTIFIER {
            let next = Profile::validated("Studio", &format!("Edit {revision}")).unwrap();
            let saved = store
                .save(&file, "member", Some(revision as u32), next)
                .unwrap();
            assert_eq!(saved.0["revision"], revision + 1);
        }
        assert_eq!(
            store
                .save(
                    &file,
                    "member",
                    Some(MAX_ATTEMPTS_PER_IDENTIFIER as u32),
                    initial
                )
                .unwrap_err()
                .0,
            StatusCode::TOO_MANY_REQUESTS
        );
        // Login has its own attempt budget after profile writes reach the cap.
        accounts.check_attempt("member").unwrap();
    }

    #[test]
    fn unrelated_member_writes_do_not_contend_for_the_same_file_lock() {
        let fixture = Temp::new();
        let accounts = Accounts::open(&fixture.0).unwrap();
        let store = &accounts.profile_io;
        let first = fixture.0.join("first");
        let second = fixture.0.join("second");
        let profile = Profile::validated("Studio", "Design").unwrap();
        let in_flight = store.reserve_writer("first").unwrap();
        assert_eq!(
            store
                .save(&first, "first", None, profile.clone())
                .unwrap_err()
                .0,
            StatusCode::TOO_MANY_REQUESTS
        );
        assert_eq!(
            store
                .save(&second, "second", None, profile.clone())
                .unwrap()
                .0["revision"],
            1
        );
        assert!(!first.exists());
        drop(in_flight);
        let saved = store.save(&first, "first", None, profile.clone()).unwrap();
        assert_eq!(saved.0["revision"], 1);
        assert_eq!(read(&first).unwrap().unwrap().profile, profile);
        assert_eq!(read(&second).unwrap().unwrap().profile, profile);
        assert!(store.active_writers.lock().unwrap().is_empty());
    }

    #[test]
    fn post_rename_error_reports_visible_data_without_promising_durability() {
        let fixture = Temp::new();
        fs::create_dir(&fixture.0).unwrap();
        let path = fixture.0.join("profile");
        let wanted = Stored {
            revision: 1,
            profile: Profile::validated("Studio", "Design").unwrap(),
        };
        assert!(write_state(&path, &wanted, Err(io::Error::other("before rename"))).is_err());
        admin_store::write_json(&path, &wanted).unwrap();
        assert_eq!(
            write_state(&path, &wanted, Err(io::Error::other("directory sync"))).unwrap(),
            "durabilityUnconfirmed"
        );
    }

    #[tokio::test]
    async fn stalled_profile_storage_times_out_without_borrowing_account_workers() {
        let fixture = Temp::new();
        let accounts = Accounts::open(&fixture.0).unwrap();
        let (release, wait) = std::sync::mpsc::channel();
        let result = accounts
            .profile_io
            .run(Duration::from_millis(20), WRITE_UNCONFIRMED, move |_| {
                wait.recv_timeout(Duration::from_secs(2)).unwrap();
                Ok(())
            })
            .await;
        assert_eq!(result.unwrap_err().1, WRITE_UNCONFIRMED.1);
        assert_eq!(accounts.workers.available_permits(), 2);
        assert_eq!(accounts.profile_io.workers.available_permits(), 1);
        release.send(()).unwrap();
        let _both = tokio::time::timeout(
            Duration::from_secs(1),
            accounts.profile_io.workers.acquire_many(2),
        )
        .await
        .unwrap()
        .unwrap();
    }

    #[test]
    fn private_profiles_survive_account_reopen_without_changing_the_registry() {
        let dir = std::env::temp_dir().join(format!("bapx-profile-{}", member_id().unwrap()));
        let accounts = Accounts::open(&dir).unwrap();
        let principal = |id: String| Principal {
            id,
            identifier: "synthetic@example.test".into(),
            role: Role::Member,
        };
        let alice = principal(member_id().unwrap());
        let bob = principal(member_id().unwrap());
        let profile = Profile::validated("Studio", "Design").unwrap();
        admin_store::write_json(&path(&accounts, &alice), &profile).unwrap();
        drop(accounts);
        let reopened = Accounts::open(&dir).unwrap();
        let saved = path(&reopened, &alice);
        let stored: Profile = admin_store::read_json(&saved).unwrap();
        assert_eq!(stored.business_details, "Design");
        assert_eq!(
            saved.metadata().unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(!path(&reopened, &bob).exists());
        assert!(!reopened.file.exists());
        fs::remove_dir_all(dir).unwrap();
    }
}
