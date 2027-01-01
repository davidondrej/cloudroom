import { isRawThreadId } from "@cloudroom/domain";
import type {
  TimelineConversationTurnRequest,
  TimelineUserConversationRow,
} from "@cloudroom/server-contract";

export const USER_MESSAGE_CHAR_CAP = 4096;
export const GENERATED_MESSAGE_COLLAPSED_PREVIEW_CHAR_CAP = 4096;

export function computeMutedPrefixLength(
  initiator: TimelineUserConversationRow["initiator"],
  text: string,
): number {
  if (initiator === "user") return 0;
  // `[bb` is the older spelling. Saved messages still have it.
  const prefix = /^\[(?:system\]|message from thread:|bb)/u;
  return prefix.test(text) ? (/^[^\]]*\]\s*/u.exec(text)?.[0].length ?? 0) : 0;
}

/** A loop's run ends its reply with a "Loop note:" line for the loop's next run (ADR 0297). The chat hides that last
 *  line, unless it is the whole reply. Loops read the saved reply, so they still get it. */
export function withoutLoopNote(text: string): string {
  const reply = text.trimEnd();
  const lastLine = reply.lastIndexOf("\n") + 1;
  return /^[\s>*_-]*Loop note:/u.test(reply.slice(lastLine))
    ? reply.slice(0, lastLine).trimEnd() || text
    : text;
}

export function turnRequestLabel({
  kind,
  status,
}: TimelineConversationTurnRequest): string | null {
  if (kind !== "steer") return null;
  if (status === "accepted") return "Steer";
  return status === "pending" ? "Steer pending" : "Steer failed";
}

/** The code span still open at the end: a run of backticks opens it, an equally long run closes it. */
function findOpenCodeSpan(
  text: string,
): { content: string; delimiter: string } | null {
  let delimiter = "";
  let contentStart = 0;
  // A backslash hides the next character, also inside a code span.
  for (const { 0: token, index } of text.matchAll(/\\[^]|`+/gu)) {
    if (token === delimiter) {
      delimiter = "";
    } else if (!delimiter && token.startsWith("`")) {
      delimiter = token;
      contentStart = index + token.length;
    }
  }
  return delimiter ? { content: text.slice(contentStart), delimiter } : null;
}

export function closeUnterminatedMarkdownCodeSpan(text: string): string {
  return text + (findOpenCodeSpan(text)?.delimiter ?? "");
}

export function endsInsideExactRawThreadIdCodeSpan(text: string): boolean {
  const span = findOpenCodeSpan(text);
  return span !== null && isRawThreadId(span.content);
}

export function boundedMarkdownPreview(
  text: string,
  cap: number,
): { parseAsMarkdown: boolean; text: string; wasCapped: boolean } {
  if (text.length <= cap) {
    return { parseAsMarkdown: true, text, wasCapped: false };
  }
  const cut = text.slice(0, Math.max(cap, 0));
  const isInsideWord = !/\s/u.test(text[cap] ?? "");
  const preview = isInsideWord ? cut.replace(/\S+$/u, "") : cut;
  return preview || !isInsideWord
    ? {
        parseAsMarkdown: !endsInsideExactRawThreadIdCodeSpan(preview),
        text: preview,
        wasCapped: true,
      }
    : { parseAsMarkdown: false, text: cut, wasCapped: true };
}

const TOP_LEVEL_FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const NESTED_FENCE =
  /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?[ \t>]*(?:`{3,}|~{3,})/u;

/** The end of a long message, cut at a line start, with an open code fence opened again. */
export function boundedMarkdownTail(
  text: string,
  cap: number,
): {
  parseAsMarkdown: boolean;
  prefixLength: number;
  sourceStart: number;
  text: string;
} {
  if (text.length <= cap) {
    return { parseAsMarkdown: true, prefixLength: 0, sourceStart: 0, text };
  }
  const plainStart = text.length - cap;
  const plain = {
    parseAsMarkdown: false,
    prefixLength: 0,
    sourceStart: plainStart,
    text: text.slice(plainStart),
  };
  const lineBreak = text.indexOf("\n", plainStart);
  if (lineBreak < 0 || text.length - lineBreak < cap / 4) return plain;

  const sourceStart = lineBreak + 1;
  let openMarker = "";
  for (const line of text.slice(0, sourceStart).split("\n")) {
    const [, marker, info = ""] = TOP_LEVEL_FENCE.exec(line) ?? [];
    if (openMarker) {
      if (marker?.startsWith(openMarker) && !info.trim()) openMarker = "";
    } else if (marker) {
      if (marker.startsWith("~") || !info.includes("`")) openMarker = marker;
    } else if (NESTED_FENCE.test(line)) {
      // A fence in a list, quote or indent: no telling what is open after it.
      return plain;
    }
  }
  const prefix = openMarker && `${openMarker}\n`;
  return {
    parseAsMarkdown: true,
    prefixLength: prefix.length,
    sourceStart,
    text: prefix + text.slice(sourceStart),
  };
}
