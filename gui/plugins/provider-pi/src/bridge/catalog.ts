import {
  experimental_isLocalProviderId as isLocalProviderId,
  type AvailableModel,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPiModelContextWindowResolverFrom,
  type PiModelContextWindowResolver,
} from "../delta-translation.js";
import { buildPiAvailableModels, type PiCatalogModel } from "../model-list.js";
import {
  PiRpcChild,
  PiRpcChildExitedError,
  PiRpcRequestTimeoutError,
  buildPiChildEnv,
  formatPiStartupTimeoutError,
  piReadinessTimeoutMs,
} from "./rpc-child.js";
import { buildPiLocalProvidersEnv } from "./local-providers.js";

const EXTENDED_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

interface PiRpcModel {
  id: string;
  name?: string;
  provider: string;
  input?: unknown;
  reasoning?: boolean;
  contextWindow?: number;
  thinkingLevelMap?: Record<string, string | null | undefined>;
  compat?: unknown;
}

const DEEPSEEK_1214 = "uncensored/deepseek-v4-1-flash-1214-uncensored";
/** Retired Uncensored IDs that saved threads and loops still send; web/lib/uncensored.ts maps them too. */
const RETIRED_MODELS: Readonly<Record<string, string>> = {
  "uncensored/deepseek-v4-1-flash-1017-uncensored": DEEPSEEK_1214,
  "uncensored/e2ee-deepseek-v4-1-flash-1017-abliterated": DEEPSEEK_1214,
  "uncensored/qwen4-35b-a3b-abliterated": DEEPSEEK_1214,
};
export const currentPiModel = (model: string): string => RETIRED_MODELS[model] ?? model;

export function getSupportedThinkingLevels(
  model: Pick<PiRpcModel, "provider" | "reasoning" | "thinkingLevelMap" | "compat">,
): string[] {
  if (!model.reasoning) {
    return ["off"];
  }
  const compat =
    typeof model.compat === "object" && model.compat !== null
      ? (model.compat as {
          supportsReasoningEffort?: unknown;
          thinkingFormat?: unknown;
          supportsThinkingTokenBudget?: unknown;
        })
      : undefined;
  const thinkingFormat = compat?.thinkingFormat;
  if (
    isLocalProviderId(model.provider) &&
    compat?.supportsReasoningEffort === false &&
    (!thinkingFormat || thinkingFormat === "openai") &&
    compat?.supportsThinkingTokenBudget !== true
  ) {
    return ["off"];
  }
  return EXTENDED_THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) {
      return false;
    }
    if (level === "xhigh" || level === "max") {
      return mapped !== undefined;
    }
    return true;
  });
}

type PiModelMeta = {
  parameterCounts?: Readonly<Record<string, string>>;
  modelInfo?: Readonly<Record<string, NonNullable<AvailableModel["modelInfo"]>>>;
};

function toCatalogModel(
  model: PiRpcModel,
  meta?: PiModelMeta,
): PiCatalogModel | undefined {
  if (
    typeof model.id !== "string" ||
    model.id.length === 0 ||
    typeof model.provider !== "string" ||
    model.provider.length === 0
  ) {
    return undefined;
  }
  const parameterCount = meta?.parameterCounts?.[model.id];
  const modelInfo = meta?.modelInfo?.[model.id];
  return {
    id: model.id,
    input: Array.isArray(model.input)
      ? model.input.filter(
          (entry): entry is string => typeof entry === "string",
        )
      : [],
    name: typeof model.name === "string" ? model.name : model.id,
    provider: model.provider,
    reasoning: model.reasoning === true,
    supportedThinkingLevels: getSupportedThinkingLevels(model),
    ...(parameterCount ? { parameterCount } : {}),
    ...(modelInfo ? { modelInfo } : {}),
  };
}

export interface PiCatalog {
  listModels(): Promise<{
    models: AvailableModel[];
    selectedOnlyModels: AvailableModel[];
  }>;
  rawModels(): Promise<PiRpcModel[]>;
  probe(): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

const catalogsByCwd = new Map<string, Promise<PiCatalog>>();

function windowsShellPath(path: string): string {
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) {
    return path;
  }
  const match = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(path);
  const drive = match?.[1];
  return drive === undefined
    ? path
    : `${drive.toUpperCase()}:\\${match?.[2]?.replaceAll("/", "\\") ?? ""}`;
}

export function piAgentDir(env: NodeJS.ProcessEnv): string {
  let configured = env.PI_CODING_AGENT_DIR;
  if (!configured) {
    return join(homedir(), ".pi", "agent");
  }
  if (process.platform === "win32") {
    configured = windowsShellPath(configured);
  }
  if (configured === "~") {
    return homedir();
  }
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

function piModelsFilePath(cwd: string, env: NodeJS.ProcessEnv): string {
  const modelsPath = join(piAgentDir(env), "models.json");
  try {
    return resolve(realpathSync(cwd), modelsPath);
  } catch {
    return resolve(cwd, modelsPath);
  }
}

/** Optional sibling metadata file (`model-meta.json`) written by wrappers like provider-uncensored. */
function readModelMeta(modelsPath: string): PiModelMeta | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(modelsPath, "..", "model-meta.json"), "utf8")) as {
      parameterCounts?: unknown;
      modelInfo?: unknown;
    };
    let parameterCounts: Record<string, string> | undefined;
    if (raw?.parameterCounts && typeof raw.parameterCounts === "object" && !Array.isArray(raw.parameterCounts)) {
      const counts: Record<string, string> = {};
      for (const [id, value] of Object.entries(raw.parameterCounts as Record<string, unknown>)) {
        if (typeof value === "string" && value.trim().length > 0) counts[id] = value.trim();
      }
      if (Object.keys(counts).length > 0) parameterCounts = counts;
    }
    let modelInfo: Record<string, NonNullable<AvailableModel["modelInfo"]>> | undefined;
    if (raw?.modelInfo && typeof raw.modelInfo === "object" && !Array.isArray(raw.modelInfo)) {
      const map: Record<string, NonNullable<AvailableModel["modelInfo"]>> = {};
      for (const [id, entry] of Object.entries(raw.modelInfo as Record<string, unknown>)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const item = entry as Record<string, unknown>;
        const info: NonNullable<AvailableModel["modelInfo"]> = {};
        if (typeof item.creator === "string" && item.creator.trim()) info.creator = item.creator.trim();
        if (typeof item.parameters === "string" && item.parameters.trim()) info.parameters = item.parameters.trim();
        if (typeof item.contextWindow === "number" && Number.isInteger(item.contextWindow) && item.contextWindow > 0) {
          info.contextWindow = item.contextWindow;
        }
        if (typeof item.vision === "boolean") info.vision = item.vision;
        if (typeof item.zeroDataRetention === "boolean") info.zeroDataRetention = item.zeroDataRetention;
        if (item.creditsPer1M && typeof item.creditsPer1M === "object" && !Array.isArray(item.creditsPer1M)) {
          const c = item.creditsPer1M as Record<string, unknown>;
          if (typeof c.input === "number" && Number.isFinite(c.input) && c.input >= 0 && typeof c.output === "number" && Number.isFinite(c.output) && c.output >= 0) {
            info.creditsPer1M = {
              input: c.input,
              output: c.output,
              ...(typeof c.cachedInput === "number" && Number.isFinite(c.cachedInput) && c.cachedInput >= 0
                ? { cachedInput: c.cachedInput }
                : {}),
            };
          }
        }
        if (Object.keys(info).length > 0) map[id] = info;
      }
      if (Object.keys(map).length > 0) modelInfo = map;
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

function fileStamp(path: string): string | null {
  try {
    const stats = statSync(path);
    return `${stats.size}:${stats.mtimeMs}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : null;
  }
}

async function spawnCatalog(
  cwd: string,
  extensionPath: string,
  touch: () => void,
): Promise<PiCatalog> {
  interface CatalogChildGeneration {
    child: PiRpcChild;
    ready: Promise<Record<string, unknown>>;
    modelsPath: string;
    modelsStamp: string | null;
    localProvidersEnv: string | undefined;
    getModelScope():
      | { scopedModelIds: string[]; defaultModelId?: string }
      | undefined;
  }

  let generation: CatalogChildGeneration | null = null;
  let closed = false;
  const retire = (active: CatalogChildGeneration): void => {
    if (generation === active) {
      generation = null;
    }
    active.child.kill();
  };
  const spawnGeneration = (
    localProvidersEnv: string | undefined,
  ): CatalogChildGeneration => {
    const env = buildPiChildEnv(
      localProvidersEnv ? { ROOM_PI_LOCAL_PROVIDERS: localProvidersEnv } : {},
    );
    const modelsPath = piModelsFilePath(cwd, env);
    const modelsStamp = fileStamp(modelsPath);
    let modelScope:
      | { scopedModelIds: string[]; defaultModelId?: string }
      | undefined;
    let settleModelScopeRequest: (() => void) | undefined;
    const acceptModelScope = (value: Record<string, unknown>): void => {
      const scopedModelIds = Array.isArray(value.scopedModelIds)
        ? value.scopedModelIds.filter(
            (id): id is string => typeof id === "string",
          )
        : [];
      modelScope = {
        scopedModelIds,
        defaultModelId:
          typeof value.defaultModelId === "string"
            ? value.defaultModelId
            : undefined,
      };
    };
    const child = new PiRpcChild({
      cwd,
      env,
      args: ["--mode", "rpc", "--no-session", "--extension", extensionPath],
      onEvent: () => {},
      onChannelMessage: (message) => {
        if (message.kind === "model-scope") {
          acceptModelScope(message);
          return;
        }
        if (
          message.kind === "reply" &&
          message.id === "catalog-model-scope" &&
          typeof message.result === "object" &&
          message.result !== null
        ) {
          acceptModelScope(message.result as Record<string, unknown>);
          settleModelScopeRequest?.();
          settleModelScopeRequest = undefined;
        }
      },
      onExit: () => {
        settleModelScopeRequest?.();
        settleModelScopeRequest = undefined;
      },
      recordThreadId: null,
    });
    const ready = (async (): Promise<Record<string, unknown>> => {
      const readinessBudgetMs = piReadinessTimeoutMs();
      const data = await child
        .requestOk({ type: "get_state" }, readinessBudgetMs)
        .catch((error: unknown) => {
          if (error instanceof PiRpcRequestTimeoutError) {
            throw formatPiStartupTimeoutError(
              readinessBudgetMs,
              child.recentStderr,
            );
          }
          throw error;
        });
      if (!child.exited) {
        await new Promise<void>((resolveScope) => {
          const timeout = setTimeout(resolveScope, 2_000);
          timeout.unref?.();
          settleModelScopeRequest = () => {
            clearTimeout(timeout);
            resolveScope();
          };
          child.sendChannel({
            kind: "request",
            id: "catalog-model-scope",
            method: "model-scope",
          });
        });
      }
      return typeof data === "object" && data !== null
        ? (data as Record<string, unknown>)
        : {};
    })();
    const spawned: CatalogChildGeneration = {
      child,
      ready,
      modelsPath,
      modelsStamp,
      localProvidersEnv,
      getModelScope: () => modelScope,
    };
    ready.catch((error: unknown) => {
      if (!(error instanceof PiRpcChildExitedError)) {
        retire(spawned);
      }
    });
    return spawned;
  };
  const activeGeneration = (
    localProvidersEnv: string | undefined,
  ): CatalogChildGeneration => {
    if (closed) {
      throw new Error("Pi model catalog is closed");
    }
    if (generation !== null && !generation.child.exited) {
      const stamp = fileStamp(generation.modelsPath);
      if (
        (stamp !== null && stamp !== generation.modelsStamp) ||
        generation.localProvidersEnv !== localProvidersEnv
      ) {
        retire(generation);
      }
    }
    if (generation === null || generation.child.exited) {
      generation = spawnGeneration(localProvidersEnv);
    }
    return generation;
  };
  const fetchRawFrom = async (
    active: CatalogChildGeneration,
  ): Promise<PiRpcModel[]> => {
    await active.ready;
    let data: { models?: unknown[] } | undefined;
    try {
      data = (await active.child.requestOk({
        type: "get_available_models",
      })) as { models?: unknown[] } | undefined;
    } catch (error) {
      if (!(error instanceof PiRpcChildExitedError)) {
        retire(active);
      }
      throw error;
    }
    if (!closed) {
      touch();
    }
    const models = (data?.models ?? []).filter(
      (entry): entry is PiRpcModel =>
        typeof entry === "object" && entry !== null,
    );
    if (models.length === 0 && generation === active) {
      generation = null;
      active.child.kill();
    }
    return models;
  };
  const withGeneration = async <T>(
    run: (active: CatalogChildGeneration) => Promise<T>,
    retryOwnExit: boolean,
  ): Promise<{ active: CatalogChildGeneration; value: T }> => {
    const localProvidersEnv = await buildPiLocalProvidersEnv();
    let active = activeGeneration(localProvidersEnv);
    for (let attempt = 0; ; attempt += 1) {
      try {
        return { active, value: await run(active) };
      } catch (error) {
        if (
          !(error instanceof PiRpcChildExitedError) ||
          attempt === 3 ||
          (generation === active && !(retryOwnExit && attempt === 0))
        ) {
          throw error;
        }
        active = activeGeneration(localProvidersEnv);
      }
    }
  };
  const fetchGeneration = async (): Promise<{
    active: CatalogChildGeneration;
    raw: PiRpcModel[];
  }> => {
    if (!closed) {
      touch();
    }
    const { active, value } = await withGeneration(fetchRawFrom, true);
    return { active, raw: value };
  };
  const fetchRaw = async (): Promise<PiRpcModel[]> =>
    (await fetchGeneration()).raw;
  const probe = async (): Promise<Record<string, unknown>> =>
    (await withGeneration((active) => active.ready, false)).value;
  await probe();
  return {
    async listModels() {
      const { active, raw } = await fetchGeneration();
      const meta = readModelMeta(active.modelsPath);
      const models: PiCatalogModel[] = [];
      for (const model of raw) {
        const catalogModel = toCatalogModel(model, meta);
        if (catalogModel) {
          models.push(catalogModel);
        } else {
          process.stderr.write(
            `pi bridge: skipped an incomplete model from provider "${String(model.provider)}"\n`,
          );
        }
      }
      const modelScope = active.getModelScope();
      return buildPiAvailableModels({
        models,
        scopedModelIds: modelScope?.scopedModelIds,
        preferredDefaultId: modelScope?.defaultModelId,
      });
    },
    rawModels: fetchRaw,
    probe,
    async close() {
      closed = true;
      const activeChild = generation?.child;
      if (activeChild === undefined) return;
      activeChild.kill();
      await activeChild.waitForExit();
    },
  };
}

function catalogIdleMs(): number {
  const configured = Number(process.env.ROOM_PI_CATALOG_IDLE_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : 5 * 60_000;
}
const catalogIdleTimers = new Map<string, ReturnType<typeof setTimeout>>();

function touchCatalog(key: string): void {
  const existing = catalogIdleTimers.get(key);
  if (existing) {
    clearTimeout(existing);
  }
  const timer = setTimeout(() => {
    catalogIdleTimers.delete(key);
    const catalog = catalogsByCwd.get(key);
    catalogsByCwd.delete(key);
    void catalog?.then((entry) => entry.close()).catch(() => undefined);
  }, catalogIdleMs());
  timer.unref?.();
  catalogIdleTimers.set(key, timer);
}

export function peekPiCatalog(cwd: string): Promise<PiCatalog> | null {
  return catalogsByCwd.get(resolve(cwd)) ?? null;
}

export function getPiCatalog(
  cwd: string,
  extensionPath: string,
): Promise<PiCatalog> {
  const key = resolve(cwd);
  const existing = catalogsByCwd.get(key);
  if (existing) {
    return existing;
  }
  const created = spawnCatalog(key, extensionPath, () =>
    touchCatalog(key),
  ).catch((error: unknown) => {
    catalogsByCwd.delete(key);
    throw error;
  });
  catalogsByCwd.set(key, created);
  return created;
}

export async function closeAllPiCatalogs(): Promise<void> {
  for (const [, timer] of catalogIdleTimers) {
    clearTimeout(timer);
  }
  catalogIdleTimers.clear();
  const catalogs = [...catalogsByCwd.values()];
  catalogsByCwd.clear();
  await Promise.all(
    catalogs.map((catalog) =>
      catalog.then((entry) => entry.close()).catch(() => undefined),
    ),
  );
}

export function createLiveContextWindowResolver(): {
  resolve: PiModelContextWindowResolver;
  learn(models: readonly PiRpcModel[]): void;
} {
  const known = new Map<string, PiRpcModel>();
  let resolver = createPiModelContextWindowResolverFrom([]);
  return {
    resolve: (lastAssistant) => resolver(lastAssistant),
    learn(models) {
      let changed = false;
      for (const model of models) {
        if (typeof model.contextWindow !== "number") {
          continue;
        }
        const key = `${model.provider}\0${model.id}`;
        if (!known.has(key)) {
          known.set(key, model);
          changed = true;
        }
      }
      if (changed) {
        resolver = createPiModelContextWindowResolverFrom(
          [...known.values()].map((model) => ({
            id: model.id,
            provider: model.provider,
            contextWindow: model.contextWindow,
          })),
        );
      }
    },
  };
}
