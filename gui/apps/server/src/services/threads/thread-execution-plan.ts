import { eq } from "drizzle-orm";
import {
  cloudroomThreads,
  getEnvironment,
  getProjectExecutionDefaults,
  getStoredProviderModelCatalog,
  getStampedPlanTurnId,
  getThread,
  type EnvironmentRow,
} from "@cloudroom/db";
import {
  THREAD_PLAN_EXIT_OPERATION,
  availableModelSchema,
  currentModel,
  permissionModeRank,
  providerModelCatalogDependsOnWorkspace,
  resolvedThreadExecutionOptionsSchema,
  type AvailableModel,
  type CallerExecutionInputSource,
  permissionModeValues,
  type PermissionMode,
  type ProjectExecutionDefaults,
  type ReasoningLevel,
  type ResolvedThreadExecutionOptions,
  type ServiceTier,
  type ThreadExecutionSource,
} from "@cloudroom/domain";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import type { ProviderRegistryService } from "../providers/provider-registry.js";
import {
  clampPermissionModeToHost,
  isHostPermissionCeilingConflictError,
  resolveEnvironmentHostId,
} from "../hosts/permission-ceiling.js";
import {
  DEFAULT_REASONING_LEVEL,
  DEFAULT_SERVICE_TIER,
  resolveThreadExecutionPermissionMode,
} from "./thread-default-policy.js";
import { rehydrateThreadJournalToSqlite } from "./history-timeline.js";
import {
  getLastExecutionOptions,
  getLastTurnExecution,
  initialSwitchPermissionMode,
  isPreSwitchModel,
} from "./thread-events.js";
import {
  getSupportedReasoningLevelsForProvider,
  reconcileInheritedReasoningLevel,
} from "./thread-reasoning-policy.js";

interface ExecutionPlanFieldInput<TValue> {
  source: CallerExecutionInputSource;
  value: TValue;
}

interface ExistingThreadExecutionInput {
  model?: ExecutionPlanFieldInput<string>;
  permissionMode?: ExecutionPlanFieldInput<PermissionMode>;
  reasoningLevel?: ExecutionPlanFieldInput<ReasoningLevel>;
  serviceTier?: ExecutionPlanFieldInput<ServiceTier>;
}

export interface ExistingThreadExecutionInputRequest {
  model?: string;
  permissionMode?: PermissionMode;
  reasoningLevel?: ReasoningLevel;
  serviceTier?: ServiceTier;
  executionInputSources?: ExistingThreadExecutionInputRequestSources;
}

interface ExistingThreadExecutionInputRequestSources {
  model?: CallerExecutionInputSource;
  permissionMode?: CallerExecutionInputSource;
  reasoningLevel?: CallerExecutionInputSource;
  serviceTier?: CallerExecutionInputSource;
}

interface ResolveExistingThreadExecutionPlanArgs {
  executionSource: ThreadExecutionSource;
  hostId?: string | null;
  input: ExistingThreadExecutionInput;
  projectDefaults?: ProjectExecutionDefaults | null;
  threadId: string;
}

interface ExistingThreadExecutionPlan {
  resolvedExecution: ResolvedThreadExecutionOptions;
}

export function resolveExistingThreadPermissionMode(
  deps: Pick<AppDeps, "db" | "providerRegistry"> &
    Partial<Pick<AppDeps, "historyStore">>,
  threadId: string,
  options?: { providerId?: string; requested?: PermissionMode | undefined },
): PermissionMode {
  const thread = getThread(deps.db, threadId);
  if (!thread) {
    throw new ApiError(404, "thread_not_found", "Thread not found");
  }
  const effectiveThread =
    options?.providerId !== undefined &&
    options.providerId !== thread.providerId
      ? { ...thread, providerId: options.providerId }
      : thread;
  rehydrateThreadJournalToSqlite(deps.db, thread.id, deps.historyStore);
  const projectDefaults = getProjectExecutionDefaults(deps.db, {
    projectId: thread.projectId,
  });
  const parentThread =
    thread.parentThreadId !== null
      ? getThread(deps.db, thread.parentThreadId)
      : null;
  if (parentThread !== null) {
    rehydrateThreadJournalToSqlite(deps.db, parentThread.id, deps.historyStore);
  }
  const lastExecution = getLastExecutionOptions(deps, thread.id);
  const policy = {
    isInPlanMode: lastExecution ? isInPlanMode(deps, thread.id) : () => false,
    parentThread,
    parentThreadExecutionPermissionMode:
      parentThread !== null
        ? getLastExecutionOptions(deps, parentThread.id)?.permissionMode
        : undefined,
    projectExecutionPermissionMode:
      projectDefaults?.providerId === thread.providerId
        ? projectDefaults.permissionMode
        : undefined,
    thread,
  };
  // A switch inherits this thread's access, even before its first turn. The
  // target's project default could either block Full or silently grant it.
  const lastExecutionPermissionMode =
    lastExecution?.permissionMode ??
    initialSwitchPermissionMode(deps, thread) ??
    (effectiveThread !== thread
      ? resolveThreadExecutionPermissionMode(deps.providerRegistry, policy)
      : undefined);
  const permissionMode = clampPermissionModeToHost(deps, {
    hostId: resolveEnvironmentHostId(deps, thread.environmentId),
    permissionMode: resolveThreadExecutionPermissionMode(
      deps.providerRegistry,
      {
        ...policy,
        lastExecutionPermissionMode,
        requestedPermissionMode: options?.requested,
        thread: effectiveThread,
      },
    ),
    providerId: effectiveThread.providerId,
  });
  validateProviderPermissionMode(
    deps.providerRegistry,
    effectiveThread.providerId,
    permissionMode,
  );
  return permissionMode;
}

/** Whether a thread is still in Codex's Plan mode (#3077), on whichever agent it runs now. */
function isInPlanMode(deps: Pick<AppDeps, "db">, threadId: string) {
  return () =>
    getStampedPlanTurnId(deps.db, {
      threadId,
      exitOperation: THREAD_PLAN_EXIT_OPERATION,
    }) !== null;
}

function createMissingThreadExecutionModelError(threadId: string): ApiError {
  return new ApiError(
    500,
    "internal_error",
    `Thread ${threadId} has no stored execution model`,
  );
}

class ProviderCapabilityValidationError extends ApiError {}

function isMissingThreadExecutionModelError(
  error: unknown,
  threadId: string,
): boolean {
  return (
    error instanceof ApiError &&
    error.body.code === "internal_error" &&
    error.body.message === `Thread ${threadId} has no stored execution model`
  );
}

function isProviderCapabilityValidationError(
  error: unknown,
): error is ProviderCapabilityValidationError {
  return error instanceof ProviderCapabilityValidationError;
}

function hasExecutionInput(input: ExistingThreadExecutionInput): boolean {
  return (
    input.model !== undefined ||
    input.permissionMode !== undefined ||
    input.reasoningLevel !== undefined ||
    input.serviceTier !== undefined
  );
}

function toRequestInputField<TValue>(
  value: TValue | undefined,
  source: CallerExecutionInputSource | undefined,
): ExecutionPlanFieldInput<TValue> | undefined {
  if (value === undefined || source === undefined) {
    return undefined;
  }
  return { source, value };
}

function resolveRequestInputSource(
  sources: ExistingThreadExecutionInputRequestSources | undefined,
  field: keyof ExistingThreadExecutionInputRequestSources,
): CallerExecutionInputSource | undefined {
  if (sources === undefined) {
    return "explicit";
  }
  return sources[field];
}

export function buildExistingThreadExecutionInput(
  request: ExistingThreadExecutionInputRequest,
): ExistingThreadExecutionInput {
  const sources = request.executionInputSources;
  const model = toRequestInputField(
    request.model,
    resolveRequestInputSource(sources, "model"),
  );
  const serviceTier = toRequestInputField(
    request.serviceTier,
    resolveRequestInputSource(sources, "serviceTier"),
  );
  const reasoningLevel = toRequestInputField(
    request.reasoningLevel,
    resolveRequestInputSource(sources, "reasoningLevel"),
  );
  const permissionMode = toRequestInputField(
    request.permissionMode,
    resolveRequestInputSource(sources, "permissionMode"),
  );
  return {
    ...(model ? { model } : {}),
    ...(serviceTier ? { serviceTier } : {}),
    ...(reasoningLevel ? { reasoningLevel } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  };
}

/** `saved` is a send naming no mode to an existing thread (#4368). When every mode its agent offers is wider than the
 *  thread's own, and a send naming the narrowest passes (no parent's or machine's limit lowers it), the error names
 *  that send: only the user may widen a thread. */
function validateProviderPermissionMode(
  registry: ProviderRegistryService,
  providerId: string,
  permissionMode: PermissionMode,
  saved?: { threadId: string; passes: (mode: PermissionMode) => boolean },
  requestedOnCreate?: PermissionMode,
): void {
  const supported = registry.getSupportedPermissionModes(providerId);
  if (!supported || supported.includes(permissionMode)) {
    return;
  }

  let message = `Provider ${providerId} only supports ${supported.join(", ")} permission mode.`;
  // Only a parent can lower a supported request to an unsupported mode. A machine limit throws its own error.
  if (requestedOnCreate !== undefined && supported.includes(requestedOnCreate)) {
    message += ` The parent thread limits this child to ${permissionMode}.`;
  }
  const narrowest = permissionModeValues.find((mode) =>
    supported.includes(mode),
  );
  const fix =
    saved !== undefined &&
    narrowest !== undefined &&
    permissionModeRank(narrowest) > permissionModeRank(permissionMode) &&
    saved.passes(narrowest);
  throw new ProviderCapabilityValidationError(
    400,
    "invalid_request",
    fix
      ? `${message} This thread is set to ${permissionMode}, and Cloudroom won't widen its access on its own: the user can send it a message with \`room-cli thread tell ${saved.threadId} --permission-mode ${narrowest}\` on their computer.`
      : message,
  );
}

function validateProviderReasoningLevel(
  registry: ProviderRegistryService,
  providerId: string,
  reasoningLevel: ReasoningLevel,
  readKnownModel?: () => AvailableModel | undefined,
): void {
  const supportedLevels = getSupportedReasoningLevelsForProvider(
    registry,
    providerId,
  );
  if (
    supportedLevels.length === 0 ||
    supportedLevels.includes(reasoningLevel)
  ) {
    return;
  }
  const modelSupportsLevel =
    readKnownModel?.()?.supportedReasoningEfforts.some(
      (effort) => effort.reasoningEffort === reasoningLevel,
    ) ?? false;
  if (modelSupportsLevel) {
    return;
  }

  throw new ProviderCapabilityValidationError(
    400,
    "invalid_request",
    `Provider ${providerId} does not support ${reasoningLevel} reasoning level. Supported reasoning levels: ${supportedLevels.join(", ")}.`,
  );
}

function resolveRequiredField<TValue>(
  candidates: readonly (TValue | undefined)[],
): TValue | null {
  for (const candidate of candidates) {
    if (candidate !== undefined) {
      return candidate;
    }
  }
  return null;
}

function resolveFieldWithDefault<TValue>(
  candidates: readonly (TValue | undefined)[],
  defaultValue: TValue,
): TValue {
  return resolveRequiredField(candidates) ?? defaultValue;
}

function findModelInCatalogJson(
  json: string,
  modelId: string,
): AvailableModel | undefined {
  try {
    const raw: unknown = JSON.parse(json);
    if (!Array.isArray(raw)) return undefined;
    for (const item of raw) {
      if (
        typeof item === "object" &&
        item !== null &&
        "model" in item &&
        item.model === modelId
      ) {
        const parsed = availableModelSchema.safeParse(item);
        if (parsed.success) return parsed.data;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function findModelInStoredCatalog(
  deps: Pick<AppDeps, "db">,
  key: { hostId: string; providerId: string; scopeKey: string },
  modelId: string,
): AvailableModel | undefined {
  const row = getStoredProviderModelCatalog(deps.db, key);
  if (row === null) return undefined;
  return (
    findModelInCatalogJson(row.modelsJson, modelId) ??
    findModelInCatalogJson(row.selectedOnlyModelsJson, modelId)
  );
}

type ExistingThreadExecutionPlanDeps = Pick<
  AppDeps,
  "db" | "providerRegistry"
> &
  Partial<Pick<AppDeps, "historyStore" | "lifecycleDedupers">>;

export function findKnownProviderModel(
  deps: ExistingThreadExecutionPlanDeps,
  args: {
    getCwd: () => string | null;
    hostId: string | null;
    model: string;
    providerId: string;
  },
): AvailableModel | undefined {
  const registration = deps.providerRegistry.get(args.providerId);
  if (args.hostId !== null && registration !== null) {
    const cwd = providerModelCatalogDependsOnWorkspace(
      registration.info.capabilities.modelCatalogScope,
    )
      ? args.getCwd()
      : null;
    const catalogStore = deps.lifecycleDedupers?.providerModelCatalogs;
    const stored =
      catalogStore !== undefined
        ? catalogStore.findKnownModel(deps, {
            cwd,
            hostId: args.hostId,
            model: args.model,
            provider: registration.info,
          })
        : findModelInStoredCatalog(
            deps,
            {
              hostId: args.hostId,
              providerId: args.providerId,
              scopeKey: cwd ?? "",
            },
            args.model,
          );
    if (stored !== undefined) return stored;
  }
  return registration?.fallbackModels.find(
    (candidate) => candidate.model === args.model,
  );
}

const pendingSelectionSchema = resolvedThreadExecutionOptionsSchema
  .pick({ model: true, reasoningLevel: true })
  .partial();

export async function resolveExistingThreadExecutionPlan(
  deps: ExistingThreadExecutionPlanDeps,
  args: ResolveExistingThreadExecutionPlanArgs,
): Promise<ExistingThreadExecutionPlan> {
  // A thread v194 moved into `history/` has no saved model in SQLite until it is put back.
  rehydrateThreadJournalToSqlite(deps.db, args.threadId, deps.historyStore);
  const lastTurn = getLastTurnExecution(deps, args.threadId);
  const lastExecution = lastTurn?.execution ?? null;
  const thread = getThread(deps.db, args.threadId);
  if (!thread) {
    throw new ApiError(404, "thread_not_found", "Thread not found");
  }
  const rawProjectExecution =
    args.projectDefaults === undefined
      ? getProjectExecutionDefaults(deps.db, {
          projectId: thread.projectId,
        })
      : args.projectDefaults;
  const projectExecution =
    rawProjectExecution?.providerId === thread.providerId
      ? rawProjectExecution
      : null;
  const parentThread =
    thread.parentThreadId !== null
      ? getThread(deps.db, thread.parentThreadId)
      : null;
  if (parentThread !== null) {
    rehydrateThreadJournalToSqlite(deps.db, parentThread.id, deps.historyStore);
  }
  const parentExecution =
    parentThread !== null
      ? getLastExecutionOptions(deps, parentThread.id)
      : null;
  // A Cloud thread runs the model its Core binding names; the last turn's can be an earlier agent's (a switch before
  // the first start, say).
  const cloudModel = thread.executionTarget === "cloud"
    ? deps.db.select({ model: cloudroomThreads.model }).from(cloudroomThreads).where(eq(cloudroomThreads.threadId, thread.id)).get()?.model
    : undefined;
  let loadedEnvironment: EnvironmentRow | null | undefined;
  const readEnvironment = (): EnvironmentRow | null => {
    if (loadedEnvironment === undefined) {
      loadedEnvironment =
        thread.environmentId !== null
          ? getEnvironment(deps.db, thread.environmentId)
          : null;
    }
    return loadedEnvironment;
  };
  const hostId =
    args.hostId === undefined
      ? (readEnvironment()?.hostId ?? null)
      : args.hostId;
  // The old agent's model, sent before a turn ran on the one the thread switched to, came with its effort: the
  // switch's saved ones run instead, at the message's own speed (#3315).
  const {
    model: _staleModel,
    reasoningLevel: _staleEffort,
    ...kept
  } = args.input;
  const input: ExistingThreadExecutionInput = isPreSwitchModel(deps, {
    threadId: thread.id,
    providerId: thread.providerId,
    model: args.input.model?.value,
    savedModel: thread.modelOverride,
    lastTurn,
    offers: (providerId, model) =>
      findKnownProviderModel(deps, {
        getCwd: () => readEnvironment()?.path ?? null,
        hostId,
        model,
        providerId,
      }) !== undefined,
  })
    ? kept
    : args.input;
  // A tell can queue before the first turn records the spawn's model and effort (#5885).
  const fromThreadCreate = args.projectDefaults !== undefined;
  const pending =
    !fromThreadCreate && thread.status === "pending" && thread.startupContext !== null
      ? pendingSelectionSchema.safeParse(JSON.parse(thread.startupContext)).data
      : undefined;
  const pickedModel = resolveRequiredField<string>([
    input.model?.value,
    thread.modelOverride ?? undefined,
    cloudModel,
    lastExecution?.model,
    pending?.model,
    projectExecution?.model,
  ]);
  if (!pickedModel) {
    throw createMissingThreadExecutionModelError(args.threadId);
  }
  // A Cloud session keeps the ID it started with: the website runs a retired one.
  const model = thread.executionTarget === "cloud" ? pickedModel : currentModel(pickedModel);

  const lastExecutionPermissionMode =
    lastExecution?.permissionMode ??
    (fromThreadCreate || input.permissionMode
      ? undefined
      : initialSwitchPermissionMode(deps, thread));
  const resolvePermissionMode = (requested: PermissionMode | undefined) =>
    clampPermissionModeToHost(deps, {
      hostId,
      permissionMode: resolveThreadExecutionPermissionMode(
        deps.providerRegistry,
        {
          requestedPermissionMode: requested,
          isInPlanMode: lastExecution
            ? isInPlanMode(deps, thread.id)
            : () => false,
          lastExecutionPermissionMode,
          parentThread,
          parentThreadExecutionPermissionMode: parentExecution?.permissionMode,
          projectExecutionPermissionMode: projectExecution?.permissionMode,
          thread,
        },
      ),
      providerId: thread.providerId,
    });
  const permissionMode = resolvePermissionMode(input.permissionMode?.value);
  validateProviderPermissionMode(
    deps.providerRegistry,
    thread.providerId,
    permissionMode,
    input.permissionMode === undefined && !fromThreadCreate
      ? {
          threadId: thread.id,
          // The named send must pass the same way, not be lowered back.
          passes: (mode) => {
            try {
              return resolvePermissionMode(mode) === mode;
            } catch (error) {
              if (isHostPermissionCeilingConflictError(error)) return false;
              throw error;
            }
          },
        }
      : undefined,
    fromThreadCreate ? input.permissionMode?.value : undefined,
  );

  const explicitReasoningLevel = input.reasoningLevel?.value;
  let reasoningLevel = resolveFieldWithDefault<ReasoningLevel>(
    [
      explicitReasoningLevel,
      thread.reasoningLevelOverride ?? undefined,
      lastExecution?.reasoningLevel,
      pending?.reasoningLevel,
      projectExecution?.reasoningLevel,
    ],
    DEFAULT_REASONING_LEVEL,
  );
  // Core checks a Cloud thread's level against its own catalog, which has levels the Mac's lacks ("none").
  if (thread.executionTarget !== "cloud") {
    let knownModel: AvailableModel | undefined;
    let knownModelLoaded = false;
    const readKnownModel = (): AvailableModel | undefined => {
      if (!knownModelLoaded) {
        knownModelLoaded = true;
        knownModel = findKnownProviderModel(deps, {
          getCwd: () => readEnvironment()?.path ?? null,
          hostId,
          model,
          providerId: thread.providerId,
        });
      }
      return knownModel;
    };
    // Inherited effort can outlive a harness or model switch; reconcile it while keeping explicit and create-time requests strict (#2239, #2692).
    if (explicitReasoningLevel === undefined && !fromThreadCreate) {
      reasoningLevel = reconcileInheritedReasoningLevel(deps.providerRegistry, {
        level: reasoningLevel,
        model: readKnownModel(),
        providerId: thread.providerId,
      });
    }
    validateProviderReasoningLevel(
      deps.providerRegistry,
      thread.providerId,
      reasoningLevel,
      fromThreadCreate ? undefined : readKnownModel,
    );
  }

  const supportsServiceTier =
    deps.providerRegistry.get(thread.providerId)?.info.capabilities
      .supportsServiceTier ?? true;
  const serviceTier = resolveFieldWithDefault<ServiceTier>(
    supportsServiceTier
      ? [
          input.serviceTier?.value,
          thread.serviceTierOverride ?? undefined,
          lastExecution?.serviceTier,
          projectExecution?.serviceTier,
        ]
      : // No fast mode (Antigravity): an older client's Fast runs at the default speed instead of failing.
        [],
    DEFAULT_SERVICE_TIER,
  );

  const resolvedExecution = {
    model,
    permissionMode,
    reasoningLevel,
    serviceTier,
    source: args.executionSource,
  };
  return {
    resolvedExecution,
  };
}

export async function tryResolveExistingThreadExecutionPlan(
  deps: ExistingThreadExecutionPlanDeps,
  args: ResolveExistingThreadExecutionPlanArgs,
): Promise<ExistingThreadExecutionPlan | null> {
  try {
    return await resolveExistingThreadExecutionPlan(deps, args);
  } catch (error) {
    if (isMissingThreadExecutionModelError(error, args.threadId)) {
      return null;
    }
    if (
      !hasExecutionInput(args.input) &&
      (isProviderCapabilityValidationError(error) ||
        isHostPermissionCeilingConflictError(error))
    ) {
      return null;
    }
    throw error;
  }
}
