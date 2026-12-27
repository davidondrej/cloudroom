import {
  backgroundTaskItemStatus,
  LOCAL_BASH_TASK_TYPE,
  type ThreadDelta,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import {
  BACKGROUND_COMMAND_LABEL,
  BACKGROUND_COMMAND_PRESENTATION,
} from "../presentation.js";
import type { CodexAppServerConnection } from "./app-server-connection.js";
import {
  ignoredResultSchema,
  INTERRUPT_SETTLE_TIMEOUT_MS,
} from "./error-classification.js";
import {
  sendThreadDeltas,
  type CodexBridgeSession,
  type CodexBridgeState,
} from "./session-state.js";

const EXEC_TRACKED_METHODS = new Set([
  "turn/completed",
  "item/started",
  "item/completed",
  "item/commandExecution/terminalInteraction",
]);

const execNotificationSchema = z
  .object({
    threadId: z.string().optional(),
    turnId: z.string().optional(),
    itemId: z.string().optional(),
    turn: z
      .object({ id: z.string().min(1), status: z.string().optional() })
      .passthrough()
      .optional(),
    item: z
      .object({
        type: z.literal("commandExecution"),
        id: z.string().min(1),
        processId: z.string().nullish(),
        exitCode: z.number().nullish(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const backgroundTerminalsListSchema = z
  .object({
    data: z.array(z.object({ itemId: z.string() }).passthrough()),
    nextCursor: z.string().nullish(),
  })
  .passthrough();

function makeBackgroundExecDelta(
  itemId: string,
  taskStatus: "running" | "completed" | "failed" | "stopped",
  tail: { providerTurnId: string } | { summary?: string; error?: string },
): ThreadDelta {
  const key = { providerItemId: `${itemId}:background` };
  const status = backgroundTaskItemStatus(taskStatus);
  const baseItem = {
    type: "backgroundTask" as const,
    familyId: itemId,
    taskType: LOCAL_BASH_TASK_TYPE,
    description: BACKGROUND_COMMAND_LABEL,
    status,
    taskStatus,
    skipTranscript: false,
  };

  if ("providerTurnId" in tail) {
    return {
      kind: "item.open",
      key,
      item: baseItem,
      presentation: BACKGROUND_COMMAND_PRESENTATION,
      providerTurnId: tail.providerTurnId,
    };
  }

  return {
    kind: "item.close",
    key,
    status,
    item: { ...baseItem, ...tail },
    presentation: BACKGROUND_COMMAND_PRESENTATION,
  };
}

/**
 * Reconcile exec commands against Codex's live background terminal list at turn end
 * so approved-then-started commands appear and lost item/completed rows close (#1774, #3905).
 */
async function reconcileBackgroundTerminals(
  state: CodexBridgeState,
  session: CodexBridgeSession,
  candidateIds: readonly string[],
  providerTurnId: string,
): Promise<void> {
  let activeIds = new Set<string>();
  let fullListing = false;

  if (session.connection !== null && session.codexThreadId !== null) {
    try {
      const response = await session.connection.request({
        method: "thread/backgroundTerminals/list",
        params: { threadId: session.codexThreadId },
        resultSchema: backgroundTerminalsListSchema,
        timeoutMs: INTERRUPT_SETTLE_TIMEOUT_MS,
      });
      activeIds = new Set(response.data.map((entry) => entry.itemId));
      fullListing = response.nextCursor == null;
    } catch {
      // Older Codex or exited process: fall through with empty listing.
    }
  }

  const deltas: ThreadDelta[] = [];
  for (const itemId of candidateIds) {
    const exec = session.runningExecs.get(itemId);
    if (!exec) continue;

    if (exec.shown) {
      if (!fullListing || activeIds.has(itemId)) continue;
      session.runningExecs.delete(itemId);
      deltas.push(
        makeBackgroundExecDelta(itemId, "completed", {
          summary: "Ended; Codex sent no exit code",
        }),
      );
      continue;
    }

    if (!activeIds.has(itemId)) {
      if (!exec.spawned) session.runningExecs.delete(itemId);
      continue;
    }

    exec.shown = true;
    deltas.push(makeBackgroundExecDelta(itemId, "running", { providerTurnId }));
  }

  sendThreadDeltas(state, session, deltas);
}

/** Track commands that outlive their turn so background tasks stay visible (#1774). */
export function trackBackgroundExecs(
  state: CodexBridgeState,
  session: CodexBridgeSession,
  method: string,
  params: unknown,
): ThreadDelta[] {
  if (!EXEC_TRACKED_METHODS.has(method)) return [];

  const parsed = execNotificationSchema.safeParse(params);
  if (!parsed.success || parsed.data.threadId !== session.codexThreadId) {
    return [];
  }

  const { turnId, turn, item, itemId } = parsed.data;

  if (method === "item/commandExecution/terminalInteraction") {
    const exec = session.runningExecs.get(itemId ?? "");
    if (exec) exec.spawned = true;
    return [];
  }

  if (method === "turn/completed" && turn !== undefined) {
    if (turn.status === "interrupted") {
      for (const [id, exec] of session.runningExecs) {
        if (!exec.shown && exec.turnId === turn.id) {
          session.runningExecs.delete(id);
        }
      }
      return [];
    }

    const deltas: ThreadDelta[] = [];
    const trackedIds = Array.from(session.runningExecs.keys());
    for (const [id, exec] of session.runningExecs) {
      if (exec.shown || !exec.spawned) continue;
      exec.shown = true;
      deltas.push(
        makeBackgroundExecDelta(id, "running", { providerTurnId: turn.id }),
      );
    }
    if (trackedIds.length > 0) {
      void reconcileBackgroundTerminals(state, session, trackedIds, turn.id);
    }
    return deltas;
  }

  if (!item) return [];

  if (method === "item/started") {
    session.runningExecs.set(item.id, {
      turnId,
      spawned: Boolean(item.processId),
      shown: false,
    });
    return [];
  }

  const existing = session.runningExecs.get(item.id);
  if (!existing) return [];
  session.runningExecs.delete(item.id);
  if (!existing.shown) return [];

  const exitCode = item.exitCode ?? null;
  return [
    makeBackgroundExecDelta(item.id, exitCode === 0 ? "completed" : "failed", {
      summary: `Exited with code ${exitCode ?? "unknown"}`,
    }),
  ];
}

export function endShownExecs(
  state: CodexBridgeState,
  session: CodexBridgeSession,
  taskStatus: "failed" | "stopped",
  error: string,
): void {
  const closed: ThreadDelta[] = [];
  for (const [itemId, exec] of session.runningExecs) {
    if (exec.shown) {
      closed.push(makeBackgroundExecDelta(itemId, taskStatus, { error }));
    }
  }
  session.runningExecs.clear();
  sendThreadDeltas(state, session, closed);
}

export async function endBackgroundTerminals(
  connection: CodexAppServerConnection,
  codexThreadId: string,
): Promise<boolean> {
  try {
    await connection.request({
      method: "thread/backgroundTerminals/clean",
      params: { threadId: codexThreadId },
      resultSchema: ignoredResultSchema,
      timeoutMs: INTERRUPT_SETTLE_TIMEOUT_MS,
    });
    return true;
  } catch {
    return false;
  }
}
