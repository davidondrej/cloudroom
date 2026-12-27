/** What the focus gate reads from a thread list row. */
export interface Row {
  id: string;
  providerId?: string | undefined;
  title: string | null;
  titleFallback: string | null;
  projectId: string;
  status: string;
  parentThreadId: string | null;
  visibility: string;
  archivedAt: number | null;
  pinnedAt?: number | null | undefined;
  executionTarget?: "local" | "cloud" | undefined;
  /** When its last turn stopped. Unlike `updatedAt`, reading, pinning or renaming a thread does not move it. */
  latestAttentionAt: number;
  hasPendingInteraction: boolean;
  queuedWork: string;
}

export interface FocusOptions {
  now: number;
  /** How often the Director wakes up, in minutes. It sets how long a thread must have been stopped. */
  minutes: number;
  /** Each thread's last-checked timestamp (or when it was answered in learning mode). */
  seen: Readonly<Record<string, number>>;
  /** When true, only pinned threads are in focus. */
  pinnedOnly: boolean;
  /** null watches every project. */
  projectIds: readonly string[] | null;
  /** Never include the Director's own thread. */
  directorThreadId?: string | null;
  /** Harnesses currently paused by the usage guard (skip waking threads on them). */
  blockedProviders?: ReadonlySet<string> | undefined;
  /** Parent thread IDs currently waiting on a live child thread (skipped as busy). */
  busyParentIds?: ReadonlySet<string> | undefined;
  /** Thread IDs explicitly excluded (e.g. already listed when pulling more via CLI). */
  excludeIds?: ReadonlySet<string> | undefined;
  /** Thread IDs listed in the previous sweep: shown after fresh threads so untouched ones rotate cleanly. */
  deprioritizeIds?: ReadonlySet<string> | undefined;
}

/** A thread must be stopped this long first: the user may still be typing to it. Someone who picks 2 minutes wants speed, so it waits 1 (David, 2026-12-17). */
const quietMs = (minutes: number) => (minutes <= 2 ? 1 : 3) * 60_000;
/** Recent tier window: threads stopped within 48h are prioritized first; older open threads (pinned, or unpinned within 7d) backfill remaining slots. */
export const RECENT_MS = 48 * 60 * 60_000;
/** Hard age cap for unpinned threads so idle accounts never wake weeks- or months-old threads. Pinned threads stay exempt. */
export const MAX_UNPINNED_AGE_MS = 7 * 24 * 60 * 60_000;
/** Keep seen timestamps for 30 days so older checked threads stay quiet until they get a new turn. */
export const SEEN_TTL_MS = 30 * 24 * 60 * 60_000;
/** Cap how many focus threads are handed to the Director in one ping so prompts stay compact. */
export const MAX_FOCUS_THREADS = 30;
/** Child thread statuses that mean a parent is still actively waiting on subagent work. */
export const LIVE_THREAD_STATUSES = new Set(["pending", "starting", "active", "stopping"]);
/** How long a started scan waits for `scan-data` and its card. */
export const SCAN_WINDOW_MS = 15 * 60_000;
/** A scan started within the window. A start time ahead of `now` (a skewed clock) gets the same bound, so it never holds pings back for long. */
export const scanOpen = (pending: { at: number } | null | undefined, now: number): boolean =>
  pending != null && Math.abs(now - pending.at) <= SCAN_WINDOW_MS;
/** A scan this ping saw that is past its window. Only that one may be cleared: a ping never erases a scan it didn't see. */
export const scanExpired = (pending: { at: number } | null | undefined, now: number): boolean => pending != null && !scanOpen(pending, now);
const MAX_SEEN_ENTRIES = 500;

/** Keep recent seen timestamps, newest first, bounded in size. */
export function pruneSeen(seen: Readonly<Record<string, number>>, now: number): Record<string, number> {
  const cutoff = now - SEEN_TTL_MS;
  return Object.fromEntries(
    Object.entries(seen)
      .filter(([, at]) => Number.isFinite(at) && at >= cutoff)
      .sort(([, a], [, b]) => b - a)
      .slice(0, MAX_SEEN_ENTRIES),
  );
}

/** Preserve newer decisions from other devices. Return the original map if nothing changed. */
export function mergeSeen(seen: Record<string, number>, checked: Record<string, number>, now: number) {
  let merged = seen;
  for (const [id, at] of Object.entries(checked)) {
    if (at <= (seen[id] ?? 0)) continue;
    if (merged === seen) merged = { ...seen };
    merged[id] = at;
  }
  return merged === seen ? seen : pruneSeen(merged, now);
}

/** A ping that lists several threads saves each with the stop it was listed at (#3633). A bare skip marks exactly those,
 *  so only a newer stop pings them again. */
export const listedOf = (rows: readonly { id: string; stoppedAt: number }[], ids: readonly string[]): Record<string, number> =>
  Object.fromEntries(rows.filter((row) => ids.includes(row.id)).slice(0, MAX_FOCUS_THREADS).map((row) => [row.id, row.stoppedAt]));

/** An old pinned stop would be pruned immediately. Use the ping start for expired stops so a new turn
 *  between the ping and the skip still counts. */
export function skippedStops(subject: { at: number; listed?: Record<string, number> | undefined }, now: number) {
  return Object.fromEntries(
    Object.entries(subject.listed ?? {}).map(([id, stop]) => [id, stop < now - SEEN_TTL_MS ? subject.at : stop]),
  );
}

function shuffle<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Randomly sample up to `limit` rows while keeping at least half pinned whenever pinned threads are waiting. */
function sampleBalanced(rows: readonly Row[], limit: number): Row[] {
  if (limit <= 0 || rows.length === 0) return [];
  const pinned = shuffle(rows.filter((row) => row.pinnedAt != null));
  const unpinned = shuffle(rows.filter((row) => row.pinnedAt == null));
  if (pinned.length === 0) return unpinned.slice(0, limit);
  const takeUnpinned = Math.min(unpinned.length, pinned.length, Math.floor(limit / 2));
  return [...pinned.slice(0, limit - takeUnpinned), ...unpinned.slice(0, takeUnpinned)];
}

/** Pick up to MAX_FOCUS_THREADS: Tier 1 (recent <=48h, fresh before deprioritized), then Tier 2 backfill (older, pinned + newest first). */
function pickFocus(
  rows: readonly Row[],
  now: number,
  pinnedOnly: boolean,
  deprioritizeIds?: ReadonlySet<string>,
): Row[] {
  const isDeprioritized = (row: Row) => Boolean(deprioritizeIds?.has(row.id));
  const fillFrom = (pool: readonly Row[], limit: number): Row[] => {
    if (limit <= 0 || pool.length === 0) return [];
    const fresh = pool.filter((r) => !isDeprioritized(r));
    const picked = sampleBalanced(fresh, limit);
    if (picked.length >= limit) return picked;
    const stale = pool.filter(isDeprioritized);
    return [...picked, ...sampleBalanced(stale, limit - picked.length)];
  };
  if (pinnedOnly) return fillFrom(rows, MAX_FOCUS_THREADS);

  const recent: Row[] = [];
  const older: Row[] = [];
  for (const row of rows) {
    if (now - row.latestAttentionAt <= RECENT_MS) recent.push(row);
    else older.push(row);
  }
  const picked = fillFrom(recent, MAX_FOCUS_THREADS);
  if (picked.length >= MAX_FOCUS_THREADS || older.length === 0) return picked;

  // Tier 2 backfill: prefer unseen-in-last-sweep, then pinned, then newest-stopped.
  const backfill = [...older].sort((a, b) => {
    const depDiff = Number(isDeprioritized(a)) - Number(isDeprioritized(b));
    if (depDiff !== 0) return depDiff;
    const pinDiff = Number(b.pinnedAt != null) - Number(a.pinnedAt != null);
    if (pinDiff !== 0) return pinDiff;
    return b.latestAttentionAt - a.latestAttentionAt;
  });
  return [...picked, ...backfill.slice(0, MAX_FOCUS_THREADS - picked.length)];
}

/**
 * Cheap gate + focus list: gathers stopped threads in the user's focus without slicing to a single pick.
 * Returns `all` eligible stopped threads in focus and `unseen` (those stopped since the Director last
 * checked or reviewed them), prioritizing recent threads (<=48h) and backfilling older pinned or <=7d unpinned threads.
 */
export function focusThreads(
  rows: readonly Row[],
  { now, minutes, seen, pinnedOnly, projectIds, directorThreadId, blockedProviders, busyParentIds, excludeIds, deprioritizeIds }: FocusOptions,
): { all: Row[]; unseen: Row[] } {
  const eligible = rows.filter(
    (row) =>
      row.id !== directorThreadId &&
      (!excludeIds || !excludeIds.has(row.id)) &&
      (!busyParentIds || !busyParentIds.has(row.id)) &&
      (!blockedProviders || !row.providerId || !blockedProviders.has(row.providerId)) &&
      (row.status === "idle" || row.status === "error") &&
      row.parentThreadId === null &&
      row.visibility === "visible" &&
      row.archivedAt === null &&
      !row.hasPendingInteraction &&
      row.queuedWork === "none" &&
      (!pinnedOnly || row.pinnedAt != null) &&
      (projectIds === null || projectIds.includes(row.projectId)) &&
      row.latestAttentionAt > 0 &&
      now - row.latestAttentionAt >= quietMs(minutes) &&
      (row.pinnedAt != null || now - row.latestAttentionAt <= MAX_UNPINNED_AGE_MS),
  );
  const all = pickFocus(eligible, now, pinnedOnly, deprioritizeIds);
  const unseen = pickFocus(
    eligible.filter((row) => row.latestAttentionAt > (seen[row.id] ?? 0)),
    now,
    pinnedOnly,
    deprioritizeIds,
  );
  return { all, unseen };
}
