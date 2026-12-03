import { describe, expect, it, vi } from "vitest";
import {
  setupCommandOutputTestEnvironment,
  collectLogLines,
  collectLogPayloads,
  runCommand,
  stubServerApi,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import * as fixtures from "../helpers/command-output-fixtures.js";
import { registerStatusCommand } from "../../commands/status.js";
import { RoomRequestTimeoutError } from "@cloudroom/sdk";

describe("room-cli status command output", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerStatusCommand(program, () => "http://server");

  it("room-cli status prints project/thread context", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
    vi.stubEnv("ROOM_THREAD_ID", "thread-1");

    await runCommand(["status"], register);

    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines).toContain("Project: proj-1");
    expect(lines).toContain("Thread: thread-1");
  });

  it("room-cli status prints environment without fetching hosts", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
    vi.stubEnv("ROOM_THREAD_ID", "thread-1");

    const getProject = vi.fn(async () => ({
      id: "proj-1",
      name: "Alpha",
    }));
    const getThread = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-1",
        projectId: "proj-1",
        providerId: "codex",
        environmentId: "env-1",
      }),
    );
    const getEnvironment = vi.fn(async () =>
      fixtures.makeEnvironment({
        id: "env-1",
        projectId: "proj-1",
        hostId: "host-remote",
      }),
    );
    stubServerApi({
      "v1.projects.:id.$get": getProject,
      "v1.threads.:id.$get": getThread,
      "v1.environments.:id.$get": getEnvironment,
    });

    await runCommand(["status"], register);

    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "  Environment: Working locally (env-1)",
    );
  });

  it("room-cli status keeps the environment when provider names are denied", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "thread-1");
    stubServerApi({
      "v1.threads.:id.$get": async () =>
        fixtures.makeThread({
          id: "thread-1",
          projectId: "proj-1",
          providerId: "codex",
          environmentId: "env-1",
        }),
      "v1.environments.:id.$get": async () =>
        fixtures.makeEnvironment({
          id: "env-1",
          projectId: "proj-1",
          hostId: "host-1",
          environmentProviderId: "git-worktree",
        }),
      "v1.system.environment-providers.$get": async () => {
        throw new Error("HTTP 401: Caller proof required");
      },
    });

    await runCommand(["status"], register);

    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "  Environment: git-worktree (env-1)",
    );
  });

  it("room-cli status marks archived threads and children", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "parent-1");
    const thread = (id: string, archivedAt: number | null) =>
      fixtures.makeThread({
        id,
        projectId: "proj-1",
        providerId: "codex",
        status: "idle",
        title: id,
        archivedAt,
      });
    stubServerApi({
      "v1.threads.:id.$get": async () => thread("parent-1", 1_700_000_000_000),
      "v1.threads.$get": async () => [
        thread("live-1", null),
        thread("gone-1", 1_700_000_000_000),
      ],
    });

    await runCommand(["status", "--json"], register);
    await runCommand(["status"], register);

    const [json, ...text] = collectLogPayloads(vi.mocked(console.log));
    const payload = JSON.parse(json);
    expect(payload.thread.archivedAt).toBe(1_700_000_000_000);
    expect(payload.childThreads).toEqual([
      { id: "live-1", status: "idle", title: "live-1", archivedAt: null },
      {
        id: "gone-1",
        status: "idle",
        title: "gone-1",
        archivedAt: 1_700_000_000_000,
      },
    ]);
    expect(text).toEqual(
      expect.arrayContaining([
        "  Status: idle (archived)",
        '  live-1  idle  "live-1"',
        '  gone-1  idle (archived)  "gone-1"',
      ]),
    );
  });

  it("room-cli status says why Cloud children are pending, best effort (#1273)", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "parent-1");
    const child = (id: string, executionTarget: "cloud" | "local") =>
      fixtures.makeThread({ id, projectId: "proj-1", providerId: "codex", status: "pending", title: id, executionTarget });
    stubServerApi({
      "v1.threads.:id.$get": async () => fixtures.makeThread({ id: "parent-1", projectId: "proj-1", providerId: "codex", status: "idle" }),
      "v1.threads.$get": async () => [child("stuck", "cloud"), child("healthy", "cloud"), child("slow", "cloud"), child("local", "local")],
    });
    const asked: string[] = [];
    vi.mocked(fetch).mockImplementation(async (input) => {
      const id = String(input).split("/").pop()!;
      asked.push(id);
      if (id === "slow") throw new RoomRequestTimeoutError(5_000);
      const answer = id === "stuck" ? { model: "m", reasoning: "low", error: null, reconnecting: true } : { model: "m", reasoning: "low", error: null, reconnecting: false };
      return new Response(JSON.stringify(answer), { headers: { "Content-Type": "application/json" } });
    });

    await runCommand(["status", "--json"], register);
    await runCommand(["status"], register);

    const [json, ...text] = collectLogPayloads(vi.mocked(console.log));
    expect(JSON.parse(json).childThreads.map((row: { id: string; cloud?: unknown }) => [row.id, row.cloud ?? null])).toEqual([
      ["stuck", { error: null, reconnecting: true }], ["healthy", null], ["slow", null], ["local", null],
    ]);
    expect(text).toContain("    Cloud: Cloudroom can't reach this thread's cloud right now and retries by itself");
    expect(asked).not.toContain("local");
  });

  it("room-cli status prints pinned state for pinned thread context", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
    vi.stubEnv("ROOM_THREAD_ID", "thread-pinned-1");

    const getProject = vi.fn(async () => ({
      id: "proj-1",
      name: "Alpha",
    }));
    const getThread = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-pinned-1",
        projectId: "proj-1",
        providerId: "codex",
        pinnedAt: 1_700_000_000_000,
      }),
    );
    stubServerApi({
      "v1.projects.:id.$get": getProject,
      "v1.threads.:id.$get": getThread,
    });

    await runCommand(["status"], register);

    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines.some((line) => line.includes("Pinned:"))).toBe(true);
  });

  const noConnection = (code: string) => async () => {
    throw new TypeError("fetch failed", {
      cause: Object.assign(new Error(`connect ${code} 127.0.0.1:39886`), {
        code,
      }),
    });
  };
  const answer = (status: number, body: object) => async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });

  it("fails with the sandbox diagnostic when no request reaches Cloudroom (#3461)", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "thread-1");
    const getThread = vi.fn(noConnection("EPERM"));
    stubServerApi({
      "v1.system.config.$get": noConnection("EPERM"),
      "v1.threads.:id.$get": getThread,
    });

    await expect(runCommand(["status", "--json"], register)).rejects.toThrow(
      "process.exit:1",
    );

    expect(console.log).not.toHaveBeenCalled();
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain(
      "EPERM — the connection was blocked. Cloudroom may still be running. In an agent's sandbox, run this command outside the sandbox",
    );
    expect(getThread).not.toHaveBeenCalled();
  });

  it("fails on Connect's marked offline 503 only, with its message (#3461)", async () => {
    const offline = (headers: Record<string, string>) => async () =>
      new Response('cloudroom: "Studio Mac" is offline. Wake it.\n', {
        status: 503,
        headers,
      });
    stubServerApi({ "v1.system.config.$get": offline({}) });
    await runCommand(["status", "--json"], register);
    expect(
      JSON.parse(collectLogPayloads(vi.mocked(console.log))[0]!),
    ).toMatchObject({ dataDir: null, thread: null });

    stubServerApi({
      "v1.system.config.$get": offline({ "x-room-tunnel-offline": "1" }),
    });
    await expect(runCommand(["status", "--json"], register)).rejects.toThrow(
      "process.exit:1",
    );
    expect(vi.mocked(console.log)).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain(
      'HTTP 503: cloudroom: "Studio Mac" is offline. Wake it.',
    );
  });

  it("prints empty context for a reachable server, and keeps context past a failed later read (#3461)", async () => {
    vi.stubEnv("ROOM_PROJECT_ID", "proj-1");
    vi.stubEnv("ROOM_THREAD_ID", "thread-1");
    vi.mocked(fetch).mockImplementation(answer(200, { plugins: [] }));
    const api = {
      "v1.system.config.$get": async () => ({ dataDir: "/data" }),
      "v1.projects.:id.$get": answer(404, {
        code: "project_not_found",
        error: "Project not found",
      }),
      "v1.threads.:id.$get": answer(404, {
        code: "thread_not_found",
        error: "Thread not found",
      }),
    };
    stubServerApi(api);

    await runCommand(["status", "--json"], register);
    expect(
      JSON.parse(collectLogPayloads(vi.mocked(console.log))[0]!),
    ).toMatchObject({ dataDir: "/data", project: null, thread: null });

    stubServerApi({
      ...api,
      "v1.projects.:id.$get": async () => ({ id: "proj-1", name: "Alpha" }),
      "v1.threads.:id.$get": async () =>
        fixtures.makeThread({
          id: "thread-1",
          projectId: "proj-1",
          providerId: "codex",
        }),
      "v1.threads.:id.timeline.$get": answer(504, { error: "Timed out" }),
      "v1.threads.$get": noConnection("ECONNRESET"),
    });
    await runCommand(["status", "--json"], register);
    expect(
      JSON.parse(collectLogPayloads(vi.mocked(console.log))[1]!),
    ).toMatchObject({
      project: { id: "proj-1" },
      thread: { id: "thread-1" },
      pendingTodos: null,
      childThreads: null,
    });
  });
});

function stubServer(plugins: Array<{ id: string; status: string }>): void {
  stubServerApi({
    "v1.system.config.$get": async () => ({ dataDir: "/data/bb" }),
  });
  vi.mocked(fetch).mockImplementation(async () => {
    const body = {
      plugins: plugins.map(({ id, status }) => ({
        id,
        status,
        statusDetail: null,
        source: `path:/plugins/${id}`,
        rootDir: `/plugins/${id}`,
        version: "1.0.0",
        provenance: "direct",
        publisherLabel: null,
        isOrphanedBuiltin: false,
        sourceDisplay: `path · /plugins/${id}`,
        updateState: {},
        enabled: true,
        description: null,
        name: null,
        icon: null,
        iconUrl: null,
        handlerStats: { count: 0, totalMs: 0, maxMs: 0, errorCount: 0 },
        services: [],
        schedules: [],
        cliCommand: null,
        hasSettings: false,
        app: { hasApp: false, bundle: null },
        logoUrl: null,
        logoDarkUrl: null,
      })),
    };
    return new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json" },
    });
  });
}

describe("room-cli status plugin attention", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerStatusCommand(
      program,
      () => "http://server",
      () => ({ serverUrl: "http://server" }),
    );

  it("names enabled plugins that are not running (#1915)", async () => {
    stubServer([
      { id: "notify", status: "incompatible" },
      { id: "ok", status: "running" },
    ]);

    await runCommand(["status"], register);

    expect(collectLogPayloads(vi.mocked(console.log)).join("\n")).toContain(
      "1 plugin not running (notify: incompatible). Run room-cli plugin list.",
    );
  });

  it("prints no plugin line when every plugin runs", async () => {
    stubServer([{ id: "ok", status: "running" }]);

    await runCommand(["status"], register);

    expect(collectLogPayloads(vi.mocked(console.log)).join("\n")).not.toContain(
      "not running",
    );
  });
});
