import { and, desc, eq, gt, sql } from "drizzle-orm";
import {
  appendStoredThreadEventsInTransaction,
  createEventId,
  events,
  getActiveStoredTurnId,
  getLastStoredProviderThreadId,
  getLastStoredTurnRequestEvent,
  getStoredTurnRequestEventForTurn,
  getThread,
  hasOpenTurnContextCompaction,
  listStoredTurnStartedKeys,
  noopNotifier,
  runAfterTransactionCommit,
  updateThread,
  type LiveStreamBuffer,
  type StoredTurnRequestEventRow,
} from "@cloudroom/db";
import {
  CLIENT_TURN_REQUEST_ID_ALPHABET,
  CLIENT_TURN_REQUEST_ID_SUFFIX_LENGTH,
  encodeClientTurnRequestIdAlphabetIndexes,
  getThreadEventScopeTurnId,
  isStandaloneBuiltinCompactCommand,
  parseStoredThreadEvent,
  permissionModeSchema,
  resolveSystemErrorReconnectProgress,
  systemErrorEventDataSchema,
  THREAD_HARNESS_SWITCH_OPERATION,
  THREAD_MODEL_SELECTION_OPERATION,
  threadScope,
  turnRequestEventDataSchema,
  turnScope,
  WORKSPACE_PROVISIONING_STEP_KEYS,
} from "@cloudroom/domain";
import { randomBytes } from "node:crypto";
import { currentAppSurface } from "../system/telemetry.js";
import type {
  ClientTurnRequestId,
  ClientTurnLifecycleEventData,
  PromptInput,
  PromptMode,
  ProvisioningTranscriptEntry,
  RecordedThreadExecutionOptions,
  SystemThreadProvisioningStatus,
  TurnRequestEventData,
  TurnRequestTarget,
  ThreadEventType,
  ResolvedThreadExecutionOptions,
  SystemErrorEventData,
  SystemThreadInterruptedEventData,
  SystemThreadInterruptedReason,
  SystemMessageKind,
  SystemMessageSubject,
  ThreadEventScope,
  ThreadTurnInitiator,
  ThreadChangeKind,
  ThreadChangeMetadata,
  Thread,
} from "@cloudroom/domain";
import { ApiError, TurnStartGuardError } from "../../errors.js";
import type { AppDeps } from "../../types.js";
import { parseStoredEventPayload } from "./thread-data.js";
import type { DbNotifier, DbQueryConnection, DbTransaction } from "@cloudroom/db";
import type { AppendStoredThreadEventArgs as AppendThreadEventArgs } from "@cloudroom/db";

interface ThreadEventReadDeps {
  db: DbQueryConnection;
}

interface ThreadEventTransactionDeps {
  db: DbTransaction;
  hub: DbNotifier;
}

/**
 * What makes a dispatched turn a retry of an earlier one. Both halves travel
 * together because either alone is useless: the id without the count cannot
 * tell a second attempt from a fifth, and the count without the id cannot say
 * what is being retried.
 */
export interface TurnRequestRetryMarker {
  requestId: ClientTurnRequestId;
  attempt: number;
}

interface ClientTurnRequestedEventArgs {
  /**
   * Set only when a `turn.failed` retry row is dispatching, marking this turn
   * as attempt N of an earlier request rather than something the user just
   * asked for.
   */
  retryOf?: TurnRequestRetryMarker;
  /** The queued row's ID when the queue delivered this request. */
  queueDelivered?: string;
  guest?: boolean;
  environmentId: string | null;
  execution: ResolvedThreadExecutionOptions;
  initiator: ThreadTurnInitiator;
  input: PromptInput[];
  inputGroups?: PromptInput[][];
  /** Set when a Codex turn is sent in Plan mode: the next turns stay in it (#3077). */
  promptMode?: PromptMode;
  requestMethod: "thread/start" | "turn/start";
  senderThreadId: string | null;
  source: "spawn" | "tell";
  systemMessageKind?: SystemMessageKind;
  systemMessageSubject?: SystemMessageSubject | null;
  target: TurnRequestTarget;
  threadId: string;
  type: "client/turn/requested";
}

interface PreparedClientTurnRequestedEventArgs extends ClientTurnRequestedEventArgs {
  requestId: ClientTurnRequestId;
}

interface ClientTurnLifecycleEventArgs {
  environmentId: string | null;
  initiator: ThreadTurnInitiator;
  requestMethod: "thread/start" | "turn/start";
  source: "spawn" | "tell";
  threadId: string;
  type: "client/thread/start";
}

type ClientTurnEventArgs =
  | ClientTurnLifecycleEventArgs
  | ClientTurnRequestedEventArgs;

interface AppendedClientTurnRequest {
  requestId: ClientTurnRequestId;
  sequence: number;
}

export interface AppendedClientTurnRequestWithNotification extends AppendedClientTurnRequest {
  notificationChanges: ThreadChangeKind[];
  notificationMetadata: ThreadChangeMetadata;
}

type ThreadOwnershipChangeAction = "assign" | "release" | "transfer";

interface AppendThreadOwnershipChangeEventArgs {
  environmentId?: string | null;
  nextParentThreadId: string | null;
  previousParentThreadId: string | null;
  threadId: string;
}

interface AppendSystemErrorEventArgs {
  code: string;
  /** The host's own code under a generic `code`; see the schema. */
  cause?: string | undefined;
  detail?: string;
  environmentId?: string | null;
  message: string;
  reconnectAttempt?: number;
  reconnectTotal?: number;
  scope: ThreadEventScope;
  threadId: string;
}

interface AppendThreadProvisioningEventArgs {
  entries: ProvisioningTranscriptEntry[];
  environmentId: string | null;
  provisioningId: string;
  status: SystemThreadProvisioningStatus;
  threadId: string;
}

interface BuildCwdBranchEntriesArgs {
  branchName: string | null;
  headSha: string | null;
  path: string;
}

interface AppendThreadInterruptedEventArgs {
  reason: SystemThreadInterruptedReason;
  threadId: string;
  memory?: SystemThreadInterruptedEventData["memory"];
  archived?: true;
  liveStreamBuffer?: LiveStreamBuffer;
}

const LEGACY_THREAD_START_TARGET = {
  kind: "thread-start",
} satisfies TurnRequestTarget;
const LEGACY_NEW_TURN_TARGET = { kind: "new-turn" } satisfies TurnRequestTarget;
type LegacyTurnRequestEventType = "client/thread/start" | "client/turn/start";
const LEGACY_TURN_REQUEST_TARGET_BY_TYPE = {
  "client/thread/start": LEGACY_THREAD_START_TARGET,
  "client/turn/start": LEGACY_NEW_TURN_TARGET,
} satisfies Record<LegacyTurnRequestEventType, TurnRequestTarget>;

interface TurnStartKey {
  threadId: string;
  turnId: string;
}

function legacyTurnRequestTargetForType(
  type: LegacyTurnRequestEventType,
): TurnRequestTarget {
  return LEGACY_TURN_REQUEST_TARGET_BY_TYPE[type];
}

function buildClientTurnBaseEventData(
  args: ClientTurnEventArgs,
): ClientTurnLifecycleEventData {
  return {
    direction: "outbound",
    source: args.source,
    initiator: args.initiator,
    request: {
      method: args.requestMethod,
      params: {},
    },
  };
}

function buildClientTurnRequestedEventData(
  args: ClientTurnRequestedEventArgs,
  requestId: ClientTurnRequestId,
): TurnRequestEventData {
  return {
    ...buildClientTurnBaseEventData(args),
    ...(args.promptMode !== undefined
      ? {
          request: {
            method: args.requestMethod,
            params: { promptMode: args.promptMode },
          },
        }
      : {}),
    requestId,
    ...(args.retryOf !== undefined
      ? {
          retryOfRequestId: args.retryOf.requestId,
          retryAttempt: args.retryOf.attempt,
        }
      : {}),
    ...(args.queueDelivered
      ? { queueDelivered: true, queuedMessageId: args.queueDelivered }
      : {}),
    ...(args.guest ? { guest: true } : {}),
    senderThreadId: args.senderThreadId,
    ...appSurfaceField(),
    ...(args.systemMessageKind !== undefined
      ? { systemMessageKind: args.systemMessageKind }
      : {}),
    ...(args.systemMessageSubject !== undefined
      ? { systemMessageSubject: args.systemMessageSubject }
      : {}),
    input: args.input,
    ...(args.inputGroups !== undefined
      ? { inputGroups: args.inputGroups }
      : {}),
    target: args.target,
    execution: args.execution,
  };
}

/** The surface of the request that sent this turn; none outside a request (timers, startup). */
function appSurfaceField(): { appSurface?: string } {
  const appSurface = currentAppSurface();
  return appSurface ? { appSurface } : {};
}

type AppendClientTurnEvent = (args: AppendThreadEventArgs) => number;

interface ThreadReadStateUpdate {
  changed: boolean;
  projectId: string;
  threadId: string;
}

interface AppendThreadEventTransactionResult {
  readStateUpdate: ThreadReadStateUpdate | null;
  sequence: number;
}

interface AppendThreadEventsTransactionResult {
  readStateUpdates: readonly ThreadReadStateUpdate[];
  sequences: number[];
}

interface BuildAppendThreadEventNotificationMetadataArgs {
  readStateUpdate: ThreadReadStateUpdate | null;
  eventType: ThreadEventType;
}

export function createClientTurnRequestId(): ClientTurnRequestId {
  const bytes = randomBytes(CLIENT_TURN_REQUEST_ID_SUFFIX_LENGTH);
  return encodeClientTurnRequestIdAlphabetIndexes({
    indexes: [...bytes].map(
      (byte) => byte % CLIENT_TURN_REQUEST_ID_ALPHABET.length,
    ),
  });
}

function buildClientTurnRequestedEventArgs(
  args: PreparedClientTurnRequestedEventArgs,
): AppendThreadEventArgs<"client/turn/requested"> {
  return {
    threadId: args.threadId,
    environmentId: args.environmentId,
    type: args.type,
    scope: threadScope(),
    data: buildClientTurnRequestedEventData(args, args.requestId),
  };
}

function appendBuiltClientTurnRequestedEvent(
  append: AppendClientTurnEvent,
  args: PreparedClientTurnRequestedEventArgs,
): AppendedClientTurnRequest {
  const sequence = append(buildClientTurnRequestedEventArgs(args));
  return { requestId: args.requestId, sequence };
}

function appendBuiltClientTurnEvent(
  append: AppendClientTurnEvent,
  args: ClientTurnEventArgs,
): number | AppendedClientTurnRequest {
  switch (args.type) {
    case "client/thread/start":
      return append({
        threadId: args.threadId,
        environmentId: args.environmentId,
        type: args.type,
        scope: threadScope(),
        data: buildClientTurnBaseEventData(args),
      });
    case "client/turn/requested": {
      return appendBuiltClientTurnRequestedEvent(append, {
        ...args,
        requestId: createClientTurnRequestId(),
      });
    }
  }
}

function isThreadReadStateUpdate(
  result: ThreadReadStateUpdate | null,
): result is ThreadReadStateUpdate {
  return result !== null;
}

function applyUserTurnReadForEvent(
  db: DbTransaction,
  args: AppendThreadEventArgs,
): ThreadReadStateUpdate | null {
  if (args.type !== "client/turn/requested") {
    return null;
  }
  if (args.data.initiator !== "user") {
    return null;
  }

  const previousThread = getThread(db, args.threadId);
  const updatedThread = updateThread(db, noopNotifier, args.threadId, {
    lastReadAt: Date.now(),
  });
  if (!previousThread || !updatedThread) {
    return null;
  }

  return {
    changed: updatedThread.lastReadAt !== previousThread.lastReadAt,
    projectId: updatedThread.projectId,
    threadId: updatedThread.id,
  };
}

function appendThreadEventsInTransactionWithAttention(
  db: DbTransaction,
  args: readonly AppendThreadEventArgs[],
): AppendThreadEventsTransactionResult {
  assertStoredTurnStartedForEvents(db, args);
  const sequences = appendStoredThreadEventsInTransaction(db, args);
  const readStateUpdates = args
    .map((eventArgs) => applyUserTurnReadForEvent(db, eventArgs))
    .filter(isThreadReadStateUpdate);

  return { readStateUpdates, sequences };
}

function appendThreadEventInTransactionWithAttention(
  db: DbTransaction,
  args: AppendThreadEventArgs,
): AppendThreadEventTransactionResult {
  const result = appendThreadEventsInTransactionWithAttention(db, [args]);
  const sequence = result.sequences[0];
  if (sequence === undefined) {
    throw new Error("Expected one appended thread event sequence");
  }

  return {
    readStateUpdate: result.readStateUpdates[0] ?? null,
    sequence,
  };
}

function buildAppendThreadEventNotificationChanges(
  readStateUpdate: ThreadReadStateUpdate | null,
): ThreadChangeKind[] {
  const changes: ThreadChangeKind[] = ["events-appended"];
  if (readStateUpdate?.changed === true) {
    changes.push("read-state-changed");
  }
  return changes;
}

function buildAppendThreadEventNotificationMetadata({
  readStateUpdate,
  eventType,
}: BuildAppendThreadEventNotificationMetadataArgs): ThreadChangeMetadata {
  const metadata: ThreadChangeMetadata = {
    eventTypes: [eventType],
  };
  if (readStateUpdate?.changed === true) {
    metadata.projectId = readStateUpdate.projectId;
  }
  return metadata;
}

function getTurnStartKey(args: TurnStartKey): string {
  return `${args.threadId}\0${args.turnId}`;
}

function collectTurnStartRequirements(
  eventArgs: readonly AppendThreadEventArgs[],
): TurnStartKey[] {
  return eventArgs.flatMap((args) => {
    if (args.type === "turn/started") {
      return [];
    }

    const turnId = getThreadEventScopeTurnId(args.scope);
    if (turnId === undefined) {
      return [];
    }

    return [
      {
        threadId: args.threadId,
        turnId,
      },
    ];
  });
}

function listExistingTurnStartKeys(
  db: DbQueryConnection,
  requirements: readonly TurnStartKey[],
): Set<string> {
  return new Set(
    listStoredTurnStartedKeys(db, { keys: requirements }).map((key) =>
      getTurnStartKey(key),
    ),
  );
}

function assertStoredTurnStartedForEvents(
  db: DbQueryConnection,
  eventArgs: readonly AppendThreadEventArgs[],
): void {
  const existingTurnKeys = listExistingTurnStartKeys(
    db,
    collectTurnStartRequirements(eventArgs),
  );
  const startedTurnKeys = new Set<string>();

  for (const args of eventArgs) {
    if (args.type === "turn/started") {
      const turnId = getThreadEventScopeTurnId(args.scope);
      if (turnId !== undefined) {
        startedTurnKeys.add(
          getTurnStartKey({ threadId: args.threadId, turnId }),
        );
      }
      continue;
    }

    const turnId = getThreadEventScopeTurnId(args.scope);
    if (turnId === undefined) {
      continue;
    }

    const key = getTurnStartKey({ threadId: args.threadId, turnId });
    if (startedTurnKeys.has(key) || existingTurnKeys.has(key)) {
      continue;
    }

    throw new TurnStartGuardError({
      eventType: args.type,
      scopeKind: args.scope.kind,
      threadId: args.threadId,
      turnId,
    });
  }
}

export function appendThreadEvent<TType extends ThreadEventType>(
  deps: Pick<AppDeps, "db" | "hub">,
  args: AppendThreadEventArgs<TType>,
): number;
export function appendThreadEvent(
  deps: Pick<AppDeps, "db" | "hub">,
  args: AppendThreadEventArgs,
): number {
  const result = deps.db.transaction(
    (tx) => appendThreadEventInTransactionWithAttention(tx, args),
    { behavior: "immediate" },
  );
  deps.hub.notifyThread(
    args.threadId,
    buildAppendThreadEventNotificationChanges(result.readStateUpdate),
    buildAppendThreadEventNotificationMetadata({
      readStateUpdate: result.readStateUpdate,
      eventType: args.type,
    }),
  );
  return result.sequence;
}

export function appendThreadEventInTransaction<TType extends ThreadEventType>(
  db: DbTransaction,
  args: AppendThreadEventArgs<TType>,
): number;
export function appendThreadEventInTransaction(
  db: DbTransaction,
  args: AppendThreadEventArgs,
): number {
  return appendThreadEventInTransactionWithAttention(db, args).sequence;
}

export function appendThreadEventsInTransaction(
  db: DbTransaction,
  args: readonly AppendThreadEventArgs[],
): number[] {
  return appendThreadEventsInTransactionWithAttention(db, args).sequences;
}

export function appendClientTurnEvent(
  deps: Pick<AppDeps, "db" | "hub">,
  args: ClientTurnRequestedEventArgs,
): AppendedClientTurnRequest;
export function appendClientTurnEvent(
  deps: Pick<AppDeps, "db" | "hub">,
  args: ClientTurnLifecycleEventArgs,
): number;
export function appendClientTurnEvent(
  deps: Pick<AppDeps, "db" | "hub">,
  args: ClientTurnEventArgs,
): number | AppendedClientTurnRequest {
  return appendBuiltClientTurnEvent(
    (eventArgs) => appendThreadEvent(deps, eventArgs),
    args,
  );
}

export function appendClientTurnEventInTransaction(
  db: DbTransaction,
  args: ClientTurnRequestedEventArgs,
): AppendedClientTurnRequest;
export function appendClientTurnEventInTransaction(
  db: DbTransaction,
  args: ClientTurnEventArgs,
): number | AppendedClientTurnRequest {
  return appendBuiltClientTurnEvent(
    (eventArgs) => appendThreadEventInTransaction(db, eventArgs),
    args,
  );
}

export function appendPreparedClientTurnRequestedEventWithNotificationInTransaction(
  db: DbTransaction,
  args: PreparedClientTurnRequestedEventArgs,
): AppendedClientTurnRequestWithNotification {
  const result = appendThreadEventInTransactionWithAttention(
    db,
    buildClientTurnRequestedEventArgs(args),
  );
  return {
    requestId: args.requestId,
    sequence: result.sequence,
    notificationChanges: buildAppendThreadEventNotificationChanges(
      result.readStateUpdate,
    ),
    notificationMetadata: buildAppendThreadEventNotificationMetadata({
      readStateUpdate: result.readStateUpdate,
      eventType: args.type,
    }),
  };
}

export function parseStoredTurnRequestEvent(
  row: StoredTurnRequestEventRow,
): TurnRequestEventData {
  const payload = parseStoredEventPayload(row);

  let event;
  try {
    event = parseStoredThreadEvent({
      data: payload,
      threadId: row.threadId,
      type: row.type,
      scope: threadScope(),
    });
  } catch {
    throw new ApiError(
      500,
      "internal_error",
      `Stored ${row.type} event #${row.sequence} for thread ${row.threadId} is malformed`,
    );
  }

  if (event.type === "client/turn/requested") {
    // Strip only the envelope. A field-by-field copy used to live here and
    // silently dropped every field added after it was written (the gate
    // provenance pair, then the retry marker), which is exactly the kind of
    // loss a reader cannot detect: the event parses, it is just missing things.
    const { type: _type, threadId: _threadId, scope: _scope, ...data } = event;
    return data;
  }

  if (row.type === "client/thread/start" || row.type === "client/turn/start") {
    const legacyTurnRequest = turnRequestEventDataSchema.safeParse({
      ...payload,
      target: legacyTurnRequestTargetForType(row.type),
    });
    if (legacyTurnRequest.success) {
      return legacyTurnRequest.data;
    }
  }

  throw new ApiError(
    500,
    "internal_error",
    `Stored ${row.type} event #${row.sequence} for thread ${row.threadId} is malformed`,
  );
}

function buildThreadProvisioningEventArgs(
  args: AppendThreadProvisioningEventArgs,
): AppendThreadEventArgs<"system/thread-provisioning"> {
  return {
    threadId: args.threadId,
    environmentId: args.environmentId,
    type: "system/thread-provisioning",
    scope: threadScope(),
    data: {
      provisioningId: args.provisioningId,
      status: args.status,
      environmentId: args.environmentId,
      entries: args.entries,
    },
  };
}

export function appendThreadProvisioningEvent(
  deps: Pick<AppDeps, "db" | "hub">,
  args: AppendThreadProvisioningEventArgs,
): number {
  return appendThreadEvent(deps, buildThreadProvisioningEventArgs(args));
}

export function appendThreadProvisioningEventInTransaction(
  db: DbTransaction,
  args: AppendThreadProvisioningEventArgs,
): number {
  return appendThreadEventInTransaction(
    db,
    buildThreadProvisioningEventArgs(args),
  );
}

export function buildCwdBranchEntries(
  args: BuildCwdBranchEntriesArgs,
): ProvisioningTranscriptEntry[] {
  const now = Date.now();
  const entries: ProvisioningTranscriptEntry[] = [
    {
      type: "step",
      key: WORKSPACE_PROVISIONING_STEP_KEYS.workspacePath,
      text: `Using workspace: ${args.path}`,
      status: "completed",
      startedAt: now,
    },
  ];
  if (args.branchName) {
    const sha = args.headSha;
    entries.push({
      type: "step",
      key: WORKSPACE_PROVISIONING_STEP_KEYS.workspaceBranch,
      text:
        sha === null
          ? `Using branch: ${args.branchName}`
          : `Using branch: ${args.branchName} (${sha.slice(0, 7)})`,
      status: "completed",
      startedAt: now,
      metadata:
        sha === null
          ? { branchName: args.branchName }
          : { branchName: args.branchName, sha },
    });
  }
  return entries;
}

function buildSystemErrorEventArgs(
  args: AppendSystemErrorEventArgs,
): AppendThreadEventArgs<"system/error"> {
  return {
    threadId: args.threadId,
    environmentId: args.environmentId ?? null,
    type: "system/error",
    scope: args.scope,
    data: buildSystemErrorEventData(args),
  };
}

export function appendSystemErrorEvent(
  deps: Pick<AppDeps, "db" | "hub">,
  args: AppendSystemErrorEventArgs,
): number {
  return appendThreadEvent(deps, buildSystemErrorEventArgs(args));
}

export function appendSystemErrorEventInTransaction(
  deps: ThreadEventTransactionDeps,
  args: AppendSystemErrorEventArgs,
): number {
  const sequence = appendThreadEventInTransaction(
    deps.db,
    buildSystemErrorEventArgs(args),
  );
  deps.hub.notifyThread(args.threadId, ["events-appended"], {
    eventTypes: ["system/error"],
  });
  return sequence;
}

export function buildSystemErrorEventData(
  args: Pick<
    AppendSystemErrorEventArgs,
    "cause" | "code" | "detail" | "message" | "reconnectAttempt" | "reconnectTotal"
  >,
): SystemErrorEventData {
  const reconnectProgress = resolveSystemErrorReconnectProgress(args);
  return systemErrorEventDataSchema.parse({
    code: args.code,
    ...(args.cause ? { cause: args.cause } : {}),
    message: args.message,
    ...(args.detail ? { detail: args.detail } : {}),
    ...(reconnectProgress
      ? { reconnectAttempt: reconnectProgress.attempt }
      : {}),
    ...(reconnectProgress ? { reconnectTotal: reconnectProgress.total } : {}),
  });
}

/**
 * Materializes unfinished streaming deltas from `LiveStreamBuffer` into SQLite inside
 * the current transaction so interrupted or uncompleted replies survive reload/restart.
 */
export function materializeBufferedLiveDeltasInTransaction(
  tx: DbTransaction,
  liveBuffer: LiveStreamBuffer | undefined,
  args: {
    environmentId?: string | null;
    skipItemIds?: ReadonlySet<string>;
    threadId: string;
    turnId?: string | null;
  },
): number {
  if (!liveBuffer?.hasThread(args.threadId)) return 0;
  const rows = liveBuffer.getThreadRows(args.threadId, 0).filter((row) => {
    if (
      args.turnId !== undefined &&
      args.turnId !== null &&
      row.turnId !== args.turnId
    ) {
      return false;
    }
    if (
      args.skipItemIds &&
      row.itemId !== null &&
      args.skipItemIds.has(row.itemId)
    ) {
      return false;
    }
    return true;
  });
  if (rows.length === 0) return 0;
  const appends: AppendThreadEventArgs[] = [];
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.data) as Record<string, unknown>;
      appends.push({
        createdAt: row.createdAt,
        data: parsed,
        environmentId: args.environmentId ?? null,
        providerThreadId: row.providerThreadId,
        scope:
          row.scopeKind === "turn" && row.turnId !== null
            ? turnScope(row.turnId)
            : threadScope(),
        threadId: row.threadId,
        type: row.type,
      } as AppendThreadEventArgs);
    } catch {
      // Ignore malformed buffered delta payloads.
    }
  }
  if (appends.length === 0) return 0;
  appendStoredThreadEventsInTransaction(tx, appends);
  return appends.length;
}

export function appendThreadInterruptedEventInTransaction(
  db: DbTransaction,
  args: AppendThreadInterruptedEventArgs,
): number {
  if (args.liveStreamBuffer) {
    materializeBufferedLiveDeltasInTransaction(db, args.liveStreamBuffer, {
      threadId: args.threadId,
    });
    const buffer = args.liveStreamBuffer;
    runAfterTransactionCommit(db, () => {
      buffer.clearThread(args.threadId);
    });
  }
  return appendThreadEventInTransaction(db, {
    threadId: args.threadId,
    type: "system/thread/interrupted",
    scope: threadScope(),
    data: {
      reason: args.reason,
      ...(args.memory ? { memory: args.memory } : {}),
      ...(args.archived ? { archived: true } : {}),
    },
  });
}

function resolveThreadOwnershipChangeAction(
  args: AppendThreadOwnershipChangeEventArgs,
): ThreadOwnershipChangeAction | null {
  const { previousParentThreadId, nextParentThreadId } = args;
  if (previousParentThreadId === nextParentThreadId) {
    return null;
  }
  if (previousParentThreadId === null && nextParentThreadId !== null) {
    return "assign";
  }
  if (previousParentThreadId !== null && nextParentThreadId === null) {
    return "release";
  }
  if (previousParentThreadId !== null && nextParentThreadId !== null) {
    return "transfer";
  }
  return null;
}

function threadOwnershipChangeMessage(
  action: ThreadOwnershipChangeAction,
): string {
  switch (action) {
    case "assign":
      return "Thread assigned to parent";
    case "release":
      return "Thread released from parent";
    case "transfer":
      return "Thread transferred to new parent";
  }
}

function resolveParentThreadTitle(
  db: DbQueryConnection,
  parentThreadId: string | null,
): string | null {
  if (parentThreadId === null) {
    return null;
  }
  const thread = getThread(db, parentThreadId);
  if (!thread) {
    return null;
  }
  return thread.title ?? thread.titleFallback ?? null;
}

function buildThreadOwnershipChangeEventArgs(
  db: DbQueryConnection,
  args: AppendThreadOwnershipChangeEventArgs,
): AppendThreadEventArgs<"system/operation"> | null {
  const action = resolveThreadOwnershipChangeAction(args);
  if (!action) {
    return null;
  }

  const previousParentThreadTitle = resolveParentThreadTitle(
    db,
    args.previousParentThreadId,
  );
  const nextParentThreadTitle = resolveParentThreadTitle(
    db,
    args.nextParentThreadId,
  );

  return {
    threadId: args.threadId,
    environmentId: args.environmentId ?? null,
    type: "system/operation",
    scope: threadScope(),
    data: {
      operation: "ownership_change",
      operationId: createEventId(),
      status: "completed",
      message: threadOwnershipChangeMessage(action),
      metadata: {
        action,
        previousParentThreadId: args.previousParentThreadId,
        previousParentThreadTitle,
        nextParentThreadId: args.nextParentThreadId,
        nextParentThreadTitle,
      },
    },
  };
}

export function appendThreadOwnershipChangeEvent(
  deps: Pick<AppDeps, "db" | "hub">,
  args: AppendThreadOwnershipChangeEventArgs,
): number | null {
  const eventArgs = buildThreadOwnershipChangeEventArgs(deps.db, args);
  return eventArgs === null ? null : appendThreadEvent(deps, eventArgs);
}

export function appendThreadOwnershipChangeEventInTransaction(
  deps: ThreadEventTransactionDeps,
  args: AppendThreadOwnershipChangeEventArgs,
): number | null {
  const eventArgs = buildThreadOwnershipChangeEventArgs(deps.db, args);
  if (eventArgs === null) {
    return null;
  }

  const sequence = appendThreadEventInTransaction(deps.db, eventArgs);
  deps.hub.notifyThread(args.threadId, ["events-appended"]);
  return sequence;
}

export function getActiveTurnId(
  deps: ThreadEventReadDeps,
  threadId: string,
): string | null {
  return getActiveStoredTurnId(deps.db, threadId);
}

export function isManualCompactionActive(
  deps: ThreadEventReadDeps,
  thread: Pick<Thread, "id" | "status">,
): boolean {
  if (thread.status !== "active") {
    return false;
  }

  const activeTurnId = getActiveStoredTurnId(deps.db, thread.id);
  if (
    activeTurnId !== null &&
    hasOpenTurnContextCompaction(deps.db, {
      threadId: thread.id,
      turnId: activeTurnId,
    })
  ) {
    return true;
  }
  const requestRow = activeTurnId
    ? (getStoredTurnRequestEventForTurn(deps.db, {
        threadId: thread.id,
        turnId: activeTurnId,
      }) ?? getLastStoredTurnRequestEvent(deps.db, thread.id))
    : getLastStoredTurnRequestEvent(deps.db, thread.id);
  if (!requestRow) {
    return false;
  }

  const request = parseStoredTurnRequestEvent(requestRow);
  const startsNewTurn =
    request.target.kind === "new-turn" ||
    (request.target.kind === "auto" && request.target.expectedTurnId === null);
  return startsNewTurn && isStandaloneBuiltinCompactCommand(request.input);
}

export function getLastProviderThreadId(
  deps: ThreadEventReadDeps,
  threadId: string,
): string | null {
  return getLastStoredProviderThreadId(deps.db, threadId);
}

export function getLastExecutionOptions(
  deps: Pick<AppDeps, "db">,
  threadId: string,
): RecordedThreadExecutionOptions | null {
  return getLastTurnExecution(deps, threadId)?.execution ?? null;
}

/** The last turn's execution and request sequence, read in one query. */
export function getLastTurnExecution(
  deps: Pick<AppDeps, "db">,
  threadId: string,
): { execution: RecordedThreadExecutionOptions; sequence: number } | null {
  const row = getLastStoredTurnRequestEvent(deps.db, threadId);
  return row
    ? {
        execution: parseStoredTurnRequestEvent(row).execution,
        sequence: row.sequence,
      }
    : null;
}

/**
 * Whether a turn's model belongs to the agent the thread switched away from after its last turn, while the switch
 * saved another (#3315): the last turn's model or one the old agent lists, and one the new agent doesn't (a list of
 * only ACP's acp-default offers nothing). The switch's saved model runs instead. A switch back to the last turn's
 * agent, or a model both agents offer, keeps the pick. `offers` reads stored catalogs only, never the agent.
 */
export function isPreSwitchModel(
  deps: Pick<AppDeps, "db">,
  args: {
    threadId: string;
    providerId: string;
    model: string | undefined;
    savedModel: string | null | undefined;
    lastTurn: { execution: { model: string }; sequence: number } | null;
    offers: (providerId: string, model: string) => boolean;
  },
): boolean {
  const { model, lastTurn } = args;
  if (
    model === undefined ||
    args.savedModel == null ||
    model === args.savedModel ||
    lastTurn === null ||
    args.offers(args.providerId, model)
  )
    return false;
  const from = firstProviderSwitch(deps, args.threadId, {
    sequence: lastTurn.sequence,
  })?.from;
  return (
    from != null &&
    from !== args.providerId &&
    (model === lastTurn.execution.model || args.offers(from, model))
  );
}

/**
 * Whether the thread moved to another provider after a request's sequence, or after a time in ms (ADR 0211). An
 * unstarted side chat's switch writes a model pick naming both providers instead (#4018).
 */
export function switchedProviderSince(
  deps: Pick<AppDeps, "db">,
  threadId: string,
  since: { sequence: number } | { at: number },
): boolean {
  return firstProviderSwitch(deps, threadId, since) !== undefined;
}

function providerSwitch(threadId: string) {
  return and(
    eq(events.threadId, threadId),
    eq(events.type, "system/operation"),
    sql`json_extract(${events.data}, '$.operation') IN (${THREAD_HARNESS_SWITCH_OPERATION}, ${THREAD_MODEL_SELECTION_OPERATION})`,
    sql`json_extract(${events.data}, '$.metadata.from') IS NOT json_extract(${events.data}, '$.metadata.to')`,
  );
}

/** Before the first Local turn, the switch holds the mode the new agent was checked against (#2365). */
export function initialSwitchPermissionMode(
  deps: Pick<AppDeps, "db">,
  thread: Pick<Thread, "id" | "executionTarget" | "providerId" | "status">,
) {
  if (thread.executionTarget === "cloud") return undefined;
  if (thread.status === "pending") return undefined;
  const row = deps.db
    .select({
      mode: sql`json_extract(${events.data}, '$.metadata.permissionMode')`,
    })
    .from(events)
    .where(
      and(
        providerSwitch(thread.id),
        sql`json_extract(${events.data}, '$.status') = 'completed'`,
        sql`json_type(${events.data}, '$.metadata.from') = 'text'`,
        sql`json_extract(${events.data}, '$.metadata.to') = ${thread.providerId}`,
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(1)
    .get();
  return permissionModeSchema.safeParse(row?.mode).data;
}

function firstProviderSwitch(
  deps: Pick<AppDeps, "db">,
  threadId: string,
  since: { sequence: number } | { at: number },
): { from: string | null } | undefined {
  return deps.db
    .select({
      from: sql<string | null>`json_extract(${events.data}, '$.metadata.from')`,
    })
    .from(events)
    .where(
      and(
        providerSwitch(threadId),
        "sequence" in since
          ? gt(events.sequence, since.sequence)
          : gt(events.createdAt, since.at),
      ),
    )
    .orderBy(events.sequence)
    .limit(1)
    .get();
}
