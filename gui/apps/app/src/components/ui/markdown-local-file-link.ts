import {
  isAbsoluteFilePathWithinRoot,
  normalizeAbsoluteFilePath,
} from "@/lib/links/paths";
import {
  createFilePreviewLineRange,
  type FilePreviewLineRange,
} from "@cloudroom/client-core";
import { isWindowsNetworkOrDevicePath } from "@cloudroom/domain";

export interface MarkdownPreviewLocalFileLink {
  // A folder, or an extensionless name a trusted host can't tell from one: reveal it, don't preview it.
  folder?: true;
  // An extensionless file:// URL: a file, unless a Local thread's host says it's a folder (#4190).
  maybeFolder?: true;
  lineRange: FilePreviewLineRange | null;
  path: string;
}

export type MarkdownPreviewLocalFileLinkHandler = (
  link: MarkdownPreviewLocalFileLink,
) => boolean;

export type MarkdownAbsoluteLocalFileLinkRouting =
  | { kind: "trusted-host" }
  | { kind: "contained"; rootPath: string };

export interface MarkdownRelativeLocalFileLinkRouting {
  baseDir: string;
  rootPath: string;
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/u;
const HASH_LINE_RE = /#L([0-9]+)(?:C[0-9]+)?(?:-L?([0-9]+)(?:C[0-9]+)?)?$/u;
const COLON_LINE_RE = /:([0-9]+)(?:-([0-9]+)|:[0-9]+)?$/u;
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
const HOME_RELATIVE_RE = /^~(?:[^/]*\/|$)/u;

export function isWindowsDriveLocalFilePath(path: string): boolean {
  return WINDOWS_DRIVE_RE.test(path);
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseLineRangeStrings(
  startText: string,
  endText?: string,
): FilePreviewLineRange | null {
  const startLineNumber = Number(startText);
  const endLineNumber =
    endText === undefined ? startLineNumber : Number(endText);
  return createFilePreviewLineRange({ startLineNumber, endLineNumber });
}

function splitLineSuffix(
  value: string,
): { path: string; lineRange: FilePreviewLineRange | null } | null {
  const hashLine = HASH_LINE_RE.exec(value);
  if (hashLine) {
    const lineRange = parseLineRangeStrings(hashLine[1] ?? "", hashLine[2]);
    return lineRange === null
      ? null
      : { path: value.slice(0, hashLine.index), lineRange };
  }

  const hashIndex = value.indexOf("#");
  if (hashIndex !== -1) {
    const fragment = value.slice(hashIndex + 1);
    if (
      fragment.length === 0 ||
      fragment.includes("/") ||
      fragment.includes("#")
    ) {
      return null;
    }
    return { path: value.slice(0, hashIndex), lineRange: null };
  }

  const colonLine = COLON_LINE_RE.exec(value);
  if (colonLine) {
    const lineRange = parseLineRangeStrings(colonLine[1] ?? "", colonLine[2]);
    return lineRange === null
      ? null
      : { path: value.slice(0, colonLine.index), lineRange };
  }

  return { path: value, lineRange: null };
}

function isAbsoluteLocalPathStart(path: string): boolean {
  return (
    (path.startsWith("/") || isWindowsDriveLocalFilePath(path)) &&
    !isWindowsNetworkOrDevicePath(path)
  );
}

function hasLikelyFileBasename(path: string): boolean {
  const sepIndex = isWindowsDriveLocalFilePath(path)
    ? Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"))
    : path.lastIndexOf("/");
  return path.indexOf(".", sepIndex + 1) !== -1;
}

function containsControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) < 0x20) {
      return true;
    }
  }
  return false;
}

function isValidAbsolutePath(
  path: string,
  requireFileBasename: boolean,
): boolean {
  if (!isAbsoluteLocalPathStart(path) || path === "/" || path.endsWith("/")) {
    return false;
  }
  if (isWindowsDriveLocalFilePath(path) && path.endsWith("\\")) {
    return false;
  }
  if (path.includes("?") || path.includes("#") || containsControlChar(path)) {
    return false;
  }
  return !requireFileBasename || hasLikelyFileBasename(path);
}

function parseAbsoluteFolderPath(
  decodedHref: string,
  requireFileBasename: boolean,
): string | null {
  const trimmed = decodedHref.replace(
    isWindowsDriveLocalFilePath(decodedHref) ? /[\\/]+$/u : /\/+$/u,
    "",
  );
  const hadTrailingSeparator = trimmed.length !== decodedHref.length;
  const isExtensionlessCandidate =
    requireFileBasename &&
    !hasLikelyFileBasename(trimmed) &&
    splitLineSuffix(trimmed)?.lineRange === null;
  if (
    (!hadTrailingSeparator && !isExtensionlessCandidate) ||
    !isValidAbsolutePath(trimmed, false)
  ) {
    return null;
  }
  return trimmed;
}

function parseAbsoluteHref(
  href: string,
  requireFileBasename: boolean,
  folders: boolean,
): MarkdownPreviewLocalFileLink | null {
  if (
    href.length === 0 ||
    href.trim() !== href ||
    !isAbsoluteLocalPathStart(href)
  ) {
    return null;
  }

  const decoded = safeDecode(href);
  const split = splitLineSuffix(decoded);
  if (split !== null && isValidAbsolutePath(split.path, requireFileBasename)) {
    return split;
  }

  if (!folders) {
    return null;
  }
  const folderPath = parseAbsoluteFolderPath(decoded, requireFileBasename);
  return folderPath === null
    ? null
    : { folder: true, lineRange: null, path: folderPath };
}

function extractFileUrlHref(href: string): string | null {
  try {
    const url = new URL(href);
    if (url.host.length > 0 || url.search.length > 0) {
      return null;
    }
    // Markdown percent-encodes backslashes before the URL parser sees them.
    const drivePath = url.pathname.slice(1).replace(/%5c/giu, "/");
    const pathname = isWindowsDriveLocalFilePath(drivePath)
      ? drivePath
      : url.pathname;
    return `${pathname}${url.hash}`;
  } catch {
    return null;
  }
}

export function resolveRelativeLocalFileHref({
  baseDir,
  href,
  rootPath,
}: MarkdownRelativeLocalFileLinkRouting & {
  href: string | undefined;
}): string | null {
  if (!href || href.trim() !== href) {
    return null;
  }

  const decoded = safeDecode(href);
  const split = splitLineSuffix(decoded);
  if (
    decoded.trim() !== decoded ||
    split === null ||
    split.path.length === 0 ||
    split.path.startsWith("/") ||
    split.path.startsWith("#") ||
    split.path.startsWith("?") ||
    HOME_RELATIVE_RE.test(split.path) ||
    URI_SCHEME_RE.test(split.path)
  ) {
    return null;
  }

  const normalizedBase = normalizeAbsoluteFilePath({ path: baseDir });
  const normalizedRoot = normalizeAbsoluteFilePath({ path: rootPath });
  if (
    normalizedBase === null ||
    normalizedRoot === null ||
    !isAbsoluteFilePathWithinRoot({
      candidatePath: normalizedBase,
      rootPath: normalizedRoot,
    })
  ) {
    return null;
  }

  const joined =
    normalizedBase === "/"
      ? `/${split.path}`
      : `${normalizedBase}/${split.path}`;
  const resolved = normalizeAbsoluteFilePath({ path: joined });
  if (
    resolved === null ||
    !isAbsoluteFilePathWithinRoot({
      candidatePath: resolved,
      rootPath: normalizedRoot,
    })
  ) {
    return null;
  }

  const trailingSlash = split.path.endsWith("/") && resolved !== "/" ? "/" : "";
  return `${resolved}${trailingSlash}${decoded.slice(split.path.length)}`;
}

export function parseLocalFileHref({
  absoluteLinks,
  folders = false,
  href,
}: {
  absoluteLinks: MarkdownAbsoluteLocalFileLinkRouting;
  folders?: boolean;
  href: string | undefined;
}): MarkdownPreviewLocalFileLink | null {
  if (!href) {
    return null;
  }

  const isFileUrl = href.startsWith("file://");
  const targetHref = isFileUrl ? extractFileUrlHref(href) : href;
  if (targetHref === null) {
    return null;
  }

  const requireFileBasename =
    absoluteLinks.kind === "trusted-host" && !isFileUrl;
  const link = parseAbsoluteHref(targetHref, requireFileBasename, folders);
  if (link === null || absoluteLinks.kind === "trusted-host") {
    return link !== null &&
      isFileUrl &&
      folders &&
      link.folder === undefined &&
      parseAbsoluteFolderPath(safeDecode(targetHref), true) !== null
      ? { ...link, maybeFolder: true }
      : link;
  }

  const normalizedPath = normalizeAbsoluteFilePath({ path: link.path });
  if (
    normalizedPath === null ||
    !isAbsoluteFilePathWithinRoot({
      candidatePath: normalizedPath,
      rootPath: absoluteLinks.rootPath,
    })
  ) {
    return null;
  }
  return { ...link, path: normalizedPath };
}

/** The HTML file a link opens, as a `file:` address. Null for a link to one of its lines: that shows code, not the page. */
export function linkedPage(href: string | undefined): string | null {
  const link = parseLocalFileHref({ absoluteLinks: { kind: "trusted-host" }, href });
  return (link?.lineRange === null && /\.html?$/iu.test(link.path) && buildLocalFileAnchorHref(link, href)) || null;
}

/** The HTML files a reply links to, in order, and none in code. */
export function linkedPages(text: string): string[] {
  if (!/\.html?/iu.test(text)) return [];
  const links = text.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/gu, " ").matchAll(/\]\(<?([^<>()\n]+?\.html?)>?(?:[ \t]+"[^"\n]*")?\)/giu);
  return [...new Set([...links].flatMap(([, href]) => linkedPage(href) ?? []))].slice(0, 5);
}

function formatLineAnchor(lineRange: FilePreviewLineRange | null): string {
  if (lineRange === null) {
    return "";
  }
  return lineRange.startLineNumber === lineRange.endLineNumber
    ? `#L${lineRange.startLineNumber}`
    : `#L${lineRange.startLineNumber}-L${lineRange.endLineNumber}`;
}

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu;

// UTF-16 input can contain unpaired surrogates, which encodeURIComponent rejects.
const encodeFileUrlSegment = (segment: string) =>
  encodeURIComponent(segment.replace(LONE_SURROGATE_RE, "\uFFFD"));

export function buildLocalFileAnchorHref(
  link: MarkdownPreviewLocalFileLink | null,
  originalHref: string | undefined,
): string | undefined {
  if (link && isWindowsDriveLocalFilePath(link.path)) {
    const [drive = "", ...segments] = link.path.split(/[\\/]+/u);
    return `file:///${drive}/${segments.map(encodeFileUrlSegment).join("/")}${formatLineAnchor(link.lineRange)}`;
  }
  if (!link || !link.path.startsWith("/")) {
    return originalHref;
  }
  return `file://${link.path.split("/").map(encodeFileUrlSegment).join("/")}${formatLineAnchor(link.lineRange)}`;
}
