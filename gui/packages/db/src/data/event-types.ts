import { isNull, sql, type SQL } from "drizzle-orm";
import type {
  ClientTurnRequestId,
  StoredThreadEventDataForType,
  ThreadEventItemType,
  ThreadEventScope,
  ThreadEventScopeKind,
  ThreadEventType,
} from "@cloudroom/domain";
import { threadEventTypeValues } from "@cloudroom/domain";
import { COMPLETED_EVENT_OUTPUT_TRUNCATION_THRESHOLD_CHARS } from "../retained-event-output.js";
import { events } from "../schema.js";
import { truncatedEventDataColumn } from "./event-output-truncation.js";

export const ITEM_EVENT_TYPES = threadEventTypeValues.filter((t) =>
  t.startsWith("item/"),
);

export const storedEventRowFields = {
  id: events.id,
  threadId: events.threadId,
  sequence: events.sequence,
  type: events.type,
  scopeKind: events.scopeKind,
  turnId: events.turnId,
  itemId: events.itemId,
  itemKind: events.itemKind,
  parentToolCallId: events.parentToolCallId,
  providerThreadId: events.providerThreadId,
  data: events.data,
  createdAt: events.createdAt,
};

export type StoredEventRow = Pick<
  typeof events.$inferSelect,
  keyof typeof storedEventRowFields
>;

export type InlineOutputCharLimit = number | null;

function eventDataProjection(limit: InlineOutputCharLimit) {
  return limit === null ? events.data : truncatedEventDataColumn(limit);
}

export function storedEventRowFieldsWithInlineOutputLimit(
  maxInlineOutputChars: InlineOutputCharLimit,
) {
  return maxInlineOutputChars === null
    ? storedEventRowFields
    : {
        ...storedEventRowFields,
        data: truncatedEventDataColumn(maxInlineOutputChars),
      };
}

export function storedEventRowSqlFields(
  maxInlineOutputChars: InlineOutputCharLimit,
) {
  const dataExpr = eventDataProjection(maxInlineOutputChars);
  return {
    id: sql<string>`${events.id}`,
    threadId: sql<string>`${events.threadId}`,
    sequence: sql<number>`${events.sequence}`,
    type: sql<StoredEventRow["type"]>`${events.type}`,
    scopeKind: sql<StoredEventRow["scopeKind"]>`${events.scopeKind}`,
    turnId: sql<string | null>`${events.turnId}`,
    itemId: sql<string | null>`${events.itemId}`,
    itemKind: sql<StoredEventRow["itemKind"]>`${events.itemKind}`,
    parentToolCallId: sql<string | null>`${events.parentToolCallId}`,
    providerThreadId: sql<string | null>`${events.providerThreadId}`,
    data: sql<string>`${dataExpr}`,
    createdAt: sql<number>`${events.createdAt}`,
  };
}

export function storedEventRowSqlSelect(
  dataColumn: SQL | typeof events.data,
): SQL {
  return sql`
    ${events.id} AS id,
    ${events.threadId} AS threadId,
    ${events.sequence} AS sequence,
    ${events.type} AS type,
    ${events.scopeKind} AS scopeKind,
    ${events.turnId} AS turnId,
    ${events.itemId} AS itemId,
    ${events.itemKind} AS itemKind,
    ${events.parentToolCallId} AS parentToolCallId,
    ${events.providerThreadId} AS providerThreadId,
    ${dataColumn} AS data,
    ${events.createdAt} AS createdAt
  `;
}

export const isRootTurnStartedEventData = isNull(events.parentToolCallId);

export const isNotNestedTurnUsageEvent = sql`NOT EXISTS (
  SELECT 1 FROM events AS nt
  WHERE nt.thread_id = ${events.threadId}
    AND nt.turn_id = ${events.turnId}
    AND nt.type = 'turn/started'
    AND nt.parent_tool_call_id IS NOT NULL
)`;

export const isContextCompaction = sql`(${events.type} = 'thread/compacted' OR (${events.type} = 'item/completed' AND ${events.itemKind} = 'contextCompaction'))`;

function buildUnsupersededProgressSql(beforeSequence?: number): SQL {
  const upperBound =
    beforeSequence === undefined
      ? sql``
      : sql` AND newer_task_state.sequence < ${beforeSequence}`;
  return sql`NOT (
    ${events.type} = 'item/backgroundTask/progress'
    AND EXISTS (
      SELECT 1 FROM events AS newer_task_state
      WHERE newer_task_state.thread_id = ${events.threadId}
        AND newer_task_state.item_kind = 'backgroundTask'
        AND newer_task_state.item_id = ${events.itemId}
        AND newer_task_state.type IN ('item/backgroundTask/progress', 'item/backgroundTask/completed')
        AND newer_task_state.sequence > ${events.sequence}${upperBound}
    )
  )`;
}

export const isNotSupersededBackgroundTaskProgress =
  buildUnsupersededProgressSql();

export function isNotSupersededBackgroundTaskProgressBefore(
  beforeSequence: number | undefined,
): SQL {
  return beforeSequence === undefined
    ? isNotSupersededBackgroundTaskProgress
    : buildUnsupersededProgressSql(beforeSequence);
}

const MODEL_FALLBACK_PREDICATE = sql`COALESCE((
  json_extract(${events.data}, '$.rawEvent.method') = 'sdk/message'
  AND json_extract(${events.data}, '$.rawEvent.params.message.subtype') IN ('model_fallback', 'model_refusal_fallback')
  AND json_type(${events.data}, '$.rawEvent.params.message.original_model') = 'text'
  AND length(json_extract(${events.data}, '$.rawEvent.params.message.original_model')) > 0
  AND json_type(${events.data}, '$.rawEvent.params.message.fallback_model') = 'text'
  AND length(json_extract(${events.data}, '$.rawEvent.params.message.fallback_model')) > 0
), 0)`;

const LEGACY_IMAGE_GEN_PREDICATE = sql`CASE
  WHEN instr(${events.data}, '"imageGeneration"') = 0 THEN 0
  WHEN json_valid(${events.data}) THEN
    json_extract(${events.data}, '$.rawType') = 'item/completed'
    AND json_extract(${events.data}, '$.rawEvent.method') = 'item/completed'
    AND json_extract(${events.data}, '$.rawEvent.params.item.type') = 'imageGeneration'
    AND (
      json_type(${events.data}, '$.rawEvent.params.item.truncation.result') = 'object'
      OR json_type(${events.data}, '$.rawEvent.params.item.result') IS NULL
      OR json_type(${events.data}, '$.rawEvent.params.item.result') = 'null'
      OR (
        json_type(${events.data}, '$.rawEvent.params.item.result') = 'text'
        AND length(json_extract(${events.data}, '$.rawEvent.params.item.result')) <= ${COMPLETED_EVENT_OUTPUT_TRUNCATION_THRESHOLD_CHARS}
      )
    )
  ELSE 0
END`;

export const isNotDiagnosticEvent = sql`(
  ${events.type} <> 'provider.env-resolved'
  AND (
    ${events.type} <> 'provider/unhandled'
    OR ${MODEL_FALLBACK_PREDICATE}
    OR ${LEGACY_IMAGE_GEN_PREDICATE}
  )
)`;

export interface InsertEventInput {
  threadId: string;
  environmentId?: string | null;
  scope: ThreadEventScope;
  providerThreadId?: string | null;
  sequence: number;
  type: ThreadEventType;
  itemId: string | null;
  itemKind: ThreadEventItemType | null;
  parentToolCallId: string | null;
  createdAt?: number;
  data: string;
}

export interface InsertEventsResult {
  insertedCount: number;
  insertedInputIndexes: number[];
}

export interface AppendDaemonEventInput {
  data: string;
  environmentId: string | null;
  itemId: string | null;
  itemKind: ThreadEventItemType | null;
  parentToolCallId: string | null;
  providerThreadId: string | null;
  scope: ThreadEventScope;
  threadId: string;
  type: ThreadEventType;
}

export interface AcceptedDaemonEvent {
  sequence: number;
  threadId: string;
}

export interface AppendDaemonEventsResult {
  acceptedEvents: AcceptedDaemonEvent[];
  insertedInputIndexes: number[];
  skippedTurnUnstartedInputIndexes: number[];
}

export interface MissingStoredTurnStartedDetails {
  eventType: ThreadEventType;
  scopeKind: ThreadEventScopeKind;
  threadId: string;
  turnId: string;
}

export class MissingStoredTurnStartedError extends Error {
  readonly details: MissingStoredTurnStartedDetails;

  constructor(details: MissingStoredTurnStartedDetails) {
    super(
      `Cannot append ${details.eventType} for turn ${details.turnId} before turn/started is stored`,
    );
    this.name = "MissingStoredTurnStartedError";
    this.details = details;
  }
}

export type AppendStoredThreadEventArgs<
  TType extends ThreadEventType = ThreadEventType,
> = {
  [K in TType]: {
    data: StoredThreadEventDataForType<K>;
    createdAt?: number;
    environmentId?: string | null;
    eventId?: string;
    providerThreadId?: string | null;
    scope: ThreadEventScope;
    threadId: string;
    type: K;
  };
}[TType];

export interface StoredTurnRequestEventRow {
  data: string;
  sequence: number;
  threadId: string;
  type: ThreadEventType;
}

export interface DeleteThreadEventSuffixArgs {
  cutoffSequence: number;
  oldMaxSequence: number;
  threadId: string;
}

export interface DeleteThreadEventSuffixResult {
  deletedEventCount: number;
}

export type ThreadEventTruncateObserver = (
  threadId: string,
  keepThroughSequence: number,
) => void;

export interface ListThreadIdsWithLatestHostDaemonRestartInterruptionArgs {
  threadIds: readonly string[];
}

export interface ListThreadTurnInterruptionEventStatesArgs {
  threadIds: readonly string[];
}

export interface ThreadTurnInterruptionEventState {
  activeTurnId: string | null;
  latestProviderThreadId: string | null;
  threadId: string;
}

export interface CopyStoredThreadEventsArgs {
  rows: readonly StoredEventRow[];
  targetEnvironmentId: string | null;
  targetThreadId: string;
}

export interface ListEventsOptions {
  threadId: string;
  afterSequence?: number;
  limit?: number;
}

export interface ListStoredEventRowsArgs {
  afterSequence?: number;
  beforeSequence?: number;
  excludeSequences?: ReadonlySet<number>;
  limit?: number;
  order?: "asc" | "desc";
  threadId: string;
  types?: readonly ThreadEventType[];
  itemKinds?: readonly ThreadEventItemType[];
}

export interface FindStoredEventRowArgs {
  afterSequence?: number;
  threadId: string;
  type: ThreadEventType;
}

export interface ListStoredEventRowsByParentToolCallIdsArgs {
  excludeDiagnosticEvents?: boolean;
  beforeSequence?: number;
  excludedTypes?: readonly ThreadEventType[];
  maxInlineOutputChars: InlineOutputCharLimit;
  parentToolCallIds: readonly string[];
  sequenceStart?: number;
  threadId: string;
}

export interface ListLatestThreadStateEventRowsByThreadIdsArgs {
  threadIds: readonly string[];
  kind: string;
}

export interface ListOpenTurnInputAcceptedRowsByThreadIdsArgs {
  threadIds: readonly string[];
}

export interface ThreadClientTurnRequestKey {
  requestId: ClientTurnRequestId;
  threadId: string;
}

export interface ListStoredClientTurnRequestRowsByKeysArgs {
  keys: readonly ThreadClientTurnRequestKey[];
}

export interface ListStoredToolCallRowsByItemIdsArgs {
  itemIds: readonly string[];
  maxInlineOutputChars: InlineOutputCharLimit;
  threadId: string;
}

export interface ListStoredTurnInputAcceptedRowsByClientRequestIdsArgs {
  afterSequence: number;
  clientRequestIds: readonly ClientTurnRequestId[];
  threadId: string;
}

export interface ListStoredTurnRejectedRowsByClientRequestIdsArgs {
  afterSequence: number;
  clientRequestIds: readonly ClientTurnRequestId[];
  threadId: string;
}

export interface ListStoredClientTurnRequestIdsInRangeArgs {
  seqEnd: number;
  seqStart: number;
  threadId: string;
}

export interface GetStoredTurnRequestEventForTurnArgs {
  threadId: string;
  turnId: string;
}

export interface FindLastRootStoredTurnStartedArgs {
  atOrBeforeSequence?: number;
  threadId: string;
}

export interface StoredTurnStartedKey {
  sequence: number;
  turnId: string;
}

export interface CompletedRootStoredTurn {
  completedSequence: number;
  startedSequence: number;
  turnId: string;
}

export interface GetLatestThreadInterruptedReasonArgs {
  threadId: string;
}

export interface ListStoredTurnStartedRowsByTurnIdsUpToSequenceArgs {
  sequenceCutoff: number;
  threadId: string;
  turnIds: readonly string[];
}

export interface ListStoredTurnCompletedRowsByTurnIdsArgs {
  threadId: string;
  turnIds: readonly string[];
}

export interface HasStoredTurnStartedArgs {
  threadId: string;
  turnId: string;
}

export interface ThreadTurnKey {
  threadId: string;
  turnId: string;
}

export interface ListStoredTurnKeysArgs {
  keys: readonly ThreadTurnKey[];
}

export interface ListStoredConversationOutlineEventRowsArgs {
  sequenceStart: number;
  threadId: string;
}

export interface GetLatestStoredConversationOutlineSequenceArgs {
  threadId: string;
}

export interface ListStoredTimelineWindowEventRowsArgs {
  excludeDiagnosticEvents?: boolean;
  beforeSequence?: number;
  excludedTypes?: readonly ThreadEventType[];
  maxInlineOutputChars: InlineOutputCharLimit;
  sequenceStart: number;
  threadId: string;
}

export interface FindStoredTimelineWindowByteBudgetFloorArgs
  extends ListStoredTimelineWindowEventRowsArgs {
  maxDataBytes: number;
}

export type StoredTimelineWindowByteBudgetFloor =
  | { eventDataBytes: number; kind: "fits" }
  | { eventDataBytes: number; kind: "floor"; sequenceStart: number }
  | {
      createdAt: number;
      eventDataBytes: number;
      hasOlderRows: boolean;
      kind: "single-event-too-large";
      sequenceStart: number;
      turnId: string | null;
    };

export interface ListContextWindowUsageRowsArgs {
  sequenceStart: number;
  threadId: string;
}

export interface GetLatestCompletedThreadContextClearSequenceArgs {
  atOrBeforeSequence?: number;
  threadId: string;
}

export interface GetLatestThreadOutputEventRowArgs {
  threadId: string;
  turnId?: string;
  includeEmpty?: boolean;
}

export interface GetLatestThreadSystemErrorEventRowArgs {
  threadId: string;
  turnId?: string;
  includeProviderErrors?: boolean;
}

export interface GetLatestThreadSequenceArgs {
  threadId: string;
}

export interface PruneThreadEventsBeforeSequenceArgs {
  sequenceCutoff: number;
  threadId: string;
  types: readonly ThreadEventType[];
}

export interface PruneContextWindowUsageEventsBeforeSequenceArgs {
  sequenceCutoff: number;
  threadId: string;
}

export interface PruneTokenUsageEventsBeforeSequenceArgs {
  sequenceCutoff: number;
  threadId: string;
}

export interface PruneResolvedItemDeltasArgs {
  limit?: number;
  threadId: string;
}

export interface PruneBackgroundTaskProgressEventsArgs {
  threadId: string;
}

export interface ListOpenBackgroundTaskItemRowsForHostArgs {
  hostId: string;
}

export interface ListOpenBackgroundTaskItemRowsForThreadArgs {
  threadId: string;
}

export interface OpenBackgroundTaskItemRow {
  data: string;
  environmentId: string | null;
  itemId: string;
  providerThreadId: string | null;
  threadId: string;
}

export interface ScopedItemRef {
  itemId: string;
  scopeKind: ThreadEventScopeKind;
  turnId: string | null;
}

export function scopedItemRefKey(ref: ScopedItemRef): string {
  return `${ref.scopeKind}\u0000${ref.turnId ?? ""}\u0000${ref.itemId}`;
}

export interface ItemEventSpanRow {
  itemId: string;
  maxSequence: number;
  minSequence: number;
  scopeKind: ThreadEventScopeKind;
  turnId: string | null;
}

export interface ListItemEventSpansByItemsArgs {
  items: readonly ScopedItemRef[];
  threadId: string;
}

export interface ListStoredItemLifecycleRowsByItemsArgs {
  items: readonly ScopedItemRef[];
  maxInlineOutputChars: InlineOutputCharLimit;
  threadId: string;
}

export interface ListStoredBufferedTextDeltaRowsByItemsArgs {
  beforeSequence: number;
  items: readonly ScopedItemRef[];
  threadId: string;
}

export interface StoredThreadEventDataRow {
  data: string;
  sequence: number;
  turnId: string | null;
  type: ThreadEventType;
}

export interface ListLatestBackgroundTaskStateRowsByItemIdsArgs {
  beforeSequence?: number;
  itemIds: readonly string[];
  threadId: string;
}

export interface ListLatestOpenBackgroundTaskStateRowsForThreadArgs {
  threadId: string;
}

export interface ListTodoSnapshotEventRowsForThreadArgs {
  threadId: string;
}

export interface ListActiveBackgroundTaskCountsByThreadIdsArgs {
  threadIds: readonly string[];
}

export interface ActiveBackgroundTaskCountRow {
  activeBackgroundAgentCount: number;
  activeBackgroundCommandCount: number;
  activeWorkflowCount: number;
  threadId: string;
}

export interface StandardTimelineSegmentAnchorRow {
  rowId: string;
  sequence: number;
}

export interface ListTimelineSegmentAnchorsDescendingArgs {
  threadId: string;
  beforeSequence?: number;
  limit: number;
  sequenceStart: number;
}

export interface FindTimelineWindowBudgetFloorSequenceArgs {
  excludeDiagnosticEvents?: boolean;
  excludedTypes: readonly ThreadEventType[];
  eventBudget: number;
  sequenceStart: number;
  threadId: string;
  beforeSequence?: number;
}

export interface TimelineSegmentAnchorLookupArgs {
  threadId: string;
  sequence: number;
}
