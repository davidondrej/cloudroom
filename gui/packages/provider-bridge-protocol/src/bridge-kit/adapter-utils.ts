import type {
  ThreadEventItem,
  ThreadEventTokenUsageBreakdown,
} from "@cloudroom/domain";
import { z } from "zod";
import { getStringProperty, isRecord } from "./provider-visibility-helpers.js";
import { textBlockSchema } from "./tool-arg-schemas.js";

const wrappedContentSchema = z
  .object({
    content: z.array(z.unknown()),
  })
  .passthrough();

const VALID_SHELL_ENV_NAME = /^[A-Z_][A-Z0-9_]*$/i;
const MAX_LCS_MATRIX_CELLS = 1_000_000;

interface DiffStep {
  readonly kind: "add" | "remove";
  readonly line: string;
}

function toNormalizedLines(text: string): string[] {
  const unix = text.replace(/\r\n?/gu, "\n");
  if (unix.length === 0) return [];
  const parts = unix.split("\n");
  if (parts[parts.length - 1] === "") {
    parts.pop();
  }
  return parts;
}

function trimSharedEdges(
  before: readonly string[],
  after: readonly string[],
): { beforeSlice: readonly string[]; afterSlice: readonly string[] } {
  const minLen = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < minLen && before[prefix] === after[prefix]) {
    prefix += 1;
  }
  let beforeEnd = before.length;
  let afterEnd = after.length;
  while (
    beforeEnd > prefix &&
    afterEnd > prefix &&
    before[beforeEnd - 1] === after[afterEnd - 1]
  ) {
    beforeEnd -= 1;
    afterEnd -= 1;
  }
  return {
    beforeSlice: before.slice(prefix, beforeEnd),
    afterSlice: after.slice(prefix, afterEnd),
  };
}

function computeLineDiffSteps(
  before: readonly string[],
  after: readonly string[],
): DiffStep[] {
  if (before.length === 0) {
    return after.map((line) => ({ kind: "add", line }));
  }
  if (after.length === 0) {
    return before.map((line) => ({ kind: "remove", line }));
  }

  const rows = before.length + 1;
  const cols = after.length + 1;
  if (rows * cols > MAX_LCS_MATRIX_CELLS) {
    return [
      ...before.map((line): DiffStep => ({ kind: "remove", line })),
      ...after.map((line): DiffStep => ({ kind: "add", line })),
    ];
  }

  const dp = new Uint32Array(rows * cols);
  for (let r = before.length - 1; r >= 0; r -= 1) {
    const rowBase = r * cols;
    const nextRowBase = (r + 1) * cols;
    for (let c = after.length - 1; c >= 0; c -= 1) {
      if (before[r] === after[c]) {
        dp[rowBase + c] = dp[nextRowBase + c + 1]! + 1;
      } else {
        const skipBefore = dp[nextRowBase + c]!;
        const skipAfter = dp[rowBase + c + 1]!;
        dp[rowBase + c] = skipBefore >= skipAfter ? skipBefore : skipAfter;
      }
    }
  }

  const steps: DiffStep[] = [];
  let r = 0;
  let c = 0;
  while (r < before.length && c < after.length) {
    if (before[r] === after[c]) {
      r += 1;
      c += 1;
      continue;
    }
    const down = dp[(r + 1) * cols + c]!;
    const right = dp[r * cols + c + 1]!;
    if (down >= right) {
      steps.push({ kind: "remove", line: before[r]! });
      r += 1;
    } else {
      steps.push({ kind: "add", line: after[c]! });
      c += 1;
    }
  }
  while (r < before.length) {
    steps.push({ kind: "remove", line: before[r]! });
    r += 1;
  }
  while (c < after.length) {
    steps.push({ kind: "add", line: after[c]! });
    c += 1;
  }
  return steps;
}

function renderUnifiedLines(
  fromHeader: string,
  toHeader: string,
  steps: readonly DiffStep[],
): string {
  const out = [fromHeader, toHeader];
  for (const step of steps) {
    out.push(step.kind === "add" ? `+${step.line}` : `-${step.line}`);
  }
  return `${out.join("\n")}\n`;
}

export function buildEditDiff(
  filePath: string,
  oldString: string | undefined,
  newString: string | undefined,
): string | undefined {
  const cleanPath = filePath.replace(/\\/gu, "/").replace(/^\/+/u, "");

  if (oldString === undefined && newString !== undefined) {
    const steps = toNormalizedLines(newString).map((line): DiffStep => ({
      kind: "add",
      line,
    }));
    return renderUnifiedLines("--- /dev/null", `+++ b/${cleanPath}`, steps);
  }

  if (oldString !== undefined && newString === undefined) {
    const steps = toNormalizedLines(oldString).map((line): DiffStep => ({
      kind: "remove",
      line,
    }));
    return renderUnifiedLines(`--- a/${cleanPath}`, "+++ /dev/null", steps);
  }

  if (oldString !== undefined && newString !== undefined) {
    const { beforeSlice, afterSlice } = trimSharedEdges(
      toNormalizedLines(oldString),
      toNormalizedLines(newString),
    );
    const steps = computeLineDiffSteps(beforeSlice, afterSlice);
    if (steps.length === 0) return undefined;
    return renderUnifiedLines(
      `--- a/${cleanPath}`,
      `+++ b/${cleanPath}`,
      steps,
    );
  }

  return undefined;
}

export function toOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function toOptionalRecord(
  value: unknown,
): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export function withParentToolCallId<TItem extends ThreadEventItem>(
  item: TItem,
  parentToolCallId?: string,
): TItem {
  if (!parentToolCallId) return item;
  return { ...item, parentToolCallId };
}

export function buildShellEnvOverrides(
  envVars?: Record<string, string>,
): Record<string, string> {
  const filtered: Record<string, string> = {};
  if (!envVars) return filtered;
  for (const [key, val] of Object.entries(envVars)) {
    if (VALID_SHELL_ENV_NAME.test(key)) {
      filtered[key] = val;
    }
  }
  return filtered;
}

export function toNonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

export function normalizeProviderCommandOutput(args: {
  emptyPlaceholders: readonly string[];
  text: string;
}): string | undefined {
  if (args.text.length === 0) return undefined;
  const trimmed = args.text.trim();
  if (args.emptyPlaceholders.includes(trimmed)) {
    return undefined;
  }
  return args.text;
}

function summarizeToolReferenceArray(items: readonly unknown[]): string | null {
  if (items.length === 0) return null;
  const names: string[] = [];
  for (const entry of items) {
    if (
      !isRecord(entry) ||
      getStringProperty(entry, "type") !== "tool_reference"
    ) {
      return null;
    }
    const name = getStringProperty(entry, "tool_name");
    if (!name) return null;
    names.push(name);
  }
  return `Matched tools: ${names.join(", ")}`;
}

function formatFallbackContentBlock(entry: unknown): string | null {
  if (!isRecord(entry)) return null;
  const kind = getStringProperty(entry, "type");
  if (!kind) return null;

  const link =
    getStringProperty(entry, "url") ?? getStringProperty(entry, "imageUrl");
  const detail =
    getStringProperty(entry, "path") ||
    getStringProperty(entry, "tool_name") ||
    link;

  return detail ? `[${kind}: ${detail}]` : `[${kind}]`;
}

export function extractResultText(content: unknown): string {
  if (content === null || content === undefined) return "";
  if (typeof content === "string") return content;
  if (typeof content === "number" || typeof content === "boolean") {
    return String(content);
  }

  if (Array.isArray(content)) {
    const toolSummary = summarizeToolReferenceArray(content);
    if (toolSummary !== null) return toolSummary;

    const parts: string[] = [];
    for (const entry of content) {
      const textParsed = textBlockSchema.safeParse(entry);
      if (textParsed.success) {
        parts.push(textParsed.data.text);
        continue;
      }
      const fallback = formatFallbackContentBlock(entry);
      if (fallback !== null) {
        parts.push(fallback);
      }
    }
    return parts.join("\n");
  }

  if (typeof content === "object") {
    const unwrapped = wrappedContentSchema.safeParse(content);
    if (unwrapped.success) {
      return extractResultText(unwrapped.data.content);
    }
    try {
      return JSON.stringify(content);
    } catch {
      return "[unserializable result]";
    }
  }

  return "";
}

export const ZERO_TOKEN_USAGE: ThreadEventTokenUsageBreakdown = {
  totalTokens: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningOutputTokens: 0,
};

function sumOptionalMetric(
  left: number | undefined,
  right: number | undefined,
): number | undefined {
  return left === undefined && right === undefined
    ? undefined
    : (left ?? 0) + (right ?? 0);
}

export function addTokenUsage(
  total: ThreadEventTokenUsageBreakdown,
  last: ThreadEventTokenUsageBreakdown,
): ThreadEventTokenUsageBreakdown {
  const cacheRead = sumOptionalMetric(
    total.cacheReadInputTokens,
    last.cacheReadInputTokens,
  );
  const cacheWrite = sumOptionalMetric(
    total.cacheWriteInputTokens,
    last.cacheWriteInputTokens,
  );
  return {
    totalTokens: total.totalTokens + last.totalTokens,
    inputTokens: total.inputTokens + last.inputTokens,
    cachedInputTokens: total.cachedInputTokens + last.cachedInputTokens,
    ...(cacheRead !== undefined ? { cacheReadInputTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteInputTokens: cacheWrite } : {}),
    outputTokens: total.outputTokens + last.outputTokens,
    reasoningOutputTokens:
      total.reasoningOutputTokens + last.reasoningOutputTokens,
  };
}
