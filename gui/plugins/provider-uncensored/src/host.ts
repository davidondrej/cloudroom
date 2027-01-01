import { randomUUID } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  BRIDGE_JSON_RPC_ERRORS,
  createBridgeIo,
  experimental_defineProviderBridge,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { piProviderBridgeDefinition } from "room-plugin-provider-pi/src/bridge/bridge.js";

// Uncensored runs Pi in its own isolated home directory (mirroring provider-cloudroom-agent/src/host.ts), offering
// only the curated Venice Private ZDR models through Cloudroom's OpenAI-compatible proxy.

const { sendError } = createBridgeIo();
const PI_PROVIDER = "uncensored";
const DEFAULT_MODEL_ID = "deepseek-v4-1-flash-1214-uncensored";
const CATALOG_REFRESH_MS = 60_000;
const CATALOG_TIMEOUT_MS = 3_000;
const PLACEHOLDER_TOKEN = "not-signed-in-yet";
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

function readOptionalFile(
  path: string,
): { exists: true; text: string } | { exists: false } {
  try {
    return { exists: true, text: readFileSync(path, "utf8") };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { exists: false };
    throw error;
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
        if (
          process.platform !== "win32" ||
          !["EPERM", "EACCES", "EBUSY"].includes(code) ||
          tries >= 20
        )
          throw error;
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
  return JSON.stringify(
    { [PI_PROVIDER]: { type: "api_key", key: escapeConfigLiteral(token) } },
    null,
    2,
  );
}

function readStoredAuthKey(text: string): string | null {
  try {
    const entry = (
      JSON.parse(text) as Record<
        string,
        { type?: unknown; key?: unknown } | undefined
      >
    )[PI_PROVIDER];
    return entry?.type === "api_key" &&
      typeof entry.key === "string" &&
      entry.key.length > 0
      ? entry.key
      : null;
  } catch {
    return null;
  }
}

function readLegacySeed(legacyDir: string): string {
  const legacy = readOptionalFile(legacyTokenPath(legacyDir));
  return (legacy.exists ? legacy.text.trim() : "") || PLACEHOLDER_TOKEN;
}

/** Atomically creates `path` only if absent, never exposing a partial/empty file to concurrent readers. */
function writePrivateIfAbsent(path: string, text: string): void {
  const temp = `${path}.${process.pid}.${randomUUID()}.new`;
  try {
    writeFileSync(temp, text, { mode: 0o600 });
    chmodSync(temp, 0o600);
    try {
      linkSync(temp, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (code === "EEXIST") return;
      if (!["EXDEV", "ENOTSUP", "EPERM", "EACCES"].includes(code)) throw error;
    }
    try {
      writeFileSync(path, text, { mode: 0o600, flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

function initAuth(dir: string, legacyDir: string): void {
  const authFile = authPath(dir);
  const existing = readOptionalFile(authFile);
  if (existing.exists) return;
  writePrivateIfAbsent(authFile, formatAuth(readLegacySeed(legacyDir)));
}

function saveGrantAuth(dir: string, token: string): void {
  const authFile = authPath(dir);
  writePrivate(authFile, formatAuth(token));
  const verified = readOptionalFile(authFile);
  if (
    !verified.exists ||
    readStoredAuthKey(verified.text) !== escapeConfigLiteral(token)
  ) {
    throw new Error("Uncensored auth.json verification failed");
  }
}

type Model = { id: string } & Record<string, unknown>;
type ModelInfo = {
  creator?: string;
  parameters?: string;
  contextWindow?: number;
  vision?: boolean;
  zeroDataRetention?: boolean;
  creditsPer1M?: { input: number; output: number; cachedInput?: number };
  newUntil?: string;
  selfhosted?: boolean;
};
type Grant = {
  token: string;
  baseUrl: string;
  models: Model[];
  parameterCounts?: Record<string, string>;
  modelInfo?: Record<string, ModelInfo>;
};

function parseParameterCounts(
  value: unknown,
): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const counts: Record<string, string> = {};
  for (const [id, count] of Object.entries(value as Record<string, unknown>)) {
    if (typeof count === "string" && count.trim().length > 0)
      counts[id] = count.trim();
  }
  return Object.keys(counts).length > 0 ? counts : undefined;
}

function parseModelInfo(value: unknown): Record<string, ModelInfo> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const out: Record<string, ModelInfo> = {};
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const info: ModelInfo = {};
    if (typeof item.creator === "string" && item.creator.trim())
      info.creator = item.creator.trim();
    if (typeof item.parameters === "string" && item.parameters.trim())
      info.parameters = item.parameters.trim();
    if (
      typeof item.contextWindow === "number" &&
      Number.isInteger(item.contextWindow) &&
      item.contextWindow > 0
    ) {
      info.contextWindow = item.contextWindow;
    }
    if (typeof item.vision === "boolean") info.vision = item.vision;
    if (typeof item.zeroDataRetention === "boolean")
      info.zeroDataRetention = item.zeroDataRetention;
    if (
      item.creditsPer1M &&
      typeof item.creditsPer1M === "object" &&
      !Array.isArray(item.creditsPer1M)
    ) {
      const c = item.creditsPer1M as Record<string, unknown>;
      if (
        typeof c.input === "number" &&
        Number.isFinite(c.input) &&
        c.input >= 0 &&
        typeof c.output === "number" &&
        Number.isFinite(c.output) &&
        c.output >= 0
      ) {
        info.creditsPer1M = {
          input: c.input,
          output: c.output,
          ...(typeof c.cachedInput === "number" &&
          Number.isFinite(c.cachedInput) &&
          c.cachedInput >= 0
            ? { cachedInput: c.cachedInput }
            : {}),
        };
      }
    }
    if (typeof item.newUntil === "string" && item.newUntil.trim())
      info.newUntil = item.newUntil.trim();
    if (typeof item.selfhosted === "boolean") info.selfhosted = item.selfhosted;
    if (Object.keys(info).length > 0) out[id] = info;
  }
  return Object.keys(out).length > 0 ? out : undefined;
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
    "deepseek-v4-1-flash-1214-uncensored": "552B",
    "kimi-k3-1-pro-abliterated": "2.8T",
    "arlen-1": "2.7T",
    "glm-5-4-uncensored": "754B",
    "amazon-ergo-abliterated": "1.1T",
    "glm-5-3-flash-uncensored": "320B",
    "glm-5-3-abliterated": "744B",
  },
  modelInfo: {
    "deepseek-v4-1-flash-1214-uncensored": {
      creator: "DeepSeek",
      parameters: "552B",
      contextWindow: 256_000,
      vision: true,
      zeroDataRetention: true,
      creditsPer1M: { input: 234, output: 877, cachedInput: 37 },
      selfhosted: true,
    },
    "kimi-k3-1-pro-abliterated": {
      creator: "Moonshot AI",
      parameters: "2.8T",
      contextWindow: 256_000,
      vision: true,
      zeroDataRetention: true,
      creditsPer1M: { input: 2_450, output: 12_250, cachedInput: 245 },
    },
    "arlen-1": {
      creator: "Abliteration AI",
      parameters: "2.7T",
      contextWindow: 256_000,
      vision: true,
      zeroDataRetention: true,
      creditsPer1M: { input: 4_594, output: 15_313, cachedInput: 459 },
      newUntil: "2027-01-05T09:00:00Z",
    },
    "glm-5-4-uncensored": {
      creator: "Z.ai (Zhipu)",
      parameters: "754B",
      contextWindow: 256_000,
      vision: true,
      zeroDataRetention: true,
      creditsPer1M: { input: 2_820, output: 5_170, cachedInput: 376 },
      newUntil: "2027-01-02T21:00:00Z",
    },
    "amazon-ergo-abliterated": {
      creator: "Amazon",
      parameters: "1.1T",
      contextWindow: 256_000,
      vision: true,
      zeroDataRetention: true,
      creditsPer1M: { input: 2_252, output: 6_757, cachedInput: 68 },
    },
    "glm-5-3-flash-uncensored": {
      creator: "Z.ai (Zhipu)",
      parameters: "320B",
      contextWindow: 256_000,
      vision: true,
      zeroDataRetention: true,
      creditsPer1M: { input: 325, output: 1_082, cachedInput: 65 },
    },
    "glm-5-3-abliterated": {
      creator: "Z.ai (Zhipu)",
      parameters: "744B",
      contextWindow: 256_000,
      vision: false,
      zeroDataRetention: true,
      creditsPer1M: { input: 2_960, output: 5_919, cachedInput: 592 },
    },
  },
  models: [
    {
      id: "deepseek-v4-1-flash-1214-uncensored",
      name: "DeepSeek V4.1 Flash 1214 Uncensored",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 256_000,
      maxTokens: 32_768,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: {
        off: "none",
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: "max",
      },
      compat: { ...COMPAT_BASE, supportsReasoningEffort: true },
    },
    {
      id: "kimi-k3-1-pro-abliterated",
      name: "Kimi K3.1 Pro Abliterated",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 256_000,
      maxTokens: 32_768,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: {
        off: "none",
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: "max",
      },
      compat: { ...COMPAT_BASE, supportsReasoningEffort: true },
    },
    {
      id: "arlen-1",
      name: "Arlen 1",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 256_000,
      maxTokens: 32_768,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: {
        off: "none",
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: "max",
      },
      compat: { ...COMPAT_BASE, supportsReasoningEffort: true },
    },
    {
      id: "glm-5-4-uncensored",
      name: "GLM 5.4 Uncensored",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 256_000,
      maxTokens: 32_768,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: "max",
      },
      compat: { ...COMPAT_BASE, supportsReasoningEffort: true },
    },
    {
      id: "amazon-ergo-abliterated",
      name: "Amazon Ergo Cyber",
      reasoning: true,
      input: ["text", "image"],
      contextWindow: 256_000,
      maxTokens: 32_768,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: {
        off: "none",
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: "max",
      },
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
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: "max",
      },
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
      thinkingLevelMap: {
        off: "none",
        minimal: null,
        low: "low",
        medium: null,
        high: "high",
        xhigh: null,
        max: "max",
      },
      compat: { ...COMPAT_BASE, supportsReasoningEffort: true },
    },
  ],
};

function grantOf(grant?: Partial<Grant>): Grant | null {
  if (
    !grant?.token ||
    typeof grant.token !== "string" ||
    !grant.baseUrl ||
    typeof grant.baseUrl !== "string"
  )
    return null;
  if (
    !Array.isArray(grant.models) ||
    !grant.models.length ||
    !grant.models.every((m) => typeof m?.id === "string")
  )
    return null;
  const parameterCounts = parseParameterCounts(grant.parameterCounts);
  const modelInfo = parseModelInfo(grant.modelInfo);
  return {
    token: grant.token,
    baseUrl: grant.baseUrl,
    models: grant.models,
    ...(parameterCounts ? { parameterCounts } : {}),
    ...(modelInfo ? { modelInfo } : {}),
  };
}

function describe(
  dir: string,
  { baseUrl, models, parameterCounts, modelInfo }: Omit<Grant, "token">,
): void {
  if (parameterCounts || modelInfo) {
    writePrivate(
      join(dir, "model-meta.json"),
      JSON.stringify(
        {
          ...(parameterCounts ? { parameterCounts } : {}),
          ...(modelInfo ? { modelInfo } : {}),
        },
        null,
        2,
      ),
    );
  }
  const payload = JSON.stringify(
    {
      providers: {
        [PI_PROVIDER]: {
          name: "Uncensored",
          baseUrl,
          api: "openai-completions",
          models,
        },
      },
    },
    null,
    2,
  );
  if (payload === written) return;
  writePrivate(join(dir, "models.json"), payload);
  writePrivate(
    join(dir, "settings.json"),
    JSON.stringify(
      {
        defaultProvider: PI_PROVIDER,
        defaultModel:
          models.find((m) => m.id === DEFAULT_MODEL_ID)?.id ?? models[0]!.id,
        enabledModels: models.map((m) => `${PI_PROVIDER}/${m.id}`),
        quietStartup: true,
      },
      null,
      2,
    ),
  );
  written = payload;
}

function savedModelsConfig(text: string): {
  config: Omit<Grant, "token"> | null;
  hasLegacyApiKey: boolean;
} {
  try {
    const provider = (
      JSON.parse(text) as {
        providers?: {
          uncensored?: {
            baseUrl?: unknown;
            models?: unknown;
            apiKey?: unknown;
          };
        };
      }
    ).providers?.uncensored;
    const baseUrl =
      typeof provider?.baseUrl === "string" &&
      /^https?:\/\//.test(provider.baseUrl)
        ? provider.baseUrl
        : null;
    const models =
      Array.isArray(provider?.models) &&
      provider.models.length > 0 &&
      provider.models.every(
        (m) =>
          m && typeof m === "object" && typeof (m as Model).id === "string",
      )
        ? (provider.models as Model[])
        : null;
    return {
      config: baseUrl && models ? { baseUrl, models } : null,
      hasLegacyApiKey: provider?.apiKey !== undefined,
    };
  } catch {
    return { config: null, hasLegacyApiKey: false };
  }
}

function refreshCatalog(dir: string): Promise<void> {
  if (Date.now() - catalogFetchedAt < CATALOG_REFRESH_MS)
    return Promise.resolve();
  if (refreshing) return refreshing;
  const gen = catalogGen;
  const baseUrl = activeBaseUrl;
  refreshing = (async () => {
    try {
      const res = await fetch(`${baseUrl.replace(/\/$/, "")}/models`, {
        signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
      });
      if (!res.ok) return;
      const body = (await res.json()) as {
        baseUrl?: unknown;
        models?: unknown;
        parameterCounts?: unknown;
        modelInfo?: unknown;
      };
      if (
        !Array.isArray(body.models) ||
        !body.models.length ||
        !body.models.every((m) => typeof (m as Model)?.id === "string")
      )
        return;
      if (gen !== catalogGen) return;
      const nextBaseUrl =
        typeof body.baseUrl === "string" && /^https?:\/\//.test(body.baseUrl)
          ? body.baseUrl
          : baseUrl;
      const parameterCounts = parseParameterCounts(body.parameterCounts);
      const modelInfo = parseModelInfo(body.modelInfo);
      describe(dir, {
        baseUrl: nextBaseUrl,
        models: body.models as Model[],
        ...(parameterCounts ? { parameterCounts } : {}),
        ...(modelInfo ? { modelInfo } : {}),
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
    // Keep the auth.json layout in pi-home/v2 so rolling back to older bridges (which read pi-home/token) never
    // hits a stale pi-home/auth.json, while staying inside pi-home on the deny-read list (privateDataPaths).
    const legacyDir = join(context.dataDir, "pi-home");
    const dir = (home = join(legacyDir, "v2"));
    mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.PI_SKIP_VERSION_CHECK = "1";
    process.env.ROOM_PI_DISABLE_LOCAL_MODELS = "1";
    written = readText(join(dir, "models.json")) ?? "";
    const saved = savedModelsConfig(written);
    const legacySaved =
      written === ""
        ? savedModelsConfig(readText(join(legacyDir, "models.json")) ?? "")
        : null;
    const initial = saved.config ?? legacySaved?.config ?? FIRST;
    activeBaseUrl = initial.baseUrl;
    initAuth(dir, legacyDir);
    if (written === "" || !saved.config || saved.hasLegacyApiKey) {
      describe(dir, initial);
    }
    if (
      !(readText(join(dir, "model-meta.json")) ?? "").includes('"modelInfo"')
    ) {
      writePrivate(
        join(dir, "model-meta.json"),
        JSON.stringify(
          {
            parameterCounts: FIRST.parameterCounts,
            modelInfo: FIRST.modelInfo,
          },
          null,
          2,
        ),
      );
    }
    piProviderBridgeDefinition.start?.(context);
  },
  handleLine: (line) => {
    let request: {
      id: string | number;
      method?: string;
      params?: {
        options?: { providerOptions?: { uncensored?: Partial<Grant> } };
      };
    };
    try {
      request = JSON.parse(line);
    } catch {
      return piProviderBridgeDefinition.handleLine(line);
    }
    const grant = grantOf(
      request?.params?.options?.providerOptions?.uncensored,
    );
    // Never let Pi fall back to the last sign-in's token on disk.
    if (request?.method === "turn/start" || request?.method === "turn/steer") {
      if (!grant || !home)
        return sendError(
          request.id,
          BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
          "Uncensored has no valid sign-in. Please sign in again.",
        );
    }
    if (grant && home !== null) {
      try {
        saveGrantAuth(home, grant.token);
        describe(home, grant);
        catalogGen++;
        activeBaseUrl = grant.baseUrl;
        catalogFetchedAt = Date.now();
      } catch {
        return sendError(
          request.id,
          BRIDGE_JSON_RPC_ERRORS.BRIDGE_ERROR,
          "Uncensored couldn't save its settings. Check the folder permissions and try again.",
        );
      }
    } else if (request?.method === "model/list" && home !== null) {
      void refreshCatalog(home).finally(() =>
        piProviderBridgeDefinition.handleLine(line),
      );
      return;
    }
    piProviderBridgeDefinition.handleLine(line);
  },
});
