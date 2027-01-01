import {
  events,
  getLatestThreadSystemErrorEventRow,
  type DbConnection,
} from "@cloudroom/db";
import {
  THREAD_HARNESS_SWITCH_OPERATION,
  THREAD_IMPORT_OPERATION,
  type NeverStopBridge,
  type Thread,
} from "@cloudroom/domain";
import type { PluginTurnFailedEvent } from "@cloudroom/plugin-sdk";
import { buildErrorRow, PROVIDER_AUTH_FAILED_TITLE } from "@cloudroom/thread-view";
import { and, eq, gt, inArray, notInArray, sql } from "drizzle-orm";
import { isLocalModel } from "../cloudroom/protocol.js";
import { binding, command } from "../cloudroom/store.js";
import { toThreadEventWithMeta } from "./timeline.js";
import { turnFailureFacts, type FailedTurnRecord } from "./turn-failed.js";

/** Older failures are history, say a thread this computer reads for the first time. */
const FRESH_MS = 30 * 60_000;
const SIGNED_OUT =
  /\b(?:log|logged|sign|signed)[ -]?(?:in|out)\b|\/login\b|api key|access token|authenticat|unauthorized|\b401\b|no LLM provider|^Connect |disconnected in Cloud/imu;
const MISSING = /could not find the .+ CLI|not installed|command not found/iu;

/** Whether this agent ever finished a turn here, on this computer or in Cloud. Another app or agent ran a chat's turns before its import or its last switch. */
function agentWorked(db: DbConnection, thread: Thread): boolean {
  return (
    db.get(sql`
      SELECT 1 FROM threads AS t
      LEFT JOIN events AS i ON i.id = (SELECT id FROM events WHERE thread_id = t.id AND type = 'system/operation'
        AND json_extract(data, '$.operation') IN (${THREAD_IMPORT_OPERATION}, ${THREAD_HARNESS_SWITCH_OPERATION}) ORDER BY sequence DESC LIMIT 1)
      WHERE t.provider_id = ${thread.providerId} AND t.execution_target = ${thread.executionTarget}
        AND ((t.history_migrated_at IS NOT NULL AND i.id IS NULL) OR EXISTS (
          SELECT 1 FROM events AS e WHERE e.thread_id = t.id AND e.type = 'turn/completed'
            AND e.sequence > coalesce(i.sequence, 0) AND json_extract(e.data, '$.status') = 'completed'))
      LIMIT 1`) !== undefined
  );
}

/** The last error since `after`, as the chat shows it. A refused Cloud start leaves its reason on the binding only. */
function lastError(db: DbConnection, thread: Thread, after: number) {
  const stored = getLatestThreadSystemErrorEventRow(db, {
    threadId: thread.id,
    includeProviderErrors: true,
  });
  const found =
    stored && stored.sequence > after ? toThreadEventWithMeta(stored) : null;
  const row = found && buildErrorRow(found.event, found.meta);
  const code = found?.event.type === "system/error" ? found.event.code : null;
  const detail = row ? (row.detail ?? row.title) : (binding(db, thread.id)?.error ?? null);
  return { row, code, detail, text: `${row?.title ?? ""}\n${detail ?? ""}` };
}

/** Whether an agent did anything since `after` but repeat its error: Claude also sends "Not logged in" as a reply. */
export function workedSince(db: DbConnection, thread: Thread, after: number): boolean {
  const error = lastError(db, thread, after).text;
  return db
    .select({ kind: events.itemKind, data: events.data })
    .from(events)
    .where(
      and(
        eq(events.threadId, thread.id),
        gt(events.sequence, after),
        inArray(events.type, ["item/started", "item/completed"]),
        notInArray(events.itemKind, ["userMessage", "reasoning"]),
      ),
    )
    .limit(20)
    .all()
    .some(({ kind, data }) => {
      if (kind !== "agentMessage") return true;
      const text = (JSON.parse(data) as { item: { text?: string } }).item.text?.trim();
      return Boolean(text) && !error.includes(text!);
    });
}

/**
 * Why the first message to an agent failed, when Cloudroom Agent should answer it (ADR 20261231-200059): a person just
 * sent it, the agent never worked here, and it said nothing but its error. Null leaves the failure to its card.
 */
export function firstMessageFailure(
  db: DbConnection,
  thread: Thread,
  failed: FailedTurnRecord,
  failure: PluginTurnFailedEvent,
): NonNullable<NeverStopBridge["firstFailure"]> | null {
  const { startedBy } = turnFailureFacts(db, thread.id, failed);
  const start = command(db, `first_${thread.id}`);
  if (
    thread.parentThreadId !== null ||
    thread.originPluginId !== null ||
    (startedBy !== null && startedBy !== "person") ||
    // Cloud marks only a start by the app's user, not a script's.
    (start?.command === "prompt" && !JSON.parse(start.input).person) ||
    (failure.interruptionReason !== null &&
      failure.interruptionReason !== "provider-turn-idle") ||
    Date.now() - failed.requestedAt > FRESH_MS ||
    // The user's own model or server: their words go nowhere else without a click.
    isLocalModel(failed.request.execution.model) ||
    failed.request.execution.model.startsWith("custom:")
  ) {
    return null;
  }
  const { row, code, detail, text } = lastError(db, thread, failed.requestSequence);
  if (
    // No agent can work in a broken folder.
    code === "thread_provisioning_failed" ||
    row?.refusal ||
    workedSince(db, thread, failed.requestSequence) ||
    agentWorked(db, thread)
  ) {
    return null;
  }
  const kind = row?.planLimit
    ? "limit"
    : row?.title === PROVIDER_AUTH_FAILED_TITLE || SIGNED_OUT.test(text)
      ? "signed_out"
      : MISSING.test(text)
        ? "missing"
        : "failed";
  return { kind, detail };
}
