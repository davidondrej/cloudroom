//! Opt-in business workspace pilot. Neither the private Core nor public web router mounts it.
mod runner;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path as RoutePath, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use ring::digest;
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::OpenOptions,
    io::{self, Read},
    net::SocketAddr,
    os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::{net::TcpListener, sync::Semaphore, time::sleep};

const MAX_POLICY: usize = 128 * 1024;
const MAX_REQUEST: usize = 16 * 1024;
const GRANT_CHECK_INTERVAL: Duration = Duration::from_secs(1);

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct Settings {
    installation: String,
    listen: SocketAddr,
    image: String,
    docker_socket: PathBuf,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    settings: Settings,
    accounts: BTreeMap<String, String>,
    businesses: BTreeMap<String, Business>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Business {
    members: BTreeSet<String>,
    projects: BTreeMap<String, Project>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Project {
    members: BTreeSet<String>,
    #[serde(default)]
    inference: Option<InferencePolicy>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InferencePolicy {
    entitled: bool,
    budget_microusd: u64,
    applications: BTreeMap<String, InferenceApplication>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InferenceApplication {
    key_sha256: String,
    harness: String,
    model: String,
}

struct Service {
    policy_file: PathBuf,
    settings: Settings,
    jobs: Arc<Semaphore>,
}

struct Grant {
    account: String,
    token_hash: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Job {
    argv: Vec<String>,
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn id(value: &str) -> bool {
    let valid = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit();
    value.len() <= 64
        && value.bytes().next().is_some_and(valid)
        && value.bytes().all(|byte| valid(byte) || byte == b'-')
}

fn is_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut output = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(output, "{byte:02x}").expect("writing into a string cannot fail");
    }
    output
}

fn hash(bytes: &[u8]) -> String {
    hex(digest::digest(&digest::SHA256, bytes).as_ref())
}

impl Policy {
    fn read(path: &Path) -> io::Result<Self> {
        let file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        let metadata = file.metadata()?;
        // SAFETY: geteuid does not take any pointers or modify process state.
        let euid = unsafe { libc::geteuid() };
        if !metadata.is_file() || metadata.uid() != euid || metadata.mode() & 0o077 != 0 {
            return Err(invalid(
                "sandbox policy must be a private file owned by the service user",
            ));
        }
        let mut bytes = Vec::new();
        file.take((MAX_POLICY + 1) as u64).read_to_end(&mut bytes)?;
        if bytes.len() > MAX_POLICY {
            return Err(invalid("sandbox policy exceeds the size limit"));
        }
        let policy: Self = serde_json::from_slice(&bytes).map_err(|error| {
            // Serde messages can include operator-supplied policy values.
            invalid(&format!(
                "invalid sandbox policy JSON at line {}, column {}",
                error.line(),
                error.column()
            ))
        })?;
        policy.validate()?;
        Ok(policy)
    }

    fn validate(&self) -> io::Result<()> {
        if !id(&self.settings.installation)
            || !self.settings.listen.ip().is_loopback()
            || !self
                .settings
                .image
                .strip_prefix("sha256:")
                .is_some_and(is_digest)
            || !self.settings.docker_socket.is_absolute()
        {
            return Err(invalid("invalid sandbox settings"));
        }
        let mut hashes = BTreeSet::new();
        if !self
            .accounts
            .iter()
            .all(|(key, token)| id(key) && is_digest(token) && hashes.insert(token))
        {
            return Err(invalid("invalid or repeated sandbox account credentials"));
        }
        let known_members = |members: &BTreeSet<String>| {
            members
                .iter()
                .all(|member| self.accounts.contains_key(member))
        };
        for (key, business) in &self.businesses {
            if !id(key)
                || !known_members(&business.members)
                || !business
                    .projects
                    .iter()
                    .all(|(key, project)| id(key) && known_members(&project.members))
            {
                return Err(invalid("invalid sandbox business or project membership"));
            }
            for policy in business
                .projects
                .values()
                .filter_map(|project| project.inference.as_ref())
            {
                for (application, grant) in &policy.applications {
                    if !id(application)
                        || !is_digest(&grant.key_sha256)
                        || !hashes.insert(&grant.key_sha256)
                        || !id(&grant.harness)
                        || grant.model.is_empty()
                        || grant.model.len() > 256
                        || grant.model.chars().any(char::is_control)
                    {
                        return Err(invalid("invalid or repeated inference application grant"));
                    }
                }
            }
        }
        Ok(())
    }

    fn authorize(
        &self,
        headers: &HeaderMap,
        business: &str,
        project: &str,
    ) -> Result<Grant, StatusCode> {
        let token = headers
            .get(header::AUTHORIZATION)
            .and_then(|header| header.to_str().ok())
            .and_then(|header| header.strip_prefix("Bearer "))
            .filter(|token| is_digest(token))
            .ok_or(StatusCode::UNAUTHORIZED)?;
        let token_hash = hash(token.as_bytes());
        let account = self
            .accounts
            .iter()
            .find(|(_, expected)| crate::api::same_token(&token_hash, expected))
            .map(|(account, _)| account)
            .ok_or(StatusCode::UNAUTHORIZED)?;
        if !self.allows(account, business, project) {
            return Err(StatusCode::NOT_FOUND);
        }
        Ok(Grant {
            account: account.clone(),
            token_hash,
        })
    }

    fn allows(&self, account: &str, business: &str, project: &str) -> bool {
        self.businesses.get(business).is_some_and(|business| {
            business.members.contains(account)
                && business
                    .projects
                    .get(project)
                    .is_some_and(|project| project.members.contains(account))
        })
    }
}

impl Service {
    fn grant_is_current(&self, grant: &Grant, business: &str, project: &str) -> bool {
        Policy::read(&self.policy_file).is_ok_and(|policy| {
            policy.settings == self.settings
                && policy
                    .accounts
                    .get(&grant.account)
                    .is_some_and(|expected| crate::api::same_token(&grant.token_hash, expected))
                && policy.allows(&grant.account, business, project)
        })
    }
}

impl Job {
    fn valid(&self) -> bool {
        self.argv.first().is_some_and(|name| !name.is_empty())
            && self.argv.len() <= 64
            && self.argv.iter().map(String::len).sum::<usize>() <= 8192
            && self.argv.iter().all(|arg| !arg.contains('\0'))
    }
}

fn failure(status: StatusCode) -> Response {
    let message = match status {
        StatusCode::UNAUTHORIZED => "unauthorized",
        StatusCode::NOT_FOUND => "project not found",
        StatusCode::BAD_REQUEST => "invalid command",
        StatusCode::TOO_MANY_REQUESTS => "sandbox runner busy",
        StatusCode::GATEWAY_TIMEOUT => "sandbox job timed out",
        _ => "sandbox runner unavailable",
    };
    let mut response = (status, Json(json!({"error": message}))).into_response();
    if status == StatusCode::UNAUTHORIZED {
        response
            .headers_mut()
            .insert(header::WWW_AUTHENTICATE, "Bearer".parse().unwrap());
    }
    response
}

async fn run_job(
    State(service): State<Arc<Service>>,
    RoutePath((business, project)): RoutePath<(String, String)>,
    headers: HeaderMap,
    Json(job): Json<Job>,
) -> Response {
    let policy = match Policy::read(&service.policy_file) {
        Ok(policy) if policy.settings == service.settings => policy,
        Ok(_) => {
            eprintln!("sandbox policy settings changed; restart worker to apply settings");
            return failure(StatusCode::SERVICE_UNAVAILABLE);
        }
        Err(error) => {
            eprintln!("sandbox policy reload failed: {error}");
            return failure(StatusCode::SERVICE_UNAVAILABLE);
        }
    };
    let grant = match policy.authorize(&headers, &business, &project) {
        Ok(grant) => grant,
        Err(status) => return failure(status),
    };
    if !job.valid() {
        return failure(StatusCode::BAD_REQUEST);
    }
    let Ok(permit) = Arc::clone(&service.jobs).try_acquire_owned() else {
        return failure(StatusCode::TOO_MANY_REQUESTS);
    };
    eprintln!(
        "sandbox job accepted for account {}, business {business}, project {project}",
        grant.account
    );
    // Finish a bounded job and remove its container even when the HTTP caller disconnects.
    let task = tokio::spawn(async move {
        let _permit = permit;
        let revoked = async {
            while service.grant_is_current(&grant, &business, &project) {
                sleep(GRANT_CHECK_INTERVAL).await;
            }
        };
        let output =
            runner::execute(&service.settings, &business, &project, &job.argv, revoked).await?;
        if !service.grant_is_current(&grant, &business, &project) {
            return Err(runner::Error::Revoked);
        }
        Ok(output)
    });
    match task.await {
        Ok(Ok(output)) => ([(header::CACHE_CONTROL, "no-store")], Json(output)).into_response(),
        Ok(Err(runner::Error::Revoked)) => failure(StatusCode::NOT_FOUND),
        Ok(Err(runner::Error::Timeout)) => failure(StatusCode::GATEWAY_TIMEOUT),
        _ => failure(StatusCode::SERVICE_UNAVAILABLE),
    }
}

#[derive(Clone, Copy)]
pub struct BusinessId<'a>(pub &'a str);
#[derive(Clone, Copy)]
pub struct ProjectId<'a>(pub &'a str);
#[derive(Clone, Copy)]
pub struct ApplicationId<'a>(pub &'a str);

#[derive(Clone, Copy)]
pub struct InferenceRequest<'a> {
    pub business: BusinessId<'a>,
    pub project: ProjectId<'a>,
    pub application: ApplicationId<'a>,
    pub key: &'a str,
    pub harness: &'a str,
    pub model: &'a str,
}

/// Check a private application grant before reserving project budget. The caller
/// must reserve cost atomically and verify provider availability before dispatch.
pub fn inference_budget_limit(
    policy_file: &Path,
    request: InferenceRequest<'_>,
) -> io::Result<Option<u64>> {
    let policy = Policy::read(policy_file)?;
    let Some(scope) = policy
        .businesses
        .get(request.business.0)
        .and_then(|business| business.projects.get(request.project.0))
        .and_then(|project| project.inference.as_ref())
        .filter(|scope| scope.entitled && scope.budget_microusd > 0)
    else {
        return Ok(None);
    };
    Ok(scope
        .applications
        .get(request.application.0)
        .filter(|grant| {
            is_digest(request.key)
                && grant.harness == request.harness
                && grant.model == request.model
                && crate::api::same_token(&grant.key_sha256, &hash(request.key.as_bytes()))
        })
        .map(|_| scope.budget_microusd))
}

pub async fn serve(path: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let policy_file = std::path::absolute(path)?;
    let Policy { settings, .. } = Policy::read(&policy_file)?;
    if !settings.docker_socket.metadata()?.file_type().is_socket() {
        return Err(invalid("sandbox runner requires a local Docker socket").into());
    }
    runner::verify_image(&settings).await?;
    let listener = TcpListener::bind(settings.listen).await?;
    let jobs = Arc::new(Semaphore::new(2));
    let state = Arc::new(Service {
        policy_file,
        settings,
        jobs: Arc::clone(&jobs),
    });
    let app = Router::new()
        .route(
            "/healthz",
            get(|| async { Json(json!({"service":"bapx-business-sandbox"})) }),
        )
        .route(
            "/v1/businesses/{business}/projects/{project}/run",
            post(run_job),
        )
        .layer(DefaultBodyLimit::max(MAX_REQUEST))
        .with_state(state);
    eprintln!(
        "bapx-business-sandbox listening on {}",
        listener.local_addr()?
    );
    axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let mut terminate =
                tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
                    .expect("install sandbox termination signal");
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = terminate.recv() => {}
            }
        })
        .await?;
    // A client may already have disconnected from a still-running job.
    let _drained = jobs.acquire_many(2).await?;
    Ok(())
}

#[cfg(test)]
mod inference_tests {
    use super::*;
    use std::io::Write;
    struct PolicyFixture(PathBuf);
    impl Drop for PolicyFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    #[test]
    fn project_inference_is_explicit_scoped_and_revocable() {
        let key = "a".repeat(64);
        let nonce = ring::rand::generate::<[u8; 16]>(&ring::rand::SystemRandom::new())
            .unwrap()
            .expose();
        let path = std::env::temp_dir().join(format!("inference-policy-{}", hex(&nonce)));
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&path)
            .unwrap();
        let fixture = PolicyFixture(path);
        let path = fixture.0.as_path();
        let mut policy = json!({
            "settings":{"installation":"fixture","listen":"127.0.0.1:8123","image":format!("sha256:{}", "1".repeat(64)),"docker_socket":"/unused"},
            "accounts":{}, "businesses":{"tenant":{"members":[],"projects":{"demo":{"members":[]}}}}
        });
        let request = InferenceRequest {
            business: BusinessId("tenant"),
            project: ProjectId("demo"),
            application: ApplicationId("worker"),
            key: &key,
            harness: "opencode",
            model: "fixture",
        };
        let check = |request| inference_budget_limit(path, request).unwrap();
        file.write_all(&serde_json::to_vec(&policy).unwrap())
            .unwrap();
        assert_eq!(check(request), None);
        let scope = &mut policy["businesses"]["tenant"]["projects"]["demo"]["inference"];
        *scope = json!({"entitled":true,"budget_microusd":100,"applications":{"worker":{"key_sha256":"ffe054fe7ae0cb6dc65c3af9b61d5209f439851db43d0ba5997337df154668eb","harness":"opencode","model":"fixture"}}});
        std::fs::write(path, policy.to_string()).unwrap();
        assert_eq!(check(request), Some(100));
        let wrong_key = "b".repeat(64);
        for denied in [
            InferenceRequest {
                business: BusinessId("other"),
                ..request
            },
            InferenceRequest {
                project: ProjectId("other"),
                ..request
            },
            InferenceRequest {
                application: ApplicationId("other"),
                ..request
            },
            InferenceRequest {
                harness: "other",
                ..request
            },
            InferenceRequest {
                model: "other",
                ..request
            },
            InferenceRequest {
                key: &wrong_key,
                ..request
            },
        ] {
            assert_eq!(check(denied), None);
        }
        for (field, value) in [
            ("entitled", json!(false)),
            ("budget_microusd", json!(0)),
            ("applications", json!({})),
        ] {
            let mut denied = policy.clone();
            denied["businesses"]["tenant"]["projects"]["demo"]["inference"][field] = value;
            std::fs::write(path, denied.to_string()).unwrap();
            assert_eq!(check(request), None);
        }
        let scope = &mut policy["businesses"]["tenant"]["projects"]["demo"]["inference"];
        scope["applications"]["worker"]["model"] = json!("Módèle public");
        std::fs::write(path, policy.to_string()).unwrap();
        assert_eq!(
            check(InferenceRequest {
                model: "Módèle public",
                ..request
            }),
            Some(100)
        );

        for invalid in ["", "control\n", &"m".repeat(257)] {
            let mut bad = policy.clone();
            bad["businesses"]["tenant"]["projects"]["demo"]["inference"]["applications"]["worker"]
                ["model"] = json!(invalid);
            std::fs::write(path, bad.to_string()).unwrap();
            assert!(Policy::read(path).is_err());
        }
        policy["businesses"]["tenant"]["projects"]["demo"]["inference"]["unsupported"] =
            json!(true);
        std::fs::write(path, policy.to_string()).unwrap();
        assert!(Policy::read(path).is_err());
    }
}
