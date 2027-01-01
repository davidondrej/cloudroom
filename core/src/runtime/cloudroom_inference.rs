//! Sandbox-scoped Cloudroom Inference token and catalog for open-source harnesses in Cloud.
//! Written by `cloudroomAgentSetup` on wake (`web/lib/logins/installers.ts`) and wiped before sleep.
use crate::config::Config;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::path::PathBuf;
use tokio::process::Command;

pub(crate) const ENV_KEY: &str = "CLOUDROOM_INFERENCE_KEY";
pub(crate) const ENV_URL: &str = "CLOUDROOM_INFERENCE_URL";
pub(crate) const ENV_MODELS: &str = "CLOUDROOM_INFERENCE_MODELS";

#[derive(Deserialize)]
pub(super) struct CatalogModel {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default = "default_context", rename = "contextWindow")]
    pub context_window: u64,
    #[serde(default = "default_output", rename = "maxTokens")]
    pub max_tokens: u64,
}

fn default_context() -> u64 {
    256_000
}
fn default_output() -> u64 {
    16_000
}

#[derive(Deserialize)]
struct CatalogFile {
    #[serde(rename = "baseUrl")]
    base_url: String,
    #[serde(default)]
    models: Vec<CatalogModel>,
}

pub(super) struct CloudroomInference {
    pub token: String,
    pub base_url: String,
    pub models: Vec<CatalogModel>,
}

pub(crate) fn key_path(config: &Config) -> PathBuf {
    config.state_dir.join("cloudroom-inference-key")
}

pub(crate) fn catalog_path(config: &Config) -> PathBuf {
    config.state_dir.join("cloudroom-inference.json")
}

pub(super) fn read_token(config: &Config) -> Option<String> {
    let raw = std::fs::read_to_string(key_path(config)).ok()?;
    let trimmed = raw.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

pub(super) fn read(config: &Config) -> Option<CloudroomInference> {
    let token = read_token(config)?;
    let catalog = std::fs::read_to_string(catalog_path(config))
        .ok()
        .and_then(|text| serde_json::from_str::<CatalogFile>(&text).ok());
    let (base_url, models) = match catalog {
        Some(c) if !c.base_url.trim().is_empty() => (c.base_url, c.models),
        _ => (
            "https://www.cloudroom.dev/api/inference/v1".into(),
            Vec::new(),
        ),
    };
    Some(CloudroomInference {
        token,
        base_url,
        models,
    })
}

pub(super) fn apply_env(command: &mut Command, config: &Config) {
    if let Some(token) = read_token(config) {
        command.env(ENV_KEY, token);
    }
}

impl CloudroomInference {
    pub(super) fn model_ids_csv(&self) -> String {
        self.models
            .iter()
            .map(|m| m.id.as_str())
            .collect::<Vec<_>>()
            .join(",")
    }

    /// OpenCode config JSON merged with Cloudroom's ACP settings and the `cloudroom` provider.
    pub(super) fn opencode_config(&self) -> String {
        let mut models = Map::new();
        for m in &self.models {
            let name = if m.name.is_empty() { &m.id } else { &m.name };
            models.insert(
                m.id.clone(),
                json!({
                    "name": name,
                    "reasoning": true,
                    "modalities": { "input": ["text", "image"], "output": ["text"] },
                    "limit": { "context": m.context_window, "output": m.max_tokens }
                }),
            );
        }
        if models.is_empty() {
            models.insert(
                "deepseek-v4.1-flash-1214".into(),
                json!({ "name": "DeepSeek V4.1 Flash 1214", "reasoning": true }),
            );
        }
        let provider = json!({
            "name": "Cloudroom",
            "npm": "@ai-sdk/openai-compatible",
            "options": {
                "baseURL": self.base_url,
                "apiKey": format!("{{env:{ENV_KEY}}}")
            },
            "models": Value::Object(models)
        });
        json!({
            "autoupdate": false,
            "permission": { "question": "deny" },
            "provider": { "cloudroom": provider }
        })
        .to_string()
    }
}
