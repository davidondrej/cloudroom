import { createElement, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  isEnvironmentParked,
  type Environment,
  type Thread,
  type ThreadListEntry,
  type WorkspaceFileStatus,
  type WorkspaceStatus,
} from "@cloudroom/domain";
import type { OpenInTargetContext } from "@cloudroom/host-daemon-contract";
import type { EnvironmentActionResponse, SendMessageResponse } from "@cloudroom/server-contract";
import type {
  EnvironmentFilePreviewSource,
  HostFileTabState,
  ThreadStorageFileTabState,
  WorkspaceFilePreviewStatusLabel,
  WorkspaceFileTabState,
} from "@cloudroom/client-core";
import type { ThreadGitActionDialogTarget } from "@/components/dialogs/ThreadGitActionDialog";
import {
  useCloseFixedSecondaryPanel,
  useFixedPanelTabsState,
  useOpenFixedSecondaryPanel,
  useSetFixedSecondaryPanelTab,
} from "@/components/right-panel/store/panel-atoms";
import type { FixedPanelTabsState, SecondaryFixedPanelTab, ThreadSecondaryPanel } from "@/components/right-panel/store/tab-model";
import type {
  ThreadTimelineSendToMainMessageHandler,
  ThreadTimelineUnreadDividerPlacement,
} from "@/components/thread/timeline";
import { appToast } from "@/components/ui/app-toast";
import { AppToastCommitDescription } from "@/components/ui/app-toast-descriptions";
import type { WorkspaceChangedFilesSection } from "@/components/workspace/workspace-change-summary";
import type {
  RequestEnvironmentActionMutationRequest,
  SendThreadMessageMutationRequest,
} from "@/hooks/mutations/mutation-request-types";
import type { useCreateThreadQueuedMessage } from "@/hooks/mutations/thread-runtime-mutations";
import { useDialogState } from "@/hooks/useDialogState";
import { getMutationErrorMessage } from "@/lib/display/errors";
import { buildAbsoluteFilePath } from "@/lib/links/paths";
import type { FileOpenerOverride } from "@/lib/plugins/resolvers";

export interface RequestEnvironmentActionMutationLike {
  isPending: boolean;
  mutateAsync: (request: RequestEnvironmentActionMutationRequest) => Promise<EnvironmentActionResponse>;
}

export interface SendMessageMutationLike {
  isPending: boolean;
  mutateAsync: (request: SendThreadMessageMutationRequest) => Promise<SendMessageResponse>;
}

export function isRootThread(
  thread: { id: string; parentThreadId: string | null; visibility?: ThreadListEntry["visibility"] } | undefined,
): boolean {
  return thread !== undefined && thread.parentThreadId === null && thread.visibility !== "hidden";
}

export function buildParentSelectorOptions({
  currentThreadId,
  parentThreads,
  parentThreadDisplayName,
  parentThreadId,
}: {
  currentThreadId: string | undefined;
  parentThreads: readonly ThreadListEntry[];
  parentThreadDisplayName: string | null | undefined;
  parentThreadId: string | null | undefined;
}): Array<{ label: string; value: string }> {
  if (!currentThreadId) return [];
  const childrenByParent = new Map<string, string[]>();
  for (const row of parentThreads) {
    if (!row.parentThreadId) continue;
    const list = childrenByParent.get(row.parentThreadId);
    if (list) list.push(row.id);
    else childrenByParent.set(row.parentThreadId, [row.id]);
  }
  const forbidden = new Set<string>(["none", currentThreadId]);
  const stack = [...(childrenByParent.get(currentThreadId) ?? [])];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (forbidden.has(id)) continue;
    forbidden.add(id);
    for (const childId of childrenByParent.get(id) ?? []) stack.push(childId);
  }
  const options: Array<{ label: string; value: string }> = [{ value: "none", label: "None" }];
  const push = (value: string | undefined, label: string) => {
    if (!value || forbidden.has(value)) return;
    forbidden.add(value);
    options.push({ value, label });
  };
  push(parentThreadId ?? undefined, parentThreadDisplayName ?? "Parent thread");
  // List existing parent threads before leaf threads.
  for (const row of [
    ...parentThreads.filter((r) => childrenByParent.has(r.id)),
    ...parentThreads.filter((r) => !childrenByParent.has(r.id)),
  ]) {
    if (row.visibility !== "hidden") push(row.id, row.title?.trim() || "Parent thread");
  }
  return options;
}

type PanelId = string | null | undefined;

export function getActiveFixedSecondaryTab({
  fixedPanelTabsState,
}: {
  fixedPanelTabsState: FixedPanelTabsState;
}): SecondaryFixedPanelTab | null {
  const { activeTabId, tabs } = fixedPanelTabsState.secondary;
  return activeTabId === null ? null : (tabs.find((tab) => tab.id === activeTabId) ?? null);
}

export function useSetThreadSecondaryPanelSelection(
  panelStateId: PanelId,
  syncThreadId: PanelId,
): (panel: ThreadSecondaryPanel | null) => void {
  const closePanel = useCloseFixedSecondaryPanel(panelStateId, syncThreadId);
  const selectTab = useSetFixedSecondaryPanelTab(panelStateId, syncThreadId);
  return useCallback((panel) => (panel === null ? closePanel() : selectTab(panel)), [closePanel, selectTab]);
}

export function useToggleThreadSecondaryPanelSelection(panelStateId: PanelId, syncThreadId: PanelId): () => void {
  const closePanel = useCloseFixedSecondaryPanel(panelStateId, syncThreadId);
  const openPanel = useOpenFixedSecondaryPanel(panelStateId, syncThreadId);
  const { isOpen } = useFixedPanelTabsState(panelStateId, syncThreadId).secondary;
  return useCallback(() => (isOpen ? closePanel() : openPanel()), [closePanel, isOpen, openPanel]);
}

export function buildOpenInEditorHandler({
  rootPath,
  canOpenPreferredTarget,
  openInPreferredTarget,
}: {
  rootPath: string | null;
  canOpenPreferredTarget: boolean;
  openInPreferredTarget: (request: { lineNumber: number | null; path: string }) => Promise<boolean>;
}): ((relativePath: string) => void) | undefined {
  if (!rootPath || !canOpenPreferredTarget) return undefined;
  return (relativePath) => {
    void openInPreferredTarget({ lineNumber: null, path: buildAbsoluteFilePath({ path: relativePath, rootPath }) });
  };
}

export function resolveWorkspaceChangedFileOpenTarget({
  file,
  section,
}: {
  file: WorkspaceFileStatus;
  section: WorkspaceChangedFilesSection;
}):
  | { kind: "diff" }
  | { kind: "preview"; source: EnvironmentFilePreviewSource; statusLabel: WorkspaceFilePreviewStatusLabel | null } {
  if (file.status === "A" || file.status === "??") {
    return { kind: "preview", source: { kind: "working-tree" }, statusLabel: null };
  }
  if (file.status === "D") {
    if (section.kind === "committed") {
      return section.mergeBaseRef
        ? { kind: "preview", source: { kind: "merge-base", ref: section.mergeBaseRef }, statusLabel: "deleted" }
        : { kind: "diff" };
    }
    return { kind: "preview", source: { kind: "head" }, statusLabel: "deleted" };
  }
  return { kind: "diff" };
}

export function resolveEnvironmentOpenContext({
  environment,
  serverOrigin,
  threadEnvironmentIsLocal,
}: {
  environment: Environment | null | undefined;
  serverOrigin: string;
  threadEnvironmentIsLocal: boolean;
}): OpenInTargetContext | null {
  if (!environment) return null;
  return threadEnvironmentIsLocal ? { kind: "local" } : { kind: "remote-ssh", serverOrigin, hostId: environment.hostId };
}

export function resolveThreadWorkspaceOpenPath({
  canOpenWorkspace,
  environment,
  hasWorkspaceOpenTargets,
}: {
  canOpenWorkspace: boolean;
  environment: Environment | null | undefined;
  hasWorkspaceOpenTargets: boolean;
}): string | null {
  // A parked worktree's folder does not exist on disk until rebuilt.
  if (!canOpenWorkspace || !hasWorkspaceOpenTargets || isEnvironmentParked(environment)) return null;
  return environment?.path ?? null;
}

export interface ThreadSecondaryPanelFileOpenOptions {
  viewer?: FileOpenerOverride;
}
export type ThreadSecondaryPanelWorkspaceFileOpenHandler = (
  file: WorkspaceFileTabState,
  options?: ThreadSecondaryPanelFileOpenOptions,
) => void;
export type ThreadSecondaryPanelStorageFileOpenHandler = (
  file: ThreadStorageFileTabState,
  options?: ThreadSecondaryPanelFileOpenOptions,
) => void;
export type ThreadSecondaryPanelHostFileOpenHandler = (
  file: HostFileTabState,
  options?: ThreadSecondaryPanelFileOpenOptions,
) => void;

export interface UseThreadSecondaryPanelVisibilityArgs {
  closePersistedPanel: () => void;
  drawerVisibility: ReturnType<typeof useThreadSecondaryPanelDrawerVisibility>;
  isCompactViewport: boolean;
  isPersistedOpen: boolean;
  openPersistedCommitDiff: (sha: string) => void;
  openPersistedDiffFile: (path: string) => void;
  openPersistedDiffPanel: () => void;
  openPersistedHostFile: ThreadSecondaryPanelHostFileOpenHandler;
  openPersistedPanel: (panel: ThreadSecondaryPanel) => void;
  openPersistedStorageFile: ThreadSecondaryPanelStorageFileOpenHandler;
  openPersistedWorkspaceFile: ThreadSecondaryPanelWorkspaceFileOpenHandler;
  togglePersistedPanel: () => void;
}

export function useThreadSecondaryPanelDrawerVisibility({
  isCompactViewport,
  threadId,
}: {
  isCompactViewport: boolean;
  threadId: string | undefined;
}) {
  const [drawerThreadId, setDrawerThreadId] = useState<string | null>(null);
  const validId = threadId && threadId.length > 0 ? threadId : null;
  useEffect(() => {
    setDrawerThreadId(null);
  }, [threadId]);
  useEffect(() => {
    if (!isCompactViewport) setDrawerThreadId(null);
  }, [isCompactViewport]);

  const isDrawerVisible = isCompactViewport && validId !== null && drawerThreadId === validId;
  const openDrawer = useCallback(() => {
    if (isCompactViewport && validId) setDrawerThreadId(validId);
  }, [isCompactViewport, validId]);
  const closeDrawer = useCallback(() => setDrawerThreadId((cur) => (cur === validId ? null : cur)), [validId]);
  const toggleDrawer = useCallback(() => {
    if (isCompactViewport && validId) setDrawerThreadId((cur) => (cur === validId ? null : validId));
  }, [isCompactViewport, validId]);

  return useMemo(() => ({ closeDrawer, isDrawerVisible, openDrawer, toggleDrawer }), [closeDrawer, isDrawerVisible, openDrawer, toggleDrawer]);
}

export function useThreadSecondaryPanelVisibility({
  closePersistedPanel,
  drawerVisibility: { closeDrawer, isDrawerVisible, openDrawer, toggleDrawer },
  isCompactViewport,
  isPersistedOpen,
  openPersistedCommitDiff,
  openPersistedDiffFile,
  openPersistedDiffPanel,
  openPersistedHostFile,
  openPersistedPanel,
  openPersistedStorageFile,
  openPersistedWorkspaceFile,
  togglePersistedPanel,
}: UseThreadSecondaryPanelVisibilityArgs) {
  return useMemo(() => {
    const reveal = <A extends unknown[]>(fn: (...args: A) => void) => (...args: A) => {
      fn(...args);
      openDrawer();
    };
    return {
      isOpen: isCompactViewport ? isDrawerVisible : isPersistedOpen,
      openCompactDrawer: openDrawer,
      closePanel: () => (isCompactViewport ? closeDrawer() : closePersistedPanel()),
      togglePanel: () => (isCompactViewport ? toggleDrawer() : togglePersistedPanel()),
      openPanel: reveal(openPersistedPanel),
      openDiffPanel: reveal(openPersistedDiffPanel),
      openDiffFile: reveal(openPersistedDiffFile),
      openCommitDiff: reveal(openPersistedCommitDiff),
      openWorkspaceFile: reveal(openPersistedWorkspaceFile) as ThreadSecondaryPanelWorkspaceFileOpenHandler,
      openStorageFile: reveal(openPersistedStorageFile) as ThreadSecondaryPanelStorageFileOpenHandler,
      openHostFile: reveal(openPersistedHostFile) as ThreadSecondaryPanelHostFileOpenHandler,
    };
  }, [
    closeDrawer,
    closePersistedPanel,
    isCompactViewport,
    isDrawerVisible,
    isPersistedOpen,
    openDrawer,
    openPersistedCommitDiff,
    openPersistedDiffFile,
    openPersistedDiffPanel,
    openPersistedHostFile,
    openPersistedPanel,
    openPersistedStorageFile,
    openPersistedWorkspaceFile,
    toggleDrawer,
    togglePersistedPanel,
  ]);
}

interface UnreadSnapshot {
  threadId: string;
  attentionAt: number;
  autoScroll: boolean;
  placement: ThreadTimelineUnreadDividerPlacement | null;
}
const EMPTY_UNREAD = { autoScroll: false, placement: null as ThreadTimelineUnreadDividerPlacement | null };

export function useThreadUnreadDividerState({
  routeThreadId,
  thread,
}: {
  routeThreadId: string | undefined;
  thread: { id: string; lastReadAt: number | null; latestAttentionAt: number } | undefined;
}): { autoScroll: boolean; placement: ThreadTimelineUnreadDividerPlacement | null } {
  const [snap, setSnap] = useState<UnreadSnapshot | null>(null);
  const seenRef = useRef<string | null>(null);
  const id = thread?.id;
  const lastReadAt = thread?.lastReadAt;
  const attentionAt = thread?.latestAttentionAt;
  const matches = id !== undefined && routeThreadId === id;

  useEffect(() => {
    if (!matches || lastReadAt === undefined || attentionAt === undefined) {
      seenRef.current = null;
      setSnap(null);
      return;
    }
    const firstVisit = seenRef.current !== id;
    seenRef.current = id;
    setSnap((prev) => {
      if (prev && prev.threadId === id && prev.attentionAt === attentionAt) {
        return lastReadAt === null
          ? { threadId: id, attentionAt, autoScroll: prev.placement !== null && prev.autoScroll, placement: { kind: "before-first" } }
          : prev;
      }
      const placement: ThreadTimelineUnreadDividerPlacement | null =
        lastReadAt === null ? { kind: "before-first" } : lastReadAt < attentionAt ? { kind: "after-cutoff", cutoffAt: lastReadAt } : null;
      return { threadId: id, attentionAt, autoScroll: firstVisit && placement !== null, placement };
    });
  }, [attentionAt, id, lastReadAt, matches]);

  if (!matches || !snap || snap.threadId !== id) return EMPTY_UNREAD;
  const stillUnread = lastReadAt !== undefined && attentionAt !== undefined && (lastReadAt === null || lastReadAt < attentionAt);
  if (snap.attentionAt !== attentionAt && !stillUnread) return EMPTY_UNREAD;
  return { autoScroll: snap.autoScroll && snap.placement !== null, placement: snap.placement };
}

export interface ThreadHeaderGitAction {
  label: string;
  target: ThreadGitActionDialogTarget;
}
const NO_GIT_ACTIONS: ThreadHeaderGitAction[] = [];
const COMMIT_GIT_ACTIONS: ThreadHeaderGitAction[] = [{ target: { kind: "commit" }, label: "Commit" }];

export function useThreadGitActions({
  environment,
  requestEnvironmentAction,
  thread,
  workspaceStatus,
}: {
  environment?: Environment;
  requestEnvironmentAction: RequestEnvironmentActionMutationLike;
  thread?: Thread;
  workspaceStatus?: WorkspaceStatus;
}) {
  const dialog = useDialogState<ThreadGitActionDialogTarget>();
  const tailRef = useRef<Promise<void>>(Promise.resolve());
  const inFlightRef = useRef(0);
  const canCommit =
    thread != null &&
    thread.archivedAt == null &&
    environment != null &&
    workspaceStatus?.workingTree?.hasUncommittedChanges === true;

  const handleCommitThread = useCallback(async () => {
    const envId = thread?.environmentId;
    if (!envId) return;
    const queued = inFlightRef.current > 0;
    inFlightRef.current += 1;
    const toastId = appToast.loading(queued ? "Commit queued" : "Creating commit");
    const execute = async () => {
      if (queued) appToast.loading("Creating commit", { id: toastId });
      try {
        const res = await requestEnvironmentAction.mutateAsync({ id: envId, action: "commit" });
        if (res.action !== "commit") throw new Error("Expected commit action response.");
        appToast.success("Commit created", {
          id: toastId,
          description: createElement(AppToastCommitDescription, { commitSha: res.commitSha, commitSubject: res.commitSubject }),
        });
      } catch (error) {
        const msg = getMutationErrorMessage({ error, fallbackMessage: "Failed to start git action", lifecycleOperation: "commit" });
        appToast.error("Commit failed", { id: toastId, ...(msg !== "Commit failed" ? { description: msg } : {}) });
      }
    };
    const run = tailRef.current.then(execute, execute);
    tailRef.current = run.catch(() => undefined).finally(() => {
      inFlightRef.current = Math.max(0, inFlightRef.current - 1);
    });
    return run;
  }, [requestEnvironmentAction, thread?.environmentId]);

  return { handleCommitThread, threadGitActionDialog: dialog, threadHeaderGitActions: canCommit ? COMMIT_GIT_ACTIONS : NO_GIT_ACTIONS };
}

export function useSendSideChatMessageToMain({
  createQueuedMessage,
  isSideChatThread,
  threadId,
  threadSourceThreadId,
}: {
  createQueuedMessage: Pick<ReturnType<typeof useCreateThreadQueuedMessage>, "isPending" | "mutate">;
  isSideChatThread: boolean;
  threadId: string | undefined;
  threadSourceThreadId: string | null;
}): ThreadTimelineSendToMainMessageHandler {
  const { isPending, mutate } = createQueuedMessage;
  return useCallback(
    (target) => {
      if (!isSideChatThread || !threadId || !threadSourceThreadId || isPending) return;
      mutate({ id: threadSourceThreadId, input: [{ type: "text", text: target.messageText, mentions: [] }], senderThreadId: threadId });
    },
    [isPending, isSideChatThread, mutate, threadId, threadSourceThreadId],
  );
}
