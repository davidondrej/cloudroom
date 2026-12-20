import {
  isWindowsDriveLocalFilePath,
  parseLocalFileHref,
  type MarkdownAbsoluteLocalFileLinkRouting,
} from "./markdown-local-file-link.js";
import type { MarkdownTextEdit } from "./markdown-normalization-edits.js";

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})\s*$/;
const INDENTED_CODE_RE = /^(?: {4}|\t)/;
const INLINE_SPACE_RE = /[ \t]/;
const MALFORMED_QUOTE_CANDIDATE_RE = /[ \t]["']/;
const MARKDOWN_ESCAPE_RE = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;

const TRUSTED_HOST: MarkdownAbsoluteLocalFileLinkRouting = {
  kind: "trusted-host",
};

interface FenceState {
  char: string;
  length: number;
}

interface PayloadParts {
  leading: string;
  destination: string;
  suffix: string;
}

interface LinkRepair {
  endIndex: number;
  replacement: string;
}

interface BacktickRun {
  start: number;
  end: number;
  maxLenAfter: number;
}

function isSpaceOrTab(code: number): boolean {
  return code === 32 || code === 9;
}

// Track for each index on a line whether the most recent '[' before it was unescaped.
function buildOpenBracketMask(line: string): Uint8Array {
  const mask = new Uint8Array(line.length);
  let hasOpen = 0;
  let backslashes = 0;

  for (let i = 0; i < line.length; i += 1) {
    mask[i] = hasOpen;
    const code = line.charCodeAt(i);
    if (code === 91) {
      hasOpen = backslashes % 2 === 0 ? 1 : 0;
    }
    backslashes = code === 92 ? backslashes + 1 : 0;
  }

  return mask;
}

// Index maximal backtick runs and each run's suffix-max closing run length so inline code-span
// skipping runs in O(n) total time across the line with exact parity.
function indexBacktickRuns(line: string): BacktickRun[] {
  const runs: BacktickRun[] = [];
  let i = 0;

  while (i < line.length) {
    if (line.charCodeAt(i) !== 96) {
      i += 1;
      continue;
    }
    const start = i;
    while (i < line.length && line.charCodeAt(i) === 96) {
      i += 1;
    }
    runs.push({ start, end: i, maxLenAfter: 0 });
  }

  let suffixMax = 0;
  for (let r = runs.length - 1; r >= 0; r -= 1) {
    const run = runs[r];
    if (run !== undefined) {
      run.maxLenAfter = suffixMax;
      suffixMax = Math.max(suffixMax, run.end - run.start);
    }
  }

  return runs;
}

function buildParenCloseMap(
  line: string,
  treatBackslashAsPathSeparator: boolean,
): Int32Array {
  const closes = new Int32Array(line.length).fill(-1);
  const stack: number[] = [];

  for (let i = 0; i < line.length; i += 1) {
    const code = line.charCodeAt(i);
    if (code === 10 || code === 13) {
      stack.length = 0;
      continue;
    }
    if (code === 92 && !treatBackslashAsPathSeparator && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (code === 40) {
      stack.push(i);
    } else if (code === 41) {
      const openIndex = stack.pop();
      if (openIndex !== undefined) {
        closes[openIndex] = i;
      }
    }
  }

  return closes;
}

function findQuotedTitleBoundary(
  core: string,
  quoteCode: number,
): number | null {
  let i = 0;
  while (i < core.length - 1) {
    if (
      !isSpaceOrTab(core.charCodeAt(i)) ||
      core.charCodeAt(i + 1) !== quoteCode
    ) {
      i += 1;
      continue;
    }
    let j = i + 2;
    while (j < core.length) {
      const code = core.charCodeAt(j);
      if (code === 92 && j + 1 < core.length) {
        j += 2;
        continue;
      }
      if (code === quoteCode) {
        break;
      }
      j += 1;
    }
    if (j === core.length - 1) {
      return i;
    }
    if (j >= core.length) {
      return null;
    }
    // Every quote in (i + 1, j) was escaped, so no earlier unescaped title can start before j.
    i = Math.max(i + 1, j - 1);
  }
  return null;
}

function findParenthesizedTitleBoundary(core: string): number | null {
  const stack: number[] = [];
  let poppedAtEnd: number | undefined;

  for (let i = 0; i < core.length; i += 1) {
    const code = core.charCodeAt(i);
    if (code === 92 && i + 1 < core.length) {
      i += 1;
      continue;
    }
    if (code === 40) {
      stack.push(i);
    } else if (code === 41) {
      const openIndex = stack.pop();
      if (i === core.length - 1) {
        poppedAtEnd = openIndex;
      }
    }
  }

  if (
    poppedAtEnd !== undefined &&
    poppedAtEnd > 0 &&
    isSpaceOrTab(core.charCodeAt(poppedAtEnd - 1))
  ) {
    return poppedAtEnd - 1;
  }
  return null;
}

function splitLinkPayload(raw: string): PayloadParts | null {
  let start = 0;
  while (start < raw.length && isSpaceOrTab(raw.charCodeAt(start))) {
    start += 1;
  }
  let end = raw.length;
  while (end > start && isSpaceOrTab(raw.charCodeAt(end - 1))) {
    end -= 1;
  }

  const leading = raw.slice(0, start);
  const trailing = raw.slice(end);
  const core = raw.slice(start, end);
  if (core.length === 0) {
    return { leading, destination: "", suffix: trailing };
  }

  const lastCode = core.charCodeAt(core.length - 1);
  let titleBoundary: number | null = null;
  if (lastCode === 34 || lastCode === 39) {
    titleBoundary = findQuotedTitleBoundary(core, lastCode);
  } else if (lastCode === 41) {
    titleBoundary = findParenthesizedTitleBoundary(core);
  }

  if (titleBoundary === null) {
    if (MALFORMED_QUOTE_CANDIDATE_RE.test(core)) {
      return null;
    }
    return { leading, destination: core, suffix: trailing };
  }

  return {
    leading,
    destination: core.slice(0, titleBoundary),
    suffix: `${core.slice(titleBoundary)}${trailing}`,
  };
}

function repairBareDestination(raw: string): string | null {
  const payload = splitLinkPayload(raw);
  if (payload === null) {
    return null;
  }

  if (isWindowsDriveLocalFilePath(payload.destination)) {
    const normalized = payload.destination.replaceAll("\\", "/");
    if (
      normalized.includes("<") ||
      normalized.includes(">") ||
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST,
        folders: true,
        href: normalized,
      }) === null
    ) {
      return null;
    }
    return `${payload.leading}<${normalized}>${payload.suffix}`;
  }

  const destination = payload.destination.replace(MARKDOWN_ESCAPE_RE, "$1");
  if (
    !INLINE_SPACE_RE.test(destination) ||
    destination.includes("<") ||
    destination.includes(">") ||
    (!destination.startsWith("/") && !destination.startsWith("file://")) ||
    parseLocalFileHref({
      absoluteLinks: TRUSTED_HOST,
      href: destination,
    }) === null
  ) {
    return null;
  }
  return `${payload.leading}<${destination}>${payload.suffix}`;
}

function repairLine(
  line: string,
  edits?: MarkdownTextEdit[],
  lineStart = 0,
): string {
  if (!line.includes("](")) {
    return line;
  }

  const openBracketMask = buildOpenBracketMask(line);
  const backtickRuns = line.includes("`") ? indexBacktickRuns(line) : null;
  let backtickRunIndex = 0;
  let cachedCloseAngle = -2;
  let cachedOpenAngle = -2;
  let markdownParenCloses: Int32Array | null = null;
  let windowsParenCloses: Int32Array | null = null;

  const getParenClose = (
    openParenIndex: number,
    isWindows: boolean,
  ): number => {
    if (isWindows) {
      windowsParenCloses ??= buildParenCloseMap(line, true);
      return windowsParenCloses[openParenIndex] ?? -1;
    }
    markdownParenCloses ??= buildParenCloseMap(line, false);
    return markdownParenCloses[openParenIndex] ?? -1;
  };

  const tryRepairAngleBracketLocal = (
    openAngleIndex: number,
  ): LinkRepair | null => {
    if (cachedCloseAngle === -1) {
      return null;
    }
    if (cachedCloseAngle <= openAngleIndex) {
      cachedCloseAngle = line.indexOf(">", openAngleIndex + 1);
      if (cachedCloseAngle === -1) {
        return null;
      }
    }
    const isWindows = isWindowsDriveLocalFilePath(
      line.slice(openAngleIndex + 1, openAngleIndex + 4),
    );
    if (
      !isWindows &&
      line.charCodeAt(openAngleIndex + 1) !== 47 &&
      !line.startsWith("file://", openAngleIndex + 1)
    ) {
      return null;
    }
    if (cachedOpenAngle !== -1 && cachedOpenAngle <= openAngleIndex) {
      cachedOpenAngle = line.indexOf("<", openAngleIndex + 1);
    }
    if (cachedOpenAngle !== -1 && cachedOpenAngle < cachedCloseAngle) {
      return null;
    }
    const rawDest = line.slice(openAngleIndex + 1, cachedCloseAngle);
    const normalized = isWindows ? rawDest.replaceAll("\\", "/") : rawDest;
    if (
      parseLocalFileHref({
        absoluteLinks: TRUSTED_HOST,
        folders: true,
        href: normalized,
      }) === null
    ) {
      return null;
    }
    return {
      endIndex: cachedCloseAngle + 1,
      replacement: `<${normalized}>`,
    };
  };

  let out = "";
  let copiedTo = 0;
  let i = 0;

  while (i < line.length) {
    const code = line.charCodeAt(i);

    if (code === 96 && backtickRuns !== null) {
      while (backtickRunIndex < backtickRuns.length) {
        const current = backtickRuns[backtickRunIndex];
        if (current === undefined || current.end > i) {
          break;
        }
        backtickRunIndex += 1;
      }
      const run = backtickRuns[backtickRunIndex];
      if (run !== undefined) {
        const matchLen = Math.min(run.end - i, run.maxLenAfter);
        if (matchLen === 0) {
          i = run.end;
        } else {
          for (let q = backtickRunIndex + 1; q < backtickRuns.length; q += 1) {
            const candidate = backtickRuns[q];
            if (
              candidate !== undefined &&
              candidate.end - candidate.start >= matchLen
            ) {
              i = candidate.start + matchLen;
              backtickRunIndex = q;
              break;
            }
          }
        }
        continue;
      }
    }

    if (
      code === 93 &&
      openBracketMask[i] === 1 &&
      line.charCodeAt(i + 1) === 40
    ) {
      const destStart = i + 2;
      let firstNonSpace = destStart;
      while (
        firstNonSpace < line.length &&
        isSpaceOrTab(line.charCodeAt(firstNonSpace))
      ) {
        firstNonSpace += 1;
      }
      let repair: LinkRepair | null = null;

      if (line.charCodeAt(firstNonSpace) === 60) {
        const angleRepair = tryRepairAngleBracketLocal(firstNonSpace);
        if (angleRepair !== null) {
          repair = {
            ...angleRepair,
            replacement: `${line.slice(destStart, firstNonSpace)}${angleRepair.replacement}`,
          };
        }
      } else {
        const isWindows = isWindowsDriveLocalFilePath(
          line.slice(firstNonSpace, firstNonSpace + 3),
        );
        const maybeLocal =
          isWindows ||
          line.startsWith("/", firstNonSpace) ||
          line.startsWith("\\/", firstNonSpace) ||
          line.startsWith("file", firstNonSpace);
        const destEnd = maybeLocal
          ? getParenClose(destStart - 1, isWindows)
          : -1;
        if (destEnd !== -1) {
          const replacement = repairBareDestination(
            line.slice(destStart, destEnd),
          );
          if (replacement !== null) {
            repair = { endIndex: destEnd, replacement };
          }
        }
      }

      if (repair !== null) {
        edits?.push({
          start: lineStart + destStart,
          end: lineStart + repair.endIndex,
          replacement: repair.replacement,
        });
        out += line.slice(copiedTo, destStart);
        out += repair.replacement;
        copiedTo = repair.endIndex;
        i = repair.endIndex;
        continue;
      }
    }

    i += 1;
  }

  return copiedTo === 0 ? line : out + line.slice(copiedTo);
}

export function normalizeLocalFileMarkdownLinks(
  content: string,
  edits?: MarkdownTextEdit[],
): string {
  if (!content.includes("](")) {
    return content;
  }

  let fence: FenceState | null = null;
  let out = "";
  let copiedTo = 0;
  let lineStart = 0;

  while (lineStart < content.length) {
    const newlineIndex = content.indexOf("\n", lineStart);
    const lineEnd = newlineIndex === -1 ? content.length : newlineIndex + 1;
    const line = content.slice(lineStart, lineEnd);

    if (fence !== null) {
      const closeMatch = FENCE_CLOSE_RE.exec(line);
      if (
        closeMatch?.[1] &&
        closeMatch[1][0] === fence.char &&
        closeMatch[1].length >= fence.length
      ) {
        fence = null;
      }
    } else {
      const openMatch = FENCE_OPEN_RE.exec(line);
      const fenceMarker = openMatch?.[1];
      if (fenceMarker !== undefined) {
        fence = { char: fenceMarker.charAt(0), length: fenceMarker.length };
      } else if (!INDENTED_CODE_RE.test(line)) {
        const repaired = repairLine(line, edits, lineStart);
        if (repaired !== line) {
          out += content.slice(copiedTo, lineStart);
          out += repaired;
          copiedTo = lineEnd;
        }
      }
    }

    lineStart = lineEnd;
  }

  return copiedTo === 0 ? content : out + content.slice(copiedTo);
}
