// @vitest-environment jsdom

import type { ComponentProps, ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHostFilePreviewFixedPanelTab,
  createNewTabFixedPanelTab,
  createTerminalFixedPanelTab,
  createWorkspaceFilePreviewFixedPanelTab,
} from "@/components/right-panel/store/tab-model";
import {
  NewTabActions,
  type NewTabActionsProps,
} from "@/components/right-panel/tabs/new-tab";
import { buildFileOpenerPanelTab } from "@/components/plugin/file-opener-tabs";
import { MarkdownPreview } from "@/components/ui/markdown-preview";
import type { MarkdownLinkRouting } from "@/components/ui/markdown-link-routing";
import { RootComposePanelTabContent } from "./RootComposePanelTabContent";

const previewLinkRouting = vi.hoisted(
  () => new Map<string, MarkdownLinkRouting | undefined>(),
);
const openPathInDirectoryTarget = vi.hoisted(() => vi.fn(async () => true));

interface PreviewProbeProps {
  activePath: string;
  environmentId?: string | null;
  onOpenInBrowser?: unknown;
}
const PreviewProbe = ({
  activePath,
  environmentId,
  onOpenInBrowser,
}: PreviewProbeProps) => (
  <div
    data-testid={`workspace-${activePath}`}
    data-browser={onOpenInBrowser === undefined ? "no" : "yes"}
    data-environment-id={environmentId}
  />
);

vi.mock("@/components/right-panel/shell/lazy-chunks", () => ({
  LazyFilePreview: () => null,
  LazyHostFilePreviewTabContent: (props: PreviewProbeProps) =>
    PreviewProbe(props),
  LazyNewTabPage: (props: NewTabActionsProps) => <NewTabActions {...props} />,
  LazyProjectFilePreviewTabContent: ({
    activePath,
    environmentId,
    hostId,
    markdownLinkRouting,
    projectId,
  }: {
    activePath: string;
    environmentId: string | null;
    hostId: string | null;
    markdownLinkRouting?: MarkdownLinkRouting;
    projectId: string;
  }) => {
    previewLinkRouting.set(activePath, markdownLinkRouting);
    return (
      <div
        data-testid={`project-${activePath}`}
        data-environment-id={environmentId}
        data-host-id={hostId}
        data-project-id={projectId}
      />
    );
  },
  LazyThreadStorageFilePreviewTabContent: () => null,
  LazyThreadTerminalPanel: ({ terminalId }: { terminalId?: string }) => (
    <div data-testid={`terminal-${terminalId ?? "missing"}`} />
  ),
  LazyWorkspaceFilePreviewTabContent: (props: PreviewProbeProps) =>
    PreviewProbe(props),
}));

vi.mock("@/components/plugin/PluginPanelActions", () => ({
  PluginPanelTabContent: ({
    fileOpenerOriginal,
  }: {
    fileOpenerOriginal?: ReactNode;
  }) => fileOpenerOriginal ?? null,
}));

vi.mock("@/hooks/queries/environment-queries", () => ({
  useEnvironment: (environmentId: string | null) => ({
    data:
      environmentId === null
        ? undefined
        : {
            hostId: `host-${environmentId}`,
            path: `/workspace/${environmentId}`,
          },
  }),
}));

vi.mock("@/components/right-panel/tabs/thread-storage", () => ({
  useThreadStorageViewer: () => ({ threadStorageRootPath: null }),
}));

vi.mock("@/hooks/useHostDaemon", () => ({
  useHostDaemon: () => ({ isLocalDaemonHost: () => true }),
}));

vi.mock("@/hooks/useLocalOpenTargets", () => ({
  useLocalOpenTargets: () => ({
    canOpenPreferredFileTarget: false,
    directoryOpenTargets: [{ id: "file-manager", kind: "file-manager" }],
    openPathInDirectoryTarget,
    openPathInPreferredFileTarget: vi.fn(),
  }),
}));

vi.mock("@/components/commands/AppCommandProvider", () => ({
  useAppCommandHandler: () => undefined,
  useAppCommandShortcut: () => null,
  useIsAppCommandModifierHeld: () => false,
}));

type PanelContentProps = ComponentProps<typeof RootComposePanelTabContent>;

const noop = () => {};
const baseProps = {
  activeTabId: null,
  canCreateTerminal: true,
  currentProjectId: "project-current",
  isPanelOpen: true,
  isPanelPersistedOpen: true,
  isProjectless: false,
  onActivateTab: noop,
  onAutoFocusNewTabHandled: noop,
  onAutoFocusTerminalHandled: noop,
  onOpenBrowser: noop,
  onOpenFileTab: noop,
  onOpenPanelLink: () => false,
  onSelectFileSearchResult: noop,
  onSelectionAddToChat: noop,
  onStartTerminal: noop,
  primaryHostId: "host-primary",
  pluginActions: [],
  projectSources: [],
  projects: [],
  rootPanelEnvironmentId: "env-current",
  rootPanelThreadId: "thread-current",
  rootProjectHostId: "host-current",
  shouldAutoFocusNewTab: false,
  shouldAutoFocusTerminal: false,
  terminalTarget: {
    kind: "environment",
    environmentId: "env-current",
  },
} satisfies Omit<PanelContentProps, "pane" | "tab">;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  previewLinkRouting.clear();
});

describe("RootComposePanelTabContent", () => {
  it("opens the desktop browser from New tab before a thread exists", () => {
    vi.stubGlobal("roomDesktop", { browser: {} });
    const tab = createNewTabFixedPanelTab();
    const onOpenBrowser = vi.fn();
    const onActivateTab = vi.fn();
    render(
      <RootComposePanelTabContent
        {...baseProps}
        activeTabId={tab.id}
        onActivateTab={onActivateTab}
        onOpenBrowser={onOpenBrowser}
        pane={{ isFocused: true, onFocusPane: noop }}
        rootPanelEnvironmentId={null}
        rootPanelThreadId={null}
        tab={tab}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Open browser" }));
    expect(onActivateTab).toHaveBeenCalledWith(tab.id);
    expect(onOpenBrowser).toHaveBeenCalledOnce();
  });

  it("renders each visible split pane from its own file tab model", () => {
    const firstTab = createWorkspaceFilePreviewFixedPanelTab({
      environmentId: "env-first",
      projectId: "project-current",
      tab: {
        lineRange: null,
        path: "src/first.ts",
        source: { kind: "working-tree" },
        statusLabel: null,
      },
    });
    const secondTab = createWorkspaceFilePreviewFixedPanelTab({
      environmentId: "env-second",
      projectId: "project-current",
      tab: {
        lineRange: null,
        path: "src/second.ts",
        source: { kind: "working-tree" },
        statusLabel: null,
      },
    });

    render(
      <>
        <RootComposePanelTabContent
          {...baseProps}
          pane={{ isFocused: false, onFocusPane: noop }}
          tab={firstTab}
        />
        <RootComposePanelTabContent
          {...baseProps}
          activeTabId={secondTab.id}
          pane={{ isFocused: true, onFocusPane: noop }}
          tab={secondTab}
        />
      </>,
    );

    expect(
      screen
        .getByTestId("workspace-src/first.ts")
        .getAttribute("data-environment-id"),
    ).toBe("env-first");
    expect(
      screen
        .getByTestId("workspace-src/second.ts")
        .getAttribute("data-environment-id"),
    ).toBe("env-second");
  });

  // The HTML preview reads its thread's files; the browser lease opens environment-based paths (#4686).
  it("offers the browser only when the preview's thread and environment come from one source", () => {
    const workspaceTab = (environmentId: string) =>
      createWorkspaceFilePreviewFixedPanelTab({
        environmentId,
        projectId: "project-current",
        tab: {
          lineRange: null,
          path: `${environmentId}/index.html`,
          source: { kind: "working-tree" },
          statusLabel: null,
        },
      });
    const hostTab = (threadId: string, environmentId: string | null) =>
      createHostFilePreviewFixedPanelTab({
        environmentId,
        threadId,
        tab: { lineRange: null, path: `/files/${threadId}/${environmentId}` },
      });
    const pane = { isFocused: true, onFocusPane: noop };
    for (const tab of [
      workspaceTab("env-current"),
      workspaceTab("env-first"),
      hostTab("thread-first", "env-first"),
      hostTab("thread-first", null),
    ]) {
      render(
        <RootComposePanelTabContent {...baseProps} pane={pane} tab={tab} />,
      );
    }

    const offered = (path: string) =>
      screen.getByTestId(`workspace-${path}`).getAttribute("data-browser");
    expect(offered("env-current/index.html")).toBe("yes");
    // A tab kept from another checkout would show thread-current's file but open its own.
    expect(offered("env-first/index.html")).toBe("no");
    expect(offered("/files/thread-first/env-first")).toBe("yes");
    expect(offered("/files/thread-first/null")).toBe("no");
  });

  it("binds each split terminal body to its own terminal id", () => {
    const firstTab = createTerminalFixedPanelTab({ terminalId: "term-first" });
    const secondTab = createTerminalFixedPanelTab({
      terminalId: "term-second",
    });

    render(
      <>
        <RootComposePanelTabContent
          {...baseProps}
          pane={{ isFocused: false, onFocusPane: noop }}
          tab={firstTab}
        />
        <RootComposePanelTabContent
          {...baseProps}
          activeTabId={secondTab.id}
          pane={{ isFocused: true, onFocusPane: noop }}
          tab={secondTab}
        />
      </>,
    );

    expect(screen.getByTestId("terminal-term-first")).toBeTruthy();
    expect(screen.getByTestId("terminal-term-second")).toBeTruthy();
  });

  it("keeps a persisted plugin opener route after compose context changes", () => {
    const tab = buildFileOpenerPanelTab(
      { id: "markdown", pluginId: "docs" },
      {
        path: "persisted/readme.md",
        source: {
          kind: "workspace",
          environmentId: null,
          experimental_hostId: "host-opened",
          projectId: "project-opened",
          threadId: null,
        },
      },
      {
        environmentId: null,
        kind: "workspace-file-preview",
        projectId: "project-stale",
        tab: {
          lineRange: null,
          path: "stale/readme.md",
          source: { kind: "working-tree" },
          statusLabel: null,
        },
        threadId: null,
      },
    );

    render(
      <RootComposePanelTabContent
        {...baseProps}
        pane={{ isFocused: true, onFocusPane: noop }}
        tab={tab}
      />,
    );

    const preview = screen.getByTestId("project-persisted/readme.md");
    expect(preview.getAttribute("data-environment-id")).toBeNull();
    expect(preview.getAttribute("data-host-id")).toBe("host-opened");
    expect(preview.getAttribute("data-project-id")).toBe("project-opened");
  });
  it("opens in-project source links from a project preview at their line (#3196)", () => {
    const onOpenFileTab = vi.fn();
    const projectTab = (projectId: string) =>
      createWorkspaceFilePreviewFixedPanelTab({
        environmentId: null,
        projectId,
        tab: {
          lineRange: null,
          path: `docs/${projectId}.md`,
          source: { kind: "working-tree" },
          statusLabel: null,
        },
      });
    const pane = { isFocused: true, onFocusPane: noop };
    render(
      <RootComposePanelTabContent
        {...baseProps}
        onOpenFileTab={onOpenFileTab}
        pane={pane}
        tab={projectTab("project-current")}
      />,
    );
    // New tabs open in the selected project, so another project's preview routes nothing.
    render(
      <RootComposePanelTabContent
        {...baseProps}
        onOpenFileTab={onOpenFileTab}
        pane={pane}
        projects={[
          {
            id: "project-other",
            sources: [
              {
                hostId: "host-current",
                path: "/repos/other",
                type: "local_path",
              },
            ],
          } as unknown as (typeof baseProps.projects)[number],
        ]}
        rootPanelEnvironmentId={null}
        tab={projectTab("project-other")}
      />,
    );
    render(
      <>
        <MarkdownPreview
          content="[abs](/workspace/env-current/app/address.rb:446) [rel](../app/address.rb:12) [out](/etc/app.rb:1) [folder](/workspace/env-current/app/)"
          linkRouting={previewLinkRouting.get("docs/project-current.md")}
        />
        <MarkdownPreview
          content="[other](/repos/other/app/address.rb:446)"
          linkRouting={previewLinkRouting.get("docs/project-other.md")}
        />
      </>,
    );

    for (const [name, line] of [
      ["abs", 446],
      ["rel", 12],
    ] as const) {
      expect(fireEvent.click(screen.getByRole("link", { name }))).toBe(false);
      expect(onOpenFileTab).toHaveBeenLastCalledWith({
        environmentId: "env-current",
        kind: "workspace-file-preview",
        tab: {
          lineRange: { endLineNumber: line, startLineNumber: line },
          path: "app/address.rb",
          source: { kind: "working-tree" },
          statusLabel: null,
        },
      });
    }
    for (const name of ["out", "other", "folder"]) {
      expect(fireEvent.click(screen.getByRole("link", { name }))).toBe(false);
    }
    expect(onOpenFileTab).toHaveBeenCalledTimes(2);
    // Folders open in the file manager, whose target id differs by platform.
    expect(openPathInDirectoryTarget).toHaveBeenCalledWith({
      lineNumber: null,
      path: "/workspace/env-current/app",
      rememberTarget: false,
      targetId: "file-manager",
    });
    expect(
      previewLinkRouting.get("docs/project-other.md")?.localFile,
    ).toBeUndefined();
    expect(
      screen.getByRole("link", { name: "other" }).getAttribute("href"),
    ).toBe("/repos/other/app/address.rb:446");
  });
});
