import {
  commandListResponseSchema,
  type CommandListResponse,
} from "@cloudroom/server-contract";
import { createLastKnownCache } from "@/lib/last-known-cache";

// The last slash-command list per project and provider. Threads in other
// environments preview it while their own list loads, so `/` feels instant.
const commandCatalogCache = createLastKnownCache({
  prefix: "room.command-catalog",
  version: "2",
  schema: commandListResponseSchema,
  maxEntries: 32,
});

export function commandCatalogCacheKey(
  projectId: string | undefined,
  providerId: string | undefined,
): string {
  return commandCatalogCache.key(projectId ?? null, providerId ?? null);
}

// Parsed once per key: the menu reads this on every render until a fetch lands.
const parsed = new Map<string, CommandListResponse | null>();
// Keys refreshed during this app session. Older localStorage entries still
// preview immediately, but focus triggers one background refresh to update them.
const freshThisSession = new Set<string>();

export function readCachedCommandCatalog(
  key: string,
): CommandListResponse | null {
  if (!parsed.has(key)) parsed.set(key, commandCatalogCache.read(key));
  return parsed.get(key) ?? null;
}

export function hasFreshCommandCatalog(key: string): boolean {
  return freshThisSession.has(key);
}

export function markCommandCatalogsStale(): void {
  freshThisSession.clear();
}

export function writeCachedCommandCatalog(
  key: string,
  value: CommandListResponse,
): void {
  parsed.set(key, value);
  freshThisSession.add(key);
  commandCatalogCache.write(key, value);
}

export function clearCachedCommandCatalogs(): void {
  parsed.clear();
  freshThisSession.clear();
  commandCatalogCache.clear();
}
