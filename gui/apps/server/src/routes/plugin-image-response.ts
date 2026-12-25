import type { Context } from "hono";

const IMMUTABLE_CACHE_HEADER = "public, max-age=31536000, immutable";
const NO_STORE_CACHE_HEADER = "no-store";
const IMAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'";

export function hashedAssetCacheControl(
  requestedHash: string | undefined,
  actualHash: string,
): string {
  return requestedHash === actualHash
    ? IMMUTABLE_CACHE_HEADER
    : NO_STORE_CACHE_HEADER;
}

export function pluginImageResponse(
  context: Pick<Context, "body">,
  asset: { bytes: Uint8Array; contentType: string },
  cacheControl: string,
): Response {
  const payload = new Uint8Array(asset.bytes);
  return context.body(payload, 200, {
    "cache-control": cacheControl,
    "content-security-policy": IMAGE_CSP,
    "content-type": asset.contentType,
    "x-content-type-options": "nosniff",
  });
}
