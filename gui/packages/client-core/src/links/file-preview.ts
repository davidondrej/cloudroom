export interface FilePreviewTarget {
  path: string;
  name?: string;
  url: string;
}

interface FilePreviewBase extends FilePreviewTarget {
  mimeType: string;
}

export type DocumentFileFormat =
  | "docx"
  | "pptx"
  | "tar"
  | "tgz"
  | "xlsx"
  | "zip";

export interface DocumentFilePreview extends FilePreviewBase {
  kind: "document";
  format: DocumentFileFormat;
  contentBytes: Uint8Array;
}

export interface TextFilePreview extends FilePreviewBase {
  kind: "text";
  content: string;
}

export type FilePreview =
  | DocumentFilePreview
  | TextFilePreview
  | (FilePreviewBase & { kind: "audio"; sizeBytes?: number })
  | (FilePreviewBase & { kind: "image" })
  | (FilePreviewBase & { kind: "video" })
  | (FilePreviewBase & { kind: "unsupported" });

export type EnvironmentFilePreviewSource =
  | { kind: "working-tree" }
  | { kind: "head" }
  | { kind: "merge-base"; ref: string };

export type WorkspaceFilePreviewStatusLabel = "deleted";

export interface FilePreviewLineRange {
  startLineNumber: number;
  endLineNumber: number;
}

export interface HostFileTabState {
  path: string;
  lineRange: FilePreviewLineRange | null;
}

export type ThreadStorageFileTabState = HostFileTabState;

export interface WorkspaceFileTabState extends HostFileTabState {
  source: EnvironmentFilePreviewSource;
  statusLabel: WorkspaceFilePreviewStatusLabel | null;
}

export interface MediaFilePreviewType {
  kind: "image" | "audio" | "video";
  mimeType: string;
}

const MEDIA_MIME_TYPES = {
  image: {
    ".avif": "image/avif",
    ".bmp": "image/bmp",
    ".gif": "image/gif",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".ico": "image/vnd.microsoft.icon",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".svgz": "image/svg+xml",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".webp": "image/webp",
  },
  video: {
    ".3g2": "video/3gpp2",
    ".3gp": "video/3gpp",
    ".avi": "video/x-msvideo",
    ".m4v": "video/x-m4v",
    ".mov": "video/quicktime",
    ".mp4": "video/mp4",
    ".mpeg": "video/mpeg",
    ".mpg": "video/mpeg",
    ".ogv": "video/ogg",
    ".webm": "video/webm",
    ".wmv": "video/x-ms-wmv",
  },
  audio: {
    ".aac": "audio/aac",
    ".flac": "audio/flac",
    ".m4a": "audio/mp4",
    ".mp3": "audio/mpeg",
    ".oga": "audio/ogg",
    ".ogg": "audio/ogg",
    ".opus": "audio/opus",
    ".wav": "audio/wav",
    ".weba": "audio/webm",
  },
};

const DOCUMENT_FORMATS: [extension: string, format: DocumentFileFormat][] = [
  [".xlsx", "xlsx"],
  [".xlsm", "xlsx"],
  [".docx", "docx"],
  [".docm", "docx"],
  [".pptx", "pptx"],
  [".pptm", "pptx"],
  [".zip", "zip"],
  [".tar", "tar"],
  [".tar.gz", "tgz"],
  [".tgz", "tgz"],
];

/** Text formats whose mime type doesn't start with `text/`. */
const TEXT_APPLICATION_TYPES = new Set(
  [
    "ecmascript",
    "javascript",
    "json",
    "ld+json",
    "sql",
    "toml",
    "typescript",
    "x-httpd-php",
    "x-sh",
    "x-typescript",
    "xml",
    "x-yaml",
    "yaml",
  ].map((subtype) => `application/${subtype}`),
);

const hasExtension = (path: string, extensions: readonly string[]) =>
  extensions.some((extension) => path.toLowerCase().endsWith(extension));

export function getMediaFilePreviewType(
  path: string,
): MediaFilePreviewType | null {
  const extension = /[^/\\](\.[^./\\]*)$/u.exec(path)?.[1]?.toLowerCase();
  if (!extension) return null;
  for (const kind of ["image", "video", "audio"] as const) {
    const mimeType = new Map(Object.entries(MEDIA_MIME_TYPES[kind])).get(
      extension,
    );
    if (mimeType) return { kind, mimeType };
  }
  return null;
}

export function getDocumentFileFormat(path: string): DocumentFileFormat | null {
  const match = DOCUMENT_FORMATS.find(([ext]) => hasExtension(path, [ext]));
  return match?.[1] ?? null;
}

export const isHtmlFilePreviewPath = (path: string): boolean =>
  hasExtension(path, [".html"]);

export const normalizeFilePreviewMimeType = (value: string | null): string =>
  value?.replace(/;.*/su, "").trim().toLowerCase() ||
  "application/octet-stream";

function isTextPreviewOf(
  preview: FilePreview,
  mimeTypes: readonly string[],
  extensions: readonly string[],
): boolean {
  return (
    preview.kind === "text" &&
    (mimeTypes.includes(preview.mimeType) ||
      hasExtension(preview.path, extensions) ||
      hasExtension(preview.name ?? "", extensions))
  );
}

export const isMarkdownFilePreview = (preview: FilePreview): boolean =>
  isTextPreviewOf(
    preview,
    ["text/markdown", "text/x-markdown"],
    [".md", ".markdown"],
  );

export const isCsvFilePreview = (preview: FilePreview): boolean =>
  isTextPreviewOf(preview, ["application/csv", "text/csv"], [".csv"]);

function readUtf8(bytes: Uint8Array, declaredAsText: boolean): string | null {
  try {
    const decoder = new TextDecoder("utf-8", { fatal: !declaredAsText });
    const text = decoder.decode(bytes);
    return text.includes("\u0000") ? null : text;
  } catch {
    return null;
  }
}

/** A preview that streams from its URL, chosen by file name alone. */
export function buildDirectMediaFilePreview(
  target: FilePreviewTarget,
): FilePreview | null {
  const { path, name, url } = target;
  const media = getMediaFilePreviewType(name ?? path);
  return (
    media && { path, ...(name === undefined ? {} : { name }), url, ...media }
  );
}

export function buildFilePreview({
  contentBytes,
  mimeType,
  name,
  path,
  url,
}: FilePreviewTarget & {
  contentBytes: Uint8Array;
  mimeType: string;
}): FilePreview {
  const base = { mimeType, ...(name === undefined ? {} : { name }), path, url };
  if (mimeType.startsWith("image/")) return { ...base, kind: "image" };

  const fileName = name ?? path;
  if (hasExtension(fileName, Object.keys(MEDIA_MIME_TYPES.audio))) {
    return { ...base, kind: "audio", sizeBytes: contentBytes.byteLength };
  }
  const format = getDocumentFileFormat(fileName);
  if (format) return { ...base, kind: "document", format, contentBytes };

  const declaredAsText =
    mimeType.startsWith("text/") ||
    mimeType.endsWith("+json") ||
    mimeType.endsWith("+xml") ||
    TEXT_APPLICATION_TYPES.has(mimeType);
  // Text wins over video: a `.ts` source file is often served as `video/mp2t`.
  const content = readUtf8(contentBytes, declaredAsText);
  if (content !== null) return { ...base, kind: "text", content };
  if (mimeType.startsWith("video/")) return { ...base, kind: "video" };
  return { ...base, kind: "unsupported" };
}

export function createFilePreviewLineRange({
  startLineNumber: start,
  endLineNumber: end,
}: FilePreviewLineRange): FilePreviewLineRange | null {
  const valid =
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= 1 &&
    start <= end;
  return valid ? { startLineNumber: start, endLineNumber: end } : null;
}

export function areFilePreviewLineRangesEqual({
  a,
  b,
}: {
  a: FilePreviewLineRange | null;
  b: FilePreviewLineRange | null;
}): boolean {
  return (
    a?.startLineNumber === b?.startLineNumber &&
    a?.endLineNumber === b?.endLineNumber
  );
}

export const getFilePreviewLineRangeStart = ({
  lineRange,
}: {
  lineRange: FilePreviewLineRange | null;
}): number | null => lineRange?.startLineNumber ?? null;

export const areEnvironmentFilePreviewSourcesEqual = (
  a: EnvironmentFilePreviewSource,
  b: EnvironmentFilePreviewSource,
): boolean =>
  a.kind === b.kind &&
  (a.kind !== "merge-base" || b.kind !== "merge-base" || a.ref === b.ref);
