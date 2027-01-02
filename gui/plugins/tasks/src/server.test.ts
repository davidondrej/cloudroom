import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@cloudroom/plugin-sdk/testing";
import registerTasksPlugin, { TASKS_PLUGIN_VERSION } from "../server.js";

function setupHost(overrides: Record<string, unknown> = {}) {
  const sendMock = vi.fn(async () => ({ delivery: "sent", ok: true }));
  let spawnSeq = 0;
  const threadStore = new Map<string, { id: string; title: string; status: string; providerId: string; environmentId: string | null; deletedAt: number | null; originKind: string | null; originPluginId: string | null; visibility: string }>([
    [
      "thr_agent_1",
      {
        id: "thr_agent_1",
        title: "Worker 1",
        status: "idle",
        providerId: "claude-code",
        environmentId: "env_1",
        deletedAt: null,
        originKind: null,
        originPluginId: null,
        visibility: "visible",
      },
    ],
  ]);

  const { bb, harness } = createFakePluginHost({
    pluginId: "tasks",
    sdk: {
      system: {
        config: vi.fn(async () => ({ primaryHostId: "host_local" })),
      },
      hosts: {
        list: vi.fn(async () => [{ id: "host_local", name: "Local Mac" }]),
      },
      projects: {
        list: vi.fn(async () => [{ id: "proj_main", name: "Cloudroom" }]),
      },
      providers: {
        list: vi.fn(async () => [{ id: "claude-code", displayName: "Claude Code", logoUrl: null, icon: null, strings: {} }]),
      },
      environments: {
        get: vi.fn(async () => ({ id: "env_1", hostId: "host_local", path: "/tmp" })),
        pullRequest: vi.fn(async () => ({
          outcome: "available",
          pullRequest: {
            url: "https://github.com/org/repo/pull/42",
            number: 42,
            title: "Ship tasks",
            state: "open",
            updatedAt: "2026-11-27T12:00:00.000Z",
          },
        })),
      },
      threads: {
        get: vi.fn(async ({ threadId }: { threadId: string }) => {
          const t = threadStore.get(threadId);
          if (!t) {
            const err = Object.assign(new Error("not found"), { code: "thread_not_found" });
            throw err;
          }
          return t;
        }),
        spawn: vi.fn(async ({ title }: { title?: string }) => {
          const id = `thr_spawn_${++spawnSeq}`;
          const rec = {
            id,
            title: title ?? id,
            status: "starting",
            providerId: "claude-code",
            environmentId: "env_1",
            deletedAt: null,
            originKind: null,
            originPluginId: null,
            visibility: "visible",
          };
          threadStore.set(id, rec);
          return rec;
        }),
        send: sendMock,
        list: vi.fn(async () => [...threadStore.values()].map((t) => ({ ...t, updatedAt: Date.now() }))),
        search: vi.fn(async () => ({ active: { results: [] }, archived: { results: [] } })),
        defaultExecutionOptions: vi.fn(async () => ({ permissionMode: "full" })),
      },
      ...overrides,
    },
  });

  return { bb, harness, sendMock, threadStore };
}

describe("tasks plugin server", () => {
  it("manages folders, projects, labels, subtasks, board ordering, and cursor pagination", async () => {
    const { bb, harness } = setupHost();
    await registerTasksPlugin(bb);

    expect(await harness.callRpc("ping", null)).toEqual({ ok: true, version: TASKS_PLUGIN_VERSION });

    const { folder } = (await harness.callRpc("createFolder", { name: "Engineering" })) as { folder: { id: string } };
    const { project } = (await harness.callRpc("createProject", {
      name: "Core",
      prefix: "CORE",
      color: "blue",
      folderId: folder.id,
      linkedRoomProjectId: "proj_main",
    })) as { project: { id: string; prefix: string } };

    const { label } = (await harness.callRpc("createLabel", { projectId: project.id, name: "bug", color: "red" })) as {
      label: { id: string };
    };

    const t1 = (await harness.callRpc("createTask", {
      projectId: project.id,
      title: "First task",
      status: "todo",
      priority: "high",
      labelIds: [label.id],
    })) as { ok: true; task: { id: string; key: string } };
    expect(t1.ok).toBe(true);
    expect(t1.task.key).toBe("CORE-1");

    const t2 = (await harness.callRpc("createTask", {
      projectId: project.id,
      title: "Second task",
      status: "todo",
      priority: "urgent",
    })) as { ok: true; task: { id: string; key: string } };
    expect(t2.task.key).toBe("CORE-2");

    // One-level subtask allowed; two-level rejected
    const sub = (await harness.callRpc("createTask", {
      projectId: project.id,
      parentTaskId: t1.task.id,
      title: "Subtask",
    })) as { ok: true; task: { id: string } };
    expect(sub.ok).toBe(true);

    const tooDeep = (await harness.callRpc("createTask", {
      projectId: project.id,
      parentTaskId: sub.task.id,
      title: "Grandchild",
    })) as { ok: false; error: { code: string } };
    expect(tooDeep.ok).toBe(false);
    expect(tooDeep.error.code).toBe("subtask_depth_exceeded");

    // Reorder on board and verify priority/manual pagination + cursor staleness
    await harness.callRpc("boardMove", { taskId: t2.task.id, status: "todo", beforeTaskId: t1.task.id });
    const page1 = (await harness.callRpc("listTasks", { projectId: project.id, parentTaskId: null, limit: 1 })) as {
      tasks: Array<{ id: string }>;
      nextCursor: string | null;
    };
    expect(page1.tasks[0]?.id).toBe(t2.task.id);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = (await harness.callRpc("listTasks", {
      projectId: project.id,
      parentTaskId: null,
      limit: 1,
      cursor: page1.nextCursor!,
    })) as { tasks: Array<{ id: string }>; nextCursor: string | null };
    expect(page2.tasks[0]?.id).toBe(t1.task.id);
    expect(page2.nextCursor).toBeNull();

    // Mutating invalidates old cursor
    await harness.callRpc("updateTask", { taskId: t1.task.id, priority: "low" });
    await expect(
      harness.callRpc("listTasks", { projectId: project.id, parentTaskId: null, limit: 1, cursor: page1.nextCursor! }),
    ).rejects.toThrow(/stale/i);

    const openCount = (await harness.callRpc("sidebarOpenTaskCount", null)) as { openTaskCount: number };
    expect(openCount.openTaskCount).toBe(3);
  });

  it("handles HTTP attachment upload, download, description-reference protection, and deletion", async () => {
    const { bb, harness } = setupHost();
    await registerTasksPlugin(bb);

    const { project } = (await harness.callRpc("createProject", { name: "Files", prefix: "FIL", color: "teal" })) as {
      project: { id: string };
    };
    const { task } = (await harness.callRpc("createTask", { projectId: project.id, title: "Attach test" })) as {
      ok: true;
      task: { id: string };
    };

    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const up = await harness.fetchHttp(
      "POST",
      `/attachments/upload?taskId=${task.id}&fileName=shot.png&mime=image/png`,
      { body: pngHeader },
    );
    expect(up.status).toBe(201);
    const { attachmentId, url } = (await up.json()) as { attachmentId: string; url: string };

    const dl = await harness.fetchHttp("GET", `/attachments/download?attachmentId=${attachmentId}`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await dl.arrayBuffer())).toEqual(pngHeader);

    // Reference in task description blocks deletion unless removeDescriptionReferences=true
    await harness.callRpc("updateTask", { taskId: task.id, description: `See screenshot: ![shot](${url})` });
    const blocked = (await harness.callRpc("deleteAttachment", { attachmentId })) as { ok: false; error: { code: string } };
    expect(blocked.ok).toBe(false);
    expect(blocked.error.code).toBe("attachment_referenced");

    const removed = (await harness.callRpc("deleteAttachment", {
      attachmentId,
      removeDescriptionReferences: true,
    })) as { ok: true; deleted: boolean };
    expect(removed.ok).toBe(true);
    expect(removed.deleted).toBe(true);
  });

  it("enforces the invoking thread's permission ceiling on task presets", async () => {
    const { bb, harness } = setupHost();
    await registerTasksPlugin(bb);
    const agent = { threadId: "thr_agent_1" };
    harness.sdk.stub("threads.defaultExecutionOptions", () => ({ permissionMode: "auto" }));

    const preset = ["preset", "create", "--provider", "claude-code", "--model", "sonnet", "--reasoning", "medium"];
    expect((await harness.runCli(["project", "create", "--name", "Test", "--prefix", "TST", "--link-bb-project", "proj_main"])).exitCode).toBe(0);
    expect((await harness.runCli(["create", "--project", "TST", "--title", "Check presets"])).exitCode).toBe(0);
    expect((await harness.runCli([...preset, "--name", "Owner", "--permission", "full"])).exitCode).toBe(0);
    expect((await harness.runCli([...preset, "--name", "Worker", "--permission", "auto"], agent)).exitCode).toBe(0);

    const dispatch = ["dispatch", "TST-1", "--preset"];
    expect((await harness.runCli([...dispatch, "Owner"], agent)).exitCode).toBe(1);
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([]);
    expect((await harness.runCli([...preset, "--name", "Extra", "--permission", "full"], agent)).exitCode).toBe(1);
    expect((await harness.runCli(["preset", "update", "Owner", "--name", "Renamed"], agent)).exitCode).toBe(1);
    expect((await harness.runCli(["preset", "update", "Worker", "--permission", "full"], agent)).exitCode).toBe(1);

    harness.sdk.stub("threads.defaultExecutionOptions", () => null);
    expect((await harness.runCli([...dispatch, "Worker"], agent)).exitCode).toBe(1);
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([]);
    harness.sdk.stub("threads.defaultExecutionOptions", () => ({ permissionMode: "auto" }));
    expect((await harness.runCli([...dispatch, "Worker"], agent)).exitCode).toBe(0);
    expect(harness.sdk.callsTo("threads.spawn")[0]?.[0]).toMatchObject({ permissionMode: "auto" });
    await harness.dispose();
  });

  it("delegates tasks, reconciles thread lifecycle events, steers comments, and runs CLI commands", async () => {
    const { bb, harness, sendMock } = setupHost();
    await registerTasksPlugin(bb);

    const projCli = await harness.runCli(["project", "create", "--name", "App", "--prefix", "APP", "--link-room-project", "proj_main", "--json"]);
    expect(projCli.exitCode).toBe(0);

    const taskCli = await harness.runCli(["create", "--project", "APP", "--title", "Build UI", "--status", "todo", "--json"]);
    expect(taskCli.exitCode).toBe(0);
    const { task } = JSON.parse(taskCli.stdout) as { task: { id: string; key: string } };

    // CLI rejects invalid calendar dates before touching SQLite
    const badDateCli = await harness.runCli(["create", "--project", "APP", "--title", "Bad due", "--due", "2026-02-31"]);
    expect(badDateCli.exitCode).toBe(1);
    expect(badDateCli.stderr).toMatch(/dueDate|calendar/i);
    const listAfterBadDate = (await harness.callRpc("listTasks", {})) as { tasks: Array<{ key: string }> };
    expect(listAfterBadDate.tasks).toHaveLength(1);

    const presetCli = await harness.runCli([
      "preset",
      "create",
      "--name",
      "Fast",
      "--provider",
      "claude-code",
      "--model",
      "sonnet",
      "--reasoning",
      "medium",
      "--permission",
      "full",
      "--json",
    ]);
    expect(presetCli.exitCode).toBe(0);

    const dispatchCli = await harness.runCli(["dispatch", task.key, "--preset", "Fast", "--json"]);
    expect(dispatchCli.exitCode).toBe(0);
    const { threadId } = JSON.parse(dispatchCli.stdout) as { threadId: string };
    expect(threadId).toBe("thr_spawn_1");

    // Task automatically moved from todo -> in_progress
    const shown = JSON.parse((await harness.runCli(["show", task.key, "--json"])).stdout) as {
      task: { status: string };
      pullRequests: Array<{ number: number }>;
    };
    expect(shown.task.status).toBe("in_progress");
    expect(shown.pullRequests[0]?.number).toBe(42);

    // Lifecycle transitions update live_status
    await harness.emitThreadEvent("thread.active", { thread: { id: threadId } as never });
    const activeThreads = (await harness.callRpc("listTaskThreads", { taskId: task.id })) as {
      taskThreads: Array<{ liveStatus: string }>;
    };
    expect(activeThreads.taskThreads[0]?.liveStatus).toBe("working");

    // Agent comment followed by user comment with notify=true steers the agent thread
    const agentComment = await harness.runCli(["comment", task.key, "--body", "Working on it", "--json"], {
      projectId: "proj_main",
      threadId,
    });
    expect(agentComment.exitCode).toBe(0);

    const userComment = (await harness.callRpc("createComment", {
      taskId: task.id,
      body: "Please also cover edge cases",
      notify: true,
    })) as { comment: { notifiedCount: number } };
    expect(userComment.comment.notifiedCount).toBe(1);
    expect(sendMock).toHaveBeenCalledTimes(1);

    // Mention search and resolve
    const provider = harness.registrations.mentionProviders.find((p) => p.id === "task");
    expect(provider).toBeTruthy();
    const hits = await provider!.search({ query: "APP-1", projectId: "proj_main", threadId: null, trigger: "@" });
    expect(hits[0]?.title).toContain("APP-1");
    const resolved = await provider!.resolve(task.id);
    expect(resolved.context).toContain("# APP-1 · Build UI");
  });

  it("rejects unknown CLI options before writing and prints per-command help", async () => {
    const { bb, harness } = setupHost();
    await registerTasksPlugin(bb);
    expect((await harness.runCli(["project", "create", "--name", "Test", "--prefix", "TST", "--link-bb-project=proj_a"])).exitCode).toBe(0);

    const cases: [string[], number, string][] = [
      [["project", "update", "TST", "--linked-room-project", "proj_b"], 1, "Unknown option --linked-room-project for tasks project update. Run room-cli tasks project update --help"],
      [["project", "update", "TST", "--linked-room-project=proj_b"], 1, "Unknown option --linked-room-project"],
      [["create", "--project", "TST", "--title", "Typo", "--prioirty", "high"], 1, "Unknown option --prioirty for tasks create"],
      [["create", "--project", "TST", "--title", "Wrong command option", "--body", "x"], 1, "Unknown option --body for tasks create"],
      [["comment", "TST-1", "--body", "hi", "--notify=yes"], 1, "--notify does not take a value"],
      [["create", "--project", "TST", "--title", "Not help", "--help=x"], 1, "--help does not take a value"],
      [["update", "TST-1", "--help", "--status", "done"], 0, "Usage: room-cli tasks update <key-or-id> [options]"],
      [["project", "update", "-h"], 0, "--unlink-room-project"],
      [["project", "--help"], 0, "project update"],
      [["create", "--project", "TST", "--title", "Help only", "--", "--help"], 0, "--description-file <value>"],
    ];
    for (const [argv, exitCode, text] of cases) {
      const res = await harness.runCli(argv);
      expect(res.exitCode, argv.join(" ")).toBe(exitCode);
      expect(`${res.stdout ?? ""}${res.stderr ?? ""}`, argv.join(" ")).toContain(text);
    }
    expect((await harness.runCli(["project", "update", "-h"])).stdout).not.toContain("bb-project");

    const shown = JSON.parse((await harness.runCli(["project", "show", "TST", "--json"])).stdout!) as {
      project: { linkedRoomProjectId: string };
      taskCount: number;
    };
    expect(shown.project.linkedRoomProjectId).toBe("proj_a");
    expect(shown.taskCount).toBe(0);
  });
});
