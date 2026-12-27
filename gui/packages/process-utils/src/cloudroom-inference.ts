import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { findCliExecutable } from "./index.js";
import { hermesHome } from "./windows.js";

/** Open-source harnesses that automatically receive Cloudroom Inference locally when signed in. */
export const CLOUDROOM_INFERENCE_PROVIDERS = [
  "pi",
  "acp-opencode",
  "acp-kilo",
  "acp-hermes-agent",
  "acp-a0lite",
  "acp-omp",
  "acp-kimi",
] as const;

export type CloudroomInferenceProviderId =
  (typeof CLOUDROOM_INFERENCE_PROVIDERS)[number];

const PROVIDER_SET: ReadonlySet<string> = new Set(CLOUDROOM_INFERENCE_PROVIDERS);
export const CLOUDROOM_INFERENCE_ENV_KEY = "CLOUDROOM_INFERENCE_KEY";
const OMP_PROFILE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;

export interface CloudroomInferenceModel {
  id: string;
  name: string;
  reasoning: boolean;
  input: string[];
  contextWindow: number;
  maxTokens: number;
  cost?: Record<string, number>;
  compat?: Record<string, unknown>;
  thinkingLevelMap?: Record<string, string | null>;
  inputLimits?: Record<string, unknown>;
}

export interface CloudroomInferenceGrant {
  token: string;
  baseUrl: string;
  models: CloudroomInferenceModel[];
}

export function supportsCloudroomInference(
  providerId: string,
): providerId is CloudroomInferenceProviderId {
  return PROVIDER_SET.has(providerId);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function toModel(raw: unknown): CloudroomInferenceModel | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id.trim()) return null;
  const id = raw.id.trim();
  // "Auto" until 2026-12-27. The website still lists it for older apps.
  if (id === "cloudroom-agent") return null;
  return {
    id,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id,
    reasoning: raw.reasoning !== false,
    input: Array.isArray(raw.input)
      ? raw.input.filter((x): x is string => typeof x === "string")
      : ["text", "image"],
    contextWindow:
      typeof raw.contextWindow === "number" && raw.contextWindow > 0
        ? Math.floor(raw.contextWindow)
        : 256_000,
    maxTokens:
      typeof raw.maxTokens === "number" && raw.maxTokens > 0
        ? Math.floor(raw.maxTokens)
        : 16_000,
    cost: isRecord(raw.cost)
      ? (raw.cost as Record<string, number>)
      : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ...(isRecord(raw.compat) ? { compat: raw.compat } : {}),
    ...(isRecord(raw.thinkingLevelMap)
      ? { thinkingLevelMap: raw.thinkingLevelMap as Record<string, string | null> }
      : {}),
    ...(isRecord(raw.inputLimits) ? { inputLimits: raw.inputLimits } : {}),
  };
}

export function parseCloudroomInferenceGrant(
  raw: unknown,
): CloudroomInferenceGrant | null {
  if (!isRecord(raw)) return null;
  const token = typeof raw.token === "string" ? raw.token.trim() : "";
  const baseUrl =
    typeof raw.baseUrl === "string" ? raw.baseUrl.trim().replace(/\/+$/u, "") : "";
  if (!token || !/^https?:\/\//u.test(baseUrl)) return null;
  const rawModels = Array.isArray(raw.models)
    ? raw.models
    : raw.model
      ? [raw.model]
      : [];
  const models = rawModels
    .map(toModel)
    .filter((m): m is CloudroomInferenceModel => m !== null);
  return models.length > 0 ? { token, baseUrl, models } : null;
}

export const cloudroomOpenAiBaseUrl = (baseUrl: string): string =>
  `${baseUrl.replace(/\/+$/u, "")}/v1`;

export function buildPiCloudroomProviderEnv(
  grant: CloudroomInferenceGrant,
): Record<string, string> {
  return {
    ROOM_PI_CLOUDROOM_PROVIDER: JSON.stringify({
      id: "cloudroom",
      name: "Cloudroom",
      baseUrl: grant.baseUrl,
      apiKey: grant.token,
      api: "anthropic-messages",
      models: grant.models,
    }),
  };
}

/** Builds OPENCODE_CONFIG_CONTENT (opencode) or KILO_CONFIG_CONTENT (Kilo Code) + CLOUDROOM_INFERENCE_KEY. */
export function buildOpenCodeCloudroomEnv(
  grant: CloudroomInferenceGrant,
  existingConfigContent?: string,
  configEnvKey: "OPENCODE_CONFIG_CONTENT" | "KILO_CONFIG_CONTENT" = "OPENCODE_CONFIG_CONTENT",
): Record<string, string> {
  let root: Record<string, unknown> = {};
  if (existingConfigContent?.trim()) {
    try {
      const parsed = JSON.parse(existingConfigContent);
      if (isRecord(parsed)) root = { ...parsed };
    } catch {
      // Ignore malformed existing config env and provide our own.
    }
  }
  const providers = isRecord(root.provider) ? { ...root.provider } : {};
  if (!Object.prototype.hasOwnProperty.call(providers, "cloudroom")) {
    const models: Record<string, unknown> = {};
    for (const m of grant.models) {
      models[m.id] = {
        name: m.name,
        reasoning: m.reasoning,
        tool_call: true,
        limit: { context: m.contextWindow, output: m.maxTokens },
        modalities: {
          input: m.input.includes("image") ? ["text", "image"] : ["text"],
          output: ["text"],
        },
      };
    }
    providers.cloudroom = {
      name: "Cloudroom",
      npm: "@ai-sdk/openai-compatible",
      options: {
        baseURL: cloudroomOpenAiBaseUrl(grant.baseUrl),
        apiKey: `{env:${CLOUDROOM_INFERENCE_ENV_KEY}}`,
      },
      models,
    };
  }
  root.provider = providers;
  return {
    [CLOUDROOM_INFERENCE_ENV_KEY]: grant.token,
    [configEnvKey]: JSON.stringify(root),
  };
}

export function buildA0LiteCloudroomEnv(
  grant: CloudroomInferenceGrant,
): Record<string, string> {
  return {
    [CLOUDROOM_INFERENCE_ENV_KEY]: grant.token,
    CLOUDROOM_INFERENCE_URL: cloudroomOpenAiBaseUrl(grant.baseUrl),
    CLOUDROOM_INFERENCE_MODELS: grant.models.map((m) => m.id).join(","),
  };
}

// ---- Key-scoped YAML `providers.cloudroom` editor (Hermes & omp) ----

function editYamlCloudroomProvider(
  text: string,
  buildBlock: ((pad: string) => string[]) | null,
): string {
  const lines = text.split(/\r?\n/u);
  const pIdx = lines.findIndex((l) =>
    /^providers\s*:\s*(\{\s*\})?\s*(#.*)?$/u.test(l),
  );
  if (pIdx === -1) {
    if (!buildBlock) return text;
    const prefix = text.trimEnd();
    return `${prefix ? `${prefix}\n\n` : ""}providers:\n${buildBlock("  ").join("\n")}\n`;
  }
  let end = pIdx + 1;
  let childIndent: number | null = null;
  while (end < lines.length) {
    const s = lines[end]!.trim();
    const ind = lines[end]!.length - lines[end]!.trimStart().length;
    if (s && !s.startsWith("#")) {
      if (ind === 0) break;
      childIndent ??= ind;
    }
    end += 1;
  }
  const padLen = childIndent ?? 2;
  const pad = " ".repeat(padLen);
  let cStart = -1;
  let cEnd = -1;
  for (let i = pIdx + 1; i < end; i += 1) {
    const s = lines[i]!.trim();
    const ind = lines[i]!.length - lines[i]!.trimStart().length;
    if (s && !s.startsWith("#") && ind === padLen && /^["']?cloudroom["']?\s*:/iu.test(s)) {
      cStart = i;
      cEnd = i + 1;
      while (cEnd < end) {
        const cs = lines[cEnd]!.trim();
        const ci = lines[cEnd]!.length - lines[cEnd]!.trimStart().length;
        if (cs && ci <= padLen) break;
        cEnd += 1;
      }
      while (cEnd > cStart + 1 && !lines[cEnd - 1]!.trim()) cEnd -= 1;
      break;
    }
  }
  if (cStart !== -1) {
    const owned = lines.slice(cStart, cEnd).join("\n").includes(CLOUDROOM_INFERENCE_ENV_KEY);
    if (!owned) return text;
    if (!buildBlock) {
      lines.splice(cStart, cEnd - cStart);
      const remaining = lines.slice(pIdx + 1, end - (cEnd - cStart));
      if (!remaining.some((l) => l.trim() && !l.trim().startsWith("#"))) {
        lines.splice(pIdx, 1);
      }
    } else {
      lines.splice(cStart, cEnd - cStart, ...buildBlock(pad));
    }
  } else if (buildBlock) {
    if (/\{\s*\}/u.test(lines[pIdx]!)) lines[pIdx] = "providers:";
    let ins = end;
    while (ins > pIdx + 1 && !lines[ins - 1]!.trim()) ins -= 1;
    lines.splice(ins, 0, ...buildBlock(pad));
  } else {
    return text;
  }
  const out = lines.join("\n").replace(/\n{3,}/gu, "\n\n").trimEnd();
  return out ? `${out}\n` : "";
}

/** Strips Cloudroom Inference's managed `providers.cloudroom` entry from YAML (Hermes/omp). */
export const stripCloudroomYamlProvider = (text: string): string =>
  editYamlCloudroomProvider(text, null);

// ---- Section-scoped TOML editor (Kimi Code) ----

const isManagedKimiProvider = (sec: readonly string[]): boolean =>
  /^\s*\[providers\.cloudroom\]\s*(?:#.*)?$/u.test(sec[0]!) &&
  sec.slice(1).some((l) => /^\s*api_key_env\s*=\s*["']CLOUDROOM_INFERENCE_KEY["']/u.test(l));

const isManagedKimiModel = (sec: readonly string[]): boolean =>
  /^\s*\[models\.(?:"cloudroom\/[^"]+"|'cloudroom\/[^']+')\]\s*(?:#.*)?$/u.test(sec[0]!) &&
  sec.slice(1).some((l) => /^\s*provider\s*=\s*["']cloudroom["']/u.test(l));

function editKimiCloudroomToml(
  text: string,
  grant: CloudroomInferenceGrant | null,
): string {
  const root: string[] = [];
  const sections: string[][] = [];
  let current: string[] | null = null;
  for (const line of text.split(/\r?\n/u)) {
    if (/^\s*\[.+\]\s*(?:#.*)?$/u.test(line)) {
      current = [line];
      sections.push(current);
    } else if (current === null) {
      root.push(line);
    } else {
      current.push(line);
    }
  }
  const hasCustomCloudroom = sections.some(
    (sec) => /^\s*\[providers\.cloudroom\]\s*(?:#.*)?$/u.test(sec[0]!) && !isManagedKimiProvider(sec),
  );
  if (hasCustomCloudroom) return text;

  const kept = sections.filter(
    (sec) => !isManagedKimiProvider(sec) && !isManagedKimiModel(sec),
  );
  if (!grant) {
    const cleanRoot = root.filter((l) => !/^\s*default_model\s*=\s*["']cloudroom\//u.test(l));
    const parts = [cleanRoot.join("\n").trim(), ...kept.map((s) => s.join("\n").trim())].filter(Boolean);
    return parts.length ? `${parts.join("\n\n")}\n` : "";
  }

  // Only seed default_model when missing, empty, or the retired Auto we seeded; never overwrite a user's chosen model.
  const isAuto = (l: string) => /^\s*default_model\s*=\s*"cloudroom\/cloudroom-agent"/u.test(l);
  const hasDefault = root.some((l) => /^\s*default_model\s*=\s*["'][^"']+["']/u.test(l) && !isAuto(l));
  if (!hasDefault) {
    const defLine = `default_model = ${JSON.stringify(`cloudroom/${grant.models[0]!.id}`)}`;
    const emptyIdx = root.findIndex((l) => /^\s*default_model\s*=\s*["']["']/u.test(l) || isAuto(l));
    if (emptyIdx !== -1) root[emptyIdx] = defLine;
    else root.unshift(defLine);
  }
  const added: string[][] = [
    [
      "[providers.cloudroom]",
      'type = "openai"',
      'display_name = "Cloudroom"',
      `base_url = ${JSON.stringify(cloudroomOpenAiBaseUrl(grant.baseUrl))}`,
      `api_key_env = ${JSON.stringify(CLOUDROOM_INFERENCE_ENV_KEY)}`,
    ],
    ...grant.models.map((m) => [
      `[models.${JSON.stringify(`cloudroom/${m.id}`)}]`,
      'provider = "cloudroom"',
      `model = ${JSON.stringify(m.id)}`,
      `display_name = ${JSON.stringify(m.name)}`,
      `max_context_size = ${m.contextWindow}`,
    ]),
  ];
  const parts = [root.join("\n").trim(), ...[...kept, ...added].map((s) => s.join("\n").trim())].filter(Boolean);
  return `${parts.join("\n\n")}\n`;
}

/** Strips Cloudroom Inference's managed sections (and cloudroom/ default_model) from Kimi config.toml. */
export const stripCloudroomKimiToml = (text: string): string =>
  editKimiCloudroomToml(text, null);

// ---- Atomic config file sync helpers ----

async function syncFile(
  path: string | undefined,
  createWhenMissing: boolean,
  transform: (existing: string) => string,
): Promise<boolean> {
  if (!path) return false;
  let targetPath = path;
  let existing = "";
  if (existsSync(path)) {
    targetPath = await realpath(path).catch(() => path);
    existing = await readFile(targetPath, "utf8").catch(() => "");
  } else if (!createWhenMissing) {
    return false;
  }
  const next = transform(existing);
  if (next === existing) return false;
  await mkdir(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.cloudroom-${process.pid}-${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, next, { mode: 0o600 });
    await rename(tmp, targetPath);
    return true;
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

export function syncHermesCloudroomConfig(
  grant: CloudroomInferenceGrant | null,
  configPath?: string,
): Promise<boolean> {
  const path =
    configPath ??
    (grant
      ? findCliExecutable("hermes")
        ? join(hermesHome(), "config.yaml")
        : undefined
      : join(hermesHome(), "config.yaml"));
  return syncFile(path, grant !== null, (existing) => {
    if (existing.trimStart().startsWith("{")) return existing;
    return editYamlCloudroomProvider(
      existing,
      grant
        ? (pad) => [
            `${pad}cloudroom:`,
            `${pad}${pad}name: Cloudroom`,
            `${pad}${pad}base_url: ${cloudroomOpenAiBaseUrl(grant.baseUrl)}`,
            `${pad}${pad}key_env: ${CLOUDROOM_INFERENCE_ENV_KEY}`,
            `${pad}${pad}api_mode: chat_completions`,
            `${pad}${pad}discover_models: false`,
            `${pad}${pad}models:`,
            ...grant.models.map((m) => `${pad}${pad}${pad}- ${m.id}`),
          ]
        : null,
    );
  });
}

function ompAgentDir(): string {
  const profile =
    process.env.OMP_PROFILE !== undefined
      ? process.env.OMP_PROFILE.trim()
      : process.env.PI_PROFILE?.trim();
  if (profile && profile !== "default" && OMP_PROFILE_PATTERN.test(profile)) {
    return join(homedir(), ".omp", "profiles", profile, "agent");
  }
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (!configured) return join(homedir(), ".omp", "agent");
  return configured === "~"
    ? homedir()
    : configured.startsWith("~/") || configured.startsWith("~\\")
      ? join(homedir(), configured.slice(2))
      : configured;
}

export function syncOmpCloudroomConfig(
  grant: CloudroomInferenceGrant | null,
  modelsPath?: string,
): Promise<boolean> {
  const defaultPath = () => {
    const dir = ompAgentDir();
    const yaml = join(dir, "models.yaml");
    return existsSync(yaml) ? yaml : join(dir, "models.yml");
  };
  const path =
    modelsPath ?? (grant ? (findCliExecutable("omp") ? defaultPath() : undefined) : defaultPath());
  return syncFile(path, grant !== null, (existing) =>
    editYamlCloudroomProvider(
      existing,
      grant
        ? (pad) => [
            `${pad}cloudroom:`,
            `${pad}${pad}baseUrl: ${cloudroomOpenAiBaseUrl(grant.baseUrl)}`,
            `${pad}${pad}api: openai-completions`,
            `${pad}${pad}apiKey: ${CLOUDROOM_INFERENCE_ENV_KEY}`,
            `${pad}${pad}models:`,
            ...grant.models.flatMap((m) => [
              `${pad}${pad}${pad}- id: ${m.id}`,
              `${pad}${pad}${pad}  name: ${JSON.stringify(m.name)}`,
              `${pad}${pad}${pad}  reasoning: ${m.reasoning ? "true" : "false"}`,
              `${pad}${pad}${pad}  contextWindow: ${m.contextWindow}`,
              `${pad}${pad}${pad}  maxTokens: ${m.maxTokens}`,
            ]),
          ]
        : null,
    ),
  );
}

export function syncKimiCloudroomConfig(
  grant: CloudroomInferenceGrant | null,
  configPath?: string,
): Promise<boolean> {
  const defaultPath = join(
    process.env.KIMI_CODE_HOME || join(homedir(), ".kimi-code"),
    "config.toml",
  );
  const path =
    configPath ?? (grant ? (findCliExecutable("kimi") ? defaultPath : undefined) : defaultPath);
  return syncFile(path, grant !== null, (existing) =>
    editKimiCloudroomToml(existing, grant),
  );
}

export async function syncAllLocalCloudroomInferenceConfigs(
  grant: CloudroomInferenceGrant | null,
): Promise<void> {
  await Promise.all([
    syncHermesCloudroomConfig(grant).catch(() => false),
    syncOmpCloudroomConfig(grant).catch(() => false),
    syncKimiCloudroomConfig(grant).catch(() => false),
  ]);
}
