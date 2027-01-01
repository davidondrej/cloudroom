import {
  LOCAL_BASH_TASK_TYPE,
  backgroundTaskItemStatus,
  providerRawEventSchema,
} from "@cloudroom/domain";
import type {
  ProviderErrorCategory,
  ProviderRawEvent,
  ThreadEventItemStatus,
  ThreadEventTurnStatus,
} from "@cloudroom/domain";
import type {
  DeltaNoTurnFallback,
  ThreadDelta,
} from "@cloudroom/provider-bridge-protocol";
import type { JsonRpcMessage } from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { ACP_UPDATE_METHOD } from "./bridge-protocol.js";
import type { AcpDialect } from "./dialect.js";
import { acpVisibilityMetadata } from "./visibility.js";
import type {
  AcpSessionUpdate,
  AcpStopReason,
  AcpToolCallUpdateEvent,
} from "./wire.js";

export interface AcpDeltaTranslationContext {
  threadId?: string;
}

export const STATUS_LESS_ITEM_TYPES: ReadonlySet<string> = new Set([
  "webFetch",
  "webSearch",
  "imageView",
]);

const STATUS_CODE_CATEGORIES: ReadonlyMap<number, ProviderErrorCategory> =
  new Map([
    [401, "unauthorized"],
    [402, "billing"],
    [403, "unauthorized"],
    [429, "rate-limit"],
    [503, "overloaded"],
    [529, "overloaded"],
  ]);

const ERROR_TEXT_RULES: readonly (readonly [RegExp, ProviderErrorCategory])[] =
  [
    [
      /\b429\b|rate[ _-]?limit|too many requests|usage limit|free limit reached|clinepass limit|FreeUsageLimitError|PROMOTION_MODEL_LIMIT_REACHED|free-models-per-day|USAGE_LIMIT|provider\.quota|(?:hit|reached) your (?:(?:weekly|daily|monthly|hourly|5-hour|session|usage|plan)\s+)?limit|hit (?:the credit limit|your spending cap)|out of usage|weekly (?:usage|pool|limit)/iu,
      "rate-limit",
    ],
    [
      /\b402\b|insufficient (?:balance|credits?|funds?|usd\b|diem\b)|exceed your available credits|purchase pre-paid credits|credit balance is too low|payment required/iu,
      "billing",
    ],
    [
      /authentication required|invalid api key|incorrect api key/iu,
      "unauthorized",
    ],
    [
      /free models may train on request data|allow free endpoints that train|no endpoints found matching your data policy|guardrail restrictions and data policy/iu,
      "policy",
    ],
    [
      /overloaded_error|experiencing high demand|temporarily overloaded/iu,
      "overloaded",
    ],
  ];

export function categorizeAcpError(
  detail: string,
  httpStatusCode: number | null,
): ProviderErrorCategory | undefined {
  if (httpStatusCode !== null) {
    const byStatus = STATUS_CODE_CATEGORIES.get(httpStatusCode);
    if (byStatus !== undefined) {
      return byStatus;
    }
  }
  for (const [pattern, category] of ERROR_TEXT_RULES) {
    if (pattern.test(detail)) {
      return category;
    }
  }
  return httpStatusCode !== null ? "unknown" : undefined;
}

export function isTerminalToolStatus(
  status: AcpToolCallUpdateEvent["status"],
): boolean {
  return (
    status === "completed" || status === "failed" || status === "cancelled"
  );
}

export function toThreadItemStatus(
  status: AcpToolCallUpdateEvent["status"],
): ThreadEventItemStatus {
  if (status === "completed") {
    return "completed";
  }
  if (status === "failed") {
    return "failed";
  }
  if (status === "cancelled") {
    return "interrupted";
  }
  return "pending";
}

export function toTurnStatus(stopReason: AcpStopReason): ThreadEventTurnStatus {
  if (stopReason === "end_turn") {
    return "completed";
  }
  return stopReason === "cancelled" ? "interrupted" : "failed";
}

export function toItemStatusForTurn(
  turnStatus: ThreadEventTurnStatus,
): ThreadEventItemStatus {
  if (turnStatus === "completed") {
    return "completed";
  }
  return turnStatus === "interrupted" ? "interrupted" : "failed";
}

export function mergeToolCallPatch(
  existing: AcpToolCallUpdateEvent | undefined,
  patch: AcpToolCallUpdateEvent,
): AcpToolCallUpdateEvent {
  if (!existing) {
    return patch;
  }
  const merged: AcpToolCallUpdateEvent = { ...existing };
  if (patch.kind !== undefined) {
    merged.kind = patch.kind;
    if (patch.rawKind !== undefined) {
      merged.rawKind = patch.rawKind;
    } else {
      delete merged.rawKind;
    }
  }
  if (patch.title !== undefined) {
    merged.title = patch.title;
  }
  if (patch.name !== undefined) {
    merged.name = patch.name;
  }
  if (patch.status !== undefined) {
    merged.status = patch.status;
  }
  if (patch.content !== undefined) {
    merged.content = patch.content;
  }
  if (patch.locations !== undefined) {
    merged.locations = patch.locations;
  }
  if (patch.rawInput !== undefined) {
    merged.rawInput = patch.rawInput;
  }
  if (patch.rawOutput !== undefined) {
    merged.rawOutput = patch.rawOutput;
  }
  return merged;
}

export function applyDialectToolIdentity(
  dialect: AcpDialect,
  event: AcpToolCallUpdateEvent,
): AcpToolCallUpdateEvent {
  const identity = dialect.toolIdentity?.(event);
  if (!identity) {
    return event;
  }
  const needsKind = event.kind === undefined && identity.kind !== undefined;
  const needsName = event.name === undefined && identity.name !== undefined;
  if (!needsKind && !needsName) {
    return event;
  }
  return {
    ...event,
    ...(needsKind ? { kind: identity.kind } : {}),
    ...(needsName ? { name: identity.name } : {}),
  };
}

export function summarizeBackgroundCommand(
  event: AcpToolCallUpdateEvent,
): string {
  const raw =
    event.rawInput && typeof event.rawInput === "object"
      ? (event.rawInput as Record<string, unknown>)
      : null;
  const fields: unknown[] = [
    raw?.["toolSummary"],
    raw?.["Description"],
    raw?.["description"],
    event.title,
    raw?.["CommandLine"],
  ];
  for (const field of fields) {
    if (typeof field !== "string") {
      continue;
    }
    for (const part of field.split(/\r?\n/)) {
      const trimmed = part.trim();
      if (trimmed.length > 0) {
        return trimmed.slice(0, 120);
      }
    }
  }
  return "background command";
}

export function buildBackgroundCommandDelta(
  toolCallId: string,
  description: string,
  taskStatus: "running" | "completed" | "failed" | "stopped",
  isOpen: boolean,
): ThreadDelta {
  const key = { providerItemId: `${toolCallId}:background` };
  const itemStatus = backgroundTaskItemStatus(taskStatus);
  const item = {
    type: "backgroundTask" as const,
    familyId: toolCallId,
    taskType: LOCAL_BASH_TASK_TYPE,
    description,
    status: itemStatus,
    taskStatus,
    skipTranscript: false,
  };
  const presentation = {
    label: {
      pending: "Running background command",
      completed: "Background command finished",
    },
    icon: { glyph: "Terminal" },
    title: description,
  };
  return isOpen
    ? { kind: "item.open", key, item, presentation }
    : { kind: "item.close", key, status: itemStatus, item, presentation };
}

export function toProviderRawEvent(message: JsonRpcMessage): ProviderRawEvent {
  const checked = providerRawEventSchema.safeParse(message);
  if (checked.success) {
    return checked.data;
  }
  return {
    jsonrpc: "2.0",
    ...(message.id !== undefined ? { id: message.id } : {}),
    method: message.method,
    params: {
      serializationError:
        "Provider raw event params were not JSON-serializable.",
    },
  };
}

export function buildNoTurnFallback(
  message: JsonRpcMessage,
): DeltaNoTurnFallback {
  return {
    raw: toProviderRawEvent(message),
    rawType: acpVisibilityMetadata.describeRawEvent(message).kind,
  };
}

export function buildUpdateRawEnvelope(
  context: AcpDeltaTranslationContext | undefined,
  update: AcpSessionUpdate,
): JsonRpcMessage {
  return {
    jsonrpc: "2.0",
    method: ACP_UPDATE_METHOD,
    params: {
      ...(context?.threadId ? { threadId: context.threadId } : {}),
      update,
    },
  };
}

export function buildSuppressedUnhandled(
  rawMessage: JsonRpcMessage,
): ThreadDelta[] {
  const fallback = buildNoTurnFallback(rawMessage);
  return [
    {
      kind: "unhandled",
      raw: fallback.raw,
      rawType: fallback.rawType,
      vouchedTurn: false,
      onlyIfNoTurn: true,
    },
  ];
}

export function buildUnknownMethodUnhandled(
  rawMessage: JsonRpcMessage,
): ThreadDelta[] {
  const desc = acpVisibilityMetadata.describeRawEvent(rawMessage);
  if (desc.coverage !== "unknown") {
    return [];
  }
  return [
    {
      kind: "unhandled",
      raw: toProviderRawEvent(rawMessage),
      rawType: desc.kind,
      vouchedTurn: true,
    },
  ];
}
