import { defineRpcContract, type RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";

export const REPLY_SEED_PREFIX =
  "Replying to this earlier message in the conversation:\n\n";

export const EMPTY_FORK_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const EMPTY_FORK_SWEEP_PAGE_SIZE = 100;

const KEPT_PREFIX = "kept-fork:";
const nonEmpty = z.string().trim().min(1);
const reasoningLevels = z.enum([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
  "ultracode",
]);

export interface SideChatTimelineRowLike {
  kind: string;
  text?: string;
  role?: string;
  children?: readonly SideChatTimelineRowLike[] | null;
}

export function resolveReplySeedText(anchorText: string): string | null {
  const trimmed = anchorText.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function timelineRowsContainUserMessage(
  rows: readonly SideChatTimelineRowLike[],
): boolean {
  const stack: SideChatTimelineRowLike[] = [];
  const pushDefined = (list: readonly SideChatTimelineRowLike[]) => {
    for (let i = 0; i < list.length; i += 1) {
      if (i in list && list[i] != null) stack.push(list[i]!);
    }
  };
  pushDefined(rows);
  while (stack.length > 0) {
    const row = stack.pop()!;
    if (row.kind === "conversation") {
      if (row.role === "user") return true;
    } else if (row.kind === "turn" && row.children) {
      pushDefined(row.children);
    }
  }
  return false;
}

export const sideChatRpcContract = defineRpcContract({
  createSideChat: {
    input: z.strictObject({
      sourceThreadId: nonEmpty,
      anchorText: z.string(),
      providerId: nonEmpty.optional(),
      model: nonEmpty.optional(),
      reasoningLevel: reasoningLevels.optional(),
    }),
    output: z.strictObject({ threadId: z.string() }),
  },
  sendToMain: {
    input: z.strictObject({
      sourceThreadId: nonEmpty,
      senderThreadId: nonEmpty,
      text: nonEmpty,
    }),
    output: z.strictObject({ ok: z.literal(true) }),
  },
});

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatCreatedAt(timestamp: number): string {
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? String(timestamp) : date.toISOString();
}

async function tryCheckFork(
  room: RoomPluginApi,
  threadId: string,
  createdAt: number,
): Promise<"archived" | "kept" | "retry"> {
  let step = "timeline read failed";
  try {
    const timeline = await room.sdk.threads.timeline({
      threadId,
      includeNestedRows: "true",
    });
    if (
      timeline.timelinePage?.hasOlderRows === true ||
      timeline.contextBoundarySeq != null ||
      timelineRowsContainUserMessage(timeline.rows)
    ) {
      return "kept";
    }

    step = "queued-message read failed";
    const queued = await room.sdk.threads.queuedMessages.list({ threadId });
    if (queued.length > 0) return "kept";

    step = "archive failed";
    await room.sdk.threads.archive({ threadId });
  } catch (error) {
    room.log.warn(
      `empty-fork sweep skipped ${threadId} (${step}: ${formatError(error)})`,
    );
    return "retry";
  }

  room.log.info(
    `empty-fork sweep archived ${threadId} (no user messages, created ${formatCreatedAt(createdAt)})`,
  );
  return "archived";
}

async function sweepEmptyForks(room: RoomPluginApi): Promise<void> {
  const now = Date.now();
  const cachedKept = new Set(await room.storage.kv.list(KEPT_PREFIX));
  const liveKept = new Set<string>();
  const seen = new Set<string>();

  for (let offset = 0; ;) {
    const page = await room.sdk.threads.list({
      includeHidden: true,
      originKind: "fork",
      originPluginId: room.pluginId,
      archived: false,
      limit: EMPTY_FORK_SWEEP_PAGE_SIZE,
      offset,
    });

    let archived = 0;
    for (const thread of page) {
      if (
        thread.originKind !== "fork" ||
        thread.originPluginId !== room.pluginId ||
        thread.visibility !== "hidden" ||
        thread.archivedAt !== null ||
        seen.has(thread.id)
      ) {
        continue;
      }
      seen.add(thread.id);

      const keptKey = `${KEPT_PREFIX}${thread.id}`;
      if (cachedKept.has(keptKey)) {
        liveKept.add(keptKey);
        continue;
      }
      if (
        !Number.isFinite(thread.createdAt) ||
        now - thread.createdAt <= EMPTY_FORK_MAX_AGE_MS
      ) {
        continue;
      }

      const verdict = await tryCheckFork(room, thread.id, thread.createdAt);
      if (verdict === "archived") {
        archived += 1;
      } else if (verdict === "kept") {
        await room.storage.kv.set(keptKey, true);
        liveKept.add(keptKey);
      }
    }

    if (page.length < EMPTY_FORK_SWEEP_PAGE_SIZE) break;
    offset += page.length - archived;
  }

  for (const key of cachedKept) {
    if (!liveKept.has(key)) await room.storage.kv.delete(key);
  }
}

export default async function plugin(room: RoomPluginApi): Promise<void> {
  room.rpc.register(sideChatRpcContract, {
    async createSideChat(input) {
      const seed = resolveReplySeedText(input.anchorText);
      const fork = await room.sdk.threads.fork({
        sourceThreadId: input.sourceThreadId,
        fresh: true,
        visibility: "hidden",
        ...(input.providerId && { providerId: input.providerId }),
        ...(input.model && { model: input.model }),
        ...(input.reasoningLevel && { reasoningLevel: input.reasoningLevel }),
        ...(seed && {
          agentContextSeed: [
            {
              type: "text",
              text: `${REPLY_SEED_PREFIX}${seed}`,
              mentions: [],
              visibility: "agent-only",
            },
          ],
        }),
      });
      return { threadId: fork.id };
    },
    async sendToMain({ sourceThreadId, senderThreadId, text }) {
      await room.sdk.threads.queuedMessages.create({
        threadId: sourceThreadId,
        input: [{ type: "text", text, mentions: [] }],
        senderThreadId,
      });
      return { ok: true as const };
    },
  });

  room.background.schedule("empty-fork-cleanup", "13 * * * *", () =>
    sweepEmptyForks(room),
  );
}
