import {
  defineRpcContract,
  type PluginCliContext,
  type RoomPluginApi,
} from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { DEFAULT_MAXIMUM_WAIT_MS, decideRetry } from "./retry-policy.js";

const MAX_WAIT_MS: Record<string, number | null> = {
  "6 hours": DEFAULT_MAXIMUM_WAIT_MS,
  "24 hours": 24 * 60 * 60 * 1_000,
  "No limit": null,
};

const CLI_USAGE =
  "Usage: room-cli provider-retry <status|cancel|retry> [thread-id] [--json]\n";

type CliCommand = "status" | "cancel" | "retry";
type QueuedRetry = {
  id: string;
  threadId: string;
  sendAt: number | null;
  failureReason: string | null;
};

const agentsSchema = z.array(
  z.object({ providerId: z.string(), model: z.string(), reasoningLevel: z.string() }),
);
const refusalFallbackSchema = z.enum(["off", "uncensored", "gemini"]);

export const loopFallbackRpcContract = defineRpcContract({
  /** Loops at a plan limit (switch + ordered agents) and opt-in soft-refusal fallback. The website keeps and checks all three. */
  loopFallback: {
    input: z
      .object({
        fallback: z.boolean().optional(),
        agents: agentsSchema.optional(),
        refusalFallback: refusalFallbackSchema.optional(),
      })
      .strict(),
    output: z
      .object({
        fallback: z.boolean(),
        agents: agentsSchema,
        refusalFallback: refusalFallbackSchema,
      })
      .strict(),
  },
});

function parseMaximumWait(label: string): number | null {
  if (!Object.hasOwn(MAX_WAIT_MS, label)) {
    throw new Error(
      `Unsupported maximum provider retry wait: ${String(label)}`,
    );
  }
  return MAX_WAIT_MS[label]!;
}

const toJson = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * Core's reasons for a start it put back on the queue (queue-waits.ts): refused
 * while another turn ran (#1584), or never confirmed by a computer that
 * disconnected (#2279). At attempt 2 that start was no retry but a user's or
 * parent's message, so it is theirs to send or delete, not a retry to cancel.
 */
const REQUEUED_SEND_REASONS = new Set([
  "Another turn was running",
  "Computer disconnected",
]);

const isActionable = (row: QueuedRetry) =>
  row.id.trim().length > 0 && row.threadId.trim().length > 0;

const isNotFound = (error: unknown) =>
  (error as { status?: unknown } | null)?.status === 404;

const retryCount = (count: number) =>
  `${count} provider ${count === 1 ? "retry" : "retries"}`;

interface RetryCancellation {
  /** Rows this call deleted. Core's drain consumes a row to send it, so a deleted one never runs. */
  cancelled: string[];
  /** Rows gone before the delete reached them: sent by the drain, or removed by something else. */
  missed: string[];
  /** Retries still queued afterwards, such as one scheduled while this ran. */
  remaining: string[];
  /** The thread's queued messages a drain is sending right now. The list can't show them, so one may be a retry. */
  dispatching: number;
}

/** Why a retry of the thread can still run after `cancel`, one line each; empty when none can. */
function cancelProblems(
  threadId: string,
  { missed, remaining, dispatching }: RetryCancellation,
): string[] {
  const problems: string[] = [];
  if (missed.length > 0)
    problems.push(
      `${retryCount(missed.length)} left the queue before cancel reached ${missed.length === 1 ? "it" : "them"}, and may already be running.`,
    );
  if (remaining.length > 0)
    problems.push(
      `${retryCount(remaining.length)} still queued for ${threadId}: ${remaining.join(", ")}.`,
    );
  if (dispatching > 0)
    problems.push(
      `Cloudroom is sending ${dispatching === 1 ? "a queued message" : `${dispatching} queued messages`} to ${threadId} right now, which may ${dispatching === 1 ? "be" : "include"} a retry.`,
    );
  return problems;
}

function formatStatusRow({
  id,
  threadId,
  sendAt,
  failureReason,
}: QueuedRetry): string {
  if (failureReason !== null) {
    return `${threadId}\t${id}\tfailed, \`room-cli thread queue send ${threadId} ${id}\` sends it again: ${failureReason}`;
  }
  const at = sendAt === null ? null : new Date(sendAt);
  const state =
    at && !Number.isNaN(at.getTime())
      ? `retrying ${at.toISOString()}`
      : "pending";
  return `${threadId}\t${id}\t${state}`;
}

function parseCli(
  argv: string[],
  context: PluginCliContext,
):
  | {
      ok: true;
      command: CliCommand;
      json: boolean;
      threadId: string | undefined;
    }
  | { ok: false; stderr: string } {
  const [command, ...rest] = argv;
  if (command !== "status" && command !== "cancel" && command !== "retry") {
    return { ok: false, stderr: CLI_USAGE };
  }
  let json = false;
  let explicitId: string | undefined;
  for (const arg of rest) {
    if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("-") || explicitId !== undefined) {
      return { ok: false, stderr: CLI_USAGE };
    } else {
      explicitId = arg;
    }
  }
  const threadId = explicitId !== undefined ? explicitId : context.threadId;
  if (threadId !== undefined && threadId.trim().length === 0) {
    return {
      ok: false,
      stderr:
        command === "status"
          ? "A thread id must not be empty.\n"
          : `A thread id is required: room-cli provider-retry ${command} <thread-id>\n`,
    };
  }
  if (command !== "status" && threadId === undefined) {
    return {
      ok: false,
      stderr: `A thread id is required: room-cli provider-retry ${command} <thread-id>\n`,
    };
  }
  return { ok: true, command, json, threadId };
}

async function listRetries(
  room: RoomPluginApi,
  threadId?: string,
): Promise<QueuedRetry[]> {
  const rows = await room.sdk.threads.queue.list(
    threadId === undefined ? {} : { threadId },
  );
  return rows
    .filter(
      ({ payload, threadId: rowThreadId }) =>
        payload.kind === "retry" &&
        // A user's or parent's message core put back on the queue is not a retry (#3447).
        !(payload.attempt === 2 && REQUEUED_SEND_REASONS.has(payload.reason)) &&
        (threadId === undefined || rowThreadId === threadId),
    )
    .map(({ id, threadId: rowThreadId, sendAt, failureReason }) => ({
      id,
      threadId: rowThreadId,
      sendAt,
      failureReason,
    }));
}

/** Cancels every queued retry of the thread, not only the first (#3447), and reports what could still run. */
async function cancelRetries(
  room: RoomPluginApi,
  threadId: string,
  retries: QueuedRetry[],
): Promise<RetryCancellation> {
  const cancelled: string[] = [];
  const missed: string[] = [];
  for (const row of retries.filter(isActionable)) {
    try {
      await room.sdk.threads.queuedMessages.delete({
        threadId: row.threadId,
        queuedMessageId: row.id,
      });
      cancelled.push(row.id);
    } catch (error) {
      if (!isNotFound(error)) throw error;
      missed.push(row.id);
    }
  }
  const remaining = (await listRetries(room, threadId))
    .filter(isActionable)
    .map((row) => row.id);
  const thread = await room.sdk.threads
    .get({ threadId })
    .catch((error: unknown) => {
      if (isNotFound(error)) return null;
      throw error;
    });
  return {
    cancelled,
    missed,
    remaining,
    dispatching: thread?.dispatchingMessageCount ?? 0,
  };
}

export default async function plugin(room: RoomPluginApi) {
  const settings = room.settings.define({
    maximumWait: {
      type: "select",
      label: "Maximum automatic wait",
      description:
        "Do not schedule a subscription-limit retry when its reset is farther away than this.",
      options: Object.keys(MAX_WAIT_MS),
      default: "6 hours",
    },
  });
  let maximumWaitMs = parseMaximumWait((await settings.get()).maximumWait);
  settings.onChange((next) => {
    maximumWaitMs = parseMaximumWait(next.maximumWait);
  });

  room.events.on("turn.failed", async (event) => {
    const decision = decideRetry({
      failure: event,
      maximumWaitMs,
      now: Date.now(),
      random: Math.random(),
    });
    if (decision.kind !== "retry") return;
    try {
      await room.sdk.threads.retry({
        threadId: event.threadId,
        turnRequestId: event.requestId,
        sendAt: decision.sendAt,
        reason: decision.reason,
      });
    } catch (error) {
      room.log.debug(
        `Retry not scheduled for ${event.threadId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });

  room.rpc.register(loopFallbackRpcContract, {
    async loopFallback({ fallback, agents, refusalFallback }) {
      const saved = await room.sdk.cloudroom.automations({
        action: "settings",
        ...(fallback === undefined ? {} : { fallback }),
        ...(agents && {
          agents: agents.map(({ providerId: harness, model, reasoningLevel: reasoning }) => ({ harness, model, reasoning })),
        }),
        ...(refusalFallback === undefined
          ? {}
          : { refusal_fallback: refusalFallback }),
      });
      return {
        fallback: saved.fallback !== false,
        agents: (saved.agents ?? []).map(({ provider, model, reasoning }) => ({
          providerId: provider,
          model: model!,
          reasoningLevel: reasoning ?? "high",
        })),
        refusalFallback: saved.refusal_fallback ?? "off",
      };
    },
  });

  room.cli.register({
    name: "provider-retry",
    summary: "Manage pending automatic provider retries",
    commands: [
      {
        name: "status",
        summary: "Show pending automatic provider retries",
        usage: "room-cli provider-retry status [thread-id] [--json]",
      },
      {
        name: "cancel",
        summary: "Cancel a thread's pending automatic provider retries",
        usage: "room-cli provider-retry cancel <thread-id> [--json]",
      },
      {
        name: "retry",
        summary: "Send a pending provider retry now instead of waiting",
        usage: "room-cli provider-retry retry <thread-id> [--json]",
      },
    ],
    async run(argv, context) {
      const parsed = parseCli(argv, context);
      if (!parsed.ok) return { exitCode: 2, stderr: parsed.stderr };

      const retries = await listRetries(room, parsed.threadId);
      if (parsed.command === "status") {
        const stdout = parsed.json
          ? toJson({ retries })
          : retries.length === 0
            ? "No provider retries are pending.\n"
            : `${retries.map(formatStatusRow).join("\n")}\n`;
        return { exitCode: 0, stdout };
      }

      const threadId = parsed.threadId!;
      if (parsed.command === "cancel") {
        const result = await cancelRetries(room, threadId, retries);
        const problems = cancelProblems(threadId, result);
        const ok = result.cancelled.length > 0 && problems.length === 0;
        if (parsed.json) {
          return {
            exitCode: ok ? 0 : 1,
            stdout: toJson({ ok, threadId, ...result }),
          };
        }
        const lines = [
          result.cancelled.length > 0
            ? `Cancelled ${retryCount(result.cancelled.length)} for ${threadId}.`
            : problems.length === 0
              ? `No pending provider retry exists for ${threadId}.`
              : null,
          ...problems,
          problems.length > 0
            ? `Check with \`room-cli provider-retry status ${threadId}\`, or stop the thread and all its retries with \`room-cli thread stop ${threadId}\`.`
            : null,
        ].filter((line) => line !== null);
        const text = `${lines.join("\n")}\n`;
        return ok
          ? { exitCode: 0, stdout: text }
          : { exitCode: 1, stderr: text };
      }

      const target = retries.find(isActionable);
      if (!target) {
        return parsed.json
          ? { exitCode: 1, stdout: toJson({ ok: false, threadId }) }
          : {
              exitCode: 1,
              stderr: `No pending provider retry exists for ${threadId}.\n`,
            };
      }

      await room.sdk.threads.queuedMessages.send({
        threadId: target.threadId,
        queuedMessageId: target.id,
        mode: "auto",
      });
      const stdout = parsed.json
        ? toJson({ ok: true, threadId, queuedMessageId: target.id })
        : `Retrying ${threadId} now.\n`;
      return { exitCode: 0, stdout };
    },
  });
}
