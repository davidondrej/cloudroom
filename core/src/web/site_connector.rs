//! Project-bound, read-only site status for Streamable HTTP MCP clients.
use super::{APEX, APEX_ORIGIN, Site, admin_store, host};
use crate::site_release::{SiteGrant, SiteStore};
use axum::{
    Json, Router,
    extract::Request,
    extract::{DefaultBodyLimit, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::post,
};
use ring::{
    digest,
    rand::{SecureRandom, SystemRandom},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    env,
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, Read},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};

const TOOL: &str = "bapx_site_status";
const PREFIX: &str = "bapx_mcp_";
const VERSIONS: [&str; 3] = ["2025-11-25", "2025-06-18", "2025-03-26"];
const MAX_GRANT: u64 = 4096;
const GRANT_TTL: u64 = 24 * 60 * 60;
const USAGE: &str = "Usage: bapx-core site-connector issue CLIENT SLUG ACCOUNT BUSINESS PROJECT | revoke CONNECTION_ID";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Connection {
    client: String,
    slug: String,
    account: String,
    business: String,
    project: String,
    expires: u64,
}

impl Connection {
    fn site(&self) -> SiteGrant<'_> {
        SiteGrant {
            slug: &self.slug,
            account: &self.account,
            business: &self.business,
            project: &self.project,
        }
    }
}

fn now() -> io::Result<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|v| v.as_secs())
        .map_err(io::Error::other)
}

fn valid_id(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

fn connection_id(token: &str) -> Option<String> {
    valid_id(token.strip_prefix(PREFIX)?).then(|| {
        digest::digest(&digest::SHA256, token.as_bytes())
            .as_ref()
            .iter()
            .map(|c| format!("{c:02x}"))
            .collect()
    })
}

fn bearer_id(headers: &HeaderMap) -> Option<String> {
    let mut values = headers.get_all(header::AUTHORIZATION).iter();
    let (scheme, token) = values.next()?.to_str().ok()?.split_once(' ')?;
    if values.next().is_some() || !scheme.eq_ignore_ascii_case("Bearer") {
        return None;
    }
    connection_id(token.trim_start_matches(' '))
}

fn directory(data: &Path, create: bool) -> io::Result<PathBuf> {
    let dir = data.join("site-connectors");
    if create {
        match DirBuilder::new().mode(0o700).create(&dir) {
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            result => result?,
        }
    }
    let metadata = fs::symlink_metadata(&dir)?;
    // SAFETY: geteuid takes no arguments or pointers.
    if !metadata.is_dir()
        || metadata.uid() != unsafe { libc::geteuid() }
        || metadata.mode() & 0o077 != 0
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "invalid connector directory",
        ));
    }
    Ok(dir)
}

pub fn cli(args: &[String]) -> io::Result<()> {
    if matches!(args, [v] if v == "--help") {
        println!("{USAGE}");
        return Ok(());
    }
    let data = env::var_os("BAPX_WEB_DATA")
        .ok_or_else(|| io::Error::other("BAPX_WEB_DATA is required"))?;
    match args {
        [action, id] if action == "revoke" && valid_id(id) => {
            let dir = directory(data.as_ref(), false)?;
            fs::remove_file(dir.join(id))?;
            File::open(dir)?.sync_all()
        }
        [action, client, slug, account, business, project]
            if action == "issue"
                && !client.is_empty()
                && client.len() <= 64
                && client
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-') =>
        {
            let root = env::var_os("BAPX_SITE_RELEASE_ROOT")
                .ok_or_else(|| io::Error::other("BAPX_SITE_RELEASE_ROOT is required"))?;
            let connection = Connection {
                client: client.clone(),
                slug: slug.clone(),
                account: account.clone(),
                business: business.clone(),
                project: project.clone(),
                expires: now()? + GRANT_TTL,
            };
            SiteStore::open(root.as_ref())?.confirmed_revision(&connection.site())?;
            let mut bytes = [0u8; 32];
            SystemRandom::new()
                .fill(&mut bytes)
                .map_err(|_| io::Error::other("cannot generate connector credential"))?;
            let token = format!(
                "{PREFIX}{}",
                bytes.iter().map(|v| format!("{v:02x}")).collect::<String>()
            );
            let id = connection_id(&token).expect("generated 32 random bytes");
            let dir = directory(data.as_ref(), true)?;
            admin_store::write_json(&dir.join(&id), &connection)?;
            println!(
                "{}",
                json!({"connectionId":id,"accessToken":token,"expiresAt":connection.expires})
            );
            Ok(())
        }
        _ => Err(io::Error::new(io::ErrorKind::InvalidInput, USAGE)),
    }
}

fn read_grant(data: &Path, id: &str) -> io::Result<Option<Connection>> {
    let dir = match directory(data, false) {
        Ok(dir) => dir,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            // A healthy data volume starts without a grant directory.
            fs::metadata(data)?;
            return Ok(None);
        }
        Err(error) => return Err(error),
    };
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(dir.join(id))
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) if error.raw_os_error() == Some(libc::ELOOP) => return Ok(None),
        Err(error) => return Err(error),
    };
    let m = file.metadata()?;
    // SAFETY: geteuid takes no arguments or pointers.
    if !m.is_file()
        || m.uid() != unsafe { libc::geteuid() }
        || m.nlink() != 1
        || m.mode() & 0o077 != 0
        || m.len() > MAX_GRANT
    {
        return Ok(None);
    }
    let mut bytes = Vec::new();
    file.take(MAX_GRANT + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_GRANT {
        return Ok(None);
    }
    let Ok(grant) = serde_json::from_slice::<Connection>(&bytes) else {
        return Ok(None);
    };
    Ok((grant.expires > now()?).then_some(grant))
}

pub(super) fn routes() -> Router<Arc<Site>> {
    Router::new()
        .route("/mcp", post(request))
        .route_layer(middleware::from_fn(validate_route))
        .layer(DefaultBodyLimit::max(16 * 1024))
}

async fn validate_route(request: Request, next: Next) -> Response {
    let headers = request.headers();
    let mut response = if host(headers).as_deref() != Some(APEX) {
        StatusCode::NOT_FOUND.into_response()
    } else if headers
        .get_all(header::ORIGIN)
        .iter()
        .any(|v| v.as_bytes() != APEX_ORIGIN.as_bytes())
    {
        StatusCode::FORBIDDEN.into_response()
    } else {
        next.run(request).await
    };
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

fn rpc_error(id: &Value, code: i32, message: &str) -> Response {
    Json(json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})).into_response()
}

fn dispatch(site: &Site, grant: &Connection, message: Value) -> Response {
    let id = &message["id"];
    let Some(method) = message["method"].as_str() else {
        return rpc_error(&Value::Null, -32600, "Invalid request");
    };
    if message["jsonrpc"] != "2.0" {
        return rpc_error(&Value::Null, -32600, "Invalid request");
    }
    if message.get("id").is_none() {
        return if method.starts_with("notifications/") {
            StatusCode::ACCEPTED.into_response()
        } else {
            rpc_error(&Value::Null, -32600, "Invalid request")
        };
    }
    if !id.is_string() && !id.is_i64() && !id.is_u64() {
        return rpc_error(&Value::Null, -32600, "Invalid request");
    }
    let params = &message["params"];
    let result = match method {
        "initialize" => {
            let Some(requested) = params["protocolVersion"].as_str() else {
                return rpc_error(id, -32602, "Missing protocol version");
            };
            let version = if VERSIONS.contains(&requested) {
                requested
            } else {
                VERSIONS[0]
            };
            json!({"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":{"name":"bapx-site-connector","version":crate::VERSION}})
        }
        "ping" => json!({}),
        "tools/list" => {
            json!({"tools":[{"name":TOOL,"description":"Read the selected publication for the site granted to this connection.","inputSchema":{"type":"object","properties":{},"additionalProperties":false},"annotations":{"readOnlyHint":true,"openWorldHint":false}}]})
        }
        "tools/call" => {
            if !params.as_object().is_some_and(|fields| {
                fields
                    .keys()
                    .all(|key| matches!(key.as_str(), "name" | "arguments" | "_meta"))
            }) || params["name"] != TOOL
                || params
                    .get("arguments")
                    .is_some_and(|v| !v.as_object().is_some_and(|o| o.is_empty()))
            {
                return rpc_error(id, -32602, "Unknown tool or invalid arguments");
            }
            let report = site
                .published
                .as_ref()
                .and_then(|p| p.connector_revision(&grant.site()).ok());
            eprintln!(
                "site connector read: client={} account={} business={} project={} allowed={}",
                grant.client,
                grant.account,
                grant.business,
                grant.project,
                report.is_some()
            );
            match report {
                Some(revision) => {
                    json!({"content":[{"type":"text","text":json!({"hostname":format!("{}.app.bapx.in",grant.slug),"revision":revision}).to_string()}]})
                }
                None => {
                    json!({"isError":true,"content":[{"type":"text","text":"Site publication unavailable for this connection."}]})
                }
            }
        }
        _ => return rpc_error(id, -32601, "Method not found"),
    };
    Json(json!({"jsonrpc":"2.0","id":id,"result":result})).into_response()
}

async fn request(
    State(site): State<Arc<Site>>,
    headers: HeaderMap,
    body: Result<Json<Value>, axum::extract::rejection::JsonRejection>,
) -> Response {
    let unauthorized = || {
        (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Bearer realm=\"bapx-site\"")],
        )
            .into_response()
    };
    let Some(id) = bearer_id(&headers) else {
        return unauthorized();
    };
    let response = tokio::task::spawn_blocking(move || {
        let Some(data) = site.inquiries.parent() else {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        };
        let grant = match read_grant(data, &id) {
            Ok(Some(grant)) => grant,
            Ok(None) => return unauthorized(),
            Err(error) => {
                eprintln!("site connector grant store unavailable: {}", error.kind());
                return StatusCode::SERVICE_UNAVAILABLE.into_response();
            }
        };
        if headers
            .get("mcp-protocol-version")
            .is_some_and(|v| !v.to_str().is_ok_and(|s| VERSIONS.contains(&s)))
        {
            return StatusCode::BAD_REQUEST.into_response();
        }
        match body {
            Ok(Json(message)) => dispatch(&site, &grant, message),
            Err(e) => e.into_response(),
        }
    })
    .await;
    response.unwrap_or_else(|_| StatusCode::SERVICE_UNAVAILABLE.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::web::{router, tests::Fixture};
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn private_connection_reads_only_its_current_published_revision() {
        let fixture = Fixture(env::temp_dir().join(format!(
            "bapx-mcp-test-{}-{}",
            std::process::id(),
            crate::observability::now_ms()
        )));
        let mut site = fixture.open();
        let releases = fixture.0.join("releases");
        let build = fixture.0.join("build");
        fs::create_dir(&releases).unwrap();
        fs::create_dir(&build).unwrap();
        fs::write(build.join("index.html"), "Published fixture").unwrap();
        let store = SiteStore::open(&releases).unwrap();
        let mut grant = Connection {
            client: "sdk-test".into(),
            account: "ada".into(),
            business: "business-a".into(),
            project: "project-a".into(),
            slug: "site-a".into(),
            expires: now().unwrap() + 600,
        };
        let revision = store.publish(&build, &grant.site()).unwrap();
        site.enable_published(&releases).unwrap();
        let auth = format!("{PREFIX}{}", "ab".repeat(32));
        let dir = directory(fixture.0.join("data").as_path(), true).unwrap();
        let key = dir.join(connection_id(&auth).unwrap());
        admin_store::write_json(&key, &grant).unwrap();

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        let server =
            tokio::spawn(async move { axum::serve(listener, router(site)).await.unwrap() });
        let client = reqwest::Client::new();
        let post = |method: &str, params: Value| {
            client
                .post(&url)
                .header("Host", APEX)
                .bearer_auth(&auth)
                .json(&json!({"jsonrpc":"2.0","id":1,"method":method,"params":params}))
        };
        let guest = client.post(&url).header("Host", APEX).send().await.unwrap();
        assert_eq!(guest.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(guest.headers()[header::CACHE_CONTROL], "no-store");
        assert_eq!(
            client
                .post(&url)
                .header("Host", "docs.bapx.in")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            post("ping", json!({}))
                .header("Origin", "https://third-party.invalid")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            post("ping", json!({}))
                .header("mcp-protocol-version", "unsupported")
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST
        );
        let header_variant = |value: String| {
            client
                .post(&url)
                .header("Host", APEX)
                .header(header::AUTHORIZATION, value)
                .json(&json!({"jsonrpc":"2.0","id":1,"method":"ping"}))
        };
        assert_eq!(
            header_variant(format!("bEaReR   {auth}"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            header_variant(format!("Basic {auth}"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            header_variant(format!("Bearer {auth}"))
                .header(header::AUTHORIZATION, format!("Bearer {auth}"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o750)).unwrap();
        let unavailable = post("ping", json!({})).send().await.unwrap();
        assert_eq!(unavailable.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(unavailable.headers()[header::CACHE_CONTROL], "no-store");
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        let call = || post("tools/call", json!({"name":TOOL,"arguments":{}}));
        let rpc = |response: reqwest::Response| async { response.json::<Value>().await.unwrap() };
        assert_eq!(
            rpc(post("initialize", json!({"protocolVersion":VERSIONS[1]}))
                .send()
                .await
                .unwrap())
            .await["result"]["protocolVersion"],
            VERSIONS[1]
        );
        let list = rpc(post("tools/list", json!({})).send().await.unwrap()).await;
        assert_eq!(list["result"]["tools"].as_array().unwrap().len(), 1);
        assert_eq!(list["result"]["tools"][0]["name"], TOOL);
        let read = || async {
            let reply = rpc(call().send().await.unwrap()).await;
            serde_json::from_str::<Value>(reply["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap()
        };
        assert_eq!(
            read().await,
            json!({"hostname":"site-a.app.bapx.in","revision":revision})
        );
        let next = store.publish(&build, &grant.site()).unwrap();
        assert_ne!(revision, next);
        assert_eq!(read().await["revision"], next);
        assert_eq!(
            rpc(post(
                "tools/call",
                json!({"name":TOOL,"arguments":{"slug":"other"}})
            )
            .send()
            .await
            .unwrap())
            .await["error"]["code"],
            -32602
        );
        let binding = releases
            .join("site-a/revisions")
            .join(&next)
            .join(".bapx-owner");
        let owner = fs::read(&binding).unwrap();
        fs::remove_file(&binding).unwrap();
        assert_eq!(
            rpc(call().send().await.unwrap()).await["result"]["isError"],
            true
        );
        fs::write(&binding, owner).unwrap();
        grant.business = "other".into();
        admin_store::write_json(&key, &grant).unwrap();
        assert_eq!(
            rpc(call().send().await.unwrap()).await["result"]["isError"],
            true
        );
        grant.business = "business-a".into();
        grant.expires = now().unwrap();
        admin_store::write_json(&key, &grant).unwrap();
        assert_eq!(
            call().send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        fs::remove_file(&key).unwrap();
        assert_eq!(
            post("tools/list", json!({})).send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        server.abort();
    }
}
