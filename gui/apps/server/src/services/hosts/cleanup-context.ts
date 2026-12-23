import { AsyncLocalStorage } from "node:async_hooks";
import type { DbConnection } from "@cloudroom/db";

const storageByDb = new WeakMap<DbConnection, AsyncLocalStorage<string>>();

function hostScopeForDb(db: DbConnection): AsyncLocalStorage<string> {
  let als = storageByDb.get(db);
  if (als === undefined) {
    als = new AsyncLocalStorage<string>();
    storageByDb.set(db, als);
  }
  return als;
}

export function withHostCleanup<T>(
  deps: { db: DbConnection },
  hostId: string | null,
  run: () => Promise<T>,
): Promise<T> {
  if (hostId === null) {
    return run();
  }
  return hostScopeForDb(deps.db).run(hostId, run);
}

export function isHostCleanupAllowed(
  deps: { db: DbConnection },
  hostId: string,
): boolean {
  const activeHost = storageByDb.get(deps.db)?.getStore();
  return activeHost === hostId;
}
