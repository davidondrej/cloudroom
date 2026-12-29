import { and, eq, inArray } from "drizzle-orm";
import type { DbConnection, DbQueryConnection } from "../connection.js";
import {
  COMPLETED_EVENT_OUTPUT_TRUNCATION_THRESHOLD_CHARS,
  RETAINED_EVENT_OUTPUT_TARGETS,
  type RetainedEventOutputTarget,
} from "../retained-event-output.js";
import { events, maintenanceScanCursors } from "../schema.js";
import { bumpThreadEventRewriteGeneration } from "./event-rewrite-generation.js";
import {
  insertPreparedRetainedEventOutput,
  prepareCompletedEventOutputData,
  prepareLegacyImageGenerationOutputData,
  type PreparedCompletedEventOutputData,
} from "./retained-event-outputs.js";
import { getCachedStatement } from "./statement-cache.js";

export const DEFAULT_COMPLETED_EVENT_OUTPUT_MIGRATION_SCAN_LIMIT = 25;
export const DEFAULT_LEGACY_IMAGE_GENERATION_MIGRATION_SCAN_LIMIT = 250;
export const MAX_COMPLETED_EVENT_OUTPUT_MIGRATION_EVENT_DATA_BYTES =
  8 * 1024 * 1024;

const CURSOR_VERSION = 1;
const CURSOR_DONE_SENTINEL = -1;

const ITEM_OUTPUT_CURSOR_POLICY = "legacy_completed_event_output_sidecar";
const ITEM_OUTPUT_WINDOW_POLICY = "legacy_completed_event_output_sidecar_window";
const OBJECT_OUTPUT_CURSOR_POLICY =
  "legacy_completed_event_object_output_sidecar";
const OBJECT_OUTPUT_WINDOW_POLICY =
  "legacy_completed_event_object_output_sidecar_window";
const LEGACY_IMAGE_CURSOR_POLICY = "legacy_image_generation_output_sidecar";
const LEGACY_IMAGE_WINDOW_POLICY =
  "legacy_image_generation_output_sidecar_window";

const TOOL_CALL_TARGET: RetainedEventOutputTarget = {
  itemKind: "toolCall",
  outputPath: "result",
};

const LEGACY_IMAGE_TARGET: RetainedEventOutputTarget = (() => {
  const matched = RETAINED_EVENT_OUTPUT_TARGETS.find(
    (entry) => entry.itemKind === "imageGeneration",
  );
  if (!matched) {
    throw new Error("Missing retained image generation output target");
  }
  return matched;
})();

const SCAN_COMPLETED_EVENTS_SQL =
  "SELECT id, created_at FROM events WHERE type = ? AND item_kind = ? AND created_at < ? AND (created_at, id) > (?, ?) ORDER BY created_at, id LIMIT ?";

// Keep the migration cutoff as a filter. Otherwise SQLite can use it as
// the index bound and scan past the window end on every empty search.
const FIND_COMPLETED_CANDIDATE_SQL =
  "SELECT id, created_at, created_at AS scan_created_at, data, thread_id FROM events WHERE type = ? AND item_kind = ? AND (created_at < ?) IS TRUE AND (created_at, id) > (?, ?) AND (created_at, id) <= (?, ?) AND CASE WHEN octet_length(data) > ? THEN 0 WHEN json_valid(data) THEN json_type(data, ?) IN ('text', 'object', 'array') AND json_type(data, ?) IS NULL AND json_extract(data, ?) = ? AND octet_length(json_extract(data, ?)) > ? ELSE 0 END ORDER BY created_at, id LIMIT 1";

const SCAN_LEGACY_IMAGE_EVENTS_SQL =
  "SELECT id, 0 AS created_at FROM events WHERE id > ? ORDER BY id LIMIT ?";

const FIND_LEGACY_IMAGE_CANDIDATE_SQL =
  "SELECT id, created_at, 0 AS scan_created_at, data, thread_id FROM events WHERE id > ? AND id <= ? AND type = ? AND created_at < ? AND CASE WHEN octet_length(data) > ? THEN 0 WHEN json_valid(data) THEN json_extract(data, '$.rawType') = ? AND json_extract(data, '$.rawEvent.method') = ? AND json_extract(data, '$.rawEvent.params.item.type') = ? AND json_type(data, '$.rawEvent.params.item.result') = 'text' AND json_type(data, '$.rawEvent.params.item.truncation.result') IS NULL AND octet_length(json_extract(data, '$.rawEvent.params.item.result')) > ? ELSE 0 END ORDER BY id LIMIT 1";

export interface MigrateNextCompletedEventItemOutputArgs
  extends RetainedEventOutputTarget {
  limit: number;
  migratedAt: number;
}

export interface MigrateNextLegacyImageGenerationOutputArgs {
  limit: number;
  migratedAt: number;
}

export interface MigrateNextCompletedEventItemOutputResult {
  action: "complete" | "idle" | "migrated" | "scanned";
  eventId: string | null;
  migratedBytes: number;
  migratedRows: number;
  retained: boolean;
  scanRows: number;
  threadId: string | null;
}

interface ScanCursorPosition {
  lastCreatedAt: number;
  lastEventId: string;
  updatedAt: number;
}

interface ScanWindowRow {
  created_at: number;
  id: string;
}

interface CandidateEventRow {
  created_at: number;
  data: string;
  id: string;
  scan_created_at: number;
  thread_id: string;
}

interface OutputMigrationDriver {
  cursorPolicy: string;
  windowPolicy: string;
  eventChangedError: string;
  missingScanRowError: string;
  scanWindow: (
    db: DbConnection,
    args: MigrateNextCompletedEventItemOutputArgs,
    cursor: ScanCursorPosition,
  ) => ScanWindowRow[];
  findCandidate: (
    db: DbConnection,
    args: MigrateNextCompletedEventItemOutputArgs,
    cursor: ScanCursorPosition,
    windowEnd: ScanCursorPosition,
  ) => CandidateEventRow | undefined;
  prepare: (
    candidate: CandidateEventRow,
    args: MigrateNextCompletedEventItemOutputArgs,
  ) => PreparedCompletedEventOutputData;
}

function makeCursorId(target: RetainedEventOutputTarget, policy: string): string {
  return `${policy}:v${CURSOR_VERSION}:${target.itemKind}:${target.outputPath}`;
}

function isPositionStrictlyAfter(
  a: ScanCursorPosition,
  b: ScanCursorPosition,
): boolean {
  return (
    a.lastCreatedAt > b.lastCreatedAt ||
    (a.lastCreatedAt === b.lastCreatedAt && a.lastEventId > b.lastEventId)
  );
}

function isSamePosition(a: ScanCursorPosition, b: ScanCursorPosition): boolean {
  return a.lastCreatedAt === b.lastCreatedAt && a.lastEventId === b.lastEventId;
}

function makeNoopResult(
  action: "complete" | "idle" | "scanned",
  scanRows: number,
): MigrateNextCompletedEventItemOutputResult {
  return {
    action,
    eventId: null,
    migratedBytes: 0,
    migratedRows: 0,
    retained: false,
    scanRows,
    threadId: null,
  };
}

function loadScanState(
  db: DbQueryConnection,
  target: RetainedEventOutputTarget,
  cursorPolicy: string,
  windowPolicy: string,
): { cursor: ScanCursorPosition; window: ScanCursorPosition | null } {
  const cursorId = makeCursorId(target, cursorPolicy);
  const windowId = makeCursorId(target, windowPolicy);
  const rows = db
    .select({
      id: maintenanceScanCursors.id,
      lastCreatedAt: maintenanceScanCursors.lastCreatedAt,
      lastEventId: maintenanceScanCursors.lastEventId,
      updatedAt: maintenanceScanCursors.updatedAt,
    })
    .from(maintenanceScanCursors)
    .where(inArray(maintenanceScanCursors.id, [cursorId, windowId]))
    .all();

  const byId = new Map(rows.map((row) => [row.id, row]));
  return {
    cursor: byId.get(cursorId) ?? {
      lastCreatedAt: 0,
      lastEventId: "",
      updatedAt: 0,
    },
    window: byId.get(windowId) ?? null,
  };
}

function upsertCursorRow(
  db: DbQueryConnection,
  target: RetainedEventOutputTarget,
  policy: string,
  position: ScanCursorPosition,
): void {
  db.insert(maintenanceScanCursors)
    .values({
      id: makeCursorId(target, policy),
      policy,
      version: CURSOR_VERSION,
      itemKind: target.itemKind,
      outputPath: target.outputPath,
      lastCreatedAt: position.lastCreatedAt,
      lastEventId: position.lastEventId,
      updatedAt: position.updatedAt,
    })
    .onConflictDoUpdate({
      target: maintenanceScanCursors.id,
      set: {
        lastCreatedAt: position.lastCreatedAt,
        lastEventId: position.lastEventId,
        updatedAt: position.updatedAt,
      },
    })
    .run();
}

function deleteWindowCursor(
  db: DbQueryConnection,
  target: RetainedEventOutputTarget,
  windowPolicy: string,
): void {
  db.delete(maintenanceScanCursors)
    .where(eq(maintenanceScanCursors.id, makeCursorId(target, windowPolicy)))
    .run();
}

function saveProgressAndWindow(
  db: DbQueryConnection,
  args: MigrateNextCompletedEventItemOutputArgs,
  position: ScanCursorPosition,
  windowEnd: ScanCursorPosition,
  driver: OutputMigrationDriver,
): void {
  upsertCursorRow(db, args, driver.cursorPolicy, {
    lastCreatedAt: position.lastCreatedAt,
    lastEventId: position.lastEventId,
    updatedAt: args.migratedAt,
  });

  if (isSamePosition(position, windowEnd)) {
    deleteWindowCursor(db, args, driver.windowPolicy);
    return;
  }

  upsertCursorRow(db, args, driver.windowPolicy, {
    lastCreatedAt: windowEnd.lastCreatedAt,
    lastEventId: windowEnd.lastEventId,
    updatedAt: args.migratedAt,
  });
}

function scanCompletedItemWindow(
  db: DbConnection,
  args: MigrateNextCompletedEventItemOutputArgs,
  cursor: ScanCursorPosition,
): ScanWindowRow[] {
  if (args.limit <= 0) {
    return [];
  }
  return getCachedStatement<
    [string, string, number, number, string, number],
    ScanWindowRow
  >(db, SCAN_COMPLETED_EVENTS_SQL).all(
    "item/completed",
    args.itemKind,
    args.migratedAt,
    cursor.lastCreatedAt,
    cursor.lastEventId,
    args.limit,
  );
}

function findCompletedItemCandidate(
  db: DbConnection,
  args: MigrateNextCompletedEventItemOutputArgs,
  cursor: ScanCursorPosition,
  windowEnd: ScanCursorPosition,
): CandidateEventRow | undefined {
  const outputJsonPath = `$.item.${args.outputPath}`;
  const truncationJsonPath = `$.item.truncation.${args.outputPath}`;
  return getCachedStatement<
    [
      string,
      string,
      number,
      number,
      string,
      number,
      string,
      number,
      string,
      string,
      string,
      string,
      string,
      number,
    ],
    CandidateEventRow
  >(db, FIND_COMPLETED_CANDIDATE_SQL).get(
    "item/completed",
    args.itemKind,
    args.migratedAt,
    cursor.lastCreatedAt,
    cursor.lastEventId,
    windowEnd.lastCreatedAt,
    windowEnd.lastEventId,
    MAX_COMPLETED_EVENT_OUTPUT_MIGRATION_EVENT_DATA_BYTES,
    outputJsonPath,
    truncationJsonPath,
    "$.item.type",
    args.itemKind,
    outputJsonPath,
    COMPLETED_EVENT_OUTPUT_TRUNCATION_THRESHOLD_CHARS,
  );
}

function scanLegacyImageWindow(
  db: DbConnection,
  args: MigrateNextCompletedEventItemOutputArgs,
  cursor: ScanCursorPosition,
): ScanWindowRow[] {
  if (args.limit <= 0) {
    return [];
  }
  return getCachedStatement<[string, number], ScanWindowRow>(
    db,
    SCAN_LEGACY_IMAGE_EVENTS_SQL,
  ).all(cursor.lastEventId, args.limit);
}

function findLegacyImageCandidate(
  db: DbConnection,
  args: MigrateNextCompletedEventItemOutputArgs,
  cursor: ScanCursorPosition,
  windowEnd: ScanCursorPosition,
): CandidateEventRow | undefined {
  return getCachedStatement<
    [string, string, string, number, number, string, string, string, number],
    CandidateEventRow
  >(db, FIND_LEGACY_IMAGE_CANDIDATE_SQL).get(
    cursor.lastEventId,
    windowEnd.lastEventId,
    "provider/unhandled",
    args.migratedAt,
    MAX_COMPLETED_EVENT_OUTPUT_MIGRATION_EVENT_DATA_BYTES,
    "item/completed",
    "item/completed",
    "imageGeneration",
    COMPLETED_EVENT_OUTPUT_TRUNCATION_THRESHOLD_CHARS,
  );
}

const COMPLETED_ITEM_DRIVER: OutputMigrationDriver = {
  cursorPolicy: ITEM_OUTPUT_CURSOR_POLICY,
  windowPolicy: ITEM_OUTPUT_WINDOW_POLICY,
  eventChangedError: "Completed output migration event changed during advance",
  missingScanRowError: "Expected completed output migration scan row",
  scanWindow: scanCompletedItemWindow,
  findCandidate: findCompletedItemCandidate,
  prepare: (candidate, args) =>
    prepareCompletedEventOutputData({
      createdAt: candidate.created_at,
      data: candidate.data,
      itemKind: args.itemKind,
      type: "item/completed",
    }),
};

const COMPLETED_OBJECT_DRIVER: OutputMigrationDriver = {
  ...COMPLETED_ITEM_DRIVER,
  cursorPolicy: OBJECT_OUTPUT_CURSOR_POLICY,
  windowPolicy: OBJECT_OUTPUT_WINDOW_POLICY,
};

const LEGACY_IMAGE_DRIVER: OutputMigrationDriver = {
  cursorPolicy: LEGACY_IMAGE_CURSOR_POLICY,
  windowPolicy: LEGACY_IMAGE_WINDOW_POLICY,
  eventChangedError:
    "Legacy image generation migration event changed during advance",
  missingScanRowError: "Expected legacy image generation migration scan row",
  scanWindow: scanLegacyImageWindow,
  findCandidate: findLegacyImageCandidate,
  prepare: (candidate) =>
    prepareLegacyImageGenerationOutputData({
      createdAt: candidate.created_at,
      data: candidate.data,
    }),
};

function runOutputMigrationStep(
  db: DbConnection,
  args: MigrateNextCompletedEventItemOutputArgs,
  driver: OutputMigrationDriver,
): MigrateNextCompletedEventItemOutputResult {
  if (args.limit <= 0) {
    return makeNoopResult("idle", 0);
  }

  const state = loadScanState(db, args, driver.cursorPolicy, driver.windowPolicy);
  const { cursor } = state;
  if (cursor.lastCreatedAt === CURSOR_DONE_SENTINEL) {
    return makeNoopResult("complete", 0);
  }

  let activeWindow =
    state.window && isPositionStrictlyAfter(state.window, cursor)
      ? state.window
      : null;
  let scannedCount = 0;

  if (!activeWindow) {
    const windowRows = driver.scanWindow(db, args, cursor);
    if (windowRows.length === 0) {
      if (cursor.lastCreatedAt === 0 && cursor.lastEventId === "") {
        if (state.window) {
          deleteWindowCursor(db, args, driver.windowPolicy);
        }
        return makeNoopResult("idle", 0);
      }

      db.transaction(
        (tx) => {
          upsertCursorRow(tx, args, driver.cursorPolicy, {
            lastCreatedAt: CURSOR_DONE_SENTINEL,
            lastEventId: "",
            updatedAt: args.migratedAt,
          });
          deleteWindowCursor(tx, args, driver.windowPolicy);
        },
        { behavior: "immediate" },
      );
      return makeNoopResult("complete", 0);
    }

    const tailRow = windowRows.at(-1);
    if (!tailRow) {
      throw new Error(driver.missingScanRowError);
    }
    activeWindow = {
      lastCreatedAt: tailRow.created_at,
      lastEventId: tailRow.id,
      updatedAt: args.migratedAt,
    };
    scannedCount = windowRows.length;
  }

  const candidate = driver.findCandidate(db, args, cursor, activeWindow);
  const nextPosition: ScanCursorPosition = candidate
    ? {
        lastCreatedAt: candidate.scan_created_at,
        lastEventId: candidate.id,
        updatedAt: args.migratedAt,
      }
    : activeWindow;

  if (!candidate) {
    db.transaction(
      (tx) => saveProgressAndWindow(tx, args, nextPosition, activeWindow, driver),
      { behavior: "immediate" },
    );
    return makeNoopResult("scanned", scannedCount);
  }

  const prepared = driver.prepare(candidate, args);
  if (!prepared.retainedOutput) {
    db.transaction(
      (tx) => saveProgressAndWindow(tx, args, nextPosition, activeWindow, driver),
      { behavior: "immediate" },
    );
    return makeNoopResult("scanned", scannedCount);
  }

  const sidecar = prepared.retainedOutput;
  const shouldRetain = sidecar.expiresAt > args.migratedAt;

  db.transaction(
    (tx) => {
      const updateRes = tx
        .update(events)
        .set({ data: prepared.data })
        .where(
          and(eq(events.id, candidate.id), eq(events.data, candidate.data)),
        )
        .run();
      if (updateRes.changes !== 1) {
        throw new Error(driver.eventChangedError);
      }
      bumpThreadEventRewriteGeneration(candidate.thread_id);
      if (shouldRetain) {
        insertPreparedRetainedEventOutput(tx, {
          eventId: candidate.id,
          output: sidecar,
        });
      }
      saveProgressAndWindow(tx, args, nextPosition, activeWindow, driver);
    },
    { behavior: "immediate" },
  );

  const migratedPayload =
    typeof sidecar.value === "string"
      ? sidecar.value
      : JSON.stringify(sidecar.value);

  return {
    action: "migrated",
    eventId: candidate.id,
    migratedBytes: Buffer.byteLength(migratedPayload),
    migratedRows: 1,
    retained: shouldRetain,
    scanRows: scannedCount,
    threadId: candidate.thread_id,
  };
}

export function migrateNextCompletedEventItemOutput(
  db: DbConnection,
  args: MigrateNextCompletedEventItemOutputArgs,
): MigrateNextCompletedEventItemOutputResult {
  return runOutputMigrationStep(db, args, COMPLETED_ITEM_DRIVER);
}

export function migrateNextLegacyImageGenerationOutput(
  db: DbConnection,
  args: MigrateNextLegacyImageGenerationOutputArgs,
): MigrateNextCompletedEventItemOutputResult {
  return runOutputMigrationStep(
    db,
    { ...LEGACY_IMAGE_TARGET, ...args },
    LEGACY_IMAGE_DRIVER,
  );
}

export function migrateNextCompletedEventObjectOutput(
  db: DbConnection,
  args: MigrateNextLegacyImageGenerationOutputArgs,
): MigrateNextCompletedEventItemOutputResult {
  return runOutputMigrationStep(
    db,
    { ...TOOL_CALL_TARGET, ...args },
    COMPLETED_OBJECT_DRIVER,
  );
}
