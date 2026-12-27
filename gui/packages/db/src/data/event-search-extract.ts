import {
  parseStoredThreadEvent,
  type ThreadEvent,
  type ThreadEventItemType,
  type ThreadEventScope,
  type ThreadEventType,
} from "@cloudroom/domain";
import type { UpsertThreadSearchSegmentInput } from "./thread-search.js";

const LEGACY_CLIENT_REQUEST_SEQUENCE_KEY = ["clientRequest", "Sequence"].join(
  "",
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectVisiblePromptText(parts: readonly unknown[]): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (!isRecord(part)) {
      continue;
    }
    if (
      part.visibility !== "agent-only" &&
      part.type === "text" &&
      typeof part.text === "string"
    ) {
      chunks.push(part.text);
    }
  }
  return chunks.join("\n").trim();
}

export function canEventProduceSearchSegments(
  type: ThreadEventType,
  itemKind: ThreadEventItemType | null,
): boolean {
  if (
    type === "client/turn/requested" ||
    type === "system/manager/user_message"
  ) {
    return true;
  }
  if (type === "item/completed") {
    return itemKind === "agentMessage" || itemKind === null;
  }
  return false;
}

export interface ExtractEventSearchSegmentsArgs {
  data: unknown;
  itemKind: ThreadEventItemType | null;
  providerThreadId?: string | null;
  scope?: ThreadEventScope;
  sequence: number;
  threadId: string;
  type: ThreadEventType;
  validateEnvelope?: boolean;
}

function parseValidatedEvent(
  args: ExtractEventSearchSegmentsArgs,
  payload: Record<string, unknown>,
): ThreadEvent | null {
  if (!args.scope) {
    return null;
  }
  try {
    return parseStoredThreadEvent({
      data: payload,
      providerThreadId: args.providerThreadId ?? null,
      scope: args.scope,
      threadId: args.threadId,
      type: args.type,
    });
  } catch {
    return null;
  }
}

/** Single canonical switch mapping any stored or appended event to thread search segments. */
export function extractEventSearchSegments(
  args: ExtractEventSearchSegmentsArgs,
): UpsertThreadSearchSegmentInput[] {
  if (!canEventProduceSearchSegments(args.type, args.itemKind)) {
    return [];
  }

  let payload: unknown = args.data;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload);
    } catch {
      return [];
    }
  }
  if (!isRecord(payload)) {
    return [];
  }

  let sourceKind: UpsertThreadSearchSegmentInput["sourceKind"];
  let rawText: string;

  switch (args.type) {
    case "client/turn/requested": {
      if (args.validateEnvelope) {
        const parsed = parseValidatedEvent(args, payload);
        if (!parsed || parsed.type !== "client/turn/requested") {
          return [];
        }
        sourceKind = "user_message";
        rawText = collectVisiblePromptText(parsed.input);
        break;
      }
      if (!Array.isArray(payload.input)) {
        return [];
      }
      sourceKind = "user_message";
      rawText = collectVisiblePromptText(payload.input);
      break;
    }
    case "item/completed": {
      const item = payload.item;
      if (!isRecord(item) || item.type !== "agentMessage") {
        return [];
      }
      if (typeof item.text !== "string") {
        return [];
      }
      if (args.validateEnvelope) {
        if (Object.hasOwn(payload, LEGACY_CLIENT_REQUEST_SEQUENCE_KEY)) {
          return [];
        }
        const providerThreadId =
          args.providerThreadId ?? payload.providerThreadId;
        const hasValidBasicEnvelope =
          typeof providerThreadId === "string" &&
          typeof item.id === "string" &&
          args.scope?.kind === "turn" &&
          typeof args.scope.turnId === "string" &&
          args.scope.turnId.length > 0;
        if (!hasValidBasicEnvelope) {
          return [];
        }
        const hasOptionalFields =
          item.providerCheckpointId !== undefined ||
          item.presentation !== undefined ||
          item.parentToolCallId !== undefined;
        if (hasOptionalFields) {
          const parsed = parseValidatedEvent(args, payload);
          if (
            !parsed ||
            parsed.type !== "item/completed" ||
            parsed.item.type !== "agentMessage"
          ) {
            return [];
          }
          rawText = parsed.item.text;
        } else {
          rawText = item.text;
        }
      } else {
        rawText = item.text;
      }
      sourceKind = "assistant_message";
      break;
    }
    case "system/manager/user_message": {
      if (args.validateEnvelope) {
        const parsed = parseValidatedEvent(args, payload);
        if (!parsed || parsed.type !== "system/manager/user_message") {
          return [];
        }
        sourceKind = "system_message";
        rawText = parsed.text;
        break;
      }
      if (typeof payload.text !== "string") {
        return [];
      }
      sourceKind = "system_message";
      rawText = payload.text;
      break;
    }
    default:
      return [];
  }

  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return [];
  }
  return [
    {
      threadId: args.threadId,
      sourceKind,
      sourceKey: `event:${args.sequence}`,
      sourceSeq: args.sequence,
      text: trimmed,
    },
  ];
}
