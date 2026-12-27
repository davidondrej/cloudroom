import {
  createProviderVisibilityMetadata,
  getRawSdkMessage,
  getRecordProperty,
  getStringProperty,
  isRecord,
  type JsonRpcMessage,
  type ProviderRawEventDescription,
  type ProviderVisibilityMetadata,
} from "@cloudroom/plugin-sdk/provider-bridge";

const NORMALIZED_TOP_LEVEL_METHODS = new Set<string>([
  "thread/identity",
  "thread/contextWindowUsage/updated",
  "error",
]);

const NORMALIZED_SDK_TYPES = new Set<string>([
  "agent_end",
  "agent_start",
  "compaction_end",
  "compaction_start",
  "tool_execution_end",
  "tool_execution_start",
  "tool_execution_update",
]);

const NOISE_SDK_TYPES = new Set<string>([
  "auto_retry_end",
  "auto_retry_start",
  "entry_appended",
  "queue_update",
  "session_info_changed",
  "thinking_level_changed",
  "turn_end",
  "turn_start",
]);

const KNOWN_MESSAGE_ROLES = new Set<string>([
  "assistant",
  "custom",
  "system",
  "toolResult",
  "user",
]);

const NOISE_ASSISTANT_EVENTS = new Set<string>([
  "text_start",
  "text_end",
  "toolcall_start",
  "toolcall_delta",
  "toolcall_end",
]);

interface ClassifiedPiEvent {
  readonly kind: string;
  readonly coverage: ProviderRawEventDescription["coverage"];
}

function hasNonEmptyThinkingBlock(
  sdkPayload: Record<string, unknown>,
): boolean {
  const message = getRecordProperty(sdkPayload, "message");
  const blocks = message?.["content"];
  if (!Array.isArray(blocks)) return false;
  return blocks.some(
    (block) =>
      isRecord(block) &&
      getStringProperty(block, "type") === "thinking" &&
      Boolean(getStringProperty(block, "thinking")?.length),
  );
}

function classifyAssistantMessageUpdate(
  sdkPayload: Record<string, unknown>,
): ClassifiedPiEvent {
  const inner = getRecordProperty(sdkPayload, "assistantMessageEvent");
  const subType = inner ? getStringProperty(inner, "type") : undefined;
  if (!subType) {
    return { kind: "sdk/message_update", coverage: "unknown" };
  }
  if (subType === "text_delta") {
    return { kind: "sdk/message_update:text_delta", coverage: "normalized" };
  }
  if (subType === "thinking_start") {
    return {
      kind: "sdk/message_update:thinking_start",
      coverage: hasNonEmptyThinkingBlock(sdkPayload) ? "normalized" : "noise",
    };
  }
  if (subType === "thinking_delta") {
    const delta = inner ? getStringProperty(inner, "delta") : undefined;
    return {
      kind: "sdk/message_update:thinking_delta",
      coverage: delta && delta.length > 0 ? "normalized" : "noise",
    };
  }
  if (subType === "thinking_end") {
    const content = inner ? getStringProperty(inner, "content") : undefined;
    return {
      kind: "sdk/message_update:thinking_end",
      coverage: content && content.length > 0 ? "normalized" : "noise",
    };
  }
  if (NOISE_ASSISTANT_EVENTS.has(subType)) {
    return { kind: `sdk/message_update:${subType}`, coverage: "noise" };
  }
  return { kind: "sdk/message_update", coverage: "unknown" };
}

function classifySdkPayload(
  sdkPayload: Record<string, unknown>,
): ClassifiedPiEvent {
  const sdkType = getStringProperty(sdkPayload, "type");
  if (!sdkType) {
    return { kind: "sdk/unknown", coverage: "unknown" };
  }
  if (NORMALIZED_SDK_TYPES.has(sdkType)) {
    return { kind: `sdk/${sdkType}`, coverage: "normalized" };
  }
  if (NOISE_SDK_TYPES.has(sdkType)) {
    return { kind: `sdk/${sdkType}`, coverage: "noise" };
  }
  if (sdkType === "message_start" || sdkType === "message_end") {
    const payload = getRecordProperty(sdkPayload, "message");
    const role = payload ? getStringProperty(payload, "role") : undefined;
    if (role && KNOWN_MESSAGE_ROLES.has(role)) {
      return { kind: `sdk/${sdkType}:${role}`, coverage: "noise" };
    }
    return { kind: `sdk/${sdkType}`, coverage: "unknown" };
  }
  if (sdkType === "message_update") {
    return classifyAssistantMessageUpdate(sdkPayload);
  }
  return { kind: "sdk/unknown", coverage: "unknown" };
}

function classifyRawJsonRpcEvent(event: JsonRpcMessage): ClassifiedPiEvent {
  if (NORMALIZED_TOP_LEVEL_METHODS.has(event.method)) {
    return { kind: event.method, coverage: "normalized" };
  }
  if (event.method !== "sdk/message") {
    return { kind: event.method, coverage: "unknown" };
  }
  const payload = getRawSdkMessage(event);
  return payload
    ? classifySdkPayload(payload)
    : { kind: "sdk/unknown", coverage: "unknown" };
}

export const piVisibilityMetadata: ProviderVisibilityMetadata<ClassifiedPiEvent> =
  createProviderVisibilityMetadata({
    parseRawEvent: classifyRawJsonRpcEvent,
    describeParsedRawEvent: (parsed) => ({
      kind: parsed.kind,
      coverage: parsed.coverage,
    }),
  });
