// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { HostPlatform } from "@cloudroom/domain";
import type { ThreadTimelineSurfaceProps } from "@/components/thread/timeline/ThreadTimelineSurface";

const scanState = vi.hoisted(() => ({
  thread: null as {
    originPluginId: string;
    executionTarget: "local" | "cloud";
    status: "starting" | "active" | "idle";
  } | null,
  workflowScan: null as Record<string, unknown> | null,
  primaryHostPlatform: null as HostPlatform | null | undefined,
}));

vi.mock("@/hooks/queries/thread-queries", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/hooks/queries/thread-queries")>();
  return {
    ...actual,
    useThread: (...args: Parameters<typeof actual.useThread>) =>
      scanState.thread !== null
        ? { data: scanState.thread }
        : actual.useThread(...args),
  };
});

vi.mock("@/hooks/queries/system-queries", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/hooks/queries/system-queries")>();
  return {
    ...actual,
    useSystemConfig: (
      options?: Parameters<typeof actual.useSystemConfig>[0],
    ) =>
      scanState.thread !== null
        ? {
            data:
              scanState.primaryHostPlatform === undefined
                ? undefined
                : { primaryHostPlatform: scanState.primaryHostPlatform },
          }
        : actual.useSystemConfig(options),
  };
});

vi.mock("@/lib/net/sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/net/sdk")>();
  return {
    ...actual,
    sdk: {
      ...actual.sdk,
      threads: {
        ...actual.sdk.threads,
        getPluginMetadata: async (
          ...args: Parameters<typeof actual.sdk.threads.getPluginMetadata>
        ) =>
          scanState.workflowScan !== null
            ? { workflowScan: scanState.workflowScan }
            : actual.sdk.threads.getPluginMetadata(...args),
      },
    },
  };
});

vi.mock("@/components/thread/timeline/ThreadTimelineSurface", () => ({
  ThreadTimelineSurface: (props: ThreadTimelineSurfaceProps) => (
    <div data-testid="timeline">
      <span data-testid="plugin-panel-opener">
        {props.onOpenPluginPanel === undefined ? "missing" : "available"}
      </span>
      <span data-testid="navigation-target">
        {props.timelineNavigationTargetRowId ?? "none"}
      </span>
    </div>
  ),
}));

vi.mock("@/components/thread/toc/ThreadTableOfContents", () => ({
  ThreadTableOfContents: ({
    onNavigateToRow,
  }: {
    onNavigateToRow?: (rowId: string) => void;
  }) => (
    <button type="button" onClick={() => onNavigateToRow?.("row-target")}>
      Jump to row
    </button>
  ),
}));

const { ThreadTimelinePane } = await import("./ThreadTimelinePane");
const { ScanProgress } =
  await import("@/components/thread/scan-progress/ScanProgress");

afterEach(() => {
  cleanup();
  scanState.thread = null;
  scanState.workflowScan = null;
  scanState.primaryHostPlatform = null;
});

it("forwards pane callbacks to the timeline and conversation outline", () => {
  render(
    <ThreadTimelinePane
      activeThinking={null}
      canSpawnChild={false}
      contextBoundarySeq={null}
      footer={null}
      hasOlderTimelineRows={false}
      isLoadingOlderTimelineRows={false}
      isStopping={false}
      isThreadTimelinePending={false}
      onLoadOlderRows={() => undefined}
      onOpenPluginPanel={() => true}
      projectId="proj_1"
      resolveMentionLink={() => null}
      showOngoingIndicator={false}
      stoppingAnchorAt={0}
      threadId="thr_1"
      threadRuntimeDisplayStatus="idle"
      timelineError={false}
      timelineRows={[]}
      unreadDividerAutoScroll={false}
      unreadDividerPlacement={null}
      workspaceRootPath={undefined}
    />,
  );

  expect(screen.getByTestId("plugin-panel-opener").textContent).toBe(
    "available",
  );
  expect(screen.getByTestId("navigation-target").textContent).toBe("none");
  fireEvent.click(screen.getByRole("button", { name: "Jump to row" }));
  expect(screen.getByTestId("navigation-target").textContent).toBe(
    "row-target",
  );
});

async function show(
  status: "active" | "idle",
  workflowScan: Record<string, unknown>,
  primaryHostPlatform?: HostPlatform | null,
) {
  cleanup();
  scanState.thread = {
    originPluginId: "automations",
    executionTarget: "local",
    status,
  };
  scanState.workflowScan = workflowScan;
  scanState.primaryHostPlatform = primaryHostPlatform;
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ScanProgress threadId="thr_scan" />
    </QueryClientProvider>,
  );
  await screen.findByText("Cyber scan");
}

it("shows repos-only Cyber scan progress copy off macOS and keeps macOS copy on darwin (#3758)", async () => {
  // Non-macOS waiting and done: saved `computerChecks: false` wins even if the viewer's host fallback is darwin.
  await show(
    "active",
    { stage: "finding", kind: "cyber", computerChecks: false },
    "darwin",
  );
  expect(screen.getByText(/checking your repos/)).toBeDefined();
  expect(screen.getByText("Checking your repos")).toBeDefined();
  expect(
    screen.getByText("Every repo active in the last 30 days"),
  ).toBeDefined();
  expect(screen.queryByText(/your computer/i)).toBeNull();

  await show(
    "idle",
    { stage: "patterns", kind: "cyber", chats: 0, computerChecks: false },
    "darwin",
  );
  expect(
    screen.getByText("checked · computer checks are Mac only"),
  ).toBeDefined();
  expect(screen.queryByText(/plus this computer/)).toBeNull();

  // Older metadata without `computerChecks` falls back to the host's platform.
  await show("idle", { stage: "patterns", kind: "cyber", chats: 0 }, "win32");
  expect(
    screen.getByText("checked · computer checks are Mac only"),
  ).toBeDefined();

  await show("idle", { stage: "patterns", kind: "cyber", chats: 2 }, "darwin");
  expect(screen.getByText("checked, plus this computer")).toBeDefined();

  // A saved Mac scan keeps the computer + repos copy.
  await show(
    "active",
    { stage: "finding", kind: "cyber", computerChecks: true },
    "win32",
  );
  expect(screen.getByText(/checking your computer and repos/)).toBeDefined();
  expect(screen.getByText("Checking your computer")).toBeDefined();
});

it("avoids claiming computer checks for legacy Cyber scans with an unknown host (#3758)", async () => {
  await show("active", { stage: "finding", kind: "cyber" });
  expect(screen.getByText(/checking your repos/)).toBeDefined();
  expect(screen.getByText("Checking your repos")).toBeDefined();

  await show("idle", { stage: "done", kind: "cyber", chats: 2 }, "unknown");
  expect(
    screen.getByText("checked · computer checks are Mac only"),
  ).toBeDefined();
});

it("keeps a finished scan's card Done during follow-up turns, live while the scan runs (#4220)", async () => {
  const scan = { kind: "cyber", chats: 6, readers: 6, readersDone: 3 };
  await show("active", { ...scan, stage: "patterns" }, "darwin");
  expect(screen.getByText(/writing your report/)).toBeDefined();
  expect(screen.getByText("50%")).toBeDefined();
  // The report is posted: a later turn in the thread isn't the scan.
  await show("active", { ...scan, stage: "done" }, "darwin");
  expect(screen.getByText("Done")).toBeDefined();
  expect(screen.queryByText(/writing your report/)).toBeNull();
});
