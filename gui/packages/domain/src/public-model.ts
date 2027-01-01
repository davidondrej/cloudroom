import { newestModel } from "./latest-models.js";
import { MODEL_LEVELS } from "./model-levels.js";

const PUBLIC_MODEL_VENDORS = new Set([
  "openrouter", "anthropic", "openai", "google", "google-ai", "google-vertex", "google-gemini-cli",
  "xai", "x-ai", "grok", "moonshot", "moonshotai", "moonshotai-cn", "kimi", "kimi-for-coding",
  "deepseek", "qwen", "qwen-portal", "alibaba", "alibaba-coding-plan", "dashscope",
  "meta", "meta-llama", "mistral", "mistralai", "mistral-ai", "zhipu", "zhipuai", "zai", "z-ai",
  "zai-coding-plan", "minimax", "minimax-cn", "cursor", "cohere", "perplexity",
  "amazon", "amazon-bedrock", "aws-bedrock", "bedrock", "vertex", "azure", "azure-openai",
  "nvidia", "microsoft", "huggingface", "together", "fireworks", "groq", "cerebras", "sambanova",
  "vercel", "opencode", "opencode-go", "opencode-zen", "github-copilot", "copilot", "codex", "claude",
  "gemini", "antigravity", "droid", "factory", "devin", "hermes", "fx", "amp",
  "kilo", "kilo-auto", "cline", "openclaw", "agent-zero", "stepfun", "bytedance", "bytedance-seed",
  "xiaomi", "ai21", "nousresearch", "nous", "allenai", "inflection", "inception", "arcee-ai",
  "featherless", "chutes", "nebius", "novita", "deepinfra", "baseten", "replicate", "cloudflare",
  "synthetic", "venice", "uncensored", "cloudroom",
]);
const PUBLIC_MODEL_SENTINELS = new Set(["auto", "default", "best", "unknown", "opusplan"]);
/** Built-in models that don't match PUBLIC_MODEL_FAMILY, raw and as `modelName` shows them in `token_usage`. */
const BUILTIN_MODELS = new Set([
  "cloudroom/cloudroom-agent",
  "Cloudroom",
  "Cloudroom Agent",
  "uncensored/e2ee-deepseek-v4-1-flash-1017-abliterated",
  "e2ee-deepseek-v4-1-flash-1017-abliterated",
  "DeepSeek V4.1 Flash Abliterated",
  "uncensored/amazon-ergo-abliterated",
  "amazon-ergo-abliterated",
  "Amazon Ergo Abliterated",
  "Amazon Ergo Cyber",
]);
const KILO_AUTO_MODES = new Set(["free", "frontier", "balanced", "efficient"]);
const PUBLIC_MODEL_SUFFIX = /:(?:free|thinking|beta|exacto|nitro|floor|online|extended|high|medium|low|max|fast)$/i;
const PUBLIC_MODEL_FAMILY =
  /^(?:(?:claude|opus|sonnet|haiku|fable|gpt|chatgpt|codex|gemini|gemma|grok|kimi|moonshot|deepseek|qwen|qwq|llama|muse|mistral|mixtral|codestral|devstral|pixtral|ministral|magistral|glm|minimax|composer|nova|command|sonar|phi|nemotron|granite|trinity|mercury|doubao|seed|step|swe|devin|jamba|hermes|mimo|big-pickle|tencent|hy4)(?:$|[0-9._ -])|o[134](?:$|[- .]))/;

/** Allowlist for public model names (raw IDs or normalized display names). Anything else becomes "custom". */
export function isPublicModel(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 120) return false;
  if (BUILTIN_MODELS.has(trimmed)) return true;
  const cleaned = trimmed.replace(/\[\d+[km]\]$/i, "").replace(PUBLIC_MODEL_SUFFIX, "");
  // Reject ARNs, fine-tune IDs (`ft:...`), Ollama tags, or other private qualifiers.
  if (cleaned.includes(":")) return false;
  const parts = cleaned.split("/");
  if (parts.length > 3 || parts.some((part) => !part)) return false;
  const prefixes = parts.slice(0, -1).map((part) => part.toLowerCase());
  if (!prefixes.every((prefix) => PUBLIC_MODEL_VENDORS.has(prefix))) return false;
  const base = parts[parts.length - 1]!.toLowerCase();
  if (!/^[a-z0-9][a-z0-9._ -]{0,80}$/.test(base)) return false;
  if (PUBLIC_MODEL_SENTINELS.has(base)) return true;
  if (prefixes[prefixes.length - 1] === "kilo-auto" && KILO_AUTO_MODES.has(base)) return true;
  return PUBLIC_MODEL_FAMILY.test(base);
}

/** Whether a listed model is one the public knows, not an early-access one. Early access shows up as a bare ID in a
 *  vendor's own agent; a routed one ("openrouter/…") comes from a public catalog. A Claude family must be known, and no
 *  newer than the newest Cloudroom knows. */
export function isKnownModel(model: string): boolean {
  if (/[/:]/u.test(model) || model === "acp-default") return true;
  if (!model.startsWith("claude-")) return isPublicModel(model);
  const id = model.replace(/(?:-fast|\[1m\])+$/u, "").replace(/(\d)\.(\d)/u, "$1-$2");
  return MODEL_LEVELS.some(({ claude, claudeModel }) =>
    newestModel([id], claude) !== null && newestModel([claudeModel, id], claude) === claudeModel);
}
