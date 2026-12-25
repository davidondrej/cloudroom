import {
  useCallback,
  useEffect,
  useRef,
  type MouseEvent,
  type RefObject,
} from "react";
import { useAtomValue, useStore } from "jotai";
import { SIDEBAR_CONTENT_SELECTOR } from "@/components/ui/sidebar";
import {
  archiveConfirmationIdsAtom,
  pendingArchiveIdsAtom,
} from "@/hooks/cache-owners/thread-archive-cache";
import { isLiteWindow } from "@/hooks/useLiteMode";
import { fetchWithAppSurface } from "@/lib/shell/surface";
import {
  isDocumentVisible,
  subscribeToDocumentVisibility,
  useDocumentVisibilityRevision,
} from "@/lib/shell/visibility";

export type CloudWakeReason = "view" | "typing" | "retry";

const WAKE_INTERVAL_MS = 60_000;
const VIEW_WAKE_INTERVAL_MS = 5_000;
const RETRY_INTERVAL_MS = 2_500;
const PRELOAD_SETTLE_MS = 2_000;
const PRELOAD_MAX_WAIT_MS = 3_000;
const PRELOAD_MAX_THREADS = 50;
const lastWakeAt = new Map<string, number>();

export function requestCloudThreadWake(
  threadId: string,
  reason: CloudWakeReason,
  minInterval = reason === "retry" ? 0 : reason === "view" ? VIEW_WAKE_INTERVAL_MS : WAKE_INTERVAL_MS,
): Promise<void> {
  if (reason !== "retry" && (!isDocumentVisible() || Date.now() - (lastWakeAt.get(threadId) ?? 0) < minInterval)) {
    return Promise.resolve();
  }
  if (reason !== "retry") lastWakeAt.set(threadId, Date.now());
  return fetchWithAppSurface(`/api/v1/cloudroom/threads/${encodeURIComponent(threadId)}/wake`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason }),
  }).then(() => {}, () => {});
}

/** `retry`: the website holds this thread's wake while its server restarts or restores, so the open thread asks the
 *  local backend every 2.5 s (the backend's per-thread backoff still gates website calls) and continues once ready. */
export function useCloudThreadWake(threadId: string, isCloud: boolean, retry = false): (reason: CloudWakeReason) => void {
  const pendingArchiveIds = useAtomValue(pendingArchiveIdsAtom);
  const archiveConfirmationIds = useAtomValue(archiveConfirmationIdsAtom);
  const active = isCloud && !pendingArchiveIds.has(threadId) && !archiveConfirmationIds.has(threadId);
  const wake = useCallback((reason: CloudWakeReason, minInterval?: number) => {
    if (!active) return;
    requestCloudThreadWake(threadId, reason, minInterval);
  }, [active, threadId]);
  const visibility = useDocumentVisibilityRevision();
  useEffect(() => {
    if (!active || !isDocumentVisible()) return;
    wake("view");
  }, [active, visibility, wake]);
  useEffect(() => {
    if (!active || !retry) return;
    if (isDocumentVisible()) wake("view", RETRY_INTERVAL_MS);
    const timer = setInterval(() => { if (isDocumentVisible()) wake("view", RETRY_INTERVAL_MS); }, RETRY_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [active, retry, visibility, wake]);
  return useCallback((reason: CloudWakeReason) => wake(reason), [wake]);
}

/** Pre-wakes a single sidebar Cloud thread on left mousedown so waking starts before navigation finishes. */
export function useCloudThreadRowWake(threadId: string, enabled: boolean) {
  const store = useStore();
  return useCallback(
    (event: MouseEvent<HTMLElement>) => {
      if (
        !enabled ||
        event.button !== 0 ||
        store.get(pendingArchiveIdsAtom).has(threadId) ||
        store.get(archiveConfirmationIdsAtom).has(threadId)
      ) {
        return;
      }
      requestCloudThreadWake(threadId, "view");
    },
    [enabled, store, threadId],
  );
}

export function useSidebarPreload(
  sidebarRef: RefObject<HTMLElement | null>,
  revision?: string,
): void {
  const scheduleRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    const root = sidebarRef.current;
    if (!root) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let waitingSince = 0;
    let scrolledAt = 0;
    let sent = "";
    let refocused = false;
    const send = () => {
      const scrolling = PRELOAD_SETTLE_MS - (Date.now() - scrolledAt);
      if (scrolling > 0) {
        timer = setTimeout(send, scrolling);
        return;
      }
      timer = undefined;
      const content = root.querySelector<HTMLElement>(SIDEBAR_CONTENT_SELECTOR);
      if (!content || isLiteWindow() || !isDocumentVisible() || !document.hasFocus()) return;
      const box = content.getBoundingClientRect();
      const top = Math.max(box.top, 0);
      const bottom = Math.min(box.bottom, window.innerHeight);
      if (box.width <= 0 || box.right <= 0 || box.left >= window.innerWidth || bottom <= top) return;
      const threads = new Set<string>();
      for (const row of content.querySelectorAll<HTMLElement>(
        "a[data-sidebar-thread-id], [data-director-thread-id]",
      )) {
        const id = row.dataset.sidebarThreadId ?? row.dataset.directorThreadId;
        const rect = row.getBoundingClientRect();
        if (id && rect.height > 0 && rect.bottom > top && rect.top < bottom) threads.add(id);
        if (threads.size === PRELOAD_MAX_THREADS) break;
      }
      const key = [...threads].join(" ");
      if (!key || (key === sent && !refocused)) return;
      sent = key;
      refocused = false;
      void fetchWithAppSurface("/api/v1/cloudroom/preload", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ threads: [...threads] }),
      }).catch(() => {});
    };
    const schedule = () => {
      if (timer && Date.now() - waitingSince >= PRELOAD_MAX_WAIT_MS) return;
      if (!timer) waitingSince = Date.now();
      clearTimeout(timer);
      timer = setTimeout(send, PRELOAD_SETTLE_MS);
    };
    const refocus = () => {
      refocused = true;
      schedule();
    };
    const scroll = () => {
      scrolledAt = Date.now();
      schedule();
    };
    scheduleRef.current = schedule;
    root.addEventListener("scroll", scroll, { capture: true, passive: true });
    const unsubscribe = subscribeToDocumentVisibility(refocus);
    schedule();
    return () => {
      scheduleRef.current = null;
      clearTimeout(timer);
      root.removeEventListener("scroll", scroll, { capture: true });
      unsubscribe();
    };
  }, [sidebarRef]);
  useEffect(() => {
    scheduleRef.current?.();
  }, [revision]);
}
