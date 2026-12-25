// Pictures in the composer: local previews, small tile copies, remembered sizes, base64.

/** Sets the newest entry and returns the oldest one that no longer fits. */
function setNewest<Value>(
  entries: Map<string, Value>,
  key: string,
  value: Value,
  limit: number,
): string | undefined {
  entries.delete(key);
  entries.set(key, value);
  const [oldest] = entries.keys();
  if (entries.size <= limit || oldest === undefined) return undefined;
  return oldest;
}

const MAX_LOCAL_PREVIEWS = 24;
const localPreviews = new Map<
  string,
  { src: string; aspectRatio: number | null }
>();

/** Shows an attached image from memory, without waiting for its upload. */
export function registerLocalAttachmentPreview(path: string, file: Blob): void {
  // Browsers can't draw HEIC.
  if (!file.type.startsWith("image/") || /^image\/hei[cf]/iu.test(file.type))
    return;
  if (typeof URL.createObjectURL !== "function") return;
  releaseLocalAttachmentPreview(path);
  const preview = { src: URL.createObjectURL(file), aspectRatio: null };
  const oldest = setNewest(localPreviews, path, preview, MAX_LOCAL_PREVIEWS);
  if (oldest !== undefined) releaseLocalAttachmentPreview(oldest);
}

export const getLocalAttachmentPreviewSrc = (path: string): string | null =>
  localPreviews.get(path)?.src ?? null;

export function rememberLocalAttachmentAspectRatio(
  path: string,
  width: number,
  height: number,
): void {
  const preview = localPreviews.get(path);
  if (preview && width > 0 && height > 0) preview.aspectRatio = width / height;
}

export const getLocalAttachmentAspectRatio = (path: string): number | null =>
  localPreviews.get(path)?.aspectRatio ?? null;

export function releaseLocalAttachmentPreview(path: string): void {
  const preview = localPreviews.get(path);
  if (!preview) return;
  localPreviews.delete(path);
  URL.revokeObjectURL?.(preview.src);
}

export function clearLocalAttachmentPreviews(): void {
  for (const path of [...localPreviews.keys()])
    releaseLocalAttachmentPreview(path);
}

export interface AttachmentThumbnail {
  src: string;
  /** The original image's size. */
  width: number;
  height: number;
}

// Composer tiles are 56px. Full-size photos there (12-48MP) thrash the browser's decode cache
// and make typing lag, so tiles draw a small copy.
const THUMBNAIL_SIZE_PX = 168;
const MAX_THUMBNAILS = 48;
const THUMBNAIL_FETCH_TIMEOUT_MS = 15_000;
const thumbnails = new Map<string, Promise<AttachmentThumbnail | null>>();
let lastDecode: Promise<unknown> = Promise.resolve();

export const canMakeAttachmentThumbnails = (): boolean =>
  typeof createImageBitmap === "function" &&
  typeof URL.createObjectURL === "function";

async function drawThumbnail(image: Blob): Promise<AttachmentThumbnail | null> {
  const bitmap = await createImageBitmap(image);
  try {
    const { width, height } = bitmap;
    const side = Math.min(width, height);
    if (side <= 0) return null;
    // Never enlarge a small picture.
    const size = Math.min(THUMBNAIL_SIZE_PX, side);
    const canvas = Object.assign(document.createElement("canvas"), {
      width: size,
      height: size,
    });
    const context = canvas.getContext("2d");
    // Without this the tile would show a blank copy instead of the original.
    if (!context) return null;
    context.imageSmoothingQuality = "high";
    const [left, top] = [(width - side) / 2, (height - side) / 2];
    context.drawImage(bitmap, left, top, side, side, 0, 0, size, size);
    const copy = await new Promise<Blob | null>((done) =>
      canvas.toBlob(done, "image/webp", 0.85),
    );
    return copy && { src: URL.createObjectURL(copy), width, height };
  } finally {
    bitmap.close();
  }
}

async function makeThumbnail(src: string): Promise<AttachmentThumbnail | null> {
  try {
    const response = await fetch(src, {
      signal: AbortSignal.timeout(THUMBNAIL_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const image = await response.blob();
    // One decode at a time: each full-size one briefly holds up to ~200MB.
    const drawn = lastDecode.then(() => drawThumbnail(image));
    lastDecode = drawn.catch(() => null);
    return await drawn;
  } catch {
    return null;
  }
}

export function getAttachmentThumbnail(
  src: string,
): Promise<AttachmentThumbnail | null> {
  const known = thumbnails.get(src);
  if (known) return known;
  const thumbnail = makeThumbnail(src);
  const oldest = setNewest(thumbnails, src, thumbnail, MAX_THUMBNAILS);
  // Its URL stays alive: a mounted tile may still show it, and each is about 1KB.
  if (oldest !== undefined) thumbnails.delete(oldest);
  return thumbnail;
}

const MAX_IMAGE_DIMENSIONS = 500;
const imageDimensions = new Map<string, { width: number; height: number }>();

export function rememberImageDimensions(
  url: string,
  width: number,
  height: number,
): void {
  if (!url || !(width > 0 && height > 0)) return;
  const oldest = setNewest(
    imageDimensions,
    url,
    { width, height },
    MAX_IMAGE_DIMENSIONS,
  );
  if (oldest !== undefined) imageDimensions.delete(oldest);
}

export const getImageDimensions = (
  url: string,
): { width: number; height: number } | null => imageDimensions.get(url) ?? null;

export function decodeBase64Bytes(content: string): Uint8Array {
  const binary = atob(content);
  return new Uint8Array(binary.length).map((_, index) =>
    binary.charCodeAt(index),
  );
}

/** In chunks: a large file has more bytes than a call can take arguments. */
export function encodeBase64Bytes(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let start = 0; start < bytes.length; start += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(start, start + chunkSize));
  }
  return btoa(binary);
}
