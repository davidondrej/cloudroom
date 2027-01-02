import {
  toNonNegativeNumber,
  toOptionalString,
  toPositiveNumber,
  type ThreadEventTokenUsageBreakdown,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { toCanonicalPiModelId } from "./model-list.js";

export interface PiContextWindowModel {
  contextWindow?: number;
  id: string;
  provider: string;
}

export interface PiContentBlock {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface PiUsageRecord {
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  readonly totalTokens?: number;
}

export interface PiConversationMessage {
  readonly role: string;
  readonly content?: string | readonly PiContentBlock[];
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly usage?: PiUsageRecord;
}

export interface PiAssistantMessage extends PiConversationMessage {
  readonly role: "assistant";
  readonly content: readonly PiContentBlock[];
}

export type PiCompactionReason = "manual" | "threshold" | "overflow";

export interface ParsedPromptSettled {
  readonly threadId: string;
  readonly status: "completed" | "failed";
  readonly error?: string;
}

export interface ParsedCustomBoundary {
  readonly type: "message_start" | "message_end";
  readonly content: string | readonly PiContentBlock[];
  readonly display: boolean;
}

export interface ParsedCompactionStart {
  readonly reason: PiCompactionReason;
}

export interface ParsedCompactionEnd {
  readonly reason: PiCompactionReason;
  readonly aborted: boolean;
  readonly willRetry: boolean;
  readonly errorMessage?: string;
}

export interface ParsedAgentEnd {
  readonly messages: readonly PiConversationMessage[];
  readonly providerCheckpointId?: string;
  readonly recoveryError?: string;
  readonly willRetry: boolean;
}

export interface ParsedMessageUpdate {
  readonly kind: string;
  readonly content?: string;
  readonly contentIndex?: number;
  readonly delta?: string;
}

export interface ParsedToolStart {
  readonly raw: Record<string, unknown>;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args: unknown;
}

export interface ParsedToolEnd {
  readonly raw: Record<string, unknown>;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly result: unknown;
  readonly isError: boolean;
}

export interface ParsedToolUpdate {
  readonly raw: Record<string, unknown>;
  readonly toolCallId: string;
  readonly toolName: string;
  readonly partialResult?: unknown;
}

export type PiModelContextWindowResolver = (
  lastAssistant: PiAssistantMessage | undefined,
) => number | null;

const COMPACTION_REASONS = new Set<string>(["manual", "threshold", "overflow"]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function asNonNegativeField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function readContentBlocks(raw: unknown): readonly PiContentBlock[] | null {
  if (!Array.isArray(raw)) return null;
  const blocks: PiContentBlock[] = [];
  for (const item of raw) {
    const rec = asRecord(item);
    if (!rec || typeof rec["type"] !== "string") return null;
    blocks.push(rec as PiContentBlock);
  }
  return blocks;
}

function readUsageRecord(raw: unknown): PiUsageRecord | null | undefined {
  if (raw === undefined) return undefined;
  const rec = asRecord(raw);
  if (!rec) return null;
  const input =
    rec["input"] === undefined ? undefined : asFiniteNumber(rec["input"]);
  if (rec["input"] !== undefined && input === undefined) return null;
  const output =
    rec["output"] === undefined ? undefined : asFiniteNumber(rec["output"]);
  if (rec["output"] !== undefined && output === undefined) return null;
  const totalTokens =
    rec["totalTokens"] === undefined
      ? undefined
      : asFiniteNumber(rec["totalTokens"]);
  if (rec["totalTokens"] !== undefined && totalTokens === undefined)
    return null;

  return {
    input,
    output,
    cacheRead: asNonNegativeField(rec["cacheRead"]),
    cacheWrite: asNonNegativeField(rec["cacheWrite"]),
    totalTokens,
  };
}

function readOptionalStringField(
  rec: Record<string, unknown>,
  key: string,
): { ok: true; value: string | undefined } | { ok: false } {
  const val = rec[key];
  if (val === undefined) return { ok: true, value: undefined };
  return typeof val === "string" ? { ok: true, value: val } : { ok: false };
}

function readConversationMessage(raw: unknown): PiConversationMessage | null {
  const rec = asRecord(raw);
  if (!rec || typeof rec["role"] !== "string") return null;

  let content: string | readonly PiContentBlock[] | undefined;
  if (rec["content"] !== undefined) {
    if (typeof rec["content"] === "string") {
      content = rec["content"];
    } else {
      const blocks = readContentBlocks(rec["content"]);
      if (blocks === null) return null;
      content = blocks;
    }
  }

  const stopReason = readOptionalStringField(rec, "stopReason");
  const errorMessage = readOptionalStringField(rec, "errorMessage");
  const provider = readOptionalStringField(rec, "provider");
  const model = readOptionalStringField(rec, "model");
  const usage = readUsageRecord(rec["usage"]);
  if (
    !stopReason.ok ||
    !errorMessage.ok ||
    !provider.ok ||
    !model.ok ||
    usage === null
  ) {
    return null;
  }

  return {
    role: rec["role"],
    content,
    stopReason: stopReason.value,
    errorMessage: errorMessage.value,
    provider: provider.value,
    model: model.value,
    usage,
  };
}

export function parsePromptSettled(raw: unknown): ParsedPromptSettled | null {
  const rec = asRecord(raw);
  if (
    !rec ||
    rec["jsonrpc"] !== "2.0" ||
    rec["method"] !== "pi/prompt/settled"
  ) {
    return null;
  }
  const params = asRecord(rec["params"]);
  if (!params) return null;
  const threadId = params["threadId"];
  const status = params["status"];
  const error = params["error"];
  if (
    typeof threadId !== "string" ||
    threadId.length === 0 ||
    (status !== "completed" && status !== "failed") ||
    (error !== undefined && typeof error !== "string")
  ) {
    return null;
  }
  return { threadId, status, error };
}

export function parseCustomBoundary(raw: unknown): ParsedCustomBoundary | null {
  const rec = asRecord(raw);
  if (
    !rec ||
    (rec["type"] !== "message_start" && rec["type"] !== "message_end")
  ) {
    return null;
  }
  const msg = asRecord(rec["message"]);
  if (!msg || msg["role"] !== "custom" || typeof msg["display"] !== "boolean") {
    return null;
  }
  const content =
    typeof msg["content"] === "string"
      ? msg["content"]
      : readContentBlocks(msg["content"]);
  if (content === null) return null;
  return { type: rec["type"], content, display: msg["display"] };
}

export function parseCompactionStart(
  raw: unknown,
): ParsedCompactionStart | null {
  const rec = asRecord(raw);
  if (!rec || rec["type"] !== "compaction_start") return null;
  const reason = rec["reason"];
  if (typeof reason !== "string" || !COMPACTION_REASONS.has(reason)) {
    return null;
  }
  return { reason: reason as PiCompactionReason };
}

export function parseCompactionEnd(raw: unknown): ParsedCompactionEnd | null {
  const rec = asRecord(raw);
  if (!rec || rec["type"] !== "compaction_end") return null;
  const reason = rec["reason"];
  const aborted = rec["aborted"];
  const errorMessage = rec["errorMessage"];
  if (
    typeof reason !== "string" ||
    !COMPACTION_REASONS.has(reason) ||
    typeof aborted !== "boolean" ||
    (errorMessage !== undefined && typeof errorMessage !== "string")
  ) {
    return null;
  }
  return {
    reason: reason as PiCompactionReason,
    aborted,
    willRetry: rec["willRetry"] === true,
    errorMessage,
  };
}

export function parseAgentEnd(raw: unknown): ParsedAgentEnd | null {
  const rec = asRecord(raw);
  if (!rec || rec["type"] !== "agent_end" || !Array.isArray(rec["messages"])) {
    return null;
  }
  const messages: PiConversationMessage[] = [];
  for (const item of rec["messages"]) {
    const parsed = readConversationMessage(item);
    if (!parsed) return null;
    messages.push(parsed);
  }
  const checkpoint = rec["providerCheckpointId"];
  if (
    checkpoint !== undefined &&
    (typeof checkpoint !== "string" || checkpoint.length === 0)
  ) {
    return null;
  }
  const recoveryError = rec["recoveryError"];
  if (recoveryError !== undefined && typeof recoveryError !== "string") {
    return null;
  }
  const willRetry = rec["willRetry"];
  if (willRetry !== undefined && typeof willRetry !== "boolean") {
    return null;
  }
  return {
    messages,
    providerCheckpointId: checkpoint,
    recoveryError,
    willRetry: willRetry ?? false,
  };
}

/** The finished assistant message of a `message_end`. */
export function parseAssistantMessageEnd(
  raw: unknown,
): PiAssistantMessage | undefined {
  const rec = asRecord(raw);
  const message =
    rec?.["type"] === "message_end"
      ? readConversationMessage(rec["message"])
      : null;
  return message ? findFinalAssistant([message]) : undefined;
}

export function parseMessageUpdate(raw: unknown): ParsedMessageUpdate | null {
  const rec = asRecord(raw);
  if (!rec || rec["type"] !== "message_update") return null;
  const inner = asRecord(rec["assistantMessageEvent"]);
  if (!inner || typeof inner["type"] !== "string") return null;

  const content = readOptionalStringField(inner, "content");
  const delta = readOptionalStringField(inner, "delta");
  const rawIdx = inner["contentIndex"];
  const contentIndex =
    rawIdx === undefined ? undefined : asFiniteNumber(rawIdx);
  if (
    !content.ok ||
    !delta.ok ||
    (rawIdx !== undefined && contentIndex === undefined)
  ) {
    return null;
  }
  return {
    kind: inner["type"],
    content: content.value,
    contentIndex,
    delta: delta.value,
  };
}

export function parseToolStart(raw: unknown): ParsedToolStart | null {
  const rec = asRecord(raw);
  if (
    !rec ||
    rec["type"] !== "tool_execution_start" ||
    typeof rec["toolCallId"] !== "string" ||
    typeof rec["toolName"] !== "string"
  ) {
    return null;
  }
  return {
    raw: rec,
    toolCallId: rec["toolCallId"],
    toolName: rec["toolName"],
    args: rec["args"],
  };
}

export function parseToolEnd(raw: unknown): ParsedToolEnd | null {
  const rec = asRecord(raw);
  if (
    !rec ||
    rec["type"] !== "tool_execution_end" ||
    typeof rec["toolCallId"] !== "string" ||
    typeof rec["toolName"] !== "string" ||
    typeof rec["isError"] !== "boolean"
  ) {
    return null;
  }
  return {
    raw: rec,
    toolCallId: rec["toolCallId"],
    toolName: rec["toolName"],
    result: rec["result"],
    isError: rec["isError"],
  };
}

export function parseToolUpdate(raw: unknown): ParsedToolUpdate | null {
  const rec = asRecord(raw);
  if (
    !rec ||
    rec["type"] !== "tool_execution_update" ||
    typeof rec["toolCallId"] !== "string" ||
    typeof rec["toolName"] !== "string"
  ) {
    return null;
  }
  return {
    raw: rec,
    toolCallId: rec["toolCallId"],
    toolName: rec["toolName"],
    partialResult: rec["partialResult"],
  };
}

export function createPiModelContextWindowResolverFrom(
  models: readonly PiContextWindowModel[],
): PiModelContextWindowResolver {
  const byQualified = new Map<string, number>();
  const byBareId = new Map<string, number>();
  for (const model of models) {
    const windowSize = toPositiveNumber(model.contextWindow);
    if (windowSize === undefined) continue;
    byQualified.set(toCanonicalPiModelId(model.provider, model.id), windowSize);
    byBareId.set(model.id, windowSize);
  }
  return (assistant) => {
    const id = toOptionalString(assistant?.model);
    if (!id) return null;
    const provider = toOptionalString(assistant?.provider);
    return provider
      ? (byQualified.get(toCanonicalPiModelId(provider, id)) ?? null)
      : (byBareId.get(id) ?? null);
  };
}

export function findFinalAssistant(
  messages: readonly PiConversationMessage[],
): PiAssistantMessage | undefined {
  for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
    const entry = messages[idx];
    if (entry && entry.role === "assistant" && Array.isArray(entry.content)) {
      return entry as PiAssistantMessage;
    }
  }
  return undefined;
}

export function joinTextContent(
  blocks: readonly PiContentBlock[],
): string | undefined {
  const lines = blocks
    .filter(
      (block): block is PiContentBlock & { text: string } =>
        block.type === "text" && typeof block["text"] === "string",
    )
    .map((block) => block.text);
  const merged = lines.join("\n").trim();
  return merged.length > 0 ? merged : undefined;
}

export function extractCustomPayloadText(
  content: string | readonly PiContentBlock[],
): string | undefined {
  if (typeof content !== "string") return joinTextContent(content);
  const cleaned = content.trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

export function isAssistantFailure(
  assistant: PiAssistantMessage | undefined,
): assistant is PiAssistantMessage & {
  stopReason: "error";
  errorMessage: string;
} {
  return (
    assistant?.stopReason === "error" &&
    typeof assistant.errorMessage === "string" &&
    assistant.errorMessage.trim().length > 0
  );
}

/** Pi runs no tools of a failed or aborted message. */
export function callsTools(assistant: PiAssistantMessage | undefined): boolean {
  if (assistant?.stopReason === "error" || assistant?.stopReason === "aborted")
    return false;
  return assistant?.content.some((block) => block.type === "toolCall") ?? false;
}

export function containsThinkingBlock(
  assistant: PiAssistantMessage | undefined,
): boolean {
  if (!assistant) return false;
  return assistant.content.some(
    (block) =>
      block.type === "thinking" &&
      typeof block["thinking"] === "string" &&
      block["thinking"].trim().length > 0,
  );
}

export function normalizeUsageBreakdown(
  assistant: PiAssistantMessage | undefined,
): ThreadEventTokenUsageBreakdown | undefined {
  const raw = assistant?.usage;
  if (!raw) return undefined;
  const inputTokens = toNonNegativeNumber(raw.input);
  const outputTokens = toNonNegativeNumber(raw.output);
  const cacheRead = raw.cacheRead;
  const cacheWrite = raw.cacheWrite;
  const cachedInputTokens =
    toNonNegativeNumber(cacheRead) + toNonNegativeNumber(cacheWrite);
  const explicitTotal = toNonNegativeNumber(raw.totalTokens);

  const breakdown: ThreadEventTokenUsageBreakdown = {
    totalTokens:
      explicitTotal > 0
        ? explicitTotal
        : inputTokens + outputTokens + cachedInputTokens,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens: 0,
  };
  if (cacheRead !== undefined) breakdown.cacheReadInputTokens = cacheRead;
  if (cacheWrite !== undefined) breakdown.cacheWriteInputTokens = cacheWrite;
  return breakdown;
}
