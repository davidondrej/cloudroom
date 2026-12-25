import { describe, expect, it, vi } from "vitest";
import * as domain from "@cloudroom/domain";
import {
  setupCommandOutputTestEnvironment,
  collectLogPayloads,
  runCommand,
  stubServerApi,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import * as fixtures from "../helpers/command-output-fixtures.js";
import { registerThreadCommands } from "../../commands/thread/index.js";

describe("room-cli thread list command output", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerThreadCommands(program, () => "http://server");
  // The table asks for the newest 50 threads, plus one to learn whether more exist.
  const tableQuery = { sort: "updated", limit: "51" };

  it("room-cli thread list supports parent-thread filtering", async () => {
    const list = vi.fn(async () => []);
    stubServerApi({ "v1.threads.$get": list });

    await runCommand(
      [
        "thread",
        "list",
        "--project",
        "proj-1",
        "--parent-thread",
        "thread-manager-1",
      ],
      register,
    );

    expect(list).toHaveBeenCalledWith({
      query: {
        projectId: "proj-1",
        parentThreadId: "thread-manager-1",
        archived: "false",
        ...tableQuery,
      },
    });
  });

  it("room-cli thread list opts into hidden threads explicitly", async () => {
    const list = vi.fn(async () => []);
    stubServerApi({ "v1.threads.$get": list });

    await runCommand(["thread", "list", "--include-hidden"], register);

    expect(list).toHaveBeenCalledWith({
      query: { archived: "false", includeHidden: "true", ...tableQuery },
    });
  });

  it("room-cli thread list --source-thread includes hidden side-chat forks", async () => {
    const list = vi.fn(async () => []);
    stubServerApi({ "v1.threads.$get": list });

    await runCommand(
      ["thread", "list", "--source-thread", "thread-main-1"],
      register,
    );

    expect(list).toHaveBeenCalledWith({
      query: {
        sourceThreadId: "thread-main-1",
        archived: "false",
        includeHidden: "true",
        ...tableQuery,
      },
    });
  });

  it("room-cli thread list shows only archived threads with --archived", async () => {
    const list = vi.fn(async () => []);
    stubServerApi({ "v1.threads.$get": list });

    await runCommand(["thread", "list", "--archived"], register);

    expect(list).toHaveBeenCalledWith({
      query: { archived: "true", ...tableQuery },
    });
  });

  it("room-cli thread list rejects --archived with --include-archived", async () => {
    const list = vi.fn(async () => []);
    stubServerApi({ "v1.threads.$get": list });

    await expect(
      runCommand(
        ["thread", "list", "--archived", "--include-archived"],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(list).not.toHaveBeenCalled();
  });

  it("room-cli thread list rejects invalid parent-thread values", async () => {
    const list = vi.fn(async () => []);
    stubServerApi({ "v1.threads.$get": list });

    await expect(
      runCommand(
        [
          "thread",
          "list",
          "--project",
          "proj-1",
          "--parent-thread",
          "thread/invalid",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(console.error).toHaveBeenCalledWith(
      'Error: Invalid ID from --parent-thread: "thread/invalid". IDs must contain only letters, digits, hyphens, and underscores.',
    );
    expect(list).not.toHaveBeenCalled();
  });

  it("room-cli thread list renders archived status in the shared borderless table", async () => {
    const list = vi.fn(async () => [
      fixtures.makeThread({
        id: "thread-archived-1",
        projectId: "proj-1",
        providerId: "codex",
        status: "idle",
        archivedAt: 1,
        createdAt: 1,
        updatedAt: Date.now(),
      }),
    ]);
    stubServerApi({
      "v1.threads.$get": list,
      "v1.projects.$get": async () => [{ id: "proj-1", name: "Alpha" }],
    });

    await runCommand(["thread", "list", "--include-archived"], register);

    expect(list).toHaveBeenCalledWith({
      query: tableQuery,
    });
    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "",
      "ID                         Title  Project  Status           Updated\n-------------------------  -----  -------  ---------------  -------\n@thread:thread-archived-1  -      Alpha    idle (archived)  now    ",
      "",
    ]);
  });

  it("room-cli thread list renders pinned status in the shared borderless table", async () => {
    const list = vi.fn(async () => [
      fixtures.makeThread({
        id: "thread-pinned-1",
        projectId: "proj-1",
        providerId: "codex",
        status: "idle",
        pinnedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      }),
    ]);
    stubServerApi({
      "v1.threads.$get": list,
      // A sandboxed caller can read threads but not project names (#1688).
      "v1.projects.$get": async () => {
        throw new Error("HTTP 401: Caller proof required");
      },
    });

    await runCommand(["thread", "list"], register);

    const output = collectLogPayloads(vi.mocked(console.log)).join("\n");
    expect(output).toContain("idle (pinned)");
    expect(output).toContain("proj-1");
  });

  it("room-cli thread list hides the personal project label", async () => {
    const list = vi.fn(async () => [
      fixtures.makeThread({
        id: "thread-personal-1",
        projectId: domain.PERSONAL_PROJECT_ID,
        providerId: "codex",
        status: "idle",
        createdAt: 1,
        updatedAt: Date.now(),
      }),
    ]);
    stubServerApi({
      "v1.threads.$get": list,
      "v1.projects.$get": async () => [],
    });

    vi.stubEnv("ROOM_PROJECT_ID", undefined);
    await runCommand(["thread", "list"], register);

    expect(list).toHaveBeenCalledWith({
      query: { archived: "false", ...tableQuery },
    });
    expect(collectLogPayloads(vi.mocked(console.log))).toEqual([
      "",
      "ID                         Title  Project  Status        Updated\n-------------------------  -----  -------  ------------  -------\n@thread:thread-personal-1  -      -        idle          now    ",
      "",
    ]);
  });

  it("room-cli thread list prints the thread title, fallback, and project name (#1648)", async () => {
    const list = vi.fn(async () => [
      fixtures.makeThread({
        id: "thr_a9niqhjj9c",
        projectId: "proj_bsst4jxfwv",
        providerId: "codex",
        status: "idle",
        title: "Investigate flaky login test",
        titleFallback: "Reply only with ok.",
        createdAt: 1,
        updatedAt: 1,
      }),
      fixtures.makeThread({
        id: "thr_uwfzqywzsz",
        projectId: "proj_bsst4jxfwv",
        providerId: "codex",
        status: "idle",
        title: null,
        titleFallback: "Reply only with ok.\nThis is the second QA thread.",
        createdAt: 1,
        updatedAt: 1,
      }),
      fixtures.makeThread({
        id: "thr_unknownproj",
        projectId: "proj_missing",
        providerId: "codex",
        status: "idle",
        title: "x".repeat(80),
        titleFallback: null,
        createdAt: 1,
        updatedAt: 1,
      }),
    ]);
    const projects = vi.fn(async () => [{ id: "proj_bsst4jxfwv", name: "qa" }]);
    stubServerApi({ "v1.threads.$get": list, "v1.projects.$get": projects });

    await runCommand(["thread", "list"], register);

    expect(projects).toHaveBeenCalledWith({
      query: { includePersonal: "false" },
    });
    const output = collectLogPayloads(vi.mocked(console.log)).join("\n");
    const lines = output.split("\n");
    expect(lines[1]).toMatch(/^ID\s+Title\s+Project\s+Status/);
    expect(output).toContain("Investigate flaky login test");
    expect(output).toContain(
      "Reply only with ok. This is the second QA thread.",
    );
    expect(output).toContain(`${"x".repeat(59)}…`);
    expect(output).not.toContain("x".repeat(60));
    expect(output).toMatch(
      /thr_a9niqhjj9c\s+Investigate flaky login test\s+qa\s+idle/,
    );
    expect(output).toMatch(/thr_unknownproj\s+x+…\s+proj_missing\s+idle/);
  });

  it("room-cli thread list --json caps output by default, skips projects, and supports --all", async () => {
    const list = vi.fn(async () => []);
    const projects = vi.fn(async () => []);
    stubServerApi({ "v1.threads.$get": list, "v1.projects.$get": projects });

    await runCommand(["thread", "list", "--json"], register);

    expect(projects).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledWith({
      query: { archived: "false", sort: "updated", limit: "1001" },
    });

    list.mockClear();
    await runCommand(["thread", "list", "--json", "--all"], register);

    expect(list).toHaveBeenCalledWith({
      query: { archived: "false", sort: "id", limit: "500" },
    });
  });

  it("room-cli thread list --all pages by ID and misses no thread that changes meanwhile (#3674, #4656)", async () => {
    const thread = (n: number) =>
      fixtures.makeThread({
        id: `thr_${String(n).padStart(4, "0")}`,
        projectId: "proj-1",
        providerId: "codex",
        createdAt: n,
        updatedAt: (n * 7) % 1_100,
      });
    let live = Array.from({ length: 1_100 }, (_, n) => thread(n));
    const cursors: (string | undefined)[] = [];
    const list = vi.fn(async ({ query }: { query: Record<string, string> }) => {
      cursors.push(query.beforeId);
      const page = live
        .filter((t) => query.beforeId === undefined || t.id < query.beforeId)
        .sort((a, b) => (a.id < b.id ? 1 : -1))
        .slice(0, Number(query.limit));
      if (cursors.length === 1) {
        // After the first page, 60 threads on it leave the list and an unseen one updates.
        live = live.filter((t) => t.createdAt < 1_040);
        live[5] = { ...thread(5), updatedAt: 10_000 };
      }
      return page;
    });
    stubServerApi({ "v1.threads.$get": list });

    await runCommand(["thread", "list", "--all", "--fields", "id"], register);

    // Each page starts after the last ID seen: no offset to shift, no page asked twice.
    expect(cursors).toEqual([undefined, "thr_0600", "thr_0100"]);
    const ids = (
      JSON.parse(collectLogPayloads(vi.mocked(console.log))[0] ?? "") as {
        id: string;
      }[]
    ).map((row) => row.id);
    const expected = [
      { ...thread(5), updatedAt: 10_000 },
      ...Array.from({ length: 1_100 }, (_, n) => thread(n)).filter(
        (t) => t.id !== "thr_0005",
      ),
    ]
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1))
      .map((t) => t.id);
    expect(ids).toEqual(expected);
  });

  it("room-cli thread list --all falls back to offset pages on a server older than ID pages (#4656)", async () => {
    const queries: Record<string, string>[] = [];
    const list = vi.fn(async ({ query }: { query: Record<string, string> }) => {
      queries.push(query);
      return query.sort === "id"
        ? Response.json(
            {
              code: "invalid_request",
              message: 'Invalid option: expected one of "updated"|"created"',
            },
            { status: 400 },
          )
        : [
            fixtures.makeThread({
              id: "thr_old",
              projectId: "proj-1",
              providerId: "codex",
            }),
          ];
    });
    stubServerApi({ "v1.threads.$get": list });

    await runCommand(["thread", "list", "--all", "--fields", "id"], register);

    expect(queries.map((q) => [q.sort, q.offset])).toEqual([
      ["id", undefined],
      ["created", "0"],
    ]);
    expect(collectLogPayloads(vi.mocked(console.log))[0]).toContain("thr_old");
  });

  it("room-cli thread list --all raises any other 400 on the first ID page (#4656)", async () => {
    const list = vi.fn(async () =>
      Response.json(
        { code: "invalid_request", message: "Invalid createdAt filter" },
        { status: 400 },
      ),
    );
    stubServerApi({ "v1.threads.$get": list });

    await expect(
      runCommand(["thread", "list", "--all", "--fields", "id"], register),
    ).rejects.toThrow();

    expect(list).toHaveBeenCalledTimes(1);
  });

  it("room-cli thread list --fields knows asleepSince even when no thread sleeps (#4458)", async () => {
    const awake = fixtures.makeThread({
      id: "thr_awake",
      projectId: "proj-1",
      providerId: "codex",
    });
    stubServerApi({ "v1.threads.$get": vi.fn(async () => [awake]) });

    await runCommand(
      ["thread", "list", "--fields", "id,asleepSince"],
      register,
    );

    expect(
      JSON.parse(collectLogPayloads(vi.mocked(console.log))[0] ?? ""),
    ).toEqual([{ id: "thr_awake", asleepSince: null }]);
  });

  it("room-cli thread list ignores ROOM_PROJECT_ID when --project is omitted", async () => {
    const list = vi.fn(async () => []);
    stubServerApi({ "v1.threads.$get": list });

    vi.stubEnv("ROOM_PROJECT_ID", "proj-env");
    await runCommand(["thread", "list"], register);

    expect(list).toHaveBeenCalledWith({
      query: { archived: "false", ...tableQuery },
    });
  });

  it("room-cli thread list does not infer parent-thread from ROOM_THREAD_ID", async () => {
    const list = vi.fn(async () => []);

    stubServerApi({ "v1.threads.$get": list });

    vi.stubEnv("ROOM_PROJECT_ID", "proj-env");
    vi.stubEnv("ROOM_THREAD_ID", "thread-current");
    await runCommand(["thread", "list"], register);

    expect(list).toHaveBeenCalledWith({
      query: { archived: "false", ...tableQuery },
    });
  });
});
