import { events, getThread, type DbConnection } from "@cloudroom/db";
import {
  isSoftRefusalCandidate,
  SOFT_REFUSAL_CODE,
  threadScope,
} from "@cloudroom/domain";
import { and, desc, eq, gt, inArray, isNull, lte, ne } from "drizzle-orm";
import type { CommandResultSideEffectsDeps } from "../../internal/command-result-side-effects.js";
import type { SandboxDirectory } from "../cloudroom/sandboxes.js";
import { redactSecrets } from "../cloudroom/shares.js";
import { runtimeErrorLogFields } from "../lib/error-log-fields.js";
import { getLastThreadOutput } from "./thread-data.js";
import { appendThreadEvent } from "./thread-events.js";
import { messagesFromRows } from "./thread-transcript.js";

// Soft-refusal detection for interactive chat threads (ADR 20261216-203801, 20261216-230236):
// Free local regex/shape prefilter on completed non-Uncensored turns, then Jev only on matches.
// Automation threads and automation turns inside interactive threads are excluded; opt-in loop fallback runs separately.
const RECENT_TURN_MS = 2 * 60_000;
const MAX_STATE_CHARS = 2_000;
const LOOP_PROMPT_PREFIXES = [
  "[room-cli automation due:",
  '[Cloudroom automation "',
];
const CLOUD_LOOP_REQUEST = /^auto_[0-9a-f]{32}_\d+/;

interface Tracker {
  deps: CommandResultSideEffectsDeps;
  website: Pick<SandboxDirectory, "isSoftRefusal">;
  checkedSeq: Map<string, number>;
}

export function installSoftRefusalCheck(
  deps: CommandResultSideEffectsDeps,
  website: Tracker["website"],
): () => void {
  const current: Tracker = { deps, website, checkedSeq: new Map() };
  const unsubscribe = deps.hub.onChangedMessage((message) => {
    if (message.entity === "thread") {
      checkThread(current, message.id);
    }
  });
  return () => {
    unsubscribe();
    current.checkedSeq.clear();
  };
}

function latestCompletedTurn(db: DbConnection, threadId: string) {
  const row = db
    .select({
      sequence: events.sequence,
      turnId: events.turnId,
      data: events.data,
      createdAt: events.createdAt,
    })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        eq(events.type, "turn/completed"),
        isNull(events.parentToolCallId),
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(1)
    .get();
  if (!row) return null;
  try {
    const status = (JSON.parse(row.data) as { status?: unknown }).status;
    if (status !== "completed") return null;
  } catch {
    return null;
  }
  return row;
}

function countTurnTools(
  db: DbConnection,
  threadId: string,
  turnId: string | null,
): number {
  if (!turnId) return 0;
  return db
    .select({ sequence: events.sequence })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        eq(events.turnId, turnId),
        eq(events.type, "item/completed"),
        isNull(events.parentToolCallId),
        ne(events.itemKind, "agentMessage"),
        ne(events.itemKind, "reasoning"),
      ),
    )
    .limit(3)
    .all().length;
}

function latestTurnRequest(
  db: DbConnection,
  threadId: string,
  turnId: string | null,
  beforeOrAtSeq: number,
): { text: string; isAutomation: boolean } {
  const rows = db
    .select({ turnId: events.turnId, type: events.type, data: events.data })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        eq(events.type, "client/turn/requested"),
        isNull(events.parentToolCallId),
        lte(events.sequence, beforeOrAtSeq),
      ),
    )
    .orderBy(desc(events.sequence))
    .limit(5)
    .all();
  const row =
    (turnId ? rows.find((candidate) => candidate.turnId === turnId) : undefined) ??
    rows[0];
  if (!row) return { text: "", isAutomation: false };
  try {
    const parsed = JSON.parse(row.data) as {
      requestId?: unknown;
      input?: { type?: unknown; text?: unknown }[];
    };
    const rawParts = Array.isArray(parsed.input)
      ? parsed.input
          .filter((part) => part?.type === "text" && typeof part.text === "string")
          .map((part) => (part.text as string).trimStart())
      : [];
    const isAutomation =
      (typeof parsed.requestId === "string" &&
        CLOUD_LOOP_REQUEST.test(parsed.requestId)) ||
      rawParts.some((text) =>
        LOOP_PROMPT_PREFIXES.some((prefix) => text.startsWith(prefix)),
      );
    const [message] = messagesFromRows([row]);
    return {
      text: message?.role === "user" ? message.text : "",
      isAutomation,
    };
  } catch {
    return { text: "", isAutomation: false };
  }
}

function threadMovedOn(
  db: DbConnection,
  threadId: string,
  afterSeq: number,
): boolean {
  const row = db
    .select({ type: events.type, data: events.data })
    .from(events)
    .where(
      and(
        eq(events.threadId, threadId),
        gt(events.sequence, afterSeq),
        isNull(events.parentToolCallId),
        inArray(events.type, [
          "turn/started",
          "client/turn/requested",
          "system/error",
          "provider/error",
        ]),
      ),
    )
    .limit(1)
    .get();
  return row !== undefined;
}

function checkThread(current: Tracker, threadId: string): void {
  const { deps } = current;
  const thread = getThread(deps.db, threadId);
  if (
    !thread ||
    thread.status !== "idle" ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.providerId === "uncensored" ||
    thread.originPluginId === "automations"
  ) {
    return;
  }
  const completed = latestCompletedTurn(deps.db, threadId);
  if (!completed) return;
  if (Date.now() - completed.createdAt > RECENT_TURN_MS) return;
  if ((current.checkedSeq.get(threadId) ?? 0) >= completed.sequence) return;
  current.checkedSeq.set(threadId, completed.sequence);
  if (current.checkedSeq.size > 2_000) current.checkedSeq.clear();

  if (threadMovedOn(deps.db, threadId, completed.sequence)) return;
  const request = latestTurnRequest(
    deps.db,
    threadId,
    completed.turnId,
    completed.sequence,
  );
  if (request.isAutomation) return;
  const reply = getLastThreadOutput(
    deps.db,
    threadId,
    completed.turnId ?? undefined,
    false,
    deps.historyStore,
  );
  if (!reply) return;
  const toolCalls = countTurnTools(deps.db, threadId, completed.turnId);
  if (!isSoftRefusalCandidate(reply, toolCalls)) return;

  const userMessage = request.text;
  const expectedProvider = thread.providerId;
  void current.website
    .isSoftRefusal({
      userMessage: redactSecrets(userMessage, []).slice(0, MAX_STATE_CHARS),
      agentReply: redactSecrets(reply, []).slice(0, MAX_STATE_CHARS),
    })
    .then((refused) => {
      if (!refused) return;
      // Fence check: never append if the thread moved on, switched agents, or archived while Jev ran.
      const latest = getThread(deps.db, threadId);
      if (
        !latest ||
        latest.status !== "idle" ||
        latest.archivedAt !== null ||
        latest.deletedAt !== null ||
        latest.providerId !== expectedProvider ||
        threadMovedOn(deps.db, threadId, completed.sequence)
      ) {
        return;
      }
      appendThreadEvent(deps, {
        threadId,
        environmentId: latest.environmentId,
        type: "system/error",
        scope: threadScope(),
        data: {
          code: SOFT_REFUSAL_CODE,
          message: "Refused this task",
        },
      });
    })
    .catch((error: unknown) => {
      deps.logger.debug(
        { threadId, ...runtimeErrorLogFields(deps.config, error) },
        "Soft refusal check failed",
      );
    });
}
