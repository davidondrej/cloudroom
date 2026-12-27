import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useSetAtom } from "jotai";
import { useQueryClient } from "@tanstack/react-query";
import {
  isMentionableHiddenThread,
  type ThreadListEntry,
} from "@cloudroom/domain";
import { RECENT_THREAD_GC_TIME } from "@/hooks/cache-owners/recent-thread-cache";
import { threadTimelineQueryKey } from "@/hooks/queries/query-keys";
import { useSidebarNavigationThreadSelection } from "@/hooks/queries/sidebar-navigation-query";
import {
  prefetchThreadDetailBootstrap,
  prefetchThreadTimeline,
} from "@/hooks/queries/thread-queries";
import { requestCloudThreadWake } from "@/hooks/useCloudThreadWake";
import { isDocumentVisible } from "@/lib/shell/visibility";
import { warmDirectorThreadAtom } from "@/lib/split/state";
import {
  getSidebarThreadNavigationTargets,
  getSidebarThreadShortcutTargets,
} from "../sidebarThreadShortcuts";

const SHORTCUT_PRELOAD_WAIT_MS = 400;
const SHORTCUT_PRELOAD_WORKERS = 2;
const DIRECTOR_IDLE_WARMUP_MS = 1_500;
const DIRECTOR_HOVER_DEBOUNCE_MS = 60;

export function summarizeSidebarRevision(threads: ThreadListEntry[]): string {
  let pinnedTotal = 0;
  for (const thread of threads) {
    if (thread.pinnedAt !== null) {
      pinnedTotal += 1;
    }
  }
  const firstId = threads[0]?.id ?? "";
  const lastId = threads.at(-1)?.id ?? "";
  return `${threads.length}:${pinnedTotal}:${firstId}:${lastId}`;
}

function findLatestDirectorThread(
  threads: ThreadListEntry[],
): ThreadListEntry | null {
  let latest: ThreadListEntry | null = null;
  for (const thread of threads) {
    if (
      !isMentionableHiddenThread(thread) ||
      thread.archivedAt !== null ||
      thread.deletedAt !== null
    ) {
      continue;
    }
    if (latest === null || thread.updatedAt > latest.updatedAt) {
      latest = thread;
    }
  }
  return latest;
}

function scheduleAfterDelayOnIdle(
  delayMs: number,
  run: () => void,
): () => void {
  let idleHandle: number | null = null;
  const timeoutHandle = window.setTimeout(() => {
    if (typeof window.requestIdleCallback === "function") {
      idleHandle = window.requestIdleCallback(() => {
        idleHandle = null;
        run();
      });
    } else {
      run();
    }
  }, delayMs);

  return () => {
    window.clearTimeout(timeoutHandle);
    if (
      idleHandle !== null &&
      typeof window.cancelIdleCallback === "function"
    ) {
      window.cancelIdleCallback(idleHandle);
    }
  };
}

function readClosestDatasetValue(
  target: EventTarget | null,
  selector: string,
  key: "directorThreadId" | "sidebarThreadId",
): string | null {
  if (!(target instanceof Element)) {
    return null;
  }
  return target.closest<HTMLElement>(selector)?.dataset[key] ?? null;
}

export function useDirectorThreadWarmup(
  sidebarRef: RefObject<HTMLElement | null>,
  activeThreadId: string | undefined,
  disabled: boolean,
  /** The Director's slot is drawn by whoever owns the list, so it is a new element when this flips (#4955). */
  pluginList: boolean,
): void {
  const queryClient = useQueryClient();
  const setWarmDirector = useSetAtom(warmDirectorThreadAtom);
  const [domDirectorId, setDomDirectorId] = useState<string | null>(null);
  const activeThreadIdRef = useRef(activeThreadId);

  useEffect(() => {
    activeThreadIdRef.current = activeThreadId;
  }, [activeThreadId]);

  useEffect(() => {
    const container = sidebarRef.current;
    if (!container || disabled) return;

    let observedNode: Element | null = null;
    const attachObserver = (observer: MutationObserver) => {
      const nextTarget =
        container.querySelector<HTMLElement>("[data-sidebar-top-slot]") ??
        container;
      if (nextTarget === observedNode) return;
      observer.disconnect();
      observedNode = nextTarget;
      observer.observe(nextTarget, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-director-thread-id"],
      });
    };

    const syncDirectorRowId = () => {
      attachObserver(observer);
      const scope = observedNode ?? container;
      const foundId =
        scope.querySelector<HTMLElement>("[data-director-thread-id]")?.dataset
          .directorThreadId ?? null;
      setDomDirectorId((prev) => (prev === foundId ? prev : foundId));
    };

    const observer = new MutationObserver(syncDirectorRowId);
    attachObserver(observer);
    const rafId = window.requestAnimationFrame(syncDirectorRowId);
    return () => {
      window.cancelAnimationFrame(rafId);
      observer.disconnect();
    };
  }, [disabled, pluginList, sidebarRef]);

  const selectDirectorThread = useCallback(
    (threads: ThreadListEntry[]) => {
      if (domDirectorId) {
        const directMatch = threads.find(
          (candidate) =>
            candidate.id === domDirectorId &&
            candidate.archivedAt === null &&
            candidate.deletedAt === null,
        );
        if (directMatch) return directMatch;
      }
      return findLatestDirectorThread(threads);
    },
    [domDirectorId],
  );

  const { data: directorThread } = useSidebarNavigationThreadSelection(
    selectDirectorThread,
    { includeMentionableHidden: true },
  );

  const directorId = directorThread?.id ?? null;
  const directorProjectId = directorThread?.projectId ?? null;
  const directorAttentionAt = directorThread?.latestAttentionAt ?? 0;
  const directorCouldBeCloud =
    directorThread == null || directorThread.executionTarget === "cloud";

  useEffect(() => {
    if (disabled || !directorId || !directorProjectId) {
      setWarmDirector(null);
      return;
    }

    let aborted = false;
    const hasCachedTimeline =
      queryClient.getQueryData(threadTimelineQueryKey(directorId)) !==
      undefined;

    const primeDirector = () => {
      if (aborted || !isDocumentVisible()) return;
      const bootstrapPromise = prefetchThreadDetailBootstrap(
        queryClient,
        directorId,
        { gcTime: RECENT_THREAD_GC_TIME },
      ).catch(() => {});
      const timelinePromise =
        activeThreadIdRef.current === directorId
          ? Promise.resolve()
          : prefetchThreadTimeline(queryClient, directorId, {
              gcTime: RECENT_THREAD_GC_TIME,
              refresh: hasCachedTimeline ? "force" : true,
            }).catch(() => {});

      void Promise.all([bootstrapPromise, timelinePromise]).then(() => {
        if (aborted) return;
        setWarmDirector((prev) =>
          prev?.threadId === directorId && prev.projectId === directorProjectId
            ? prev
            : { projectId: directorProjectId, threadId: directorId },
        );
      });
    };

    let cancelPending: (() => void) | undefined;
    if (hasCachedTimeline) {
      primeDirector();
    } else {
      // Wait past first paint before mounting the hidden Director <Activity> pane.
      cancelPending = scheduleAfterDelayOnIdle(
        DIRECTOR_IDLE_WARMUP_MS,
        primeDirector,
      );
    }

    return () => {
      aborted = true;
      cancelPending?.();
    };
  }, [
    directorAttentionAt,
    directorId,
    directorProjectId,
    disabled,
    queryClient,
    setWarmDirector,
  ]);

  useEffect(() => {
    const container = sidebarRef.current;
    if (!container || disabled) return;

    let hoverTimeout: number | null = null;
    let activeHoverId: string | null = null;

    const clearHoverPrefetch = () => {
      activeHoverId = null;
      if (hoverTimeout !== null) {
        window.clearTimeout(hoverTimeout);
        hoverTimeout = null;
      }
    };

    const prefetchThread = (threadId: string, isDirector: boolean) => {
      void prefetchThreadDetailBootstrap(
        queryClient,
        threadId,
        isDirector ? { gcTime: RECENT_THREAD_GC_TIME } : undefined,
      ).catch(() => {});
      void prefetchThreadTimeline(
        queryClient,
        threadId,
        isDirector ? { gcTime: RECENT_THREAD_GC_TIME, refresh: true } : {},
      ).catch(() => {});
    };

    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      const targetDirectorId = readClosestDatasetValue(
        event.target,
        "[data-director-thread-id]",
        "directorThreadId",
      );
      if (!targetDirectorId || targetDirectorId === activeHoverId) return;
      clearHoverPrefetch();
      activeHoverId = targetDirectorId;
      hoverTimeout = window.setTimeout(() => {
        hoverTimeout = null;
        prefetchThread(targetDirectorId, true);
      }, DIRECTOR_HOVER_DEBOUNCE_MS);
    };

    const onPointerOut = (event: PointerEvent) => {
      if (!activeHoverId) return;
      const leavingId = readClosestDatasetValue(
        event.target,
        "[data-director-thread-id]",
        "directorThreadId",
      );
      const enteringId = readClosestDatasetValue(
        event.relatedTarget,
        "[data-director-thread-id]",
        "directorThreadId",
      );
      if (leavingId !== enteringId) {
        clearHoverPrefetch();
      }
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return;
      const targetDirectorId = readClosestDatasetValue(
        event.target,
        "[data-director-thread-id]",
        "directorThreadId",
      );
      if (targetDirectorId) {
        clearHoverPrefetch();
        prefetchThread(targetDirectorId, true);
        if (directorCouldBeCloud) {
          requestCloudThreadWake(targetDirectorId, "view");
        }
        return;
      }

      const rowThreadId = readClosestDatasetValue(
        event.target,
        "[data-sidebar-thread-id]",
        "sidebarThreadId",
      );
      if (rowThreadId && rowThreadId !== activeThreadIdRef.current) {
        prefetchThread(rowThreadId, false);
      }
    };

    container.addEventListener("pointerover", onPointerOver);
    container.addEventListener("pointerout", onPointerOut);
    container.addEventListener("pointerdown", onPointerDown);
    return () => {
      clearHoverPrefetch();
      container.removeEventListener("pointerover", onPointerOver);
      container.removeEventListener("pointerout", onPointerOut);
      container.removeEventListener("pointerdown", onPointerDown);
    };
  }, [directorCouldBeCloud, disabled, queryClient, sidebarRef]);
}

function collectPreloadCandidates(
  root: HTMLElement | null,
  activeProjectId: string | undefined,
  activeThreadId: string | undefined,
): string[] {
  if (!root) return [];
  const queue: string[] = [];
  const seen = new Set<string>();

  const enqueue = (threadId: string | undefined) => {
    if (!threadId || threadId === activeThreadId || seen.has(threadId)) return;
    seen.add(threadId);
    queue.push(threadId);
  };

  // Cmd+E target: last top-level pinned thread
  const pinnedSection = root.querySelector<HTMLElement>(
    '[data-sidebar-section-id="pinned"]',
  );
  const lastPinnedTarget = getSidebarThreadNavigationTargets(pinnedSection)
    .filter((target) => !target.isChild && target.threadId !== activeThreadId)
    .at(-1);
  enqueue(lastPinnedTarget?.threadId);

  // Cmd+L target: oldest top-level thread in the current project
  const allTargets = getSidebarThreadNavigationTargets(root);
  const projectScope =
    activeProjectId ??
    allTargets.find((target) => target.threadId === activeThreadId)?.projectId;
  if (projectScope) {
    const oldestInProject = allTargets
      .filter(
        (target) =>
          target.projectId === projectScope &&
          !target.isChild &&
          target.threadId !== activeThreadId,
      )
      .at(-1);
    enqueue(oldestInProject?.threadId);
  }

  // Cmd+1..9 jump targets
  for (const jumpTarget of getSidebarThreadShortcutTargets(root)) {
    enqueue(jumpTarget.threadId);
  }
  return queue;
}

export function useShortcutTargetPreload(
  sidebarRef: RefObject<HTMLElement | null>,
  activeProjectId: string | undefined,
  activeThreadId: string | undefined,
  sidebarRevision: string | undefined,
  disabled: boolean,
): void {
  const queryClient = useQueryClient();
  const warmedIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (disabled || !sidebarRef.current) return;
    let aborted = false;

    const cancel = scheduleAfterDelayOnIdle(SHORTCUT_PRELOAD_WAIT_MS, () => {
      if (aborted || !isDocumentVisible()) return;
      const pending = collectPreloadCandidates(
        sidebarRef.current,
        activeProjectId,
        activeThreadId,
      ).filter((id) => !warmedIdsRef.current.has(id));
      if (pending.length === 0) return;

      let nextIndex = 0;
      const drain = async () => {
        while (!aborted && nextIndex < pending.length) {
          const threadId = pending[nextIndex++];
          if (!threadId || warmedIdsRef.current.has(threadId)) continue;
          warmedIdsRef.current.add(threadId);
          await prefetchThreadTimeline(queryClient, threadId).catch(() => {});
        }
      };

      const concurrency = Math.min(SHORTCUT_PRELOAD_WORKERS, pending.length);
      for (let worker = 0; worker < concurrency; worker += 1) {
        void drain();
      }
    });

    return () => {
      aborted = true;
      cancel();
    };
  }, [
    activeProjectId,
    activeThreadId,
    disabled,
    queryClient,
    sidebarRef,
    sidebarRevision,
  ]);
}
