import {
  getThreadEventScopeTurnId,
  requireThreadEventScopeTurnId,
  type ClientTurnRequestId,
  type PromptInput,
  type PromptTextMention,
  type ThreadEvent,
} from "@cloudroom/domain";
import { assertNever } from "./utils.js";

export interface EventMeta {
  id: string;
  seq: number;
  createdAt: number;
}

export interface ThreadEventWithMeta {
  event: ThreadEvent;
  meta: EventMeta;
}

export interface AcceptedClientRequest {
  meta: EventMeta;
  turnId: string;
}

export interface AcceptedClientRequestContext {
  acceptedClientRequestEvents: readonly ThreadEventWithMeta[];
  rejectedClientRequestEvents: readonly ThreadEventWithMeta[];
}

export const EMPTY_ACCEPTED_CLIENT_REQUEST_CONTEXT: AcceptedClientRequestContext =
  {
    acceptedClientRequestEvents: [],
    rejectedClientRequestEvents: [],
  };

export function orderEvents(
  events: readonly ThreadEventWithMeta[],
): readonly ThreadEventWithMeta[] {
  for (let i = 1; i < events.length; i += 1) {
    if (events[i - 1]!.meta.seq > events[i]!.meta.seq) {
      return [...events].sort((a, b) => a.meta.seq - b.meta.seq);
    }
  }
  return events;
}

/**
 * When the server loses the host it ends the running turn itself: an
 * `interrupted` turn/completed, a system/error and a `host-connection-lost`
 * interruption, written together. A turn it already ended gets only the last
 * two. If the host later reports that turn `completed`, it never stopped: the
 * server settles it, so those go and the rest shows (#2636). Any other late
 * event, like a warning or a native `interrupted` end, leaves the error, as the
 * thread stays failed. Takes ordered events.
 */
export function dropRecoveredHostLossEndings(
  events: readonly ThreadEventWithMeta[],
): readonly ThreadEventWithMeta[] {
  // Every unrecovered ending of a turn: it can lose its host again before sending anything.
  const endingsByTurnId = new Map<string, number[]>();
  const dropped = new Set<number>();
  let rootTurnId: string | undefined;
  for (const [index, { event }] of events.entries()) {
    if (event.type === "turn/started" && !event.parentToolCallId) {
      rootTurnId = getThreadEventScopeTurnId(event.scope);
    }
    if (event.type === "system/thread/interrupted") {
      const completed = events[index - 2]?.event;
      const withCompleted =
        completed?.type === "turn/completed" &&
        completed.status === "interrupted";
      const turnId = withCompleted
        ? requireThreadEventScopeTurnId(completed)
        : rootTurnId;
      if (
        event.cause === "host-connection-lost" &&
        events[index - 1]?.event.type === "system/error" &&
        turnId !== undefined
      ) {
        const ending = withCompleted
          ? [index - 2, index - 1, index]
          : [index - 1, index];
        endingsByTurnId.set(turnId, [
          ...(endingsByTurnId.get(turnId) ?? []),
          ...ending,
        ]);
      }
      continue;
    }
    if (event.type !== "turn/completed" || event.status !== "completed") {
      continue;
    }
    const turnId = requireThreadEventScopeTurnId(event);
    const endings = endingsByTurnId.get(turnId);
    if (endings === undefined) continue;
    endingsByTurnId.delete(turnId);
    for (const i of endings) dropped.add(i);
  }
  return dropped.size === 0
    ? events
    : events.filter((_, index) => !dropped.has(index));
}

const TURN_PROGRESS_EVENT_TYPES: ReadonlySet<ThreadEvent["type"]> = new Set([
  "item/started",
  "item/agentMessage/delta",
  "item/commandExecution/outputDelta",
  "item/fileChange/outputDelta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
  "item/plan/delta",
  "item/mcpToolCall/progress",
  "item/toolCall/progress",
  "turn/plan/updated",
  "turn/diff/updated",
]);

function isTurnRecoveryEvent(event: ThreadEvent): boolean {
  return (
    TURN_PROGRESS_EVENT_TYPES.has(event.type) ||
    (event.type === "turn/completed" && event.status === "completed") ||
    (event.type === "item/completed" &&
      !("status" in event.item && event.item.status === "interrupted"))
  );
}

/**
 * Advisory stall warnings (`provider_turn_silent`, `provider_turn_start_timeout`)
 * never stop a turn. Drop them once the turn starts, makes real progress, or
 * completes cleanly — including legacy thread-scoped warnings. Takes ordered events.
 */
export function dropRecoveredStallWarnings(
  events: readonly ThreadEventWithMeta[],
): readonly ThreadEventWithMeta[] {
  const silentByTurnId = new Map<string, number[]>();
  let pendingStartWarnings: number[] = [];
  const dropped = new Set<number>();
  let rootTurnId: string | undefined;

  const dropSilent = (key: string) => {
    const indices = silentByTurnId.get(key);
    if (!indices) return;
    for (const i of indices) dropped.add(i);
    silentByTurnId.delete(key);
  };

  for (const [index, { event }] of events.entries()) {
    const isChild =
      "parentToolCallId" in event && Boolean(event.parentToolCallId);
    const scopeTurnId = getThreadEventScopeTurnId(event.scope);

    if (
      event.type === "turn/started" &&
      !isChild &&
      scopeTurnId !== undefined
    ) {
      rootTurnId = scopeTurnId;
      silentByTurnId.delete("");
      for (const i of pendingStartWarnings) dropped.add(i);
      pendingStartWarnings = [];
      continue;
    }

    if (event.type === "system/error") {
      if (event.code === "provider_turn_start_timeout") {
        pendingStartWarnings.push(index);
      } else if (event.code === "provider_turn_silent") {
        const key = scopeTurnId ?? rootTurnId ?? "";
        silentByTurnId.set(key, [...(silentByTurnId.get(key) ?? []), index]);
      } else if (event.code === "provider_turn_start_failed") {
        pendingStartWarnings = [];
      }
      continue;
    }

    if (
      event.type === "system/thread/interrupted" ||
      event.type === "client/turn/rejected"
    ) {
      pendingStartWarnings = [];
      if (event.type === "system/thread/interrupted") silentByTurnId.delete("");
      continue;
    }

    if (!isChild && scopeTurnId !== undefined) rootTurnId = scopeTurnId;
    if (scopeTurnId !== undefined && isTurnRecoveryEvent(event)) {
      dropSilent(scopeTurnId);
      dropSilent("");
    }
    if (
      event.type === "turn/completed" &&
      !isChild &&
      scopeTurnId === rootTurnId
    ) {
      rootTurnId = undefined;
    }
  }

  return dropped.size === 0
    ? events
    : events.filter((_, index) => !dropped.has(index));
}

export function buildAcceptedClientRequestById(
  context: AcceptedClientRequestContext,
  events: readonly ThreadEventWithMeta[],
): Map<ClientTurnRequestId, AcceptedClientRequest> {
  const byId = new Map<ClientTurnRequestId, AcceptedClientRequest>();
  const scan = (list: readonly ThreadEventWithMeta[]) => {
    for (const { event, meta } of list) {
      if (event.type !== "turn/input/accepted") continue;
      if (byId.has(event.clientRequestId)) continue;
      byId.set(event.clientRequestId, {
        meta,
        turnId: requireThreadEventScopeTurnId({
          type: event.type,
          scope: event.scope,
        }),
      });
    }
  };
  scan(events);
  scan(context.acceptedClientRequestEvents);
  return byId;
}

export interface RejectedClientRequest {
  meta: EventMeta;
  reason?: string;
}

export function buildRejectedClientRequestById(
  context: AcceptedClientRequestContext,
  events: readonly ThreadEventWithMeta[],
): Map<ClientTurnRequestId, RejectedClientRequest> {
  const byId = new Map<ClientTurnRequestId, RejectedClientRequest>();
  const scan = (list: readonly ThreadEventWithMeta[]) => {
    for (const { event, meta } of list) {
      if (event.type === "client/turn/rejected" && !byId.has(event.requestId)) {
        byId.set(event.requestId, {
          meta,
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
        });
      }
    }
  };
  scan(events);
  scan(context.rejectedClientRequestEvents);
  return byId;
}

export function getEventTurnId(event: ThreadEvent): string | undefined {
  return getThreadEventScopeTurnId(event.scope);
}

export function getEventProviderThreadId(
  event: ThreadEvent,
): string | undefined {
  switch (event.type) {
    case "thread/identity":
    case "turn/started":
    case "turn/input/accepted":
    case "thread/name/updated":
    case "thread/compacted":
    case "thread/context/cleared":
    case "thread/goal/updated":
    case "thread/goal/cleared":
    case "item/started":
    case "item/completed":
    case "item/backgroundTask/progress":
    case "item/backgroundTask/completed":
    case "item/delegation/progress":
    case "item/delegation/completed":
    case "item/agentMessage/delta":
    case "item/commandExecution/outputDelta":
    case "item/fileChange/outputDelta":
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta":
    case "item/plan/delta":
    case "item/mcpToolCall/progress":
    case "item/toolCall/progress":
    case "thread/tokenUsage/updated":
    case "thread/contextWindowUsage/updated":
    case "turn/plan/updated":
    case "turn/diff/updated":
    case "provider/error":
    case "provider/warning":
    case "provider/modelFallback":
    case "provider/rateLimits/updated":
    case "provider.env-resolved":
    case "thread/extensionState/updated":
    case "provider/unhandled":
      return event.providerThreadId;
    case "turn/completed":
      return event.providerThreadId ?? undefined;
    case "thread/started":
    case "client/thread/start":
    case "client/turn/requested":
    case "client/turn/rejected":
    case "client/turn/start":
    case "system/error":
    case "system/manager/user_message":
    case "system/thread/interrupted":
    case "system/operation":
    case "system/interaction/lifecycle":
    case "system/permissionGrant/lifecycle":
    case "system/userQuestion/lifecycle":
    case "system/thread-provisioning":
    case "system/provider-turn-watchdog":
      return undefined;
    default:
      return assertNever(event);
  }
}

export function getEventParentToolCallId(
  event: ThreadEvent,
): string | undefined {
  switch (event.type) {
    case "item/started":
    case "item/completed":
    case "item/backgroundTask/progress":
    case "item/backgroundTask/completed":
    case "item/delegation/progress":
    case "item/delegation/completed":
      return event.item.parentToolCallId;
    case "item/agentMessage/delta":
    case "item/commandExecution/outputDelta":
    case "item/fileChange/outputDelta":
    case "item/reasoning/summaryTextDelta":
    case "item/reasoning/textDelta":
    case "item/plan/delta":
    case "item/mcpToolCall/progress":
    case "item/toolCall/progress":
    case "provider/unhandled":
    case "turn/started":
      return event.parentToolCallId;
    case "thread/started":
    case "thread/identity":
    case "turn/completed":
    case "turn/input/accepted":
    case "thread/name/updated":
    case "thread/compacted":
    case "thread/context/cleared":
    case "thread/goal/updated":
    case "thread/goal/cleared":
    case "thread/tokenUsage/updated":
    case "thread/contextWindowUsage/updated":
    case "turn/plan/updated":
    case "turn/diff/updated":
    case "provider/error":
    case "provider/warning":
    case "provider/modelFallback":
    case "provider/rateLimits/updated":
    case "provider.env-resolved":
    case "thread/extensionState/updated":
    case "client/thread/start":
    case "client/turn/requested":
    case "client/turn/rejected":
    case "client/turn/start":
    case "system/error":
    case "system/manager/user_message":
    case "system/thread/interrupted":
    case "system/operation":
    case "system/interaction/lifecycle":
    case "system/permissionGrant/lifecycle":
    case "system/userQuestion/lifecycle":
    case "system/thread-provisioning":
    case "system/provider-turn-watchdog":
      return undefined;
    default:
      return assertNever(event);
  }
}

export interface ParsedPromptInput {
  text: string;
  webImages: number;
  localImages: number;
  localFiles: number;
  imageUrls: string[];
  localImagePaths: string[];
  localFilePaths: string[];
  mentions: PromptTextMention[];
}

export function parsePromptInput(
  input: ReadonlyArray<PromptInput> | undefined,
): ParsedPromptInput | null {
  if (!Array.isArray(input) || input.length === 0) return null;

  const textParts: string[] = [];
  const imageUrls: string[] = [];
  const localImagePaths: string[] = [];
  const localFilePaths: string[] = [];
  const mentions: PromptTextMention[] = [];
  let webImages = 0;
  let localImages = 0;
  let localFiles = 0;
  let offset = 0;

  for (const part of input) {
    if (part.visibility === "agent-only") continue;
    switch (part.type) {
      case "text":
        if (part.text.length > 0) {
          if (part.mentions) {
            for (const m of part.mentions) {
              if (m.start >= 0 && m.end > m.start && m.end <= part.text.length) {
                mentions.push({
                  ...m,
                  start: offset + m.start,
                  end: offset + m.end,
                });
              }
            }
          }
          textParts.push(part.text);
          offset += part.text.length;
        }
        break;
      case "image":
        webImages += 1;
        if (part.url.length > 0) imageUrls.push(part.url);
        break;
      case "localImage":
        localImages += 1;
        if (part.path.length > 0) localImagePaths.push(part.path);
        break;
      case "localFile":
        localFiles += 1;
        if (part.path.length > 0) localFilePaths.push(part.path);
        break;
    }
  }

  const text = textParts.join("");
  if (!text && webImages === 0 && localImages === 0 && localFiles === 0) {
    return null;
  }
  return {
    text,
    webImages,
    localImages,
    localFiles,
    imageUrls,
    localImagePaths,
    localFilePaths,
    mentions,
  };
}

export interface BufferedTextIdentity {
  itemId: string;
  kind: "assistant" | "reasoning";
  parentToolCallId: string | null;
  turnId: string;
}

export function bufferedTextKey(id: BufferedTextIdentity): string {
  return `kind:${id.kind}|turn:${id.turnId}|parent:${id.parentToolCallId ?? "root"}|item:${id.itemId}`;
}

export function resolveBufferedTextIdentity(
  event: ThreadEvent,
  kind: "assistant" | "reasoning",
  turnIdOverride?: string,
  parentToolCallIdOverride?: string,
): BufferedTextIdentity | null {
  const turnId = turnIdOverride ?? getEventTurnId(event);
  if (!turnId) return null;

  let itemId: string | null = null;
  if (kind === "assistant") {
    if (
      event.type === "item/agentMessage/delta" ||
      event.type === "item/plan/delta"
    ) {
      itemId = event.itemId;
    } else if (
      event.type === "item/completed" &&
      (event.item.type === "agentMessage" || event.item.type === "plan")
    ) {
      itemId = event.item.id;
    }
  } else {
    if (
      event.type === "item/reasoning/summaryTextDelta" ||
      event.type === "item/reasoning/textDelta"
    ) {
      itemId = event.itemId;
    } else if (
      (event.type === "item/started" || event.type === "item/completed") &&
      event.item.type === "reasoning"
    ) {
      itemId = event.item.id;
    }
  }
  if (itemId === null) return null;

  return {
    itemId,
    kind,
    parentToolCallId:
      parentToolCallIdOverride ?? getEventParentToolCallId(event) ?? null,
    turnId,
  };
}
