// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  HostFilePreviewTabContent,
  HostScopedFilePreviewTabContent,
  ProjectFilePreviewTabContent,
  ThreadStorageFilePreviewTabContent,
  WorkspaceFilePreviewTabContent,
} from "@/components/right-panel/shell/file-preview-tabs";
import {
  FileBarProvider,
  FileBarSlot,
} from "@/components/right-panel/shell/file-bar";
import { TooltipProvider } from "@cloudroom/shared-ui/tooltip";
import { RoomHttpError } from "@/lib/net/sdk";
import type { FilePreview } from "@cloudroom/client-core";

function markdownPreview(path: string, url = `/content/${path}`): FilePreview {
  return {
    kind: "text",
    content: [
      "![absolute](/workspace/generated.png)",
      "![relative](images/chart.png)",
      "![escape](../../outside.png)",
    ].join("\n\n"),
    mimeType: "text/markdown",
    name: path.split("/").at(-1),
    path,
    url,
  };
}

function previewQuery(path: string, url?: string) {
  return {
    data: markdownPreview(path, url),
    error: null,
    isFetching: false,
    isLoading: false,
    refetch: vi.fn(),
  };
}

vi.mock("@/hooks/queries/environment-queries", () => ({
  useEnvironment: () => ({
    data: { path: "/workspace", projectId: "proj_preview" },
  }),
  useEnvironmentDiffFiles: vi.fn(),
  useEnvironmentFilePreview: (_environmentId: string, path: string) =>
    path.startsWith("linked/")
      ? {
          ...previewQuery(path),
          data: undefined,
          error: new RoomHttpError({
            body: null,
            code: "invalid_path",
            message: `Path "/workspace/${path}" escapes read root`,
            status: 400,
          }),
        }
      : previewQuery(path),
}));

vi.mock("@/hooks/queries/project-queries", () => ({
  useProjectFilePreview: (_projectId: string, path: string) =>
    previewQuery(path),
}));

vi.mock("@/hooks/queries/thread-queries", () => ({
  useThreadHostFilePreview: (
    _threadId: string,
    _environmentId: string,
    path: string,
  ) => previewQuery(path),
  useThreadStorageFilePreview: (_threadId: string, path: string) =>
    previewQuery(path),
  useThread: () => ({ data: undefined }),
  useThreadTimeline: () => ({ data: undefined }),
}));

// An account that can't store files: it keeps the plain download button.
vi.mock("@/hooks/queries/cloudroom-queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useStoringAccount: () => null,
}));

vi.mock("@/hooks/queries/system-queries", () => ({
  useSystemProviders: () => ({ data: undefined }),
}));

vi.mock("@/hooks/queries/host-file-preview-query", () => ({
  useHostFilePreview: (_hostId: string, path: string) =>
    previewQuery(path, "/api/v1/file-previews/lease_preview/readme.md"),
}));

afterEach(cleanup);

function imageSrc(name: string): string | null {
  return screen.getByRole("img", { name }).getAttribute("src");
}

describe("secondary-panel Markdown image routing", () => {
  it("routes workspace images when the preview caller supplies no routing", () => {
    render(
      <WorkspaceFilePreviewTabContent
        activePath="docs/readme.md"
        environmentId="env_preview"
        isPanelOpen
        lineRange={null}
        source={{ kind: "working-tree" }}
        threadId="thr_preview"
      />,
    );

    expect(imageSrc("absolute")).toBe(
      "/api/v1/threads/thr_preview/host-files/content?path=%2Fworkspace%2Fgenerated.png",
    );
    expect(imageSrc("relative")).toBe(
      "/api/v1/threads/thr_preview/worktree/files/docs/images/chart.png",
    );
    expect(imageSrc("escape")).toBe("../../outside.png");
  });

  it("reads a Local checkout symlink escaping the root as a host file, but never a Git ref", () => {
    const linked = (source: "working-tree" | "head") =>
      render(
        <WorkspaceFilePreviewTabContent
          activePath="linked/readme.md"
          environmentId="env_preview"
          hostFallbackPath="/workspace/linked/readme.md"
          isPanelOpen
          lineRange={null}
          source={{ kind: source }}
          threadId="thr_preview"
        />,
      );

    linked("working-tree");
    expect(imageSrc("relative")).toBe(
      "/api/v1/threads/thr_preview/host-files/content?path=%2Fworkspace%2Flinked%2Fimages%2Fchart.png",
    );
    cleanup();
    linked("head");
    expect(screen.queryByRole("img", { name: "relative" })).toBeNull();
    expect(screen.getByText(/escapes read root/)).toBeTruthy();
  });

  it("routes project images through the selected project source", () => {
    render(
      <ProjectFilePreviewTabContent
        activePath="docs/readme.md"
        environmentId={null}
        hostId="host_preview"
        isPanelOpen
        lineRange={null}
        projectId="proj_preview"
        rootPath="/workspace"
      />,
    );

    expect(imageSrc("absolute")).toContain(
      "/api/v1/projects/proj_preview/files/content?",
    );
    expect(imageSrc("absolute")).toContain("path=generated.png");
    expect(imageSrc("relative")).toContain("path=docs%2Fimages%2Fchart.png");
    expect(imageSrc("absolute")).toContain("hostId=host_preview");
    expect(imageSrc("escape")).toBe("../../outside.png");
  });

  it("routes thread host-file images through the host content endpoint", () => {
    render(
      <HostFilePreviewTabContent
        activePath="/workspace/docs/readme.md"
        copyPath="/workspace/docs/readme.md"
        environmentId="env_preview"
        isPanelOpen
        lineRange={null}
        threadId="thr_preview"
      />,
    );

    expect(imageSrc("absolute")).toBe(
      "/api/v1/threads/thr_preview/host-files/content?path=%2Fworkspace%2Fgenerated.png",
    );
    expect(imageSrc("relative")).toBe(
      "/api/v1/threads/thr_preview/host-files/content?path=%2Fworkspace%2Fdocs%2Fimages%2Fchart.png",
    );
    expect(imageSrc("escape")).toBe("../../outside.png");
  });

  it("confines host-scoped relative images to the preview lease root", () => {
    render(
      <HostScopedFilePreviewTabContent
        activePath="/workspace/docs/readme.md"
        hostId="host_preview"
        isPanelOpen
        lineRange={null}
      />,
    );

    expect(imageSrc("absolute")).toBe("/workspace/generated.png");
    expect(imageSrc("relative")).toBe(
      "/api/v1/file-previews/lease_preview/images/chart.png",
    );
    expect(imageSrc("escape")).toBe("../../outside.png");
  });

  it("routes thread-storage images when the preview caller supplies no routing", () => {
    render(
      <ThreadStorageFilePreviewTabContent
        activePath="docs/readme.md"
        isPanelOpen
        lineRange={null}
        threadId="thr_preview"
      />,
    );

    expect(imageSrc("absolute")).toBe(
      "/api/v1/threads/thr_preview/host-files/content?path=%2Fworkspace%2Fgenerated.png",
    );
    expect(imageSrc("relative")).toBe(
      "/api/v1/threads/thr_preview/thread-storage/files/docs/images/chart.png",
    );
    expect(imageSrc("escape")).toBe("../../outside.png");
  });
});

describe("Local file preview downloads (#4074)", () => {
  it("downloads each file from the route its preview reads, unless the caller passes its own", () => {
    const saved: string[] = [];
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        saved.push(`${this.getAttribute("href")} ${this.download}`);
      });
    onTestFinished(() => click.mockRestore());
    const save = () =>
      fireEvent.click(
        screen.getByRole("button", { name: "Save to Downloads" }),
      );
    // The button sits in the panel's top bar.
    const wrapper = ({ children }: { children: ReactNode }) => (
      <TooltipProvider>
        <FileBarProvider>
          <FileBarSlot />
          {children}
        </FileBarProvider>
      </TooltipProvider>
    );
    // A kept tab from another worktree than the thread's current one saves its own file.
    const workspace = (source: "working-tree" | "head") =>
      render(
        <WorkspaceFilePreviewTabContent
          activePath="docs/readme.md"
          environmentId="env_kept"
          isPanelOpen
          lineRange={null}
          source={{ kind: source }}
          threadId="thr_preview"
        />,
        { wrapper },
      );
    const host = (onDownload?: (path: string) => void) =>
      render(
        <HostFilePreviewTabContent
          activePath="/workspace/docs/readme.md"
          copyPath="/workspace/docs/readme.md"
          environmentId="env_preview"
          isPanelOpen
          lineRange={null}
          onDownload={onDownload}
          threadId="thr_preview"
        />,
        { wrapper },
      );

    workspace("working-tree");
    save();
    cleanup();
    host();
    save();
    cleanup();
    render(
      <ThreadStorageFilePreviewTabContent
        activePath="docs/readme.md"
        isPanelOpen
        lineRange={null}
        threadId="thr_preview"
      />,
      { wrapper },
    );
    save();
    expect(saved).toEqual([
      "/api/v1/projects/proj_preview/files/content?path=docs%2Freadme.md&environmentId=env_kept readme.md",
      "/api/v1/threads/thr_preview/host-files/content?path=%2Fworkspace%2Fdocs%2Freadme.md readme.md",
      "/api/v1/threads/thr_preview/thread-storage/files/docs/readme.md readme.md",
    ]);

    // A Git ref is not the working-tree file, and a Cloud thread keeps its own Save to Downloads.
    cleanup();
    workspace("head");
    expect(
      screen.queryByRole("button", { name: "Save to Downloads" }),
    ).toBeNull();
    cleanup();
    const cloudDownload = vi.fn();
    host(cloudDownload);
    save();
    expect(cloudDownload).toHaveBeenCalledWith("/workspace/docs/readme.md");
    expect(saved).toHaveLength(3);
  });
});
