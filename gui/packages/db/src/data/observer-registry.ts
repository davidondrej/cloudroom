import {
  runAfterTransactionCommit,
  type DbConnection,
  type DbQueryConnection,
} from "../connection.js";
import { resolveSqliteClient } from "./statement-cache.js";

export interface ConnectionObserverRegistry<TObserver> {
  notifyAfterCommit(
    db: DbQueryConnection,
    invoke: (observer: TObserver) => void,
  ): void;
  register(db: DbConnection, observer: TObserver): () => void;
}

export function createConnectionObserverRegistry<
  TObserver,
>(): ConnectionObserverRegistry<TObserver> {
  const observersByClient = new WeakMap<object, Set<TObserver>>();

  return {
    register(db: DbConnection, observer: TObserver): () => void {
      const client = resolveSqliteClient(db);
      if (!client) {
        return () => {};
      }
      let bucket = observersByClient.get(client);
      if (!bucket) {
        bucket = new Set();
        observersByClient.set(client, bucket);
      }
      bucket.add(observer);
      return () => {
        const current = observersByClient.get(client);
        if (!current) return;
        current.delete(observer);
        if (current.size === 0) {
          observersByClient.delete(client);
        }
      };
    },

    notifyAfterCommit(
      db: DbQueryConnection,
      invoke: (observer: TObserver) => void,
    ): void {
      const client = resolveSqliteClient(db);
      if (!client) return;
      const bucket = observersByClient.get(client);
      if (!bucket || bucket.size === 0) return;
      runAfterTransactionCommit(db, () => {
        const active = observersByClient.get(client);
        if (!active || active.size === 0) return;
        for (const observer of [...active]) {
          invoke(observer);
        }
      });
    },
  };
}
