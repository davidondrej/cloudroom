// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom/plugin-sdk/testing/app";

const SAMPLE_PROJECT = {
  id: "01J00000000000000000000001",
  name: "Cloudroom",
  prefix: "CR",
  nextTaskNumber: 2,
  color: "blue",
  folderId: null,
  linkedRoomProjectId: "proj_1",
  createdAt: "2026-11-27T10:00:00.000Z",
};

const SAMPLE_TASK = {
  id: "01J00000000000000000000002",
  projectId: SAMPLE_PROJECT.id,
  number: 1,
  key: "CR-1",
  title: "Rewrite Tasks cleanly",
  description: "No BB code remaining.",
  status: "in_progress" as const,
  priority: "high" as const,
  dueDate: "2026-12-01",
  parentTaskId: null,
  position: 1024,
  createdAt: "2026-11-27T10:00:00.000Z",
  updatedAt: "2026-11-27T10:00:00.000Z",
  labelIds: [],
};

const rpcMocks = {
  listFolders: () => ({ folders: [] }),
  listProjects: () => ({ projects: [SAMPLE_PROJECT] }),
  listPresets: () => ({ presets: [] }),
  listLabels: () => ({ labels: [] }),
  listTasks: () => ({ tasks: [SAMPLE_TASK], nextCursor: null }),
  getTaskByKey: (input: unknown) => {
    const key = (input as { taskKey?: string })?.taskKey;
    return { task: key === "CR-1" ? SAMPLE_TASK : null };
  },
  getTaskMetadata: () => ({ metadata: [{ taskId: SAMPLE_TASK.id, activeThreads: [], attachmentCount: 0 }] }),
  sidebarOpenTaskCount: () => ({ openTaskCount: 7 }),
  sidebarSummary: () => ({ projects: [{ projectId: SAMPLE_PROJECT.id, taskCount: 1, activeAgentCount: 0 }] }),
};

const loadedApp = await loadPluginApp(() => import("../app"));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("tasks plugin UI", () => {
  it("renders TaskDirectiveCard and opens side panel on click", async () => {
    const directive = loadedApp.messageDirectives.find((d) => d.id === "task")!;
    const rendered = renderSlot(
      directive,
      {
        attributes: { key: "CR-1" },
        source: '::task{key="CR-1"}',
        message: { id: "m1", threadId: "thr_1", turnId: null, projectId: "proj_1" },
        openWorkspaceFile: null,
      },
      { rpc: rpcMocks },
    );

    await waitFor(() => expect(screen.getByText("Rewrite Tasks cleanly")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /CR-1 — Rewrite Tasks cleanly/ }));
    expect(rendered.navigateCalls.length).toBeGreaterThan(0);
  });

  it("renders TasksAppShell with project list, board pagination/subtasks, legacy prefs, and token-authenticated uploads", async () => {
    window.localStorage.setItem(
      "bb-tasks:view-preferences",
      JSON.stringify({ version: 1, lastUsed: "board", projects: { [SAMPLE_PROJECT.id]: "board" } }),
    );
    const doneSubtask = {
      ...SAMPLE_TASK,
      id: "01J00000000000000000000003",
      number: 2,
      key: "CR-2",
      title: "Completed subtask",
      status: "done" as const,
      parentTaskId: SAMPLE_TASK.id,
    };
    const panel = loadedApp.navPanels.find((p) => p.id === "tasks")!;
    renderSlot(panel, { subPath: SAMPLE_PROJECT.id }, {
      rpc: {
        ...rpcMocks,
        listTasks: (input: unknown) => {
          const cursor = (input as { cursor?: string })?.cursor;
          if (!cursor) return { tasks: [SAMPLE_TASK], nextCursor: "page2" };
          return { tasks: [doneSubtask], nextCursor: null };
        },
        getTaskMetadata: () => ({ metadata: [] }),
      },
    });
    // Board mode loaded from legacy bb-tasks:view-preferences, follows nextCursor, and includes done subtasks
    await waitFor(() => expect(screen.getByText("Completed subtask")).toBeTruthy());
    // The root card plus the parent title on the subtask card.
    expect(screen.getAllByText("Rewrite Tasks cleanly")).toHaveLength(2);
    expect(screen.getByText("1/1")).toBeTruthy();

    // Verify detail view upload sends x-room-plugin-token from /api/v1/plugins/tasks/token
    cleanup();
    const calls: Array<{ url: string; headers?: Record<string, string> }> = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, headers: init?.headers as Record<string, string> | undefined });
      if (url.endsWith("/token")) {
        return new Response(JSON.stringify({ token: "tok_secret_123" }), { status: 200 });
      }
      return new Response(JSON.stringify({ attachmentId: "01J00000000000000000000099", url: "/dl" }), { status: 201 });
    });

    const detailPanel = loadedApp.threadPanelActions.find((a) => a.id === "task")!;
    const { container } = renderSlot(
      detailPanel,
      { threadId: "thr_1", params: { taskKey: "CR-1" } },
      {
        rpc: {
          ...rpcMocks,
          listComments: () => ({ comments: [] }),
          listAttachments: () => ({ attachments: [] }),
          listTaskThreads: () => ({ taskThreads: [] }),
          listTaskPullRequests: () => ({ pullRequests: [], unavailableThreadIds: [] }),
        },
      },
    );
    await waitFor(() => expect(screen.getByDisplayValue("Rewrite Tasks cleanly")).toBeTruthy());
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(fileInput, { target: { files: [new File(["hello"], "note.txt", { type: "text/plain" })] } });
    await waitFor(() => expect(calls.some((c) => c.url.includes("/attachments/upload"))).toBe(true));
    const uploadCall = calls.find((c) => c.url.includes("/attachments/upload"))!;
    expect(uploadCall.headers?.["x-room-plugin-token"]).toBe("tok_secret_123");
    fetchSpy.mockRestore();
  });
});
