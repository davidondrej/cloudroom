import type {
  MessageDispatchHookContext,
  PluginAgentConfigurationContext,
  PluginThreadEventPayloads,
  RoomPluginApi,
} from "@cloudroom/plugin-sdk";

type HostResponse = Awaited<
  ReturnType<RoomPluginApi["sdk"]["hosts"]["list"]>
>[number];
type ThreadResponse = PluginThreadEventPayloads["thread.created"]["thread"];
type QueueEntry = PluginThreadEventPayloads["message.queued"]["entry"];
type TurnFailedEvent = PluginThreadEventPayloads["turn.failed"];

type PluginAgentConfigurationContextOverrides = {
  pluginMetadata?: PluginAgentConfigurationContext["pluginMetadata"];
  thread?: Partial<PluginAgentConfigurationContext["thread"]>;
  project?: Partial<PluginAgentConfigurationContext["project"]>;
  environment?: Partial<PluginAgentConfigurationContext["environment"]>;
  host?: Partial<PluginAgentConfigurationContext["host"]>;
  provider?: Omit<
    Partial<PluginAgentConfigurationContext["provider"]>,
    "capabilities"
  > & {
    capabilities?: Partial<
      PluginAgentConfigurationContext["provider"]["capabilities"]
    >;
  };
  origin?: Partial<PluginAgentConfigurationContext["origin"]>;
};

type MessageDispatchHookContextOverrides = Omit<
  Partial<MessageDispatchHookContext>,
  | "thread"
  | "project"
  | "environment"
  | "host"
  | "input"
  | "requestedExecution"
  | "executionSources"
  | "queuedMessage"
  | "queuedMessages"
> & {
  thread?: Partial<MessageDispatchHookContext["thread"]>;
  project?: Partial<MessageDispatchHookContext["project"]>;
  environment?: Partial<
    NonNullable<MessageDispatchHookContext["environment"]>
  > | null;
  host?: Partial<NonNullable<MessageDispatchHookContext["host"]>> | null;
  input?: Partial<MessageDispatchHookContext["input"]>;
  requestedExecution?: Partial<
    MessageDispatchHookContext["requestedExecution"]
  >;
  executionSources?: Partial<MessageDispatchHookContext["executionSources"]>;
  queuedMessage?: Partial<
    NonNullable<MessageDispatchHookContext["queuedMessage"]>
  > | null;
  queuedMessages?: Partial<
    MessageDispatchHookContext["queuedMessages"][number]
  >[];
};

function createDefaultEnvironment(
  projectId: string,
  hostId: string,
): NonNullable<MessageDispatchHookContext["environment"]> {
  return {
    id: "environment-1",
    name: null,
    projectId,
    hostId,
    path: "/tmp/test",
    isGitRepo: true,
    isWorktree: false,
    branchName: "main",
    baseBranch: null,
    defaultBranch: "main",
    mergeBaseBranch: null,
    environmentProviderId: null,
    environmentProviderSelection: null,
    environmentProviderInstanceKey: null,
    lifecycle: { phase: "active", retireAt: null, teardown: null },
    managed: false,
    workspaceProvisionType: null,
    status: "ready",
    createdAt: 0,
    updatedAt: 0,
  };
}

function createEmptyExecutionSettings(): MessageDispatchHookContext["executionSources"] {
  return {
    providerId: null,
    model: null,
    reasoningLevel: null,
    serviceTier: null,
    permissionMode: null,
  };
}

/**
 * Deterministic host record fixture for `sdk.hosts.list()` and environment
 * provider contexts. Override only the fields under test.
 */
export function makeHostResponse(
  overrides: Partial<HostResponse> = {},
): HostResponse {
  return {
    id: "host-1",
    name: "Test host",
    type: "persistent",
    status: "connected",
    machineProviderId: null,
    lifecycle: {
      phase: "active",
      suspendedAt: null,
      message: null,
      pendingLog: "",
      teardown: null,
    },
    maxPermissionMode: "full",
    lastSeenAt: null,
    lastRejectedProtocolVersion: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

/**
 * Deterministic idle thread record fixture for thread lifecycle events.
 * Override only the fields under test.
 */
export function makeThreadResponse(
  overrides: Partial<ThreadResponse> = {},
): ThreadResponse {
  return {
    id: "thread-1",
    projectId: "project-1",
    environmentId: null,
    providerId: "test-provider",
    title: null,
    titleFallback: null,
    sectionId: null,
    status: "idle",
    parentThreadId: null,
    sourceThreadId: null,
    originKind: null,
    originPluginId: null,
    visibility: "visible",
    archivedAt: null,
    pinnedAt: null,
    deletedAt: null,
    lastReadAt: null,
    latestAttentionAt: 0,
    createdAt: 0,
    updatedAt: 0,
    runtime: { displayStatus: "idle", hostReconnectGraceExpiresAt: null },
    activeBackgroundAgentCount: 0,
    canSpawnChild: true,
    queuedMessageCount: 0,
    ...overrides,
  };
}

/**
 * Deterministic context fixture for `agents.configure()` callbacks.
 * Defaults represent a standard local project with no plugin metadata.
 */
export function makePluginAgentConfigurationContext(
  overrides: PluginAgentConfigurationContextOverrides = {},
): PluginAgentConfigurationContext {
  const defaultCapabilities = { supportsNativeUserQuestion: false };
  return {
    pluginMetadata: overrides.pluginMetadata ?? {},
    thread: {
      id: "thread-test",
      title: null,
      parentThreadId: null,
      sourceThreadId: null,
      ...overrides.thread,
    },
    project: {
      id: "project-test",
      kind: "standard",
      name: "Test project",
      gitRemoteUrl: null,
      ...overrides.project,
    },
    environment: {
      id: "environment-test",
      name: null,
      path: "/tmp/test",
      branchName: null,
      workspaceProvisionType: null,
      ...overrides.environment,
    },
    host: {
      id: "host-test",
      name: "Test host",
      ...overrides.host,
    },
    provider: {
      id: "test-provider",
      model: "test-model",
      ...overrides.provider,
      capabilities: {
        ...defaultCapabilities,
        ...overrides.provider?.capabilities,
      },
    },
    origin: {
      kind: null,
      pluginId: null,
      ...overrides.origin,
    },
  };
}

/**
 * Deterministic context fixture for the `message.dispatch` plugin hook.
 * Linked ids (project, host, environment, thread) propagate automatically when
 * overridden.
 */
export function makeMessageDispatchHookContext(
  overrides: MessageDispatchHookContextOverrides = {},
): MessageDispatchHookContext {
  const project: MessageDispatchHookContext["project"] = {
    id: "project-1",
    kind: "standard",
    name: "Test project",
    gitRemoteUrl: null,
    createdAt: 0,
    updatedAt: 0,
    ...overrides.project,
  };
  const host: MessageDispatchHookContext["host"] =
    overrides.host == null ? null : makeHostResponse(overrides.host);
  const environment: MessageDispatchHookContext["environment"] =
    overrides.environment == null
      ? null
      : {
          ...createDefaultEnvironment(project.id, host?.id ?? "host-1"),
          ...overrides.environment,
        };
  const thread = makeThreadResponse({
    status: "pending",
    projectId: project.id,
    environmentId: environment?.id ?? null,
    ...overrides.thread,
  });
  const queuedMessage: MessageDispatchHookContext["queuedMessage"] =
    overrides.queuedMessage == null
      ? null
      : makeQueueEntry({ threadId: thread.id, ...overrides.queuedMessage });
  const queuedMessages = (overrides.queuedMessages ?? []).map((entry) =>
    makeQueueEntry({ threadId: thread.id, ...entry }),
  );

  return {
    attempt: "start-turn",
    initiator: "user",
    senderThreadId: null,
    fromComposer: false,
    experimental_submission: null,
    origin: null,
    originPluginId: null,
    startedOnBehalfOf: null,
    parentThreadId: null,
    environmentIntent: null,
    ...overrides,
    thread,
    project,
    environment,
    host,
    input: {
      blocks: [],
      text: "Test message",
      ...overrides.input,
    },
    requestedExecution: {
      providerId: "test-provider",
      model: null,
      reasoningLevel: null,
      serviceTier: null,
      permissionMode: null,
      ...overrides.requestedExecution,
    },
    executionSources: {
      ...createEmptyExecutionSettings(),
      ...overrides.executionSources,
    },
    queuedMessage,
    queuedMessages,
  };
}

/**
 * Deterministic queued message fixture for `message.*` events and queued
 * message list stubs.
 */
export function makeQueueEntry(
  overrides: Partial<QueueEntry> = {},
): QueueEntry {
  return {
    id: "queued_1",
    initiator: "user",
    senderThreadId: null,
    threadId: "thread-1",
    content: [{ type: "text", text: "Queued turn", mentions: [] }],
    model: "test-model",
    reasoningLevel: "medium",
    permissionMode: "auto",
    serviceTier: "default",
    sendAt: null,
    waitingOn: {
      kind: "plugin",
      pluginId: "test-plugin",
      reason: "Waiting",
    },
    failureReason: null,
    payload: { kind: "inline" },
    editable: true,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

/**
 * Deterministic `turn.failed` event payload fixture representing a first
 * failed provider attempt without structured error or rate-limit metadata.
 */
export function makeTurnFailedEvent(
  overrides: Partial<TurnFailedEvent> = {},
): TurnFailedEvent {
  return {
    threadId: "thread-1",
    requestId: "creq_2222222222",
    turnId: "turn-1",
    errorInfo: null,
    inputAccepted: true,
    rateLimits: null,
    attemptNumber: 1,
    interruptionReason: null,
    turnStartedBeforeBoot: false,
    ...overrides,
  };
}
