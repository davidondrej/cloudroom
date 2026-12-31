use super::super::{
    DirBuilder, OPERATOR_ID, PasswordHash, PathBuf, Principal, header, hex, random_bytes,
    session_key, token_digest,
};
use super::*;
use crate::site_release::{SiteGrant, SiteStore, stage};
use serde_json::json;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::{fs, io::Write, os::unix::fs::OpenOptionsExt};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "bapx-hosting-preflight-{}",
            hex(&random_bytes::<16>().unwrap())
        ));
        DirBuilder::new().mode(0o700).create(&path).unwrap();
        Self(path)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn member(accounts: &Accounts, email: &str) -> (String, HeaderMap) {
    let invite = token_digest(&accounts.invite(email.to_owned()).unwrap());
    let user = accounts
        .accept_invite(
            &invite,
            PasswordHash::derive("disposable password").unwrap(),
            None,
        )
        .unwrap();
    let id = user.id.clone();
    let response = accounts.issue(user).unwrap();
    let cookie = response.headers()[header::SET_COOKIE].to_str().unwrap();
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        cookie.split(';').next().unwrap().parse().unwrap(),
    );
    (id, headers)
}

fn write_protected(path: &Path, value: serde_json::Value) {
    let next = path.with_extension("next");
    fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&next)
        .unwrap()
        .write_all(&serde_json::to_vec(&value).unwrap())
        .unwrap();
    fs::rename(next, path).unwrap();
}

fn grant_project(suffix: &str, member: &str) -> serde_json::Value {
    json!({
        "business_id": format!("business-{suffix}"),
        "project_id": format!("project-{suffix}"),
        "core_id": format!("core-{suffix}"),
        "core_origin": format!("https://core-{suffix}.example.test"),
        "workspace_id": format!("ws_{suffix}"),
        "members": [member],
    })
}

fn selected_site(suffix: &str, generation: &str, expires: u64) -> serde_json::Value {
    json!({
        "business_id": format!("business-{suffix}"),
        "project_id": format!("project-{suffix}"),
        "core_id": format!("core-{suffix}"),
        "workspace_id": format!("ws_{suffix}"),
        "account_namespace": format!("tenant-{suffix}"),
        "site_slug": format!("site-{suffix}"),
        "generation": generation,
        "expires_at_unix": expires,
    })
}

fn publish(root: &Path, store: &SiteStore, suffix: &str) -> String {
    let account = format!("tenant-{suffix}");
    let business = format!("business-{suffix}");
    let project = format!("project-{suffix}");
    let slug = format!("site-{suffix}");
    let users = root.join("users");
    let source = users
        .join(&account)
        .join(&business)
        .join("projects")
        .join(&project)
        .join("dist");
    fs::create_dir_all(&source).unwrap();
    fs::write(source.join("index.html"), "synthetic tenant site").unwrap();
    let grant = SiteGrant {
        account: &account,
        business: &business,
        project: &project,
        slug: &slug,
    };
    let staged = root.join(format!("staged-{suffix}"));
    stage(&users, &staged, &grant).unwrap();
    let revision = store.publish(&staged, &grant).unwrap();
    fs::remove_dir_all(staged).unwrap();
    revision
}

#[test]
fn member_preflight_has_only_current_private_scope_and_never_paid_authority() {
    let fixture = Fixture::new();
    let accounts = Accounts::open(&fixture.0).unwrap();
    let (alice, a_headers) = member(&accounts, "alice@example.test");
    let (bob, b_headers) = member(&accounts, "bob@example.test");
    let policy = fixture.0.join("policy.json");
    let companion = fixture.0.join("publication.json");
    let published = fixture.0.join("published");
    fs::create_dir(&published).unwrap();
    let store = SiteStore::open(&published).unwrap();
    let revision = publish(&fixture.0, &store, "a");
    assert_ne!(revision, publish(&fixture.0, &store, "b"));

    let a = grant_project("a", &alice);
    let b = grant_project("b", &bob);
    let expires = unix_seconds().unwrap() + 3600;
    let sa = selected_site("a", "0123456789abcdef0123456789abcdef", expires);
    let sb = selected_site("b", "1123456789abcdef0123456789abcdef", expires);
    write_protected(&policy, json!({"version":1,"projects":[a,b]}));
    write_protected(&companion, json!({"version":1,"selections":[sa,sb]}));
    let config = PreflightConfig {
        policy: Some(&policy),
        selections: Some(&companion),
        store: &store,
    };
    let pick = |headers: &HeaderMap, business: &str, project: &str, site: &str| {
        verify_member_publication(
            &accounts,
            headers,
            &config,
            Selection {
                business,
                project,
                site,
            },
        )
    };
    let receipt = pick(&a_headers, "business-a", "project-a", "site-a").unwrap();
    assert_eq!(receipt.revision, revision);
    assert!(receipt == pick(&a_headers, "business-a", "project-a", "site-a").unwrap());
    assert_eq!(
        hosting_preflight(
            &accounts,
            &a_headers,
            &config,
            Selection {
                business: "business-a",
                project: "project-a",
                site: "site-a"
            }
        ),
        PreflightDecision::EntitlementUnavailable
    );
    assert!(pick(&b_headers, "business-b", "project-b", "site-b").is_ok());
    assert!(crate::workspace_access::check_policy(&policy).is_ok());
    let guests = HeaderMap::new();
    assert!(pick(&guests, "business-a", "project-a", "site-a").is_err());
    let operator = accounts
        .issue(Principal {
            id: OPERATOR_ID.to_owned(),
            identifier: "operator".to_owned(),
            role: Role::Operator,
        })
        .unwrap();
    let operator_cookie = operator.headers()[header::SET_COOKIE].to_str().unwrap();
    let mut operator_headers = HeaderMap::new();
    operator_headers.insert(
        header::COOKIE,
        operator_cookie.split(';').next().unwrap().parse().unwrap(),
    );
    assert!(pick(&operator_headers, "business-a", "project-a", "site-a").is_err());
    assert!(pick(&b_headers, "business-a", "project-a", "site-a").is_err());
    assert!(pick(&a_headers, "business-a", "project-a", "site-b").is_err());
    assert!(pick(&a_headers, "business-a", "project-b", "site-a").is_err());
    assert!(pick(&a_headers, "business-a", "project-a", "").is_err());
    let absent = PreflightConfig {
        policy: Some(&policy),
        selections: None,
        store: &store,
    };
    assert_eq!(
        hosting_preflight(
            &accounts,
            &a_headers,
            &absent,
            Selection {
                business: "business-a",
                project: "project-a",
                site: "site-a"
            }
        ),
        PreflightDecision::Denied
    );
    let mut invented = sa.clone();
    invented["paid_hosting_entitled"] = json!(true);
    write_protected(&companion, json!({"version":1,"selections":[invented,sb]}));
    assert!(pick(&a_headers, "business-a", "project-a", "site-a").is_err());
    write_protected(&companion, json!({"version":1,"selections":[sa,sb]}));
    fs::set_permissions(&companion, fs::Permissions::from_mode(0o644)).unwrap();
    assert!(pick(&a_headers, "business-a", "project-a", "site-a").is_err());
    fs::set_permissions(&companion, fs::Permissions::from_mode(0o600)).unwrap();
    let mut expired = sa.clone();
    expired["expires_at_unix"] = json!(1);
    write_protected(&companion, json!({"version":1,"selections":[expired,sb]}));
    assert!(pick(&a_headers, "business-a", "project-a", "site-a").is_err());
    let mut wrong_owner = sa.clone();
    wrong_owner["account_namespace"] = json!("tenant-b");
    write_protected(
        &companion,
        json!({"version":1,"selections":[wrong_owner,sb]}),
    );
    assert!(pick(&a_headers, "business-a", "project-a", "site-a").is_err());
    let mut wrong_workspace = sa.clone();
    wrong_workspace["workspace_id"] = json!("ws_b");
    write_protected(
        &companion,
        json!({"version":1,"selections":[wrong_workspace,sb]}),
    );
    assert!(pick(&a_headers, "business-a", "project-a", "site-a").is_err());
    write_protected(&companion, json!({"version":1,"selections":[sa,sa,sb]}));
    assert!(pick(&a_headers, "business-a", "project-a", "site-a").is_err());
    let mut revoked = a.clone();
    revoked["members"] = json!([]);
    write_protected(&policy, json!({"version":1,"projects":[revoked,b]}));
    write_protected(&companion, json!({"version":1,"selections":[sa,sb]}));
    assert!(pick(&a_headers, "business-a", "project-a", "site-a").is_err());
    // Atomically regranting may restore the same member, but the old receipt
    // is never reusable. The protected file's identity also changes.
    write_protected(&policy, json!({"version":1,"projects":[a,b]}));
    // Even accidentally reusing the old logical generation cannot revive
    // an earlier in-memory receipt after atomic policy/selection replacement.
    let same_generation = pick(&a_headers, "business-a", "project-a", "site-a").unwrap();
    assert!(same_generation != receipt);
    let mut regrant = sa.clone();
    regrant["generation"] = json!("2123456789abcdef0123456789abcdef");
    write_protected(&companion, json!({"version":1,"selections":[regrant,sb]}));
    let fresh = pick(&a_headers, "business-a", "project-a", "site-a").unwrap();
    assert!(fresh != receipt);
    assert!(fresh != same_generation);
    assert_eq!(fresh.revision, receipt.revision);
    let new_revision = publish(&fixture.0, &store, "a");
    assert_eq!(
        pick(&a_headers, "business-a", "project-a", "site-a")
            .unwrap()
            .revision,
        new_revision
    );
    accounts
        .sessions
        .lock()
        .unwrap()
        .remove(&session_key(&a_headers).unwrap());
    assert!(accounts.principal(&a_headers).is_none());
    assert!(pick(&a_headers, "business-a", "project-a", "site-a").is_err());
    assert!(pick(&b_headers, "business-b", "project-b", "site-b").is_ok());

    // A stale session remains valid to the existing cookie reader when a
    // synthetic member record is removed. Hosting must not treat it as active.
    accounts
        .update(|records| {
            records.members.remove("bob@example.test");
            Ok(())
        })
        .unwrap();
    assert!(accounts.principal(&b_headers).is_some());
    assert!(pick(&b_headers, "business-b", "project-b", "site-b").is_err());
    let (replacement, replacement_headers) = member(&accounts, "bob@example.test");
    assert_ne!(replacement, bob);
    assert!(pick(&replacement_headers, "business-b", "project-b", "site-b").is_err());
}
