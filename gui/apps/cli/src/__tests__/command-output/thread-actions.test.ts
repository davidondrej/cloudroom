import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as domain from "@cloudroom/domain";
import {
  setupCommandOutputTestEnvironment,
  collectLogLines,
  readlineMocks,
  runCommand,
  stubServerApi,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import * as fixtures from "../helpers/command-output-fixtures.js";
import { registerThreadCommands } from "../../commands/thread/index.js";

interface RetryRequest {
  param: { id: string };
  json: { turnRequestId: string | null; sendAt: number | null; reason: string };
}

describe("room-cli thread action command output", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerThreadCommands(program, () => "http://server");

  it("room-cli thread archive sends the thread id from args", async () => {
    const archivePost = vi.fn(async () => ({
      ok: true,
      archivedThreadIds: ["thread-archive-1"],
    }));
    stubServerApi({ "v1.threads.:id.archive-all.$post": archivePost });

    await runCommand(["thread", "archive", "thread-archive-1"], register);

    expect(archivePost).toHaveBeenCalledWith({
      param: { id: "thread-archive-1" },
      query: { includeLive: "true" },
    });
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-archive-1 archived",
    );
  });

  it("room-cli thread archive reports related threads when cascading", async () => {
    const archivePost = vi.fn(async () => ({
      ok: true,
      archivedThreadIds: ["thread-child-1", "thread-archive-1"],
    }));
    stubServerApi({ "v1.threads.:id.archive-all.$post": archivePost });

    await runCommand(["thread", "archive", "thread-archive-1"], register);

    expect(archivePost).toHaveBeenCalledWith({
      param: { id: "thread-archive-1" },
      query: { includeLive: "true" },
    });
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-archive-1 archived (1 related thread also archived)",
    );
  });

  it("room-cli thread archive --self resolves from ROOM_THREAD_ID", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "thread-archive-2");
    const archivePost = vi.fn(async () => ({
      ok: true,
      archivedThreadIds: ["thread-archive-2"],
    }));
    stubServerApi({ "v1.threads.:id.archive-all.$post": archivePost });

    await runCommand(["thread", "archive", "--self"], register);

    expect(archivePost).toHaveBeenCalledWith({
      param: { id: "thread-archive-2" },
      query: { includeLive: "true" },
    });
  });

  it("room-cli thread archive prefixes failures with thread context", async () => {
    const archivePost = vi.fn(async () => {
      throw new Error("HTTP 404: missing");
    });
    stubServerApi({ "v1.threads.:id.archive-all.$post": archivePost });

    await expect(
      runCommand(["thread", "archive", "thread-archive-1"], register),
    ).rejects.toThrow("process.exit:1");

    expect(collectLogLines(vi.mocked(console.error))).toContain(
      "Error: Failed to archive thread thread-archive-1: HTTP 404: missing",
    );
    expect(archivePost).toHaveBeenCalledWith({
      param: { id: "thread-archive-1" },
      query: { includeLive: "true" },
    });
  });

  it("room-cli thread unarchive --self resolves from ROOM_THREAD_ID", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "thread-unarchive-1");
    const unarchivePost = vi.fn(async () => ({ ok: true }));
    stubServerApi({ "v1.threads.:id.unarchive.$post": unarchivePost });

    await runCommand(["thread", "unarchive", "--self"], register);

    expect(unarchivePost).toHaveBeenCalledWith({
      param: { id: "thread-unarchive-1" },
    });
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-unarchive-1 unarchived",
    );

    await runCommand(
      ["thread", "unarchive", "--self", "--keep-parent"],
      register,
    );

    expect(unarchivePost).toHaveBeenLastCalledWith({
      param: { id: "thread-unarchive-1" },
      query: { keepParent: "true" },
    });
  });

  it("room-cli thread worktree refuses a thread that already has its own worktree", async () => {
    stubServerApi({
      "v1.threads.:id.$get": vi.fn(async () =>
        fixtures.makeThread({
          id: "thread-1",
          projectId: "proj-1",
          providerId: "codex",
          environmentId: "env-1",
        }),
      ),
      "v1.environments.:id.$get": vi.fn(async () =>
        fixtures.makeEnvironment({
          id: "env-1",
          projectId: "proj-1",
          hostId: "host-test-001",
          environmentProviderId: "git-worktree",
          lifecycle: { phase: "parked", retireAt: null, teardown: null },
        }),
      ),
    });

    await expect(
      runCommand(["thread", "worktree", "thread-1"], register),
    ).rejects.toThrow("process.exit:1");
    expect(collectLogLines(vi.mocked(console.error))).toContain(
      "Error: This thread already has its own worktree.",
    );
  });

  it("room-cli thread worktree says which Git call failed in a checkout that has commits (#3137)", async () => {
    // A committed checkout whose file scan fails while HEAD still resolves. An inherited GIT_DIR would beat `-C`.
    for (const name of execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" }).split("\n"))
      if (name) vi.stubEnv(name, undefined);
    const [checkout, decoy] = [mkdtempSync(join(tmpdir(), "worktree-3137-")), mkdtempSync(join(tmpdir(), "decoy-3137-"))];
    for (const dir of [checkout, decoy]) {
      const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "c");
    }
    writeFileSync(join(checkout, ".git", "index"), "broken");
    // The CLI's Git calls must read the thread's folder, not a healthy repo the caller's env points at.
    vi.stubEnv("GIT_DIR", join(decoy, ".git"));
    vi.stubEnv("GIT_WORK_TREE", decoy);
    vi.stubEnv("GIT_INDEX_FILE", join(decoy, ".git", "index"));
    vi.stubEnv("Git_Dir", join(decoy, ".git"));
    vi.stubEnv("Git_Work_Tree", decoy);
    const move = vi.fn();
    stubServerApi({
      "v1.threads.:id.$get": vi.fn(async () => fixtures.makeThread({ id: "thread-1", projectId: "proj-1", providerId: "codex", environmentId: "env-1" })),
      "v1.environments.:id.$get": vi.fn(async () => fixtures.makeEnvironment({ id: "env-1", projectId: "proj-1", hostId: "host-test-001", path: checkout })),
      "v1.threads.:id.worktree.$post": move,
    });
    await expect(runCommand(["thread", "worktree", "thread-1", "--allow-dirty"], register)).rejects.toThrow("process.exit:1");
    for (const dir of [checkout, decoy]) rmSync(dir, { recursive: true, force: true });
    const error = collectLogLines(vi.mocked(console.error)).join("\n");
    expect(error).toContain(`Git could not list the uncommitted files in ${checkout}:`);
    expect(error).toMatch(/Command failed: git -C \S+ (diff|ls-files) /u);
    expect(error).toContain("index file smaller than expected");
    expect(error).not.toContain("with commits");
    expect(move).not.toHaveBeenCalled();
  });

  it("room-cli thread edit-message targets the latest editable message by default", async () => {
    const submitEdit = vi.fn(async () => ({
      ok: true,
      operationId: "edit-op-server",
      requestSequence: 43,
    }));
    stubServerApi({
      "v1.threads.:id.edit-message.$post": submitEdit,
    });

    await runCommand(
      ["thread", "edit-message", "thread-edit-1", "--message", "Replacement"],
      register,
    );

    expect(submitEdit).toHaveBeenCalledWith({
      param: { id: "thread-edit-1" },
      json: {
        operationId: expect.any(String),
        input: [{ type: "text", text: "Replacement", mentions: [] }],
      },
    });
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-edit-1 message replaced; workspace changes were kept",
    );
  });

  it("room-cli thread edit-message preserves an agent caller when targeting another thread", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "thread-agent-caller");
    const submitEdit = vi.fn(async () => ({
      ok: true,
      operationId: "edit-op-server",
      requestSequence: 43,
    }));
    stubServerApi({
      "v1.threads.:id.edit-message.$post": submitEdit,
    });

    await runCommand(
      [
        "thread",
        "edit-message",
        "thread-edit-target",
        "--message",
        "Replacement",
        "--expected-request-sequence",
        "41",
      ],
      register,
    );

    expect(submitEdit).toHaveBeenCalledWith({
      param: { id: "thread-edit-target" },
      json: expect.objectContaining({
        senderThreadId: "thread-agent-caller",
      }),
    });
  });

  it("room-cli thread edit-message accepts an explicit stale-edit guard", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "thread-edit-self");
    const submitEdit = vi.fn(async () => ({
      ok: true,
      operationId: "edit-op-server",
      requestSequence: 43,
    }));
    stubServerApi({
      "v1.threads.:id.edit-message.$post": submitEdit,
    });

    await runCommand(
      [
        "thread",
        "edit-message",
        "--self",
        "--message",
        "Replacement",
        "--expected-request-sequence",
        "41",
        "--json",
      ],
      register,
    );

    expect(submitEdit).toHaveBeenCalledWith({
      param: { id: "thread-edit-self" },
      json: expect.objectContaining({ expectedRequestSequence: 41 }),
    });
    expect(
      JSON.parse(collectLogLines(vi.mocked(console.log)).join("\n")),
    ).toMatchObject({
      threadId: "thread-edit-self",
      ok: true,
      requestSequence: 43,
    });
  });

  it("room-cli thread edit-message rejects a partially numeric request sequence", async () => {
    const submitEdit = vi.fn();
    stubServerApi({ "v1.threads.:id.edit-message.$post": submitEdit });

    await expect(
      runCommand(
        [
          "thread",
          "edit-message",
          "thread-edit-1",
          "--message",
          "Replacement",
          "--expected-request-sequence",
          "41abc",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    expect(submitEdit).not.toHaveBeenCalled();
    expect(collectLogLines(vi.mocked(console.error))).toContain(
      "Error: --expected-request-sequence must be a non-negative integer.",
    );
  });

  it("room-cli thread pin sends the thread id from args", async () => {
    const pinnedThread = fixtures.makeThread({
      id: "thread-pin-1",
      projectId: "proj-1",
      providerId: "codex",
      pinnedAt: 1,
    });
    const pinPost = vi.fn(async () => pinnedThread);
    stubServerApi({ "v1.threads.:id.pin.$post": pinPost });

    await runCommand(["thread", "pin", "thread-pin-1"], register);

    expect(pinPost).toHaveBeenCalledWith({
      param: { id: "thread-pin-1" },
      json: {},
    });
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-pin-1 pinned",
    );
  });

  it("room-cli thread unpin --self resolves from ROOM_THREAD_ID", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "thread-unpin-1");
    const unpinnedThread = fixtures.makeThread({
      id: "thread-unpin-1",
      projectId: "proj-1",
      providerId: "codex",
      pinnedAt: null,
    });
    const unpinPost = vi.fn(async () => unpinnedThread);
    stubServerApi({ "v1.threads.:id.unpin.$post": unpinPost });

    await runCommand(["thread", "unpin", "--self"], register);

    expect(unpinPost).toHaveBeenCalledWith({
      param: { id: "thread-unpin-1" },
    });
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-unpin-1 unpinned",
    );
  });

  it("room-cli thread delete prompts before deleting", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-delete-1",
      projectId: "proj-1",
      providerId: "codex",
      status: "idle",
      title: "Delete me",
      createdAt: 1,
      updatedAt: 1,
    });
    const get = vi.fn(async () => thread);
    const deleteFn = vi.fn(async () => ({ ok: true }));
    stubServerApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.$delete": deleteFn,
    });
    readlineMocks.question.mockResolvedValue("yes");

    await runCommand(["thread", "delete", "thread-delete-1"], register);

    expect(get).toHaveBeenCalledWith({
      param: { id: "thread-delete-1" },
    });
    expect(deleteFn).toHaveBeenCalledWith({
      param: { id: "thread-delete-1" },
      json: { childThreadsConfirmed: false },
    });
    expect(readlineMocks.question).toHaveBeenCalled();
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-delete-1 deleted",
    );
  });

  it("room-cli thread delete cancels when confirmation is declined", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-delete-2",
      projectId: "proj-1",
      providerId: "codex",
      status: "idle",
      createdAt: 1,
      updatedAt: 1,
    });
    const get = vi.fn(async () => thread);
    const deleteFn = vi.fn(async () => ({ ok: true }));
    stubServerApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.$delete": deleteFn,
    });
    readlineMocks.question.mockResolvedValue("no");

    await runCommand(["thread", "delete", "thread-delete-2"], register);

    expect(deleteFn).not.toHaveBeenCalled();
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-delete-2 deletion cancelled",
    );
  });

  it("room-cli thread delete --yes skips confirmation (requires explicit id)", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-delete-3",
      projectId: "proj-1",
      providerId: "codex",
      status: "idle",
      createdAt: 1,
      updatedAt: 1,
    });
    const get = vi.fn(async () => thread);
    const deleteFn = vi.fn(async () => ({ ok: true }));
    stubServerApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.$delete": deleteFn,
    });

    await runCommand(
      ["thread", "delete", "thread-delete-3", "--yes"],
      register,
    );

    expect(readlineMocks.question).not.toHaveBeenCalled();
    expect(deleteFn).toHaveBeenCalledWith({
      param: { id: "thread-delete-3" },
      json: { childThreadsConfirmed: false },
    });
  });

  it("room-cli thread delete forwards explicit child-thread confirmation", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-delete-children",
      projectId: "proj-1",
      providerId: "codex",
      status: "idle",
      createdAt: 1,
      updatedAt: 1,
    });
    const get = vi.fn(async () => thread);
    const deleteFn = vi.fn(async () => ({ ok: true }));
    stubServerApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.$delete": deleteFn,
    });

    await runCommand(
      [
        "thread",
        "delete",
        "thread-delete-children",
        "--yes",
        "--confirm-child-threads",
      ],
      register,
    );

    expect(deleteFn).toHaveBeenCalledWith({
      param: { id: "thread-delete-children" },
      json: { childThreadsConfirmed: true },
    });
  });

  it("room-cli thread stop lets the server no-op when the thread is already idle", async () => {
    const get = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-stop-idle",
        projectId: "proj-1",
        providerId: "codex",
        status: "idle",
        createdAt: 1,
        updatedAt: 2,
      }),
    );
    const stopPost = vi.fn(async () => ({ ok: true }));
    stubServerApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.stop.$post": stopPost,
    });

    await runCommand(["thread", "stop", "thread-stop-idle"], register);

    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-stop-idle stopped",
    );
    expect(get).not.toHaveBeenCalled();
    expect(stopPost).toHaveBeenCalledTimes(1);
  });

  it("room-cli thread stop lets the server no-op when the thread is in error", async () => {
    const get = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-stop-error",
        projectId: "proj-1",
        providerId: "codex",
        status: "error",
        createdAt: 1,
        updatedAt: 2,
      }),
    );
    const stopPost = vi.fn(async () => ({ ok: true, cancelledRetries: 1 }));
    stubServerApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.stop.$post": stopPost,
    });

    await runCommand(["thread", "stop", "thread-stop-error"], register);

    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-stop-error stopped; cancelled 1 pending automatic retry",
    );
    expect(get).not.toHaveBeenCalled();
    expect(stopPost).toHaveBeenCalledTimes(1);
  });

  it("room-cli thread stop still stops active threads", async () => {
    const get = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-stop-active",
        projectId: "proj-1",
        providerId: "codex",
        status: "active",
        createdAt: 1,
        updatedAt: 2,
      }),
    );
    const stopPost = vi.fn(async () => ({ ok: true, cancelledRetries: 2 }));
    stubServerApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.stop.$post": stopPost,
    });

    await runCommand(["thread", "stop", "thread-stop-active"], register);

    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-stop-active stopped; cancelled 2 pending automatic retries",
    );
    expect(stopPost).toHaveBeenCalledTimes(1);

    vi.mocked(console.log).mockClear();
    await runCommand(
      ["thread", "stop", "thread-stop-active", "--json"],
      register,
    );
    expect(
      JSON.parse(collectLogLines(vi.mocked(console.log)).join("\n")),
    ).toEqual({
      ok: true,
      cancelledRetries: 2,
      threadId: "thread-stop-active",
    });
  });

  it("room-cli thread compact sends a keep-going follow-up unless --no-then", async () => {
    const post = vi.fn(async () => ({ ok: true }));
    stubServerApi({ "v1.threads.:id.compact.$post": post });

    await runCommand(["thread", "compact", "thread-compact"], register);
    await runCommand(
      ["thread", "compact", "thread-compact", "--no-then", "--json"],
      register,
    );
    expect(JSON.parse(collectLogLines(vi.mocked(console.log)).at(-1) ?? "")).toMatchObject({
      ok: true,
      note: expect.stringContaining("compacts now, or once its running turn ends"),
    });

    expect(post).toHaveBeenNthCalledWith(1, {
      param: { id: "thread-compact" },
      json: { then: expect.stringContaining("Keep going") },
    });
    expect(post).toHaveBeenNthCalledWith(2, {
      param: { id: "thread-compact" },
      json: {},
    });
  });

  it("room-cli thread clear invokes the context clear action", async () => {
    const post = vi.fn(async () => ({ ok: true }));
    stubServerApi({ "v1.threads.:id.context.clear.$post": post });

    await runCommand(["thread", "clear", "thread-clear"], register);

    expect(post).toHaveBeenCalledWith({ param: { id: "thread-clear" } });
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-clear context cleared",
    );
  });

  it.each([
    ["cancel-plan", "plan.cancel", "exited Plan mode"],
    ["clear-goal", "goal.clear", "cleared its Goal"],
  ])(
    "room-cli thread %s calls the authoritative banner action",
    async (command, route, output) => {
      const post = vi.fn(async () => ({ ok: true }));
      stubServerApi({ [`v1.threads.:id.${route}.$post`]: post });

      await runCommand(["thread", command, "thread-banner"], register);

      expect(post).toHaveBeenCalledWith({ param: { id: "thread-banner" } });
      expect(collectLogLines(vi.mocked(console.log))).toContain(
        `Thread thread-banner ${output}`,
      );
    },
  );
  it("room-cli thread retry defaults the turn and the reason at the boundary", async () => {
    const retryPost = vi.fn(async () => ({
      ok: true,
      delivery: "sent",
      turnRequestId: "creq_2222222222",
      attempt: 2,
    }));
    stubServerApi({ "v1.threads.:id.retry.$post": retryPost });

    await runCommand(["thread", "retry", "thread-retry-1"], register);

    // No `--turn` means "whichever turn failed", which the server resolves;
    // the reason is filled rather than sent as an absent field.
    expect(retryPost).toHaveBeenCalledWith({
      param: { id: "thread-retry-1" },
      json: { turnRequestId: null, sendAt: null, reason: "Retry" },
    });
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-retry-1 retrying turn creq_2222222222 (attempt 2)",
    );
  });

  it("room-cli thread retry names the turn, the instant and the reason when asked", async () => {
    const retryPost = vi.fn(async (_request: RetryRequest) => ({
      ok: true,
      delivery: "queued",
      turnRequestId: "creq_3333333333",
      attempt: 3,
      queuedMessageId: "queued_1",
      waitingOn: { kind: "time" },
      sendAt: 1,
    }));
    stubServerApi({ "v1.threads.:id.retry.$post": retryPost });

    await runCommand(
      [
        "thread",
        "retry",
        "thread-retry-2",
        "--turn",
        "creq_3333333333",
        "--send-at",
        "10m",
        "--reason",
        "Rate limited",
      ],
      register,
    );

    const call = retryPost.mock.calls[0]?.[0];
    expect(call?.param).toEqual({ id: "thread-retry-2" });
    expect(call?.json.turnRequestId).toBe("creq_3333333333");
    expect(call?.json.reason).toBe("Rate limited");
    // `--send-at` is the same grammar `room-cli thread tell` uses: a duration from
    // now becomes an absolute instant at the boundary.
    expect(call?.json.sendAt).toBeGreaterThan(Date.now());
    expect(collectLogLines(vi.mocked(console.log)).join("\n")).toContain(
      "retry of turn creq_3333333333 (attempt 3) queued",
    );
  });

  it("room-cli thread retry --fresh-session forwards it with the app's reason and refuses --send-at", async () => {
    const retryPost = vi.fn(async () => ({
      ok: true,
      delivery: "sent",
      turnRequestId: "creq_4444444444",
      attempt: 2,
    }));
    stubServerApi({ "v1.threads.:id.retry.$post": retryPost });

    await runCommand(
      ["thread", "retry", "thread-retry-3", "--fresh-session"],
      register,
    );
    expect(retryPost).toHaveBeenCalledWith({
      param: { id: "thread-retry-3" },
      json: {
        turnRequestId: null,
        sendAt: null,
        reason: "Start fresh",
        freshSession: true,
      },
    });

    // The server replaces the session on accept, so a scheduled one would replace it early.
    await expect(
      runCommand(
        [
          "thread",
          "retry",
          "thread-retry-3",
          "--fresh-session",
          "--send-at",
          "10m",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    expect(retryPost).toHaveBeenCalledTimes(1);
    expect(collectLogLines(vi.mocked(console.error)).join("\n")).toContain(
      "--fresh-session can't be combined with --send-at",
    );
  });

  it("room-cli thread teleport auto-targets Cloud threads to Local and defers Local --self", async () => {
    const cloudThread = fixtures.makeThread({
      id: "thr_cloud_1",
      projectId: "proj-1",
      providerId: "codex",
      executionTarget: "cloud",
    });
    const localThread = fixtures.makeThread({
      id: "thr_local_1",
      projectId: "proj-1",
      providerId: "codex",
      executionTarget: "local",
    });
    stubServerApi({
      "v1.threads.:id.$get": vi.fn(async ({ param }: { param: { id: string } }) =>
        param.id === "thr_cloud_1" ? cloudThread : localThread,
      ),
    });
    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(JSON.stringify({ conflicts: 0 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    await runCommand(["thread", "teleport", "thr_cloud_1"], register);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      action: "local",
    });

    vi.stubEnv("ROOM_THREAD_ID", "thr_local_1");
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            id: "",
            owner: "thr_local_1",
            phase: "checking",
            completed: 0,
            total: 0,
            deferred: true,
          }),
          { status: 202, headers: { "Content-Type": "application/json" } },
        ),
    );
    await runCommand(["thread", "teleport", "--self"], register);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      action: "start",
      defer: true,
    });
    expect(collectLogLines(vi.mocked(console.log)).join("\n")).toContain(
      "queued for when this turn ends",
    );
  });

  it("room-cli thread teleport rejects conflicting flags and --model with --to local", async () => {
    await expect(
      runCommand(
        ["thread", "teleport", "thr_1", "--to", "cloud", "--to-local"],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    expect(collectLogLines(vi.mocked(console.error)).join("\n")).toContain(
      "not both",
    );

    await expect(
      runCommand(
        ["thread", "teleport", "thr_1", "--to", "local", "--model", "gpt-5"],
        register,
      ),
    ).rejects.toThrow("process.exit:1");
    expect(collectLogLines(vi.mocked(console.error)).join("\n")).toContain(
      "--model and --reasoning only apply to Teleport to Cloud",
    );
  });
});
