import { useContext, useMemo, useState } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import {
  buildDirectMediaFilePreview,
  getMediaFilePreviewType,
  type EnvironmentFilePreviewSource,
  type FilePreview,
  type FilePreviewLineRange,
} from "@cloudroom/client-core";
import {
  AgentFileEditContext,
  useAgentFileEdit,
} from "@/components/right-panel/tabs/agent-file-edit";
import { PluginFileMenuContext } from "@/components/right-panel/shell/file-bar";
import { SecondaryPanelFilePreview } from "@/components/right-panel/tabs/file-preview";
import { appendMediaRefreshParam } from "@/components/right-panel/tabs/file-preview-renderers";
import { useSaveTarget } from "@/components/right-panel/tabs/SaveFile";
import {
  buildMarkdownFileImageRouting,
  buildMarkdownLeaseImageRouting,
} from "@/components/ui/markdown-file-image-routing";
import type { MarkdownLinkRouting } from "@/components/ui/markdown-link-routing.js";
import {
  useEnvironment,
  useEnvironmentFilePreview,
} from "@/hooks/queries/environment-queries";
import { useHostFilePreview } from "@/hooks/queries/host-file-preview-query";
import { useProjectFilePreview } from "@/hooks/queries/project-queries";
import {
  useThread,
  useThreadHostFilePreview,
  useThreadStorageFilePreview,
} from "@/hooks/queries/thread-queries";
import { getAbsoluteDirname } from "@/lib/links/paths";
import { RoomHttpError } from "@/lib/net/sdk";
import {
  buildProjectFileContentUrl,
  buildRawFilesystemHtmlContentUrl,
  buildThreadHostFileContentUrl,
  buildThreadStorageRawContentUrl,
  buildThreadWorktreeRawContentUrl,
} from "@/lib/links/content-urls";

// The daemon's root check refuses a checkout symlink that points outside it (#3509).
function isReadRootEscapeError(error: unknown): boolean {
  return (
    error instanceof RoomHttpError &&
    error.status === 400 &&
    error.code === "invalid_path" &&
    error.message.endsWith("escapes read root")
  );
}

// A plain browser download of the route the preview reads, so a phone or another browser can save a Local file (#4074).
function downloadFrom(url: string, path: string): void {
  const link = document.createElement("a");
  link.href = url;
  link.download = path.split(/[\\/]/).at(-1) ?? "";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function toPreviewBinding(q: UseQueryResult<FilePreview>) {
  return {
    error: q.error,
    filePreview: q.data,
    isLoading: q.isLoading,
    isRefreshing: q.isFetching,
    onRefresh: () => void q.refetch(),
  };
}

// Direct images reuse the same URL even when a reply overwrites the file.
// Read the cached thread only, and defer reloads of a closed panel until it reopens.
function useThreadImage(
  preview: FilePreview | undefined,
  threadId: string | null | undefined,
  isPanelOpen: boolean,
) {
  const id = preview?.kind === "image" ? threadId : null;
  const repliedAt = useThread(id ?? "", { enabled: false }).data?.latestAttentionAt;
  const [version, setVersion] = useState(repliedAt);
  if (isPanelOpen && version !== repliedAt) setVersion(repliedAt);
  if (!id || !version || !preview) return preview;
  return { ...preview, url: appendMediaRefreshParam(preview.url, version, "reply") };
}

/** A plugin that shows the file reads it itself. */
function useNeedsContents(isPanelOpen: boolean): boolean {
  return useContext(PluginFileMenuContext) === null && isPanelOpen;
}

export function WorkspaceFilePreviewTabContent({
  activePath,
  copyPath = null,
  environmentId,
  hostFallbackPath = null,
  isPanelOpen,
  lineRange,
  markdownLinkRouting,
  onSelectionAddToChat,
  onOpenInEditor,
  onRevealInFinder,
  onOpenInBrowser,
  source,
  threadId,
}: {
  activePath: string;
  isPanelOpen: boolean;
  copyPath?: string | null;
  environmentId?: string | null;
  hostFallbackPath?: string | null;
  lineRange: FilePreviewLineRange | null;
  markdownLinkRouting?: MarkdownLinkRouting;
  onSelectionAddToChat?: (text: string) => void;
  onOpenInEditor?: (path: string) => void;
  onRevealInFinder?: (path: string) => void;
  onOpenInBrowser?: (path: string) => void;
  source: EnvironmentFilePreviewSource | null;
  threadId?: string | null;
}) {
  const needsContents = useNeedsContents(isPanelOpen);
  const workingTreeMedia =
    source?.kind === "working-tree" &&
    getMediaFilePreviewType(activePath) !== null;
  const envQuery = useEnvironment(environmentId ?? null, {
    enabled:
      environmentId != null &&
      (markdownLinkRouting?.localImage === undefined ||
        (!threadId && workingTreeMedia)),
    staleTime: 5_000,
  });
  const envRoot = envQuery.data?.path ?? null;
  const envProjectId = envQuery.data?.projectId;

  const mediaUrl = workingTreeMedia
    ? threadId
      ? buildThreadWorktreeRawContentUrl(threadId, activePath)
      : environmentId && envProjectId !== undefined
        ? buildProjectFileContentUrl(envProjectId, activePath, {
            environmentId,
          })
        : null
    : null;

  const directMedia = useMemo(
    () =>
      mediaUrl
        ? buildDirectMediaFilePreview({
            name: activePath.split("/").at(-1),
            path: activePath,
            url: mediaUrl,
          })
        : null,
    [activePath, mediaUrl],
  );

  const awaitingMediaUrl =
    workingTreeMedia &&
    !directMedia &&
    !threadId &&
    Boolean(environmentId) &&
    envQuery.isLoading;

  // The tab's own worktree, not the thread's current one: a kept tab can belong to another worktree.
  const downloadUrl =
    source?.kind === "working-tree" &&
    environmentId &&
    envProjectId !== undefined
      ? buildProjectFileContentUrl(envProjectId, activePath, { environmentId })
      : null;
  const saveTarget = useSaveTarget(
    source?.kind === "working-tree" ? threadId : null,
    copyPath,
  );
  const activeEdit = useAgentFileEdit(threadId, activePath);
  const fileQuery = useEnvironmentFilePreview(
    environmentId,
    activePath,
    source,
    {
      enabled: needsContents && !directMedia && !awaitingMediaUrl,
    },
  );

  const binding = directMedia
    ? {
        error: null,
        filePreview: directMedia,
        isLoading: false,
        isRefreshing: false,
        onRefresh: () => {},
      }
    : awaitingMediaUrl
      ? {
          error: null,
          filePreview: undefined,
          isLoading: true,
          isRefreshing: false,
          onRefresh: () => void envQuery.refetch(),
        }
      : toPreviewBinding(fileQuery);

  const routing = useMemo(() => {
    if (
      !source ||
      environmentId == null ||
      (!threadId && envProjectId === undefined)
    ) {
      return markdownLinkRouting;
    }
    return buildMarkdownFileImageRouting({
      path: activePath,
      rootPath: envRoot,
      threadId: threadId ?? null,
      linkRouting: markdownLinkRouting,
      resolveRelativeSrc: (rel) =>
        threadId && source.kind === "working-tree"
          ? buildThreadWorktreeRawContentUrl(threadId, rel)
          : envProjectId === undefined
            ? rel
            : buildProjectFileContentUrl(envProjectId, rel, { environmentId }),
    });
  }, [
    activePath,
    envProjectId,
    envRoot,
    environmentId,
    markdownLinkRouting,
    source,
    threadId,
  ]);

  const preview = useThreadImage(
    binding.filePreview,
    source?.kind === "working-tree" ? threadId : null,
    isPanelOpen,
  );

  // A Local thread reads the same path as a host file, like a link to its real path. Git refs stay jailed.
  if (
    hostFallbackPath !== null &&
    threadId &&
    source?.kind === "working-tree" &&
    isReadRootEscapeError(fileQuery.error)
  ) {
    return (
      <HostFilePreviewTabContent
        activePath={hostFallbackPath}
        copyPath={hostFallbackPath}
        environmentId={environmentId}
        isPanelOpen={isPanelOpen}
        lineRange={lineRange}
        markdownLinkRouting={markdownLinkRouting}
        onSelectionAddToChat={onSelectionAddToChat}
        onOpenInEditor={
          onOpenInEditor ? () => onOpenInEditor(activePath) : undefined
        }
        onRevealInFinder={onRevealInFinder}
        onOpenInBrowser={onOpenInBrowser}
        threadId={threadId}
      />
    );
  }

  return (
    <AgentFileEditContext.Provider value={activeEdit}>
      <SecondaryPanelFilePreview
        {...binding}
        filePreview={preview}
        activePath={activePath}
        copyPath={copyPath}
        htmlPreviewUrl={
          threadId && source?.kind === "working-tree"
            ? buildThreadWorktreeRawContentUrl(threadId, activePath)
            : null
        }
        lineRange={lineRange}
        markdownLinkRouting={routing}
        onSelectionAddToChat={onSelectionAddToChat}
        onOpenInEditor={onOpenInEditor}
        onRevealInFinder={onRevealInFinder}
        onOpenInBrowser={onOpenInBrowser}
        onDownload={
          downloadUrl ? () => downloadFrom(downloadUrl, activePath) : undefined
        }
        saveTarget={saveTarget}
      />
    </AgentFileEditContext.Provider>
  );
}

export function ProjectFilePreviewTabContent({
  activePath,
  copyPath = null,
  environmentId,
  hostId,
  isPanelOpen,
  lineRange,
  markdownLinkRouting,
  onSelectionAddToChat,
  onOpenInEditor,
  onRevealInFinder,
  projectId,
  rootPath = null,
  threadId = null,
}: {
  activePath: string;
  isPanelOpen: boolean;
  copyPath?: string | null;
  environmentId: string | null;
  hostId: string | null;
  lineRange: FilePreviewLineRange | null;
  markdownLinkRouting?: MarkdownLinkRouting;
  onSelectionAddToChat?: (text: string) => void;
  onOpenInEditor?: (path: string) => void;
  onRevealInFinder?: (path: string) => void;
  projectId: string;
  rootPath?: string | null;
  threadId?: string | null;
}) {
  const q = useProjectFilePreview(
    projectId,
    activePath,
    { environmentId, hostId },
    {
      enabled: useNeedsContents(isPanelOpen),
    },
  );
  const routing = useMemo(
    () =>
      buildMarkdownFileImageRouting({
        path: activePath,
        rootPath,
        threadId,
        linkRouting: markdownLinkRouting,
        resolveRelativeSrc: (rel) =>
          buildProjectFileContentUrl(
            projectId,
            rel,
            environmentId !== null
              ? { environmentId }
              : hostId !== null
                ? { hostId }
                : {},
          ),
      }),
    [
      activePath,
      environmentId,
      hostId,
      markdownLinkRouting,
      projectId,
      rootPath,
      threadId,
    ],
  );
  const preview = useThreadImage(q.data, threadId, isPanelOpen);
  return (
    <SecondaryPanelFilePreview
      {...toPreviewBinding(q)}
      filePreview={preview}
      activePath={activePath}
      copyPath={copyPath}
      lineRange={lineRange}
      markdownLinkRouting={routing}
      onSelectionAddToChat={onSelectionAddToChat}
      onOpenInEditor={onOpenInEditor}
      onRevealInFinder={onRevealInFinder}
    />
  );
}

export function HostFilePreviewTabContent({
  activePath,
  copyPath,
  environmentId,
  isPanelOpen,
  lineRange,
  markdownLinkRouting,
  onSelectionAddToChat,
  onOpenInEditor,
  onRevealInFinder,
  onOpenInBrowser,
  onDownload,
  threadId,
}: {
  activePath: string;
  isPanelOpen: boolean;
  copyPath: string;
  environmentId?: string | null;
  lineRange: FilePreviewLineRange | null;
  markdownLinkRouting?: MarkdownLinkRouting;
  onSelectionAddToChat?: (text: string) => void;
  onOpenInEditor?: (path: string) => void;
  onRevealInFinder?: (path: string) => void;
  onOpenInBrowser?: (path: string) => void;
  /** Defaults to a browser download of the file. */
  onDownload?: (path: string) => void;
  threadId: string;
}) {
  const q = useThreadHostFilePreview(threadId, environmentId, activePath, {
    enabled: useNeedsContents(isPanelOpen),
  });
  const saveTarget = useSaveTarget(threadId, activePath);
  const routing = useMemo(
    () =>
      buildMarkdownFileImageRouting({
        path: activePath,
        rootPath:
          markdownLinkRouting?.localFile?.relativeLinks?.rootPath ??
          getAbsoluteDirname({ path: activePath }),
        threadId,
        linkRouting: markdownLinkRouting,
        resolveRelativeSrc: (_rel, full) =>
          buildThreadHostFileContentUrl(threadId, full),
      }),
    [activePath, markdownLinkRouting, threadId],
  );
  const preview = useThreadImage(q.data, threadId, isPanelOpen);
  return (
    <SecondaryPanelFilePreview
      {...toPreviewBinding(q)}
      filePreview={preview}
      activePath={activePath}
      copyPath={copyPath}
      htmlPreviewUrl={buildRawFilesystemHtmlContentUrl(threadId, activePath)}
      lineRange={lineRange}
      markdownLinkRouting={routing}
      onSelectionAddToChat={onSelectionAddToChat}
      onOpenInEditor={onOpenInEditor}
      onRevealInFinder={onRevealInFinder}
      onOpenInBrowser={onOpenInBrowser}
      onDownload={
        onDownload ??
        (() =>
          downloadFrom(
            buildThreadHostFileContentUrl(threadId, activePath),
            activePath,
          ))
      }
      saveTarget={saveTarget}
    />
  );
}

export function HostScopedFilePreviewTabContent({
  activePath,
  hostId,
  isPanelOpen,
  lineRange,
  onOpenInEditor,
  onRevealInFinder,
}: {
  activePath: string;
  hostId: string;
  isPanelOpen: boolean;
  lineRange: FilePreviewLineRange | null;
  onOpenInEditor?: (path: string) => void;
  onRevealInFinder?: (path: string) => void;
}) {
  const q = useHostFilePreview(hostId, activePath, {
    enabled: useNeedsContents(isPanelOpen),
  });
  const leaseUrl = q.data?.url;
  const routing = useMemo(
    () =>
      buildMarkdownLeaseImageRouting({
        path: activePath,
        rootPath: getAbsoluteDirname({ path: activePath }),
        previewUrl: leaseUrl,
      }),
    [activePath, leaseUrl],
  );
  return (
    <SecondaryPanelFilePreview
      {...toPreviewBinding(q)}
      activePath={activePath}
      copyPath={activePath}
      htmlPreviewUrl={leaseUrl ?? null}
      lineRange={lineRange}
      markdownLinkRouting={routing}
      onOpenInEditor={onOpenInEditor}
      onRevealInFinder={onRevealInFinder}
    />
  );
}

export function ThreadStorageFilePreviewTabContent({
  activePath,
  copyPath = null,
  isPanelOpen,
  lineRange,
  markdownLinkRouting,
  onSelectionAddToChat,
  onOpenInEditor,
  onRevealInFinder,
  onOpenInBrowser,
  threadId,
}: {
  activePath: string;
  isPanelOpen: boolean;
  copyPath?: string | null;
  lineRange: FilePreviewLineRange | null;
  markdownLinkRouting?: MarkdownLinkRouting;
  onSelectionAddToChat?: (text: string) => void;
  onOpenInEditor?: (path: string) => void;
  onRevealInFinder?: (path: string) => void;
  onOpenInBrowser?: (path: string) => void;
  threadId: string;
}) {
  const q = useThreadStorageFilePreview(threadId, activePath, {
    enabled: useNeedsContents(isPanelOpen),
  });
  const saveTarget = useSaveTarget(threadId, copyPath);
  const rawUrl = buildThreadStorageRawContentUrl(threadId, activePath);
  const routing = useMemo(
    () =>
      buildMarkdownFileImageRouting({
        path: activePath,
        rootPath: null,
        threadId,
        linkRouting: markdownLinkRouting,
        resolveRelativeSrc: (rel) =>
          buildThreadStorageRawContentUrl(threadId, rel),
      }),
    [activePath, markdownLinkRouting, threadId],
  );
  const preview = useThreadImage(q.data, threadId, isPanelOpen);
  return (
    <SecondaryPanelFilePreview
      {...toPreviewBinding(q)}
      filePreview={preview}
      activePath={activePath}
      copyPath={copyPath}
      htmlPreviewUrl={rawUrl}
      lineRange={lineRange}
      markdownLinkRouting={routing}
      onSelectionAddToChat={onSelectionAddToChat}
      onOpenInEditor={onOpenInEditor}
      onRevealInFinder={onRevealInFinder}
      onOpenInBrowser={onOpenInBrowser}
      onDownload={() => downloadFrom(rawUrl, activePath)}
      saveTarget={saveTarget}
    />
  );
}
