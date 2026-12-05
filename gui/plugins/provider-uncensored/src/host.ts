import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { experimental_defineProviderBridge } from "@cloudroom/plugin-sdk/provider-bridge";
import { piProviderBridgeDefinition } from "room-plugin-provider-pi/src/bridge/bridge.js";

// Uncensored runs Pi in its own isolated home directory (mirroring provider-cloudroom-agent/src/host.ts), offering
// only the curated Venice Private ZDR models through Cloudroom's OpenAI-compatible proxy.

const PI_PROVIDER = "uncensored";
let home: string | null = null;
let written = "";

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
type Grant = { token: string; baseUrl: string; models: Model[] };

const COMPAT_BASE = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsUsageInStreaming: true,
  supportsStrictMode: false,
  maxTokensField: "max_completion_tokens",
};

const FIRST: Omit<Grant, "token"> = {
  baseUrl: "https://www.cloudroom.dev/api/uncensored/v1",
  models: [
    {
      id: "deepseek-v4-1-flash-1017-uncensored",
      name: "DeepSeek V4.1 Flash Uncensored",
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
      id: "e2ee-deepseek-v4-1-flash-1017-abliterated",
      name: "DeepSeek V4.1 Flash Abliterated (TEE)",
      reasoning: true,
      input: ["text"],
      contextWindow: 256_000,
      maxTokens: 32_768,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null },
      compat: { ...COMPAT_BASE, supportsReasoningEffort: false },
    },
  ],
};

function grantOf(line: string): Grant | null {
  if (!line.includes('"uncensored"')) return null;
  try {
    const grant = (JSON.parse(line) as { params?: { options?: { providerOptions?: { uncensored?: Partial<Grant> } } } }).params?.options?.providerOptions?.uncensored;
    if (typeof grant?.token !== "string" || typeof grant.baseUrl !== "string" || !Array.isArray(grant.models) || !grant.models.length) return null;
    if (!grant.models.every((m) => typeof m?.id === "string")) return null;
    return grant as Grant;
  } catch {
    return null;
  }
}

function describe(dir: string, { baseUrl, models }: Omit<Grant, "token">): void {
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

export const experimental_providerBridge = experimental_defineProviderBridge({
  ...piProviderBridgeDefinition,
  start: (context) => {
    const dir = (home = join(context.dataDir, "pi-home"));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    process.env.PI_CODING_AGENT_DIR = dir;
    process.env.PI_SKIP_VERSION_CHECK = "1";
    process.env.ROOM_PI_DISABLE_LOCAL_MODELS = "1";
    written = readText(join(dir, "models.json")) ?? "";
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
        writePrivate(tokenPath(home), grant.token);
        describe(home, grant);
      } catch (error) {
        process.stderr.write(`Uncensored couldn't save its settings: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    piProviderBridgeDefinition.handleLine(line);
  },
});
