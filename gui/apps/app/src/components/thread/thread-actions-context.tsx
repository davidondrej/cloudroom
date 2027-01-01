import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { useSetAtom, useStore } from "jotai";
import { useLocation } from "react-router";
import { getThreadReadToggleAction, getThreadRoutePath } from "@cloudroom/client-core";
import type { Thread } from "@cloudroom/domain";
import { ConfirmDialog, ConfirmDialogContent } from "@cloudroom/shared-ui/confirm-dialog";
import { useAppCommandHandler, useAppCommandShortcut } from "@/components/commands/AppCommandProvider";
import { ThreadDeleteDialog, type ThreadDeleteDialogTarget } from "@/components/dialogs/ThreadDeleteDialog";
import { ThreadRenameDialog, type ThreadRenameDialogPayload, type ThreadRenameDialogTarget } from "@/components/dialogs/ThreadRenameDialog";
import { destroyPersistedBrowserViewsForThread } from "@/components/right-panel/tabs/browser-visibility";
import { getSidebarThreadNavigationTargets, type SidebarThreadShortcutTarget } from "@/components/sidebar/sidebarThreadShortcuts";
import { useRouteNavigate } from "@/components/ui/app-route-anchor";
import {
  useDeleteThread,
  useMarkThreadRead,
  useMarkThreadUnread,
  usePinThread,
  useUnarchiveThread,
  useUnpinThread,
  useUpdateThread,
} from "@/hooks/mutations/thread-state-mutations";
import { useDialogState } from "@/hooks/useDialogState";
import { useRouteState } from "@/hooks/useRouteState";
import { showMutationErrorToast } from "@/lib/display/errors";
import { sdk } from "@/lib/net/sdk";
import { getDesktopBrowserApi, getRoomDesktopInfo } from "@/lib/room-desktop";
import type { PaneContent } from "@/lib/split/layout";
import { closePanesForThreadsAtom, maximizedPaneIdAtom, splitLayoutAtom, type ClosePanesForThreadsResult } from "@/lib/split/state";
import { getThreadDisplayTitle } from "@/lib/threads/threads";
import { paneContentRoute, reconcileLayoutForContent, threadPaneContent } from "@/views/thread-detail/splitThreadNavigation";
import { useThreadArchive } from "./useThreadArchive";

const SHORTCUT_CONFIRM_ARM_MS = 400;

function readSectionTargets(threadId: string): SidebarThreadShortcutTarget[] {
  const section = document.querySelector(`a[data-sidebar-thread-id="${threadId}"]`)?.closest<HTMLElement>("[data-sidebar-sticky-section]") ?? null;
  return getSidebarThreadNavigationTargets(section);
}

// The next top-level thread below the archived one, else the nearest above. Never a subagent.
function pickArchiveFallback(
  targets: readonly SidebarThreadShortcutTarget[],
  archivedId: string,
  usable: (t: SidebarThreadShortcutTarget) => boolean,
): SidebarThreadShortcutTarget | undefined {
  const idx = targets.findIndex((t) => t.threadId === archivedId);
  if (idx < 0) return undefined;
  const ok = (t: SidebarThreadShortcutTarget) => !t.isChild && usable(t);
  return targets.slice(idx + 1).find(ok) ?? targets.slice(0, idx).reverse().find(ok);
}

export interface ThreadActionsContextValue {
  archiveThreadAndChildren: (thread: Thread) => void;
  renameThread: (threadId: string, title: string) => void;
  requestRename: (thread: Thread) => void;
  requestDelete: (thread: Thread) => void;
  unarchiveThread: (thread: Thread) => void;
  togglePin: (thread: Thread) => void;
  toggleRead: (thread: Thread) => void;
}

const ThreadActionsContext = createContext<ThreadActionsContextValue | null>(null);

export function useThreadActions(): ThreadActionsContextValue {
  const ctx = useContext(ThreadActionsContext);
  if (!ctx) throw new Error("useThreadActions must be used within a <ThreadActionsProvider>");
  return ctx;
}

export function ThreadActionsProvider({ children }: { children: ReactNode }) {
  const navigate = useRouteNavigate();
  const store = useStore();
  const location = useLocation();
  const { threadId: currentThreadId } = useRouteState();

  const currentIdRef = useRef(currentThreadId);
  const sectionSnapRef = useRef<{ threadId: string; targets: SidebarThreadShortcutTarget[] } | null>(null);
  useEffect(() => {
    currentIdRef.current = currentThreadId;
    sectionSnapRef.current = currentThreadId ? { threadId: currentThreadId, targets: readSectionTargets(currentThreadId) } : null;
  }, [currentThreadId]);

  const routeSnapRef = useRef({ location, revision: 0 });
  useLayoutEffect(() => {
    if (routeSnapRef.current.location.key !== location.key) {
      routeSnapRef.current = { location, revision: routeSnapRef.current.revision + 1 };
    }
  }, [location]);

  const closePanes = useSetAtom(closePanesForThreadsAtom);
  const { mutate: unarchiveMutate } = useUnarchiveThread();
  const { mutate: markReadMutate } = useMarkThreadRead();
  const { mutate: markUnreadMutate } = useMarkThreadUnread();
  const { mutate: pinMutate } = usePinThread();
  const { mutate: unpinMutate } = useUnpinThread();
  const deleteMutation = useDeleteThread();
  const updateMutation = useUpdateThread();
  const { mutate: deleteMutate } = deleteMutation;
  const { mutate: updateMutate } = updateMutation;

  const renameDialog = useDialogState<ThreadRenameDialogTarget>();
  const deleteDialog = useDialogState<ThreadDeleteDialogTarget>();
  const { onClose: closeRename, onOpen: openRename } = renameDialog;
  const { onClose: closeDelete, onOpen: openDelete } = deleteDialog;

  const checkAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    checkAbortRef.current?.abort();
    checkAbortRef.current = null;
  }, []);

  const navigateAfterClose = useCallback(
    (closed: ClosePanesForThreadsResult, getFallback: () => PaneContent | undefined) => {
      if (closed.removedAny && closed.focusedRoute) {
        if (closed.focusedRoute.threadId === currentIdRef.current) return;
        const target = threadPaneContent(closed.focusedRoute);
        navigate(paneContentRoute(target), { replace: true });
        return target;
      }
      const fallback = getFallback();
      if (fallback) navigate(paneContentRoute(fallback));
      return fallback;
    },
    [navigate],
  );

  const submitRename = useCallback(
    (threadId: string, payload: ThreadRenameDialogPayload) => updateMutate({ id: threadId, ...payload }, { onSuccess: () => closeRename() }),
    [closeRename, updateMutate],
  );

  const confirmDelete = useCallback(
    (target: ThreadDeleteDialogTarget) => {
      deleteMutate(
        { id: target.thread.id, childThreadsConfirmed: target.childThreadCount !== undefined },
        {
          onSuccess: () => {
            destroyPersistedBrowserViewsForThread({ desktopBrowser: getDesktopBrowserApi(), threadId: target.thread.id });
            closeDelete();
            navigateAfterClose(closePanes([target.thread.id]), () =>
              currentIdRef.current === target.thread.id ? { kind: "new-thread" } : undefined,
            );
          },
        },
      );
    },
    [closeDelete, closePanes, deleteMutate, navigateAfterClose],
  );

  const closeArchivedPanes = useCallback(
    (thread: Thread, archivedIds: ReadonlySet<string>) => {
      const origin = routeSnapRef.current;
      const prevLayout = store.get(splitLayoutAtom);
      const prevMax = store.get(maximizedPaneIdAtom);
      const savedTargets = sectionSnapRef.current?.threadId === thread.id ? sectionSnapRef.current.targets : [];

      const destination = navigateAfterClose(closePanes([...archivedIds]), () => {
        const viewed = currentIdRef.current;
        if (!viewed || !archivedIds.has(viewed)) return;
        const listed = new Set(getSidebarThreadNavigationTargets(document.body).map((t) => t.threadId));
        const usable = (t: SidebarThreadShortcutTarget) => !archivedIds.has(t.threadId) && listed.has(t.threadId);
        const next = pickArchiveFallback(savedTargets, thread.id, usable) ?? pickArchiveFallback(readSectionTargets(thread.id), thread.id, usable);
        return next ? threadPaneContent({ projectId: next.projectId ?? thread.projectId, threadId: next.threadId }) : { kind: "new-thread" };
      });

      const afterClose = store.get(splitLayoutAtom);
      // Apply the route's pane change now so the workspace effect reuses this exact layout.
      const reconciled = destination ? reconcileLayoutForContent(afterClose, destination) : afterClose;
      if (reconciled !== afterClose) store.set(splitLayoutAtom, reconciled);
      const afterMax = store.get(maximizedPaneIdAtom);

      return () => {
        // Leave later navigation, resizing, and other archive actions in the user's hands.
        const now = routeSnapRef.current;
        if (now !== origin && (!destination || now.revision !== origin.revision + 1 || now.location.pathname !== paneContentRoute(destination))) {
          return;
        }
        if (store.get(splitLayoutAtom) !== reconciled || store.get(maximizedPaneIdAtom) !== afterMax) return;
        if (reconciled !== prevLayout) store.set(splitLayoutAtom, prevLayout);
        if (afterMax !== prevMax) store.set(maximizedPaneIdAtom, prevMax);
        if (destination) {
          const { pathname, search, hash, state } = origin.location;
          navigate(pathname + search + hash, { replace: true, state });
        }
      };
    },
    [closePanes, navigate, navigateAfterClose, store],
  );

  const openThread = useCallback(
    (thread: Thread) => navigate(getThreadRoutePath({ projectId: thread.projectId, threadId: thread.id })),
    [navigate],
  );

  const { archive, confirmation, closeConfirmation, confirmArchive } = useThreadArchive({
    closePanes: closeArchivedPanes,
    openThread,
    unarchive: unarchiveMutate,
  });

  // On desktop the archive shortcut is a menu accelerator, so it still fires
  // while this confirmation is open: pressing it again confirms. Presses in
  // the first moments after a popup appears are swallowed, so a late Cloud
  // check, a queued popup, or a held key can't confirm unread.
  const armedAtRef = useRef(0);
  useEffect(() => {
    armedAtRef.current = Date.now() + SHORTCUT_CONFIRM_ARM_MS;
  }, [confirmation]);

  useAppCommandHandler(
    "thread.archive",
    () => {
      if (Date.now() >= armedAtRef.current) confirmArchive();
      return true;
    },
    200,
    Boolean(confirmation),
  );

  const shortcut = useAppCommandShortcut("thread.archive");
  const archiveHint =
    getRoomDesktopInfo()?.onAppCommand && shortcut ? (
      <>
        <kbd className="shrink-0 rounded border border-foreground/15 px-1.5 py-0.5 font-sans text-foreground/85">{shortcut.label}</kbd>{" "}
        again to archive
      </>
    ) : null;

  const actions = useMemo<ThreadActionsContextValue>(
    () => ({
      archiveThreadAndChildren: archive,
      renameThread: (threadId, title) => updateMutate({ id: threadId, title }),
      requestRename: (thread) => openRename({ id: thread.id, currentTitle: getThreadDisplayTitle(thread) }),
      requestDelete: async (thread) => {
        checkAbortRef.current?.abort();
        const ac = new AbortController();
        checkAbortRef.current = ac;
        try {
          const summary = await sdk.threads.childSummary({ signal: ac.signal, threadId: thread.id });
          if (ac.signal.aborted) return;
          if (checkAbortRef.current === ac) checkAbortRef.current = null;
          const count = summary?.nonDeletedChildCount ?? 0;
          openDelete(count > 0 ? { thread, childThreadCount: count } : { thread });
        } catch (error) {
          if (!ac.signal.aborted) showMutationErrorToast({ error, fallbackMessage: "Failed to check thread state" });
        }
      },
      unarchiveThread: (thread) => unarchiveMutate({ id: thread.id }),
      togglePin: (thread) => (thread.pinnedAt !== null ? unpinMutate({ id: thread.id }) : pinMutate({ id: thread.id })),
      toggleRead: (thread) => {
        const unread = getThreadReadToggleAction(thread) === "mark_unread";
        (unread ? markUnreadMutate : markReadMutate)(
          { threadId: thread.id },
          {
            onError: (error) =>
              showMutationErrorToast({ error, fallbackMessage: unread ? "Failed to mark thread unread" : "Failed to mark thread read" }),
          },
        );
      },
    }),
    [archive, markReadMutate, markUnreadMutate, openDelete, openRename, pinMutate, unarchiveMutate, unpinMutate, updateMutate],
  );

  return (
    <ThreadActionsContext.Provider value={actions}>
      {children}
      <ThreadRenameDialog target={renameDialog.target} pending={updateMutation.isPending} onOpenChange={renameDialog.onOpenChange} onRename={submitRename} />
      <ThreadDeleteDialog target={deleteDialog.target} pending={deleteMutation.isPending} onOpenChange={deleteDialog.onOpenChange} onDelete={confirmDelete} />
      <ConfirmDialog open={Boolean(confirmation)} onOpenChange={(open) => !open && closeConfirmation()}>
        <ConfirmDialogContent
          hint={archiveHint}
          title="Archive running thread?"
          description={
            confirmation && (
              <>
                {confirmation.runningCount > 1 && `At least ${confirmation.runningCount} threads are running. `}
                Stops active work in <span className="font-medium text-foreground/90">{getThreadDisplayTitle(confirmation.thread)}</span> and its children.
              </>
            )
          }
          confirmLabel="Archive"
          onConfirm={confirmArchive}
        />
      </ConfirmDialog>
    </ThreadActionsContext.Provider>
  );
}
