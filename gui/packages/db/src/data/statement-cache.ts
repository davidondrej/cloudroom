import type Database from "better-sqlite3";
import type { DbQueryConnection } from "../connection.js";

interface ClientStatementCacheEntry {
  prepareFn: unknown;
  statements: Map<string, Database.Statement>;
}

const cacheByClient = new WeakMap<object, ClientStatementCacheEntry>();

export function resolveSqliteClient(
  db: DbQueryConnection,
): Database.Database | null {
  const candidate = db as unknown as {
    $client?: Database.Database;
    session?: { client?: Database.Database };
  };
  return candidate.$client ?? candidate.session?.client ?? null;
}

export function getCachedStatement<
  TParams extends unknown[] = unknown[],
  TResult = unknown,
>(
  db: DbQueryConnection,
  sqlText: string,
): Database.Statement<TParams, TResult> {
  const client = resolveSqliteClient(db);
  if (!client) {
    throw new Error("Unable to resolve underlying SQLite client");
  }
  const currentPrepare = client.prepare;
  let entry = cacheByClient.get(client);
  if (!entry || entry.prepareFn !== currentPrepare) {
    entry = {
      prepareFn: currentPrepare,
      statements: new Map(),
    };
    cacheByClient.set(client, entry);
  }
  let statement = entry.statements.get(sqlText);
  if (!statement) {
    statement = client.prepare(sqlText);
    entry.statements.set(sqlText, statement);
  }
  return statement as Database.Statement<TParams, TResult>;
}
