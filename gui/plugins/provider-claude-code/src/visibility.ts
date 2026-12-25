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

const NORMALIZED_TOP_LEVEL_METHODS = new Set([
  "error",
  "thread/contextWindowUsage/updated",
  "thread/identity",
]);

const KNOWN_CONTENT_TYPES = new Set([
  "fallback",
  "text",
  "thinking",
  "tool_result",
  "tool_use",
]);

const ASSISTANT_NORMALIZED_BLOCKS = new Set([
  "fallback",
  "text",
  "thinking",
  "tool_use",
]);

const SYSTEM_COVERAGE = new Map<string, "normalized" | "noise">([
  ["background_tasks_changed", "normalized"],
  ["compact_boundary", "normalized"],
  ["model_fallback", "normalized"],
  ["model_refusal_fallback", "normalized"],
  ["model_refusal_no_fallback", "normalized"],
  ["permission_denied", "normalized"],
  ["status", "normalized"],
  ["task_notification", "normalized"],
  ["task_progress", "normalized"],
  ["task_started", "normalized"],
  ["task_updated", "normalized"],
  ["commands_changed", "noise"],
  ["elicitation_complete", "noise"],
  ["files_persisted", "noise"],
  ["hook_progress", "noise"],
  ["hook_response", "noise"],
  ["hook_started", "noise"],
  ["init", "noise"],
  ["local_command_output", "noise"],
  ["memory_recall", "noise"],
  ["mirror_error", "noise"],
  ["notification", "noise"],
  ["plugin_install", "noise"],
  ["session_state_changed", "noise"],
  ["thinking_tokens", "noise"],
]);

const SIMPLE_SDK_COVERAGE = new Map<string, "normalized" | "noise">([
  ["command_lifecycle", "noise"],
  ["conversation_reset", "normalized"],
  ["rate_limit_event", "noise"],
  ["result", "normalized"],
  ["tool_progress", "noise"],
  ["tool_use_summary", "noise"],
]);

const STREAM_NOISE_EVENTS = new Set([
  "content_block_stop",
  "message_delta",
  "message_start",
  "message_stop",
  "ping",
]);

const STREAM_START_COVERAGE = new Map<string, "normalized" | "noise">([
  ["text", "noise"],
  ["thinking", "normalized"],
  ["tool_use", "noise"],
]);

const STREAM_DELTA_NOISE = new Set(["input_json_delta", "signature_delta"]);

function sortedBlockTypes(message: Record<string, unknown>): string[] {
  const payload = getRecordProperty(message, "message");
  const content = payload?.["content"];
  if (!Array.isArray(content)) return [];
  const rawTypes = new Set<string>();
  for (const item of content) {
    if (!isRecord(item)) continue;
    const raw = getStringProperty(item, "type");
    if (raw) rawTypes.add(raw);
  }
  return [...rawTypes]
    .map((raw) => (KNOWN_CONTENT_TYPES.has(raw) ? raw : "unknown"))
    .sort();
}

function classifyStreamEvent(
  message: Record<string, unknown>,
): ProviderRawEventDescription {
  const stream = getRecordProperty(message, "event");
  const eventType = stream ? getStringProperty(stream, "type") : undefined;
  if (!eventType) return { coverage: "unknown", kind: "sdk/stream_event" };

  if (STREAM_NOISE_EVENTS.has(eventType)) {
    return { coverage: "noise", kind: `sdk/stream_event:${eventType}` };
  }
  if (eventType === "content_block_start") {
    const block = stream ? getRecordProperty(stream, "content_block") : null;
    const blockType = block ? getStringProperty(block, "type") : undefined;
    const coverage = blockType
      ? STREAM_START_COVERAGE.get(blockType)
      : undefined;
    return coverage
      ? {
          coverage,
          kind: `sdk/stream_event:content_block_start:${blockType}`,
        }
      : { coverage: "unknown", kind: "sdk/stream_event:content_block_start" };
  }
  if (eventType === "content_block_delta") {
    const delta = stream ? getRecordProperty(stream, "delta") : null;
    const deltaType = delta ? getStringProperty(delta, "type") : undefined;
    if (deltaType === "text_delta") {
      return {
        coverage: "normalized",
        kind: "sdk/stream_event:content_block_delta:text_delta",
      };
    }
    if (deltaType === "thinking_delta") {
      const thinking = delta ? getStringProperty(delta, "thinking") : undefined;
      return {
        coverage: thinking && thinking.length > 0 ? "normalized" : "noise",
        kind: "sdk/stream_event:content_block_delta:thinking_delta",
      };
    }
    if (deltaType && STREAM_DELTA_NOISE.has(deltaType)) {
      return {
        coverage: "noise",
        kind: `sdk/stream_event:content_block_delta:${deltaType}`,
      };
    }
    return {
      coverage: "unknown",
      kind: "sdk/stream_event:content_block_delta",
    };
  }
  return { coverage: "unknown", kind: "sdk/stream_event" };
}

function classifySdkMessage(
  message: Record<string, unknown>,
): ProviderRawEventDescription {
  const type = getStringProperty(message, "type");
  if (!type) return { coverage: "unknown", kind: "sdk/unknown" };

  const simple = SIMPLE_SDK_COVERAGE.get(type);
  if (simple) return { coverage: simple, kind: `sdk/${type}` };

  if (type === "assistant") {
    const types = sortedBlockTypes(message);
    const kind =
      types.length > 0 ? `sdk/assistant:${types.join("+")}` : "sdk/assistant";
    const normalized =
      types.length > 0 &&
      types.every((item) => ASSISTANT_NORMALIZED_BLOCKS.has(item));
    return { coverage: normalized ? "normalized" : "unknown", kind };
  }

  if (type === "user") {
    const types = sortedBlockTypes(message);
    const kind = types.length > 0 ? `sdk/user:${types.join("+")}` : "sdk/user";
    if (kind === "sdk/user:text") return { coverage: "noise", kind };
    if (kind === "sdk/user:tool_result") {
      return { coverage: "normalized", kind };
    }
    return { coverage: "unknown", kind };
  }

  if (type === "system") {
    const subtype = getStringProperty(message, "subtype");
    const coverage = subtype ? SYSTEM_COVERAGE.get(subtype) : undefined;
    return coverage
      ? { coverage, kind: `sdk/system:${subtype}` }
      : { coverage: "unknown", kind: "sdk/system" };
  }

  if (type === "stream_event") {
    return classifyStreamEvent(message);
  }

  return { coverage: "unknown", kind: `sdk/${type}` };
}

function parseRawEvent(event: JsonRpcMessage): ProviderRawEventDescription {
  if (NORMALIZED_TOP_LEVEL_METHODS.has(event.method)) {
    return { coverage: "normalized", kind: event.method };
  }
  if (event.method !== "sdk/message") {
    return { coverage: "unknown", kind: event.method };
  }
  const sdkMessage = getRawSdkMessage(event);
  return sdkMessage
    ? classifySdkMessage(sdkMessage)
    : { coverage: "unknown", kind: "sdk/unknown" };
}

export const claudeCodeVisibilityMetadata: ProviderVisibilityMetadata<ProviderRawEventDescription> =
  createProviderVisibilityMetadata({
    describeParsedRawEvent: (parsed) => parsed,
    parseRawEvent,
  });
