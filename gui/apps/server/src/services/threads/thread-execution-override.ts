import {
  createEventId,
  getEnvironment,
  getProjectExecutionDefaults,
  getThreadExecutionOverride,
  setThreadExecutionOverride,
  type ThreadExecutionOverride,
} from "@cloudroom/db";
import {
  threadScope,
  THREAD_MODEL_SELECTION_OPERATION,
  unofferedModelMessage,
  type AgentSwitch,
  type AvailableModel,
  type CallerExecutionInputSource,
  type ReasoningLevel,
  type Thread,
} from "@cloudroom/domain";
import type { SystemExecutionOptionsModelLoadError } from "@cloudroom/server-contract";
import { ApiError } from "../../errors.js";
import type { LoggedWorkSessionDeps } from "../../types.js";
import { isHostUnavailableApiError } from "../hosts/online-rpc.js";
import type { ProviderRegistryService } from "../providers/provider-registry.js";
import {
  providerSetupError,
  resolveSystemExecutionOptionsForValidation,
  resolveSystemProviderModels,
} from "../system/execution-options.js";
import {
  appendThreadEventInTransaction,
  getLastExecutionOptions,
  getLastTurnExecution,
  isPreSwitchModel,
} from "./thread-events.js";
import { findKnownProviderModel } from "./thread-execution-plan.js";
import {
  reconcileInheritedReasoningLevel,
  resolveSupportedReasoningLevelsForModel,
} from "./thread-reasoning-policy.js";

interface ThreadExecutionOverridePatch {
  model?: string | null;
  reasoningLevel?: ReasoningLevel | null;
}

interface ResolveThreadExecutionOverrideUpdateArgs {
  existing: ThreadExecutionOverride;
  patch: ThreadExecutionOverridePatch;
  models: readonly AvailableModel[];
  providerId: string;
  fallbackModel: string | null;
}

interface ApplyThreadExecutionOverrideArgs {
  recordModelSelection?: boolean;
  /** Set when the thread's chat shows the change. */
  agentSwitch?: AgentSwitch | undefined;
  /** Keeps an active Never Stop bridge alive when swapping models inside the bridge popover. */
  neverStopKeepBridge?: boolean;
  beforeSave?: (() => void) | undefined;
  thread: Thread;
  patch: ThreadExecutionOverridePatch;
}

interface RecoverThreadModelOverrideArgs {
  model: string | undefined;
  modelSource: CallerExecutionInputSource | undefined;
  /** The model the turn's plan picked. */
  resolvedModel: string;
  reasoningLevel: ReasoningLevel | undefined;
  reasoningLevelSource: CallerExecutionInputSource | undefined;
  thread: Thread;
}

export function resolveThreadExecutionOverrideUpdate(
  registry: ProviderRegistryService,
  args: ResolveThreadExecutionOverrideUpdateArgs,
): ThreadExecutionOverride {
  const { existing, patch, models, providerId, fallbackModel } = args;

  const modelChanged = "model" in patch;
  let nextModel = existing.modelOverride;
  if (modelChanged) {
    if (patch.model === null || patch.model === undefined) {
      nextModel = null;
    } else {
      const target = models.find(
        (candidate) => candidate.model === patch.model,
      );
      if (!target) {
        // Store "acp-default" so thread-execution-plan does not fall back to a rejected lastExecution.model (#2822).
        if (providerId.startsWith("acp-") && patch.model === "acp-default") {
          nextModel = "acp-default";
        } else {
          throw new ApiError(
            400,
            "invalid_request",
            `Model "${patch.model}" is not available in this thread's ${providerId} model catalog. ${offeredModelsHint(models, providerId)}`,
          );
        }
      } else {
        nextModel = patch.model;
      }
    }
  }

  const effectiveModel = nextModel ?? fallbackModel;
  const effectiveModelEntry = effectiveModel
    ? models.find((candidate) => candidate.model === effectiveModel)
    : undefined;
  // Explicit and inherited effort read the same levels, so an agent-managed placeholder falls back to the provider's (#2692).
  const supportedReasoning: readonly ReasoningLevel[] =
    effectiveModelEntry?.supportedReasoningEfforts.length === 0
      ? []
      : resolveSupportedReasoningLevelsForModel(registry, {
          model: effectiveModelEntry,
          providerId,
        });

  let nextReasoning = existing.reasoningLevelOverride;
  if ("reasoningLevel" in patch) {
    if (patch.reasoningLevel === null || patch.reasoningLevel === undefined) {
      nextReasoning = null;
    } else {
      if (
        supportedReasoning.length > 0 &&
        !supportedReasoning.includes(patch.reasoningLevel)
      ) {
        throw new ApiError(
          400,
          "invalid_request",
          `Reasoning level "${patch.reasoningLevel}" is not supported by ${
            effectiveModel
              ? `model "${effectiveModel}"`
              : `provider ${providerId}`
          }. Supported reasoning levels: ${supportedReasoning.join(", ")}.`,
        );
      }
      nextReasoning = patch.reasoningLevel;
    }
  } else if (nextReasoning !== null) {
    nextReasoning = reconcileInheritedReasoningLevel(registry, {
      level: nextReasoning,
      model: effectiveModelEntry,
      providerId,
    });
  }

  return { modelOverride: nextModel, reasoningLevelOverride: nextReasoning };
}

const OFFERED_MODELS_SHOWN = 12;

/** The models this check accepts, default first, so an agent recovers in one step even when its list was older (#4366). */
function offeredModelsHint(
  models: readonly AvailableModel[],
  providerId: string,
): string {
  if (models.length === 0) return `Choose a model offered by ${providerId}.`;
  const sorted = [...models].sort(
    (a, b) => Number(b.isDefault) - Number(a.isDefault),
  );
  const shown = sorted
    .slice(0, OFFERED_MODELS_SHOWN)
    .map((model) =>
      model.isDefault ? `${model.model} (default)` : model.model,
    );
  const more = models.length - shown.length;
  return `Choose one of: ${shown.join(", ")}${more > 0 ? `, or ${more} more (room-cli provider models ${providerId})` : ""}.`;
}

export async function applyThreadExecutionOverride(
  deps: LoggedWorkSessionDeps,
  args: ApplyThreadExecutionOverrideArgs,
): Promise<void> {
  const { thread, patch } = args;

  const models = await loadThreadProviderModels(
    deps,
    thread,
    typeof patch.model === "string" ? patch.model : null,
  );
  args.beforeSave?.();
  const existing = getThreadExecutionOverride(deps.db, thread.id) ?? {
    modelOverride: null,
    reasoningLevelOverride: null,
  };

  const next = resolveThreadExecutionOverrideUpdate(deps.providerRegistry, {
    existing,
    patch,
    models,
    providerId: thread.providerId,
    fallbackModel: resolveFallbackModel(deps, thread),
  });

  deps.db.transaction((tx) => {
    setThreadExecutionOverride(tx, { threadId: thread.id, ...next });
    if (args.recordModelSelection && patch.model) {
      appendThreadEventInTransaction(tx, {
        threadId: thread.id,
        environmentId: thread.environmentId,
        type: "system/operation",
        scope: threadScope(),
        data: {
          operation: THREAD_MODEL_SELECTION_OPERATION,
          operationId: createEventId(),
          status: "completed",
          message: `Selected ${patch.model} for the next turn.`,
          ...(args.agentSwitch || args.neverStopKeepBridge
            ? {
                metadata: {
                  ...(args.agentSwitch ? { agentSwitch: args.agentSwitch } : {}),
                  ...(args.neverStopKeepBridge
                    ? { model: patch.model, neverStopKeepBridge: true }
                    : {}),
                },
              }
            : {}),
        },
      });
    }
  });
  if (args.recordModelSelection) deps.hub.notifyThread(thread.id, ["events-appended"], { projectId: thread.projectId });
}

/**
 * A harness switch (ADR 0211) checks the model against the new harness's catalog and reconciles inherited effort when omitted.
 * It fails now, before the old agent stops; the returned function takes the last turn's effort, read after the stop.
 */
export async function resolveHarnessSwitchOverride(
  deps: LoggedWorkSessionDeps,
  thread: Thread & Pick<ThreadExecutionOverride, "reasoningLevelOverride">,
  target: {
    providerId: string;
    model: string;
    reasoningLevel?: ReasoningLevel | null;
  },
): Promise<
  (lastReasoningLevel: ReasoningLevel | null) => ThreadExecutionOverride
> {
  const models = await loadThreadProviderModels(
    deps,
    { ...thread, providerId: target.providerId },
    target.model,
    true,
  );
  const resolve = (lastReasoningLevel: ReasoningLevel | null) =>
    resolveThreadExecutionOverrideUpdate(deps.providerRegistry, {
      existing: {
        modelOverride: null,
        reasoningLevelOverride:
          target.reasoningLevel === undefined
            ? (thread.reasoningLevelOverride ?? lastReasoningLevel)
            : null,
      },
      patch:
        target.reasoningLevel === undefined
          ? { model: target.model }
          : { model: target.model, reasoningLevel: target.reasoningLevel },
      models,
      providerId: target.providerId,
      fallbackModel: null,
    });
  // Only the model and an explicit effort can fail; inherited effort is reconciled.
  resolve(null);
  return resolve;
}

export async function recoverThreadModelOverride(
  deps: LoggedWorkSessionDeps,
  args: RecoverThreadModelOverrideArgs,
): Promise<void> {
  // The plan ran the switch's saved model, not the old agent's: neither it nor its effort is a new choice (#3315).
  if (
    args.modelSource !== undefined &&
    args.model !== undefined &&
    args.model !== args.resolvedModel
  )
    return;
  const existing = getThreadExecutionOverride(deps.db, args.thread.id);
  const patch: ThreadExecutionOverridePatch = {};
  if (
    args.model !== undefined &&
    args.modelSource === "explicit" &&
    existing?.modelOverride != null &&
    existing.modelOverride !== args.model
  ) {
    patch.model = args.model;
  }
  if (
    args.reasoningLevel !== undefined &&
    args.reasoningLevelSource === "explicit" &&
    existing?.reasoningLevelOverride != null &&
    existing.reasoningLevelOverride !== args.reasoningLevel
  ) {
    patch.reasoningLevel = args.reasoningLevel;
  }
  if (patch.model === undefined && patch.reasoningLevel === undefined) return;

  await applyThreadExecutionOverride(deps, {
    thread: args.thread,
    patch,
  });
}

/** A message's model must be offered too, read in the thread's folder (#3815). An override PATCH
 *  checked, or the last turn's model, is not new, so a send that keeps the model reads no catalog. Returns the payload
 *  to send: the old agent's model after a switch drops with its effort, so the switch's saved ones run (#3315). */
export async function requireOfferedMessageModel<
  P extends {
    model?: string | undefined;
    reasoningLevel?: ReasoningLevel | undefined;
    executionInputSources?: { model?: CallerExecutionInputSource } | undefined;
  },
>(deps: LoggedWorkSessionDeps, thread: Thread, payload: P): Promise<P> {
  const { model } = payload;
  // Without a source the plan ignores the model (buildExistingThreadExecutionInput).
  if (
    !model ||
    (payload.executionInputSources && !payload.executionInputSources.model)
  )
    return payload;
  const saved = getThreadExecutionOverride(deps.db, thread.id)?.modelOverride;
  const current = saved ?? getLastExecutionOptions(deps, thread.id)?.model;
  if (model === current) return payload;
  const environment =
    thread.environmentId === null
      ? null
      : getEnvironment(deps.db, thread.environmentId);
  const hostId = environment?.hostId;
  if (!hostId) return payload;
  const unoffered = await unofferedModelMessage(thread.providerId, model, () =>
    resolveSystemProviderModels(deps, {
      ...(environment.path ? { cwd: environment.path } : {}),
      hostId,
      providerId: thread.providerId,
      requiredModel: model,
      agentRunsHere: true,
    }),
  );
  if (unoffered === null) return payload;
  // With no saved model, nothing can replace the old one: skip the last-turn read.
  if (
    saved != null &&
    isPreSwitchModel(deps, {
      threadId: thread.id,
      providerId: thread.providerId,
      model,
      savedModel: saved,
      lastTurn: getLastTurnExecution(deps, thread.id),
      offers: (providerId, candidate) =>
        providerId !== thread.providerId &&
        findKnownProviderModel(deps, {
          getCwd: () => environment.path,
          hostId,
          model: candidate,
          providerId,
        }) !== undefined,
    })
  ) {
    const {
      model: _staleModel,
      reasoningLevel: _staleEffort,
      ...kept
    } = payload;
    return kept as P;
  }
  throw new ApiError(400, "invalid_request", unoffered);
}

async function loadThreadProviderModels(
  deps: LoggedWorkSessionDeps,
  thread: Thread,
  requiredModel: string | null,
  acceptFallback = false,
): Promise<readonly AvailableModel[]> {
  const result = await resolveSystemExecutionOptionsForValidation(
    deps,
    {
      providerId: thread.providerId,
      ...(thread.environmentId !== null
        ? { environmentId: thread.environmentId }
        : {}),
    },
    requiredModel,
    // The thread's own agent, or a switch's target after its access check.
    true,
  ).catch((error: unknown) => {
    throw isHostUnavailableApiError(error)
      ? modelCatalogUnavailable(deps, thread.providerId, null)
      : error;
  });
  const models = [...result.models, ...result.selectedOnlyModels];
  const error = result.modelLoadError;
  // A switch accepts a built-in fallback model when listing fails or times out (Marko, 2026-11-10).
  const fallback =
    acceptFallback &&
    (error?.code === "timeout" || error?.code === "failed") &&
    models.some((model) => model.model === requiredModel);
  if (error !== null && !fallback) {
    throw modelCatalogUnavailable(deps, thread.providerId, error);
  }
  return models;
}

/** Says why the model couldn't be checked; only an offline host (`null`) gets reconnect advice (#1291). */
function modelCatalogUnavailable(
  deps: LoggedWorkSessionDeps,
  providerId: string,
  error: SystemExecutionOptionsModelLoadError | null,
): ApiError {
  const setup = error === null ? null : providerSetupError(deps, error);
  if (setup !== null) return setup;
  const name =
    deps.providerRegistry.get(providerId)?.info.displayName ?? providerId;
  const reason =
    error === null
      ? "Try again once the host is connected."
      : error.code === "provider_unavailable"
        ? `${name}'s provider plugin failed to load. Reinstall or re-enable it, then try again.`
        : error.code === "timeout"
          ? `${name} took too long to list its models on this host. Try again.`
          : `${name} failed to list its models on this host. Try again in a minute.`;
  return new ApiError(
    503,
    "model_catalog_unavailable",
    `Unable to load ${name} models to validate the change. ${reason}`,
    error === null ? undefined : { details: error },
  );
}

function resolveFallbackModel(
  deps: LoggedWorkSessionDeps,
  thread: Thread,
): string | null {
  const lastExecution = getLastExecutionOptions(deps, thread.id);
  if (lastExecution?.model) {
    return lastExecution.model;
  }
  const projectDefaults = getProjectExecutionDefaults(deps.db, {
    projectId: thread.projectId,
  });
  return projectDefaults?.model ?? null;
}
