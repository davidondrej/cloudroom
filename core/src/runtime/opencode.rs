//! OpenCode over ACP (ADR 0172). Reuses the Cursor ACP protocol; OpenCode keeps its sessions in its own SQLite file.
use super::{Handle, Model, Resume, command as child_command, cursor};
use crate::config::{Config, HarnessConfig};
use serde_json::{Value, json};
use std::{io, path::Path};
use tokio::process::Command;

pub(super) const OPENCODE: cursor::Flavor = cursor::Flavor {
    harness: "opencode",
    name: "OpenCode",
    native_path: |home, _| home.join(DATABASE),
    valid_id,
    capture: false,
    notices: &[],
    replay: true,
    explain_stops: true,
    empty_turn: None,
    cumulative_text: false,
};
const DATABASE: &str = "opencode.db";
/// Cloudroom levels for OpenCode; each model offers its own subset of efforts.
pub const REASONING_LEVELS: &[&str] = &["none", "low", "medium", "high", "xhigh", "max"];

/// OpenCode's efforts for a Cloudroom level, in the order Local threads try them (provider-bridge-acp).
fn efforts(level: &str) -> Vec<&str> {
    match level {
        "low" => vec!["low", "minimal"],
        "max" => vec!["max", "xhigh"],
        _ => vec![level],
    }
}

fn invalid(message: String) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, message)
}

pub(super) fn command(config: &Config, profile: &HarnessConfig) -> io::Result<Command> {
    let mut command = base(config, profile)?;
    command.arg("acp");
    Ok(command)
}

fn base(config: &Config, profile: &HarnessConfig) -> io::Result<Command> {
    let home = config.account_home.join(".local/share/opencode");
    if profile.home.canonicalize()? != home.canonicalize()? {
        return Err(invalid(
            "OpenCode home must belong to the configured agent account".into(),
        ));
    }
    let mut command = child_command(&profile.binary, config);
    // The image pins the OpenCode version. OpenCode 2's question tool ends the turn over ACP, and
    // Cloudroom asks in plain chat (ADR 0108). OpenCode 1 and 2 both read this config.
    command.env("OPENCODE_DISABLE_AUTOUPDATE", "1");
    if let Some(inf) = super::cloudroom_inference::read(config) {
        command
            .env("OPENCODE_CONFIG_CONTENT", inf.opencode_config())
            .env(super::cloudroom_inference::ENV_KEY, &inf.token);
    } else {
        command.env(
            "OPENCODE_CONFIG_CONTENT",
            r#"{"autoupdate":false,"permission":{"question":"deny"}}"#,
        );
    }
    Ok(command)
}

/// Teleport: OpenCode resumes only sessions in its own database, so the exported session is imported
/// from the cloud folder, which also rebinds it to that folder. OpenCode 1 re-imports add only new messages.
/// `staged` is Core's own verified copy of `export`, which sits where the agent can write.
pub async fn import(
    config: &Config,
    profile: &HarnessConfig,
    export: &str,
    staged: &Path,
    cwd: &Path,
    storage: &crate::workspace::storage::Guard,
) -> io::Result<String> {
    // OpenCode 2 moved import under `session` (#2686); `--standalone` runs it on a private server that exits with it,
    // not on a background service left running. An unreadable version runs OpenCode 1's.
    let version = run(config, profile, cwd, storage, vec!["--version"])
        .await
        .unwrap_or_default()
        .0;
    let session = |action| match major(&String::from_utf8_lossy(&version)) {
        Some(2..) => vec!["session", action, "--standalone"],
        _ => vec![action],
    };
    let (_, stderr) = run(
        config,
        profile,
        cwd,
        storage,
        [session("import"), vec![export]].concat(),
    )
    .await?;
    // OpenCode 2 keeps a session it already has instead of adding its new messages. Only a copy with the same
    // messages, as a retried move leaves, counts as imported; resuming an older one would lose turns. Any doubt refuses.
    if String::from_utf8_lossy(&stderr).contains("Session already exists") {
        let same = async {
            use std::io::Read;
            let mut bytes = Vec::new();
            std::fs::File::open(staged)?
                .take(OUTPUT_LIMIT + 1)
                .read_to_end(&mut bytes)?;
            let incoming: Value = serde_json::from_slice(&bytes)?;
            let id = incoming["info"]["id"].as_str().filter(|id| valid_id(id));
            let id = id.ok_or_else(|| invalid("OpenCode export has no valid session ID".into()))?;
            let local: Value = serde_json::from_slice(
                &run(
                    config,
                    profile,
                    cwd,
                    storage,
                    [session("export"), vec![id]].concat(),
                )
                .await?
                .0,
            )?;
            Ok::<_, io::Error>(
                local["messages"].is_array() && local["messages"] == incoming["messages"],
            )
        };
        if !same.await.unwrap_or(false) {
            return Err(io::Error::other(
                "OpenCode already has an older copy of this session",
            ));
        }
    }
    Ok(profile.home.join(DATABASE).to_string_lossy().into_owned())
}

/// Bytes read from an OpenCode command's output or a staged export.
const OUTPUT_LIMIT: u64 = 64 << 20;

/// Runs OpenCode through the storage guard, as every agent command, and returns its stdout and stderr, each up to
/// `OUTPUT_LIMIT`. A non-zero exit or longer output fails.
async fn run(
    config: &Config,
    profile: &HarnessConfig,
    cwd: &Path,
    storage: &crate::workspace::storage::Guard,
    args: Vec<&str>,
) -> io::Result<(Vec<u8>, Vec<u8>)> {
    use tokio::io::AsyncReadExt;
    let mut command = base(config, profile)?;
    command
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .args(args);
    let (mut child, _workload) = storage.spawn_writer(&mut command)?;
    let (mut out, mut err) = (Vec::new(), Vec::new());
    let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
    let status = tokio::time::timeout(std::time::Duration::from_secs(60), async {
        if let (Some(stdout), Some(stderr)) = (stdout, stderr) {
            // Each pipe closes as soon as its read ends, so output past the cap can't block OpenCode until the timeout.
            async fn read(
                pipe: impl tokio::io::AsyncRead + Unpin,
                buf: &mut Vec<u8>,
            ) -> io::Result<usize> {
                pipe.take(OUTPUT_LIMIT + 1).read_to_end(buf).await
            }
            tokio::try_join!(read(stdout, &mut out), read(stderr, &mut err))?;
        }
        child.wait().await
    })
    .await
    .map_err(|_| io::Error::other("OpenCode session import timed out"))??;
    if !status.success() || out.len() as u64 > OUTPUT_LIMIT || err.len() as u64 > OUTPUT_LIMIT {
        return Err(io::Error::other(format!(
            "OpenCode session import failed: {}",
            String::from_utf8_lossy(&err[..err.len().min(4096)]).trim()
        )));
    }
    Ok((out, err))
}

/// The version number in `opencode --version` output: "1.19.6" or "opencode v2.3.0".
fn version_number(version: &str) -> Option<&str> {
    version
        .split(|c: char| !c.is_ascii_digit() && c != '.')
        .find(|token| token.contains('.'))
}

fn major(version: &str) -> Option<u32> {
    version_number(version)?.split('.').next()?.parse().ok()
}

fn release(version: &str) -> Option<(u32, u32, u32)> {
    let mut parts = version_number(version)?.split('.');
    Some((
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    ))
}

/// Lists configured OpenCode models without creating a session in OpenCode's database.
pub(crate) async fn list_models(
    config: &Config,
    storage: &crate::workspace::storage::Guard,
) -> io::Result<Vec<Model>> {
    let profile = config
        .harnesses
        .get(&super::Kind::OpenCode)
        .ok_or_else(|| io::Error::other("OpenCode is not configured"))?;
    // Before 2.0.27, `models --standalone` can succeed with no output. On newer releases even
    // an empty list must never fall back to a service with stale provider rules (#1236).
    let probe = async {
        let cwd = &config.account_home;
        let (version, _) = run(config, profile, cwd, storage, vec!["--version"]).await?;
        let args = match release(&String::from_utf8_lossy(&version)) {
            Some(v) if v >= (2, 0, 27) => vec!["models", "--standalone"],
            Some(_) => vec!["models"],
            None => return Err(io::Error::other("OpenCode version unavailable")),
        };
        run(config, profile, cwd, storage, args).await
    };
    let (stdout, _) = tokio::time::timeout(std::time::Duration::from_secs(30), probe)
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "OpenCode model list timed out"))?
        .map_err(|err| {
            // Fixed category only, never raw agent stderr (#819).
            eprintln!("OpenCode model list failed ({:?})", err.kind());
            io::Error::other("OpenCode model list unavailable")
        })?;
    let models = parse_models(&String::from_utf8_lossy(&stdout));
    if models.is_empty() {
        return Err(io::Error::other("OpenCode model list is empty"));
    }
    Ok(models)
}

/// Splits an OpenCode `provider/model` ID into non-empty provider and model names.
fn split_model(id: &str) -> Option<(&str, &str)> {
    let (provider, model) = id.split_once('/')?;
    (!provider.trim().is_empty() && !model.trim().is_empty()).then_some((provider, model))
}

fn parse_models(stdout: &str) -> Vec<Model> {
    stdout
        .lines()
        .map(str::trim)
        .filter(|line| {
            super::valid_model_id(line)
                && !line.contains(char::is_whitespace)
                && split_model(line).is_some()
        })
        .map(|model| Model {
            model: model.to_owned(),
            reasoning_levels: REASONING_LEVELS
                .iter()
                .map(|level| (*level).to_owned())
                .collect(),
            ..Default::default()
        })
        .collect()
}

/// This session starts in the project, so its config can hide a model the account-wide Cloud list shows (#1236).
const PROJECT_HINT: &str = "Project opencode.json may hide providers.";

fn unavailable_model_message(requested: &str, offered: &[&str], project_config: bool) -> String {
    // A Cloud switch adds 189 characters before the cause. The desktop client reads only the first 500 (#1236).
    const LIMIT: usize = 500 - 189;
    let guidance = |setup: &str| {
        let context = if offered.is_empty() {
            " No models offered."
        } else {
            ""
        };
        let project = if project_config {
            format!(" {PROJECT_HINT}")
        } else {
            String::new()
        };
        format!(" here.{context}{project} {setup}")
    };
    fn describe<'a>(
        requested: &str,
        guidance: String,
        mut separator: &str,
        choices: impl Iterator<Item = &'a str>,
        max: usize,
    ) -> (String, bool) {
        let width = |s: &str| s.encode_utf16().count();
        let mut message = format!("OpenCode can't use {requested}");
        let budget = LIMIT - width(&guidance) - 1;
        if width(&message) > budget {
            let mut used = 0;
            message.retain(|c| {
                used += c.len_utf16();
                used < budget
            });
            message.push('…');
        }
        let mut remaining = budget - width(&message);
        message.push_str(&guidance);
        let mut shown = Vec::new();
        for choice in choices {
            let needed = width(separator) + width(choice);
            if needed <= remaining && !shown.contains(&choice) {
                message.push_str(separator);
                message.push_str(choice);
                separator = ", ";
                remaining -= needed;
                shown.push(choice);
                if shown.len() == max {
                    break;
                }
            }
        }
        message.push('.');
        (message, !shown.is_empty())
    }

    // Check the whole ID before suggesting either the model or its provider.
    let usable = offered.iter().copied().filter_map(|id| {
        let (provider, model) = split_model(id)?;
        super::valid_model_id(id).then_some((id, provider, model))
    });
    if let Some((_, suffix)) = split_model(requested) {
        let alternatives = usable
            .clone()
            .filter_map(|(id, _, model)| (model == suffix).then_some(id));
        let (message, shown) = describe(
            requested,
            guidance(
                "Run `opencode auth login` locally or add the API key in Settings → Cloud environment",
            ),
            ". Same model via ",
            alternatives,
            4,
        );
        if shown {
            return message;
        }
    }
    let providers = usable.map(|(_, provider, _)| provider);
    describe(
        requested,
        guidance("Run `opencode auth login` locally or edit ~/.config/opencode/opencode.json(c). Cloud can't use your localhost. Add shell API keys in Settings → Cloud environment"),
        ". Try models on ",
        providers,
        6,
    ).0
}

pub(super) async fn start(handle: &Handle) -> io::Result<String> {
    let (id, mut session) = cursor::open(handle, "OpenCode").await?;
    let requested = handle.profile.model.as_str();
    if requested != "default" && cursor::option_value(&session, "model") != Some(requested) {
        let prefixed = (!requested.contains('/')).then(|| format!("opencode/{requested}"));
        let resolved = {
            let available = choices(&session, "model");
            if available.contains(&requested) {
                requested
            } else if let Some(candidate) = prefixed.as_deref().filter(|c| available.contains(c)) {
                candidate
            } else {
                let has_project_config = handle.repository.join("opencode.json").is_file()
                    || handle.repository.join("opencode.jsonc").is_file();
                return Err(invalid(unavailable_model_message(
                    requested,
                    &available,
                    has_project_config,
                )));
            }
        };
        if cursor::option_value(&session, "model") != Some(resolved) {
            session = set(handle, &id, "model", resolved).await?;
        }
    }
    // Like Local threads, a model without this effort keeps OpenCode's default (ADR 0133).
    let offered = choices(&session, "effort");
    if let Some(effort) = handle
        .reasoning
        .as_deref()
        .and_then(|reasoning| efforts(reasoning).into_iter().find(|e| offered.contains(e)))
        && cursor::option_value(&session, "effort") != Some(effort)
    {
        // OpenCode can reply before the effort applies, so like Local threads, don't require a confirmation.
        handle
            .call(
                "session/set_config_option",
                json!({"sessionId":id,"configId":"effort","value":effort}),
            )
            .await?;
    }
    Ok(id)
}

async fn set(handle: &Handle, id: &str, option: &str, value: &str) -> io::Result<Value> {
    let result = handle
        .call(
            "session/set_config_option",
            json!({"sessionId":id,"configId":option,"value":value}),
        )
        .await?;
    if cursor::option_value(&result, option) != Some(value) {
        return Err(io::Error::other(format!(
            "OpenCode did not confirm {option} {value}"
        )));
    }
    Ok(result)
}

fn session_option<'a>(session: &'a Value, name: &str) -> Option<&'a Value> {
    session["configOptions"]
        .as_array()?
        .iter()
        .find(|option| option["id"] == name)
}

fn choices<'a>(session: &'a Value, name: &str) -> Vec<&'a str> {
    session_option(session, name)
        .and_then(|option| option["options"].as_array())
        .map(|options| options.iter().filter_map(|o| o["value"].as_str()).collect())
        .unwrap_or_default()
}

pub(super) fn validate(
    profile: &HarnessConfig,
    saved: &Resume,
    identity: super::files::Identity,
) -> io::Result<()> {
    if !valid_id(&saved.id) || saved.path != profile.home.join(DATABASE) {
        return Err(io::Error::other(
            "OpenCode native path does not match its session",
        ));
    }
    let file = super::files::open(&profile.home, Path::new(&saved.path), identity)?;
    if file.metadata()?.len() == 0 {
        return Err(io::Error::new(
            io::ErrorKind::NotFound,
            "OpenCode session store is empty",
        ));
    }
    Ok(())
}

/// OpenCode session IDs look like `ses_` and 26 letters or digits.
fn valid_id(id: &str) -> bool {
    id.strip_prefix("ses_")
        .is_some_and(|rest| rest.len() == 26 && rest.bytes().all(|b| b.is_ascii_alphanumeric()))
}

#[cfg(test)]
#[test]
fn reads_the_major_version_opencode_prints() {
    assert_eq!(major("opencode v2.3.0\n"), Some(2));
    assert_eq!(major("1.19.6\n"), Some(1));
    assert_eq!(major(""), None);
}

#[test]
fn unavailable_model_help_fits_the_desktop_switch_error() {
    let model = "opencode-go/deepseek-v4-pro";
    let long = format!("{}/deepseek-v4-pro", "🚀".repeat(59));
    let other = "deepseek/deepseek-v4-pro";
    let check = |requested: &str, offered: &[&str], expected: &str| {
        let message = unavailable_model_message(requested, offered, true);
        assert!(189 + message.encode_utf16().count() <= 500, "{message}");
        assert!(message.contains(expected) && message.contains("Project opencode.json"));
        assert!(message.contains("opencode auth login"));
        assert!(message.contains("Settings → Cloud environment"));
        let without_project = unavailable_model_message(requested, offered, false);
        assert!(
            189 + without_project.encode_utf16().count() <= 500,
            "{without_project}"
        );
        assert!(!without_project.contains("Project opencode.json"));
    };
    check(model, &[&long, other], other);
    check(
        model,
        &[&long.replace("pro", "flash"), "google/gemini"],
        "google",
    );
    check(&long, &[], "…");
    assert!(unavailable_model_message(model, &[other], false).contains(other));
}

#[test]
fn unavailable_model_counts_only_alternatives_that_fit() {
    let long = (0..6)
        .map(|i| format!("{}{i}/m", "🚀x".repeat(50)))
        .collect::<Vec<_>>();
    let mut offered = long.iter().map(String::as_str).collect::<Vec<_>>();
    offered.extend([
        "a/m", "a/m", "a/n", "b/m", "c/m", "d/m", "e/m", "f/m", "g/m",
    ]);
    assert!(
        unavailable_model_message("gone/m", &offered, true)
            .ends_with(". Same model via a/m, b/m, c/m, d/m.")
    );
    assert!(
        unavailable_model_message("gone/x", &offered, true)
            .ends_with(". Try models on a, b, c, d, e, f.")
    );
    assert!(
        unavailable_model_message("gone/m", &[&long[0], "a/n"], true)
            .ends_with(". Try models on a.")
    );
}

#[test]
fn unavailable_model_suggests_only_ids_a_start_accepts() {
    let too_long = format!("{}/m", "界".repeat(85)); // 257 bytes, 87 UTF-16 units
    let limit = format!("{}ab/m", "界".repeat(84));
    assert!(
        unavailable_model_message(
            "gone/m",
            &[&too_long, "bad\x7f/m", "/m", "   /m", &limit],
            true
        )
        .ends_with(&format!(". Same model via {limit}."))
    );
    let bad_model = format!("bad/{}", "界".repeat(85));
    assert!(
        unavailable_model_message(
            "gone/m",
            &[
                &too_long,
                &bad_model,
                "/m",
                "   /m",
                "empty/",
                "empty/   ",
                "/",
                "p/n"
            ],
            true
        )
        .ends_with(". Try models on p.")
    );
    assert!(
        unavailable_model_message("gone/", &["empty/", "p/n"], true)
            .ends_with(". Try models on p.")
    );
    assert!(
        unavailable_model_message("gone/x", &["/m", "   /m", "empty/", "/"], true)
            .ends_with("Settings → Cloud environment.")
    );
    assert!(
        unavailable_model_message(
            "gone/deepseek/deepseek-v4-pro",
            &[
                "/deepseek/deepseek-v4-pro",
                "openrouter/deepseek/deepseek-v4-pro"
            ],
            true
        )
        .ends_with(". Same model via openrouter/deepseek/deepseek-v4-pro.")
    );
}

#[test]
fn parse_models_keeps_only_ids_a_start_accepts() {
    let too_long = format!("{}/m", "界".repeat(85)); // 257 UTF-8 bytes
    let limit = format!("{}ab/m", "界".repeat(84)); // 256 UTF-8 bytes
    let stdout = [
        "  first/model  ",
        &too_long,
        "\x1b[32mansi/model\x1b[0m",
        "bad\x7f/m",
        "bad\x00/m",
        &limit,
        "has space/m",
        "bare",
        "/",
        "/m",
        "//m",
        "provider/",
        "   /bm",
        "prov/   ",
        "openrouter/deepseek/deepseek-v4-pro",
        "vllm//models/qwen3-32b",
        "last/model",
    ]
    .join("\n");
    let ids: Vec<String> = parse_models(&stdout).into_iter().map(|m| m.model).collect();
    assert_eq!(
        ids,
        vec![
            "first/model",
            &limit,
            "openrouter/deepseek/deepseek-v4-pro",
            "vllm//models/qwen3-32b",
            "last/model",
        ]
    );
    assert!(parse_models(&format!("{too_long}\nbad\x7f/m\n/m\nprovider/\n/\n")).is_empty());
}
