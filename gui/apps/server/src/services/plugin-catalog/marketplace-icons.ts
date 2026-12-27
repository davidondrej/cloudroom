import { open } from "node:fs/promises";
import {
  listPluginMarketplaceIcons,
  type DbConnection,
  type PluginMarketplaceIconRow,
  type UpsertPluginMarketplaceIconInput,
} from "@cloudroom/db";
import { assertValidPluginCompactIconSvg } from "@cloudroom/plugin-build";
import { brandingAssetHash } from "../plugins/app-bundle.js";
import { realPathInside } from "../plugins/install-sources.js";
import {
  assertPublicMarketplaceUrl,
  boundedResponseBytes,
  MARKETPLACE_FETCH_TIMEOUT_MS,
  marketplaceErrorMessage,
  type MarketplaceFetch,
} from "./marketplace-http.js";
import {
  resolveEntryIcon,
  type MarketplaceEntry,
  type MarketplaceIconBase,
  type MarketplaceIconLocation,
} from "./marketplace-manifest.js";

const MAX_ICON_BYTES = 256 * 1024;
const ICON_WORKERS = 6;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const RIFF_MAGIC = Buffer.from("RIFF");
const WEBP_MAGIC = Buffer.from("WEBP");

const hasMagic = (bytes: Uint8Array, offset: number, sig: Buffer): boolean =>
  bytes.byteLength >= offset + sig.byteLength &&
  Buffer.from(bytes.buffer, bytes.byteOffset + offset, sig.byteLength).equals(
    sig,
  );

function verifyIconFormat(pathname: string, bytes: Uint8Array): string {
  if (bytes.byteLength > MAX_ICON_BYTES) {
    throw new Error(`icon exceeds ${MAX_ICON_BYTES} bytes`);
  }
  const lower = pathname.toLowerCase();
  if (lower.endsWith(".svg")) {
    assertValidPluginCompactIconSvg(bytes, "icon");
    return "image/svg+xml";
  }
  if (lower.endsWith(".png")) {
    if (!hasMagic(bytes, 0, PNG_MAGIC))
      throw new Error("icon is not a PNG file");
    return "image/png";
  }
  if (lower.endsWith(".webp")) {
    if (!hasMagic(bytes, 0, RIFF_MAGIC) || !hasMagic(bytes, 8, WEBP_MAGIC)) {
      throw new Error("icon is not a WebP file");
    }
    return "image/webp";
  }
  throw new Error("icon must be a .svg, .png, or .webp file");
}

export const marketplaceIconContentType = (
  iconUrl: string,
  bytes: Uint8Array,
): string => verifyIconFormat(new URL(iconUrl).pathname, bytes);

export async function readBoundedMarketplaceIconFile(
  path: string,
): Promise<Uint8Array> {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("icon is not a regular file");
    if (info.size > MAX_ICON_BYTES) {
      throw new Error(`icon exceeds ${MAX_ICON_BYTES} bytes`);
    }
    const buf = Buffer.allocUnsafe(MAX_ICON_BYTES + 1);
    let read = 0;
    while (read < buf.byteLength) {
      const { bytesRead } = await handle.read(
        buf,
        read,
        buf.byteLength - read,
        read,
      );
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    if (read > MAX_ICON_BYTES) {
      throw new Error(`icon exceeds ${MAX_ICON_BYTES} bytes`);
    }
    return buf.subarray(0, read);
  } finally {
    await handle.close();
  }
}

const stripTimestamp = ({
  updatedAt: _updatedAt,
  ...rest
}: PluginMarketplaceIconRow): UpsertPluginMarketplaceIconInput => rest;

export async function fetchMarketplaceIcons(args: {
  db: DbConnection;
  marketplaceName: string;
  base: MarketplaceIconBase;
  entries: readonly MarketplaceEntry[];
  onlyMissing: boolean;
  fetch: MarketplaceFetch;
  warn?: (message: string) => void;
}): Promise<UpsertPluginMarketplaceIconInput[]> {
  const { db, marketplaceName, base, entries, onlyMissing, fetch, warn } = args;
  const targets = new Map<string, MarketplaceIconLocation>();
  for (const entry of entries) {
    try {
      const icon = resolveEntryIcon(entry, base);
      if (icon) targets.set(entry.id, icon);
    } catch (error) {
      warn?.(
        `marketplace ${marketplaceName} entry "${entry.id}": ${marketplaceErrorMessage(error)}`,
      );
    }
  }

  const cachedByEntry = new Map(
    listPluginMarketplaceIcons(db, marketplaceName).map((r) => [r.entryId, r]),
  );
  const resolved = new Map<string, UpsertPluginMarketplaceIconInput>();
  const queue = [...targets.entries()];
  let cursor = 0;

  async function fetchOne(
    entryId: string,
    icon: MarketplaceIconLocation,
  ): Promise<void> {
    const sourceUrl =
      icon.kind === "remote" ? icon.url : `file:${icon.relativePath}`;
    const existing = cachedByEntry.get(entryId);
    const reusable = existing?.sourceUrl === sourceUrl ? existing : undefined;

    if (onlyMissing && icon.kind === "remote" && reusable) {
      resolved.set(entryId, stripTimestamp(reusable));
      return;
    }

    try {
      let bytes: Uint8Array;
      let contentType: string;
      let etag: string | null = null;

      if (icon.kind === "local") {
        if (base.kind !== "dir") {
          throw new Error("local icons require a directory base");
        }
        const safePath = await realPathInside(
          base.root,
          icon.path,
          `entry "${entryId}" icon`,
        );
        bytes = await readBoundedMarketplaceIconFile(safePath);
        contentType = verifyIconFormat(icon.relativePath, bytes);
      } else {
        assertPublicMarketplaceUrl(icon.url);
        const headers = new Headers({ accept: "image/*" });
        if (reusable?.etag != null) {
          headers.set("if-none-match", reusable.etag);
        }
        const res = await fetch(icon.url, {
          method: "GET",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(MARKETPLACE_FETCH_TIMEOUT_MS),
        });
        if (res.status === 304 && reusable) {
          await res.body?.cancel();
          resolved.set(entryId, stripTimestamp(reusable));
          return;
        }
        if (!res.ok) {
          await res.body?.cancel();
          throw new Error(`request failed with HTTP ${res.status}`);
        }
        bytes = await boundedResponseBytes(res, MAX_ICON_BYTES, "icon");
        contentType = marketplaceIconContentType(icon.url, bytes);
        etag = res.headers.get("etag");
      }

      resolved.set(entryId, {
        marketplaceName,
        entryId,
        sourceUrl,
        contentType,
        etag,
        contentHash: brandingAssetHash(bytes),
        bytes: Buffer.from(bytes),
      });
    } catch (error) {
      warn?.(
        `marketplace ${marketplaceName} entry "${entryId}" icon ${sourceUrl} was rejected: ${marketplaceErrorMessage(error)}`,
      );
      if (reusable) resolved.set(entryId, stripTimestamp(reusable));
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(ICON_WORKERS, queue.length) }, async () => {
      while (cursor < queue.length) {
        const pair = queue[cursor++];
        if (pair) await fetchOne(pair[0], pair[1]);
      }
    }),
  );

  return [...targets.keys()]
    .map((entryId) => resolved.get(entryId))
    .filter((v): v is UpsertPluginMarketplaceIconInput => v !== undefined);
}
