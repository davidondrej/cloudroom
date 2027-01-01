import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  experimental_createPiLocalModelChecker as createPiLocalModelChecker,
  experimental_isLocalProviderId as isLocalProviderId,
  type AvailableModel,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  createPiModelContextWindowResolverFrom,
  type PiModelContextWindowResolver,
} from "../delta-translation.js";
import { buildPiAvailableModels, type PiCatalogModel } from "../model-list.js";

const THINKING_LEVEL_LADDER = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

const REPLACEMENT_UNCENSORED_MODEL =
  "uncensored/deepseek-v4-1-flash-1214-uncensored";

/** Retired Uncensored model IDs still referenced by older threads and loops. */
const RETIRED_MODEL_REDIRECTS: Readonly<Record<string, string>> = {
  "uncensored/deepseek-v4-1-flash-1017-uncensored":
    REPLACEMENT_UNCENSORED_MODEL,
  "uncensored/e2ee-deepseek-v4-1-flash-1017-abliterated":
    REPLACEMENT_UNCENSORED_MODEL,
  "uncensored/qwen4-35b-a3b-abliterated": REPLACEMENT_UNCENSORED_MODEL,
};

export interface PiRpcModel {
  id: string;
  name?: string;
  provider: string;
  baseUrl?: string;
  input?: unknown;
  reasoning?: boolean;
  contextWindow?: number;
  thinkingLevelMap?: Record<string, string | null | undefined>;
  compat?: unknown;
}

export interface PiCatalogModelList {
  models: AvailableModel[];
  selectedOnlyModels: AvailableModel[];
}

export interface PiCatalogSnapshot {
  raw: PiRpcModel[];
  available: PiCatalogModelList;
}

export interface CatalogScope {
  scopedModelIds: string[];
  defaultModelId?: string;
}

interface PiModelSidecarMeta {
  parameterCounts?: Readonly<Record<string, string>>;
  modelInfo?: Readonly<
    Record<string, NonNullable<AvailableModel["modelInfo"]>>
  >;
}

export function currentPiModel(modelId: string): string {
  return RETIRED_MODEL_REDIRECTS[modelId] ?? modelId;
}

export function getSupportedThinkingLevels(
  model: Pick<
    PiRpcModel,
    "provider" | "reasoning" | "thinkingLevelMap" | "compat"
  >,
): string[] {
  if (!model.reasoning) return ["off"];
  const compat =
    typeof model.compat === "object" && model.compat !== null
      ? (model.compat as {
          supportsReasoningEffort?: unknown;
          thinkingFormat?: unknown;
          supportsThinkingTokenBudget?: unknown;
        })
      : undefined;
  const format = compat?.thinkingFormat;
  if (
    isLocalProviderId(model.provider) &&
    compat?.supportsReasoningEffort === false &&
    (!format || format === "openai") &&
    compat?.supportsThinkingTokenBudget !== true
  ) {
    return ["off"];
  }
  return THINKING_LEVEL_LADDER.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === "xhigh" || level === "max") return mapped !== undefined;
    return true;
  });
}

function normalizeWindowsMountPath(rawPath: string): string {
  if (
    !rawPath.startsWith("/") ||
    rawPath.startsWith("//") ||
    rawPath.includes("\\")
  ) {
    return rawPath;
  }
  const hit = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(rawPath);
  const drive = hit?.[1];
  if (!drive) return rawPath;
  return `${drive.toUpperCase()}:\\${hit[2]?.replaceAll("/", "\\") ?? ""}`;
}

export function piAgentDir(env: NodeJS.ProcessEnv): string {
  let configured = env.PI_CODING_AGENT_DIR;
  if (!configured) return join(homedir(), ".pi", "agent");
  if (process.platform === "win32") {
    configured = normalizeWindowsMountPath(configured);
  }
  if (configured === "~") return homedir();
  if (
    configured.startsWith("~/") ||
    (process.platform === "win32" && configured.startsWith("~\\"))
  ) {
    return join(homedir(), configured.slice(2));
  }
  return configured.startsWith("file://")
    ? fileURLToPath(configured)
    : configured;
}

export function resolveModelsJsonPath(
  cwd: string,
  env: NodeJS.ProcessEnv,
): string {
  const modelsPath = join(piAgentDir(env), "models.json");
  try {
    return resolve(realpathSync(cwd), modelsPath);
  } catch {
    return resolve(cwd, modelsPath);
  }
}

export function statFileStamp(filePath: string): string | null {
  try {
    const stats = statSync(filePath);
    return `${stats.size}:${stats.mtimeMs}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : null;
  }
}

function parseCreditsEntry(
  raw: unknown,
): NonNullable<AvailableModel["modelInfo"]>["creditsPer1M"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const input = rec["input"];
  const output = rec["output"];
  if (
    typeof input !== "number" ||
    !Number.isFinite(input) ||
    input < 0 ||
    typeof output !== "number" ||
    !Number.isFinite(output) ||
    output < 0
  ) {
    return undefined;
  }
  const cached = rec["cachedInput"];
  return {
    input,
    output,
    ...(typeof cached === "number" && Number.isFinite(cached) && cached >= 0
      ? { cachedInput: cached }
      : {}),
  };
}

function parseSingleModelInfo(
  raw: unknown,
): NonNullable<AvailableModel["modelInfo"]> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const item = raw as Record<string, unknown>;
  const info: NonNullable<AvailableModel["modelInfo"]> = {};
  if (typeof item["creator"] === "string" && item["creator"].trim()) {
    info.creator = item["creator"].trim();
  }
  if (typeof item["parameters"] === "string" && item["parameters"].trim()) {
    info.parameters = item["parameters"].trim();
  }
  const ctx = item["contextWindow"];
  if (typeof ctx === "number" && Number.isInteger(ctx) && ctx > 0) {
    info.contextWindow = ctx;
  }
  if (typeof item["vision"] === "boolean") info.vision = item["vision"];
  if (typeof item["zeroDataRetention"] === "boolean") {
    info.zeroDataRetention = item["zeroDataRetention"];
  }
  const credits = parseCreditsEntry(item["creditsPer1M"]);
  if (credits) info.creditsPer1M = credits;
  if (typeof item["newUntil"] === "string" && item["newUntil"].trim()) {
    info.newUntil = item["newUntil"].trim();
  }
  if (typeof item["selfhosted"] === "boolean") {
    info.selfhosted = item["selfhosted"];
  }
  return Object.keys(info).length > 0 ? info : undefined;
}

function loadSidecarModelMeta(
  modelsJsonPath: string,
): PiModelSidecarMeta | undefined {
  try {
    const raw = JSON.parse(
      readFileSync(join(modelsJsonPath, "..", "model-meta.json"), "utf8"),
    ) as { parameterCounts?: unknown; modelInfo?: unknown };

    let parameterCounts: Record<string, string> | undefined;
    if (
      raw?.parameterCounts &&
      typeof raw.parameterCounts === "object" &&
      !Array.isArray(raw.parameterCounts)
    ) {
      const counts: Record<string, string> = {};
      for (const [id, value] of Object.entries(
        raw.parameterCounts as Record<string, unknown>,
      )) {
        if (typeof value === "string" && value.trim().length > 0) {
          counts[id] = value.trim();
        }
      }
      if (Object.keys(counts).length > 0) parameterCounts = counts;
    }

    let modelInfo:
      | Record<string, NonNullable<AvailableModel["modelInfo"]>>
      | undefined;
    if (
      raw?.modelInfo &&
      typeof raw.modelInfo === "object" &&
      !Array.isArray(raw.modelInfo)
    ) {
      const parsed: Record<
        string,
        NonNullable<AvailableModel["modelInfo"]>
      > = {};
      for (const [id, entry] of Object.entries(
        raw.modelInfo as Record<string, unknown>,
      )) {
        const info = parseSingleModelInfo(entry);
        if (info) parsed[id] = info;
      }
      if (Object.keys(parsed).length > 0) modelInfo = parsed;
    }

    if (!parameterCounts && !modelInfo) return undefined;
    return {
      ...(parameterCounts ? { parameterCounts } : {}),
      ...(modelInfo ? { modelInfo } : {}),
    };
  } catch {
    return undefined;
  }
}

export function formatCatalogSnapshot(
  raw: PiRpcModel[],
  modelsPath: string,
  scope: CatalogScope | undefined,
): PiCatalogSnapshot {
  const meta = loadSidecarModelMeta(modelsPath);
  const isLocalModel = createPiLocalModelChecker(modelsPath);
  const catalogModels: PiCatalogModel[] = [];

  for (const model of raw) {
    if (
      typeof model.id !== "string" ||
      model.id.length === 0 ||
      typeof model.provider !== "string" ||
      model.provider.length === 0
    ) {
      process.stderr.write(
        `pi bridge: skipped an incomplete model from provider "${String(model.provider)}"\n`,
      );
      continue;
    }
    const parameterCount = meta?.parameterCounts?.[model.id];
    const modelInfo = meta?.modelInfo?.[model.id];
    const localOnly = isLocalModel(model.provider, model.id, model.baseUrl);
    catalogModels.push({
      id: model.id,
      name: typeof model.name === "string" ? model.name : model.id,
      provider: model.provider,
      input: Array.isArray(model.input)
        ? model.input.filter((x): x is string => typeof x === "string")
        : [],
      reasoning: model.reasoning === true,
      supportedThinkingLevels: getSupportedThinkingLevels(model),
      ...(localOnly ? { localOnly: true } : {}),
      ...(parameterCount ? { parameterCount } : {}),
      ...(modelInfo ? { modelInfo } : {}),
    });
  }

  return {
    raw,
    available: buildPiAvailableModels({
      models: catalogModels,
      scopedModelIds: scope?.scopedModelIds,
      preferredDefaultId: scope?.defaultModelId,
    }),
  };
}

export function createLiveContextWindowResolver(): {
  resolve: PiModelContextWindowResolver;
  learn(models: readonly PiRpcModel[]): void;
} {
  const known = new Map<string, PiRpcModel>();
  let current = createPiModelContextWindowResolverFrom([]);
  return {
    resolve: (lastAssistant) => current(lastAssistant),
    learn(models) {
      let updated = false;
      for (const model of models) {
        if (typeof model.contextWindow !== "number") continue;
        const key = `${model.provider}\0${model.id}`;
        const existing = known.get(key);
        if (
          existing === undefined ||
          existing.contextWindow !== model.contextWindow
        ) {
          known.set(key, model);
          updated = true;
        }
      }
      if (updated) {
        current = createPiModelContextWindowResolverFrom(
          [...known.values()].map((m) => ({
            id: m.id,
            provider: m.provider,
            contextWindow: m.contextWindow,
          })),
        );
      }
    },
  };
}
