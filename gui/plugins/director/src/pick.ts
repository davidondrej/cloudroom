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
  originPluginId: string | null;
  executionTarget?: "local" | "cloud" | undefined;
  /** When its last turn stopped. Unlike `updatedAt`, reading, pinning or renaming a thread does not move it. */
  latestAttentionAt: number;
  hasPendingInteraction: boolean;
  queuedWork: string;
}

export interface FocusOptions {
  now: number;
  /** Each thread's last-checked timestamp (or when it was answered in learning mode). */
  seen: Readonly<Record<string, number>>;
  /** When true, only pinned threads are in focus (not limited to the 48h recency window). */
  pinnedOnly: boolean;
  /** null watches every project. */
  projectIds: readonly string[] | null;
  watchLoops: boolean;
  /** Never include the Director's own thread. */
  directorThreadId?: string | null;
  /** Harnesses currently paused by the usage guard (skip waking threads on them). */
  blockedProviders?: ReadonlySet<string> | undefined;
}

/** A thread must be stopped this long first: the user may still be typing to it. */
export const QUIET_MS = 3 * 60_000;
/** Older stops are stale for unpinned watches, so a first ping never digs through months of threads. */
export const RECENT_MS = 48 * 60 * 60_000;
/** Keep seen timestamps for 30 days so older pinned threads don't re-trigger after the recency window. */
export const SEEN_TTL_MS = 30 * 24 * 60 * 60_000;
/** Cap how many focus threads are handed to the Director in one ping so prompts stay compact. */
export const MAX_FOCUS_THREADS = 30;
const MAX_SEEN_ENTRIES = 500;
const LOOPS = "automations";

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

function shuffle<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Randomly sample up to MAX_FOCUS_THREADS while keeping at least half pinned whenever pinned threads are waiting. */
function pickFocus(rows: readonly Row[]): Row[] {
  const pinned = shuffle(rows.filter((row) => row.pinnedAt != null));
  const unpinned = shuffle(rows.filter((row) => row.pinnedAt == null));
  if (pinned.length === 0) return unpinned.slice(0, MAX_FOCUS_THREADS);
  const takeUnpinned = Math.min(unpinned.length, pinned.length, Math.floor(MAX_FOCUS_THREADS / 2));
  return [...pinned.slice(0, MAX_FOCUS_THREADS - takeUnpinned), ...unpinned.slice(0, takeUnpinned)];
}

/**
 * Cheap gate + focus list: gathers stopped threads in the user's focus without slicing to a single pick.
 * Returns `all` eligible stopped threads in focus and `unseen` (those stopped since the Director last
 * checked or reviewed them), so the Director chooses which thread(s) actually matter.
 */
export function focusThreads(
  rows: readonly Row[],
  { now, seen, pinnedOnly, projectIds, watchLoops, directorThreadId, blockedProviders }: FocusOptions,
): { all: Row[]; unseen: Row[] } {
  const eligible = rows.filter(
    (row) =>
      row.id !== directorThreadId &&
      (!blockedProviders || !row.providerId || !blockedProviders.has(row.providerId)) &&
      (row.status === "idle" || row.status === "error") &&
      row.parentThreadId === null &&
      row.visibility === "visible" &&
      row.archivedAt === null &&
      !row.hasPendingInteraction &&
      row.queuedWork === "none" &&
      (!pinnedOnly || row.pinnedAt != null) &&
      (projectIds === null || projectIds.includes(row.projectId)) &&
      (watchLoops || row.originPluginId !== LOOPS) &&
      row.latestAttentionAt > 0 &&
      now - row.latestAttentionAt >= QUIET_MS &&
      (pinnedOnly || now - row.latestAttentionAt <= RECENT_MS),
  );
  const all = pickFocus(eligible);
  const unseen = pickFocus(eligible.filter((row) => row.latestAttentionAt > (seen[row.id] ?? 0)));
  return { all, unseen };
}
