import type { DbConnection } from "../connection.js";

const threadRewriteCounters = new Map<string, number>();

export function getThreadEventRewriteGeneration(threadId: string): number {
  return threadRewriteCounters.get(threadId) ?? 0;
}

export function bumpThreadEventRewriteGeneration(threadId: string): void {
  const nextGeneration = (threadRewriteCounters.get(threadId) ?? 0) + 1;
  threadRewriteCounters.set(threadId, nextGeneration);
}

export function getDatabaseDataVersion(db: DbConnection): number {
  const raw: unknown = db.$client.pragma("data_version", { simple: true });
  if (typeof raw !== "number") {
    throw new Error("PRAGMA data_version did not return a number");
  }
  return raw;
}
