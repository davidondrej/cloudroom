export const SOURCE_CODE_MAX_LINES = 5_000;
const SOURCE_CODE_MAX_CHARS = 512 * 1024;
const CR_CHAR_CODE = 13;

export interface SourceCodeTruncation {
  contents: string;
  renderedLineCount: number;
  totalLineCount: number;
}

interface SourceLineSpan {
  end: number;
  start: number;
}

interface ExtractedSourceLines {
  endLineNumber: number;
  lines: string[];
  startLineNumber: number;
}

export function hashSourceContents(contents: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < contents.length; i += 1) {
    hash ^= contents.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${contents.length}:${(hash >>> 0).toString(36)}`;
}

/**
 * Derives a stable cache key for `@pierre/diffs`. When callers omit an explicit
 * key, mix in the content digest so different content at the same path never
 * hits stale line or highlight caches.
 */
export function resolveSourceCodeCacheKey(
  path: string,
  contents: string,
  explicitCacheKey?: string,
): string {
  if (explicitCacheKey !== undefined && explicitCacheKey.length > 0) {
    return explicitCacheKey;
  }
  return `${path}:${hashSourceContents(contents)}`;
}

/**
 * Caps large text files along `\n` line boundaries matching `@pierre/diffs`
 * (`SPLIT_WITH_NEWLINES = /(?<=\n)/`). Always keeps at least the first line,
 * and returns `null` whenever nothing is actually omitted.
 */
export function truncateSourceCode(
  contents: string,
): SourceCodeTruncation | null {
  if (contents.length <= SOURCE_CODE_MAX_LINES) {
    return null;
  }

  let totalLineCount = 0;
  let renderedLineCount = 0;
  let cutOffset = 0;
  let prefixClosed = false;

  for (let offset = 0; offset < contents.length;) {
    const newlineOffset = contents.indexOf("\n", offset);
    const lineEnd = newlineOffset === -1 ? contents.length : newlineOffset;
    totalLineCount += 1;

    if (!prefixClosed) {
      const overLineLimit = renderedLineCount >= SOURCE_CODE_MAX_LINES;
      const overCharLimit =
        renderedLineCount > 0 && lineEnd > SOURCE_CODE_MAX_CHARS;
      if (overLineLimit || overCharLimit) {
        prefixClosed = true;
      } else {
        renderedLineCount += 1;
        // Preserve the newline when the final kept line is empty so SPLIT_WITH_NEWLINES renders all renderedLineCount lines.
        cutOffset =
          lineEnd === offset && newlineOffset !== -1
            ? newlineOffset + 1
            : lineEnd;
      }
    }

    offset = newlineOffset === -1 ? contents.length : newlineOffset + 1;
  }

  if (!prefixClosed || renderedLineCount >= totalLineCount) {
    return null;
  }

  return {
    contents: contents.slice(0, cutOffset),
    renderedLineCount,
    totalLineCount,
  };
}

/**
 * Extracts 1-based `\n`-delimited lines in `[start, end]`, matching how
 * `@pierre/diffs` numbers lines. Strips `\r` only from `\r\n` endings so lone
 * `\r` characters stay on the line where the viewer renders them.
 */
export function extractSourceLines(
  contents: string,
  span: SourceLineSpan,
): ExtractedSourceLines {
  if (
    contents.length === 0 ||
    !Number.isFinite(span.start) ||
    !Number.isFinite(span.end)
  ) {
    return { endLineNumber: 1, lines: [], startLineNumber: 1 };
  }

  const startLineNumber = Math.max(
    1,
    Math.trunc(Math.min(span.start, span.end)),
  );
  const requestedEnd = Math.max(
    startLineNumber,
    Math.trunc(Math.max(span.start, span.end)),
  );
  const lines: string[] = [];

  let lineNumber = 0;
  for (let offset = 0; offset < contents.length;) {
    lineNumber += 1;
    const newlineOffset = contents.indexOf("\n", offset);
    if (lineNumber >= startLineNumber) {
      const hasCrlf =
        newlineOffset > offset &&
        contents.charCodeAt(newlineOffset - 1) === CR_CHAR_CODE;
      const textEnd =
        newlineOffset === -1
          ? contents.length
          : hasCrlf
            ? newlineOffset - 1
            : newlineOffset;
      lines.push(contents.slice(offset, textEnd));
      if (lineNumber >= requestedEnd) {
        break;
      }
    }
    if (newlineOffset === -1) {
      break;
    }
    offset = newlineOffset + 1;
  }

  return {
    endLineNumber:
      lines.length > 0 ? startLineNumber + lines.length - 1 : startLineNumber,
    lines,
    startLineNumber,
  };
}

export function formatSourceLineSelection(
  path: string,
  contents: string,
  span: SourceLineSpan,
): string | null {
  const { endLineNumber, lines, startLineNumber } = extractSourceLines(
    contents,
    span,
  );
  if (lines.length === 0) {
    return null;
  }
  const snippet = lines.join("\n").trimEnd();
  if (snippet.trim().length === 0) {
    return null;
  }
  const rangeLabel =
    startLineNumber === endLineNumber
      ? String(startLineNumber)
      : `${startLineNumber}-${endLineNumber}`;
  return `${path}:${rangeLabel}\n${snippet}`;
}

export function formatSourceLineCopy(
  contents: string,
  span: SourceLineSpan,
): string | null {
  const { lines } = extractSourceLines(contents, span);
  return lines.length === 0 ? null : lines.join("\n");
}
