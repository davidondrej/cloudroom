import { AsyncLocalStorage } from "node:async_hooks";
import type { DbConnection } from "@cloudroom/db";
import { weakMapGetOrCreate } from "../lib/per-db-registry.js";

const storageByDb = new WeakMap<DbConnection, AsyncLocalStorage<string>>();

export function withHostCleanup<T>(
  deps: { db: DbConnection },
  hostId: string | null,
  run: () => Promise<T>,
): Promise<T> {
  if (hostId === null) {
    return run();
  }
  return weakMapGetOrCreate(
    storageByDb,
    deps.db,
    () => new AsyncLocalStorage<string>(),
  ).run(hostId, run);
}

export function isHostCleanupAllowed(
  deps: { db: DbConnection },
  hostId: string,
): boolean {
  const activeHost = storageByDb.get(deps.db)?.getStore();
  return activeHost === hostId;
}
