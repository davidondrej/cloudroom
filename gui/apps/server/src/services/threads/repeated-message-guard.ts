import { createHash } from "node:crypto";
import type { PromptInput } from "@cloudroom/domain";
import { ApiError } from "../../errors.js";

/**
 * Rate-limit runaway scripts or agents repeating the exact same message to a
 * thread (#264), without parking stuck cards in the queue.
 *
 * Allows up to {@link REPEATED_MESSAGE_LIMIT} identical automated sends within
 * {@link REPEATED_MESSAGE_WINDOW_MS}. Further copies return 429 until
 * {@link REPEATED_MESSAGE_COOLDOWN_MS} of quiet passes, the sender sends a
 * different message, or a person sends from the app.
 */
export const REPEATED_MESSAGE_LIMIT = 7;
export const REPEATED_MESSAGE_WINDOW_MS = 5 * 60_000;
export const REPEATED_MESSAGE_COOLDOWN_MS = 90_000;
export const AUTOMATION_RUN_HEADER = "x-cloudroom-automation-run-id";
export const MAX_TRACKED_REPEAT_SCOPES = 512;

const LOOP_PROMPT_PREFIXES = [
  "[room-cli automation due:",
  '[Cloudroom automation "',
];

interface RepeatStreak {
  threadId: string;
  signature: string;
  sentAt: number[];
  blockedUntil: number | null;
}

const streaksByDb = new WeakMap<object, Map<string, RepeatStreak>>();

function getStreakMap(db: object): Map<string, RepeatStreak> {
  let map = streaksByDb.get(db);
  if (!map) {
    map = new Map();
    streaksByDb.set(db, map);
  }
  return map;
}

function pruneToCapacity(map: Map<string, RepeatStreak>, now: number): void {
  if (map.size < MAX_TRACKED_REPEAT_SCOPES) return;
  const cutoff = now - REPEATED_MESSAGE_WINDOW_MS;
  for (const [scope, streak] of map) {
    const inCooldown =
      streak.blockedUntil !== null && now < streak.blockedUntil;
    const latest = streak.sentAt.at(-1) ?? -Infinity;
    if (!inCooldown && latest < cutoff) {
      map.delete(scope);
    }
  }
  while (map.size >= MAX_TRACKED_REPEAT_SCOPES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function messageSignature(input: readonly PromptInput[]): string | null {
  const visible = input.filter(
    (block) => block.type !== "text" || block.visibility !== "agent-only",
  );
  const text = visible
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");
  if (text.trim() === "") return null;
  if (LOOP_PROMPT_PREFIXES.some((prefix) => text.startsWith(prefix))) {
    return null;
  }
  return createHash("sha256").update(JSON.stringify(visible)).digest("base64");
}

function limitError(): ApiError {
  const minutes = Math.round(REPEATED_MESSAGE_WINDOW_MS / 60_000);
  const cooldownSeconds = Math.round(REPEATED_MESSAGE_COOLDOWN_MS / 1_000);
  return new ApiError(
    429,
    "repeated_message_limited",
    `This exact message was already sent ${REPEATED_MESSAGE_LIMIT} times in the last ${minutes} minutes. Stop resending it for ${cooldownSeconds} seconds, or change the message.`,
  );
}

export function readAutomationRunIdHeader(
  value: string | undefined,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed.slice(0, 128) : undefined;
}

export function clearRepeatedMessageStreaks(
  db: object,
  threadId: string,
): void {
  const map = streaksByDb.get(db);
  if (!map) return;
  for (const [scope, streak] of map) {
    if (streak.threadId === threadId) {
      map.delete(scope);
    }
  }
}

export interface RepeatedMessageSendArgs {
  automationRunId?: string | null;
  fromComposer?: boolean;
  input: readonly PromptInput[];
  senderThreadId?: string | null;
  threadId: string;
}

/**
 * Reserve one automated send against the thread's repeat limit. Throws 429 on
 * runaway repeats. Returns a rollback function to undo the reservation if the
 * send fails before being accepted.
 */
export function reserveRepeatedMessageSend(
  db: object,
  args: RepeatedMessageSendArgs,
): () => void {
  if (args.fromComposer) return () => {};

  const signature = messageSignature(args.input);
  if (signature === null) return () => {};

  const map = getStreakMap(db);
  const now = Date.now();
  const sender =
    args.senderThreadId && args.senderThreadId !== args.threadId
      ? args.senderThreadId
      : "";
  const run = args.automationRunId?.trim() ?? "";
  // Distinct script loop runs (ROOM_AUTOMATION_RUN_ID) get separate scopes so
  // scheduled monitor ticks never collide, while a loop inside one run still trips.
  const scope = `${args.threadId}\0${sender}\0${run}`;

  const previous = map.get(scope);
  if (previous && previous.signature === signature) {
    // Refresh insertion order so active scopes are not evicted first.
    map.delete(scope);
    map.set(scope, previous);

    if (previous.blockedUntil !== null) {
      if (now < previous.blockedUntil) {
        previous.blockedUntil = now + REPEATED_MESSAGE_COOLDOWN_MS;
        throw limitError();
      }
      previous.sentAt = [];
      previous.blockedUntil = null;
    }

    const cutoff = now - REPEATED_MESSAGE_WINDOW_MS;
    const recent = previous.sentAt.filter((ts) => ts >= cutoff);
    if (recent.length >= REPEATED_MESSAGE_LIMIT) {
      previous.sentAt = recent;
      previous.blockedUntil = now + REPEATED_MESSAGE_COOLDOWN_MS;
      throw limitError();
    }
    recent.push(now);
    previous.sentAt = recent;
    return () => {
      if (map.get(scope) !== previous) return;
      const idx = previous.sentAt.lastIndexOf(now);
      if (idx !== -1) previous.sentAt.splice(idx, 1);
      if (previous.sentAt.length < REPEATED_MESSAGE_LIMIT) {
        previous.blockedUntil = null;
      }
      if (previous.sentAt.length === 0 && previous.blockedUntil === null) {
        map.delete(scope);
      }
    };
  }

  pruneToCapacity(map, now);
  const next: RepeatStreak = {
    threadId: args.threadId,
    signature,
    sentAt: [now],
    blockedUntil: null,
  };
  map.set(scope, next);
  return () => {
    if (map.get(scope) !== next) return;
    const idx = next.sentAt.lastIndexOf(now);
    if (idx !== -1) next.sentAt.splice(idx, 1);
    if (next.sentAt.length < REPEATED_MESSAGE_LIMIT) {
      next.blockedUntil = null;
    }
    if (next.sentAt.length === 0) {
      if (previous) map.set(scope, previous);
      else map.delete(scope);
    }
  };
}

export async function withRepeatedMessageGuard<T>(
  db: object,
  args: RepeatedMessageSendArgs,
  run: () => Promise<T>,
): Promise<T> {
  if (args.fromComposer) {
    const result = await run();
    clearRepeatedMessageStreaks(db, args.threadId);
    return result;
  }
  const release = reserveRepeatedMessageSend(db, args);
  try {
    return await run();
  } catch (error) {
    release();
    throw error;
  }
}
