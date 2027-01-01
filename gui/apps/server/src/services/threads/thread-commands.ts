import { environments, events, getAppSettings, getEnvironment, getMcpScope, getThread, threads } from "@cloudroom/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  PromptInput,
  PromptMode,
  ProjectExecutionDefaults,
  PermissionEscalation,
  ResolvedThreadExecutionOptions,
  RuntimeThreadExecutionOptions,
  Thread,
  ClientTurnRequestId,
  EnvironmentStatus,
  promptInputHasCommandMention,
} from "@cloudroom/domain";
import {
  type HostDaemonCommand,
  type ThreadStopIntent,
  type TurnSubmitTarget,
} from "@cloudroom/host-daemon-contract";
import { ensureLocalEngineForModel } from "@cloudroom/process-utils/local-models";
import type { AppDeps, LoggedWorkSessionDeps } from "../../types.js";
import type { CommandResultSideEffectsDeps } from "../../internal/command-result-side-effects.js";
import { ApiError } from "../../errors.js";
import { cloudroom } from "../cloudroom/commands.js";
import {
  LIVE_DAEMON_COMMAND_TIMEOUT_MS,
  countThreadStartsSent,
  runLiveHostCommand,
  startLiveHostCommand,
} from "../hosts/live-command.js";
import { requireConnectedHostSession } from "../lib/entity-lookup.js";
import { requireThreadCommandEnvironment } from "./thread-command-environment.js";
import { getLastProviderThreadId } from "./thread-events.js";
import { prepareCustomInstructionInput } from "./custom-instructions.js";
import type { ThreadForkDescriptor } from "./thread-startup-store.js";
import {
  resolveThreadRuntimeCommandConfig,
  type ResolvedThreadRuntimeCommandConfig,
  type ThreadRuntimeCommandEnvironment,
} from "./thread-runtime-config.js";
import {
  buildExistingThreadExecutionInput,
  resolveExistingThreadExecutionPlan,
  type ExistingThreadExecutionInputRequest,
} from "./thread-execution-plan.js";
import { clampPermissionModeToHost } from "../hosts/permission-ceiling.js";
import type { ProviderRegistryService } from "../providers/provider-registry.js";
import {
  getStickyPlanTurnId,
  resolveProviderPlanCommand,
} from "../providers/provider-plan-command.js";
import { workspaceContextFromPath } from "../environments/workspace-command-target.js";
import {
  requireBridgeLaunchForProviderId,
  resolveBridgeLaunchForProviderId,
} from "../system/provider-bridge-launch.js";

type ExecutionOptionsRequest = ExistingThreadExecutionInputRequest;

export interface ThreadStopCommandArgs {
  immediate?: boolean;
  keepSession?: boolean;
  environmentId: string;
  hostId: string;
  intent: ThreadStopIntent;
  threadId: string;
}

interface ThreadHostCommandEnvironment {
  hostId: string;
  id: string;
}

interface ThreadUnarchiveCommandEnvironment {
  hostId: string;
  id: string;
  status: EnvironmentStatus;
}

export interface ThreadStartCommandArgs {
  environment: ThreadRuntimeCommandEnvironment;
  execution: ResolvedThreadExecutionOptions;
  fork: ThreadForkDescriptor | null;
  permissionEscalation: PermissionEscalation;
  input: PromptInput[];
  inputGroups?: PromptInput[][];
  projectId: string;
  providerId: string;
  requestId: ClientTurnRequestId;
  syncGeneratedTitle: boolean;
  thread: Thread;
}

interface PreparedTurnSubmitCommandBuildArgs {
  deps: Pick<
    AppDeps,
    "config" | "db" | "hub" | "providerRegistry" | "pluginHostArtifacts"
  >;
  environmentId: string;
  hostId: string;
  execution: ResolvedThreadExecutionOptions;
  permissionEscalation: PermissionEscalation;
  input: PromptInput[];
  inputGroups?: PromptInput[][];
  providerThreadId: string | null;
  runtimeContext: ResolvedThreadRuntimeCommandConfig;
  target: TurnSubmitTarget;
  threadId: string;
}

interface PrepareTurnSubmitCommandPayloadArgs {
  environment: ThreadRuntimeCommandEnvironment;
  execution: ResolvedThreadExecutionOptions;
  permissionEscalation: PermissionEscalation;
  input: PromptInput[];
  inputGroups?: PromptInput[][];
  providerThreadId?: string;
  target: TurnSubmitTarget;
  thread: Thread;
}

interface FinalizeTurnSubmitCommandPayloadArgs {
  requestId: ClientTurnRequestId;
  preparedCommand: PreparedTurnSubmitCommandPayload;
}

export type PreparedTurnSubmitCommandPayload = Omit<
  Extract<HostDaemonCommand, { type: "turn.submit" }>,
  "requestId"
>;

interface RuntimeExecutionOptionsArgs {
  deps: Pick<AppDeps, "config" | "db" | "hub" | "providerRegistry">;
  execution: ResolvedThreadExecutionOptions;
  hostId: string;
  input: PromptInput[];
  permissionEscalation: PermissionEscalation;
  projectId: string;
  providerId: string;
  threadId: string;
}

interface BuildExecutionOptionsArgs {
  hostId?: string | null;
  projectDefaults?: ProjectExecutionDefaults | null;
  threadId: string;
}

interface DispatchThreadRenameCommandArgs {
  environment: ThreadHostCommandEnvironment;
  providerId: string;
  threadId: string;
  title: string;
}

interface DispatchThreadUnarchiveCommandArgs {
  environment: ThreadUnarchiveCommandEnvironment;
  providerThreadId: string;
  thread: Thread;
}

interface DispatchArchivedThreadProviderArchiveCommandArgs {
  threadId: string;
}

function providerSupportsThreadRename(
  registry: ProviderRegistryService,
  providerId: string,
): boolean {
  const registration = registry.get(providerId);
  if (!registration) {
    return true;
  }
  return registration.info.capabilities.supportsThreadRename;
}

function providerSupportsThreadArchiveForwarding(
  registry: ProviderRegistryService,
  providerId: string,
): boolean {
  const registration = registry.get(providerId);
  if (!registration) {
    return false;
  }
  return registration.info.capabilities.supportsThreadArchive;
}

function resolvePromptMode(
  deps: RuntimeExecutionOptionsArgs["deps"],
  args: { input: PromptInput[]; providerId: string; threadId: string },
): PromptMode | undefined {
  const planCommand = resolveProviderPlanCommand(
    deps.providerRegistry,
    args.providerId,
  );
  if (planCommand === null) return undefined;
  // Codex keeps every turn in Plan mode until the user exits it (#3077).
  return promptInputHasCommandMention(args.input, {
    trigger: planCommand.trigger,
    name: planCommand.name,
  }) ||
    getStickyPlanTurnId(deps.db, {
      id: args.threadId,
      providerId: args.providerId,
    }) !== null
    ? "plan"
    : undefined;
}

async function toRuntimeExecutionOptions(
  args: RuntimeExecutionOptionsArgs,
): Promise<RuntimeThreadExecutionOptions> {
  const permissionMode = clampPermissionModeToHost(args.deps, {
    hostId: args.hostId,
    permissionMode: args.execution.permissionMode,
    providerId: args.providerId,
  });
  const promptMode = resolvePromptMode(args.deps, {
    input: args.input,
    providerId: args.providerId,
    threadId: args.threadId,
  });
  const provider = args.deps.providerRegistry.get(args.providerId);
  const derivedProviderOptions =
    provider?.deriveProviderOptions({
      threadId: args.threadId,
      projectId: args.projectId,
      model: args.execution.model,
      permissionMode,
      ...(promptMode !== undefined ? { promptMode } : {}),
    }) ?? {};
  const codexContextWindow =
    args.providerId === "codex"
      ? getAppSettings(args.deps.db).codexContextWindow
      : null;
  const mcpScope =
    getMcpScope(args.deps.db, args.threadId) ??
    getMcpScope(args.deps.db, args.projectId);
  const providerOptions = {
    ...derivedProviderOptions,
    ...(codexContextWindow !== null ? { contextWindow: codexContextWindow } : {}),
    ...(mcpScope && mcpScope.mode !== "all"
      ? { mcpAllow: mcpScope.mode === "selected" ? mcpScope.allow : [] }
      : {}),
    ...(provider?.pluginId === "provider-uncensored"
      ? { uncensored: await cloudroom(args.deps).sandboxes.uncensoredForTurn() }
      : {}),
  };
  const base = {
    model: args.execution.model,
    serviceTier: args.execution.serviceTier,
    reasoningLevel: args.execution.reasoningLevel,
    ...(promptMode !== undefined ? { promptMode } : {}),
    providerOptions,
  };
  if (permissionMode === "full") {
    return {
      ...base,
      permissionMode,
      permissionScope: "full",
      approvalReviewer: null,
      permissionEscalation: null,
    };
  }
  if (permissionMode === "auto") {
    return {
      ...base,
      permissionMode: "auto",
      permissionScope: "workspace",
      approvalReviewer: "automatic",
      permissionEscalation: args.permissionEscalation,
    };
  }
  return {
    ...base,
    permissionMode: "accept-edits",
    permissionScope: "workspace",
    approvalReviewer: "user",
    permissionEscalation: args.permissionEscalation,
  };
}

export async function buildExecutionOptions(
  deps: Pick<AppDeps, "db" | "hub" | "providerRegistry"> &
    Partial<Pick<AppDeps, "historyStore" | "lifecycleDedupers">>,
  request: ExecutionOptionsRequest,
  args: BuildExecutionOptionsArgs,
): Promise<ResolvedThreadExecutionOptions> {
  const plan = await resolveExistingThreadExecutionPlan(deps, {
    ...(args.projectDefaults !== undefined
      ? { projectDefaults: args.projectDefaults }
      : {}),
    ...(args.hostId !== undefined ? { hostId: args.hostId } : {}),
    executionSource: "client/turn/requested",
    input: buildExistingThreadExecutionInput(request),
    threadId: args.threadId,
  });
  return plan.resolvedExecution;
}

async function ensureLocalEngineForThreadTurn(
  thread: Pick<Thread, "executionTarget">,
  model: string | null | undefined,
): Promise<void> {
  if (thread.executionTarget === "cloud") return;
  try {
    await ensureLocalEngineForModel(model);
  } catch (error) {
    throw new ApiError(
      502,
      "local_engine_start_failed",
      error instanceof Error ? error.message : String(error),
    );
  }
}

export async function buildThreadStartCommand(
  deps: LoggedWorkSessionDeps,
  args: ThreadStartCommandArgs,
): Promise<Extract<HostDaemonCommand, { type: "thread.start" }>> {
  await deps.providerRegistry.whenRegistrationsSettled();
  await ensureLocalEngineForThreadTurn(args.thread, args.execution.model);
  const runtimeContext = await resolveThreadRuntimeCommandConfig(deps, {
    thread: args.thread,
    environment: args.environment,
    model: args.execution.model,
  });
  const bridgeLaunch = requireBridgeLaunchForProviderId(
    deps,
    args.providerId,
    args.environment.hostId,
  );
  return {
    type: "thread.start",
    environmentId: args.environment.id,
    threadId: args.thread.id,
    workspaceContext: workspaceContextFromPath({
      path: runtimeContext.workspacePath,
    }),
    projectId: args.projectId,
    providerId: args.providerId,
    bridgeLaunch,
    requestId: args.requestId,
    ...prepareCustomInstructionInput(
      deps.db,
      { threadId: args.thread.id, projectId: args.projectId, experimental_execution: { providerId: args.providerId, model: args.execution.model } },
      args,
      true,
    ),
    options: await toRuntimeExecutionOptions({
      ...args,
      deps,
      hostId: args.environment.hostId,
      input: args.input,
      threadId: args.thread.id,
    }),
    instructions: runtimeContext.instructions,
    dynamicTools: runtimeContext.dynamicTools,
    disallowedTools: runtimeContext.disallowedTools,
    contributedEnv: runtimeContext.contributedEnv,
    injectedSkillSources: runtimeContext.injectedSkillSources,
    instructionMode: runtimeContext.instructionMode,
    threadStoragePath: runtimeContext.threadStoragePath,
    ...(args.fork ? { fork: args.fork } : {}),
  };
}

async function buildPreparedTurnSubmitCommandPayload(
  args: PreparedTurnSubmitCommandBuildArgs,
): Promise<PreparedTurnSubmitCommandPayload> {
  const bridgeLaunch = requireBridgeLaunchForProviderId(
    args.deps,
    args.runtimeContext.providerId,
    args.hostId,
  );
  return {
    type: "turn.submit",
    environmentId: args.environmentId,
    threadId: args.threadId,
    bridgeLaunch,
    ...prepareCustomInstructionInput(
      args.deps.db,
      { threadId: args.threadId, projectId: args.runtimeContext.projectId, experimental_execution: { providerId: args.runtimeContext.providerId, model: args.execution.model } },
      args,
    ),
    options: await toRuntimeExecutionOptions({
      ...args,
      input: args.input,
      projectId: args.runtimeContext.projectId,
      providerId: args.runtimeContext.providerId,
    }),
    target: args.target,
    resumeContext: {
      workspaceContext: workspaceContextFromPath({
        path: args.runtimeContext.workspacePath,
      }),
      projectId: args.runtimeContext.projectId,
      providerId: args.runtimeContext.providerId,
      bridgeLaunch,
      providerThreadId: args.providerThreadId,
      instructions: args.runtimeContext.instructions,
      dynamicTools: args.runtimeContext.dynamicTools,
      disallowedTools: args.runtimeContext.disallowedTools,
      contributedEnv: args.runtimeContext.contributedEnv,
      injectedSkillSources: args.runtimeContext.injectedSkillSources,
      instructionMode: args.runtimeContext.instructionMode,
    },
  };
}

export function addRequestIdToTurnSubmitCommandPayload(
  args: FinalizeTurnSubmitCommandPayloadArgs,
): Extract<HostDaemonCommand, { type: "turn.submit" }> {
  return {
    ...args.preparedCommand,
    requestId: args.requestId,
  };
}

export async function prepareTurnSubmitCommandPayload(
  deps: LoggedWorkSessionDeps,
  args: PrepareTurnSubmitCommandPayloadArgs,
): Promise<PreparedTurnSubmitCommandPayload> {
  await deps.providerRegistry.whenRegistrationsSettled();
  await ensureLocalEngineForThreadTurn(args.thread, args.execution.model);
  const resolvedProviderThreadId =
    args.providerThreadId ?? getLastProviderThreadId(deps, args.thread.id);
  const providerThreadId =
    args.target.mode === "start"
      ? requireProviderThreadId(resolvedProviderThreadId, args.thread.id)
      : resolvedProviderThreadId;
  const runtimeContext = await resolveThreadRuntimeCommandConfig(deps, {
    thread: args.thread,
    environment: args.environment,
    model: args.execution.model,
    reuseLastIfSlow:
      args.thread.status === "active" && args.target.mode !== "start",
  });
  return buildPreparedTurnSubmitCommandPayload({
    deps,
    environmentId: args.environment.id,
    hostId: args.environment.hostId,
    execution: args.execution,
    permissionEscalation: args.permissionEscalation,
    input: args.input,
    ...(args.inputGroups !== undefined
      ? { inputGroups: args.inputGroups }
      : {}),
    providerThreadId,
    runtimeContext,
    target: args.target,
    threadId: args.thread.id,
  });
}

/** Pauses, resumes, or replaces a thread's Goal on its provider (Codex today). */
export async function setThreadGoal(
  deps: AppDeps,
  thread: Thread,
  goal: { status?: "active" | "paused"; objective?: string },
): Promise<void> {
  const environment = await requireThreadCommandEnvironment(deps, { thread });
  requireConnectedHostSession(deps, environment.hostId);
  const execution = await buildExecutionOptions(
    deps,
    {},
    { threadId: thread.id },
  );
  const preparedRuntimeCommand = await prepareTurnSubmitCommandPayload(deps, {
    environment,
    execution,
    input: [],
    permissionEscalation: "ask",
    target: { mode: "auto", expectedTurnId: null },
    thread,
  });
  await runLiveHostCommand(deps, {
    command: {
      type: "thread.goal.set",
      environmentId: environment.id,
      threadId: thread.id,
      ...goal,
      options: preparedRuntimeCommand.options,
      resumeContext: preparedRuntimeCommand.resumeContext,
      bridgeLaunch: preparedRuntimeCommand.bridgeLaunch,
    },
    hostId: environment.hostId,
    timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
  });
}

function requireProviderThreadId(
  providerThreadId: string | null | undefined,
  threadId: string,
): string {
  if (!providerThreadId) {
    throw new ApiError(
      409,
      "invalid_request",
      `Thread ${threadId} has no provider session`,
    );
  }

  return providerThreadId;
}

function threadHasLiveChildren(
  deps: Pick<AppDeps, "db">,
  threadId: string,
): boolean {
  const row = deps.db
    .select({ id: threads.id })
    .from(threads)
    .where(
      and(
        eq(threads.parentThreadId, threadId),
        isNull(threads.archivedAt),
        isNull(threads.deletedAt),
      ),
    )
    .limit(1)
    .get();
  return row !== undefined;
}

function threadHasCodexSpawnAgentToolCall(
  deps: Pick<AppDeps, "db">,
  threadId: string,
): boolean {
  const row = deps.db
    .select({ id: events.id })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        eq(events.itemKind, "toolCall"),
        sql`json_extract(${events.data}, '$.item.tool') = 'spawnAgent'`,
      ),
    )
    .limit(1)
    .get();
  return row !== undefined;
}

export function dispatchThreadRenameCommand(
  deps: CommandResultSideEffectsDeps,
  args: DispatchThreadRenameCommandArgs,
): void {
  if (!providerSupportsThreadRename(deps.providerRegistry, args.providerId)) {
    return;
  }

  startLiveHostCommand(deps, {
    command: {
      type: "thread.rename",
      environmentId: args.environment.id,
      threadId: args.threadId,
      title: args.title,
    },
    hostId: args.environment.hostId,
    timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
    onError: ({ error }) => {
      deps.logger.warn(
        { err: error, threadId: args.threadId },
        "Live thread rename command failed",
      );
    },
  });
}

const ARCHIVED_THREAD_PROCESS_STOP_DELAY_MS = 10_000;

export function scheduleArchivedThreadProcessStop(
  deps: CommandResultSideEffectsDeps,
  args: {
    threadId: string;
    archivedAt: number;
    environment: { id: string; hostId: string };
  },
): void {
  const startsSent = countThreadStartsSent(args.threadId);
  setTimeout(() => {
    try {
      const thread = getThread(deps.db, args.threadId);
      if (thread && thread.archivedAt !== args.archivedAt) return;
      sendThreadProcessesStop(deps, { ...args, startsSent });
    } catch (error) {
      deps.logger.warn(
        { err: error, threadId: args.threadId },
        "Stopping an archived thread's processes failed",
      );
    }
  }, ARCHIVED_THREAD_PROCESS_STOP_DELAY_MS).unref();
}

/**
 * Has the host free the thread's idle agent session and end what it left
 * running. Archive sends it, and so does `room-cli thread stop` of an idle
 * thread (#607); other stops end only the agent. `startsSent` is the count
 * when the stop or archive began: newer work since then keeps its jobs.
 */
export function sendThreadProcessesStop(
  deps: CommandResultSideEffectsDeps,
  args: {
    threadId: string;
    environment: { id: string; hostId: string };
    startsSent: number;
  },
): void {
  if (countThreadStartsSent(args.threadId) !== args.startsSent) return;
  const warn = (error: unknown) =>
    deps.logger.warn(
      { err: error, threadId: args.threadId },
      "Stopping a thread's processes failed",
    );
  try {
    startLiveHostCommand(deps, {
      command: {
        type: "thread.processes.stop",
        environmentId: args.environment.id,
        threadId: args.threadId,
      },
      hostId: args.environment.hostId,
      timeoutMs: 60_000,
      onError: ({ error }) => warn(error),
    });
  } catch (error) {
    warn(error);
  }
}

/** Pushes a generated title to a local thread's live provider session, when it has one. */
export function syncGeneratedTitleToProvider(
  deps: CommandResultSideEffectsDeps,
  threadId: string,
  title: string,
): void {
  const thread = getThread(deps.db, threadId);
  const environment = thread?.environmentId
    ? getEnvironment(deps.db, thread.environmentId)
    : null;
  if (
    !thread ||
    !environment ||
    thread.title !== title ||
    thread.executionTarget === "cloud" ||
    (thread.status !== "active" && thread.status !== "idle")
  ) {
    return;
  }
  dispatchThreadRenameCommand(deps, {
    environment: { id: environment.id, hostId: environment.hostId },
    providerId: thread.providerId,
    threadId,
    title,
  });
}

export function dispatchArchivedThreadProviderArchiveCommand(
  deps: CommandResultSideEffectsDeps,
  args: DispatchArchivedThreadProviderArchiveCommandArgs,
): boolean {
  const thread = deps.db
    .select()
    .from(threads)
    .where(eq(threads.id, args.threadId))
    .get();
  if (!thread || thread.archivedAt === null || thread.deletedAt !== null) {
    return false;
  }

  const providerThreadId = getLastProviderThreadId(deps, thread.id);
  if (!providerThreadId || !thread.environmentId) {
    return false;
  }

  const environment = deps.db
    .select()
    .from(environments)
    .where(eq(environments.id, thread.environmentId))
    .get();
  if (!environment) {
    return false;
  }
  if (environment.status !== "ready") {
    return false;
  }

  if (
    !providerSupportsThreadArchiveForwarding(
      deps.providerRegistry,
      thread.providerId,
    )
  ) {
    return false;
  }

  if (
    threadHasLiveChildren(deps, thread.id) ||
    threadHasCodexSpawnAgentToolCall(deps, thread.id)
  ) {
    return false;
  }

  if (!environment.path) {
    return false;
  }
  const workspaceContext = workspaceContextFromPath({
    path: environment.path,
  });

  const bridgeLaunch = resolveBridgeLaunchForProviderId(
    deps,
    thread.providerId,
  );
  if (bridgeLaunch === null) {
    return false;
  }

  startLiveHostCommand(deps, {
    command: {
      type: "thread.archive",
      environmentId: environment.id,
      threadId: thread.id,
      workspaceContext,
      providerId: thread.providerId,
      providerThreadId,
      bridgeLaunch,
    },
    hostId: environment.hostId,
    timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
    onError: ({ error }) => {
      deps.logger.warn(
        { err: error, threadId: thread.id },
        "Live thread archive command failed",
      );
    },
  });
  return true;
}

export function dispatchThreadUnarchiveCommand(
  deps: CommandResultSideEffectsDeps,
  args: DispatchThreadUnarchiveCommandArgs,
): boolean {
  if (
    !providerSupportsThreadArchiveForwarding(
      deps.providerRegistry,
      args.thread.providerId,
    )
  ) {
    return false;
  }
  if (args.environment.status !== "ready") {
    return false;
  }

  const bridgeLaunch = resolveBridgeLaunchForProviderId(
    deps,
    args.thread.providerId,
  );
  if (bridgeLaunch === null) {
    return false;
  }

  startLiveHostCommand(deps, {
    command: {
      type: "thread.unarchive",
      environmentId: args.environment.id,
      threadId: args.thread.id,
      providerId: args.thread.providerId,
      providerThreadId: args.providerThreadId,
      bridgeLaunch,
    },
    hostId: args.environment.hostId,
    timeoutMs: LIVE_DAEMON_COMMAND_TIMEOUT_MS,
    onError: ({ error }) => {
      deps.logger.warn(
        { err: error, threadId: args.thread.id },
        "Live thread unarchive command failed",
      );
    },
  });
  return true;
}

export function buildThreadStopCommand(
  args: ThreadStopCommandArgs,
): Extract<HostDaemonCommand, { type: "thread.stop" }> {
  return {
    type: "thread.stop",
    environmentId: args.environmentId,
    intent: args.intent,
    threadId: args.threadId,
    ...(args.immediate ? { immediate: true } : {}),
    ...(args.keepSession && !args.immediate ? { keepSession: true } : {}),
  };
}

export function buildThreadStorageDeleteCommand(args: {
  environmentId: string;
  threadId: string;
}): Extract<HostDaemonCommand, { type: "thread.storage.delete" }> {
  return {
    type: "thread.storage.delete",
    environmentId: args.environmentId,
    threadId: args.threadId,
  };
}
