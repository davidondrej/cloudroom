import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { experimental_defineProviderBridge } from "@cloudroom/plugin-sdk/provider-bridge";
import { piProviderBridgeDefinition } from "room-plugin-provider-pi/src/bridge/bridge.js";
import {
  AUTO_MODEL_ID,
  DEFAULT_BASE_URL,
  FALLBACK_MODEL_INFO,
  FALLBACK_PI_MODELS,
  PI_PROVIDER,
  parseModelInfo,
  parsePiModels,
  type LabModelInfo,
  type PiModelDef,
} from "./catalog.js";

// Cloudroom runs Pi in its own isolated home directory (docs/scopes/cloudroom-agent.md): it never reads or changes
// the user's Pi logins, models, or settings, and offers only Cloudroom's curated models. The server sends a fresh
// token with every command (server.ts) stored in auth.json; live model refreshes pull /api/inference/v1/models.

const CATALOG_REFRESH_MS = 60_000;
const CATALOG_TIMEOUT_MS = 3_000;
let home: string | null = null;
let written = "";
let activeBaseUrl = DEFAULT_BASE_URL;
let catalogFetchedAt = 0;
let catalogGen = 0;
let refreshing: Promise<void> | null = null;

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Writes a file only its owner can read, whole or not at all. Every environment's bridge shares this folder. */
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

type CatalogConfig = { baseUrl: string; models: PiModelDef[]; modelInfo?: Record<string, LabModelInfo> };
type Grant = CatalogConfig & { token: string };

const FIRST: CatalogConfig = {
  baseUrl: DEFAULT_BASE_URL,
  models: FALLBACK_PI_MODELS,
  modelInfo: FALLBACK_MODEL_INFO,
};

function savedModelsConfig(text: string): { config: CatalogConfig | null; needsUpgrade: boolean } {
  try {
    const provider = (JSON.parse(text) as { providers?: Record<string, { baseUrl?: unknown; models?: unknown; apiKey?: unknown }> }).providers?.[PI_PROVIDER];
    const models = parsePiModels(provider?.models);
    const baseUrl = typeof provider?.baseUrl === "string" && /^https?:\/\//.test(provider.baseUrl) ? provider.baseUrl : null;
    const isOldSingle = Boolean(models && models.length === 1 && models[0]?.id === AUTO_MODEL_ID);
    const config = baseUrl && models ? { baseUrl, models } : null;
    return { config, needsUpgrade: provider?.apiKey !== undefined || isOldSingle };
  } catch {
    return { config: null, needsUpgrade: true };
  }
}

function grantOf(line: string): Grant | null {
  if (!line.includes('"cloudroomAgent"')) return null;
  try {
    const raw = (JSON.parse(line) as { params?: { options?: { providerOptions?: { cloudroomAgent?: Record<string, unknown> } } } })
      .params?.options?.providerOptions?.cloudroomAgent;
    if (!raw || typeof raw.token !== "string" || !raw.token || typeof raw.baseUrl !== "string") return null;
    const models = parsePiModels(raw.models) ?? (raw.model && typeof (raw.model as { id?: unknown }).id === "string" ? [raw.model as PiModelDef] : null);
    if (!models) return null;
    const modelInfo = parseModelInfo(raw.modelInfo);
    return { token: raw.token, baseUrl: raw.baseUrl, models, ...(modelInfo ? { modelInfo } : {}) };
  } catch {
    return null;
  }
}

/** Tells Pi where the models live, when that changed. Pi restarts its model list when models.json changes. */
function describe(dir: string, { baseUrl, models, modelInfo }: CatalogConfig): void {
  if (modelInfo) writePrivate(join(dir, "model-meta.json"), JSON.stringify({ modelInfo }, null, 2));
  const payload = JSON.stringify({ providers: { [PI_PROVIDER]: { name: "Cloudroom", baseUrl, api: "anthropic-messages", models } } }, null, 2);
  if (payload === written) return;
  writePrivate(join(dir, "models.json"), payload);
  writePrivate(
    join(dir, "settings.json"),
    JSON.stringify({
      defaultProvider: PI_PROVIDER,
      defaultModel: models.find((m) => m.id === AUTO_MODEL_ID)?.id ?? models[0]!.id,
      enabledModels: models.map((m) => `${PI_PROVIDER}/${m.id}`),
      quietStartup: true,
    }, null, 2),
  );
  written = payload;
}

function isModelList(line: string): boolean {
  if (!line.includes('"model/list"')) return false;
  try {
    return (JSON.parse(line) as { method?: unknown }).method === "model/list";
  } catch {
    return false;
  }
}

function refreshCatalog(dir: string): Promise<void> {
  if (Date.now() - catalogFetchedAt < CATALOG_REFRESH_MS) return Promise.resolve();
  if (refreshing) return refreshing;
  const gen = catalogGen;
  const baseUrl = activeBaseUrl;
  refreshing = (async () => {
    try {
      const res = await fetch(`${baseUrl.replace(/\/$/, "")}/v1/models`, { signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
      if (!res.ok) return;
      const body = (await res.json()) as { baseUrl?: unknown; models?: unknown; modelInfo?: unknown };
      const models = parsePiModels(body.models);
      if (!models || gen !== catalogGen) return;
      const nextBaseUrl = typeof body.baseUrl === "string" && /^https?:\/\//.test(body.baseUrl) ? body.baseUrl : baseUrl;
      const modelInfo = parseModelInfo(body.modelInfo);
      describe(dir, { baseUrl: nextBaseUrl, models, ...(modelInfo ? { modelInfo } : {}) });
      catalogFetchedAt = Date.now();
    } catch {
      // Keep existing models.json when offline or unreachable.
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

export const experimental_providerBridge = experimental_defineProviderBridge({
  ...piProviderBridgeDefinition,
  start: (context) => {
    const dir = (home = join(context.dataDir, "pi-home"));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.PI_SKIP_VERSION_CHECK = "1";
    process.env.ROOM_PI_DISABLE_LOCAL_MODELS = "1";
    written = readText(join(dir, "models.json")) ?? "";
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
    const saved = written ? savedModelsConfig(written) : { config: null, needsUpgrade: true };
    activeBaseUrl = saved.config?.baseUrl ?? FIRST.baseUrl;
    if (written === "" || saved.needsUpgrade) {
      describe(dir, { ...FIRST, baseUrl: activeBaseUrl });
    } else if (!(readText(join(dir, "model-meta.json")) ?? "").includes('"modelInfo"')) {
      writePrivate(join(dir, "model-meta.json"), JSON.stringify({ modelInfo: FIRST.modelInfo }, null, 2));
    }
    piProviderBridgeDefinition.start?.(context);
  },
  handleLine: (line) => {
    const grant = grantOf(line);
    if (grant && home !== null) {
      try {
        catalogGen++;
        activeBaseUrl = grant.baseUrl;
        catalogFetchedAt = Date.now();
        writePrivate(authPath(home), formatAuth(grant.token));
        describe(home, grant);
        if (existsSync(legacyTokenPath(home))) rmSync(legacyTokenPath(home), { force: true });
      } catch (error) {
        process.stderr.write(`Cloudroom couldn't save its settings: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    } else if (isModelList(line) && home !== null) {
      void refreshCatalog(home).finally(() => piProviderBridgeDefinition.handleLine(line));
      return;
    }
    piProviderBridgeDefinition.handleLine(line);
  },
});
