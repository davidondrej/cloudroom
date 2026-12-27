import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { events, threads, type DbQueryConnection } from "@cloudroom/db";

// Loop usage estimates (docs/scopes/loops.md): the Loops plugin compares the tokens its runs used with all of the
// provider's tokens since the weekly limit reset, then scales the account's weekly % by that share.

const total = (field: string) => sql<number | null>`json_extract(${events.data}, ${`$.tokenUsage.total.${field}`})`;

/** Providers whose `tokenUsage` input already includes its cache reads (Core maps Cloud Antigravity this way). */
export const CACHED_IN_INPUT = new Set(["codex", "acp-antigravity"]);

/** Tokens weighted like API prices, so cheap cached context counts less than new input and output. */
export function weightedTokens(tokens: { input: number | null; cacheRead: number | null; cached: number | null; cacheWrite: number | null; output: number | null }, providerId = ""): number {
  const read = tokens.cacheRead ?? tokens.cached ?? 0;
  const input = tokens.input ?? 0;
  // Codex and Antigravity count cache reads inside their input; Claude Code counts them apart.
  const fresh = CACHED_IN_INPUT.has(providerId) ? Math.max(0, input - read) : input;
  return fresh + 0.1 * read + 1.25 * (tokens.cacheWrite ?? 0) + 5 * (tokens.output ?? 0);
}

/** Each thread's use added to its top parent's, so a parent counts its children. Biggest first. */
export function byTopParent(
  db: DbQueryConnection,
  use: ReadonlyMap<string, number>,
) {
  type Row = {
    id: string;
    parent: string | null;
    title: string | null;
    providerId: string;
    projectId: string;
  };
  const found = new Map<string, Row>();
  for (
    let next = [...use].flatMap(([id, tokens]) => (tokens > 0 ? [id] : []));
    next.length > 0;
  ) {
    const rows: Row[] = db
      .select({
        id: threads.id,
        parent: threads.parentThreadId,
        title: sql<
          string | null
        >`coalesce(${threads.title}, ${threads.titleFallback})`,
        providerId: threads.providerId,
        projectId: threads.projectId,
      })
      .from(threads)
      .where(inArray(threads.id, next))
      .all();
    for (const row of rows) found.set(row.id, row);
    next = [
      ...new Set(
        rows.flatMap((row) =>
          row.parent && !found.has(row.parent) ? [row.parent] : [],
        ),
      ),
    ];
  }
  const tops = new Map<
    string,
    {
      id: string;
      title: string;
      providerId: string;
      projectId: string;
      tokens: number;
      children: number;
    }
  >();
  for (const [id, tokens] of use) {
    let top = found.get(id);
    if (!top || tokens <= 0) continue;
    for (
      let depth = 0;
      top.parent && found.has(top.parent) && depth < 50;
      depth += 1
    )
      top = found.get(top.parent)!;
    const entry = tops.get(top.id) ?? {
      id: top.id,
      title: top.title ?? "Untitled",
      providerId: top.providerId,
      projectId: top.projectId,
      tokens: 0,
      children: 0,
    };
    entry.tokens += tokens;
    if (id !== top.id) entry.children += 1;
    tops.set(top.id, entry);
  }
  return [...tops.values()].sort((a, b) => b.tokens - a.tokens);
}

/** A Cloud loop run as the website saved it: `input` is new input only, whatever the harness. */
export type CloudRun = { thread: string; at: number; harness: string; input: number; output: number; cacheRead: number; cacheWrite: number };
export const weightedRun = (run: Pick<CloudRun, "input" | "output" | "cacheRead" | "cacheWrite">): number =>
  run.input + 0.1 * run.cacheRead + 1.25 * run.cacheWrite + 5 * run.output;

let cloudRuns: { account: string; at: number; runs: Promise<CloudRun[]> } | null = null;
/** The signed-in account's Cloud loop runs of the last 8 days with what each used, read at most every 10 minutes and
 *  only when someone looks at an estimate. None when signed out, from an older website, or after a failed read, which
 *  the next look tries again. */
export function recentCloudRuns(account: string | null, ask: () => Promise<unknown>, now = Date.now()): Promise<CloudRun[]> {
  if (!account) return Promise.resolve([]);
  if (cloudRuns?.account === account && now - cloudRuns.at <= 10 * 60_000) return cloudRuns.runs;
  const entry: NonNullable<typeof cloudRuns> = { account, at: now, runs: Promise.resolve([]) };
  entry.runs = ask().then(
    (answer) => ((answer as { tokens?: CloudRun[] } | null)?.tokens ?? []).filter((run) => typeof run?.thread === "string" && Number.isFinite(run.at) && Number.isFinite(weightedRun(run))),
    () => { if (cloudRuns === entry) cloudRuns = null; return []; },
  );
  cloudRuns = entry;
  return entry.runs;
}

/** Weighted tokens each listed thread used since `threadsSince`, and all of the provider's threads since `totalSince`.
 *  Sums positive deltas in sequence order (resetting baseline on drops, such as Antigravity restarts or compactions).
 *  A Cloud loop run this computer never opened has no events here: `cloud` says what it used, so it still counts. */
export function tokenUsageSince(db: DbQueryConnection, input: { providerId: string; threadIds: string[]; threadsSince: number; totalSince: number }, cloud: readonly CloudRun[] = []) {
  // Through the thread index: scanning every event by type takes about a second on a big history.
  const read = (threadIds: ReturnType<typeof inArray>) => db
    .select({ threadId: events.threadId, at: events.createdAt, input: total("inputTokens"), cacheRead: total("cacheReadInputTokens"), cached: total("cachedInputTokens"), cacheWrite: total("cacheWriteInputTokens"), output: total("outputTokens") })
    .from(events).where(and(eq(events.type, "thread/tokenUsage/updated"), threadIds)).orderBy(events.threadId, events.sequence).all();
  const totals = (rows: ReturnType<typeof read>) => {
    const byThread = new Map<string, { at: number; tokens: number; output: number }[]>();
    for (const row of rows) {
      let list = byThread.get(row.threadId);
      if (!list) byThread.set(row.threadId, (list = []));
      list.push({ at: row.at, tokens: weightedTokens(row, input.providerId), output: row.output ?? 0 });
    }
    return byThread;
  };
  const usedSince = (rows: { at: number; tokens: number; output: number }[] = [], at: number) => {
    let sum = 0, lastTokens = 0, lastOutput = 0;
    for (const row of rows) {
      const delta = row.output < lastOutput || row.tokens < lastTokens ? row.tokens : row.tokens - lastTokens;
      lastTokens = row.tokens;
      lastOutput = row.output;
      if (row.at >= at) sum += delta;
    }
    return sum;
  };
  const provider = totals(read(inArray(events.threadId, db.select({ id: threads.id }).from(threads).where(and(eq(threads.providerId, input.providerId), gte(threads.updatedAt, input.totalSince))))));
  const listed = input.threadIds.length ? totals(read(inArray(events.threadId, input.threadIds))) : new Map<string, { at: number; tokens: number; output: number }[]>();
  let sum = 0;
  for (const rows of provider.values()) sum += usedSince(rows, input.totalSince);
  // A Cloud run counts when it started after its thread's last reading here: earlier runs, this computer already
  // counted. A same-thread loop runs many times in one thread, so a thread keeps all of its runs.
  const runs = new Map<string, CloudRun[]>();
  for (const run of cloud) if (run.harness === input.providerId) runs.set(run.thread, [...(runs.get(run.thread) ?? []), run]);
  const unseen = (id: string, rows: { at: number }[] = [], since: number) => {
    const last = Math.max(-Infinity, ...rows.map((row) => row.at));
    return (runs.get(id) ?? []).reduce((used, run) => used + (run.at >= since && run.at > last ? weightedRun(run) : 0), 0);
  };
  for (const id of runs.keys()) sum += unseen(id, provider.get(id), input.totalSince);
  return { total: sum, threads: Object.fromEntries(input.threadIds.map((id) => [id, usedSince(listed.get(id), input.threadsSince) + unseen(id, listed.get(id), input.threadsSince)])) };
}
