import type { MarkdownTextEdit } from "./markdown-normalization-edits.js";

const STRICT_FENCE_RE = /^ {0,3}(`{3,}|~{3,})/u;
const ANY_INDENT_FENCE_RE = /^\s*(`{3,}|~{3,})/u;
const BLANK_LINE_RE = /^[ \t]*$/u;
const QUOTE_LINE_RE = /^ {0,3}>/u;

export const MARKDOWN_LIST_MARKER_PATTERN =
  /^\s{0,3}(?:[-*+]|\d{1,9}[.)])(?:\s|$)/u;
export const MARKDOWN_INDENTED_CONTINUATION_PATTERN = /^(?: {2,}|\t)/u;

export interface MarkdownFence {
  character: string;
  length: number;
}

export function trimMarkdownLineCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

function scanFence(
  line: string,
  anyIndent: boolean,
): { fence: MarkdownFence; trailing: string } | null {
  const text = anyIndent ? line : trimMarkdownLineCarriageReturn(line);
  const hit = (anyIndent ? ANY_INDENT_FENCE_RE : STRICT_FENCE_RE).exec(text);
  if (!hit) return null;
  const run = hit[1]!;
  return {
    fence: { character: run[0]!, length: run.length },
    trailing: text.slice(hit[0].length),
  };
}

function closesFence(
  line: string,
  fence: MarkdownFence,
  anyIndent: boolean,
): boolean {
  const hit = scanFence(line, anyIndent);
  if (
    !hit ||
    hit.fence.character !== fence.character ||
    hit.fence.length < fence.length
  ) {
    return false;
  }
  return anyIndent
    ? hit.trailing.trim().length === 0
    : BLANK_LINE_RE.test(hit.trailing);
}

export const parseMarkdownFenceStart = (line: string): MarkdownFence | null =>
  scanFence(line, false)?.fence ?? null;

export const isMarkdownFenceClose = (
  line: string,
  fence: MarkdownFence,
): boolean => closesFence(line, fence, false);

export const parseAnyIndentMarkdownFenceStart = (
  line: string,
): MarkdownFence | null => scanFence(line, true)?.fence ?? null;

export const closesAnyIndentMarkdownFence = (
  line: string,
  fence: MarkdownFence,
): boolean => closesFence(line, fence, true);

export const isMarkdownListLikeLine = (line: string): boolean =>
  MARKDOWN_LIST_MARKER_PATTERN.test(line) ||
  MARKDOWN_INDENTED_CONTINUATION_PATTERN.test(line);

/**
 * Separates a `>` blockquote line from an immediately following non-quote line
 * outside code fences so prompt replies are not absorbed as lazy continuations.
 */
export function normalizePromptBlockquoteBoundaries(
  markdown: string,
  edits?: MarkdownTextEdit[],
): string {
  if (!markdown.includes("\n") || !markdown.includes(">")) return markdown;

  const out: string[] = [];
  let fence: MarkdownFence | null = null;
  let afterQuote = false;
  let changed = false;
  let lineStart = 0;

  for (const raw of markdown.split("\n")) {
    if (fence) {
      out.push(raw);
      lineStart += raw.length + 1;
      if (closesFence(raw, fence, false)) fence = null;
      continue;
    }
    const line = trimMarkdownLineCarriageReturn(raw);
    const blank = BLANK_LINE_RE.test(line);
    const quote = !blank && QUOTE_LINE_RE.test(line);
    if (!blank && !quote && afterQuote) {
      edits?.push({
        start: lineStart,
        end: lineStart,
        replacement: "\n",
      });
      out.push("");
      changed = true;
    }
    out.push(raw);
    afterQuote = quote;
    if (!blank && !quote) fence = parseMarkdownFenceStart(line);
    lineStart += raw.length + 1;
  }

  return changed ? out.join("\n") : markdown;
}
