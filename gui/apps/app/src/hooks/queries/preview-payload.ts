import {
  buildFilePreview,
  normalizeFilePreviewMimeType,
  type FilePreview,
} from "@cloudroom/client-core";
import {
  decodeBase64Bytes,
  encodeBase64Bytes,
} from "@/lib/composer/image-previews";

const MEDIA_KINDS = new Set<FilePreview["kind"]>(["image", "video", "audio"]);

export interface EncodedFilePayload {
  content: string;
  contentEncoding?: string;
  mimeType?: string | null;
}

export function decodePayloadBytes(payload: EncodedFilePayload): Uint8Array {
  return payload.contentEncoding === "base64"
    ? decodeBase64Bytes(payload.content)
    : new TextEncoder().encode(payload.content);
}

export function buildPreviewWithDataUrlFallback(args: {
  fallbackToDataUrl: (preview: FilePreview) => boolean;
  name?: string;
  path: string;
  payload: EncodedFilePayload;
  url: string;
}): FilePreview {
  const bytes = decodePayloadBytes(args.payload);
  const mimeType = normalizeFilePreviewMimeType(args.payload.mimeType ?? null);
  const preview = buildFilePreview({
    contentBytes: bytes,
    mimeType,
    name: args.name ?? args.path.split("/").at(-1),
    path: args.path,
    url: args.url,
  });
  if (!args.fallbackToDataUrl(preview)) {
    return preview;
  }
  const encoded =
    args.payload.contentEncoding === "base64"
      ? args.payload.content
      : encodeBase64Bytes(bytes);
  return { ...preview, url: `data:${mimeType};base64,${encoded}` };
}

export function isInlineMediaKind(kind: FilePreview["kind"]): boolean {
  return MEDIA_KINDS.has(kind);
}
