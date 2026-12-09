import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { experimental_defineProviderBridge } from "@cloudroom/plugin-sdk/provider-bridge";
import { piProviderBridgeDefinition } from "room-plugin-provider-pi/src/bridge/bridge.js";

// Uncensored runs Pi in its own isolated home directory (mirroring provider-cloudroom-agent/src/host.ts), offering
// only the curated Venice Private ZDR models through Cloudroom's OpenAI-compatible proxy.

const PI_PROVIDER = "uncensored";
const CATALOG_REFRESH_MS = 60_000;
const CATALOG_TIMEOUT_MS = 3_000;
let home: string | null = null;
let written = "";
let activeBaseUrl = "https://www.cloudroom.dev/api/uncensored/v1";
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

const tokenPath = (dir: string) => join(dir, "token");
function readToken(dir: string): string {
  const path = tokenPath(dir);
  const posix = process.platform === "win32" ? path.replaceAll("\\", "/") : path;
  return `!cat '${posix.replaceAll("'", `'\\''`)}'`;
}

type Model = { id: string } & Record<string, unknown>;
type Grant = { token: string; baseUrl: string; models: Model[]; parameterCounts?: Record<string, string> };

function parseParameterCounts(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const counts: Record<string, string> = {};
  for (const [id, count] of Object.entries(value as Record<string, unknown>)) {
    if (typeof count === "string" && count.trim().length > 0) counts[id] = count.trim();
  }
  return Object.keys(counts).length > 0 ? counts : undefined;
}

const COMPAT_BASE = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsUsageInStreaming: true,
  supportsStrictMode: false,
  maxTokensField: "max_completion_tokens",
};

const FIRST: Omit<Grant, "token"> = {
  baseUrl: "https://www.cloudroom.dev/api/uncensored/v1",
  parameterCounts: {
    "kimi-k3-1-pro-abliterated": "2.8T",
    "amazon-ergo-abliterated": "1.1T",
    "hy4-abliterated": "770B",
    "glm-5-3-abliterated": "744B",
    "deepseek-v4-1-flash-1017-uncensored": "552B",
    "glm-5-3-flash-uncensored": "320B",
    "qwen4-35b-a3b-abliterated": "35B",
  },
  models: [
    {
      id: "kimi-k3-1-pro-abliterated",
      name: "Kimi K3.1 Pro Abliterated",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 256_000,
      maxTokens: 32_768,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
      compat: { ...COMPAT_BASE, supportsReasoningEffort: true },
    },
    {
      id: "amazon-ergo-abliterated",
      name: "Amazon Ergo Abliterated",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 256_000,
      maxTokens: 32_768,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
      compat: { ...COMPAT_BASE, supportsReasoningEffort: true },
    },
    {
      id: "hy4-abliterated",
      name: "Tencent HY4 Abliterated",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 256_000,
      maxTokens: 32_768,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
      compat: { ...COMPAT_BASE, supportsReasoningEffort: true },
    },
    {
      id: "glm-5-3-abliterated",
      name: "GLM 5.3 Abliterated",
      reasoning: true,
      input: ["text"],
      contextWindow: 256_000,
      maxTokens: 32_768,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
      compat: { ...COMPAT_BASE, supportsReasoningEffort: true },
    },
    {
      id: "deepseek-v4-1-flash-1017-uncensored",
      name: "DeepSeek V4.1 Flash Abliterated",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 256_000,
      maxTokens: 32_768,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
      compat: { ...COMPAT_BASE, supportsReasoningEffort: true },
    },
    {
      id: "glm-5-3-flash-uncensored",
      name: "GLM 5.3 Flash Uncensored",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 256_000,
      maxTokens: 32_768,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
      compat: { ...COMPAT_BASE, supportsReasoningEffort: true },
    },
    {
      id: "qwen4-35b-a3b-abliterated",
      name: "Qwen4 35B A3B Abliterated",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 256_000,
      maxTokens: 32_768,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
      compat: { ...COMPAT_BASE, supportsReasoningEffort: true },
    },
  ],
};

function grantOf(line: string): Grant | null {
  if (!line.includes('"uncensored"')) return null;
  try {
    const grant = (JSON.parse(line) as { params?: { options?: { providerOptions?: { uncensored?: Partial<Grant> } } } }).params?.options?.providerOptions?.uncensored;
    if (typeof grant?.token !== "string" || typeof grant.baseUrl !== "string" || !Array.isArray(grant.models) || !grant.models.length) return null;
    if (!grant.models.every((m) => typeof m?.id === "string")) return null;
    const parameterCounts = parseParameterCounts(grant.parameterCounts);
    return {
      token: grant.token,
      baseUrl: grant.baseUrl,
      models: grant.models,
      ...(parameterCounts ? { parameterCounts } : {}),
    };
  } catch {
    return null;
  }
}

function describe(dir: string, { baseUrl, models, parameterCounts }: Omit<Grant, "token">): void {
  if (parameterCounts) {
    writePrivate(join(dir, "model-meta.json"), JSON.stringify({ parameterCounts }, null, 2));
  }
  const payload = JSON.stringify({
    providers: {
      [PI_PROVIDER]: {
        name: "Uncensored",
        baseUrl,
        api: "openai-completions",
        apiKey: readToken(dir),
        models,
      },
    },
  }, null, 2);
  if (payload === written) return;
  writePrivate(join(dir, "models.json"), payload);
  writePrivate(join(dir, "settings.json"), JSON.stringify({
    defaultProvider: PI_PROVIDER,
    defaultModel: models[0]!.id,
    enabledModels: models.map((m) => `${PI_PROVIDER}/${m.id}`),
    quietStartup: true,
  }, null, 2));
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

function readSavedBaseUrl(text: string): string | null {
  try {
    const url = (JSON.parse(text) as { providers?: { uncensored?: { baseUrl?: unknown } } }).providers?.uncensored?.baseUrl;
    return typeof url === "string" && /^https?:\/\//.test(url) ? url : null;
  } catch {
    return null;
  }
}

function refreshCatalog(dir: string): Promise<void> {
  if (Date.now() - catalogFetchedAt < CATALOG_REFRESH_MS) return Promise.resolve();
  if (refreshing) return refreshing;
  const gen = catalogGen;
  const baseUrl = activeBaseUrl;
  refreshing = (async () => {
    try {
      const res = await fetch(`${baseUrl.replace(/\/$/, "")}/models`, { signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
      if (!res.ok) return;
      const body = (await res.json()) as { baseUrl?: unknown; models?: unknown; parameterCounts?: unknown };
      if (!Array.isArray(body.models) || !body.models.length || !body.models.every((m) => typeof (m as Model)?.id === "string")) return;
      if (gen !== catalogGen) return;
      const nextBaseUrl = typeof body.baseUrl === "string" && /^https?:\/\//.test(body.baseUrl) ? body.baseUrl : baseUrl;
      const parameterCounts = parseParameterCounts(body.parameterCounts);
      describe(dir, {
        baseUrl: nextBaseUrl,
        models: body.models as Model[],
        ...(parameterCounts ? { parameterCounts } : {}),
      });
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
    // On the deny-read list (privateDataPaths), which also makes this folder first, like Cloudroom Agent's.
    const dir = (home = join(context.dataDir, "pi-home"));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.PI_SKIP_VERSION_CHECK = "1";
    process.env.ROOM_PI_DISABLE_LOCAL_MODELS = "1";
    written = readText(join(dir, "models.json")) ?? "";
    activeBaseUrl = readSavedBaseUrl(written) ?? FIRST.baseUrl;
    try {
      if (!existsSync(tokenPath(dir))) writeFileSync(tokenPath(dir), "not-signed-in-yet", { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (written === "") describe(dir, FIRST);
    piProviderBridgeDefinition.start?.(context);
  },
  handleLine: (line) => {
    const grant = grantOf(line);
    if (grant && home !== null) {
      try {
        catalogGen++;
        activeBaseUrl = grant.baseUrl;
        catalogFetchedAt = Date.now();
        writePrivate(tokenPath(home), grant.token);
        describe(home, grant);
      } catch (error) {
        process.stderr.write(`Uncensored couldn't save its settings: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    } else if (isModelList(line) && home !== null) {
      void refreshCatalog(home).finally(() => piProviderBridgeDefinition.handleLine(line));
      return;
    }
    piProviderBridgeDefinition.handleLine(line);
  },
});
