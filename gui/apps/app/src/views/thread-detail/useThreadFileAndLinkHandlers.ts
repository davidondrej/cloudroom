import { useCallback, useMemo } from "react";
import { SIDE_CHAT_PLUGIN_ID, type Environment, type ThreadWithRuntime } from "@cloudroom/domain";
import type { WorkspaceOpenTarget } from "@cloudroom/host-daemon-contract";
import {
  getFilePreviewLineRangeStart,
  getProjectComposeRoutePath,
  type ThreadRoutePathArgs,
} from "@cloudroom/client-core";
import { normalizeExperimentalFileOpenOptions } from "@cloudroom/plugin-sdk/internal/file-navigation-validation";
import { assertNever } from "@cloudroom/thread-view";
import type { PromptMentionLinkResolver } from "@/components/promptbox/editor/prompt-mention-link";
import type {
  ThreadTimelineLinkHandler,
  ThreadTimelineLocalFileLink,
  ThreadTimelineOpenPluginPanelHandler,
  TimelineTitleActionResolver,
} from "@/components/thread/timeline";
import { isPhoneRelay } from "@/cloud/phone-relay";
import { appToast } from "@/components/ui/app-toast";
import type { MarkdownLocalFileContextMenuItem } from "@/components/ui/markdown-link-routing";
import { openHostFileInBrowser } from "@/hooks/queries/host-file-preview-query";
import { copyToClipboardWithToast } from "@/lib/composer/clipboard";
import { SIDE_CHAT_PLUGIN_PANEL_ACTION_ID } from "@/lib/composer/inputs";
import { getMutationErrorMessage } from "@/lib/display/errors";
import { isCloudPreviewUrl, isLocalOnlyUrl } from "@/lib/links/addresses";
import {
  asksHostIfFolder,
  isThreadHostFolder,
  readRowFilePath,
  resolveThreadLocalFileLink,
  type ThreadLocalFileLinkResolution,
} from "@/lib/links/file-links";
import { openUrlInExternalBrowser } from "@/lib/links/open-url";
import { isAbsoluteFilePathWithinRoot } from "@/lib/links/paths";
import {
  getFileBasename,
  toFilePreviewLineRange,
} from "@/lib/links/plugin-files";
import { getFileExtension } from "@/lib/plugins/resolvers";
import { callPluginRpc } from "@/lib/plugins/sdk-hooks";
import type { AppFilePreviewIntent } from "@/lib/shell/navigation";
import { buildOpenInEditorHandler } from "./threadWorkspaceOpenPath";
import type {
  ThreadSecondaryPanelFileOpenOptions,
  ThreadSecondaryPanelHostFileOpenHandler,
  ThreadSecondaryPanelStorageFileOpenHandler,
  ThreadSecondaryPanelWorkspaceFileOpenHandler,
} from "./useThreadSecondaryPanelVisibility";

export function resolveHostPreviewRootPath({
  baseDir,
  storageRoot,
  workspaceRoot,
}: {
  baseDir: string | undefined;
  storageRoot: string | null;
  workspaceRoot: string | null;
}): string | null {
  if (!baseDir) return null;
  if (
    workspaceRoot &&
    isAbsoluteFilePathWithinRoot({ candidatePath: baseDir, rootPath: workspaceRoot })
  ) {
    return workspaceRoot;
  }
  if (
    storageRoot &&
    isAbsoluteFilePathWithinRoot({ candidatePath: baseDir, rootPath: storageRoot })
  ) {
    return storageRoot;
  }
  return null;
}

/** Opens a localhost link away from the thread's computer: shares that port, only for this account, and opens its link. */
async function openServerLink(url: string, hostId: string | undefined): Promise<void> {
  const { port, protocol, pathname, search, hash } = new URL(url);
  try {
    const share = (await callPluginRpc(fetch, "connect", "open", {
      port: Number(port) || (protocol === "https:" ? 443 : 80),
      ...(hostId && { hostId }),
    })) as { url: string; unavailableReason?: string };
    if (!share.url) throw new Error(share.unavailableReason);
    await openUrlInExternalBrowser(new URL(share.url).origin + pathname + search + hash);
  } catch (error) {
    appToast.error("Couldn't open this page", {
      description: getMutationErrorMessage({ error, fallbackMessage: "Try again." }),
    });
  }
}

export function useThreadFileAndLinkHandlers({
  thread,
  threadId,
  projectId,
  environment,
  isCloudThread,
  hostFileLinksAvailable,
  threadStorageRootPath,
  workspacePreviewRootPath,
  timelineWorkspaceRootPath,
  activeHostFileLineRange,
  refetchThreadStorageFiles,
  directoryOpenTargets,
  fileOpenTargets,
  canOpenPreferredFileTarget,
  canRevealInFinder,
  openPathInDirectoryTarget,
  openPathInFileTarget,
  openPathInPreferredFileTarget,
  revealPathInFinder,
  openWorkspaceFile,
  openStorageFile,
  openHostFile,
  openSecondaryPanelDiffFile,
  openTimelinePluginPanel,
  openUrlByPreference,
  navigate,
  navigateInPane,
  pluginFileOpeners,
}: {
  thread: ThreadWithRuntime | undefined;
  threadId: string;
  projectId: string;
  environment: Environment | undefined;
  isCloudThread: boolean;
  hostFileLinksAvailable: boolean;
  threadStorageRootPath: string | null;
  workspacePreviewRootPath: string | null;
  timelineWorkspaceRootPath: string | undefined;
  activeHostFileLineRange: import("@cloudroom/client-core").FilePreviewLineRange | null;
  refetchThreadStorageFiles: () => Promise<{
    data?: { storageRootPath?: string | null };
  }>;
  directoryOpenTargets: readonly WorkspaceOpenTarget[];
  fileOpenTargets: readonly WorkspaceOpenTarget[];
  canOpenPreferredFileTarget: boolean;
  canRevealInFinder: boolean;
  openPathInDirectoryTarget: (args: {
    lineNumber: number | null;
    path: string;
    rememberTarget: boolean;
    targetId: string;
  }) => Promise<boolean>;
  openPathInFileTarget: (args: {
    lineNumber: number | null;
    path: string;
    rememberTarget: boolean;
    targetId: string;
  }) => Promise<boolean>;
  openPathInPreferredFileTarget: (args: {
    lineNumber: number | null;
    path: string;
  }) => Promise<boolean>;
  revealPathInFinder: (args: {
    lineNumber: number | null;
    path: string;
  }) => Promise<boolean>;
  openWorkspaceFile: ThreadSecondaryPanelWorkspaceFileOpenHandler;
  openStorageFile: ThreadSecondaryPanelStorageFileOpenHandler;
  openHostFile: ThreadSecondaryPanelHostFileOpenHandler;
  openSecondaryPanelDiffFile: (path: string) => void;
  openTimelinePluginPanel: ThreadTimelineOpenPluginPanelHandler;
  openUrlByPreference: (url: string) => boolean;
  navigate: (to: string) => void;
  navigateInPane: (args: ThreadRoutePathArgs) => void;
  pluginFileOpeners: readonly {
    id: string;
    pluginId: string;
    title: string;
    extensions: readonly string[];
  }[];
}) {
  const applyResolution = useCallback(
    (
      resolution: ThreadLocalFileLinkResolution,
      options?: ThreadSecondaryPanelFileOpenOptions,
    ): boolean => {
      switch (resolution.kind) {
        case "app-route":
          return false;
        case "error":
          appToast.error("Failed to open file locally", {
            description: resolution.description,
          });
          return true;
        case "reveal-folder":
          if (isCloudThread) {
            appToast.error("Cloud thread folders can't open on this computer");
            return true;
          }
          void openPathInDirectoryTarget({
            lineNumber: null,
            path: resolution.path,
            rememberTarget: false,
            targetId:
              directoryOpenTargets.find((t) => t.kind === "file-manager")?.id ??
              "file-manager",
          });
          return true;
        case "open-workspace-path":
          openWorkspaceFile(
            {
              lineRange: resolution.request.lineRange,
              path: resolution.request.relativePath,
              source: { kind: "working-tree" },
              statusLabel: null,
            },
            options,
          );
          return true;
        case "open-thread-storage-path":
          openStorageFile(
            {
              lineRange: resolution.request.lineRange,
              path: resolution.request.relativePath,
            },
            options,
          );
          return true;
        case "open-host-path":
          openHostFile(
            {
              lineRange: resolution.request.lineRange,
              path: resolution.request.path,
            },
            options,
          );
          return true;
      }
    },
    [
      directoryOpenTargets,
      isCloudThread,
      openHostFile,
      openPathInDirectoryTarget,
      openStorageFile,
      openWorkspaceFile,
    ],
  );

  const openResolvedLocalLink = useCallback(
    (
      link: ThreadTimelineLocalFileLink,
      options?: ThreadSecondaryPanelFileOpenOptions,
    ): boolean => {
      const resolution = resolveThreadLocalFileLink({
        hostFileLinksAvailable,
        link,
        threadStorageRootPath,
        workspaceRootPath: workspacePreviewRootPath,
      });
      if (
        resolution.kind !== "open-host-path" ||
        threadStorageRootPath !== null ||
        isCloudThread
      ) {
        return applyResolution(resolution, options);
      }

      void refetchThreadStorageFiles()
        .then((res) => {
          const storageRoot = res.data?.storageRootPath ?? null;
          if (!storageRoot) {
            appToast.error("Failed to open file locally", {
              description: "Thread storage path is not available yet.",
            });
            return;
          }
          applyResolution(
            resolveThreadLocalFileLink({
              hostFileLinksAvailable: true,
              link,
              threadStorageRootPath: storageRoot,
              workspaceRootPath: workspacePreviewRootPath,
            }),
            options,
          );
        })
        .catch((error: Error) => {
          appToast.error("Failed to open file locally", {
            description: error.message,
          });
        });
      return true;
    },
    [
      applyResolution,
      hostFileLinksAvailable,
      isCloudThread,
      refetchThreadStorageFiles,
      threadStorageRootPath,
      workspacePreviewRootPath,
    ],
  );

  // Extensionless file:// links check the local host to reveal folders instead of previewing (#4190).
  const openLocalFileLink = useCallback(
    (
      link: ThreadTimelineLocalFileLink,
      options?: ThreadSecondaryPanelFileOpenOptions,
    ) => {
      if (
        !asksHostIfFolder({
          cloud: isCloudThread,
          hostFileLinksAvailable,
          link,
          threadStorageRootPath,
          viewerChosen: options !== undefined,
          workspaceRootPath: workspacePreviewRootPath,
        })
      ) {
        return openResolvedLocalLink(link, options);
      }
      void isThreadHostFolder(threadId, link.path).then((isDir) =>
        openResolvedLocalLink(isDir ? { ...link, folder: true } : link),
      );
      return true;
    },
    [
      hostFileLinksAvailable,
      isCloudThread,
      openResolvedLocalLink,
      threadId,
      threadStorageRootPath,
      workspacePreviewRootPath,
    ],
  );

  const autoOpenImage = useCallback(
    (link: ThreadTimelineLocalFileLink) => {
      const { kind } = resolveThreadLocalFileLink({
        hostFileLinksAvailable,
        link,
        threadStorageRootPath,
        workspaceRootPath: workspacePreviewRootPath,
      });
      if (
        kind === "open-workspace-path" ||
        kind === "open-thread-storage-path" ||
        kind === "open-host-path"
      ) {
        return openLocalFileLink(link, { viewer: "builtin" });
      }
      return false;
    },
    [
      hostFileLinksAvailable,
      openLocalFileLink,
      threadStorageRootPath,
      workspacePreviewRootPath,
    ],
  );

  const openLiveFilePreview = useCallback(
    (intent: AppFilePreviewIntent): boolean => {
      const norm = normalizeExperimentalFileOpenOptions(intent);
      if (!norm || !thread) return false;
      const lineRange = toFilePreviewLineRange(norm.location);
      const opts =
        intent.viewer === undefined ? undefined : { viewer: intent.viewer };
      switch (norm.target.kind) {
        case "workspace":
          if (norm.target.environmentId !== thread.environmentId) return false;
          openWorkspaceFile(
            {
              lineRange,
              path: norm.target.path,
              source: { kind: "working-tree" },
              statusLabel: null,
            },
            opts,
          );
          return true;
        case "host":
          if (norm.target.hostId !== environment?.hostId) return false;
          openHostFile({ lineRange, path: norm.target.path }, opts);
          return true;
        case "thread-storage":
          if (norm.target.threadId !== thread.id) return false;
          openStorageFile({ lineRange, path: norm.target.path }, opts);
          return true;
      }
    },
    [environment?.hostId, openHostFile, openStorageFile, openWorkspaceFile, thread],
  );

  const resolveMentionLink = useCallback<PromptMentionLinkResolver>(
    (resource) => {
      if (resource.kind === "thread") {
        const targetProject = resource.projectId ?? projectId;
        return targetProject
          ? () =>
              navigateInPane({
                projectId: targetProject,
                threadId: resource.threadId,
              })
          : null;
      }
      if (resource.kind === "project") {
        return () => navigate(getProjectComposeRoutePath(resource.projectId));
      }
      if (resource.kind !== "path" || resource.entryKind !== "file") return null;
      if (resource.source === "thread-storage") {
        return () => openStorageFile({ lineRange: null, path: resource.path });
      }
      if (!thread?.environmentId) return null;
      return () =>
        openWorkspaceFile({
          lineRange: null,
          path: resource.path,
          source: { kind: "working-tree" },
          statusLabel: null,
        });
    },
    [
      navigate,
      navigateInPane,
      openStorageFile,
      openWorkspaceFile,
      projectId,
      thread?.environmentId,
    ],
  );

  const hostId = environment?.hostId;
  const openTimelineLink = useCallback<ThreadTimelineLinkHandler>(
    ({ href }) => {
      // A Cloud thread's localhost is its sandbox, which this computer can't share.
      if (!isPhoneRelay() || isCloudThread || !isLocalOnlyUrl(href) || isCloudPreviewUrl(href)) return openUrlByPreference(href);
      void openServerLink(href, hostId);
      return true;
    },
    [hostId, isCloudThread, openUrlByPreference],
  );

  const resolveTitleAction = useCallback<TimelineTitleActionResolver>(
    (action) => {
      switch (action.kind) {
        case "open-file-diff":
          return () => openSecondaryPanelDiffFile(action.path);
        case "open-file": {
          const path = readRowFilePath(
            action.path,
            action.cwd || timelineWorkspaceRootPath,
          );
          return path ? () => void openLocalFileLink({ lineRange: null, path }) : null;
        }
        case "open-plugin-side-chat":
          return () =>
            openTimelinePluginPanel({
              pluginId: SIDE_CHAT_PLUGIN_ID,
              actionId: SIDE_CHAT_PLUGIN_PANEL_ACTION_ID,
              params: { threadId: action.threadId, sourceThreadId: threadId },
            });
        default:
          return assertNever(action);
      }
    },
    [
      openLocalFileLink,
      openSecondaryPanelDiffFile,
      openTimelinePluginPanel,
      threadId,
      timelineWorkspaceRootPath,
    ],
  );

  const openFileInEditor = useMemo(
    () =>
      buildOpenInEditorHandler({
        rootPath: workspacePreviewRootPath,
        canOpenPreferredTarget: canOpenPreferredFileTarget,
        openInPreferredTarget: openPathInPreferredFileTarget,
      }),
    [
      canOpenPreferredFileTarget,
      openPathInPreferredFileTarget,
      workspacePreviewRootPath,
    ],
  );
  const openStorageFileInEditor = useMemo(
    () =>
      buildOpenInEditorHandler({
        rootPath: threadStorageRootPath,
        canOpenPreferredTarget: canOpenPreferredFileTarget,
        openInPreferredTarget: openPathInPreferredFileTarget,
      }),
    [
      canOpenPreferredFileTarget,
      openPathInPreferredFileTarget,
      threadStorageRootPath,
    ],
  );
  const openHostFileInEditor = useMemo<((path: string) => void) | undefined>(
    () =>
      isCloudThread || !canOpenPreferredFileTarget
        ? undefined
        : (path) => {
            void openPathInPreferredFileTarget({
              lineNumber: getFilePreviewLineRangeStart({
                lineRange: activeHostFileLineRange,
              }),
              path,
            });
          },
    [
      activeHostFileLineRange,
      canOpenPreferredFileTarget,
      isCloudThread,
      openPathInPreferredFileTarget,
    ],
  );

  const getLocalFileContextMenuItems = useCallback(
    (link: ThreadTimelineLocalFileLink): MarkdownLocalFileContextMenuItem[] => {
      const ext = getFileExtension(link.path);
      const openers = ext
        ? pluginFileOpeners.filter((o) => o.extensions.includes(ext))
        : [];
      const lineNumber = getFilePreviewLineRangeStart({
        lineRange: link.lineRange,
      });
      const items: MarkdownLocalFileContextMenuItem[] = [];

      if (fileOpenTargets.length > 0) {
        items.push({
          id: "open-in",
          label: "Open in",
          type: "submenu",
          items: fileOpenTargets.map((target) => ({
            id: `open-target:${target.id}`,
            label: `Open in ${target.label}`,
            onSelect: () => {
              void openPathInFileTarget({
                lineNumber,
                path: link.path,
                rememberTarget: false,
                targetId: target.id,
              });
            },
          })),
        });
      }
      if (openers.length > 0) {
        if (items.length > 0) {
          items.push({ id: "open-with-separator", type: "separator" });
        }
        items.push(
          {
            id: "builtin",
            label: "Open with built-in preview",
            onSelect: () => openLocalFileLink(link, { viewer: "builtin" }),
          },
          ...openers.map((opener) => ({
            id: `${opener.pluginId}:${opener.id}`,
            label: `Open with ${opener.title}`,
            onSelect: () =>
              openLocalFileLink(link, {
                viewer: { pluginId: opener.pluginId, openerId: opener.id },
              }),
          })),
        );
      }
      if (items.length > 0) {
        items.push({ id: "copy-separator", type: "separator" });
      }
      items.push(
        {
          id: "copy-path",
          label: "Copy file path",
          onSelect: () =>
            void copyToClipboardWithToast(link.path, {
              successMessage: "File path copied",
              errorMessage: "Failed to copy file path",
            }),
        },
        {
          id: "copy-name",
          label: "Copy file name",
          onSelect: () =>
            void copyToClipboardWithToast(getFileBasename(link.path), {
              successMessage: "File name copied",
              errorMessage: "Failed to copy file name",
            }),
        },
      );
      return items;
    },
    [fileOpenTargets, openLocalFileLink, openPathInFileTarget, pluginFileOpeners],
  );

  const browserHostId = environment?.hostId ?? null;
  const openInBrowser =
    !isCloudThread && browserHostId
      ? (path: string) => void openHostFileInBrowser(browserHostId, path)
      : undefined;
  const revealInFinder =
    !isCloudThread && canRevealInFinder
      ? (path: string) => void revealPathInFinder({ lineNumber: null, path })
      : undefined;

  return {
    autoOpenImage,
    getLocalFileContextMenuItems,
    openFileInEditor,
    openHostFileInEditor,
    openInBrowser,
    openLiveFilePreview,
    openLocalFileLink,
    openStorageFileInEditor,
    openTimelineLink,
    resolveMentionLink,
    resolveTitleAction,
    revealInFinder,
  };
}
