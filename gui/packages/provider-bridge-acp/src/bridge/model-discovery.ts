import type { AvailableModel } from "@cloudroom/domain";
import {
  execPortableFile,
  withoutBridgeRuntimeEnv,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { AcpDialect } from "../dialect.js";
import { dshOverlay } from "../dsh.js";
import type {
  AcpAgentCommandParam,
  AcpSessionParams,
} from "../session-params.js";
import {
  acpConfigStateResultSchema,
  acpSessionNewResultSchema,
  acpSessionNotificationParamsSchema,
  type AcpConfigOption,
} from "../wire.js";
import {
  createAcpAgentConnection,
  requestAcpInitialize,
  type AcpAgentConnection,
} from "./agent-connection.js";
import {
  AcpAuthRequiredError,
  AcpModelListAuthRequiredError,
  MODEL_LIST_TIMEOUT_MS,
  SIGNED_OUT_MODEL_LIST_LINE,
  acpModelListTimeoutError,
  authenticateAcpAgent,
  isAcpAuthRequiredResponse,
  isAuthRequiredModelListError,
  isMissingExecutableError,
} from "./bridge-errors.js";
import {
  applyPermissionCliArgs,
  resolveHintReasoningValue,
} from "./bridge-types.js";
import {
  buildAcpNativeReasoningSupport,
  buildAgentModelCatalog,
  buildModelCatalogFromConfigOptions,
  buildModelCatalogFromSessionModels,
  findAcpModelConfigOption,
  findAcpThoughtLevelConfigOption,
  parseAgentModelLines,
  type AcpNativeReasoningSupport,
  type AgentModelCatalog,
} from "./model-catalog.js";

const MODEL_CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 32;
const DEFAULT_MODEL_NAME_TIMEOUT_MS = 5_000;
const ACP_NATIVE_REASONING_PROBE_TIMEOUT_MS = 5_000;
// OpenCode 2's session/new waits at most 5 s for plugins before listing pre-policy models, then sends config_option_update (#1236).
const OPENCODE_PLUGIN_WAIT_MS = 5_000;
const OPENCODE_LIST_UPDATE_WAIT_MS = 4_000;
const DISCOVERY_SESSION_DELETE_TIMEOUT_MS = 5_000;
// Under the runtime's 5 s bridge stop timeout so temp-folder cleanup and probe deletion complete (#4037).
const DISCOVERY_STOP_WAIT_MS = 4_000;

export interface SessionModelDiscoveryResult {
  models: AvailableModel[] | null;
  currentModelId?: string;
}

interface CachedEntry<T> {
  readonly value: T;
  readonly fetchedAt: number;
}

interface InFlightEntry<T> {
  readonly generation: number;
  readonly promise: Promise<T>;
}

interface SessionInFlightEntry extends InFlightEntry<SessionModelDiscoveryResult> {
  deadline: number;
  extendDeadline(nextDeadline: number): void;
}

interface RunningDiscovery {
  readonly kill: () => Promise<void>;
  stopped: boolean;
  readonly cleanedUp: Promise<void>;
}

export interface ModelDiscoveryService {
  invalidate(): void;
  getCachedCatalog(
    listCommand: AcpAgentCommandParam,
  ): AgentModelCatalog | undefined;
  loadAgentModelCatalog(
    listCommand: AcpAgentCommandParam,
  ): Promise<AgentModelCatalog | null>;
  loadSessionDiscoveredModels(args: {
    agent: AcpAgentCommandParam;
    reasoningProbePriorityModelIds: readonly string[];
    parameterizedModelPicker: boolean;
    dialect: AcpDialect | undefined;
    probeReasoning: boolean;
    deadline: number;
  }): Promise<SessionModelDiscoveryResult>;
  readAgentDefaultModelName(
    agent: AcpAgentCommandParam,
    dialect: AcpDialect,
    deadline: number,
  ): Promise<string | undefined>;
  resolveAgentLaunchArgs(
    params: AcpSessionParams,
  ): Promise<{ args: string[]; warning: string | undefined }>;
  endDiscoveries(): Promise<unknown>;
}

const agentInfoSchema = z.object({
  name: z.string(),
  version: z.string(),
});

function readFreshCacheEntry<T>(
  cache: Map<string, CachedEntry<T>>,
  key: string,
): T | undefined {
  const entry = cache.get(key);
  if (entry === undefined) return undefined;
  if (Date.now() - entry.fetchedAt >= MODEL_CACHE_TTL_MS) {
    cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function writeBoundedMapEntry<T>(
  cache: Map<string, T>,
  key: string,
  value: T,
): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function writeBoundedCacheEntry<T>(
  cache: Map<string, CachedEntry<T>>,
  key: string,
  value: T,
): void {
  writeBoundedMapEntry(cache, key, { value, fetchedAt: Date.now() });
}

async function raceCallerDeadline<T>(
  promise: Promise<T>,
  deadline: number,
  dialect: AcpDialect | undefined,
): Promise<T> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    throw acpModelListTimeoutError(dialect);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(acpModelListTimeoutError(dialect));
        }, remainingMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function probeReasoningPerModel(args: {
  connection: AcpAgentConnection;
  sessionId: string;
  modelOption: AcpConfigOption | undefined;
  priorityModelIds: readonly string[];
  timeoutMs: number;
}): Promise<ReadonlyMap<string, AcpNativeReasoningSupport> | null> {
  const modelOption = args.modelOption;
  const options = modelOption?.options ?? [];
  if (!modelOption || options.length === 0) return null;

  const byValue = new Map(options.map((item) => [item.value, item] as const));
  const ordered: typeof options = [];
  const seen = new Set<string>();
  for (const id of args.priorityModelIds) {
    const match = byValue.get(id);
    if (match && !seen.has(match.value)) {
      ordered.push(match);
      seen.add(match.value);
    }
  }
  for (const item of options) {
    if (!seen.has(item.value)) {
      ordered.push(item);
    }
  }

  const supportByModel = new Map<string, AcpNativeReasoningSupport>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutRace = new Promise<
    ReadonlyMap<string, AcpNativeReasoningSupport>
  >((resolve) => {
    timer = setTimeout(() => {
      void args.connection.kill();
      resolve(supportByModel);
    }, args.timeoutMs);
  });

  try {
    return await Promise.race([
      (async () => {
        for (const item of ordered) {
          const state = await args.connection.request({
            method: "session/set_config_option",
            params: {
              sessionId: args.sessionId,
              configId: modelOption.id,
              value: item.value,
            },
            resultSchema: acpConfigStateResultSchema,
          });
          supportByModel.set(
            item.value,
            buildAcpNativeReasoningSupport(
              findAcpThoughtLevelConfigOption(state.configOptions),
            ),
          );
        }
        return supportByModel;
      })(),
      timeoutRace,
    ]);
  } catch {
    return supportByModel.size > 0 ? supportByModel : null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createModelDiscovery(): ModelDiscoveryService {
  // Last-known-good CLI model catalogs (Cursor, Grok, OpenClaw): bounded per-key map without TTL expiry,
  // preserved across `fresh: true` so transient CLI failures never degrade to cli_outdated / Agent default.
  const catalogCache = new Map<string, AgentModelCatalog>();
  const catalogInFlight = new Map<
    string,
    InFlightEntry<AgentModelCatalog | null>
  >();
  const sessionCache = new Map<string, CachedEntry<AvailableModel[]>>();
  const sessionInFlight = new Map<string, SessionInFlightEntry>();
  const runningDiscoveries = new Set<RunningDiscovery>();
  // Bumped when a list must be fresh (#1236); pre-fresh runs never populate caches or join fresh callers.
  let generation = 0;

  function invalidate(): void {
    generation += 1;
    catalogInFlight.clear();
    sessionCache.clear();
    sessionInFlight.clear();
  }

  function getCachedCatalog(
    listCommand: AcpAgentCommandParam,
  ): AgentModelCatalog | undefined {
    return catalogCache.get(JSON.stringify(listCommand));
  }

  async function executeCatalogCommand(
    listCommand: AcpAgentCommandParam,
    key: string,
    runGeneration: number,
  ): Promise<AgentModelCatalog | null> {
    const stdout = await execPortableFile(
      listCommand.command,
      listCommand.args,
      {
        ...(listCommand.cwd !== undefined ? { cwd: listCommand.cwd } : {}),
        env: {
          ...withoutBridgeRuntimeEnv(process.env),
          ...(listCommand.envVars ?? {}),
        },
        timeoutMs: MODEL_LIST_TIMEOUT_MS,
      },
    ).then(
      ({ stdout: out }) => out,
      (error: { stdout?: string; stderr?: string }) => {
        if (isMissingExecutableError(error)) throw error;
        if (
          isAuthRequiredModelListError(
            error,
            error.stdout ?? "",
            error.stderr ?? "",
          )
        ) {
          throw new AcpModelListAuthRequiredError();
        }
        return null;
      },
    );

    if (
      stdout
        ?.split("\n")
        .some((line) => line.trim() === SIGNED_OUT_MODEL_LIST_LINE)
    ) {
      throw new AcpModelListAuthRequiredError();
    }

    if (stdout === null) {
      process.stderr.write(
        `acp bridge: model list command "${listCommand.command}" failed\n`,
      );
      return catalogCache.get(key) ?? null;
    }

    const catalog = buildAgentModelCatalog(parseAgentModelLines(stdout));
    if (!catalog) {
      process.stderr.write(
        `acp bridge: model list command "${listCommand.command}" printed no models\n`,
      );
      return catalogCache.get(key) ?? null;
    }

    if (runGeneration === generation) {
      writeBoundedMapEntry(catalogCache, key, catalog);
    }
    return catalog;
  }

  function loadAgentModelCatalog(
    listCommand: AcpAgentCommandParam,
  ): Promise<AgentModelCatalog | null> {
    const key = JSON.stringify(listCommand);
    const active = catalogInFlight.get(key);
    if (active && active.generation === generation) {
      return active.promise;
    }

    const runGeneration = generation;
    const promise = executeCatalogCommand(listCommand, key, runGeneration);
    const entry: InFlightEntry<AgentModelCatalog | null> = {
      generation: runGeneration,
      promise,
    };
    catalogInFlight.set(key, entry);
    void promise
      .catch(() => {})
      .finally(() => {
        if (catalogInFlight.get(key) === entry) {
          catalogInFlight.delete(key);
        }
      });
    return promise;
  }

  function startSessionDiscoveryRun(args: {
    key: string;
    runGeneration: number;
    agent: AcpAgentCommandParam;
    reasoningProbePriorityModelIds: readonly string[];
    parameterizedModelPicker: boolean;
    dialect: AcpDialect | undefined;
    probeReasoning: boolean;
    deadline: number;
  }): SessionInFlightEntry {
    const {
      key,
      runGeneration,
      agent,
      reasoningProbePriorityModelIds,
      parameterizedModelPicker,
      dialect,
      probeReasoning,
    } = args;

    let currentDeadline = args.deadline;
    let startupSettled = false;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let pluginWaitTimer: ReturnType<typeof setTimeout> | undefined;
    let probeSessionId: string | undefined;
    let sessionNewSentAt = 0;

    const recordCache = (models: AvailableModel[]): void => {
      if (runGeneration === generation) {
        writeBoundedCacheEntry(sessionCache, key, models);
      }
    };

    const childEnv = {
      ...withoutBridgeRuntimeEnv(process.env),
      ...(agent.envVars ?? {}),
    };
    let listsBeforePlugins = false;
    let updatedModelOption: AcpConfigOption | undefined;
    let agentExited = false;
    let onListUpdate = (): void => {};

    const launchArgs = [...agent.args];
    const clearOverlay = dialect?.id === "dsh" ? dshOverlay(launchArgs, undefined, childEnv) : undefined;
    const connection = createAcpAgentConnection({
      command: agent.command,
      args: launchArgs,
      cwd: agent.cwd ?? process.cwd(),
      env: childEnv,
      recordThreadId: null,
      onNotification: (method, params) => {
        if (!listsBeforePlugins || method !== "session/update") return;
        const update =
          acpSessionNotificationParamsSchema.safeParse(params).data?.update;
        if (update?.sessionUpdate !== "config_option_update") return;
        const option = findAcpModelConfigOption(
          acpConfigStateResultSchema.safeParse(update).data?.configOptions,
        );
        if (option === undefined) return;
        updatedModelOption = option;
        onListUpdate();
      },
      onRequest: (_method, _params, responder) => {
        responder.error(
          -32601,
          "ACP model discovery does not support requests",
        );
      },
      onExit: () => {
        agentExited = true;
        onListUpdate();
      },
    });

    let finishCleanup!: () => void;
    const discovery: RunningDiscovery = {
      // Kill descendant processes too: agy leaves user MCP servers running on exit (#3564). Hermes's gateway stops
      // itself once idle, and killing it makes every load a slow first start.
      kill: () => connection.kill({ descendants: dialect?.id !== "hermes" }),
      stopped: false,
      cleanedUp: new Promise<void>((resolve) => {
        finishCleanup = resolve;
      }),
    };
    runningDiscoveries.add(discovery);

    const timedOutError = acpModelListTimeoutError(dialect);
    // A list cut short by bridge shutdown must fail so the server keeps its last good list (#4037).
    const stoppedError = new Error(
      "Model discovery stopped because the agent's bridge is shutting down.",
    );

    let rejectStartup!: (error: Error) => void;
    const startupTimeout = new Promise<never>((_, reject) => {
      rejectStartup = reject;
    });

    const scheduleStartupTimer = (): void => {
      if (startupTimer !== undefined) clearTimeout(startupTimer);
      startupTimer = setTimeout(
        () => {
          void discovery.kill();
          rejectStartup(timedOutError);
        },
        Math.max(0, currentDeadline - Date.now()),
      );
    };
    scheduleStartupTimer();

    const promise = (async (): Promise<SessionModelDiscoveryResult> => {
      try {
        const newSession = await Promise.race([
          (async () => {
            const initializeResult = await requestAcpInitialize(connection, {
              parameterizedModelPicker,
              fsAccess: false,
            });
            await authenticateAcpAgent({
              connection,
              env: childEnv,
              initializeResult,
            });
            // OpenCode 2 only: OpenCode 1 can answer late, but with its final list (#1236).
            const agentInfo = agentInfoSchema.safeParse(
              initializeResult.agentInfo,
            ).data;
            listsBeforePlugins =
              agentInfo?.name === "OpenCode" &&
              Number.parseInt(agentInfo.version, 10) >= 2;
            sessionNewSentAt = Date.now();
            return await connection.request({
              method: "session/new",
              params: { cwd: agent.cwd ?? process.cwd(), mcpServers: [] },
              resultSchema: acpSessionNewResultSchema,
            });
          })(),
          startupTimeout,
        ]);

        startupSettled = true;
        probeSessionId = newSession.sessionId;
        if (startupTimer !== undefined) {
          clearTimeout(startupTimer);
          startupTimer = undefined;
        }

        let modelOption = findAcpModelConfigOption(newSession.configOptions);
        const initialOption = modelOption;
        const hasUpdatedModelList = (): boolean =>
          updatedModelOption !== undefined &&
          !isDeepStrictEqual(
            updatedModelOption.options,
            initialOption?.options,
          );

        if (
          listsBeforePlugins &&
          initialOption?.options?.length &&
          Date.now() - sessionNewSentAt >= OPENCODE_PLUGIN_WAIT_MS
        ) {
          const reservedForProbe = probeReasoning
            ? ACP_NATIVE_REASONING_PROBE_TIMEOUT_MS
            : 0;
          const waitMs = Math.max(
            0,
            Math.min(
              OPENCODE_LIST_UPDATE_WAIT_MS,
              currentDeadline - Date.now() - reservedForProbe,
            ),
          );
          await new Promise<void>((resolve) => {
            pluginWaitTimer = setTimeout(resolve, waitMs);
            onListUpdate = () => {
              if (agentExited || hasUpdatedModelList()) resolve();
            };
            onListUpdate();
          });
          if (discovery.stopped) throw stoppedError;
          if (hasUpdatedModelList()) modelOption = updatedModelOption;
        }

        const configModels = buildModelCatalogFromConfigOptions(modelOption);
        const sessionModels = buildModelCatalogFromSessionModels(
          newSession.models,
        );
        if (configModels.length === 0 && sessionModels.length === 0) {
          const currentModelId = newSession.models?.currentModelId?.trim();
          return currentModelId
            ? { models: null, currentModelId }
            : { models: null };
        }

        if (configModels.length === 0) {
          recordCache(sessionModels);
          return { models: sessionModels };
        }

        // Static levels (Hermes) apply one thought_level select to every model without probing (#3605).
        const staticReasoningOption = findAcpThoughtLevelConfigOption(
          newSession.configOptions,
        );
        const reasoningByModel = probeReasoning
          ? await probeReasoningPerModel({
              connection,
              sessionId: newSession.sessionId,
              modelOption,
              priorityModelIds: reasoningProbePriorityModelIds,
              timeoutMs: Math.min(
                ACP_NATIVE_REASONING_PROBE_TIMEOUT_MS,
                currentDeadline - Date.now(),
              ),
            })
          : staticReasoningOption === undefined
            ? null
            : new Map(
                configModels.map((model) => [
                  model.id,
                  buildAcpNativeReasoningSupport(staticReasoningOption),
                ]),
              );

        if (discovery.stopped) throw stoppedError;
        const models =
          reasoningByModel === null
            ? configModels
            : buildModelCatalogFromConfigOptions(modelOption, reasoningByModel);
        recordCache(models);
        return { models };
      } catch (error) {
        if (discovery.stopped) throw stoppedError;
        // Hermes gives up on a stuck gateway after 60 s, before our own limit.
        if (
          error === timedOutError ||
          (dialect?.id === "hermes" &&
            /Gateway (starting: deadline|bootstrap timed out)/.test(String(error)))
        ) {
          throw timedOutError;
        }
        if (
          error instanceof AcpAuthRequiredError ||
          isAcpAuthRequiredResponse(error)
        ) {
          throw new AcpModelListAuthRequiredError();
        }
        if (error instanceof Error && isMissingExecutableError(error.cause)) {
          throw error.cause;
        }
        if (dialect?.id === "hermes" && !startupSettled) {
          throw new Error(
            "Hermes could not start a session to list models. Check the Hermes gateway and try again.",
          );
        }
        process.stderr.write(
          `acp bridge: ACP-native model discovery for "${agent.command}" failed: ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
        if (dialect?.id === "antigravity" || dialect?.id === "dsh") {
          throw error;
        }
        return { models: null };
      } finally {
        startupSettled = true;
        if (startupTimer !== undefined) clearTimeout(startupTimer);
        if (pluginWaitTimer !== undefined) clearTimeout(pluginWaitTimer);

        const exited = discovery.kill();
        const deleteArgs =
          probeSessionId === undefined
            ? undefined
            : dialect?.deleteSessionArgs?.(agent.args, probeSessionId);

        // Never log deleteArgs or its errors: command arguments can contain credentials.
        void exited
          .then(() =>
            deleteArgs === undefined
              ? undefined
              : execPortableFile(agent.command, deleteArgs, {
                  cwd: agent.cwd ?? process.cwd(),
                  env: childEnv,
                  timeoutMs: DISCOVERY_SESSION_DELETE_TIMEOUT_MS,
                }),
          )
          .finally(() => clearOverlay?.())
          .catch(() => undefined)
          .finally(() => {
            runningDiscoveries.delete(discovery);
            finishCleanup();
          });
      }
    })();

    const entry: SessionInFlightEntry = {
      generation: runGeneration,
      promise,
      get deadline() {
        return currentDeadline;
      },
      set deadline(value: number) {
        currentDeadline = value;
      },
      extendDeadline(nextDeadline: number) {
        if (nextDeadline <= currentDeadline) return;
        currentDeadline = nextDeadline;
        if (!startupSettled) {
          scheduleStartupTimer();
        }
      },
    };
    return entry;
  }

  async function loadSessionDiscoveredModels(args: {
    agent: AcpAgentCommandParam;
    reasoningProbePriorityModelIds: readonly string[];
    parameterizedModelPicker: boolean;
    dialect: AcpDialect | undefined;
    probeReasoning: boolean;
    deadline: number;
  }): Promise<SessionModelDiscoveryResult> {
    const key = JSON.stringify({
      agent: args.agent,
      reasoningProbePriorityModelIds: args.reasoningProbePriorityModelIds,
      parameterizedModelPicker: args.parameterizedModelPicker,
      probeReasoning: args.probeReasoning,
    });

    const cached = readFreshCacheEntry(sessionCache, key);
    if (cached !== undefined) {
      return { models: cached };
    }

    const active = sessionInFlight.get(key);
    if (active && active.generation === generation) {
      // Extend the shared run's kill deadline to cover a later joiner while keeping every caller's own budget.
      active.extendDeadline(args.deadline);
      return raceCallerDeadline(active.promise, args.deadline, args.dialect);
    }

    const runGeneration = generation;
    const entry = startSessionDiscoveryRun({ ...args, key, runGeneration });
    sessionInFlight.set(key, entry);
    void entry.promise
      .catch(() => {})
      .finally(() => {
        if (sessionInFlight.get(key) === entry) {
          sessionInFlight.delete(key);
        }
      });
    return raceCallerDeadline(entry.promise, args.deadline, args.dialect);
  }

  async function readAgentDefaultModelName(
    agent: AcpAgentCommandParam,
    dialect: AcpDialect,
    deadline: number,
  ): Promise<string | undefined> {
    const args = dialect.defaultModelArgs?.(agent.args);
    const timeoutMs = Math.min(
      DEFAULT_MODEL_NAME_TIMEOUT_MS,
      deadline - Date.now(),
    );
    if (
      args === undefined ||
      dialect.defaultModelName === undefined ||
      timeoutMs <= 0
    ) {
      return undefined;
    }
    try {
      const { stdout } = await execPortableFile(agent.command, args, {
        cwd: agent.cwd ?? process.cwd(),
        env: {
          ...withoutBridgeRuntimeEnv(process.env),
          ...(agent.envVars ?? {}),
        },
        timeoutMs,
        maxBuffer: 64 * 1024,
      });
      return dialect.defaultModelName(stdout);
    } catch {
      return undefined;
    }
  }

  async function resolveAgentLaunchArgs(
    params: AcpSessionParams,
  ): Promise<{ args: string[]; warning: string | undefined }> {
    const selection = params.modelSelection;
    const baseArgs = applyPermissionCliArgs(
      params.agent.args,
      params.permissionCli,
      params.permissionMode,
    );
    const prefixArgs: string[] = [];
    let warning: string | undefined;

    if (selection && "selectFlag" in selection) {
      let resolved: string | undefined;
      const variantReasoningLevel =
        params.reasoningCli === undefined
          ? selection.reasoningLevel
          : undefined;
      if (
        variantReasoningLevel !== undefined ||
        selection.serviceTier === "fast"
      ) {
        const catalog =
          getCachedCatalog(selection.listCommand) ??
          (await loadAgentModelCatalog(selection.listCommand));
        resolved = catalog?.resolveVariant({
          model: selection.model,
          reasoningLevel: variantReasoningLevel,
          serviceTier: selection.serviceTier,
        });
        if (resolved === undefined && variantReasoningLevel !== undefined) {
          warning = `Model "${selection.model}" has no ${variantReasoningLevel} reasoning variant; launching it at its default effort.`;
        }
      }
      prefixArgs.push(selection.selectFlag, resolved ?? selection.model);
    }

    if (
      params.reasoningCli !== undefined &&
      params.launchReasoningLevel !== undefined
    ) {
      const reasoningValue = resolveHintReasoningValue({
        hint: params.reasoningCli,
        reasoningLevel: params.launchReasoningLevel,
      });
      if (reasoningValue !== undefined) {
        prefixArgs.push(params.reasoningCli.flag, reasoningValue);
      } else if (warning === undefined) {
        warning = `Reasoning level "${params.launchReasoningLevel}" is not supported by this ACP agent's launch flag; launching it at its default effort.`;
      }
    }

    return {
      args: [...prefixArgs, ...baseArgs],
      warning,
    };
  }

  function endDiscoveries(): Promise<unknown> {
    const cleanups = Array.from(runningDiscoveries, (discovery) => {
      discovery.stopped = true;
      void discovery.kill();
      return discovery.cleanedUp;
    });
    return Promise.race([
      Promise.all(cleanups),
      delay(DISCOVERY_STOP_WAIT_MS, undefined, { ref: false }),
    ]);
  }

  return {
    invalidate,
    getCachedCatalog,
    loadAgentModelCatalog,
    loadSessionDiscoveredModels,
    readAgentDefaultModelName,
    resolveAgentLaunchArgs,
    endDiscoveries,
  };
}
