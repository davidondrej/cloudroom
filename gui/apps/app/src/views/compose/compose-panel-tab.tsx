import { useMemo, type ReactNode } from "react";
import { getFilePreviewLineRangeStart } from "@cloudroom/client-core";
import { findLocalPathProjectSourceForHost } from "@cloudroom/domain";
import type { OpenInTargetContext } from "@cloudroom/host-daemon-contract";
import type { PluginFileOpenerSource } from "@cloudroom/plugin-sdk";
import { useAppCommandHandler } from "@/components/commands/AppCommandProvider";
import { createFileOpenerOriginalTab, parseFileOpenerParams, type FileOpenerOriginalTab } from "@/components/plugin/file-opener-tabs";
import { PluginPanelTabContent, type PluginPanelActionEntry } from "@/components/plugin/PluginPanelActions";
import {
  LazyFilePreview,
  LazyHostFilePreviewTabContent,
  LazyNewTabPage,
  LazyProjectFilePreviewTabContent,
  LazyThreadStorageFilePreviewTabContent,
  LazyThreadTerminalPanel,
  LazyWorkspaceFilePreviewTabContent,
} from "@/components/right-panel/shell/lazy-chunks";
import type { SecondaryPanelPaneRenderContext } from "@/components/right-panel/shell/panel-shell";
import type { PluginPanelFixedPanelTab, SecondaryFileFixedPanelTab } from "@/components/right-panel/store/tab-model";
import type { FileSearchSelection, OpenSecondaryPanelTabRequest } from "@/components/right-panel/store/use-panel-tabs";
import { useThreadStorageViewer } from "@/components/right-panel/tabs/thread-storage";
import type { MarkdownPreviewLinkHandler } from "@/components/ui/markdown-link";
import type { MarkdownPreviewLocalFileLink } from "@/components/ui/markdown-local-file-link";
import { buildMarkdownPreviewLinkRouting } from "@/components/ui/markdown-message-link-routing";
import { useEnvironment } from "@/hooks/queries/environment-queries";
import { openHostFileInBrowser } from "@/hooks/queries/host-file-preview-query";
import type { SidebarProject } from "@/hooks/queries/project-queries";
import { useHostDaemon } from "@/hooks/useHostDaemon";
import { useLocalOpenTargets } from "@/hooks/useLocalOpenTargets";
import { resolveThreadLocalFileLink } from "@/lib/links/file-links";
import { getAbsoluteDirname, resolveAbsoluteFilePath } from "@/lib/links/paths";
import { buildOpenInEditorHandler, resolveEnvironmentOpenContext } from "../thread-detail/threadWorkspaceOpenPath";

export const ROOT_COMPOSE_FIXED_PANEL_STATE_ID = "root-compose";

export type RootComposeTerminalTarget =
  | { kind: "environment"; environmentId: string }
  | { kind: "host_path"; cwd: string | null; hostId: string };

interface PanelTabContentProps {
  activeTabId: string | null;
  canCreateTerminal: boolean;
  currentProjectId: string;
  isPanelOpen: boolean;
  isPanelPersistedOpen: boolean;
  isProjectless: boolean;
  onActivateTab: (tabId: string) => void;
  onAutoFocusNewTabHandled: () => void;
  onAutoFocusTerminalHandled: () => void;
  onOpenBrowser: () => void;
  onOpenFileTab: (request: OpenSecondaryPanelTabRequest) => void;
  onOpenPanelLink: MarkdownPreviewLinkHandler;
  onSelectFileSearchResult: (selection: FileSearchSelection) => void;
  onSelectionAddToChat: (text: string) => void;
  onStartTerminal: () => void;
  pane: SecondaryPanelPaneRenderContext;
  primaryHostId: string | null;
  pluginActions: readonly PluginPanelActionEntry[];
  projectSources: SidebarProject["sources"];
  projects: readonly SidebarProject[] | undefined;
  rootPanelEnvironmentId: string | null;
  rootPanelThreadId: string | null;
  rootProjectHostId: string | null;
  shouldAutoFocusNewTab: boolean;
  shouldAutoFocusTerminal: boolean;
  tab: SecondaryFileFixedPanelTab;
  terminalTarget: RootComposeTerminalTarget | null;
}

export function resolveRootComposeProjectFileRouting({
  fileOpenerSource,
  selectedEnvironmentId,
  selectedHostId,
}: {
  fileOpenerSource: PluginFileOpenerSource | null;
  selectedEnvironmentId: string | null;
  selectedHostId: string | null;
}): { environmentId: string | null; hostId: string | null } {
  if (fileOpenerSource?.kind === "workspace" && fileOpenerSource.environmentId === null && fileOpenerSource.projectId !== null) {
    return { environmentId: null, hostId: fileOpenerSource.experimental_hostId ?? null };
  }
  return { environmentId: selectedEnvironmentId, hostId: selectedHostId };
}

function FilePreviewTab({
  panel,
  fileOpenerSource,
  isFocused,
  pluginPanelTab,
  tab,
}: {
  panel: PanelTabContentProps;
  fileOpenerSource: PluginFileOpenerSource | null;
  isFocused: boolean;
  pluginPanelTab?: PluginPanelFixedPanelTab;
  tab: FileOpenerOriginalTab;
}) {
  const isProjectTab = tab.kind === "workspace-file-preview" && tab.environmentId === null;
  const environmentId = fileOpenerSource ? fileOpenerSource.environmentId : (tab.environmentId ?? panel.rootPanelEnvironmentId);
  const { data: environment } = useEnvironment(environmentId, { enabled: environmentId !== null, staleTime: 5_000 });

  const imageThreadId = fileOpenerSource?.threadId ?? panel.rootPanelThreadId;
  const storageThreadId =
    tab.kind === "thread-storage-file-preview"
      ? (fileOpenerSource ? fileOpenerSource.threadId : (tab.threadId ?? panel.rootPanelThreadId))
      : null;
  const { threadStorageRootPath } = useThreadStorageViewer({ fileListEnabled: storageThreadId !== null, threadId: storageThreadId ?? undefined });

  const projectPreviewId = isProjectTab
    ? fileOpenerSource?.kind === "workspace"
      ? fileOpenerSource.projectId
      : (tab.projectId ?? panel.currentProjectId)
    : null;
  const routing = resolveRootComposeProjectFileRouting({
    fileOpenerSource,
    selectedEnvironmentId: panel.rootPanelEnvironmentId,
    selectedHostId: panel.rootProjectHostId,
  });
  const activeSources =
    projectPreviewId === null
      ? []
      : projectPreviewId === panel.currentProjectId
        ? panel.projectSources
        : (panel.projects?.find((p) => p.id === projectPreviewId)?.sources ?? []);
  const sourceHostId = routing.environmentId === null ? (routing.hostId ?? panel.primaryHostId) : null;
  const projectRootPath =
    projectPreviewId === null
      ? null
      : routing.environmentId !== null
        ? (environment?.path ?? null)
        : sourceHostId !== null
          ? (findLocalPathProjectSourceForHost(activeSources, sourceHostId)?.path ?? null)
          : null;
  const projectHostId = projectRootPath === null ? null : routing.environmentId !== null ? (environment?.hostId ?? null) : sourceHostId;

  const { isLocalDaemonHost } = useHostDaemon();
  const origin = window.location.origin;
  const hostOpenCtx: OpenInTargetContext | null = projectHostId
    ? isLocalDaemonHost(projectHostId)
      ? { kind: "local" }
      : { kind: "remote-ssh", serverOrigin: origin, hostId: projectHostId }
    : null;
  const openContext = isProjectTab
    ? hostOpenCtx
    : resolveEnvironmentOpenContext({
        environment,
        threadEnvironmentIsLocal: environment ? isLocalDaemonHost(environment.hostId) : false,
        serverOrigin: origin,
      });

  const {
    canOpenPreferredFileTarget,
    canRevealInFinder,
    directoryOpenTargets,
    openPathInDirectoryTarget,
    openPathInPreferredFileTarget,
    revealPathInFinder,
  } = useLocalOpenTargets({ enabled: openContext !== null, ...(openContext ? { openContext } : {}) });

  const onRevealInFinder = canRevealInFinder ? (path: string) => void revealPathInFinder({ lineNumber: null, path }) : undefined;

  // Browser preview requires thread and environment to come from the same source (#4686).
  const previewThreadId =
    tab.kind === "workspace-file-preview"
      ? imageThreadId
      : fileOpenerSource
        ? fileOpenerSource.threadId
        : (tab.threadId ?? panel.rootPanelThreadId);
  const ownSource = fileOpenerSource ?? (tab.kind === "workspace-file-preview" ? null : tab);
  const browserAllowed =
    previewThreadId !== null &&
    environmentId !== null &&
    Boolean(environment?.hostId) &&
    ((panel.rootPanelThreadId === previewThreadId && panel.rootPanelEnvironmentId === environmentId) ||
      (ownSource?.threadId === previewThreadId && ownSource?.environmentId === environmentId));
  const onOpenInBrowser = browserAllowed
    ? (path: string) => void openHostFileInBrowser(environment!.hostId, path)
    : undefined;

  const workspaceRoot = environment?.path ?? null;
  const relativeRoot =
    tab.kind === "workspace-file-preview"
      ? isProjectTab
        ? projectRootPath
        : workspaceRoot
      : tab.kind === "thread-storage-file-preview"
        ? threadStorageRootPath
        : null;

  const openRelative = useMemo(
    () => buildOpenInEditorHandler({ rootPath: relativeRoot, canOpenPreferredTarget: canOpenPreferredFileTarget, openInPreferredTarget: openPathInPreferredFileTarget }),
    [canOpenPreferredFileTarget, openPathInPreferredFileTarget, relativeRoot],
  );
  const hostLine = getFilePreviewLineRangeStart({ lineRange: tab.kind === "host-file-preview" ? tab.lineRange : null });
  const onOpenInEditor =
    tab.kind === "host-file-preview"
      ? canOpenPreferredFileTarget
        ? (path: string) => void openPathInPreferredFileTarget({ lineNumber: hostLine, path })
        : undefined
      : openRelative;

  useAppCommandHandler("workspace.openPreferred", () => {
    if (!isFocused || !onOpenInEditor) return false;
    onOpenInEditor(tab.path);
    return true;
  });

  // Route relative/in-project links only when preview matches the active compose context (#3196).
  const linkEnvId = tab.kind !== "workspace-file-preview" ? null : tab.environmentId !== null ? environmentId : routing.environmentId;
  const linkRoot =
    tab.kind === "workspace-file-preview" &&
    linkEnvId === null &&
    (panel.rootPanelEnvironmentId !== null || projectPreviewId !== panel.currentProjectId || routing.hostId !== panel.rootProjectHostId)
      ? null
      : relativeRoot;
  const absTabPath = resolveAbsoluteFilePath({ path: tab.path, rootPath: linkRoot });

  const { onOpenFileTab, onOpenPanelLink } = panel;
  const markdownLinkRouting = useMemo(
    () =>
      buildMarkdownPreviewLinkRouting({
        baseDir: absTabPath ? getAbsoluteDirname({ path: absTabPath }) : undefined,
        rootPath: linkRoot,
        onOpenLink: onOpenPanelLink,
        onOpenLocalFileLink: (link: MarkdownPreviewLocalFileLink) => {
          const isStorage = tab.kind === "thread-storage-file-preview";
          const res = resolveThreadLocalFileLink({
            hostFileLinksAvailable: false,
            link,
            threadStorageRootPath: isStorage ? linkRoot : null,
            workspaceRootPath: isStorage ? null : linkRoot,
          });
          if (res.kind === "reveal-folder") {
            const targetId = directoryOpenTargets.find((t) => t.kind === "file-manager")?.id ?? "file-manager";
            void openPathInDirectoryTarget({ lineNumber: null, path: res.path, rememberTarget: false, targetId });
            return true;
          }
          if (res.kind === "open-workspace-path") {
            onOpenFileTab({
              kind: "workspace-file-preview",
              ...(linkEnvId === null ? {} : { environmentId: linkEnvId }),
              tab: { lineRange: res.request.lineRange, path: res.request.relativePath, source: { kind: "working-tree" }, statusLabel: null },
            });
            return true;
          }
          if (res.kind === "open-thread-storage-path" && storageThreadId !== null) {
            onOpenFileTab({
              kind: "thread-storage-file-preview",
              threadId: storageThreadId,
              tab: { lineRange: res.request.lineRange, path: res.request.relativePath },
            });
            return true;
          }
          return false;
        },
      }),
    [absTabPath, directoryOpenTargets, linkEnvId, linkRoot, onOpenFileTab, onOpenPanelLink, openPathInDirectoryTarget, storageThreadId, tab.kind],
  );

  const shared = {
    activePath: tab.path,
    isPanelOpen: panel.isPanelOpen,
    lineRange: tab.lineRange,
    onOpenInEditor,
    onRevealInFinder,
    onSelectionAddToChat: panel.onSelectionAddToChat,
  };
  const loading = (copyPath: string | null) => (
    <LazyFilePreview path={tab.path} copyPath={copyPath} onOpenInEditor={onOpenInEditor} onRevealInFinder={onRevealInFinder} state={{ kind: "loading" }} />
  );

  let original: ReactNode;
  if (tab.kind === "workspace-file-preview") {
    const copyPath = resolveAbsoluteFilePath({ path: tab.path, rootPath: isProjectTab ? projectRootPath : workspaceRoot });
    original =
      tab.environmentId !== null ? (
        <LazyWorkspaceFilePreviewTabContent {...shared} copyPath={copyPath} environmentId={tab.environmentId} markdownLinkRouting={markdownLinkRouting} onOpenInBrowser={onOpenInBrowser} source={tab.source} statusLabel={tab.statusLabel} threadId={imageThreadId} />
      ) : projectPreviewId !== null ? (
        <LazyProjectFilePreviewTabContent {...shared} copyPath={copyPath} environmentId={routing.environmentId} hostId={routing.hostId} markdownLinkRouting={markdownLinkRouting} projectId={projectPreviewId} rootPath={projectRootPath} threadId={imageThreadId} />
      ) : (
        loading(copyPath)
      );
  } else if (tab.kind === "host-file-preview") {
    original =
      previewThreadId && environmentId ? (
        <LazyHostFilePreviewTabContent {...shared} copyPath={tab.path} environmentId={environmentId} onOpenInBrowser={onOpenInBrowser} threadId={previewThreadId} />
      ) : (
        loading(tab.path)
      );
  } else {
    const copyPath = resolveAbsoluteFilePath({ path: tab.path, rootPath: threadStorageRootPath });
    original = storageThreadId ? (
      <LazyThreadStorageFilePreviewTabContent {...shared} copyPath={copyPath} markdownLinkRouting={markdownLinkRouting} onOpenInBrowser={onOpenInBrowser} threadId={storageThreadId} />
    ) : (
      loading(copyPath)
    );
  }

  return pluginPanelTab ? (
    <PluginPanelTabContent tab={pluginPanelTab} context={{ kind: "new-thread", projectId: panel.isProjectless ? null : panel.currentProjectId }} fileOpenerOriginal={original} />
  ) : (
    original
  );
}

export function RootComposePanelTabContent(props: PanelTabContentProps) {
  const { tab, pane } = props;
  if (tab.kind === "browser") return null;

  if (tab.kind === "terminal") {
    return props.terminalTarget ? (
      <LazyThreadTerminalPanel
        autoFocus={pane.isFocused && tab.id === props.activeTabId && props.shouldAutoFocusTerminal}
        isPanelOpen={props.isPanelOpen}
        isPanelPersistedOpen={props.isPanelPersistedOpen}
        onAutoFocusHandled={props.onAutoFocusTerminalHandled}
        onOpenLink={props.onOpenPanelLink}
        onSelectionAddToChat={props.onSelectionAddToChat}
        panelStateId={ROOT_COMPOSE_FIXED_PANEL_STATE_ID}
        syncThreadId={null}
        target={props.terminalTarget}
        terminalId={tab.terminalId}
      />
    ) : null;
  }

  if (tab.kind === "new-tab") {
    return (
      <LazyNewTabPage
        autoFocus={pane.isFocused && tab.id === props.activeTabId && props.shouldAutoFocusNewTab}
        projectId={props.isProjectless ? undefined : props.currentProjectId}
        environmentId={props.rootPanelEnvironmentId}
        hostId={props.rootProjectHostId}
        currentThreadId={props.rootPanelThreadId ?? ""}
        recentItemsThreadId={ROOT_COMPOSE_FIXED_PANEL_STATE_ID}
        onAutoFocusHandled={props.onAutoFocusNewTabHandled}
        onSelect={(selection) => { props.onActivateTab(tab.id); props.onSelectFileSearchResult(selection); }}
        onOpenBrowser={() => { props.onActivateTab(tab.id); props.onOpenBrowser(); }}
        onStartTerminal={props.canCreateTerminal ? () => { props.onActivateTab(tab.id); props.onStartTerminal(); } : undefined}
        pluginActions={props.pluginActions}
        showFileSearch={!props.isProjectless}
      />
    );
  }

  if (tab.kind === "plugin-panel") {
    const openerTab = createFileOpenerOriginalTab(tab);
    if (!openerTab) {
      return <PluginPanelTabContent tab={tab} context={{ kind: "new-thread", projectId: props.isProjectless ? null : props.currentProjectId }} />;
    }
    return <FilePreviewTab panel={props} fileOpenerSource={parseFileOpenerParams(tab.paramsJson)?.source ?? null} isFocused={pane.isFocused} pluginPanelTab={tab} tab={openerTab} />;
  }

  return <FilePreviewTab panel={props} fileOpenerSource={null} isFocused={pane.isFocused} tab={tab} />;
}
