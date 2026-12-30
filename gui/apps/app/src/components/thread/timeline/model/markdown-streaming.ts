import { closeUnterminatedMarkdownCodeSpan } from "@cloudroom/client-core";
import {
  closesAnyIndentMarkdownFence,
  isMarkdownListLikeLine,
  MARKDOWN_INDENTED_CONTINUATION_PATTERN,
  MARKDOWN_LIST_MARKER_PATTERN,
  parseAnyIndentMarkdownFenceStart,
  type MarkdownFence,
} from "@/components/ui/markdown-prompt-blockquote-boundaries";
import { closeIncompleteMarkdown } from "../streaming-markdown-repair.js";

export interface StreamingMarkdownSplit {
  settled: string;
  tail: string;
}

const SKIP_REPAIR_RE =
  /^(?:[ \t]*(?:>|[-+*]|\d{1,9}[.)]))*[ \t]*::[a-zA-Z]|`{3}|~{3}/mu;

export function repairStreamingMarkdownTail(tail: string): string {
  if (SKIP_REPAIR_RE.test(tail)) return tail;
  return closeIncompleteMarkdown(closeUnterminatedMarkdownCodeSpan(tail));
}

function hasOddDisplayMath(line: string): boolean {
  let odd = false;
  let pos = line.indexOf("$$");
  while (pos !== -1) {
    odd = !odd;
    pos = line.indexOf("$$", pos + 2);
  }
  return odd;
}

export function splitStreamingMarkdown(
  source: string,
): StreamingMarkdownSplit | null {
  const lines = source.split("\n");
  const maxFullLine = lines.length - 2;
  if (maxFullLine < 1) return null;

  let activeFence: MarkdownFence | null = null;
  let insideMath = false;
  let prevContentLine: string | null = null;
  let cutOffset = -1;
  let runningOffset = 0;

  for (let i = 0; i <= maxFullLine; i++) {
    const line = lines[i] ?? "";
    const lineEndOffset = runningOffset + line.length + 1;

    if (activeFence !== null) {
      if (closesAnyIndentMarkdownFence(line, activeFence)) activeFence = null;
      prevContentLine = line;
    } else if (insideMath) {
      if (hasOddDisplayMath(line)) insideMath = false;
      prevContentLine = line;
    } else if (line.trim().length === 0) {
      const next = i < maxFullLine ? (lines[i + 1] ?? "") : null;
      const keepsListTight =
        prevContentLine !== null &&
        next !== null &&
        isMarkdownListLikeLine(prevContentLine) &&
        MARKDOWN_LIST_MARKER_PATTERN.test(next);
      const continuesIndent =
        next !== null && MARKDOWN_INDENTED_CONTINUATION_PATTERN.test(next);

      if (
        prevContentLine !== null &&
        next !== null &&
        !keepsListTight &&
        !continuesIndent
      ) {
        cutOffset = lineEndOffset;
      }
    } else {
      prevContentLine = line;
      const fence = parseAnyIndentMarkdownFenceStart(line);
      if (fence !== null) {
        activeFence = fence;
      } else if (hasOddDisplayMath(line)) {
        insideMath = true;
      }
    }

    runningOffset = lineEndOffset;
  }

  return cutOffset === -1
    ? null
    : { settled: source.slice(0, cutOffset), tail: source.slice(cutOffset) };
}
