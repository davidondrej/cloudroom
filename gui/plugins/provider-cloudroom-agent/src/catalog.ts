export const PI_PROVIDER = "cloudroom";
export const AUTO_MODEL_ID = "cloudroom-agent";
export const DEFAULT_BASE_URL = "https://www.cloudroom.dev/api/inference";
export const MAX_OUTPUT = 16_000;
export const CONTEXT_WINDOW = 256_000;

export type LabModelInfo = { creator: string };
export type PiModelDef = { id: string } & Record<string, unknown>;

/** Offline fallback matching web/lib/inference-model.ts. Live refreshes from /api/inference/v1/models replace it. */
export const FALLBACK_SPECS: readonly (readonly [id: string, name: string, lab?: string])[] = [
  [AUTO_MODEL_ID, "Auto"],
  ["claude-opus-5.5", "Claude Opus 5.5", "anthropic"],
  ["claude-sonnet-5.5", "Claude Sonnet 5.5", "anthropic"],
  ["gpt-6.3-astra", "GPT-6.3 Astra", "openai"],
  ["gpt-6.2-sol", "GPT-6.2 Sol", "openai"],
  ["gemini-4-neon", "Gemini 4 Neon", "google"],
  ["gemini-4-hydrogen", "Gemini 4 Hydrogen", "google"],
  ["deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214", "deepseek"],
  ["kimi-k3.1-pro", "Kimi K3.1 Pro", "moonshot"],
  ["glm-5.4", "GLM 5.4", "zai"],
];

export const FALLBACK_MODEL_INFO: Record<string, LabModelInfo> = Object.fromEntries(
  FALLBACK_SPECS.flatMap(([id, , lab]) => (lab ? [[id, { creator: lab }]] : [])),
);

export const FALLBACK_PI_MODELS: PiModelDef[] = FALLBACK_SPECS.map(([id, name]) => ({
  id,
  name,
  reasoning: true,
  input: ["text", "image"],
  contextWindow: CONTEXT_WINDOW,
  maxTokens: MAX_OUTPUT,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  compat: { allowEmptySignature: true },
}));

export function parseModelInfo(value: unknown): Record<string, LabModelInfo> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, LabModelInfo> = {};
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const creator = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { creator?: unknown }).creator : undefined;
    if (typeof creator === "string" && creator.trim()) out[id] = { creator: creator.trim() };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parsePiModels(value: unknown): PiModelDef[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  if (!value.every((m) => m && typeof m === "object" && typeof (m as { id?: unknown }).id === "string")) return null;
  return value as PiModelDef[];
}
