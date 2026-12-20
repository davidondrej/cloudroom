import {
  isMarkdownFenceClose,
  parseMarkdownFenceStart,
  trimMarkdownLineCarriageReturn,
  type MarkdownFence,
} from "./markdown-prompt-blockquote-boundaries.js";
import type { MarkdownTextEdit } from "./markdown-normalization-edits.js";

const MATH_OPEN_PREFIX = /^( {0,3})\$\$/u;
const BARE_INDENT = /^ {0,3}$/u;
const CLOSE_TAIL_FORBIDDEN = /[$\s]/u;
const EMBEDDED_LINE_BREAK = /[\r\u2028\u2029]/u;

function trimEndSpaceTab(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
  return text.slice(0, end);
}

/** Matches a display-math opener (`$$` or `$$expr`, 0–3 spaces indent, no other `$`). */
export function parseMathFenceOpen(
  line: string,
): [indent: string, tex: string] | null {
  const hit = MATH_OPEN_PREFIX.exec(line);
  if (!hit) return null;
  const rest = line.slice(hit[0].length);
  if (rest.includes("$")) return null;
  let start = 0;
  while (rest[start] === " " || rest[start] === "\t") start++;
  return [hit[1]!, trimEndSpaceTab(rest.slice(start))];
}

/**
 * Matches a display-math closer: returns `""` for a bare `$$` line, the TeX
 * prefix for a glued `expr$$` closer, or `null` if the line does not close math.
 */
export function parseMathFenceClose(line: string): string | null {
  const trimmed = trimEndSpaceTab(line);
  if (!trimmed.endsWith("$$")) return null;
  const before = trimmed.slice(0, -2);
  if (BARE_INDENT.test(before)) return "";
  const tex = trimEndSpaceTab(before);
  if (
    tex.length === 0 ||
    CLOSE_TAIL_FORBIDDEN.test(tex.at(-1)!) ||
    EMBEDDED_LINE_BREAK.test(tex)
  ) {
    return null;
  }
  return tex;
}

function scanMathClose(
  lines: readonly string[],
  from: number,
):
  | { closeIndex: number; closeTex: string }
  | { closeIndex: null; stoppedAt: number } {
  for (let i = from; i < lines.length; i++) {
    const line = trimMarkdownLineCarriageReturn(lines[i]!);
    if (parseMarkdownFenceStart(line)) {
      return { closeIndex: null, stoppedAt: i };
    }
    const closeTex = parseMathFenceClose(line);
    if (closeTex !== null) return { closeIndex: i, closeTex };
  }
  return { closeIndex: null, stoppedAt: lines.length };
}

/**
 * Splits glued display-math delimiters (`$$expr` / `expr$$`) onto standalone
 * `$$` lines so `remark-math` parses them as block math instead of prose.
 */
export function normalizeMathFences(
  markdown: string,
  edits?: MarkdownTextEdit[],
): string {
  if (!markdown.includes("$$")) return markdown;

  const lines = markdown.split("\n");
  const lineStarts: number[] = [];
  if (edits) {
    let offset = 0;
    for (const line of lines) {
      lineStarts.push(offset);
      offset += line.length + 1;
    }
  }
  const out: string[] = [];
  let fence: MarkdownFence | null = null;
  let noCloseBefore = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const line = trimMarkdownLineCarriageReturn(raw);
    if (fence) {
      out.push(raw);
      if (isMarkdownFenceClose(line, fence)) fence = null;
      continue;
    }
    fence = parseMarkdownFenceStart(line);
    const open = fence || i < noCloseBefore ? null : parseMathFenceOpen(line);
    if (!open) {
      out.push(raw);
      continue;
    }

    const found = scanMathClose(lines, i + 1);
    if (found.closeIndex === null) {
      noCloseBefore = found.stoppedAt;
      out.push(raw);
      continue;
    }

    const [indent, openTex] = open;
    const delim = `${indent}$$`;
    edits?.push(
      {
        start: lineStarts[i]!,
        end: lineStarts[i]! + lines[i]!.length,
        replacement: `${delim}${openTex ? `\n${indent}${openTex}` : ""}`,
      },
      {
        start: lineStarts[found.closeIndex]!,
        end: lineStarts[found.closeIndex]! + lines[found.closeIndex]!.length,
        replacement: `${found.closeTex ? `${found.closeTex}\n` : ""}${delim}`,
      },
    );
    out.push(delim);
    if (openTex) out.push(`${indent}${openTex}`);
    for (let k = i + 1; k < found.closeIndex; k++) out.push(lines[k]!);
    if (found.closeTex) out.push(found.closeTex);
    out.push(delim);
    i = found.closeIndex;
  }

  const normalized = out.join("\n");
  return normalized === markdown ? markdown : normalized;
}
