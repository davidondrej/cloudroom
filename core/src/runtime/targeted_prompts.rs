use super::Kind;
use serde::Deserialize;
use std::sync::OnceLock;

const RULES_JSON: &str = include_str!("targeted-system-prompts.json");
const SECTION_HEADING: &str = "## Harness and model rules";

#[derive(Deserialize)]
struct TargetedRule {
    #[serde(default)]
    harnesses: Vec<String>,
    #[serde(default)]
    models: Vec<String>,
    rules: Vec<String>,
}

fn rules() -> &'static [TargetedRule] {
    static RULES: OnceLock<Vec<TargetedRule>> = OnceLock::new();
    RULES.get_or_init(|| {
        serde_json::from_str(RULES_JSON).expect("valid targeted-system-prompts.json")
    })
}

fn canonical_harness(kind: Kind, provider: Option<&str>) -> &'static str {
    match kind {
        Kind::Codex => "codex",
        Kind::Pi if provider.is_some_and(|p| p.eq_ignore_ascii_case("uncensored")) => "uncensored",
        Kind::Pi if provider.is_some_and(|p| p.eq_ignore_ascii_case("cloudroom")) => "cloudroom",
        Kind::Pi => "pi",
        Kind::Cursor => "cursor",
        Kind::Claude => "claude-code",
        Kind::Fx => "fx",
        Kind::OpenCode => "opencode",
        Kind::Hermes => "hermes",
        Kind::Devin => "devin",
        Kind::Droid => "droid",
        Kind::Kimi => "kimi",
        Kind::Antigravity => "antigravity",
        Kind::OpenClaw => "openclaw",
        Kind::AgentZero => "agent-zero",
        Kind::Omp => "omp",
        Kind::Grok => "grok",
        Kind::Dsh => "dsh",
        Kind::A0Lite => "a0lite",
    }
}

fn normalize_harness(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    let without_prefix = lower.strip_prefix("acp-").unwrap_or(&lower);
    without_prefix
        .strip_suffix("-agent")
        .unwrap_or(without_prefix)
        .to_owned()
}

fn matches_pattern(candidate: &str, pattern: &str) -> bool {
    let pattern = pattern.trim().to_ascii_lowercase();
    if pattern.is_empty() {
        return false;
    }
    match pattern.strip_suffix('*') {
        Some(prefix) => candidate.starts_with(prefix),
        None => candidate == pattern,
    }
}

fn matches_model(patterns: &[String], provider: Option<&str>, model: &str) -> bool {
    let model = model.trim().to_ascii_lowercase();
    if model.is_empty() {
        return false;
    }
    let mut candidates = vec![model.clone()];
    if let Some(provider) = provider.map(|p| p.trim().to_ascii_lowercase())
        && !provider.is_empty()
        && !model.starts_with(&format!("{provider}/"))
    {
        candidates.push(format!("{provider}/{model}"));
    }
    if let Some((_, bare)) = model.rsplit_once('/')
        && !bare.is_empty()
    {
        candidates.push(bare.to_owned());
    }
    patterns.iter().any(|pattern| {
        candidates
            .iter()
            .any(|candidate| matches_pattern(candidate, pattern))
    })
}

fn matches_rule(entry: &TargetedRule, harness: &str, provider: Option<&str>, model: &str) -> bool {
    if entry.harnesses.is_empty() && entry.models.is_empty() {
        return false;
    }
    let harness_ok = entry.harnesses.is_empty()
        || entry
            .harnesses
            .iter()
            .any(|target| normalize_harness(target) == harness);
    let model_ok = entry.models.is_empty() || matches_model(&entry.models, provider, model);
    harness_ok && model_ok
}

/// Appends any matching harness/model rules to Cloudroom's system prompt.
pub(super) fn append(base: &str, kind: Kind, provider: Option<&str>, model: &str) -> String {
    if base.trim().is_empty() {
        return base.to_owned();
    }
    let harness = canonical_harness(kind, provider);
    let lines: Vec<String> = rules()
        .iter()
        .filter(|entry| matches_rule(entry, harness, provider, model))
        .flat_map(|entry| entry.rules.iter())
        .map(|line| line.trim())
        .filter(|line| !line.is_empty())
        .map(|line| {
            if line.starts_with("- ") {
                line.to_owned()
            } else {
                format!("- {line}")
            }
        })
        .collect();
    if lines.is_empty() {
        return base.to_owned();
    }
    format!(
        "{}\n\n{SECTION_HEADING}\n\n{}",
        base.trim_end(),
        lines.join("\n")
    )
}
