import { and, eq, gte, lte, max, sql } from "drizzle-orm";
import type {
  ThreadEventItemType,
  ThreadEventScope,
  ThreadEventScopeKind,
  ThreadEventType,
} from "@cloudroom/domain";
import { getThreadEventScopeTurnId } from "@cloudroom/domain";
import type {
  DbConnection,
  DbQueryConnection,
  DbTransaction,
} from "../connection.js";
import type { DbNotifier } from "../notifier.js";
import { createEventId } from "../ids.js";
import {
  events,
  promptHistoryEntries,
  threadDynamicContextFileStates,
  threadSearchSegments,
} from "../schema.js";
import { deriveStoredEventItemFieldsFromSource } from "../stored-event-item-fields.js";
import { forgetBackgroundCount } from "./event-background-and-usage-queries.js";
import { bumpThreadEventRewriteGeneration } from "./event-rewrite-generation.js";
import {
  canEventProduceSearchSegments,
  extractEventSearchSegments,
} from "./event-search-extract.js";
import {
  flushThreadEventCacheUpdates,
  recordThreadEventCacheUpdate,
  refreshThreadEventCacheInTransaction,
  type ThreadEventCacheUpdate,
} from "./event-thread-cache.js";
import { listStoredTurnStartedKeys } from "./event-turn-queries.js";
import {
  MissingStoredTurnStartedError,
  type AcceptedDaemonEvent,
  type AppendDaemonEventInput,
  type AppendDaemonEventsResult,
  type AppendStoredThreadEventArgs,
  type CopyStoredThreadEventsArgs,
  type DeleteThreadEventSuffixArgs,
  type DeleteThreadEventSuffixResult,
  type InsertEventInput,
  type InsertEventsResult,
  type ThreadEventTruncateObserver,
  type ThreadTurnKey,
} from "./event-types.js";
import { createConnectionObserverRegistry } from "./observer-registry.js";
import {
  copyRetainedEventOutputsBatch,
  insertPreparedRetainedEventOutput,
  prepareCompletedEventOutputData,
} from "./retained-event-outputs.js";
import { queryInSqliteVariableBatches } from "./sqlite-batches.js";
import { getCachedStatement } from "./statement-cache.js";
import {
  upsertThreadSearchSegmentsWithVisibilityCache,
  type UpsertThreadSearchSegmentInput,
} from "./thread-search.js";

const INSERT_EVENT_STRICT_SQL = `
  INSERT INTO events
    (id, thread_id, environment_id, scope_kind, turn_id, provider_thread_id, sequence, type, item_id, item_kind, parent_tool_call_id, data, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

const INSERT_EVENT_IGNORE_SQL = `
  INSERT OR IGNORE INTO events
    (id, thread_id, environment_id, scope_kind, turn_id, provider_thread_id, sequence, type, item_id, item_kind, parent_tool_call_id, data, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

const SELECT_THREAD_HIGH_WATER_MARK_SQL =
  "SELECT sequence AS maxSeq FROM events WHERE thread_id = ? ORDER BY sequence DESC LIMIT 1";

const ORPHAN_DROPPABLE_TURN_TYPES = new Set<ThreadEventType>([
  "thread/tokenUsage/updated",
  "thread/contextWindowUsage/updated",
  "provider/unhandled",
]);

const truncateObservers =
  createConnectionObserverRegistry<ThreadEventTruncateObserver>();

export function registerThreadEventTruncateObserver(
  db: DbConnection,
  observer: ThreadEventTruncateObserver,
): () => void {
  return truncateObservers.register(db, observer);
}

export function deleteThreadEventSuffixInTransaction(
  db: DbTransaction,
  args: DeleteThreadEventSuffixArgs,
): DeleteThreadEventSuffixResult {
  db.delete(promptHistoryEntries)
    .where(
      and(
        eq(promptHistoryEntries.threadId, args.threadId),
        gte(promptHistoryEntries.requestSequence, args.cutoffSequence),
        lte(promptHistoryEntries.requestSequence, args.oldMaxSequence),
      ),
    )
    .run();

  db.delete(threadSearchSegments)
    .where(
      and(
        eq(threadSearchSegments.threadId, args.threadId),
        gte(threadSearchSegments.sourceSeq, args.cutoffSequence),
        lte(threadSearchSegments.sourceSeq, args.oldMaxSequence),
      ),
    )
    .run();

  db.delete(threadDynamicContextFileStates)
    .where(eq(threadDynamicContextFileStates.threadId, args.threadId))
    .run();

  const res = db
    .delete(events)
    .where(
      and(
        eq(events.threadId, args.threadId),
        gte(events.sequence, args.cutoffSequence),
        lte(events.sequence, args.oldMaxSequence),
      ),
    )
    .run();

  if (res.changes > 0) {
    bumpThreadEventRewriteGeneration(args.threadId);
    refreshThreadEventCacheInTransaction(db, args.threadId);
    const keepThrough = Math.max(0, args.cutoffSequence - 1);
    truncateObservers.notifyAfterCommit(db, (observer) => {
      observer(args.threadId, keepThrough);
    });
  }

  return { deletedEventCount: res.changes };
}

export function getHighWaterMarks(
  db: DbQueryConnection,
  threadIds?: string[],
): Record<string, number> {
  const marks: Record<string, number> = {};

  if (threadIds && threadIds.length > 0) {
    const stmt = getCachedStatement<[string], { maxSeq: number }>(
      db,
      SELECT_THREAD_HIGH_WATER_MARK_SQL,
    );
    const seen = new Set<string>();
    for (const threadId of threadIds) {
      if (seen.has(threadId)) {
        continue;
      }
      seen.add(threadId);
      const row = stmt.get(threadId);
      if (row !== undefined) {
        marks[threadId] = row.maxSeq;
      }
    }
    return marks;
  }

  const allRows = db
    .select({
      threadId: events.threadId,
      maxSeq: max(events.sequence),
    })
    .from(events)
    .groupBy(events.threadId)
    .all();

  for (const row of allRows) {
    if (row.maxSeq != null) {
      marks[row.threadId] = row.maxSeq;
    }
  }
  return marks;
}

interface PendingPipelineEvent {
  createdAt: number;
  data: string;
  environmentId: string | null;
  eventId?: string;
  inputIndex: number;
  itemId: string | null;
  itemKind: ThreadEventItemType | null;
  parentToolCallId: string | null;
  parsedData?: unknown;
  providerThreadId: string | null;
  scope?: ThreadEventScope;
  scopeKind: ThreadEventScopeKind;
  sequence?: number;
  sourceEventIdForSidecar?: string;
  threadId: string;
  turnId: string | null;
  type: ThreadEventType;
  validateSearchEnvelope?: boolean;
}

interface EventPipelineBatchOptions {
  batchNow: number;
  conflict: "error" | "ignore";
  indexSearch: boolean;
  items: readonly PendingPipelineEvent[];
  sequenceMode: "auto" | "explicit";
}

interface EventPipelineBatchResult {
  inserted: {
    eventId: string;
    inputIndex: number;
    sequence: number;
    threadId: string;
    type: ThreadEventType;
  }[];
}

/**
 * Unified event write pipeline shared by every insert/append/copy path.
 * This is the sole caller of `getHighWaterMarks` in `data/`.
 */
function writeEventBatchInTransaction(
  db: DbQueryConnection,
  options: EventPipelineBatchOptions,
): EventPipelineBatchResult {
  if (options.items.length === 0) {
    return { inserted: [] };
  }

  const uniqueThreadIds: string[] = [];
  const seenThreadIds = new Set<string>();
  for (const item of options.items) {
    if (!seenThreadIds.has(item.threadId)) {
      seenThreadIds.add(item.threadId);
      uniqueThreadIds.push(item.threadId);
    }
  }
  const initialHighWaterMarks = getHighWaterMarks(db, uniqueThreadIds);
  const nextSequenceByThread = new Map<string, number>();
  for (const threadId of uniqueThreadIds) {
    nextSequenceByThread.set(
      threadId,
      (initialHighWaterMarks[threadId] ?? 0) + 1,
    );
  }

  const insertStmt = getCachedStatement<
    [
      string,
      string,
      string | null,
      string,
      string | null,
      string | null,
      number,
      string,
      string | null,
      string | null,
      string | null,
      string,
      number,
    ]
  >(
    db,
    options.conflict === "ignore"
      ? INSERT_EVENT_IGNORE_SQL
      : INSERT_EVENT_STRICT_SQL,
  );

  const inserted: EventPipelineBatchResult["inserted"] = [];
  const cacheUpdates = new Map<string, ThreadEventCacheUpdate>();
  const pendingSearchSegments: UpsertThreadSearchSegmentInput[] = [];
  const searchVisibilityCache = new Map<string, boolean>();
  const SEARCH_SEGMENT_FLUSH_CHUNK_SIZE = 256;
  const sidecarCopyPairs: { sourceEventId: string; targetEventId: string }[] =
    [];

  const isExplicitSequence = options.sequenceMode === "explicit";
  const isErrorOnConflict = options.conflict === "error";
  const shouldIndexSearch = options.indexSearch;
  let lastThreadId = "";
  let lastNextSeq = 0;
  let lastInitialHwm: number | undefined;
  let lastCacheEntry: ThreadEventCacheUpdate | undefined;

  for (const item of options.items) {
    const threadId = item.threadId;
    if (threadId !== lastThreadId) {
      if (lastThreadId !== "" && !isExplicitSequence) {
        nextSequenceByThread.set(lastThreadId, lastNextSeq);
      }
      lastThreadId = threadId;
      lastNextSeq = nextSequenceByThread.get(threadId)!;
      lastInitialHwm = initialHighWaterMarks[threadId];
      lastCacheEntry = cacheUpdates.get(threadId);
    }

    const sequence = isExplicitSequence ? item.sequence! : lastNextSeq;
    const eventId = item.eventId ?? createEventId();
    const preparedOutput =
      item.type === "item/completed"
        ? prepareCompletedEventOutputData({
            createdAt: item.createdAt,
            data: item.data,
            itemKind: item.itemKind,
            type: item.type,
          })
        : null;

    const runResult = insertStmt.run(
      eventId,
      threadId,
      item.environmentId,
      item.scopeKind,
      item.turnId,
      item.providerThreadId,
      sequence,
      item.type,
      item.itemId,
      item.itemKind,
      item.parentToolCallId,
      preparedOutput ? preparedOutput.data : item.data,
      item.createdAt,
    );

    if (runResult.changes === 0) {
      if (isErrorOnConflict) {
        throw new Error("Expected copied event row to be inserted");
      }
      continue;
    }

    if (item.itemKind === "backgroundTask") forgetBackgroundCount(db, threadId);

    if (preparedOutput?.retainedOutput) {
      insertPreparedRetainedEventOutput(db, {
        eventId,
        output: preparedOutput.retainedOutput,
      });
    }

    if (item.sourceEventIdForSidecar !== undefined) {
      sidecarCopyPairs.push({
        sourceEventId: item.sourceEventIdForSidecar,
        targetEventId: eventId,
      });
    }

    const isOutOfOrder =
      isExplicitSequence &&
      lastInitialHwm !== undefined &&
      sequence <= lastInitialHwm;
    if (isOutOfOrder) {
      bumpThreadEventRewriteGeneration(threadId);
    }

    if (item.type === "client/turn/requested") {
      recordThreadEventCacheUpdate(cacheUpdates, {
        threadId,
        createdAt: item.createdAt,
        sequence,
        type: item.type,
        data: item.parsedData ?? item.data,
        outOfOrder: isOutOfOrder,
      });
      lastCacheEntry = cacheUpdates.get(threadId);
    } else if (lastCacheEntry === undefined) {
      lastCacheEntry = { maxCreatedAt: item.createdAt };
      cacheUpdates.set(threadId, lastCacheEntry);
    } else if (item.createdAt > lastCacheEntry.maxCreatedAt) {
      lastCacheEntry.maxCreatedAt = item.createdAt;
    }

    if (
      shouldIndexSearch &&
      canEventProduceSearchSegments(item.type, item.itemKind)
    ) {
      const segments = extractEventSearchSegments({
        data: item.parsedData ?? item.data,
        itemKind: item.itemKind,
        providerThreadId: item.providerThreadId,
        scope: item.scope,
        sequence,
        threadId,
        type: item.type,
        validateEnvelope: item.validateSearchEnvelope,
      });
      for (const segment of segments) {
        pendingSearchSegments.push(segment);
      }
      if (pendingSearchSegments.length >= SEARCH_SEGMENT_FLUSH_CHUNK_SIZE) {
        upsertThreadSearchSegmentsWithVisibilityCache(
          db,
          { segments: pendingSearchSegments, updatedAt: options.batchNow },
          searchVisibilityCache,
        );
        pendingSearchSegments.length = 0;
      }
    }

    inserted.push({
      eventId,
      inputIndex: item.inputIndex,
      sequence,
      threadId,
      type: item.type,
    });

    if (!isExplicitSequence) {
      lastNextSeq = sequence + 1;
    }
  }

  if (sidecarCopyPairs.length > 0) {
    copyRetainedEventOutputsBatch(db, sidecarCopyPairs, options.batchNow);
  }
  if (pendingSearchSegments.length > 0) {
    upsertThreadSearchSegmentsWithVisibilityCache(
      db,
      { segments: pendingSearchSegments, updatedAt: options.batchNow },
      searchVisibilityCache,
    );
  }
  flushThreadEventCacheUpdates(db, cacheUpdates);

  return { inserted };
}

export function insertEvents(
  db: DbConnection,
  notifier: DbNotifier,
  eventInputs: InsertEventInput[],
): InsertEventsResult {
  if (eventInputs.length === 0) {
    return { insertedCount: 0, insertedInputIndexes: [] };
  }

  const batchNow = Date.now();
  const pipelineItems: PendingPipelineEvent[] = eventInputs.map(
    (input, index) => ({
      createdAt: input.createdAt ?? Date.now(),
      data: input.data,
      environmentId: input.environmentId ?? null,
      inputIndex: index,
      itemId: input.itemId,
      itemKind: input.itemKind,
      parentToolCallId: input.parentToolCallId,
      providerThreadId: input.providerThreadId ?? null,
      scope: input.scope,
      scopeKind: input.scope.kind,
      sequence: input.sequence,
      threadId: input.threadId,
      turnId: getThreadEventScopeTurnId(input.scope) ?? null,
      type: input.type,
    }),
  );

  const { inserted } = db.transaction(
    (tx) =>
      writeEventBatchInTransaction(tx, {
        batchNow,
        conflict: "ignore",
        indexSearch: false,
        items: pipelineItems,
        sequenceMode: "explicit",
      }),
    { behavior: "immediate" },
  );

  const typesByThread = new Map<string, Set<ThreadEventType>>();
  for (const row of inserted) {
    let bucket = typesByThread.get(row.threadId);
    if (!bucket) {
      bucket = new Set();
      typesByThread.set(row.threadId, bucket);
    }
    bucket.add(row.type);
  }

  for (const [threadId, typeSet] of typesByThread) {
    notifier.notifyThread(threadId, ["events-appended"], {
      eventTypes: [...typeSet],
    });
  }

  return {
    insertedCount: inserted.length,
    insertedInputIndexes: inserted.map((row) => row.inputIndex),
  };
}

interface ItemLifecycleKey {
  itemId: string;
  threadId: string;
}

interface ItemLifecycleStateRow extends ItemLifecycleKey {
  type: "item/started" | "item/completed" | "item/backgroundTask/completed";
}

function isTerminalItemType(type: ThreadEventType): boolean {
  return type === "item/completed" || type === "item/backgroundTask/completed";
}

function makeTurnKey(threadId: string, turnId: string): string {
  return `${threadId}\0${turnId}`;
}

function makeItemKey(threadId: string, itemId: string): string {
  return `${threadId}\0${itemId}`;
}

function loadLatestItemLifecycleStates(
  db: DbQueryConnection,
  keys: readonly ItemLifecycleKey[],
): ItemLifecycleStateRow[] {
  return queryInSqliteVariableBatches({
    values: keys,
    dedupeKey: (entry) => makeItemKey(entry.threadId, entry.itemId),
    fixedVariableCount: 0,
    variableCountPerValue: 2,
    queryBatch: (batch) => {
      const valueTuples = sql.join(
        batch.map((entry) => sql`(${entry.threadId}, ${entry.itemId})`),
        sql`, `,
      );
      return db.all<ItemLifecycleStateRow>(sql`
        WITH requested_item(thread_id, item_id) AS (
          VALUES ${valueTuples}
        )
        SELECT
          lifecycle.thread_id AS threadId,
          lifecycle.item_id AS itemId,
          lifecycle.type AS type
        FROM requested_item requested
        JOIN ${events} AS lifecycle
          INDEXED BY events_item_lifecycle_thread_item_sequence_idx
          ON lifecycle.thread_id = requested.thread_id
          AND lifecycle.item_id = requested.item_id
        WHERE lifecycle.type IN (
          'item/started',
          'item/completed',
          'item/backgroundTask/completed'
        )
          AND lifecycle.sequence = (
            SELECT MAX(candidate.sequence)
            FROM ${events} AS candidate
              INDEXED BY events_item_lifecycle_thread_item_sequence_idx
            WHERE candidate.thread_id = requested.thread_id
              AND candidate.item_id = requested.item_id
              AND candidate.type IN (
                'item/started',
                'item/completed',
                'item/backgroundTask/completed'
              )
          )
      `);
    },
  });
}

export function appendDaemonEventsInTransaction(
  db: DbTransaction,
  eventInputs: readonly AppendDaemonEventInput[],
  mayResettle?: (input: AppendDaemonEventInput & { itemId: string }) => boolean,
): AppendDaemonEventsResult {
  if (eventInputs.length === 0) {
    return {
      acceptedEvents: [],
      insertedInputIndexes: [],
      skippedTurnUnstartedInputIndexes: [],
    };
  }

  const turnLookupKeys: ThreadTurnKey[] = [];
  const seenTurnLookupKeys = new Set<string>();
  const terminalItemKeys: ItemLifecycleKey[] = [];
  let prevLookupThreadId = "";
  let prevLookupTurnId: string | undefined;

  for (const input of eventInputs) {
    const turnId = getThreadEventScopeTurnId(input.scope);
    if (turnId !== undefined) {
      if (
        input.threadId !== prevLookupThreadId ||
        turnId !== prevLookupTurnId
      ) {
        prevLookupThreadId = input.threadId;
        prevLookupTurnId = turnId;
        const keyStr = makeTurnKey(input.threadId, turnId);
        if (!seenTurnLookupKeys.has(keyStr)) {
          seenTurnLookupKeys.add(keyStr);
          turnLookupKeys.push({ threadId: input.threadId, turnId });
        }
      }
    }
    if (input.itemId !== null && isTerminalItemType(input.type)) {
      terminalItemKeys.push({ threadId: input.threadId, itemId: input.itemId });
    }
  }

  const startedTurnKeys = new Set(
    listStoredTurnStartedKeys(db, { keys: turnLookupKeys }).map((row) =>
      makeTurnKey(row.threadId, row.turnId),
    ),
  );

  const settledItemKeys = new Set<string>();
  if (terminalItemKeys.length > 0) {
    for (const row of loadLatestItemLifecycleStates(db, terminalItemKeys)) {
      if (isTerminalItemType(row.type)) {
        settledItemKeys.add(makeItemKey(row.threadId, row.itemId));
      }
    }
    if (mayResettle) {
      for (const input of eventInputs) {
        if (
          input.itemId !== null &&
          isTerminalItemType(input.type) &&
          mayResettle({ ...input, itemId: input.itemId })
        ) {
          settledItemKeys.delete(makeItemKey(input.threadId, input.itemId));
        }
      }
    }
  }

  const batchNow = Date.now();
  const skippedTurnUnstartedInputIndexes: number[] = [];
  const acceptedItems: PendingPipelineEvent[] = [];
  let lastVerifiedStartedThreadId = "";
  let lastVerifiedStartedTurnId: string | undefined;

  for (let index = 0; index < eventInputs.length; index += 1) {
    const input = eventInputs[index]!;
    const turnId = getThreadEventScopeTurnId(input.scope);

    if (turnId !== undefined) {
      if (input.type === "turn/started") {
        const turnKey = makeTurnKey(input.threadId, turnId);
        if (startedTurnKeys.has(turnKey)) {
          continue;
        }
      } else if (
        input.threadId !== lastVerifiedStartedThreadId ||
        turnId !== lastVerifiedStartedTurnId
      ) {
        const turnKey = makeTurnKey(input.threadId, turnId);
        if (!startedTurnKeys.has(turnKey)) {
          if (ORPHAN_DROPPABLE_TURN_TYPES.has(input.type)) {
            skippedTurnUnstartedInputIndexes.push(index);
            continue;
          }
          throw new MissingStoredTurnStartedError({
            eventType: input.type,
            scopeKind: input.scope.kind,
            threadId: input.threadId,
            turnId,
          });
        }
        lastVerifiedStartedThreadId = input.threadId;
        lastVerifiedStartedTurnId = turnId;
      }
    }

    if (input.itemId !== null) {
      if (input.type === "item/started") {
        if (settledItemKeys.size > 0) {
          settledItemKeys.delete(makeItemKey(input.threadId, input.itemId));
        }
      } else if (isTerminalItemType(input.type)) {
        const itemKey = makeItemKey(input.threadId, input.itemId);
        if (settledItemKeys.has(itemKey)) {
          continue;
        }
        settledItemKeys.add(itemKey);
      }
    }

    if (input.type === "turn/started" && turnId !== undefined) {
      startedTurnKeys.add(makeTurnKey(input.threadId, turnId));
      lastVerifiedStartedThreadId = input.threadId;
      lastVerifiedStartedTurnId = turnId;
    }

    acceptedItems.push({
      createdAt: batchNow,
      data: input.data,
      environmentId: input.environmentId,
      inputIndex: index,
      itemId: input.itemId,
      itemKind: input.itemKind,
      parentToolCallId: input.parentToolCallId,
      providerThreadId: input.providerThreadId,
      scope: input.scope,
      scopeKind: input.scope.kind,
      threadId: input.threadId,
      turnId: turnId ?? null,
      type: input.type,
      validateSearchEnvelope: true,
    });
  }

  const { inserted } = writeEventBatchInTransaction(db, {
    batchNow,
    conflict: "error",
    indexSearch: true,
    items: acceptedItems,
    sequenceMode: "auto",
  });

  const acceptedEvents: AcceptedDaemonEvent[] = [];
  const insertedInputIndexes: number[] = [];
  for (const row of inserted) {
    acceptedEvents.push({ sequence: row.sequence, threadId: row.threadId });
    insertedInputIndexes.push(row.inputIndex);
  }

  return {
    acceptedEvents,
    insertedInputIndexes,
    skippedTurnUnstartedInputIndexes,
  };
}

export function copyStoredThreadEventsInTransaction(
  db: DbTransaction,
  args: CopyStoredThreadEventsArgs,
): number {
  if (args.rows.length === 0) {
    return 0;
  }

  const batchNow = Date.now();
  const pipelineItems: PendingPipelineEvent[] = args.rows.map((row, index) => ({
    createdAt: row.createdAt,
    data: row.data,
    environmentId: args.targetEnvironmentId,
    inputIndex: index,
    itemId: row.itemId,
    itemKind: row.itemKind,
    parentToolCallId: row.parentToolCallId,
    providerThreadId: row.providerThreadId,
    scope:
      row.turnId === null
        ? { kind: "thread" }
        : { kind: "turn", turnId: row.turnId },
    scopeKind: row.scopeKind,
    sourceEventIdForSidecar: row.id,
    threadId: args.targetThreadId,
    turnId: row.turnId,
    type: row.type,
    validateSearchEnvelope: true,
  }));

  writeEventBatchInTransaction(db, {
    batchNow,
    conflict: "error",
    indexSearch: true,
    items: pipelineItems,
    sequenceMode: "auto",
  });

  return args.rows.length;
}

export function appendStoredThreadEventsInTransaction(
  db: DbTransaction,
  eventArgs: readonly AppendStoredThreadEventArgs[],
): number[] {
  if (eventArgs.length === 0) {
    return [];
  }

  const batchNow = Date.now();
  const pipelineItems: PendingPipelineEvent[] = eventArgs.map((args, index) => {
    const itemFields = deriveStoredEventItemFieldsFromSource({
      type: args.type,
      item: "item" in args.data ? args.data.item : undefined,
      itemId: "itemId" in args.data ? args.data.itemId : undefined,
      parentToolCallId:
        "parentToolCallId" in args.data
          ? args.data.parentToolCallId
          : undefined,
    });
    return {
      createdAt: args.createdAt ?? batchNow,
      data: JSON.stringify(args.data),
      environmentId: args.environmentId ?? null,
      eventId: args.eventId,
      inputIndex: index,
      itemId: itemFields.itemId,
      itemKind: itemFields.itemKind,
      parentToolCallId: itemFields.parentToolCallId,
      parsedData: args.data,
      providerThreadId: args.providerThreadId ?? null,
      scope: args.scope,
      scopeKind: args.scope.kind,
      threadId: args.threadId,
      turnId: getThreadEventScopeTurnId(args.scope) ?? null,
      type: args.type,
      validateSearchEnvelope: false,
    };
  });

  const { inserted } = writeEventBatchInTransaction(db, {
    batchNow,
    conflict: "error",
    indexSearch: true,
    items: pipelineItems,
    sequenceMode: "auto",
  });

  return inserted.map((row) => row.sequence);
}

export function appendStoredThreadEventInTransaction<
  TType extends ThreadEventType,
>(db: DbTransaction, args: AppendStoredThreadEventArgs<TType>): number;
export function appendStoredThreadEventInTransaction(
  db: DbTransaction,
  args: AppendStoredThreadEventArgs,
): number {
  const [sequence] = appendStoredThreadEventsInTransaction(db, [args]);
  if (sequence === undefined) {
    throw new Error("Expected one appended thread event sequence");
  }
  return sequence;
}

export function appendStoredThreadEvent<TType extends ThreadEventType>(
  db: DbConnection,
  notifier: DbNotifier,
  args: AppendStoredThreadEventArgs<TType>,
): number;
export function appendStoredThreadEvent(
  db: DbConnection,
  notifier: DbNotifier,
  args: AppendStoredThreadEventArgs,
): number {
  const sequence = db.transaction(
    (tx) => appendStoredThreadEventInTransaction(tx, args),
    { behavior: "immediate" },
  );
  notifier.notifyThread(args.threadId, ["events-appended"], {
    eventTypes: [args.type],
  });
  return sequence;
}
