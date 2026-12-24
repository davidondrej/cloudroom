import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { useAtomValue, useSetAtom, useStore } from "jotai";
import { useNavigate } from "react-router";
import { THREAD_JUMP_APP_COMMAND_IDS } from "@cloudroom/domain";
import {
  useAppCommandHandler,
  useAppCommandShortcuts,
  useIndexedAppCommandHandlers,
  useIsAppCommandModifierHeld,
} from "@/components/commands/AppCommandProvider";
import { getThreadConversationCollapsedAtom } from "@/components/right-panel/store/panel-prefs";
import { getThreadRoutePath } from "@cloudroom/client-core";
import {
  sidebarProjectRevealRequestAtom,
  sidebarProjectRevealStateAtom,
} from "../sidebarCollapsedAtoms";
import {
  EMPTY_SIDEBAR_THREAD_SHORTCUT_KEYS,
  getSidebarThreadNavigationTargets,
  getSidebarThreadShortcutTargets,
  revealSidebarProject,
  revealSidebarThread,
  type SidebarThreadShortcutPresentation,
  type SidebarThreadShortcutTarget,
} from "../sidebarThreadShortcuts";

interface SidebarShortcutNavigationOptions {
  sidebarRef: RefObject<HTMLElement | null>;
  activeProjectId: string | undefined;
  activeThreadId: string | undefined;
  isHidden: boolean;
  closeOnMobile: () => void;
}

export function useSidebarShortcutNavigation({
  sidebarRef,
  activeProjectId,
  activeThreadId,
  isHidden,
  closeOnMobile,
}: SidebarShortcutNavigationOptions): ReadonlyMap<
  string,
  SidebarThreadShortcutPresentation
> {
  const navigate = useNavigate();
  const store = useStore();
  const jumpShortcuts = useAppCommandShortcuts(THREAD_JUMP_APP_COMMAND_IDS);
  const modifierHeld = useIsAppCommandModifierHeld();

  const [capturedShortcuts, setCapturedShortcuts] = useState<
    ReadonlyMap<string, SidebarThreadShortcutPresentation>
  >(EMPTY_SIDEBAR_THREAD_SHORTCUT_KEYS);
  const shortcutTargetsRef = useRef<readonly SidebarThreadShortcutTarget[]>([]);
  const cancelThreadRevealRef = useRef<(() => void) | null>(null);

  const scheduleThreadReveal = useCallback(
    (threadId: string) => {
      cancelThreadRevealRef.current?.();
      cancelThreadRevealRef.current = revealSidebarThread(
        sidebarRef.current,
        threadId,
      );
    },
    [sidebarRef],
  );

  const navigateToTarget = useCallback(
    (target: SidebarThreadShortcutTarget | undefined): boolean => {
      if (!target) return false;
      const projectId =
        target.projectId ?? target.element?.dataset.sidebarProjectId;
      if (!projectId) {
        if (!target.element) return false;
        target.element.click();
        return true;
      }

      const conversationCollapsedAtom = getThreadConversationCollapsedAtom(
        target.threadId,
      );
      if (store.get(conversationCollapsedAtom)) {
        store.set(conversationCollapsedAtom, false);
      }

      closeOnMobile();
      if (target.threadId === activeThreadId) {
        scheduleThreadReveal(target.threadId);
        return true;
      }

      void navigate(
        getThreadRoutePath({ projectId, threadId: target.threadId }),
      );
      return true;
    },
    [activeThreadId, closeOnMobile, navigate, scheduleThreadReveal, store],
  );

  const jumpToSlot = useCallback(
    (slotIndex: number): boolean => {
      if (isHidden) return false;
      const target =
        shortcutTargetsRef.current[slotIndex] ??
        getSidebarThreadShortcutTargets(sidebarRef.current)[slotIndex];
      return navigateToTarget(target);
    },
    [isHidden, navigateToTarget, sidebarRef],
  );

  const stepAdjacentThread = useCallback(
    (delta: -1 | 1): boolean => {
      if (isHidden) return false;
      const targets = getSidebarThreadNavigationTargets(sidebarRef.current);
      if (targets.length === 0) return false;
      const currentIdx = targets.findIndex(
        (item) => item.threadId === activeThreadId,
      );
      const nextIdx =
        currentIdx === -1
          ? delta === 1
            ? 0
            : targets.length - 1
          : (currentIdx + delta + targets.length) % targets.length;
      return navigateToTarget(targets[nextIdx]);
    },
    [activeThreadId, isHidden, navigateToTarget, sidebarRef],
  );

  const jumpToOldestInProject = useCallback((): boolean => {
    if (isHidden) return false;
    const targets = getSidebarThreadNavigationTargets(sidebarRef.current);
    const projectScope =
      activeProjectId ??
      targets.find((item) => item.threadId === activeThreadId)?.projectId;
    if (!projectScope) return false;

    // Skip the open thread: after a send it stays last until the list re-sorts.
    const candidate = targets
      .filter(
        (item) =>
          item.projectId === projectScope &&
          !item.isChild &&
          item.threadId !== activeThreadId,
      )
      .at(-1);
    return navigateToTarget(candidate);
  }, [activeProjectId, activeThreadId, isHidden, navigateToTarget, sidebarRef]);

  const jumpToLastPinned = useCallback((): boolean => {
    if (isHidden) return false;
    const pinnedRoot =
      sidebarRef.current?.querySelector<HTMLElement>(
        '[data-sidebar-section-id="pinned"]',
      ) ?? null;
    const candidate = getSidebarThreadNavigationTargets(pinnedRoot)
      .filter((item) => !item.isChild && item.threadId !== activeThreadId)
      .at(-1);
    return navigateToTarget(candidate);
  }, [activeThreadId, isHidden, navigateToTarget, sidebarRef]);

  useIndexedAppCommandHandlers(THREAD_JUMP_APP_COMMAND_IDS, jumpToSlot);
  useAppCommandHandler("thread.previous", () => stepAdjacentThread(-1));
  useAppCommandHandler("thread.next", () => stepAdjacentThread(1));
  useAppCommandHandler("thread.oldestInProject", jumpToOldestInProject);
  useAppCommandHandler("thread.lastPinned", jumpToLastPinned);

  useEffect(() => {
    if (activeThreadId && !isHidden) {
      scheduleThreadReveal(activeThreadId);
    }
    return () => {
      cancelThreadRevealRef.current?.();
      cancelThreadRevealRef.current = null;
    };
  }, [activeThreadId, isHidden, scheduleThreadReveal]);

  const projectRevealState = useAtomValue(sidebarProjectRevealStateAtom);
  const setProjectRevealRequest = useSetAtom(sidebarProjectRevealRequestAtom);

  useEffect(() => {
    if (
      isHidden ||
      projectRevealState.status === "idle" ||
      projectRevealState.status === "waiting-expand"
    ) {
      return;
    }

    const acknowledge = () => {
      setProjectRevealRequest((current) =>
        current?.id === projectRevealState.id ? null : current,
      );
    };

    if (projectRevealState.status === "skip") {
      acknowledge();
      return;
    }

    return revealSidebarProject(
      sidebarRef.current,
      projectRevealState.projectId,
      acknowledge,
    );
  }, [isHidden, projectRevealState, setProjectRevealRequest, sidebarRef]);

  useEffect(() => {
    if (!modifierHeld) {
      shortcutTargetsRef.current = [];
      return;
    }

    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const targets = getSidebarThreadShortcutTargets(sidebarRef.current);
      shortcutTargetsRef.current = targets;
      const map = new Map<string, SidebarThreadShortcutPresentation>();
      targets.forEach((target, idx) => {
        const commandId = THREAD_JUMP_APP_COMMAND_IDS[idx];
        const presentation = commandId
          ? jumpShortcuts.get(commandId)
          : undefined;
        if (presentation) {
          map.set(target.threadId, presentation);
        }
      });
      setCapturedShortcuts(map);
    });

    return () => {
      cancelled = true;
    };
  }, [jumpShortcuts, modifierHeld, sidebarRef]);

  return modifierHeld ? capturedShortcuts : EMPTY_SIDEBAR_THREAD_SHORTCUT_KEYS;
}
