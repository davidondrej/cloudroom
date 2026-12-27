import { eq, gt, inArray, lte, sql } from "drizzle-orm";
import type { SelectedFields } from "drizzle-orm/sqlite-core";
import {
  parseLegacyImageGenerationCompletion,
  type ThreadEventItemType,
  type ThreadEventType,
} from "@cloudroom/domain";
import { sliceUtf16HeadAndTail } from "@cloudroom/domain/utf16";
import type { DbQueryConnection } from "../connection.js";
import {
  COMPLETED_EVENT_OUTPUT_RETAINED_HEAD_CHARS,
  COMPLETED_EVENT_OUTPUT_RETAINED_TAIL_CHARS,
  COMPLETED_EVENT_OUTPUT_RETENTION_MS,
  COMPLETED_EVENT_OUTPUT_TRUNCATION_THRESHOLD_CHARS,
  RETAINED_EVENT_OUTPUT_TARGETS,
  type RetainedEventOutputPath,
} from "../retained-event-output.js";
import { events, retainedEventOutputs } from "../schema.js";
import { queryInSqliteVariableBatches } from "./sqlite-batches.js";
import { getCachedStatement } from "./statement-cache.js";
import { allOf, deleteWhere, findProjectedMany } from "./table-ops.js";

const TRUNCATED_OUTPUT_NOTICE =
  "\n\n[... output truncated by retention policy; showing beginning and end ...]\n\n";
const SIDECAR_LOOKUP_BATCH_SIZE = 100;

const INSERT_SIDECAR_SQL =
  "INSERT INTO retained_event_outputs (event_id, output_path, value, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING";
const HAS_LIVE_SIDECAR_SQL =
  "SELECT 1 FROM retained_event_outputs WHERE expires_at > ? LIMIT 1";
const COPY_SIDECAR_SQL =
  "INSERT INTO retained_event_outputs (event_id, output_path, value, expires_at) SELECT ?, output_path, value, expires_at FROM retained_event_outputs WHERE event_id = ? AND expires_at > ?";

interface PreparedRetainedOutput {
  expiresAt: number;
  outputPath: RetainedEventOutputPath;
  value: unknown;
}

export interface PreparedCompletedEventOutputData {
  data: string;
  retainedOutput: PreparedRetainedOutput | null;
}

export interface DeleteExpiredRetainedEventOutputsResult {
  deleted: number;
  threadIds: string[];
}

interface HydratableEventRow {
  data: string;
  id: string;
  type: ThreadEventType;
}

interface SidecarValueRecord {
  encodedValue: string;
  eventId: string;
  outputPath: RetainedEventOutputPath;
}

interface SidecarSizeRecord {
  eventId: string;
  outputPath: RetainedEventOutputPath;
  valueBytes: number;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObjectRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function fetchLiveSidecars<TRow>(
  db: DbQueryConnection,
  eventIds: readonly string[],
  fields: SelectedFields,
  now: number,
): TRow[] {
  return queryInSqliteVariableBatches<string, TRow>({
    values: eventIds,
    dedupeKey: (id) => id,
    fixedVariableCount: 1,
    variableCountPerValue: 1,
    maximumValueCount: SIDECAR_LOOKUP_BATCH_SIZE,
    queryBatch: (batch) =>
      findProjectedMany<TRow>(db, retainedEventOutputs, fields, {
        where: allOf(
          inArray(retainedEventOutputs.eventId, [...batch]),
          gt(retainedEventOutputs.expiresAt, now),
        ),
      }),
  });
}

function truncateOversizedField(args: {
  createdAt: number;
  data: string;
  item: Record<string, unknown>;
  outputPath: RetainedEventOutputPath;
  payload: Record<string, unknown>;
}): PreparedCompletedEventOutputData {
  const value = args.item[args.outputPath];
  const text =
    typeof value === "string"
      ? value
      : value !== null && typeof value === "object"
        ? JSON.stringify(value)
        : null;

  if (
    text === null ||
    text.length <= COMPLETED_EVENT_OUTPUT_TRUNCATION_THRESHOLD_CHARS
  ) {
    return { data: args.data, retainedOutput: null };
  }

  const existingMeta = args.item.truncation;
  if (
    isObjectRecord(existingMeta) &&
    existingMeta[args.outputPath] !== undefined
  ) {
    return { data: args.data, retainedOutput: null };
  }

  const { head, tail } = sliceUtf16HeadAndTail(
    text,
    COMPLETED_EVENT_OUTPUT_RETAINED_HEAD_CHARS,
    COMPLETED_EVENT_OUTPUT_RETAINED_TAIL_CHARS,
  );
  const expiresAt = args.createdAt + COMPLETED_EVENT_OUTPUT_RETENTION_MS;
  const meta = isObjectRecord(existingMeta) ? existingMeta : {};
  args.item[args.outputPath] = `${head}${TRUNCATED_OUTPUT_NOTICE}${tail}`;
  meta[args.outputPath] = {
    originalLength: text.length,
    retainedHeadLength: head.length,
    retainedTailLength: tail.length,
    truncatedAt: expiresAt,
  };
  args.item.truncation = meta;

  return {
    data: JSON.stringify(args.payload),
    retainedOutput: { expiresAt, outputPath: args.outputPath, value },
  };
}

function resolveHydratableItem(
  row: HydratableEventRow,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (row.type === "item/completed" && isObjectRecord(payload.item)) {
    return payload.item;
  }
  if (
    row.type === "provider/unhandled" &&
    payload.rawType === "item/completed" &&
    isObjectRecord(payload.rawEvent) &&
    payload.rawEvent.method === "item/completed" &&
    isObjectRecord(payload.rawEvent.params) &&
    isObjectRecord(payload.rawEvent.params.item) &&
    payload.rawEvent.params.item.type === "imageGeneration"
  ) {
    return payload.rawEvent.params.item;
  }
  throw new Error("Retained output event payload has no hydratable item");
}

function removeTruncationEntry(
  item: Record<string, unknown>,
  outputPath: RetainedEventOutputPath,
): void {
  if (!isObjectRecord(item.truncation)) {
    return;
  }
  delete item.truncation[outputPath];
  if (Object.keys(item.truncation).length === 0) {
    delete item.truncation;
  }
}

function rewriteEventPayload(
  row: HydratableEventRow,
  outputPath: RetainedEventOutputPath,
  replacement: unknown,
): string {
  const payload: unknown = JSON.parse(row.data);
  if (!isObjectRecord(payload)) {
    throw new Error("Retained output event payload is not an object");
  }
  const item = resolveHydratableItem(row, payload);
  item[outputPath] = replacement;
  removeTruncationEntry(item, outputPath);
  return JSON.stringify(payload);
}

export function prepareCompletedEventOutputData(args: {
  createdAt: number;
  data: string;
  itemKind: ThreadEventItemType | null;
  type: ThreadEventType;
}): PreparedCompletedEventOutputData {
  if (args.type !== "item/completed") {
    return { data: args.data, retainedOutput: null };
  }
  const target = RETAINED_EVENT_OUTPUT_TARGETS.find(
    (entry) => entry.itemKind === args.itemKind,
  );
  if (
    !target ||
    args.data.length <= COMPLETED_EVENT_OUTPUT_TRUNCATION_THRESHOLD_CHARS
  ) {
    return { data: args.data, retainedOutput: null };
  }

  const payload = parseJsonObject(args.data);
  if (
    !payload ||
    !isObjectRecord(payload.item) ||
    payload.item.type !== target.itemKind
  ) {
    return { data: args.data, retainedOutput: null };
  }

  return truncateOversizedField({
    createdAt: args.createdAt,
    data: args.data,
    item: payload.item,
    outputPath: target.outputPath,
    payload,
  });
}

export function prepareLegacyImageGenerationOutputData(args: {
  createdAt: number;
  data: string;
}): PreparedCompletedEventOutputData {
  const payload = parseJsonObject(args.data);
  if (!payload) {
    return { data: args.data, retainedOutput: null };
  }
  const legacy = parseLegacyImageGenerationCompletion(payload);
  if (!legacy) {
    return { data: args.data, retainedOutput: null };
  }
  return truncateOversizedField({
    createdAt: args.createdAt,
    data: args.data,
    item: legacy.item,
    outputPath: "result",
    payload,
  });
}

export function insertPreparedRetainedEventOutput(
  db: DbQueryConnection,
  args: { eventId: string; output: PreparedRetainedOutput },
): void {
  getCachedStatement<[string, string, string, number]>(
    db,
    INSERT_SIDECAR_SQL,
  ).run(
    args.eventId,
    args.output.outputPath,
    JSON.stringify(args.output.value),
    args.output.expiresAt,
  );
}

export function copyRetainedEventOutput(
  db: DbQueryConnection,
  args: { copiedAt: number; sourceEventId: string; targetEventId: string },
): void {
  getCachedStatement<[string, string, number]>(db, COPY_SIDECAR_SQL).run(
    args.targetEventId,
    args.sourceEventId,
    args.copiedAt,
  );
}

export function copyRetainedEventOutputsBatch(
  db: DbQueryConnection,
  pairs: readonly { sourceEventId: string; targetEventId: string }[],
  copiedAt: number,
): void {
  if (
    pairs.length === 0 ||
    !getCachedStatement<[number], { 1: number }>(db, HAS_LIVE_SIDECAR_SQL).get(
      copiedAt,
    )
  ) {
    return;
  }
  const copy = getCachedStatement<[string, string, number]>(db, COPY_SIDECAR_SQL);
  for (const pair of pairs) {
    copy.run(pair.targetEventId, pair.sourceEventId, copiedAt);
  }
}

export function hydrateRetainedEventOutputRows<TRow extends HydratableEventRow>(
  db: DbQueryConnection,
  rows: readonly TRow[],
  now: number = Date.now(),
): TRow[] {
  if (rows.length === 0) {
    return [];
  }

  const sidecars = fetchLiveSidecars<SidecarValueRecord>(
    db,
    rows.map((r) => r.id),
    {
      encodedValue: retainedEventOutputs.value,
      eventId: retainedEventOutputs.eventId,
      outputPath: retainedEventOutputs.outputPath,
    },
    now,
  );
  if (sidecars.length === 0) {
    return [...rows];
  }

  const byEvent = new Map(sidecars.map((s) => [s.eventId, s]));
  return rows.map((row) => {
    const sidecar = byEvent.get(row.id);
    if (!sidecar) {
      return row;
    }
    const decoded: unknown = JSON.parse(sidecar.encodedValue);
    if (
      typeof decoded !== "string" &&
      (typeof decoded !== "object" || decoded === null)
    ) {
      throw new Error(
        "Retained output value is not an encoded string or JSON container",
      );
    }
    return {
      ...row,
      data: rewriteEventPayload(row, sidecar.outputPath, decoded),
    };
  });
}

export function canHydrateRetainedEventOutputRowsWithinDataByteLimit<
  TRow extends HydratableEventRow,
>(
  db: DbQueryConnection,
  rows: readonly TRow[],
  maxDataBytes: number,
  now: number = Date.now(),
): boolean {
  if (rows.length === 0) {
    return true;
  }

  let baseBytes = 0;
  const counts = new Map<string, number>();
  for (const row of rows) {
    baseBytes += Buffer.byteLength(row.data);
    counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
  }
  if (baseBytes > maxDataBytes) {
    return false;
  }

  const sizes = fetchLiveSidecars<SidecarSizeRecord>(
    db,
    [...counts.keys()],
    {
      eventId: retainedEventOutputs.eventId,
      outputPath: retainedEventOutputs.outputPath,
      valueBytes: sql<number>`octet_length(${retainedEventOutputs.value})`,
    },
    now,
  );
  if (sizes.length === 0) {
    return true;
  }

  let minSidecarBytes = 0;
  const byEvent = new Map<string, SidecarSizeRecord>();
  for (const s of sizes) {
    byEvent.set(s.eventId, s);
    minSidecarBytes += s.valueBytes * (counts.get(s.eventId) ?? 0);
  }
  if (minSidecarBytes > maxDataBytes) {
    return false;
  }

  let total = 0;
  for (const row of rows) {
    const s = byEvent.get(row.id);
    total += s
      ? Buffer.byteLength(rewriteEventPayload(row, s.outputPath, "")) - 2 + s.valueBytes
      : Buffer.byteLength(row.data);
    if (total > maxDataBytes) {
      return false;
    }
  }
  return true;
}

export function hydrateRetainedEventOutputRowsWithinDataByteLimit<
  TRow extends HydratableEventRow,
>(
  db: DbQueryConnection,
  rows: readonly TRow[],
  maxDataBytes: number,
  now: number = Date.now(),
): TRow[] {
  if (
    !canHydrateRetainedEventOutputRowsWithinDataByteLimit(
      db,
      rows,
      maxDataBytes,
      now,
    )
  ) {
    return [...rows];
  }
  return hydrateRetainedEventOutputRows(db, rows, now);
}

export function deleteExpiredRetainedEventOutputs(
  db: DbQueryConnection,
  args: { expiredAtOrBefore: number; limit: number },
): DeleteExpiredRetainedEventOutputsResult {
  if (args.limit <= 0) {
    return { deleted: 0, threadIds: [] };
  }

  const expired = db
    .select({
      eventId: retainedEventOutputs.eventId,
      threadId: events.threadId,
    })
    .from(retainedEventOutputs)
    .innerJoin(events, eq(events.id, retainedEventOutputs.eventId))
    .where(lte(retainedEventOutputs.expiresAt, args.expiredAtOrBefore))
    .orderBy(retainedEventOutputs.expiresAt, retainedEventOutputs.eventId)
    .limit(args.limit)
    .all();

  if (expired.length === 0) {
    return { deleted: 0, threadIds: [] };
  }

  const deleted = deleteWhere(
    db,
    retainedEventOutputs,
    inArray(
      retainedEventOutputs.eventId,
      expired.map((r) => r.eventId),
    ),
  );
  return {
    deleted,
    threadIds: [...new Set(expired.map((r) => r.threadId))],
  };
}
