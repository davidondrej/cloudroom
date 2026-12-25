import type {
  PluginAiServiceDeclaration,
  PluginAiServiceKind,
} from "../../backend-contract.js";
import { isNonNullObject, PROVIDER_ID_PATTERN } from "./primitives.js";

const AI_KIND_LIST: readonly PluginAiServiceKind[] = ["inference", "voice"];
const AI_KIND_SET: ReadonlySet<string> = new Set(AI_KIND_LIST);

const DIRECT_AI_IDS_RAW = [
  "openai",
  "amazon-bedrock",
  "ant-ling",
  "anthropic",
  "azure-openai-responses",
  "baseten",
  "cerebras",
  "cloudflare-ai-gateway",
  "cloudflare-workers-ai",
  "deepseek",
  "fireworks",
  "github-copilot",
  "google",
  "google-vertex",
  "groq",
  "huggingface",
  "kimi-coding",
  "minimax",
  "minimax-cn",
  "mistral",
  "moonshotai",
  "moonshotai-cn",
  "nvidia",
  "openai-codex",
  "opencode",
  "opencode-go",
  "openrouter",
  "qwen-token-plan",
  "qwen-token-plan-cn",
  "radius",
  "together",
  "vercel-ai-gateway",
  "xai",
  "xiaomi",
  "xiaomi-token-plan-ams",
  "xiaomi-token-plan-cn",
  "xiaomi-token-plan-sgp",
  "zai",
  "zai-coding-cn",
] as const;

export const SERVER_DIRECT_AI_SERVICE_IDS: readonly string[] = Object.freeze([
  ...DIRECT_AI_IDS_RAW,
]);

const DIRECT_AI_ID_SET: ReadonlySet<string> = new Set(DIRECT_AI_IDS_RAW);

export type AiServiceHostBinding<THostArtifact> =
  | { readonly artifact: THostArtifact; readonly problem: null }
  | { readonly artifact: null; readonly problem: string };

function readDisplayName(serviceId: string, raw: unknown): string {
  const cleaned = typeof raw === "string" ? raw.trim() : "";
  if (cleaned.length === 0 || cleaned.length > 64) {
    throw new Error(
      `AI service "${serviceId}" displayName must be 1-64 characters`,
    );
  }
  return cleaned;
}

function parseServiceKinds(
  serviceId: string,
  spec: PluginAiServiceDeclaration,
): readonly PluginAiServiceKind[] {
  const rawKinds = spec.kinds;
  const hasLegacyCallbacks =
    spec.complete !== undefined || spec.transcribe !== undefined;
  if (rawKinds === undefined && hasLegacyCallbacks) {
    throw new Error(
      `AI service "${serviceId}" uses SDK 0.6 complete/transcribe functions, which Cloudroom does not serve yet; declare kinds and a bb.host entry instead`,
    );
  }
  if (!Array.isArray(rawKinds) || rawKinds.length === 0) {
    throw new Error(`AI service "${serviceId}" must declare at least one kind`);
  }
  const seen = new Set<PluginAiServiceKind>();
  const collected: PluginAiServiceKind[] = [];
  for (const entry of rawKinds) {
    if (typeof entry !== "string" || !AI_KIND_SET.has(entry)) {
      throw new Error(
        `AI service "${serviceId}" kind ${JSON.stringify(entry)} is not one of: ${AI_KIND_LIST.join(", ")}`,
      );
    }
    const kind = entry as PluginAiServiceKind;
    if (seen.has(kind)) {
      throw new Error(
        `AI service "${serviceId}" declares kind "${kind}" twice`,
      );
    }
    seen.add(kind);
    collected.push(kind);
  }
  return Object.freeze(collected);
}

export function validatePluginAiServiceDeclaration(
  declaration: PluginAiServiceDeclaration,
): PluginAiServiceDeclaration {
  if (!isNonNullObject(declaration)) {
    throw new Error("AI service declaration must be an object");
  }
  const serviceId = declaration.id;
  if (typeof serviceId !== "string" || !PROVIDER_ID_PATTERN.test(serviceId)) {
    throw new Error(
      `invalid AI service id ${JSON.stringify(serviceId)} — use 2-64 lowercase letters, digits, and "-", starting with a letter or digit`,
    );
  }
  return Object.freeze({
    id: serviceId,
    displayName: readDisplayName(serviceId, declaration.displayName),
    kinds: parseServiceKinds(serviceId, declaration),
  });
}

export function assertAiServiceRegistrable<THostArtifact>(args: {
  id: string;
  hostArtifact: THostArtifact | null;
  hostArtifactProblem: string | null;
}): AiServiceHostBinding<THostArtifact> {
  const { id, hostArtifact, hostArtifactProblem } = args;
  if (DIRECT_AI_ID_SET.has(id)) {
    throw new Error(
      `AI service id "${id}" is reserved: the server serves it directly, so a plugin cannot register it`,
    );
  }
  if (hostArtifact !== null) {
    return { artifact: hostArtifact, problem: null };
  }
  if (hostArtifactProblem !== null) {
    return { artifact: null, problem: hostArtifactProblem };
  }
  throw new Error(
    `AI service "${id}" needs a bb.host entry to run on: this plugin declares none`,
  );
}

export function aiServiceAlreadyRegisteredMessage(id: string): string {
  return `AI service "${id}" is already registered; a plugin cannot shadow an existing service.`;
}
