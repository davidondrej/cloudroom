import {
  CLOUD_NATIVE_FORK_PROVIDERS,
  EXPERIMENT,
  followModel,
  isExperiment,
  usesTextFork,
  personalProjectAllowsEnvironment,
  reasoningLevelSchema,
  reconcileReasoningLevel,
  unofferedModelMessage,
} from "@cloudroom/domain";
import { cloudExecution, cloudroom, isCloudThread } from "../cloudroom/commands.js";
import { normalizeCloudProvider, unsupportedCloudProvider } from "../cloudroom/events.js";
import { refuseExperiment } from "../cloudroom/protocol.js";
import { asksForExperiment } from "../plugins/plugin-mentions.js";
import { rememberFirstAgent } from "../system/first-agent.js";
import { noteMessageSent } from "../system/first-response-telemetry.js";
import type { TelemetryExecution } from "../system/telemetry.js";
import { prepareLocalFork, prepareLocalForkCode } from "../cloudroom/teleport-local.js";
import { forkModel, textForkSequence, prepareLocalForkWorktree } from "../cloudroom/fork.js";
import { messagesSeed } from "./thread-harness-switch.js";
import { ensureProjectCheckoutForThread } from "../projects/project-source-setup.js";
import { assertEnvironmentPathAvailable } from "../environments/path-admission.js";
import { eq } from "drizzle-orm";
import { requestThreadId } from "@cloudroom/config/spawn-request";
import {
  cloudroomThreads,
  deleteThread,
  getProjectExecutionDefaults,
  getEnvironment,
  getLatestCompletedThreadContextClearSequence,
  getThread,
} from "@cloudroom/db";
import type {
  AvailableModel,
  ProjectExecutionDefaults,
  Project,
  PromptInput,
  ReasoningLevel,
  Thread,
  ThreadOriginKind,
  ThreadVisibility,
} from "@cloudroom/domain";
import type {
  AppDeps,
  LoggedPendingInteractionWorkSessionDeps,
} from "../../types.js";
import { ApiError } from "../../errors.js";
import { ensureHostSessionReadyForWork } from "../hosts/host-lifecycle.js";
import { buildExecutionOptions } from "./thread-commands.js";
import {
  copyForkSourceHistory,
  recordImportFork,
  recordTextImport,
  nativeForkPoint,
  textForkMessages,
  resolveThreadForkPoint,
  type ThreadForkHistory,
  type ThreadForkPoint,
} from "./thread-fork-history.js";
import {
  rememberProjectExecutionDefaultsForCreate,
  resolveProjectExecutionDefaultsForCreate,
  shouldRememberProjectExecutionDefaults,
} from "./project-execution-defaults.js";
import { validatePromptAttachmentReferences } from "../projects/attachments.js";
import {
  appendPluginMentionContext,
  captureUserMessageSentTelemetry,
} from "./thread-send.js";
import {
  attemptDispatch,
  hostIdForEnvironmentIntent,
  type PendingThreadStartContext,
} from "./dispatch-attempt.js";
import { setThreadStartupContext } from "@cloudroom/db";
import { buildExistingThreadExecutionInput } from "./thread-execution-plan.js";
import { emitPluginThreadDeleted } from "../plugins/plugin-thread-events.js";
import {
  createThreadRecord,
  forgetSpawnModelRequest,
  getThreadSafe,
  hasRecordedSpawnModelRequest,
  isBareFamilyModel,
  rememberSpawnModelRequest,
  requestConflict,
  requirePublicProjectForThreadCreate,
  savedSpawnIntent,
  spawnConflicts,
  spawnIntent,
  type SpawnIntent,
} from "./thread-create-helpers.js";
import {
  resolveStableThreadRequestEnvironment,
  type ResolvedStableThreadRequestEnvironment,
} from "./thread-request-eligibility.js";
import {
  requireEnvironmentPlacementHost,
  resolveThreadEnvironmentPlacement,
} from "./thread-environment-placement.js";
import {
  buildProviderThreadExecutionDefaults,
  resolveCreateThreadEnvironment,
  supportedReasoningLevel,
} from "./thread-default-policy.js";
import {
  getSupportedReasoningLevelsForProvider,
  resolveSupportedReasoningLevelsForModel,
} from "./thread-reasoning-policy.js";
import { assertValidParentThread } from "./thread-parent.js";
import { offersSignIn } from "./thread-lifecycle.js";
import {
  type ThreadCreateServiceRequestInput,
  type ThreadCreateServiceRequest,
} from "./thread-create-request.js";
import { deriveTitleFallback } from "./title-generation.js";
import type { ThreadProvisionEnvironmentIntent } from "./thread-startup-store.js";
import {
  providerSetupError,
  resolveSystemProviderModels,
} from "../system/execution-options.js";
import {
  createCheckoutInspectionCache,
  getCachedProjectSourceByHost,
} from "../environments/provider-availability.js";
import {
  requireConnectedPrimaryHostId,
  resolvePrimaryHostId,
} from "../hosts/primary-host.js";
import {
  getEnvironmentProvider,
  listEnvironmentCompositions,
} from "../plugins/plugin-environment-provider-registry.js";

type ThreadCreateDeps = LoggedPendingInteractionWorkSessionDeps;

interface ImportedText {
  history: ThreadForkHistory;
  seed: PromptInput[];
  /** The seed already rides in the first message (a text fork with one). */
  carried?: true;
}

interface CreateProvisioningThreadArgs {
  deferFork: boolean;
  environmentId: string | null;
  executionDefaults: Parameters<
    typeof buildExecutionOptions
  >[2]["projectDefaults"];
  fork: ThreadForkPoint | null;
  importedText?: ImportedText;
  request: ThreadCreateServiceRequest;
  providerInput?: ThreadCreateServiceRequestInput["input"];
}

interface ResolveForkPointArgs {
  originKind: ThreadOriginKind | null;
  providerId: string;
  sourceSeqEnd: number | undefined;
  sourceThread: Thread | null;
}

interface ResolveCatalogExecutionDefaultsArgs {
  cwd?: string;
  executionDefaults: ProjectExecutionDefaults | null;
  hostId: string | null;
  providerId: string;
  providerFallbackCandidates: readonly string[];
  remembersStart: boolean;
  requestedModel: string | null;
  requestedReasoningLevel: boolean;
}

/** A spawn that names a reasoning level the model doesn't offer used to start and die in its first turn with
 *  "model does not support thinking level". Refuse it here, as a thread update already does, before anything is saved. */
async function assertRequestedReasoningLevelSupported(
  deps: ThreadCreateDeps,
  args: {
    cwd?: string | undefined;
    hostId: string | null;
    model: string | null;
    providerId: string;
    reasoningLevel: ReasoningLevel;
  },
): Promise<void> {
  if (args.hostId === null || args.model === null) return;
  const catalog = await resolveSystemProviderModels(deps, {
    ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
    hostId: args.hostId,
    providerId: args.providerId,
    requiredModel: args.model,
  }).catch(() => null);
  // A listing that failed or didn't offer the model says nothing about its levels.
  if (catalog === null || catalog.modelLoadError !== null) return;
  const entry = [...catalog.models, ...catalog.selectedOnlyModels].find(
    (candidate) => candidate.model === args.model,
  );
  if (entry === undefined) return;
  const supported = resolveSupportedReasoningLevelsForModel(deps.providerRegistry, {
    model: entry,
    providerId: args.providerId,
  });
  if (supported.length === 0 || supported.includes(args.reasoningLevel)) return;
  throw new ApiError(
    400,
    "invalid_request",
    `Reasoning level "${args.reasoningLevel}" is not supported by model "${args.model}". Supported reasoning levels: ${supported.join(", ")}.`,
  );
}

/** A Cloud start has no child host, so its catalog can only come from this Mac. An older local CLI lists fewer levels
 *  than the Cloud VM offers, so refusing the level would block a spawn that runs on the VM. Move the wish to the nearest
 *  level the local catalog offers instead, as an update does. An incomplete catalog (failed listing, model not listed)
 *  says nothing about the VM, so the wish stays unchanged. */
async function reconcileRequestedReasoningLevelForCloud(
  deps: ThreadCreateDeps,
  args: {
    hostId: string | null;
    model: string | null;
    providerId: string;
    reasoningLevel: ReasoningLevel;
  },
): Promise<ReasoningLevel> {
  if (args.hostId === null || args.model === null) return args.reasoningLevel;
  const catalog = await resolveSystemProviderModels(deps, {
    hostId: args.hostId,
    providerId: args.providerId,
    requiredModel: args.model,
  }).catch(() => null);
  if (catalog === null || catalog.modelLoadError !== null) return args.reasoningLevel;
  const entry = [...catalog.models, ...catalog.selectedOnlyModels].find(
    (candidate) => candidate.model === args.model,
  );
  if (entry === undefined) return args.reasoningLevel;
  const supported = resolveSupportedReasoningLevelsForModel(deps.providerRegistry, {
    model: entry,
    providerId: args.providerId,
  });
  if (supported.length === 0 || supported.includes(args.reasoningLevel)) return args.reasoningLevel;
  return reconcileReasoningLevel(args.reasoningLevel, supported);
}

async function loadCatalogDefaultForProvider(
  deps: ThreadCreateDeps,
  args: {
    cwd?: string;
    hostId: string;
    model?: string;
    providerId: string;
    /** Move a level the provider rejects to one it accepts (#2239). */
    reconcile?: boolean;
  },
): Promise<
  | { defaults: ProjectExecutionDefaults; fallback: boolean; model: AvailableModel }
  | ApiError
> {
  const catalog = await resolveSystemProviderModels(deps, {
    ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
    hostId: args.hostId,
    providerId: args.providerId,
  });
  const loadError = catalog.modelLoadError;
  // A missing CLI needs a reinstall (#907); a signed-out agent with a sign-in command needs its login (#1160).
  const setup =
    loadError !== null &&
    (loadError.code !== "auth_required" ||
      offersSignIn(deps.providerRegistry, args.providerId))
      ? providerSetupError(deps, loadError)
      : null;
  if (setup !== null) return setup;
  // A failed or slow listing starts on the fallback or last listed models (#1399), as a switch does (#1291).
  const fallback =
    (loadError?.code === "timeout" || loadError?.code === "failed") &&
    catalog.models.length > 0;
  if (loadError !== null && !fallback) {
    return new ApiError(
      503,
      "model_catalog_unavailable",
      `Unable to load ${args.providerId} models to resolve the default. Try again once the host is connected and the provider is ready.`,
      {
        details: loadError,
        retryable: true,
      },
    );
  }
  const defaultModel =
    args.model === undefined
      ? (catalog.models.find((model) => model.isDefault) ?? catalog.models[0])
      : [...catalog.models, ...catalog.selectedOnlyModels].find(
          (model) => model.model === args.model,
        );
  if (defaultModel === undefined) {
    return new ApiError(
      503,
      "model_catalog_unavailable",
      `The ${args.providerId} model catalog is empty, so no default model can be resolved.`,
      true,
    );
  }
  const defaults = buildProviderThreadExecutionDefaults(deps.providerRegistry, {
    providerId: args.providerId,
    model: defaultModel,
  });
  if (args.reconcile === true) {
    defaults.reasoningLevel = supportedReasoningLevel(deps.providerRegistry, {
      level: defaults.reasoningLevel,
      model: defaultModel,
      providerId: args.providerId,
    });
  }
  return { defaults, fallback, model: defaultModel };
}

const LISTED_MODEL_WAIT_MS = 2_000;

/** A remembered Claude model saved as `claude-opus-5.5` fails to start while
 *  `claude-opus-5-5` works (#2202). Use the hyphen ID only when the catalog
 *  lists it and not the dotted one; anything else keeps the remembered value. */
async function listedRememberedModel(
  deps: ThreadCreateDeps,
  args: { cwd?: string; hostId: string; remembered: ProjectExecutionDefaults },
): Promise<ProjectExecutionDefaults> {
  const { remembered } = args;
  const hyphenated = remembered.model.replace(/(\d)\.(\d)/gu, "$1-$2");
  if (remembered.providerId !== "claude-code" || hyphenated === remembered.model)
    return remembered;
  // A cached catalog answers at once; a cold listing gets 2 s, then the start goes on as before.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const catalog = await Promise.race([
    resolveSystemProviderModels(deps, {
      ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
      hostId: args.hostId,
      providerId: remembered.providerId,
    }).catch(() => null),
    new Promise<null>((resolve) => {
      timer = setTimeout(resolve, LISTED_MODEL_WAIT_MS, null);
    }),
  ]).finally(() => clearTimeout(timer));
  // A failed listing returns fallback entries; only a real listing decides.
  if (catalog === null || catalog.modelLoadError !== null) return remembered;
  const listed = new Set(
    [...catalog.models, ...catalog.selectedOnlyModels].map((model) => model.model),
  );
  if (listed.has(remembered.model) || !listed.has(hyphenated)) return remembered;
  deps.logger.warn(
    { from: remembered.model, to: hyphenated },
    "Remembered model is not listed; using the listed hyphen ID",
  );
  return { ...remembered, model: hyphenated };
}

async function resolveCatalogExecutionDefaults(
  deps: ThreadCreateDeps,
  args: ResolveCatalogExecutionDefaultsArgs,
): Promise<ProjectExecutionDefaults | null> {
  if (args.executionDefaults !== null) {
    // A start saved as the project default keeps the stored ID as is (#2202).
    const remembered =
      args.requestedModel !== null || args.hostId === null || args.remembersStart
        ? args.executionDefaults
        : await listedRememberedModel(deps, {
            ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
            hostId: args.hostId,
            remembered: args.executionDefaults,
          });
    // A start saved as the project default never reconciles, so nothing reconciled is saved (#2239).
    const levels = getSupportedReasoningLevelsForProvider(
      deps.providerRegistry,
      args.providerId,
    );
    if (
      args.requestedReasoningLevel ||
      args.hostId === null ||
      args.remembersStart ||
      levels.length === 0 ||
      levels.includes(remembered.reasoningLevel)
    )
      return remembered;
    const result = await loadCatalogDefaultForProvider(deps, {
      ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
      hostId: args.hostId,
      model: args.requestedModel ?? remembered.model,
      providerId: args.providerId,
    }).catch(() => null);
    if (result === null || result instanceof ApiError || result.fallback)
      return remembered;
    return {
      ...remembered,
      reasoningLevel: supportedReasoningLevel(deps.providerRegistry, {
        level: remembered.reasoningLevel,
        model: result.model,
        providerId: args.providerId,
      }),
    };
  }
  if (args.requestedModel !== null) {
    // Nothing remembered: start at the requested model's own level (#656).
    if (args.requestedReasoningLevel || args.hostId === null) return null;
    const result = await loadCatalogDefaultForProvider(deps, {
      ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
      hostId: args.hostId,
      model: args.requestedModel,
      providerId: args.providerId,
      reconcile: !args.remembersStart,
    }).catch(() => null);
    // A missing CLI can't start whatever the model (#2226).
    if (
      result instanceof ApiError &&
      result.body.code === "provider_cli_missing"
    )
      throw result;
    return result instanceof ApiError || result?.fallback
      ? null
      : (result?.defaults ?? null);
  }

  if (args.hostId === null) {
    throw new ApiError(
      400,
      "model_required",
      "Pick a model: this environment provider has no machine yet to list a default from, and the project has no remembered one.",
    );
  }

  const candidates = [args.providerId, ...args.providerFallbackCandidates];
  let lastError: ApiError | null = null;
  let fallback: ProjectExecutionDefaults | null = null;
  for (const providerId of candidates) {
    const result = await loadCatalogDefaultForProvider(deps, {
      ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
      hostId: args.hostId,
      providerId,
      reconcile: !args.remembersStart,
    });
    if (result instanceof ApiError) {
      lastError = result;
    } else if (!result.fallback) {
      return result.defaults;
    } else {
      // A provider that lists its models beats another one's fallback.
      fallback ??= result.defaults;
    }
  }
  if (fallback !== null) return fallback;
  throw lastError;
}

/** A Cloud Claude start with no level uses this Mac's catalog default, which
 *  reads the same Claude settings Cloud copies to the VM (#656). */
async function withCloudDefaultReasoningLevel(
  deps: ThreadCreateDeps,
  request: ThreadCreateServiceRequestInput,
): Promise<ThreadCreateServiceRequestInput> {
  const { model, providerId, requestId } = request;
  if (
    request.reasoningLevel !== undefined ||
    providerId !== "claude-code" ||
    request.originKind === "fork"
  )
    return request;
  // A retry of the same start keeps its saved level, even if the catalog changed.
  const saved = requestId
    ? deps.db
        .select()
        .from(cloudroomThreads)
        .where(eq(cloudroomThreads.startRequestId, requestId))
        .get()
    : undefined;
  const savedLevel = reasoningLevelSchema.safeParse(saved?.reasoning);
  if (savedLevel.success)
    return { ...request, reasoningLevel: savedLevel.data };
  const remembered = getProjectExecutionDefaults(deps.db, {
    projectId: request.projectId,
  });
  if (remembered?.providerId === providerId)
    return { ...request, reasoningLevel: remembered.reasoningLevel };
  const defaults = model
    ? await Promise.resolve()
        .then(() =>
          loadCatalogDefaultForProvider(deps, {
            hostId: requireConnectedPrimaryHostId(deps),
            model,
            providerId,
          }),
        )
        .catch(() => null)
    : null;
  return defaults && !(defaults instanceof ApiError) && !defaults.fallback
    ? { ...request, reasoningLevel: defaults.defaults.reasoningLevel }
    : request;
}

function resolveForkPoint(
  deps: Pick<ThreadCreateDeps, "db" | "providerRegistry">,
  args: ResolveForkPointArgs,
): ThreadForkPoint | null {
  if (args.originKind === null || args.sourceThread === null) {
    return null;
  }
  if (!deps.providerRegistry.supportsFork(args.providerId)) {
    return null;
  }
  if (args.sourceThread.providerId !== args.providerId) {
    return null;
  }
  const sourceEnvironmentId = args.sourceThread.environmentId;
  if (sourceEnvironmentId === null) {
    return null;
  }
  const sourceEnvironment = getEnvironment(deps.db, sourceEnvironmentId);
  if (sourceEnvironment === null) {
    return null;
  }
  return resolveThreadForkPoint(deps, {
    sourceSeqEnd: args.sourceSeqEnd,
    sourceThread: args.sourceThread,
  });
}

function assertForkSourceHost(
  deps: Pick<ThreadCreateDeps, "db">,
  args: {
    childHostId: string | null;
    originKind: ThreadOriginKind | null;
    sourceThread: Thread | null;
  },
): void {
  if (args.originKind !== "fork" || args.sourceThread === null) {
    return;
  }
  const sourceEnvironment =
    args.sourceThread.environmentId === null
      ? null
      : getEnvironment(deps.db, args.sourceThread.environmentId);
  if (sourceEnvironment !== null && args.childHostId === null) {
    throw new ApiError(
      400,
      "invalid_request",
      `Fork environment must name the source thread's host (${sourceEnvironment.hostId})`,
    );
  }
  if (
    sourceEnvironment !== null &&
    sourceEnvironment.hostId !== args.childHostId
  ) {
    throw new ApiError(
      400,
      "invalid_request",
      `Fork environment must use the source thread's host (${sourceEnvironment.hostId}), not ${args.childHostId}`,
    );
  }
}

function childHostIdForResolvedEnvironment(
  resolvedEnvironment: ResolvedStableThreadRequestEnvironment,
): string {
  switch (resolvedEnvironment.type) {
    case "reuse":
      return resolvedEnvironment.environment.hostId;
    case "host":
      return resolvedEnvironment.hostId;
    case "personal":
      return resolvedEnvironment.hostId;
  }
}

function modelCatalogCwdForResolvedEnvironment(
  resolvedEnvironment: ResolvedStableThreadRequestEnvironment,
): string | undefined {
  switch (resolvedEnvironment.type) {
    case "reuse":
      return resolvedEnvironment.environment.path ?? undefined;
    case "host":
      return (
        resolvedEnvironment.unmanagedPath ??
        resolvedEnvironment.localSource?.path ??
        undefined
      );
    case "personal":
      return undefined;
  }
}

function requestUsesPersonalWorkspace(
  request: ThreadCreateServiceRequestInput,
): boolean {
  return (
    request.environment.type === "host" &&
    request.environment.workspace.type === "personal"
  );
}

function assertProjectWorkspaceCompatibility(
  project: Project,
  request: ThreadCreateServiceRequestInput,
): void {
  const personalWorkspace = requestUsesPersonalWorkspace(request);
  if (project.kind === "personal") {
    if (!personalProjectAllowsEnvironment(request.environment)) {
      throw new ApiError(
        400,
        "invalid_request",
        "Personal project threads must use a personal workspace",
      );
    }
    return;
  }

  if (personalWorkspace) {
    throw new ApiError(
      400,
      "invalid_request",
      "Personal workspaces are only supported for the personal project",
    );
  }
}

function requireLiveSourceThread(
  deps: Pick<ThreadCreateDeps, "db">,
  args: {
    projectId: string;
    sourceThreadId: string;
  },
): Thread {
  const sourceThread = getThread(deps.db, args.sourceThreadId);
  if (sourceThread === null) {
    throw new ApiError(400, "invalid_request", "sourceThreadId not found");
  }
  if (sourceThread.projectId !== args.projectId) {
    throw new ApiError(
      400,
      "invalid_request",
      "sourceThreadId must belong to the same project",
    );
  }
  if (sourceThread.archivedAt !== null) {
    throw new ApiError(
      400,
      "invalid_request",
      "sourceThreadId must reference an unarchived thread",
    );
  }
  if (sourceThread.deletedAt !== null) {
    throw new ApiError(
      400,
      "invalid_request",
      "sourceThreadId must reference a non-deleted thread",
    );
  }
  return sourceThread;
}

/**
 * Creates the thread row and hands its first message to the dispatch
 * checkpoint.
 *
 * This is the whole of thread creation's dispatch story now, and it replaced a
 * pair of near-identical functions — one that provisioned immediately and one
 * that queued the first turn — whose only real difference was
 * whether anything was allowed to run yet. That is a question the checkpoint
 * answers, so asking it here as well meant two code paths that had to be kept
 * in agreement about forks, execution defaults, telemetry and cleanup.
 *
 * The row inserts `pending`: created, with its provider resolved, and nothing
 * provisioned. Creation itself is unhooked — it is a cheap row — and admission
 * happens at the first message's attempt. A cleared attempt moves the thread
 * to `starting` and provisions with the message riding along; a queued one
 * leaves the thread exactly where it is, with the start context recorded so a
 * later drain (or a later server) can start it.
 */
async function createPendingThreadAndAttemptFirstDispatch(
  deps: ThreadCreateDeps,
  args: CreateProvisioningThreadArgs & {
    environmentIntent: ThreadProvisionEnvironmentIntent;
    sendAt: number | undefined;
  },
) {
  const environment =
    args.environmentId === null
      ? null
      : getEnvironment(deps.db, args.environmentId);
  if (environment !== null)
    assertEnvironmentPathAvailable(deps, { ...environment, threadId: null });
  const history = args.fork?.history ?? args.importedText?.history ?? null;
  // Only chat imports pass rows: date the thread by the original chat so the sidebar sorts it there.
  const rows = history?.kind === "rows" ? history.rows : [];
  const thread = createThreadRecord(deps, {
    request: args.request,
    environmentId: args.environmentId,
    ...(rows.length ? {
      createdAt: rows.reduce((min, row) => Math.min(min, row.createdAt), Infinity),
      latestAttentionAt: rows.reduce((max, row) => Math.max(max, row.createdAt), 0),
    } : {}),
  });
  let execution: Awaited<ReturnType<typeof buildExecutionOptions>>;
  try {
    if (history !== null && args.request.visibility === "visible") {
      copyForkSourceHistory(deps, { fork: thread, history });
    }
    if (args.importedText) recordTextImport(deps, thread, args.importedText.seed, args.importedText.carried);
    if (args.deferFork && args.fork !== null) {
      recordImportFork(
        deps,
        thread,
        args.fork.descriptor.sourceProviderThreadId,
      );
    }
    const executionPlanArgs = {
      projectDefaults: args.executionDefaults,
      hostId: hostIdForEnvironmentIntent(deps, args.environmentIntent),
      threadId: thread.id,
    };
    execution = await buildExecutionOptions(
      deps,
      args.request,
      executionPlanArgs,
    );
    const startContext: PendingThreadStartContext = {
      environmentIntent: args.environmentIntent,
      fork: args.deferFork ? null : (args.fork?.descriptor ?? null),
      ...(args.providerInput !== undefined
        ? { providerInput: args.providerInput }
        : {}),
      ...(args.deferFork ? { seedWithoutRun: true } : {}),
      startedOnBehalfOf: args.request.startedOnBehalfOf,
      titleProvided: Boolean(args.request.title),
    };
    const placementHostId = hostIdForEnvironmentIntent(
      deps,
      args.environmentIntent,
    );
    if (placementHostId !== null)
      requireEnvironmentPlacementHost(deps, placementHostId);
    const requested = buildExistingThreadExecutionInput(args.request);
    setThreadStartupContext(deps.db, {
      threadId: thread.id,
      startupContext: JSON.stringify({
        kind: "pending",
        ...startContext,
        model: requested.model?.source === "explicit" ? execution.model : undefined,
        reasoningLevel: requested.reasoningLevel?.source === "explicit"
          ? execution.reasoningLevel
          : undefined,
      }),
    });

    await attemptDispatch(deps, {
      thread,
      payload: {
        input: args.request.input,
        mode: "start",
        model: execution.model,
        reasoningLevel: execution.reasoningLevel,
        serviceTier: execution.serviceTier,
        permissionMode: execution.permissionMode,
        ...(args.request.executionInputSources !== undefined
          ? { executionInputSources: args.request.executionInputSources }
          : {}),
        ...(args.sendAt !== undefined ? { sendAt: args.sendAt } : {}),
      },
      source: { kind: "inline" },
      queuePayload: { kind: "inline" },
      pluginSubmission: args.request.pluginSubmission ?? null,
      startContext,
      executionDefaults: executionPlanArgs,
      origin: args.request.origin,
      originPluginId: args.request.originPluginId ?? null,
      startedOnBehalfOf: args.request.startedOnBehalfOf,
      trigger: "user",
    });
  } catch (error) {
    emitPluginThreadDeleted({
      ...thread,
      deletedAt: Date.now(),
      updatedAt: Date.now(),
    });
    deleteThread(deps.db, deps.hub, thread.id);
    throw error;
  }
  rememberProjectExecutionDefaultsForCreate(deps, {
    execution,
    request: args.request,
  });
  return getThreadSafe(deps, thread.id);
}

interface ResolveCreateThreadVisibilityArgs {
  parentThread: Pick<Thread, "visibility"> | null;
  requestedVisibility: ThreadVisibility | undefined;
}

function resolveCreateThreadVisibility(
  args: ResolveCreateThreadVisibilityArgs,
): ThreadVisibility {
  if (args.requestedVisibility !== undefined) {
    return args.requestedVisibility;
  }
  return args.parentThread?.visibility ?? "visible";
}

function resolveCreateThreadPluginMetadata(
  request: Pick<
    ThreadCreateServiceRequestInput,
    "originPluginId" | "pluginMetadata"
  >,
): ThreadCreateServiceRequest["pluginMetadata"] {
  if (request.pluginMetadata === undefined) {
    return null;
  }
  if (request.originPluginId === undefined) {
    throw new ApiError(
      400,
      "invalid_request",
      'pluginMetadata requires origin "plugin"',
    );
  }
  return {
    pluginId: request.originPluginId,
    metadata: request.pluginMetadata,
  };
}

/** A new Cloud thread also says where it runs, for the spawn response only (#3106). */
export type CreatedThread = Thread & { cloudDestination?: "sandbox" | "vm" };

const createsInFlight = new Map<
  string,
  { intent: SpawnIntent; created: Promise<CreatedThread> }
>();

/** The first agent is no thread or prompt of the user's, but its reply still gets timed (`first_response`), and its
 *  ID is remembered so that reply, a failure, and the user's follow-ups carry `first_agent`. */
function trackFirstAgent(deps: ThreadCreateDeps, thread: Thread, execution: TelemetryExecution): Thread {
  rememberFirstAgent(deps.db, thread.id);
  noteMessageSent(thread.id, { execution, isChildThread: false, messageSource: "thread_create", provider: thread.providerId });
  return thread;
}

/** A retry sent while the first request with its request ID still runs waits
 *  for that request instead of racing it (#860). */
export async function createThreadOnce(
  deps: ThreadCreateDeps,
  request: ThreadCreateServiceRequestInput,
): Promise<CreatedThread> {
  if (request.requestId === undefined)
    return createThreadFromRequest(deps, request);
  const key = `${request.projectId}:${request.requestId}`;
  const intent = spawnIntent(request);
  const running = createsInFlight.get(key);
  if (running) {
    if (spawnConflicts(intent, running.intent)) throw requestConflict();
    return running.created;
  }
  const created = createThreadFromRequest(deps, request).finally(() =>
    createsInFlight.delete(key),
  );
  // Leaving out the parent means no parent, not "any parent".
  createsInFlight.set(key, {
    intent: { ...intent, parentId: intent.parentId ?? null },
    created,
  });
  return created;
}

/** What a spawn's request ID made in a project, read-only (#3556): where a retry finds its thread (a Local thread's
 *  ID, a Cloud start's saved request ID), and whether a create with it still runs here. */
export function findThreadByRequestId(
  deps: Pick<ThreadCreateDeps, "db">,
  projectId: string,
  requestId: string,
): {
  state: "created" | "creating" | "deleted" | "none";
  thread: Thread | null;
} {
  const cloud = deps.db
    .select({ threadId: cloudroomThreads.threadId })
    .from(cloudroomThreads)
    .where(eq(cloudroomThreads.startRequestId, requestId))
    .get();
  const thread =
    [
      getThread(deps.db, requestThreadId(projectId, requestId)),
      cloud ? getThread(deps.db, cloud.threadId) : null,
    ].find((found) => found?.projectId === projectId) ?? null;
  if (createsInFlight.has(`${projectId}:${requestId}`))
    return { state: "creating", thread };
  if (thread === null) return { state: "none", thread };
  return { state: thread.deletedAt === null ? "created" : "deleted", thread };
}

export async function createThreadFromRequest(
  deps: ThreadCreateDeps,
  rawRequestInput: ThreadCreateServiceRequestInput,
  options: {
    providerInput?: ThreadCreateServiceRequestInput["input"];
    forkSourceEnvironmentId?: string;
    freshFork?: true;
    importedFork?: ThreadForkPoint;
    importedText?: ImportedText;
    forkPoint?: ThreadForkPoint;
  } = {},
): Promise<CreatedThread> {
  // `/experiment` in a new thread's first message locks it (docs/scopes/experiments.md). A fork already ran, so its agent
  // starts a locked thread instead (EXPERIMENT_RULES).
  if (!rawRequestInput.originKind && !rawRequestInput.sourceThreadId && !isExperiment(rawRequestInput.cloudSecrets) && asksForExperiment(rawRequestInput.input))
    rawRequestInput = { ...rawRequestInput, executionTarget: "cloud", environment: { type: "project-default" }, cloudSecrets: EXPERIMENT, cloudAllowMac: undefined, permissionMode: undefined };
  const project = requirePublicProjectForThreadCreate(
    deps,
    rawRequestInput.projectId,
  );
  // Cloud keeps its own request IDs; a Local one names the thread it made.
  const requested =
    rawRequestInput.requestId && rawRequestInput.executionTarget !== "cloud"
      ? getThread(
          deps.db,
          requestThreadId(rawRequestInput.projectId, rawRequestInput.requestId),
        )
      : null;
  if (requested !== null) {
    if (requested.projectId !== rawRequestInput.projectId)
      throw requestConflict("in another project");
    if (requested.deletedAt !== null)
      throw requestConflict("by a deleted thread; pick a new one");
    // A Local create saves its start before the first message, and a Local thread
    // never returns to pending: without it, the create stopped (say, the app quit). Redo it.
    if (
      requested.executionTarget === "local" &&
      requested.status === "pending" &&
      requested.startupContext === null
    ) {
      forgetSpawnModelRequest(requested.id);
      emitPluginThreadDeleted({ ...requested, deletedAt: Date.now() });
      deleteThread(deps.db, deps.hub, requested.id);
    } else {
      if (
        spawnConflicts(
          spawnIntent(rawRequestInput),
          savedSpawnIntent(deps, requested),
          {
            allowRestartedFamilyMatch: !hasRecordedSpawnModelRequest(
              requested.id,
            ),
          },
        )
      )
        throw requestConflict();
      return requested;
    }
  }
  const sourceId = rawRequestInput.sourceThreadId ?? rawRequestInput.parentThreadId;
  const source = sourceId ? getThread(deps.db, sourceId) : null;
  refuseExperiment(source);
  // Imported chats are old work: they start nothing and keep the model they ran.
  const importsChat =
    options.importedFork !== undefined ||
    (options.importedText !== undefined &&
      rawRequestInput.originKind !== "fork");
  // A model the provider doesn't offer fails every turn, so a create refuses it before anything is saved (#3815).
  // Plugin runs (loops, workflows, tasks) start the models their config stored, and a fork that keeps its source's
  // model carries what already ran, so neither is checked.
  let modelCheckedKey: string | null = null;
  let resolvedBareModel: string | null = null;
  let requestedBareFamily: string | null = null;
  const checkModel = async (
    hostId: string | null,
    cwd: string | undefined,
    // The create's own resolution; only the fork's snapshot step reads it here.
    resolved?: { providerId: string; requestedModel: string | null },
  ) => {
    if (importsChat || rawRequestInput.origin === "plugin" || hostId === null)
      return;
    const { providerId, requestedModel } =
      resolved ??
      resolveProjectExecutionDefaultsForCreate(deps, rawRequestInput);
    const checkKey = `${hostId}:${providerId}`;
    if (checkKey === modelCheckedKey) return;
    modelCheckedKey = checkKey;
    if (
      requestedModel === null ||
      (rawRequestInput.sourceThreadId !== undefined &&
        source !== null &&
        requestedModel === forkModel(deps, source.id))
    )
      return;
    if (isBareFamilyModel(providerId, requestedModel)) {
      const catalog = await resolveSystemProviderModels(deps, {
        ...(cwd !== undefined ? { cwd } : {}),
        hostId,
        providerId,
        requiredModel: requestedModel,
      });
      if (catalog.modelLoadError !== null) {
        const setup = providerSetupError(deps, catalog.modelLoadError);
        if (setup !== null) throw setup;
        throw new ApiError(
          503,
          "model_catalog_unavailable",
          `Unable to load ${providerId} models to resolve "${requestedModel}". Try again once the host is connected and the provider is ready.`,
          { details: catalog.modelLoadError, retryable: true },
        );
      }
      const offered = catalog.models.map((entry) => entry.model);
      const next = followModel(requestedModel, offered);
      if (next !== requestedModel) {
        resolvedBareModel = next;
        requestedBareFamily = requestedModel;
        return;
      }
      if (offered.every((id) => id === "acp-default")) {
        throw new ApiError(
          503,
          "model_catalog_unavailable",
          `Unable to load ${providerId} models to resolve "${requestedModel}". Try again once the host is connected and the provider is ready.`,
          true,
        );
      }
      const unoffered = await unofferedModelMessage(
        providerId,
        requestedModel,
        async () => catalog,
      );
      if (unoffered !== null)
        throw new ApiError(400, "invalid_request", unoffered);
      return;
    }
    const unoffered = await unofferedModelMessage(
      providerId,
      requestedModel,
      () =>
        resolveSystemProviderModels(deps, {
          ...(cwd !== undefined ? { cwd } : {}),
          hostId,
          providerId,
          requiredModel: requestedModel,
        }),
    );
    if (unoffered !== null)
      throw new ApiError(400, "invalid_request", unoffered);
  };
  // Every Local fork (fork button, plugin, CLI) passes here, so a new worktree always gets the source's code. Once: a
  // text fork's recursion (importedText) already carries the prepared environment.
  if (source !== null && !isCloudThread(source) && rawRequestInput.originKind === "fork" && rawRequestInput.sourceThreadId && rawRequestInput.executionTarget !== "cloud" && !options.freshFork && !options.importedText) {
    // Its model is checked before the source's uncommitted work is snapshotted to a branch.
    const prepared = await prepareLocalForkWorktree(
      deps as AppDeps,
      source,
      rawRequestInput.projectId,
      rawRequestInput.environment,
      rawRequestInput.origin,
      (folder) => checkModel(folder.hostId, folder.path),
    );
    const note = prepared.note && rawRequestInput.input.length > 0 && options.providerInput === undefined ? [prepared.note] : [];
    rawRequestInput = { ...rawRequestInput, environment: prepared.environment, input: [...note, ...rawRequestInput.input] };
  }
  const cloudChild = source !== null && isCloudThread(source) && !rawRequestInput.sourceThreadId && !rawRequestInput.originKind;
  const cloudSourceFork = source !== null && isCloudThread(source) && rawRequestInput.originKind === "fork" && Boolean(rawRequestInput.sourceThreadId);
  const localFork = cloudSourceFork && rawRequestInput.executionTarget !== "cloud" && (rawRequestInput.executionTarget === "local" || rawRequestInput.environment.type !== "project-default");
  const cloudFork = cloudSourceFork && !localFork;
  const toCloud = rawRequestInput.executionTarget === "cloud" || (cloudSourceFork && !localFork);
  if ((toCloud || cloudChild) && rawRequestInput.providerId !== undefined) {
    const providerId = normalizeCloudProvider(rawRequestInput.providerId);
    if (!providerId) throw unsupportedCloudProvider(rawRequestInput.providerId);
    rawRequestInput = { ...rawRequestInput, providerId };
  }
  // A fork the source's harness can't clone copies the chat as text (ADR 20261121-141157). A Cloud source reaches a Local
  // clone only through Teleport's copy, which takes Claude Code and Codex.
  const textFork = source !== null && rawRequestInput.originKind === "fork" && Boolean(rawRequestInput.sourceThreadId) && !options.importedText && !options.forkPoint && !options.freshFork && usesTextFork(
    source.providerId, toCloud && rawRequestInput.model !== undefined ? forkModel(deps, source.id) : undefined,
    rawRequestInput.providerId, rawRequestInput.model, toCloud,
    isCloudThread(source) ? CLOUD_NATIVE_FORK_PROVIDERS.includes(source.providerId) : (await nativeForkPoint(deps, { sourceThread: source, sourceSeqEnd: rawRequestInput.sourceSeqEnd })) !== null,
  );
  if (source !== null && textFork && rawRequestInput.sourceThreadId) {
    if (toCloud && rawRequestInput.input.length === 0) {
      throw new ApiError(400, "invalid_request", "A Cloud fork needs a first message");
    }
    requireLiveSourceThread(deps, { projectId: rawRequestInput.projectId, sourceThreadId: source.id });
    assertValidParentThread(deps, { parentThreadId: source.id, cloudChild: isCloudThread(source) });
    const endSequence = textForkSequence(deps.db, source, rawRequestInput.sourceSeqEnd);
    const cleared = getLatestCompletedThreadContextClearSequence(deps.db, { threadId: source.id });
    const seed = await messagesSeed(
      deps.config.dataDir,
      source.projectId,
      textForkMessages(deps, source.id, endSequence, cleared !== null && cleared < endSequence ? cleared : 0),
      (rawRequestInput.providerId ?? source.providerId) === source.providerId
        ? `[Cloudroom] This conversation was forked from another thread. You are continuing it in a fresh ${source.providerId} session.`
        : `[Cloudroom] This conversation was forked from a thread with another agent (${source.providerId}). You are now continuing it as ${rawRequestInput.providerId}.`,
    );
    const providerId = rawRequestInput.providerId ?? source.providerId;
    const model = rawRequestInput.model ?? (providerId === source.providerId ? forkModel(deps, source.id) : undefined);
    if (toCloud) {
      const { sourceSeqEnd: _sourceSeqEnd, ...cloudRequest } = rawRequestInput;
      const thread = await cloudroom(deps).create({ ...cloudRequest, providerId, ...(model ? { model } : {}), origin: rawRequestInput.origin ?? "sdk", originKind: "fork", environment: { type: "project-default" }, input: [...seed, ...rawRequestInput.input] }, false, { sourceThreadId: source.id, endSequence });
      if (thread.visibility === "visible") deps.telemetry.capture({ name: "thread_created", properties: { execution: cloudExecution(deps, thread.id), is_child_thread: false, provider: thread.providerId } });
      return thread;
    }
    const code = isCloudThread(source) ? await prepareLocalForkCode(deps as AppDeps, source, null, rawRequestInput.environment) : null;
    const fullSeed = code ? [...seed, code.note] : seed;
    return createThreadFromRequest(deps, {
      ...rawRequestInput,
      providerId,
      ...(model ? { model } : {}),
      executionTarget: "local",
      environment: code?.environment ?? rawRequestInput.environment,
      input: rawRequestInput.input.length ? [...fullSeed, ...rawRequestInput.input] : [],
    }, { ...options, importedText: { history: { kind: "thread", sourceThreadId: source.id, endSequence }, seed: fullSeed, ...(rawRequestInput.input.length ? { carried: true as const } : {}) } });
  }
  if (localFork && !options.forkPoint && !options.importedText) {
    requireLiveSourceThread(deps, { projectId: rawRequestInput.projectId, sourceThreadId: source.id });
    assertValidParentThread(deps, { parentThreadId: source.id, cloudChild: true });
    const prepared = await prepareLocalFork(deps as AppDeps, source, { environment: rawRequestInput.environment, ...(rawRequestInput.sourceSeqEnd === undefined ? {} : { sourceSeqEnd: rawRequestInput.sourceSeqEnd }) });
    return createThreadFromRequest(deps, {
      ...rawRequestInput,
      executionTarget: "local",
      environment: prepared.environment,
      input: rawRequestInput.input.length > 0 ? [prepared.note, ...rawRequestInput.input] : rawRequestInput.input,
    }, { ...options, forkPoint: prepared.fork });
  }
  if (source && isCloudThread(source) && !cloudChild && !cloudSourceFork) {
    throw new ApiError(409, "cloudroom_unsupported", "Only forks and child threads can start from a Cloud thread; native fallback is blocked.");
  }
  if (rawRequestInput.executionTarget === "cloud" || cloudChild || cloudFork) {
    let cloudRequest = await withCloudDefaultReasoningLevel(deps, rawRequestInput);
    // A Cloud start has no child host whose catalog could be read; check against the user's primary host, as the Cloud
    // default level does above. That catalog can be older than the VM's, so its answer moves the level instead of
    // refusing the start. Without that host or with an incomplete catalog the explicit level stays as wished.
    if (rawRequestInput.reasoningLevel !== undefined) {
      const catalogHostId = resolvePrimaryHostId(deps);
      if (
        catalogHostId !== null &&
        cloudRequest.providerId !== undefined &&
        cloudRequest.model !== undefined
      ) {
        const reconciled = await reconcileRequestedReasoningLevelForCloud(deps, {
          hostId: catalogHostId,
          model: cloudRequest.model,
          providerId: cloudRequest.providerId,
          reasoningLevel: rawRequestInput.reasoningLevel,
        });
        if (reconciled !== cloudRequest.reasoningLevel) {
          cloudRequest = { ...cloudRequest, reasoningLevel: reconciled };
        }
      }
    }
    const thread = await cloudroom(deps).create({ ...cloudRequest, origin: rawRequestInput.origin ?? "sdk", originKind: rawRequestInput.originKind ?? null });
    // Cloud threads count in the same usage events as local ones, tagged with where they run.
    const execution = cloudExecution(deps, thread.id);
    if (rawRequestInput.origin === "setup") {
      return { ...trackFirstAgent(deps, thread, execution), cloudDestination: execution === "cloud_sandbox" ? "sandbox" : "vm" };
    }
    const isChildThread = thread.parentThreadId !== null;
    if (thread.visibility === "visible") deps.telemetry.capture({ name: "thread_created", properties: { execution, is_child_thread: isChildThread, provider: thread.providerId } });
    if (rawRequestInput.input.length > 0) {
      captureUserMessageSentTelemetry(deps, {
        execution,
        isChildThread,
        messageSource: "thread_create",
        model: cloudRequest.model,
        permissionMode: cloudRequest.permissionMode,
        providerId: thread.providerId,
        reasoningLevel: cloudRequest.reasoningLevel,
        serviceTier: cloudRequest.serviceTier,
        ...(rawRequestInput.origin === "plugin" ? { startedBy: "system" as const } : {}),
        threadId: thread.id,
      });
    }
    return { ...thread, cloudDestination: execution === "cloud_sandbox" ? "sandbox" : "vm" };
  }
  if (rawRequestInput.origin === "plugin") {
    if (rawRequestInput.originPluginId === undefined) {
      throw new ApiError(
        400,
        "invalid_request",
        'originPluginId is required when origin is "plugin"',
      );
    }
  } else if (rawRequestInput.originPluginId !== undefined) {
    throw new ApiError(
      400,
      "invalid_request",
      'originPluginId requires origin "plugin"',
    );
  }
  const pluginMetadata = resolveCreateThreadPluginMetadata(rawRequestInput);
  const requestInput = { ...rawRequestInput };
  requestInput.input = (
    await appendPluginMentionContext(
      { input: requestInput.input },
      cloudroom(deps).sandboxes.currentPlan(),
    )
  ).input;
  assertProjectWorkspaceCompatibility(project, requestInput);
  const { environment } = requestInput;
  const checkoutHostId =
    environment.type === "provider" && environment.machine?.type === "existing"
      ? environment.machine.hostId
      : environment.type === "host" &&
          environment.workspace.type !== "personal" &&
          !(
            environment.workspace.type === "unmanaged" &&
            environment.workspace.path !== null
          )
        ? environment.hostId
        : undefined;
  if (checkoutHostId !== undefined) {
    await ensureProjectCheckoutForThread(deps, {
      project,
      hostId: checkoutHostId,
    });
  }
  const originKind = requestInput.originKind ?? null;
  const sourceThreadId =
    requestInput.sourceThreadId ??
    (originKind !== null ? requestInput.parentThreadId : undefined);
  const hierarchyParentThreadId =
    originKind === null ? requestInput.parentThreadId : undefined;
  const parentThread = hierarchyParentThreadId
    ? assertValidParentThread(deps, {
        parentThreadId: hierarchyParentThreadId,
      })
    : null;
  if (originKind === null && sourceThreadId !== undefined) {
    throw new ApiError(
      400,
      "invalid_request",
      "sourceThreadId requires an originKind",
    );
  }
  if (originKind === null && requestInput.sourceSeqEnd !== undefined) {
    throw new ApiError(
      400,
      "invalid_request",
      "sourceSeqEnd requires an originKind",
    );
  }
  const sourceThread = sourceThreadId
    ? requireLiveSourceThread(deps, {
        projectId: requestInput.projectId,
        sourceThreadId,
      })
    : null;
  if (originKind !== null && sourceThread !== null) {
    assertValidParentThread(deps, {
      parentThreadId: sourceThread.id,
      cloudChild: options.forkPoint !== undefined || options.importedText !== undefined,
    });
  }
  if (originKind !== null && sourceThread === null) {
    throw new ApiError(
      400,
      "invalid_request",
      "originKind requires a sourceThreadId",
    );
  }
  const forkSourceEnvironmentId =
    options.forkSourceEnvironmentId ??
    (originKind === "fork" &&
    sourceThread !== null &&
    sourceThread.environmentId !== null &&
    requestInput.environment.type === "reuse" &&
    requestInput.environment.environmentId === sourceThread.environmentId
      ? sourceThread.environmentId
      : undefined);
  const allowUnmanagedPersonalProjectReuseEnvironmentId =
    forkSourceEnvironmentId ?? parentThread?.environmentId ?? undefined;
  if (requestInput.startedOnBehalfOf !== null) {
    const senderThread = sourceThread ?? parentThread;
    if (senderThread === null) {
      throw new ApiError(
        400,
        "invalid_request",
        "startedOnBehalfOf requires a sourceThreadId or parentThreadId",
      );
    }
    if (requestInput.startedOnBehalfOf.senderThreadId !== senderThread.id) {
      throw new ApiError(
        400,
        "invalid_request",
        sourceThread === null
          ? "startedOnBehalfOf.senderThreadId must match parentThreadId"
          : "startedOnBehalfOf.senderThreadId must match sourceThreadId",
      );
    }
  }
  await validatePromptAttachmentReferences({
    dataDir: deps.config.dataDir,
    input: requestInput.input,
    projectId: requestInput.projectId,
  });
  await deps.providerRegistry.whenRegistrationsSettled();
  // A typo like `--provider claude` used to spawn threads that all failed
  // later at setup (feedback #369).
  if (requestInput.providerId !== undefined) {
    await deps.providerRegistry.whenProviderRegistered(requestInput.providerId);
    if (deps.providerRegistry.get(requestInput.providerId) === null) {
      const known = deps.providerRegistry
        .list()
        .map((entry) => entry.info.id)
        .join(", ");
      throw new ApiError(
        400,
        "invalid_request",
        `Unknown provider "${requestInput.providerId}". Use one of: ${known}.`,
      );
    }
  }
  const {
    executionDefaults,
    providerId,
    providerFallbackCandidates,
    requestedModel,
    requestedReasoningLevel,
  } = resolveProjectExecutionDefaultsForCreate(deps, {
    executionInputSources: requestInput.executionInputSources,
    model: requestInput.model,
    projectId: requestInput.projectId,
    providerId: requestInput.providerId,
    reasoningLevel: requestInput.reasoningLevel,
  });
  const {
    originKind: _requestedOriginKind,
    parentThreadId: _requestedParentThreadId,
    pluginMetadata: _requestedPluginMetadata,
    sourceThreadId: _requestedSourceThreadId,
    ...requestRest
  } = requestInput;
  const checkoutInspectionCache = createCheckoutInspectionCache();
  // A create refused for a machine that isn't connected sent and made nothing,
  // so it may be rerun whole. A fork snapshotted its source first (#2733).
  const hostRefusal = { rerun: originKind === null, step: "thread create" };
  const readyCreateHost = (hostId: string) =>
    ensureHostSessionReadyForWork(deps, { hostId, refusal: hostRefusal });
  let readyHostId: string | null = null;
  const requestedEnvironment = await resolveCreateThreadEnvironment(deps, {
    checkoutInspectionCache,
    hostRefusal,
    readyHost: async (hostId) => {
      // A fork to the wrong host fails before that host is woken.
      assertForkSourceHost(deps, { childHostId: hostId, originKind, sourceThread });
      await readyCreateHost(hostId);
      readyHostId = hostId;
    },
    parentThread:
      forkSourceEnvironmentId !== undefined || options.forkPoint !== undefined || options.importedText !== undefined
        ? null
        : (sourceThread ?? parentThread),
    projectId: requestInput.projectId,
    requestedEnvironment: requestInput.environment,
  });
  if (
    requestedEnvironment.type === "provider" &&
    getEnvironmentProvider(requestedEnvironment.environmentProviderId) ===
      undefined &&
    !listEnvironmentCompositions().some(
      (record) =>
        record.composition.id === requestedEnvironment.environmentProviderId,
    )
  ) {
    throw new ApiError(400, "invalid_request", "unknown environment provider");
  }
  const request: ThreadCreateServiceRequest = {
    ...requestRest,
    ...(hierarchyParentThreadId
      ? { parentThreadId: hierarchyParentThreadId }
      : {}),
    ...(sourceThread ? { sourceThreadId: sourceThread.id } : {}),
    originKind,
    pluginMetadata,
    visibility: resolveCreateThreadVisibility({
      parentThread,
      requestedVisibility: requestInput.visibility,
    }),
    environment: requestedEnvironment,
    providerId,
    titleFallback: deriveTitleFallback(requestInput.input),
  };
  const resolvedEnvironment =
    requestedEnvironment.type === "provider"
      ? null
      : resolveStableThreadRequestEnvironment(deps, {
          allowUnmanagedPersonalProjectReuseEnvironmentId,
          checkoutInspectionCache,
          environment: requestedEnvironment,
          projectId: request.projectId,
        });
  const childHostId =
    resolvedEnvironment !== null
      ? childHostIdForResolvedEnvironment(resolvedEnvironment)
      : request.environment.type === "provider"
        ? request.environment.machine?.type === "existing"
          ? request.environment.machine.hostId
          : null
        : null;
  assertForkSourceHost(deps, {
    childHostId,
    originKind: request.originKind ?? null,
    sourceThread,
  });
  if (childHostId !== null && childHostId !== readyHostId) {
    await readyCreateHost(childHostId);
  }
  let modelCatalogCwd: string | undefined;
  if (resolvedEnvironment !== null) {
    modelCatalogCwd = modelCatalogCwdForResolvedEnvironment(resolvedEnvironment);
  } else if (
    request.environment.type === "provider" &&
    request.environment.machine?.type === "existing"
  ) {
    const source = getCachedProjectSourceByHost(deps.db, {
      cache: checkoutInspectionCache,
      hostId: request.environment.machine.hostId,
      projectId: request.projectId,
    });
    modelCatalogCwd = source?.type === "local_path" ? source.path : undefined;
  }
  await checkModel(childHostId, modelCatalogCwd, {
    providerId,
    requestedModel,
  });
  const effectiveRequestedModel = resolvedBareModel ?? requestedModel;
  if (resolvedBareModel !== null) {
    request.model = resolvedBareModel;
  }
  // Imported chats carry their own turn history and start no CLI, so skip live model/list.
  const importedHistory =
    options.importedFork?.history ?? options.importedText?.history;
  const skipCatalogDefaults =
    importsChat &&
    (effectiveRequestedModel !== null ||
      executionDefaults !== null ||
      (importedHistory?.kind === "rows" &&
        importedHistory.rows.some(
          (row) => row.type === "client/turn/requested",
        )));
  const resolvedExecutionDefaults = skipCatalogDefaults
    ? executionDefaults
    : await resolveCatalogExecutionDefaults(deps, {
        ...(modelCatalogCwd !== undefined ? { cwd: modelCatalogCwd } : {}),
        executionDefaults,
        hostId: childHostId,
        providerId,
        providerFallbackCandidates,
        remembersStart: shouldRememberProjectExecutionDefaults(request),
        requestedModel: effectiveRequestedModel,
        requestedReasoningLevel,
      });
  if (
    resolvedExecutionDefaults !== null &&
    resolvedExecutionDefaults.providerId !== request.providerId
  ) {
    if (options.importedFork || options.importedText) {
      throw new ApiError(
        409,
        "import_provider_unavailable",
        `Provider ${request.providerId} is unavailable for this import`,
      );
    }
    request.providerId = resolvedExecutionDefaults.providerId;
  }
  // A spawn's explicit level must name one its model offers, not just one its provider does. Plugin runs keep the
  // models their config stored (checkModel leaves them alone), so a model the catalog doesn't list is not checked.
  if (requestedReasoningLevel && request.reasoningLevel !== undefined) {
    await assertRequestedReasoningLevelSupported(deps, {
      ...(modelCatalogCwd !== undefined ? { cwd: modelCatalogCwd } : {}),
      hostId: childHostId,
      model: requestedModel ?? resolvedExecutionDefaults?.model ?? null,
      providerId: request.providerId,
      reasoningLevel: request.reasoningLevel,
    });
  }

  const { environmentId, environmentIntent } =
    await resolveThreadEnvironmentPlacement(deps, {
      ...(allowUnmanagedPersonalProjectReuseEnvironmentId !== undefined
        ? { allowUnmanagedPersonalProjectReuseEnvironmentId }
        : {}),
      checkoutInspectionCache,
      projectId: request.projectId,
      requestedEnvironment: request.environment,
    });

  const fork = options.freshFork
    ? null
    : (options.importedFork ??
    options.forkPoint ??
    (options.importedText ? null : resolveForkPoint(deps, {
      originKind: request.originKind ?? null,
      providerId: request.providerId,
      sourceSeqEnd: request.sourceSeqEnd,
      sourceThread,
    })));

  if (request.originKind !== null && fork === null && !options.importedText && !options.freshFork) {
    throw new ApiError(
      400,
      "fork_source_session_unavailable",
      "Cannot fork: source has no active session to clone",
    );
  }

  const createArgs = {
    deferFork: importsChat,
    environmentId,
    environmentIntent,
    executionDefaults: resolvedExecutionDefaults,
    fork,
    ...(options.importedText !== undefined
      ? { importedText: options.importedText }
      : {}),
    ...(options.providerInput !== undefined
      ? { providerInput: options.providerInput }
      : {}),
    request,
  };
  const thread = await createPendingThreadAndAttemptFirstDispatch(deps, {
    ...createArgs,
    sendAt: request.sendAt,
  });
  if (request.requestId !== undefined) {
    rememberSpawnModelRequest(thread.id, requestedBareFamily);
  }
  // Imported chats are old work, and hidden threads are background workers, not visible agents.
  if (createArgs.deferFork) return thread;
  // The first agent (ADR 20261203-150007) is started by Cloudroom, not the user: no thread, prompt, or active day is
  // counted, so "sent a first prompt" keeps meaning a prompt the user typed. Setup reports it as a `setup_step`.
  if (request.origin === "setup") return trackFirstAgent(deps, thread, "local");
  if (thread.visibility === "visible") {
    deps.telemetry.capture({
      name: "thread_created",
      properties: {
        execution: "local",
        is_child_thread: parentThread !== null,
        provider: request.providerId,
      },
    });
  }
  if (
    (request.startedOnBehalfOf?.initiator ?? "user") === "user" &&
    request.input.length > 0
  ) {
    captureUserMessageSentTelemetry(deps, {
      isChildThread: parentThread !== null,
      messageSource: "thread_create",
      model: resolvedExecutionDefaults?.model ?? request.model,
      permissionMode: request.permissionMode,
      providerId: request.providerId,
      reasoningLevel: resolvedExecutionDefaults?.reasoningLevel ?? request.reasoningLevel,
      serviceTier: request.serviceTier,
      ...(request.origin === "plugin" ? { startedBy: "system" as const } : {}),
      // A scheduled first message is timed from when it is due, not from the click.
      ...(request.sendAt !== undefined && request.sendAt !== null && request.sendAt > Date.now() ? { sentAt: request.sendAt } : {}),
      threadId: thread.id,
    });
  }
  return thread;
}
