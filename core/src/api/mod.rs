use crate::{
    observability::{Observability, Signal, elapsed_ms},
    session::{self, Manager},
};
use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, MatchedPath, Path, Query, Request, State},
    http::{HeaderMap, Method, StatusCode, Version, header},
    middleware::{self, Next},
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse},
    },
    routing::{get, post},
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    convert::Infallible,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio_stream::{StreamExt, wrappers::ReceiverStream};

pub fn router(manager: Arc<Manager>, token: String) -> Router {
    Router::new()
        .merge(crate::preview::routes())
        .merge(crate::runtime::terminal::routes())
        .merge(crate::mac::routes())
        .merge(crate::compute::routes())
        .merge(crate::secrets::routes())
        .merge(crate::session::thread::routes())
        .merge(crate::session::relay::routes())
        .route("/v1/health", get(health))
        .route("/v1/ready", get(ready))
        .route("/v1/capabilities", get(capabilities))
        .route("/v1/accounts/cursor", get(cursor_auth))
        .route("/v1/accounts/cursor/{action}", post(cursor_account))
        .route("/v1/accounts/claude", get(claude_auth))
        .route("/v1/accounts/claude/version", post(claude_version))
        .route("/v1/accounts/claude/{action}", post(claude_account))
        .route("/v1/accounts/pi", get(pi_auth))
        .route("/v1/accounts/pi/import", post(pi_import))
        .route("/v1/accounts/pi/setup", post(pi_setup))
        .route("/v1/accounts/pi/key", post(pi_key))
        .route("/v1/accounts/codex", get(codex_auth))
        .route("/v1/accounts/codex/login", post(codex_login))
        .route("/v1/accounts/codex/import", post(codex_import))
        .route("/v1/accounts/codex/switched", post(codex_switched))
        .route("/v1/accounts/codex/renewed", post(codex_renewed))
        .route("/v1/accounts/claude/switched", post(claude_switched))
        .route("/v1/accounts/cursor/switched", post(cursor_switched))
        .route(
            "/v1/accounts/antigravity/switched",
            post(antigravity_switched),
        )
        .route("/v1/accounts/codex/cancel", post(codex_cancel))
        .route("/v1/workspaces/{id}", get(workspace))
        .route("/v1/workspaces/{id}/alive", post(workspace_alive))
        .route("/v1/settings", get(crate::sync::settings))
        .route("/v1/sync", post(crate::sync::check_in))
        .route("/v1/sync/{id}", get(crate::sync::scan))
        .route(
            "/v1/sync/{id}/file",
            get(crate::sync::read)
                .put(crate::sync::apply)
                .layer(DefaultBodyLimit::disable()),
        )
        .route("/v1/dashboard", get(dashboard))
        .route("/v1/drain", post(drain))
        .route(
            "/v1/teleports",
            post(teleport_prepare).layer(DefaultBodyLimit::max(16 * 1024 * 1024)),
        )
        .route("/v1/teleports/check", post(teleport_check))
        .route("/v1/teleports/{id}", get(teleport_status))
        .route("/v1/teleports/{id}/activate", post(teleport_activate))
        .route("/v1/teleports/{id}/cancel", post(teleport_cancel))
        .route(
            "/v1/teleports/{id}/files/{index}",
            post(teleport_upload).layer(DefaultBodyLimit::max(1024 * 1024)),
        )
        .route("/v1/sessions", post(start).get(list_sessions))
        .route("/v1/sessions/{id}", get(status))
        .route("/v1/sessions/{id}/requests/{request}", get(request_status))
        .route("/v1/sessions/{id}/settings", get(session_settings))
        .route("/v1/sessions/{id}/workspace", get(session_workspace))
        .route("/v1/sessions/{id}/recovery", get(recovery))
        .route("/v1/sessions/{id}/prompts", post(prompt))
        .route("/v1/sessions/{id}/edit", post(edit))
        .route("/v1/sessions/{id}/cancel", post(cancel))
        .route("/v1/sessions/{id}/reorder", post(reorder))
        .route("/v1/sessions/{id}/model", post(model))
        .route("/v1/sessions/{id}/steer", post(steer))
        .route("/v1/sessions/{id}/compact", post(compact))
        .route("/v1/sessions/{id}/clear", post(clear))
        .route("/v1/sessions/{id}/goal", post(goal))
        .route("/v1/sessions/{id}/rewind", post(rewind))
        .route(
            "/v1/sessions/{id}/attachments",
            post(attach).layer(DefaultBodyLimit::max(26 * 1024 * 1024)),
        )
        .route("/v1/sessions/{id}/interrupt", post(interrupt))
        .route("/v1/sessions/{id}/stop", post(stop))
        .route("/v1/sessions/{id}/freeze", post(freeze))
        .route("/v1/sessions/{id}/archive", post(archive))
        .route("/v1/sessions/{id}/title", post(title))
        .route("/v1/sessions/{id}/sleep", post(sleep))
        .route("/v1/sessions/{id}/detach", post(detach))
        .route("/v1/sessions/{id}/resume", post(resume))
        .route("/v1/sessions/{id}/wake", post(wake_session))
        .route("/v1/sessions/{id}/close", post(close))
        .route("/v1/sessions/{id}/events", get(events))
        .route("/v1/sessions/{id}/stream", get(stream))
        // Text arrives twice (`text` and `content`), so a full message needs room (ADR 0269).
        .layer(DefaultBodyLimit::max(1024 * 1024))
        .layer(middleware::from_fn_with_state(
            Arc::new(token),
            authenticate,
        ))
        .layer(middleware::from_fn_with_state(
            manager.observability.clone(),
            observe,
        ))
        .with_state(manager)
}

async fn cursor_auth(State(manager): State<Arc<Manager>>) -> Json<crate::runtime::auth::Status> {
    Json(manager.cursor_auth_status().await)
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CursorAccountRequest {
    request_id: String,
    api_key: Option<String>,
}
async fn cursor_account(
    State(manager): State<Arc<Manager>>,
    Path(action): Path<String>,
    Json(input): Json<CursorAccountRequest>,
) -> Result<(StatusCode, Json<crate::runtime::auth::Status>)> {
    crate::workspace::valid_id(&input.request_id)
        .map_err(|_| session::Error::Conflict("invalid request ID"))?;
    if !matches!(action.as_str(), "login" | "cancel" | "key")
        || (action == "key") != input.api_key.is_some()
    {
        return Err(session::Error::Conflict("invalid Cursor account operation"));
    }
    Ok((
        StatusCode::ACCEPTED,
        Json(
            manager
                .cursor_account(&action, input.request_id, input.api_key)
                .await?,
        ),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ClaudeAccountRequest {
    request_id: String,
    code: Option<String>,
    state: Option<String>,
    token: Option<String>,
    plan: Option<String>,
    api_key: Option<String>,
}
async fn claude_auth(State(manager): State<Arc<Manager>>) -> Json<crate::runtime::auth::Status> {
    Json(manager.claude_auth_status().await)
}
async fn claude_account(
    State(manager): State<Arc<Manager>>,
    Path(action): Path<String>,
    Json(input): Json<ClaudeAccountRequest>,
) -> Result<(StatusCode, Json<crate::runtime::auth::Status>)> {
    crate::workspace::valid_id(&input.request_id)
        .map_err(|_| session::Error::Conflict("invalid request ID"))?;
    let valid = |value: &Option<String>, max: usize| {
        value.as_ref().is_some_and(|s| {
            !s.is_empty()
                && s.len() <= max
                && s.bytes().all(|c| c.is_ascii_graphic())
                && !s.starts_with("sk-ant-")
        })
    };
    let secret = |value: &Option<String>, prefix: &str| {
        value.as_ref().is_some_and(|s| {
            s.starts_with(prefix)
                && s.len() <= 1024
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
        })
    };
    let token = secret(&input.token, "sk-ant-oat");
    let key = input
        .api_key
        .as_deref()
        .is_some_and(crate::runtime::claude_login::is_api_key);
    if !matches!(
        action.as_str(),
        "login" | "cancel" | "complete" | "token" | "key"
    ) || (action == "complete" && (!valid(&input.code, 2048) || !valid(&input.state, 512)))
        || (action != "complete" && (input.code.is_some() || input.state.is_some()))
        || (action == "token") != token
        || (action != "token" && input.token.is_some())
        || (action == "key") != key
        || (action != "key" && input.api_key.is_some())
        || (action != "token" && input.plan.is_some())
        || input.plan.as_ref().is_some_and(|s| {
            s.is_empty() || s.len() > 32 || !s.bytes().all(|c| c.is_ascii_lowercase() || c == b'_')
        })
    {
        return Err(session::Error::Conflict("invalid Claude sign-in request"));
    }
    let (code, state) = match action.as_str() {
        "token" => (input.token, input.plan),
        "key" => (input.api_key, None),
        _ => (input.code, input.state),
    };
    Ok((
        StatusCode::ACCEPTED,
        Json(
            manager
                .claude_account(&action, input.request_id, code, state)
                .await?,
        ),
    ))
}

fn pi_error(error: std::io::Error) -> session::Error {
    if error.kind() == std::io::ErrorKind::InvalidInput {
        session::Error::Conflict("invalid Pi login")
    } else {
        error.into()
    }
}
async fn pi_auth(State(manager): State<Arc<Manager>>) -> Result<Json<Value>> {
    let result = crate::runtime::pi_auth::providers(&manager.config, &manager.storage).await;
    Ok(Json(result.map_err(pi_error)?))
}
async fn pi_import(
    State(manager): State<Arc<Manager>>,
    Json(credentials): Json<Value>,
) -> Result<Json<Value>> {
    if manager.is_stopping() {
        return Err(session::Error::Conflict("service is stopping"));
    }
    let result =
        crate::runtime::pi_auth::import(&manager.config, &manager.storage, credentials).await;
    Ok(Json(result.map_err(pi_error)?))
}
/// Copies the Mac's custom Pi providers and installs its packages before answering, so Pi
/// starts with the providers they add. A dropped request leaves the install running.
async fn pi_setup(
    State(manager): State<Arc<Manager>>,
    Json(setup): Json<Value>,
) -> Result<(StatusCode, Json<Value>)> {
    if manager.is_stopping() {
        return Err(session::Error::Conflict("service is stopping"));
    }
    let filtered = crate::runtime::pi_auth::filtered(&setup);
    let (result, missing) =
        crate::runtime::pi_auth::setup(&manager.config, &manager.storage, setup)
            .await
            .map_err(pi_error)?;
    if !missing.is_empty() || !filtered.is_empty() {
        let manager = manager.clone();
        let _ = tokio::spawn(async move {
            crate::runtime::pi_auth::install(&manager.config, &manager.storage, missing, filtered)
                .await
        })
        .await;
    }
    Ok((StatusCode::ACCEPTED, Json(result)))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PiKey {
    provider: String,
    key: String,
}
async fn pi_key(
    State(manager): State<Arc<Manager>>,
    Json(input): Json<PiKey>,
) -> Result<Json<Value>> {
    if manager.is_stopping() {
        return Err(session::Error::Conflict("service is stopping"));
    }
    let result = crate::runtime::pi_auth::set_key(
        &manager.config,
        &manager.storage,
        input.provider,
        input.key,
    )
    .await;
    Ok(Json(result.map_err(pi_error)?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Drain {
    hold: bool,
}
/// `?archive=true`: the website archives the sandbox next. A query, since older Cores refuse unknown body fields.
#[derive(Deserialize)]
struct DrainQuery {
    #[serde(default)]
    archive: bool,
}
/// Sandbox hosts call this before stopping the machine (see session::sleep).
async fn drain(
    State(manager): State<Arc<Manager>>,
    Query(query): Query<DrainQuery>,
    Json(input): Json<Drain>,
) -> Json<Value> {
    let started = std::time::Instant::now();
    if query.archive && input.hold {
        manager.archive_unstarted();
    }
    let mut answer = manager.drain(input.hold);
    // A report held until its child is quiet (#217) was just sent instead: once it is out, this same call drains, so
    // it never keeps the sandbox awake. Not out within a few seconds, it refuses the drain, as a due report does.
    if answer["reason"] == "report_held" {
        manager.held_out(std::time::Duration::from_secs(4)).await;
        answer = manager.drain(input.hold);
        if answer["reason"] == "report_held" {
            answer["reason"] = json!("report_pending");
        }
    }
    // The sandbox stops next: save what's pending first. Anything left stays in the journal for the next wake.
    if answer["drained"] == true {
        // Plan limits seen here reach the website before the sandbox stops (ADR 0292), alongside the history
        // flush and within its budget: the website gives the whole drain 10 s.
        let left = |secs| std::time::Duration::from_secs(secs).saturating_sub(started.elapsed());
        let (sent, pending) = tokio::join!(
            tokio::time::timeout(left(7), manager.send_plan_reports()),
            manager.flush_history(left(8), false),
        );
        if sent.is_err() {
            manager.delay_plan_reports();
        }
        answer["pending_records"] = json!(pending);
    }
    Json(answer)
}

async fn codex_auth(State(manager): State<Arc<Manager>>) -> Json<crate::runtime::auth::Status> {
    Json(manager.codex_auth_status().await)
}
async fn codex_login(
    State(manager): State<Arc<Manager>>,
    Json(input): Json<RequestId>,
) -> Result<(StatusCode, Json<crate::runtime::auth::Status>)> {
    crate::workspace::valid_id(&input.request_id)
        .map_err(|_| session::Error::Conflict("invalid request ID"))?;
    Ok((
        StatusCode::ACCEPTED,
        Json(manager.codex_login(input.request_id).await?),
    ))
}
async fn codex_import(
    State(manager): State<Arc<Manager>>,
    Json(credentials): Json<Value>,
) -> Result<Json<crate::runtime::auth::Status>> {
    Ok(Json(manager.import_codex_login(credentials).await?))
}
async fn codex_switched(State(manager): State<Arc<Manager>>) -> Json<Value> {
    let (status, continued) = manager.codex_switched(false).await;
    Json(json!({"account":status,"continued":continued}))
}
/// The website wrote a newer login of the same account: only threads the old one paused continue.
async fn codex_renewed(State(manager): State<Arc<Manager>>) -> Json<Value> {
    let (status, continued) = manager.codex_switched(true).await;
    Json(json!({"account":status,"continued":continued}))
}
/// The website wrote a new Claude login to this sandbox (ADR 0117).
async fn claude_switched(State(manager): State<Arc<Manager>>) -> Json<Value> {
    Json(json!({"continued":manager.claude_switched()}))
}
/// The website wrote a new Cursor login to this sandbox: the user picked another Cursor account.
async fn cursor_switched(State(manager): State<Arc<Manager>>) -> Json<Value> {
    Json(json!({"continued":manager.cursor_switched()}))
}
/// The website wrote a new Antigravity login to this sandbox: the user picked another Google account.
async fn antigravity_switched(State(manager): State<Arc<Manager>>) -> Json<Value> {
    Json(json!({"continued":manager.antigravity_switched()}))
}
async fn codex_cancel(
    State(manager): State<Arc<Manager>>,
    Json(input): Json<RequestId>,
) -> (StatusCode, Json<crate::runtime::auth::Status>) {
    (
        StatusCode::ACCEPTED,
        Json(manager.cancel_codex_login(&input.request_id).await),
    )
}

async fn teleport_prepare(
    State(manager): State<Arc<Manager>>,
    Json(manifest): Json<session::teleport::Manifest>,
) -> Result<(StatusCode, Json<Value>)> {
    Ok((
        StatusCode::ACCEPTED,
        Json(manager.teleport_prepare(manifest).await?),
    ))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ClaudeVersion {
    version: String,
}
async fn claude_version(
    State(manager): State<Arc<Manager>>,
    Json(input): Json<ClaudeVersion>,
) -> Result<(StatusCode, Json<Value>)> {
    Ok((
        StatusCode::ACCEPTED,
        Json(manager.match_claude_version(input.version).await?),
    ))
}
async fn teleport_check(
    State(manager): State<Arc<Manager>>,
    Json(check): Json<session::teleport::Check>,
) -> (StatusCode, Json<Value>) {
    (
        StatusCode::ACCEPTED,
        Json(manager.teleport_check(check).await),
    )
}
async fn teleport_status(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(manager.teleport_status(&id).await?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TeleportActivation {
    retry_request_id: Option<String>,
}
async fn teleport_activate(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<TeleportActivation>,
) -> Result<(StatusCode, Json<Value>)> {
    Ok((
        StatusCode::ACCEPTED,
        Json(
            manager
                .teleport_activate(&id, body.retry_request_id)
                .await?,
        ),
    ))
}
async fn teleport_cancel(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<Value>)> {
    Ok((
        StatusCode::ACCEPTED,
        Json(manager.teleport_cancel(&id).await?),
    ))
}
#[derive(Deserialize)]
struct TeleportOffset {
    offset: u64,
    sha256: String,
    size: Option<u64>,
}
async fn teleport_upload(
    State(manager): State<Arc<Manager>>,
    Path((id, index)): Path<(String, usize)>,
    Query(query): Query<TeleportOffset>,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>)> {
    Ok((
        StatusCode::ACCEPTED,
        Json(
            manager
                .teleport_upload(&id, index, query.offset, query.sha256, query.size, body)
                .await?,
        ),
    ))
}

async fn observe(
    State(diagnostics): State<Observability>,
    request: Request,
    next: Next,
) -> Response {
    let started = Instant::now();
    let version = request.version();
    let method = match request.method().as_str() {
        "GET" => "GET",
        "POST" => "POST",
        _ => "other",
    };
    // Route templates only: arbitrary URLs, query strings and headers may contain secrets.
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map(|p| p.as_str())
        .unwrap_or("unmatched")
        .to_owned();
    struct ObserveGuard {
        diagnostics: Observability,
        method: &'static str,
        route: String,
        started: Instant,
        done: bool,
    }
    impl Drop for ObserveGuard {
        fn drop(&mut self) {
            if !self.done {
                self.diagnostics.record(Signal::Api {
                    method: self.method,
                    route: std::mem::take(&mut self.route),
                    status: 499,
                    duration_ms: elapsed_ms(self.started),
                });
            }
        }
    }
    let mut guard = ObserveGuard {
        diagnostics: diagnostics.clone(),
        method,
        route,
        started,
        done: false,
    };
    let mut response = next.run(request).await;
    guard.done = true;
    // The hosting gateway retains idle upstream sockets. Keep SSE streams and upgraded tunnels, not completed requests.
    if matches!(version, Version::HTTP_10 | Version::HTTP_11)
        && response.status() != StatusCode::SWITCHING_PROTOCOLS
        && !response
            .headers()
            .get(header::CONTENT_TYPE)
            .is_some_and(|value| value.as_bytes().starts_with(b"text/event-stream"))
    {
        response
            .headers_mut()
            .insert(header::CONNECTION, "close".parse().unwrap());
    }
    let id = diagnostics.record(Signal::Api {
        method,
        route: std::mem::take(&mut guard.route),
        status: response.status().as_u16(),
        duration_ms: elapsed_ms(started),
    });
    response.headers_mut().insert(
        "x-cloudroom-diagnostic-id",
        id.parse().expect("generated diagnostic ID"),
    );
    response
}

async fn authenticate(State(token): State<Arc<String>>, request: Request, next: Next) -> Response {
    // Some sandbox proxies replace Authorization with their own login, so the token may also arrive in X-Cloudroom-Token.
    let headers = request.headers();
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer "));
    let custom = headers
        .get("x-cloudroom-token")
        .and_then(|h| h.to_str().ok());
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let method = request.method();
    let path = request.uri().path();
    let authorized = [bearer, custom].into_iter().flatten().any(|supplied| {
        same_token(supplied, token.as_str())
            || valid_data_token(supplied, token.as_str(), method, path, now_secs)
    });
    let mut response = if authorized {
        next.run(request).await
    } else {
        (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Bearer")],
            Json(json!({"error":"unauthorized"})),
        )
            .into_response()
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    response
}

/// Verifies a short-lived HMAC-SHA256 data-plane token (`crdp.<exp>.<session_or_->.<sig_hex>`)
/// signed with this sandbox's internal `coreToken`, scoped strictly to Compute data routes.
fn valid_data_token(
    supplied: &str,
    secret: &str,
    method: &Method,
    path: &str,
    now_secs: u64,
) -> bool {
    let Some((payload, sig_hex)) = supplied.rsplit_once('.') else {
        return false;
    };
    let Some(rest) = payload.strip_prefix("crdp.") else {
        return false;
    };
    let Some((exp_str, scope)) = rest.split_once('.') else {
        return false;
    };
    let Ok(exp) = exp_str.parse::<u64>() else {
        return false;
    };
    if exp < now_secs || sig_hex.len() != 64 {
        return false;
    }
    let allowed = match (method.as_str(), path) {
        ("POST", "/v1/exec") | ("GET" | "PUT", "/v1/files") => true,
        ("GET", p) => p
            .strip_prefix("/v1/sessions/")
            .and_then(|s| s.strip_suffix("/stream"))
            .is_some_and(|sid| scope != "-" && sid == scope),
        _ => false,
    };
    if !allowed {
        return false;
    }
    let Some(sig) = decode_hex_32(sig_hex) else {
        return false;
    };
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret.as_bytes());
    ring::hmac::verify(&key, payload.as_bytes(), &sig).is_ok()
}

fn decode_hex_32(hex: &str) -> Option<[u8; 32]> {
    let bytes = hex.as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, slot) in out.iter_mut().enumerate() {
        let hi = (bytes[i * 2] as char).to_digit(16)?;
        let lo = (bytes[i * 2 + 1] as char).to_digit(16)?;
        *slot = ((hi << 4) | lo) as u8;
    }
    Some(out)
}

/// Compares every byte, so response timing does not reveal how much of the token matched.
fn same_token(supplied: &str, expected: &str) -> bool {
    let (supplied, expected) = (supplied.as_bytes(), expected.as_bytes());
    let difference = supplied
        .iter()
        .zip(expected)
        .fold(0, |difference, (a, b)| difference | (a ^ b));
    supplied.len() == expected.len() && std::hint::black_box(difference) == 0
}

impl IntoResponse for session::Error {
    fn into_response(self) -> Response {
        let (status, error) = match self {
            Self::NotFound => (StatusCode::NOT_FOUND, "session not found"),
            Self::Conflict(message) => (StatusCode::CONFLICT, message),
            Self::Refused(message) => {
                let body = json!({"error": message, "code": "request_rejected"});
                return (StatusCode::CONFLICT, Json(body)).into_response();
            }
            Self::NeverStarted(message) => {
                let body = json!({"error": message, "code": "never_started"});
                return (StatusCode::CONFLICT, Json(body)).into_response();
            }
            Self::Effort(_) => {
                let body = json!({"error": self.message(), "code": "invalid_reasoning_effort"});
                return (StatusCode::CONFLICT, Json(body)).into_response();
            }
            Self::Model(_) => {
                let body = json!({"error": self.message(), "code": "invalid_model"});
                return (StatusCode::CONFLICT, Json(body)).into_response();
            }
            Self::Storage(detail) => {
                eprintln!("storage unavailable: {detail}");
                return (
                    StatusCode::SERVICE_UNAVAILABLE,
                    Json(json!({
                        "error": format!("{}; retry with the same request_id", Self::Storage(detail).message()),
                        "code": "storage_unavailable",
                    })),
                )
                    .into_response();
            }
        };
        let code = match error {
            "invalid model" => "invalid_model",
            "invalid provider" | "provider selection requires Pi" => "invalid_provider",
            "invalid reasoning effort" => "invalid_reasoning_effort",
            "invalid service tier" => "invalid_service_tier",
            "invalid teleport manifest"
            | "invalid teleport file"
            | "invalid transfer ID"
            | "invalid upload offset"
            | "overlapping upload"
            | "upload content changed"
            | "upload checksum changed"
            | "teleport file validation failed"
            | "session text is still uploading"
            | "saved transfer requires recovery"
            | "native conversation already belongs to a cloud session" => "teleport_rejected",
            "transfer cancelled" => "teleport_cancelled",
            "cloud execution already owns this transfer; use Stop" => "teleport_running",
            "Cloud folder permission denied" => "attachment_permission_denied",
            "attachment upload failed" => "invalid_attachment",
            "image exceeds the 10 MiB limit" | "file exceeds the 100 MiB limit" => {
                "attachment_too_large"
            }
            "request_id already has different content"
            | "session already exists"
            | "saved session has no matching receipt" => "request_conflict",
            "agent setup is incomplete" | "harness is not configured" => "harness_not_configured",
            "invalid workspace" | "workspace mapping unavailable" => "invalid_workspace",
            "storage unsafe; new execution is blocked" | "storage unsafe; uploads are blocked" => {
                "storage_blocked"
            }
            "service is stopping" => "service_stopping",
            session::MOVING => "moving",
            session::SWITCHING => "switching",
            "service is draining" => "service_draining",
            // A Goal set while the agent starts (or waits for the setup script, #2628) is tried again, never lost.
            "this thread was asleep and is waking up; try again in a few seconds"
            | "the agent is starting; try again in a few seconds" => "session_waking",
            e if e.starts_with("model catalog unavailable") => "model_catalog_unavailable",
            e if e.starts_with("connect Codex before starting cloud work") => "codex_auth_required",
            "connect Claude Code before starting cloud work" => "claude_auth_required",
            e if e.starts_with("Claude account could not be verified") => "claude_auth_unavailable",
            "Codex usage limit reached" => "codex_usage_limit",
            "extra credits are off for loops" => "plan_credits",
            "Codex account could not be verified" => "codex_auth_unavailable",
            "connect Cursor before starting cloud work" => "cursor_auth_required",
            crate::runtime::antigravity::SIGN_IN => "antigravity_auth_required",
            crate::runtime::hermes::SIGN_IN => "hermes_auth_required",
            crate::runtime::hermes::LOCAL_PROVIDER => "hermes_local_provider",
            "Cursor account could not be verified" => "cursor_auth_unavailable",
            "close Cursor sessions before changing the cloud login" => "cursor_auth_busy",
            "finish active Codex work before signing in" => "codex_auth_busy",
            _ => "request_rejected",
        };
        (status, Json(json!({"error":error,"code":code}))).into_response()
    }
}

type Result<T> = std::result::Result<T, session::Error>;

/// `then` is sent once compaction ends (`compact_after_turn`).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Compact {
    request_id: String,
    #[serde(default)]
    then: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RequestId {
    request_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    request_id: String,
    harness: Option<crate::runtime::Kind>,
    model: Option<String>,
    reasoning: Option<String>,
    workspace: Option<String>,
    provider: Option<String>,
    workspace_name: Option<String>,
    command_guard_enabled: Option<bool>,
    strip_ai_co_authors: Option<bool>,
    codex_context_window: Option<u64>,
    system_prompt: Option<String>,
    /// Runs the newest model of `model`'s family this harness lists (a loop's run, ADR 20261214-222358).
    follow_model: Option<bool>,
    /// Starts a child thread in this parent's folder; it inherits the parent's settings.
    parent_session: Option<String>,
    /// The app's parent thread in another sandbox, which this session reports its turns to (relay.rs).
    parent_thread: Option<String>,
    /// The app's IDs for this thread and its project, exported to the agent's shells (#199).
    thread_id: Option<String>,
    project_id: Option<String>,
    prompt: Option<String>,
    title: Option<String>,
    /// Starts a side chat on a copy of this session's conversation, or a `fresh` one with none; it inherits the source's settings.
    fork: Option<session::ForkFrom>,
    /// Continues this session's conversation in a new one: an agent switch or project move from any computer (#237).
    continue_from: Option<String>,
    /// Strips the trailing assistant reply from transferred history when continuing past a soft refusal.
    omit_last_reply: Option<bool>,
}

async fn workspace(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    match manager.workspaces.get(&id) {
        Ok(Some(workspace)) => (StatusCode::OK, Json(json!(workspace))),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(json!({"error":"workspace not found"})),
        ),
        Err(error) => (
            StatusCode::CONFLICT,
            Json(json!({"error":format!("workspace unavailable: {error}")})),
        ),
    }
}

/// The app's project copy heartbeat for `room-cli files wait` (#2168). Like Mac helper reports, good ones stay local.
async fn workspace_alive(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    match manager.workspaces.get(&id) {
        Ok(Some(workspace)) => match manager.workspaces.alive(&workspace).await {
            Ok(()) => (StatusCode::ACCEPTED, Json(json!({}))),
            Err(error) => (
                StatusCode::CONFLICT,
                Json(json!({"error":format!("heartbeat failed: {error}")})),
            ),
        },
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(json!({"error":"workspace not found"})),
        ),
        Err(error) => (
            StatusCode::CONFLICT,
            Json(json!({"error":format!("workspace unavailable: {error}")})),
        ),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Prompt {
    request_id: String,
    #[serde(default)]
    hard_queue: bool,
    #[serde(default)]
    text: String,
    #[serde(default)]
    content: Option<Value>,
    #[serde(default)]
    attachments: Option<Value>,
    #[serde(default)]
    reasoning: Option<String>,
    #[serde(default)]
    service_tier: Option<String>,
    /// A loop run that must not spend extra credits (ADR 0292); `false` says it is not guarded, even as a resume.
    #[serde(default)]
    plan_only: Option<bool>,
    /// Cloudroom Auto-compact override for Claude Code's auto-compact window (tokens, >= 100k, or 0 to clear).
    #[serde(default)]
    auto_compact_window: Option<u64>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    request_id: String,
    target_request_id: String,
    expected_revision: u64,
    #[serde(default)]
    text: String,
    #[serde(default)]
    content: Option<Value>,
    #[serde(default)]
    attachments: Option<Value>,
    #[serde(default)]
    reasoning: Option<String>,
    #[serde(default)]
    service_tier: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    request_id: String,
    target_request_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Reorder {
    request_id: String,
    order: Vec<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Steer {
    request_id: String,
    target_request_id: String,
    text: String,
    #[serde(default)]
    interrupt: bool,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Rewind {
    request_id: String,
    replacement: Option<Prompt>,
    #[serde(default)]
    before: Option<String>,
    #[serde(default)]
    last_turn_id: Option<String>,
    #[serde(default)]
    fork: bool,
}
#[derive(Deserialize)]
struct AttachQuery {
    request_id: String,
    name: String,
    kind: String,
    /// Large files arrive in parts (`upload_parts`): this part's byte offset and the whole file's size.
    offset: Option<usize>,
    total: Option<usize>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Interrupt {
    request_id: String,
    target_request_id: String,
}
#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct Cursor {
    #[serde(default)]
    after: u64,
}

fn key(value: &str) -> Result<()> {
    if value.is_empty()
        || value.len() > 64
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(session::Error::Conflict(
            "request_id must be 1-64 ASCII letters, digits, underscores or hyphens",
        ));
    }
    Ok(())
}
fn cursor(after: u64) -> Result<()> {
    if after > i64::MAX as u64 {
        return Err(session::Error::Conflict("invalid replay cursor"));
    }
    Ok(())
}

async fn dashboard(State(manager): State<Arc<Manager>>) -> Json<Value> {
    Json(manager.dashboard())
}

async fn list_sessions(State(manager): State<Arc<Manager>>) -> Json<Value> {
    Json(manager.list_sessions())
}

async fn ready(State(manager): State<Arc<Manager>>) -> impl IntoResponse {
    let ready = manager.ready().await;
    (
        if ready {
            StatusCode::OK
        } else {
            StatusCode::SERVICE_UNAVAILABLE
        },
        Json(json!({"ready":ready})),
    )
}

#[derive(Deserialize)]
struct CapabilitiesQuery {
    #[serde(default = "default_true")]
    models: bool,
    harness: Option<String>,
}

fn default_true() -> bool {
    true
}

async fn capabilities(
    State(manager): State<Arc<Manager>>,
    Query(query): Query<CapabilitiesQuery>,
) -> Json<Value> {
    let filter = query.harness.as_deref().map(crate::runtime::Kind::named);
    Json(manager.capabilities(query.models, filter).await)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Stop {
    request_id: String,
    /// A Stop the app held while the sandbox slept stops only the turn it was meant for (#237).
    after: Option<String>,
}

async fn stop(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<Stop>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    if let Some(after) = &body.after {
        let running = manager.session(&id).await?.current_request;
        if running.as_ref().is_some_and(|running| running != after) {
            let receipt =
                json!({"request_id":body.request_id,"command":"stop","input":{},"state":"ignored"});
            return Ok((
                StatusCode::ACCEPTED,
                Json(json!({"session_id":id,"receipt":receipt,"saving":manager.saving()})),
            ));
        }
    }
    let receipt = manager.command(&id, body.request_id.clone(), "stop", json!({}))?;
    if manager.stop_frees(&id) {
        let base = &body.request_id[..body.request_id.len().min(59)];
        let _ = manager.command(
            &id,
            format!("{base}_free"),
            "sleep",
            json!({"end_jobs":true}),
        );
    }
    Ok(accepted(&manager, &id, receipt))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Freeze {
    request_id: String,
    #[serde(default)]
    release: bool,
}

/// Teleport to Local holds the session while it moves, so no other client starts work it would cut off (#237).
async fn freeze(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<Freeze>,
) -> Result<Json<Value>> {
    key(&body.request_id)?;
    Ok(Json(manager.freeze(&id, &body.request_id, body.release)?))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Title {
    request_id: String,
    title: String,
}

/// The user renames a session in an app (#237). For a thread sharing another's sandbox, which has no website row,
/// Core keeps its title; every computer reads it from the session list.
async fn title(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<Title>,
) -> Result<Json<Value>> {
    key(&body.request_id)?;
    let title = body.title.trim();
    if title.is_empty() || title.chars().count() > 200 || title.chars().any(char::is_control) {
        return Err(session::Error::Conflict("Use a title of 1-200 characters"));
    }
    manager.set_title(&id, title)?;
    Ok(Json(json!({"id":id,"title":title})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Archive {
    request_id: String,
    archived: bool,
}

/// The user archives or restores a thread in an app that the website can't (#237): one sharing another thread's
/// sandbox, or one its agent archived while a child kept the sandbox. Archiving stops its agent too.
async fn archive(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<Archive>,
) -> Result<Json<Value>> {
    key(&body.request_id)?;
    manager.set_archived(&id, body.archived)?;
    if body.archived {
        let base: String = body.request_id.chars().take(56).collect();
        let _ = manager.command(&id, format!("archive_{base}"), "stop", json!({}));
        let _ = manager.command(
            &id,
            format!("{base}_sleep"),
            "sleep",
            json!({"end_jobs":true}),
        );
    }
    Ok(Json(json!({"id":id,"archived":body.archived})))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Resume {
    request_id: String,
    /// Restart a lost agent but keep a Stop's pause, so the client can queue and reorder before releasing it.
    #[serde(default)]
    keep_paused: bool,
    send_now: Option<String>,
}

async fn resume(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<Resume>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    let input = if let Some(target) = body.send_now {
        key(&target)?;
        json!({"send_now":target})
    } else if body.keep_paused {
        json!({"keep_paused":true})
    } else {
        json!({})
    };
    let receipt = manager.command(&id, body.request_id, "resume", input)?;
    Ok(accepted(&manager, &id, receipt))
}

async fn sleep(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<RequestId>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    let receipt = manager.command(&id, body.request_id, "sleep", json!({}))?;
    Ok(accepted(&manager, &id, receipt))
}

async fn wake_session(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<Value>)> {
    Ok((
        StatusCode::ACCEPTED,
        Json(json!({"waking": manager.wake_session(&id)?})),
    ))
}

async fn detach(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    body: Bytes,
) -> Result<(StatusCode, Json<Value>)> {
    // The app's own detach once it saw a parent archived keeps the link that archive saved (#4451).
    let body = serde_json::from_slice::<Value>(&body).unwrap_or_default();
    manager.detach(&id, body["after_archive"] == true)?;
    Ok((StatusCode::ACCEPTED, Json(json!({"detached":true}))))
}

async fn health(State(manager): State<Arc<Manager>>) -> Json<Value> {
    Json(json!({"status":"ready","saving":manager.saving(),"storage":manager.storage.snapshot()}))
}
async fn start(
    State(manager): State<Arc<Manager>>,
    headers: HeaderMap,
    Json(mut body): Json<Start>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    manager.mac.expect();
    manager.mac.note_using(&headers, &manager.previews);
    if body.provider.as_ref().is_some_and(|p| {
        p.is_empty()
            || p.chars()
                .any(|c| c.is_control() || c.is_whitespace() || c == '/')
    }) {
        return Err(session::Error::Conflict("invalid provider"));
    }
    if body
        .model
        .as_deref()
        .is_some_and(|m| !crate::runtime::valid_model_id(m))
    {
        return Err(session::Error::Conflict("invalid model"));
    }
    if body
        .reasoning
        .as_deref()
        .is_some_and(|r| r.is_empty() || r.len() > 64 || !r.bytes().all(|b| b.is_ascii_lowercase()))
    {
        return Err(session::Error::Conflict("invalid reasoning effort"));
    }
    if body
        .system_prompt
        .as_ref()
        .is_some_and(|p| p.trim().is_empty() || p.len() > 32768 || p.contains('\0'))
    {
        return Err(session::Error::Conflict("invalid system prompt"));
    }
    if let Some(model) = body.model.take() {
        let follow = body.follow_model == Some(true);
        let reasoning = body.reasoning.as_deref();
        body.model = Some(
            manager
                .followed(body.harness, model, follow, reasoning)
                .await,
        );
    }
    if let Some(from) = body.continue_from {
        if body.fork.is_some()
            || body.parent_session.is_some()
            || body.prompt.is_some()
            || body.title.is_some()
            || body.command_guard_enabled.is_some()
            || body.strip_ai_co_authors.is_some()
            || body.codex_context_window.is_some()
            || body.system_prompt.is_some()
            || body.parent_thread.is_some()
        {
            return Err(session::Error::Conflict(
                "a continued session keeps the settings it continues",
            ));
        }
        // Its own task: an app that gives up mid-switch (a timeout, a closed laptop) drops this request, and a switch
        // cut off there would leave the old session refusing messages until Core's next start.
        let (switching, request) = (manager.clone(), body.request_id);
        let agent = (body.harness, body.model, body.reasoning, body.provider);
        let place = (body.workspace, body.workspace_name);
        let ids = (body.thread_id, body.project_id);
        let omit_last_reply = body.omit_last_reply == Some(true);
        let (id, receipt, pending) = tokio::spawn(async move {
            switching
                .continue_session(request, from, agent, place, ids, omit_last_reply)
                .await
        })
        .await
        .map_err(|_| session::Error::Conflict("the switch stopped unexpectedly; try it again"))??;
        let (status, Json(mut answer)) = accepted(&manager, &id, receipt);
        answer["pending"] = json!(pending);
        return Ok((status, Json(answer)));
    }
    if let Some(fork) = body.fork {
        let disallowed_shared = body.parent_session.is_some()
            || body.prompt.is_some()
            || body.title.is_some()
            || body.workspace.is_some()
            || body.workspace_name.is_some()
            || body.command_guard_enabled.is_some()
            || body.strip_ai_co_authors.is_some()
            || body.codex_context_window.is_some()
            || body.system_prompt.is_some()
            || body.parent_thread.is_some();
        let disallowed_copy = !fork.fresh
            && (body.model.is_some()
                || body.reasoning.is_some()
                || body.provider.is_some()
                || body.thread_id.is_some()
                || body.project_id.is_some());
        if disallowed_shared || disallowed_copy {
            return Err(session::Error::Conflict(if fork.fresh {
                "a fresh side chat inherits its source's folder and settings"
            } else {
                "a side chat takes only harness and fork"
            }));
        }
        let (id, receipt) = manager
            .fork(
                body.request_id,
                body.harness,
                fork,
                session::ForkOptions {
                    model: body.model,
                    reasoning: body.reasoning,
                    provider: body.provider,
                    thread_id: body.thread_id,
                    project_id: body.project_id,
                },
            )
            .await?;
        return Ok(accepted(&manager, &id, receipt));
    }
    if let Some(parent) = body.parent_session {
        let prompt = body
            .prompt
            .filter(|p| !p.trim().is_empty() && p.len() <= session::MAX_PROMPT);
        let title = body.title.map(|t| t.trim().to_owned());
        if body.workspace.is_some()
            || body.workspace_name.is_some()
            || body.provider.is_some()
            || body.command_guard_enabled.is_some()
            || body.strip_ai_co_authors.is_some()
            || body.codex_context_window.is_some()
            || body.system_prompt.is_some()
            || body.parent_thread.is_some()
            || body.thread_id.is_some()
            || body.project_id.is_some()
            || title.as_ref().is_some_and(|t| {
                t.is_empty() || t.chars().count() > 200 || t.chars().any(char::is_control)
            })
        {
            return Err(session::Error::Conflict(
                "a child takes only harness, model, reasoning, title and prompt",
            ));
        }
        let prompt = prompt.ok_or(session::Error::Conflict(
            "prompt must contain 1-262144 bytes of text",
        ))?;
        let spawn = session::Spawn {
            harness: body.harness,
            model: body.model,
            reasoning: body.reasoning,
            title,
            prompt,
            service_tier: None,
            pin: false,
        };
        let (id, receipt) = manager
            .spawn_child(&parent, &body.request_id, spawn)
            .await?;
        return Ok(accepted(&manager, &id, receipt));
    }
    if body.prompt.is_some() || body.title.is_some() {
        return Err(session::Error::Conflict(
            "prompt and title require parent_session",
        ));
    }
    if body
        .codex_context_window
        .is_some_and(|w| !(100_000..=872_000).contains(&w))
    {
        return Err(session::Error::Conflict(
            "codex_context_window must be between 100000 and 872000",
        ));
    }
    let (id, receipt) = manager
        .start(
            body.request_id,
            body.harness,
            body.model,
            body.reasoning,
            (body.workspace, body.workspace_name),
            (
                body.provider,
                body.command_guard_enabled,
                body.strip_ai_co_authors,
                body.codex_context_window,
                body.system_prompt,
                body.parent_thread,
                (body.thread_id, body.project_id),
            ),
        )
        .await?;
    Ok(accepted(&manager, &id, receipt))
}

fn accepted(manager: &Manager, id: &str, receipt: session::Receipt) -> (StatusCode, Json<Value>) {
    (
        StatusCode::ACCEPTED,
        Json(json!({"session_id":id,"receipt":receipt,"saving":manager.saving()})),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Close {
    request_id: String,
    /// Teleport to Local's freeze: the close happens only while it still holds (#237).
    freeze: Option<String>,
}

async fn close(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<Close>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    if body
        .freeze
        .as_ref()
        .is_some_and(|request| !manager.holds(&id, request))
    {
        return Err(session::Error::Conflict(
            "the move to the computer timed out, and this thread may have changed since; it stays in Cloud",
        ));
    }
    let receipt = manager.command(&id, body.request_id, "close", json!({}))?;
    Ok(accepted(&manager, &id, receipt))
}

async fn status(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    Ok(Json(
        json!({"session":manager.session(&id).await?,"saving":manager.saving()}),
    ))
}
/// One request's state and whether its thread is archived, without the session's growing history.
/// Cloud automations (ADR 0212) read it before each run: wait, count a failure, or stop.
async fn request_status(
    State(manager): State<Arc<Manager>>,
    Path((id, request)): Path<(String, String)>,
) -> Result<Json<Value>> {
    key(&request)?;
    let session = manager.session(&id).await?;
    let receipt = session.receipts.get(&request);
    // A queued prompt the user cancelled keeps its `accepted` receipt; it will never run.
    let cancelled = !session.queue.contains(&request)
        && session.receipts.values().any(|r| {
            r.command == "cancel"
                && matches!(r.state.as_str(), "accepted" | "completed")
                && r.input["target_request_id"] == request.as_str()
        });
    Ok(Json(json!({
        "archived": session.archived,
        "state": receipt.map(|r| if cancelled && r.state == "accepted" { "cancelled" } else { r.state.as_str() }),
        "error": receipt.and_then(|r| r.error.as_ref()),
        // A guarded loop run refused before it started never ran: its text, so the website can send it again.
        "refused_text": receipt
            .filter(|r| r.error.as_deref() == Some(session::PLAN_ONLY_REFUSED))
            .map(|r| &r.input["text"]),
    })))
}
/// The session's settings and its first start, without its growing history: the full session keeps every prompt, and
/// long threads passed the website's read limit (2026-10-26). Same shape as `status`, so the website reads either.
async fn session_settings(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    let s = manager.session(&id).await?;
    let start = s.receipts.iter().find(|(_, r)| r.command == "start");
    let receipts: serde_json::Map<String, Value> = start
        .map(|(key, r)| (key.clone(), json!({"command":r.command,"input":r.input})))
        .into_iter()
        .collect();
    Ok(Json(json!({"session":{
        "harness":s.harness,"reasoning":s.reasoning,"provider":s.provider,"archived":s.archived,
        "workspace":s.workspace,"receipts":receipts,"auto_compact_window":s.auto_compact_window,
    }})))
}
async fn recovery(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    let session = manager.session(&id).await?;
    Ok(Json(manager.recovery_check(&session)))
}
async fn session_workspace(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
) -> Result<Json<Value>> {
    let session = manager.session(&id).await?;
    let workspace = session.workspace.ok_or(session::Error::NotFound)?;
    Ok(Json(manager.workspaces.checkout(&workspace).await?))
}

fn prompt_input(
    text: String,
    content: Option<Value>,
    attachments: Option<Value>,
    reasoning: Option<String>,
    service_tier: Option<String>,
) -> Result<Value> {
    let has_attachments = attachments
        .as_ref()
        .and_then(Value::as_array)
        .is_some_and(|items| !items.is_empty());
    if (text.trim().is_empty() && !has_attachments) || text.len() > session::MAX_PROMPT {
        return Err(session::Error::Conflict(
            "prompt must contain 1-262144 bytes of text",
        ));
    }
    let mut input = json!({"text": text});
    if let Some(content) = content {
        input["content"] = content;
    }
    if let Some(attachments) = attachments {
        input["attachments"] = attachments;
    }
    if let Some(reasoning) = reasoning {
        input["reasoning"] = json!(reasoning);
    }
    if let Some(service_tier) = service_tier {
        input["service_tier"] = json!(service_tier);
    }
    Ok(input)
}

async fn prompt(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Prompt>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    manager.mac.note_using(&headers, &manager.previews);
    let mut input = prompt_input(
        body.text,
        body.content,
        body.attachments,
        body.reasoning.clone(),
        body.service_tier.clone(),
    )?;
    if body.hard_queue {
        input["hard_queue"] = json!(true);
    }
    if let Some(plan_only) = body.plan_only {
        input["plan_only"] = json!(plan_only);
    }
    if let Some(window) = body.auto_compact_window.filter(|&w| w == 0 || w >= 100_000) {
        input["auto_compact_window"] = json!(window);
    }
    // A tell another thread sent through the app (a header, as older Cores refuse unknown body fields): when Core took
    // it, so a turn it waits long for says so (prompt::with_sent_time). A user's own prompt has none.
    if headers
        .get("x-cloudroom-sender")
        .is_some_and(|v| !v.is_empty())
    {
        input["sent"] = json!(crate::observability::now_ms());
    }
    marks(&headers, &mut input);
    // An accepted retry must not depend on the model catalog still being available.
    if !manager.known_request(&id, &body.request_id) {
        manager.check_plan_only(&id, &input).await?;
        if body.reasoning.as_deref().is_some_and(|level| {
            level.is_empty() || level.len() > 64 || !level.bytes().all(|b| b.is_ascii_lowercase())
        }) {
            return Err(session::Error::Conflict("invalid reasoning effort"));
        }
        manager
            .check_prompt_reasoning(&id, body.reasoning.as_deref())
            .await?;
        manager.check_prompt_service_tier(&id, body.service_tier.as_deref())?;
    }
    let receipt = manager
        .command(&id, body.request_id, "prompt", input)
        .map_err(|error| preserve_start_failure(&manager, &id, error))?;
    Ok(accepted(&manager, &id, receipt))
}

/// The marks on a thread's first message (#5005): `person`, the app's on one the user typed in a thread they made,
/// such as a fork, whose request ID stays `first_<thread>`; `unattended`, the website's or app's on a child, launch or
/// fork an unattended loop's agent asked for (thread.rs). Headers, as older Cores refuse unknown body fields. Only token
/// holders reach these routes.
fn marks(headers: &HeaderMap, input: &mut Value) {
    for mark in ["person", "unattended"] {
        if headers
            .get(format!("x-cloudroom-{mark}"))
            .is_some_and(|v| v == "1")
        {
            input[mark] = json!(true);
        }
    }
}

fn preserve_start_failure(manager: &Manager, id: &str, error: session::Error) -> session::Error {
    match (&error, manager.failed_start_reason(id)) {
        (session::Error::Conflict(session::GONE), Some(why))
            if why == crate::runtime::antigravity::SIGN_IN =>
        {
            session::Error::Conflict(crate::runtime::antigravity::SIGN_IN)
        }
        (session::Error::Conflict(session::GONE), Some(why)) => session::Error::NeverStarted(why),
        _ => error,
    }
}

async fn edit(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<Edit>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    key(&body.target_request_id)?;
    let mut input = prompt_input(
        body.text,
        body.content,
        body.attachments,
        body.reasoning.clone(),
        body.service_tier.clone(),
    )?;
    input["target_request_id"] = json!(body.target_request_id);
    input["expected_revision"] = json!(body.expected_revision);
    if !manager.known_request(&id, &body.request_id) {
        manager
            .check_prompt_reasoning(&id, body.reasoning.as_deref())
            .await?;
        manager.check_prompt_service_tier(&id, body.service_tier.as_deref())?;
    }
    let receipt = manager.command(&id, body.request_id, "edit", input)?;
    Ok(accepted(&manager, &id, receipt))
}

async fn cancel(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<Target>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    key(&body.target_request_id)?;
    let receipt = manager.command(
        &id,
        body.request_id,
        "cancel",
        json!({"target_request_id":body.target_request_id}),
    )?;
    Ok(accepted(&manager, &id, receipt))
}

async fn reorder(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<Reorder>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    for target in &body.order {
        key(target)?;
    }
    let receipt = manager.command(&id, body.request_id, "reorder", json!({"order":body.order}))?;
    Ok(accepted(&manager, &id, receipt))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Model {
    request_id: String,
    #[serde(default)]
    idle_only: bool,
    model: Option<String>,
    reasoning: Option<String>,
    service_tier: Option<String>,
}

/// The user's model pick (`set_model`), or an effort or speed alone (`set_effort`, `service_tier`): the session runs it
/// from its next turn, whoever sends it.
async fn model(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<Model>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    if body.reasoning.as_deref().is_some_and(|level| {
        level.is_empty() || level.len() > 64 || !level.bytes().all(|b| b.is_ascii_lowercase())
    }) {
        return Err(session::Error::Conflict("invalid reasoning effort"));
    }
    manager.check_prompt_service_tier(&id, body.service_tier.as_deref())?;
    let speed_only =
        body.service_tier.is_some() && body.model.is_none() && body.reasoning.is_none();
    let reasoning = if speed_only || manager.known_request(&id, &body.request_id) {
        body.reasoning
    } else {
        Some(
            manager
                .check_model_switch(&id, body.model.as_deref(), body.reasoning.as_deref())
                .await?,
        )
    };
    // An effort alone is saved with the session's model, so an older Core that reads it back keeps that model.
    let model = match body.model {
        Some(model) => Some(model),
        None => manager.session(&id).await?.model,
    };
    let mut input = json!({"model":model,"reasoning":reasoning});
    if let Some(tier) = body.service_tier {
        input["service_tier"] = json!(tier);
    }
    if body.idle_only {
        input["idle_only"] = json!(true);
    }
    let receipt = manager.command(&id, body.request_id, "model", input)?;
    Ok(accepted(&manager, &id, receipt))
}

async fn steer(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<Steer>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    key(&body.target_request_id)?;
    if body.text.trim().is_empty() || body.text.len() > session::MAX_PROMPT {
        return Err(session::Error::Conflict(
            "prompt must contain 1-262144 bytes of text",
        ));
    }
    let mut input = json!({"target_request_id":body.target_request_id,"text":body.text});
    if body.interrupt {
        input["interrupt"] = json!(true);
    }
    let receipt = manager
        .command(&id, body.request_id, "steer", input)
        .map_err(|error| preserve_start_failure(&manager, &id, error))?;
    Ok(accepted(&manager, &id, receipt))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Goal {
    request_id: String,
    status: Option<String>,
    objective: Option<String>,
    #[serde(default)]
    clear: bool,
}

/// The user's goal control: pause, resume, replace the objective, or clear.
async fn goal(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<Goal>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    if body
        .status
        .as_deref()
        .is_some_and(|status| !matches!(status, "active" | "paused"))
        || body
            .objective
            .as_ref()
            .is_some_and(|text| text.trim().is_empty() || text.len() > 4000)
        || (body.clear == (body.status.is_some() || body.objective.is_some()))
    {
        return Err(session::Error::Conflict(
            "goal needs clear, or an active/paused status and/or an objective of 1-4000 bytes",
        ));
    }
    let input = json!({"status":body.status,"objective":body.objective,"clear":body.clear});
    let receipt = manager.command(&id, body.request_id, "goal", input)?;
    Ok(accepted(&manager, &id, receipt))
}

async fn compact(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<Compact>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    if body
        .then
        .as_ref()
        .is_some_and(|text| text.len() > session::MAX_PROMPT)
    {
        return Err(session::Error::Conflict(
            "then must be at most 262144 bytes",
        ));
    }
    let receipt = manager.compact_then(&id, body.request_id, body.then.as_deref())?;
    Ok(accepted(&manager, &id, receipt))
}

async fn clear(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<RequestId>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    let receipt = manager.command(&id, body.request_id, "clear", json!({}))?;
    Ok(accepted(&manager, &id, receipt))
}

async fn rewind(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Rewind>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    let mut input = json!({});
    marks(&headers, &mut input);
    if let Some(before) = body.before {
        input["before"] = json!(before);
    }
    if let Some(last_turn_id) = body.last_turn_id {
        input["last_turn_id"] = json!(last_turn_id);
    }
    if body.fork {
        input["fork"] = json!(true);
    }
    if let Some(prompt) = body.replacement {
        key(&prompt.request_id)?;
        let mut payload = prompt_input(
            prompt.text,
            prompt.content,
            prompt.attachments,
            prompt.reasoning.clone(),
            prompt.service_tier.clone(),
        )?;
        if let Some(window) = prompt
            .auto_compact_window
            .filter(|&w| w == 0 || w >= 100_000)
        {
            payload["auto_compact_window"] = json!(window);
        }
        if !manager.known_request(&id, &body.request_id) {
            manager
                .check_prompt_reasoning(&id, prompt.reasoning.as_deref())
                .await?;
            manager.check_prompt_service_tier(&id, prompt.service_tier.as_deref())?;
        }
        input["replacement"] = json!({"request_id":prompt.request_id,"input":payload});
    }
    let receipt = manager.command(&id, body.request_id, "rewind", input)?;
    Ok(accepted(&manager, &id, receipt))
}

async fn attach(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Query(query): Query<AttachQuery>,
    body: Body,
) -> Result<impl IntoResponse> {
    key(&query.request_id)?;
    // A part is read before any reply, so a retried last part gets its receipt instead of a reset connection.
    let (body, part) = match query.total {
        Some(_) => (
            Body::empty(),
            Some(
                axum::body::to_bytes(body, PART_BYTES)
                    .await
                    .map_err(|_| session::Error::Conflict("upload part exceeds 8 MiB"))?,
            ),
        ),
        None => (body, None),
    };
    if let Some(receipt) = manager.receipt(&id, &query.request_id) {
        if receipt.command != "attach" {
            return Err(session::Error::Conflict(
                "request_id already has different content",
            ));
        }
        return Ok(accepted(&manager, &id, receipt));
    }
    let session = manager.session(&id).await?;
    let workspace = session
        .workspace
        .ok_or(session::Error::Conflict("invalid workspace"))?;
    if workspace.id != "legacy" && manager.workspaces.get(&workspace.id)?.is_none() {
        return Err(session::Error::Conflict("workspace mapping unavailable"));
    }
    if !manager.recording_available() {
        return Err(session::Error::Storage(
            "session journal is not writable".into(),
        ));
    }
    // A stopping Core (sleep, move) is not a full disk: the app wakes the sandbox and retries.
    if manager.is_stopping() {
        return Err(session::Error::Conflict("service is stopping"));
    }
    if manager.storage.blocks() {
        return Err(session::Error::Conflict(
            "storage unsafe; uploads are blocked",
        ));
    }
    let key = format!("{id}/{}", query.request_id);
    let body = match (query.offset, query.total, part) {
        (None, None, _) => body,
        (Some(offset), Some(total), Some(part)) => {
            let limit = if query.kind == "image" {
                10 << 20
            } else {
                100 << 20
            };
            if total > limit {
                return Err(session::Error::Conflict(if query.kind == "image" {
                    "image exceeds the 10 MiB limit"
                } else {
                    "file exceeds the 100 MiB limit"
                }));
            }
            match attach_part(&key, offset, total, &part).map_err(session::Error::Conflict)? {
                (_, Some(whole)) => Body::from(whole),
                (received, None) => {
                    return Ok((StatusCode::ACCEPTED, Json(json!({ "received": received }))));
                }
            }
        }
        _ => {
            return Err(session::Error::Conflict(
                "offset and total must be sent together",
            ));
        }
    };
    let written = manager
        .workspaces
        .attach(
            &workspace,
            &query.request_id,
            &query.name,
            &query.kind,
            body,
            &manager.storage,
        )
        .await
        .map_err(|error| {
            eprintln!(
                "attachment upload failed: session={id} request={} kind={:?} errno={:?}: {error}",
                query.request_id,
                error.kind(),
                error.raw_os_error()
            );
            attachment_error(error.kind(), &query.kind)
        })?;
    let receipt = manager.command(&id, query.request_id, "attach", written)?;
    PARTS.lock().unwrap().remove(&key);
    Ok(accepted(&manager, &id, receipt))
}

fn attachment_error(kind: std::io::ErrorKind, media: &str) -> session::Error {
    session::Error::Conflict(match kind {
        // A 503 would retry a queued "Send now" steer without cancelling the original message.
        std::io::ErrorKind::TimedOut => "Attachment upload timed out. Try again in a moment",
        std::io::ErrorKind::WouldBlock => "storage unsafe; uploads are blocked",
        std::io::ErrorKind::PermissionDenied => "Cloud folder permission denied",
        std::io::ErrorKind::FileTooLarge if media == "image" => "image exceeds the 10 MiB limit",
        std::io::ErrorKind::FileTooLarge => "file exceeds the 100 MiB limit",
        _ => "attachment upload failed",
    })
}

/// Attachments arriving in parts, by session and request: (total size, bytes so far, last part). Some sandbox
/// proxies drop requests over about 8 MB, so clients send large files in 4 MiB parts. Unfinished uploads expire.
type Partial = (usize, Vec<u8>, Instant);
static PARTS: LazyLock<Mutex<HashMap<String, Partial>>> = LazyLock::new(Default::default);
const PART_BYTES: usize = 8 << 20;

/// Adds one part; returns the bytes received and, once complete, the whole file. The partial stays until its
/// receipt is recorded, so a retried last part can save it again.
fn attach_part(
    key: &str,
    offset: usize,
    total: usize,
    part: &[u8],
) -> std::result::Result<(usize, Option<Vec<u8>>), &'static str> {
    let mut parts = PARTS.lock().unwrap();
    parts.retain(|_, (_, _, at)| at.elapsed() < Duration::from_secs(600));
    if offset == 0 && !parts.contains_key(key) {
        if parts.len() >= 8 {
            return Err("too many uploads in progress; try again");
        }
        parts.insert(key.to_owned(), (total, Vec::new(), Instant::now()));
    }
    let (size, bytes, at) = parts.get_mut(key).ok_or("upload part out of order")?;
    if *size != total {
        return Err("upload size changed");
    }
    append_part(bytes, offset, part, total)?;
    *at = Instant::now();
    Ok((bytes.len(), (bytes.len() == total).then(|| bytes.clone())))
}

/// Appends one part of an upload that arrives in pieces. A repeated part is ignored, so retrying after a lost
/// response is safe; a gap or overflow is refused.
pub(crate) fn append_part(
    buffer: &mut Vec<u8>,
    offset: usize,
    part: &[u8],
    total: usize,
) -> std::result::Result<(), &'static str> {
    let end = offset
        .checked_add(part.len())
        .filter(|end| *end <= total)
        .ok_or("upload part exceeds the upload size")?;
    if offset == buffer.len() {
        buffer.extend_from_slice(part);
    } else if end > buffer.len() {
        return Err("upload part out of order");
    }
    Ok(())
}
async fn interrupt(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Json(body): Json<Interrupt>,
) -> Result<impl IntoResponse> {
    key(&body.request_id)?;
    key(&body.target_request_id)?;
    let receipt = manager.command(
        &id,
        body.request_id,
        "interrupt",
        json!({"target_request_id":body.target_request_id}),
    )?;
    Ok(accepted(&manager, &id, receipt))
}
async fn events(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Query(query): Query<Cursor>,
) -> Result<Json<Value>> {
    cursor(query.after)?;
    manager.session(&id).await?;
    Ok(Json(
        json!({"events":manager.records(&id,query.after).await?,"saving":manager.saving()}),
    ))
}
async fn stream(
    State(manager): State<Arc<Manager>>,
    Path(id): Path<String>,
    Query(query): Query<Cursor>,
    headers: HeaderMap,
) -> Result<impl IntoResponse> {
    let mut after = match headers.get("last-event-id") {
        Some(header) => header
            .to_str()
            .ok()
            .and_then(|h| h.parse().ok())
            .ok_or(session::Error::Conflict("invalid Last-Event-ID"))?,
        None => query.after,
    };
    cursor(after)?;
    let mut changed = manager.subscribe();
    let session = manager.session(&id).await?;
    if after > session.last_sequence {
        return Err(session::Error::Conflict("cursor exceeds session history"));
    }
    // Readers that never show forms (the phone proxy, history replays) say so, so they don't count as showing one (#915).
    let forms = !headers.contains_key("x-cloudroom-no-forms");
    let (sender, receiver) = tokio::sync::mpsc::channel(32);
    let shown = manager.clone();
    let open = forms.then(|| crate::secrets::Stream::open(manager.clone(), id.clone()));
    // Newer apps also show the computer-pick (#232) and thread Mac-access approval cards.
    let picks = forms
        .then(|| crate::mac::PickStream::open(manager.clone(), id.clone(), &headers))
        .flatten();
    let shows_picks = picks
        .as_ref()
        .is_some_and(crate::mac::PickStream::shows_picks);
    let shows_mac_ask = picks
        .as_ref()
        .is_some_and(crate::mac::PickStream::shows_mac_ask);
    let shows_unlock_ask = picks
        .as_ref()
        .is_some_and(crate::mac::PickStream::shows_unlock_ask);
    tokio::spawn(async move {
        loop {
            if manager.is_stopping() {
                return;
            }
            match manager.records(&id, after).await {
                Ok(records) if !records.is_empty() => {
                    for record in records {
                        let sequence = record.sequence;
                        let card_kind = if forms && record.kind == "secret_request" {
                            Some(0u8)
                        } else if shows_picks && record.kind == "computer_pick" {
                            Some(1u8)
                        } else if (shows_mac_ask && record.kind == "mac_access_request")
                            || (shows_unlock_ask && record.kind == "access_unlock_request")
                        {
                            Some(2u8)
                        } else {
                            None
                        };
                        let secret = card_kind.and_then(|kind| {
                            record.data["id"].as_str().map(|id| (kind, id.to_owned()))
                        });
                        let event = Event::default()
                            .id(sequence.to_string())
                            .event("record")
                            .data(serde_json::to_string(&record).expect("record serialization"));
                        tokio::select! {
                            result = sender.send((event, secret)) => if result.is_err() { return; },
                            _ = changed.wait_for(|_| manager.is_stopping()) => return,
                        }
                        after = sequence;
                    }
                }
                Ok(_) => tokio::select! {
                    _=sender.closed()=>return,
                    result=changed.changed()=>if result.is_err(){return;},
                },
                Err(_) => return,
            }
        }
    });
    // A secret request, computer pick, or Mac-access card counts as sent once the connection takes its record.
    let events =
        ReceiverStream::new(receiver).map(move |(event, secret): (Event, Option<(u8, String)>)| {
            let _ = (&open, &picks); // Counted as open until the connection drops this stream.
            match secret {
                Some((0, id)) => shown.secrets.sent(&id),
                Some((1, id)) => shown.mac.pick.sent(&id),
                Some((2, id)) => shown.mac.pick.ask_sent(&id),
                _ => {}
            }
            Ok::<_, Infallible>(event)
        });
    Ok(Sse::new(events).keep_alive(KeepAlive::default()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn attachment_timeout_advises_retry_and_keeps_the_conflict_status() {
        use std::io::ErrorKind;
        for (kind, code) in [
            (ErrorKind::TimedOut, "request_rejected"),
            (ErrorKind::Other, "invalid_attachment"),
        ] {
            let response = attachment_error(kind, "image").into_response();
            assert_eq!(response.status(), 409);
            let bytes = axum::body::to_bytes(response.into_body(), 1024)
                .await
                .unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["code"], code);
            if kind == ErrorKind::TimedOut {
                assert_eq!(
                    body["error"],
                    "Attachment upload timed out. Try again in a moment"
                );
            }
        }
    }

    fn sign_data_token(secret: &str, exp: u64, scope: &str) -> String {
        let payload = format!("crdp.{exp}.{scope}");
        let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, secret.as_bytes());
        let sig = ring::hmac::sign(&key, payload.as_bytes());
        let hex: String = sig.as_ref().iter().map(|b| format!("{b:02x}")).collect();
        format!("{payload}.{hex}")
    }

    #[test]
    fn data_plane_token_enforces_expiry_signature_and_route_scope() {
        let secret = "deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567";
        let now = 1_700_000_000;
        let with_sess = sign_data_token(secret, now + 3600, "cr_sess1");
        let bare = sign_data_token(secret, now + 3600, "-");
        let expired = sign_data_token(secret, now - 1, "cr_sess1");
        let wrong_secret = sign_data_token("other-secret", now + 3600, "cr_sess1");

        // Allowed data-plane routes.
        assert!(valid_data_token(
            &with_sess,
            secret,
            &Method::POST,
            "/v1/exec",
            now
        ));
        assert!(valid_data_token(
            &with_sess,
            secret,
            &Method::GET,
            "/v1/files",
            now
        ));
        assert!(valid_data_token(
            &with_sess,
            secret,
            &Method::PUT,
            "/v1/files",
            now
        ));
        assert!(valid_data_token(
            &with_sess,
            secret,
            &Method::GET,
            "/v1/sessions/cr_sess1/stream",
            now
        ));
        assert!(valid_data_token(
            &bare,
            secret,
            &Method::POST,
            "/v1/exec",
            now
        ));

        // Rejected: bare token on stream, mismatched session ID, expired, wrong key, admin routes.
        assert!(!valid_data_token(
            &bare,
            secret,
            &Method::GET,
            "/v1/sessions/cr_sess1/stream",
            now
        ));
        assert!(!valid_data_token(
            &with_sess,
            secret,
            &Method::GET,
            "/v1/sessions/cr_other/stream",
            now
        ));
        assert!(!valid_data_token(
            &expired,
            secret,
            &Method::POST,
            "/v1/exec",
            now
        ));
        assert!(!valid_data_token(
            &wrong_secret,
            secret,
            &Method::POST,
            "/v1/exec",
            now
        ));
        assert!(!valid_data_token(
            &with_sess,
            secret,
            &Method::POST,
            "/v1/drain",
            now
        ));
        assert!(!valid_data_token(
            &with_sess,
            secret,
            &Method::POST,
            "/v1/sessions",
            now
        ));
        assert!(!valid_data_token(
            &with_sess,
            secret,
            &Method::GET,
            "/v1/dashboard",
            now
        ));
        assert!(!valid_data_token(
            &with_sess,
            secret,
            &Method::GET,
            "/v1/sync",
            now
        ));
        assert!(!valid_data_token(
            secret,
            secret,
            &Method::POST,
            "/v1/exec",
            now
        ));
    }
}
