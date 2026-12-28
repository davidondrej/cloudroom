import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const PI_PROVIDER = "cloudroom";
/** "Auto" until 2026-12-27. The website still lists it for older apps, so drop it here. */
const RETIRED_AUTO_ID = "cloudroom-agent";
export const DEFAULT_BASE_URL = "https://www.cloudroom.dev/api/inference";
export const MAX_OUTPUT = 16_000;
export const CONTEXT_WINDOW = 256_000;
export const CATALOG_REFRESH_MS = 60_000;
const CATALOG_TIMEOUT_MS = 3_000;

export type LabModelInfo = { creator: string; newUntil?: string; zeroDataRetention?: boolean };
export type PiModelDef = { id: string } & Record<string, unknown>;
export type CatalogConfig = { baseUrl: string; models: PiModelDef[]; modelInfo?: Record<string, LabModelInfo> };
export type Grant = CatalogConfig & { token: string };

const ADAPTIVE_THINKING_MAP = { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" };
const ADAPTIVE_MODEL_IDS = new Set(["claude-opus-5.5", "claude-sonnet-5.5"]);

/** Offline fallback matching web/lib/inference-model.ts, without the models whose hosts store chats. Live refreshes from /api/inference/v1/models replace it. */
export const FALLBACK_SPECS: readonly (readonly [id: string, name: string, lab?: string, adaptiveThinking?: boolean])[] = [
  ["deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214", "deepseek"],
  ["mistral-5-flash", "Mistral 5 Flash", "mistral"],
  ["claude-opus-5.5", "Claude Opus 5.5", "anthropic", true],
  ["claude-sonnet-5.5", "Claude Sonnet 5.5", "anthropic", true],
  ["gpt-6.3-astra", "GPT-6.3 Astra", "openai"],
  ["gpt-6.2-sol", "GPT-6.2 Sol", "openai"],
  ["gemini-4-neon", "Gemini 4 Neon", "google"],
  ["gemini-4-hydrogen", "Gemini 4 Hydrogen", "google"],
  ["kimi-k3.1-pro", "Kimi K3.1 Pro", "moonshot"],
  ["glm-5.4", "GLM 5.4", "zai"],
];

export const FALLBACK_MODEL_INFO: Record<string, LabModelInfo> = Object.fromEntries(
  FALLBACK_SPECS.flatMap(([id, , lab]) => (lab ? [[id, { creator: lab }]] : [])),
);

export const FALLBACK_PI_MODELS: PiModelDef[] = FALLBACK_SPECS.map(([id, name, , adaptiveThinking]) => ({
  id,
  name,
  reasoning: true,
  input: ["text", "image"],
  contextWindow: CONTEXT_WINDOW,
  maxTokens: MAX_OUTPUT,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  compat: adaptiveThinking
    ? { allowEmptySignature: true, forceAdaptiveThinking: true, supportsTemperature: false }
    : { allowEmptySignature: true },
  ...(adaptiveThinking ? { thinkingLevelMap: ADAPTIVE_THINKING_MAP } : {}),
}));

export const FIRST_CATALOG: CatalogConfig = {
  baseUrl: DEFAULT_BASE_URL,
  models: FALLBACK_PI_MODELS,
  modelInfo: FALLBACK_MODEL_INFO,
};

export function parseModelInfo(value: unknown): Record<string, LabModelInfo> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, LabModelInfo> = {};
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    const rec = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { creator?: unknown; newUntil?: unknown; zeroDataRetention?: unknown }) : undefined;
    const creator = rec?.creator;
    const newUntil = typeof rec?.newUntil === "string" && rec.newUntil.trim() ? rec.newUntil.trim() : undefined;
    if (typeof creator === "string" && creator.trim()) {
      out[id] = { creator: creator.trim(), ...(newUntil ? { newUntil } : {}), ...(rec?.zeroDataRetention === false ? { zeroDataRetention: false } : {}) };
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parsePiModels(value: unknown): PiModelDef[] | null {
  if (!Array.isArray(value) || !value.every((m) => m && typeof m === "object" && typeof (m as { id?: unknown }).id === "string")) return null;
  const models = (value as PiModelDef[]).filter((m) => m.id !== RETIRED_AUTO_ID);
  return models.length > 0 ? models : null;
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Writes a file only its owner can read, whole or not at all, comparing against disk so concurrent processes stay in sync. */
function writePrivate(path: string, text: string): void {
  if (readText(path) === text) return;
  const temp = `${path}.${process.pid}.${randomUUID()}.new`;
  try {
    writeFileSync(temp, text, { mode: 0o600 });
    chmodSync(temp, 0o600);
    for (let tries = 1; ; tries++) {
      try {
        renameSync(temp, path);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "";
        if (process.platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(code) || tries >= 20) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

const authPath = (dir: string) => join(dir, "auth.json");
const legacyTokenPath = (dir: string) => join(dir, "token");
const modelsPath = (dir: string) => join(dir, "models.json");

/** Pi expands `$VAR` and runs leading `!cmd` in auth.json keys; escape so every token resolves literally without a shell. */
function escapeConfigLiteral(value: string): string {
  return value.replaceAll("$", () => "$$").replace(/^!/, "$!");
}

function formatAuth(token: string): string {
  return JSON.stringify({ [PI_PROVIDER]: { type: "api_key", key: escapeConfigLiteral(token) } }, null, 2);
}

function hasStoredAuth(text: string | null): boolean {
  if (!text) return false;
  try {
    const entry = (JSON.parse(text) as Record<string, { type?: unknown; key?: unknown } | undefined>)[PI_PROVIDER];
    return entry?.type === "api_key" && typeof entry.key === "string" && entry.key.length > 0;
  } catch {
    return false;
  }
}

function savedModelsConfig(text: string): { config: CatalogConfig | null; needsUpgrade: boolean } {
  try {
    const provider = (JSON.parse(text) as { providers?: Record<string, { baseUrl?: unknown; models?: unknown; apiKey?: unknown }> }).providers?.[PI_PROVIDER];
    const models = parsePiModels(provider?.models);
    const baseUrl = typeof provider?.baseUrl === "string" && /^https?:\/\//.test(provider.baseUrl) ? provider.baseUrl : null;
    const hadAuto = models !== null && models.length !== (provider?.models as unknown[]).length;
    const missingAdaptive = Boolean(
      models?.some((m) => ADAPTIVE_MODEL_IDS.has(m.id) && (m.compat as { forceAdaptiveThinking?: unknown } | undefined)?.forceAdaptiveThinking !== true),
    );
    const config = baseUrl && models ? { baseUrl, models } : null;
    return { config, needsUpgrade: !config || provider?.apiKey !== undefined || hadAuto || missingAdaptive };
  } catch {
    return { config: null, needsUpgrade: true };
  }
}

/** Writes models.json, settings.json, and model-meta.json, always comparing against disk. */
export function describeCatalog(dir: string, { baseUrl, models, modelInfo }: CatalogConfig): void {
  if (modelInfo) writePrivate(join(dir, "model-meta.json"), JSON.stringify({ modelInfo }, null, 2));
  const payload = JSON.stringify({ providers: { [PI_PROVIDER]: { name: "Cloudroom", baseUrl, api: "anthropic-messages", models } } }, null, 2);
  writePrivate(modelsPath(dir), payload);
  writePrivate(
    join(dir, "settings.json"),
    JSON.stringify({
      defaultProvider: PI_PROVIDER,
      defaultModel: models[0]!.id,
      enabledModels: models.map((m) => `${PI_PROVIDER}/${m.id}`),
      quietStartup: true,
    }, null, 2),
  );
}

export function grantOf(line: string): Grant | null {
  if (!line.includes('"cloudroomAgent"')) return null;
  try {
    const raw = (JSON.parse(line) as { params?: { options?: { providerOptions?: { cloudroomAgent?: Record<string, unknown> } } } })
      .params?.options?.providerOptions?.cloudroomAgent;
    if (!raw || typeof raw.token !== "string" || !raw.token || typeof raw.baseUrl !== "string") return null;
    const models = parsePiModels(raw.models);
    if (!models) return null;
    const modelInfo = parseModelInfo(raw.modelInfo);
    return { token: raw.token, baseUrl: raw.baseUrl, models, ...(modelInfo ? { modelInfo } : {}) };
  } catch {
    return null;
  }
}

export function isModelList(line: string): boolean {
  if (!line.includes('"model/list"')) return false;
  try {
    return (JSON.parse(line) as { method?: unknown }).method === "model/list";
  } catch {
    return false;
  }
}

/** Stateful Pi-home manager for Cloudroom: separates token/URL updates from live /v1/models refreshes. */
export function createCloudroomHostStore(deps?: { fetch?: typeof fetch; now?: () => number }) {
  const fetchFn = deps?.fetch ?? fetch;
  const now = deps?.now ?? Date.now;
  let activeBaseUrl = DEFAULT_BASE_URL;
  let catalogFetchedAt = 0;
  let catalogGen = 0;
  let refreshing: Promise<void> | null = null;

  return {
    init(dir: string) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const authFile = authPath(dir);
      if (!existsSync(authFile)) {
        const seed = readText(legacyTokenPath(dir))?.trim() || "not-signed-in-yet";
        try {
          writeFileSync(authFile, formatAuth(seed), { mode: 0o600, flag: "wx" });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      if (!hasStoredAuth(readText(authFile))) {
        const seed = readText(legacyTokenPath(dir))?.trim() || "not-signed-in-yet";
        writePrivate(authFile, formatAuth(seed));
      }
      const saved = savedModelsConfig(readText(modelsPath(dir)) ?? "");
      activeBaseUrl = saved.config?.baseUrl ?? FIRST_CATALOG.baseUrl;
      if (saved.needsUpgrade) {
        describeCatalog(dir, { ...FIRST_CATALOG, baseUrl: activeBaseUrl });
      } else if (!(readText(join(dir, "model-meta.json")) ?? "").includes('"modelInfo"')) {
        writePrivate(join(dir, "model-meta.json"), JSON.stringify({ modelInfo: FIRST_CATALOG.modelInfo }, null, 2));
      }
    },

    /** Updates auth.json and activeBaseUrl from a sign-in grant without overwriting a fresher catalog on disk. */
    applyGrant(dir: string, grant: Grant) {
      writePrivate(authPath(dir), formatAuth(grant.token));
      if (existsSync(legacyTokenPath(dir))) rmSync(legacyTokenPath(dir), { force: true });
      const baseUrlChanged = grant.baseUrl !== activeBaseUrl;
      activeBaseUrl = grant.baseUrl;
      if (baseUrlChanged) {
        catalogGen++;
        catalogFetchedAt = 0;
      }
      const saved = savedModelsConfig(readText(modelsPath(dir)) ?? "");
      if (saved.needsUpgrade || baseUrlChanged) {
        describeCatalog(dir, grant);
      }
    },

    refreshCatalog(dir: string): Promise<void> {
      if (now() - catalogFetchedAt < CATALOG_REFRESH_MS) return Promise.resolve();
      if (refreshing) return refreshing;
      const gen = catalogGen;
      const baseUrl = activeBaseUrl;
      refreshing = (async () => {
        try {
          const res = await fetchFn(`${baseUrl.replace(/\/$/, "")}/v1/models`, { signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
          if (!res.ok) return;
          const body = (await res.json()) as { baseUrl?: unknown; models?: unknown; modelInfo?: unknown };
          const models = parsePiModels(body.models);
          if (!models || gen !== catalogGen) return;
          const nextBaseUrl = typeof body.baseUrl === "string" && /^https?:\/\//.test(body.baseUrl) ? body.baseUrl : baseUrl;
          const modelInfo = parseModelInfo(body.modelInfo);
          describeCatalog(dir, { baseUrl: nextBaseUrl, models, ...(modelInfo ? { modelInfo } : {}) });
          catalogFetchedAt = now();
        } catch {
          // Keep existing models.json when offline or unreachable.
        } finally {
          refreshing = null;
        }
      })();
      return refreshing;
    },
  };
}
