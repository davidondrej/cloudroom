import type { SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  extractResultText,
  normalizeProviderCommandOutput,
  textBlockSchema,
  toNonNegativeNumber,
  type ThreadEventContextWindowUsage,
  type ThreadEventTokenUsageBreakdown,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  inferClaudeContextWindowFromUsage,
  modelMatchesSelection,
  pickModelContextWindow,
  resolveClaudeModelContextWindowHint,
  resolveLargeClaudeContextWindow,
} from "./context-window-math.js";
import {
  claudeAssistantUsageMessageSchema,
  claudeModelUsageSchema,
  messageContentSchema,
  sdkUsageSchema,
  streamEventSchema,
  thinkingBlockSchema,
  toolResultBlockSchema,
  toolUseBlockSchema,
  type ClaudeAssistantMessage,
  type ClaudeMessageContentBlock,
  type ClaudeResultMessage,
  type ClaudeSdkUsage,
  type ClaudeStreamEventMessage,
  type ClaudeToolUseResult,
  type ClaudeUserMessage,
} from "./schemas.js";

export {
  inferClaudeContextWindowFromUsage,
  modelMatchesSelection,
  resolveClaudeModelContextWindowHint,
  resolveLargeClaudeContextWindow,
};

const BASH_EMPTY_MARKERS = ["(Bash completed with no output)"] as const;

export function getNestedParentToolUseId(message: unknown): string | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const candidate = (message as { parent_tool_use_id?: unknown })
    .parent_tool_use_id;
  return typeof candidate === "string" ? candidate : undefined;
}

function contentBlocksOf(container: {
  message: unknown;
}): ClaudeMessageContentBlock[] {
  const parsed = messageContentSchema.safeParse(container.message);
  return parsed.success ? (parsed.data.content ?? []) : [];
}

export function extractAssistantText(
  message: ClaudeAssistantMessage,
): string | undefined {
  const parts: string[] = [];
  for (const block of contentBlocksOf(message)) {
    const parsed = textBlockSchema.safeParse(block);
    if (parsed.success) parts.push(parsed.data.text);
  }
  const combined = parts.join("\n").trim();
  return combined.length > 0 ? combined : undefined;
}

export function extractToolUses(
  message: ClaudeAssistantMessage,
): Array<{ id: string; input: unknown; name: string }> {
  const calls: Array<{ id: string; input: unknown; name: string }> = [];
  for (const block of contentBlocksOf(message)) {
    const parsed = toolUseBlockSchema.safeParse(block);
    if (parsed.success) {
      calls.push({
        id: parsed.data.id,
        input: parsed.data.input,
        name: parsed.data.name,
      });
    }
  }
  return calls;
}

export function extractThinkingBlocks(
  message: ClaudeAssistantMessage,
): Array<{ contentIndex: number; text: string }> {
  const blocks: Array<{ contentIndex: number; text: string }> = [];
  const items = contentBlocksOf(message);
  for (let contentIndex = 0; contentIndex < items.length; contentIndex += 1) {
    const parsed = thinkingBlockSchema.safeParse(items[contentIndex]);
    if (parsed.success && parsed.data.thinking.length > 0) {
      blocks.push({ contentIndex, text: parsed.data.thinking });
    }
  }
  return blocks;
}

export function extractStreamTextDelta(
  message: ClaudeStreamEventMessage,
): { contentIndex: number; delta: string } | undefined {
  const parsed = streamEventSchema.safeParse(message.event);
  if (!parsed.success) return undefined;
  const ev = parsed.data;
  const text =
    ev.type === "content_block_delta" && ev.delta.type === "text_delta"
      ? ev.delta.text
      : ev.type === "content_block_start" && ev.content_block.type === "text"
        ? ev.content_block.text
        : "";
  return text.length > 0 ? { contentIndex: ev.index, delta: text } : undefined;
}

export function extractStreamThinkingStart(
  message: ClaudeStreamEventMessage,
): { contentIndex: number } | undefined {
  const parsed = streamEventSchema.safeParse(message.event);
  if (
    parsed.success &&
    parsed.data.type === "content_block_start" &&
    parsed.data.content_block.type === "thinking"
  ) {
    return { contentIndex: parsed.data.index };
  }
  return undefined;
}

export function extractStreamThinkingDelta(
  message: ClaudeStreamEventMessage,
): { contentIndex: number; delta: string } | undefined {
  const parsed = streamEventSchema.safeParse(message.event);
  if (!parsed.success) return undefined;
  const ev = parsed.data;
  const chunk =
    ev.type === "content_block_delta" && ev.delta.type === "thinking_delta"
      ? ev.delta.thinking
      : ev.type === "content_block_start" &&
          ev.content_block.type === "thinking"
        ? ev.content_block.thinking
        : "";
  return chunk.length > 0
    ? { contentIndex: ev.index, delta: chunk }
    : undefined;
}

export function extractToolResults(message: ClaudeUserMessage): Array<{
  content: unknown;
  isError: boolean;
  toolName?: string;
  toolUseId: string;
  toolUseResult: ClaudeToolUseResult | null;
}> {
  const out: Array<{
    content: unknown;
    isError: boolean;
    toolName?: string;
    toolUseId: string;
    toolUseResult: ClaudeToolUseResult | null;
  }> = [];
  for (const block of contentBlocksOf(message)) {
    const parsed = toolResultBlockSchema.safeParse(block);
    if (!parsed.success) continue;
    out.push({
      content: parsed.data.content,
      isError: parsed.data.is_error ?? false,
      toolName: parsed.data.tool_name,
      toolUseId: parsed.data.tool_use_id,
      toolUseResult: parsed.data.tool_use_result ?? null,
    });
  }
  return out;
}

function joinStdoutStderr(stdout: string, stderr: string): string | undefined {
  if (!stdout) return stderr || undefined;
  if (!stderr) return stdout;
  return stdout.endsWith("\n") ? `${stdout}${stderr}` : `${stdout}\n${stderr}`;
}

export function extractClaudeCommandExecutionOutput(args: {
  content: unknown;
  toolUseResult: ClaudeToolUseResult | null;
}): string | undefined {
  const fallback = normalizeProviderCommandOutput({
    emptyPlaceholders: BASH_EMPTY_MARKERS,
    text: extractResultText(args.content),
  });
  const structured = args.toolUseResult;
  if (structured === null) return fallback;
  if (typeof structured === "string") {
    return (
      normalizeProviderCommandOutput({
        emptyPlaceholders: BASH_EMPTY_MARKERS,
        text: structured,
      }) ?? fallback
    );
  }
  return (
    joinStdoutStderr(structured.stdout ?? "", structured.stderr ?? "") ??
    fallback
  );
}

function buildUsageBreakdown(
  usage: ClaudeSdkUsage,
): ThreadEventTokenUsageBreakdown {
  const inputTokens = toNonNegativeNumber(usage.input_tokens);
  const outputTokens = toNonNegativeNumber(usage.output_tokens);
  const cacheRead = toNonNegativeNumber(usage.cache_read_input_tokens);
  const cacheWrite = toNonNegativeNumber(usage.cache_creation_input_tokens);
  const cachedInputTokens = cacheRead + cacheWrite;

  return {
    totalTokens: inputTokens + outputTokens + cachedInputTokens,
    inputTokens,
    cachedInputTokens,
    ...(usage.cache_read_input_tokens !== undefined
      ? { cacheReadInputTokens: usage.cache_read_input_tokens }
      : {}),
    ...(usage.cache_creation_input_tokens !== undefined
      ? { cacheWriteInputTokens: usage.cache_creation_input_tokens }
      : {}),
    outputTokens,
    reasoningOutputTokens: 0,
  };
}

export function extractClaudeResultTokenUsage(
  message: ClaudeResultMessage | SDKResultMessage,
):
  | { last: ThreadEventTokenUsageBreakdown; modelContextWindow: number | null }
  | undefined {
  const usageParsed = sdkUsageSchema.safeParse(message.usage);
  const last = usageParsed.success
    ? buildUsageBreakdown(usageParsed.data)
    : undefined;
  const modelUsageParsed = claudeModelUsageSchema.safeParse(message.modelUsage);
  const modelContextWindow = modelUsageParsed.success
    ? pickModelContextWindow(modelUsageParsed.data)
    : null;
  if (!last && modelContextWindow === null) return undefined;
  return {
    last: last ?? {
      cachedInputTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    },
    modelContextWindow,
  };
}

export function extractClaudeContextWindowUsage(args: {
  fallbackModelContextWindow: number | null;
  latestRequestContextTokens: number | undefined;
  message: ClaudeResultMessage | SDKResultMessage;
  selectedModel?: string | null | undefined;
}): ThreadEventContextWindowUsage | undefined {
  const parsed = claudeModelUsageSchema.safeParse(args.message.modelUsage);
  const reportedWindow = parsed.success
    ? pickModelContextWindow(parsed.data, args.selectedModel)
    : null;
  const usedTokens = args.latestRequestContextTokens ?? null;
  const candidate =
    reportedWindow !== null && args.fallbackModelContextWindow !== null
      ? Math.max(reportedWindow, args.fallbackModelContextWindow)
      : (reportedWindow ?? args.fallbackModelContextWindow);
  const modelContextWindow = inferClaudeContextWindowFromUsage(
    candidate,
    usedTokens,
  );
  if (usedTokens === null && modelContextWindow === null) return undefined;
  return { estimated: true, modelContextWindow, usedTokens };
}

export function extractClaudeRequestContextTokens(
  message: ClaudeAssistantMessage,
): number | null {
  const parsed = claudeAssistantUsageMessageSchema.safeParse(message.message);
  if (!parsed.success || !parsed.data.usage) return null;
  const u = parsed.data.usage;
  return (
    toNonNegativeNumber(u.input_tokens) +
    toNonNegativeNumber(u.cache_read_input_tokens) +
    toNonNegativeNumber(u.cache_creation_input_tokens)
  );
}
