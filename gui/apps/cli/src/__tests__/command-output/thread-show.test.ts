import { describe, expect, it, vi } from "vitest";
import * as domain from "@cloudroom/domain";
import type * as serverContract from "@cloudroom/server-contract";
import {
  setupCommandOutputTestEnvironment,
  collectLogLines,
  createClientMock,
  runCommand,
  stubServerApi,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import * as fixtures from "../helpers/command-output-fixtures.js";
import { registerThreadCommands } from "../../commands/thread/index.js";

describe("room-cli thread show command output", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerThreadCommands(program, () => "http://server");

  function makePullRequest(
    overrides: Partial<domain.ThreadPullRequest> = {},
  ): domain.ThreadPullRequest {
    return {
      number: 42,
      title: "Review thread show",
      state: "open",
      url: "https://github.com/example/bb/pull/42",
      baseRefName: "main",
      headRefName: "bb/thread-show-pr",
      updatedAt: "2026-06-24T12:00:00.000Z",
      checks: {
        state: "passing",
        totalCount: 3,
        passedCount: 3,
        failedCount: 0,
        pendingCount: 0,
      },
      review: {
        state: "review_required",
        reviewRequestCount: 1,
      },
      mergeability: {
        state: "mergeable",
        mergeStateStatus: "CLEAN",
        mergeable: "MERGEABLE",
      },
      attention: "ready_to_merge",
      ...overrides,
    };
  }

  it("room-cli thread show prints archived timestamp for archived threads", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-archived-1",
      projectId: "proj-1",
      providerId: "codex",
      status: "idle",
      archivedAt: 1_700_000_000_000,
      createdAt: 1,
      updatedAt: 2,
    });
    const get = vi.fn(async () => thread);
    const timelineGet = fixtures.makeEmptyTimelineGetMock();
    stubServerApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.timeline.$get": timelineGet,
    });

    await runCommand(["thread", "show", "thread-archived-1"], register);

    expect(get).toHaveBeenCalledWith({
      param: { id: "thread-archived-1" },
    });
    expect(timelineGet).toHaveBeenCalledWith(
      { param: { id: "thread-archived-1" }, query: { summaryOnly: "true" } },
      { init: { signal: expect.any(AbortSignal) } },
    );
    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines.some((line) => line.includes("Archived:"))).toBe(true);
  });

  it("room-cli thread show says why a Cloud thread is still pending (#1273)", async () => {
    const thread = fixtures.makeThread({ id: "thread-cloud-1", projectId: "proj-1", providerId: "codex", status: "pending", executionTarget: "cloud" });
    stubServerApi({ "v1.threads.:id.$get": vi.fn(async () => thread), "v1.threads.:id.timeline.$get": fixtures.makeEmptyTimelineGetMock() });
    const error = "Codex in Cloud didn't answer the login check. Cloudroom tries again by itself.";
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ model: "m", reasoning: "low", error, reconnecting: false }), { headers: { "Content-Type": "application/json" } }));

    await runCommand(["thread", "show", "thread-cloud-1"], register);

    expect(collectLogLines(vi.mocked(console.log))).toContain(`  Cloud: ${error}`);
  });

  it("room-cli thread show keeps the saved-message count next to a restore notice (#4202)", async () => {
    const thread = fixtures.makeThread({ id: "thread-cloud-3", projectId: "proj-1", providerId: "codex", status: "idle", executionTarget: "cloud" });
    stubServerApi({ "v1.threads.:id.$get": vi.fn(async () => thread), "v1.threads.:id.timeline.$get": fixtures.makeEmptyTimelineGetMock() });
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ model: "m", reasoning: "low", waiting: "Restoring this thread's sandbox.", undelivered: 1 }), { headers: { "Content-Type": "application/json" } }));

    await runCommand(["thread", "show", "thread-cloud-3", "--no-pr"], register);

    expect(collectLogLines(vi.mocked(console.log))).toContain("  Cloud: Restoring this thread's sandbox. 1 message is saved and on the way to the agent; don't resend");
  });

  it.each([{ error: null, reconnecting: false }, {}])("room-cli thread show --json adds no cloud key to a healthy Cloud thread (%j)", async (fields) => {
    const thread = fixtures.makeThread({ id: "thread-cloud-2", projectId: "proj-1", providerId: "codex", status: "idle", executionTarget: "cloud" });
    stubServerApi({ "v1.threads.:id.$get": vi.fn(async () => thread), "v1.threads.:id.timeline.$get": fixtures.makeEmptyTimelineGetMock() });
    vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify({ model: "m", reasoning: "low", ...fields }), { headers: { "Content-Type": "application/json" } }));

    await runCommand(["thread", "show", "thread-cloud-2", "--json", "--no-pr"], register);

    expect(JSON.parse(collectLogLines(vi.mocked(console.log))[0]!)).not.toHaveProperty("cloud");
  });

  it("room-cli thread show prints pinned timestamp for pinned threads", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-pinned-1",
      projectId: "proj-1",
      providerId: "codex",
      status: "idle",
      pinnedAt: 1_700_000_000_000,
      createdAt: 1,
      updatedAt: 2,
    });
    const get = vi.fn(async () => thread);
    const timelineGet = fixtures.makeEmptyTimelineGetMock();
    stubServerApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.timeline.$get": timelineGet,
    });

    await runCommand(["thread", "show", "thread-pinned-1"], register);

    const lines = collectLogLines(vi.mocked(console.log));
    expect(lines.some((line) => line.includes("Pinned:"))).toBe(true);
  });

  it("room-cli thread show --self resolves from ROOM_THREAD_ID", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "thread-show-self");
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-show-self",
      projectId: "proj-1",
      providerId: "codex",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const get = vi.fn(async () => thread);
    const timelineGet = fixtures.makeEmptyTimelineGetMock();
    stubServerApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.timeline.$get": timelineGet,
    });

    await runCommand(["thread", "show", "--self"], register);

    expect(get).toHaveBeenCalledWith({
      param: { id: "thread-show-self" },
    });
    expect(collectLogLines(vi.mocked(console.error))).toEqual([]);
  });

  it("room-cli thread show --work-status prints non-git environment message", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-show-work-status",
      projectId: "proj-1",
      providerId: "codex",
      environmentId: "env-work-status",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const environment = fixtures.makeEnvironment({
      id: "env-work-status",
      projectId: "proj-1",
      hostId: "host-1",
      isGitRepo: false,
      createdAt: 1,
      updatedAt: 2,
    });
    const get = vi.fn(async () => thread);
    const environmentGet = vi.fn(async () => environment);
    const statusGet = vi.fn(async () => ({
      outcome: "not_applicable",
      reason: "non_git_environment",
      message: "Workspace is not a Git repository.",
    }));
    const pullRequestGet = vi.fn(async () => ({ outcome: "absent" }));
    const timelineGet = fixtures.makeEmptyTimelineGetMock();
    stubServerApi({
      "v1.environments.:id.$get": environmentGet,
      "v1.environments.:id.pull-request.$get": pullRequestGet,
      "v1.environments.:id.status.$get": statusGet,
      "v1.threads.:id.$get": get,
      "v1.threads.:id.timeline.$get": timelineGet,
    });

    await runCommand(
      ["thread", "show", "thread-show-work-status", "--work-status"],
      register,
    );

    expect(statusGet).toHaveBeenCalledWith({
      param: { id: "env-work-status" },
      query: { mergeBaseBranch: "main" },
    });
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Work status: Workspace is not a Git repository.",
    );
  });

  it("room-cli thread show rejects combining a thread id with --self", async () => {
    vi.stubEnv("ROOM_THREAD_ID", "thread-show-self");

    await expect(
      runCommand(["thread", "show", "thread-explicit", "--self"], register),
    ).rejects.toThrow("process.exit:1");

    expect(collectLogLines(vi.mocked(console.error))).toContain(
      "Error: Cannot combine a thread ID argument with --self.",
    );
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      "created",
      "thr_made",
      "Request ID req-1 made thread @thread:thr_made (idle). Details: room-cli thread show thr_made",
    ],
    [
      "creating",
      null,
      "Cloudroom is still creating the thread for request ID req-1. Check again in a few seconds.",
    ],
    [
      "deleted",
      "thr_gone",
      "Request ID req-1 made thread thr_gone, which was deleted. A spawn with this request ID is refused; give the next one a new ID.",
    ],
    [
      "none",
      null,
      "Request ID req-1 made no thread in project proj-1, and Cloudroom is not making one.",
    ],
  ] as const)(
    "room-cli thread show --request-id says what a %s request made, without spawning (#3556)",
    async (state, threadId, line) => {
      const thread =
        state === "created"
          ? fixtures.makeThread({
              id: "thr_made",
              projectId: "proj-1",
              providerId: "codex",
              status: "idle",
            })
          : null;
      const lookup = vi.fn(async () => ({ state, threadId, thread }));
      stubServerApi({ "v1.threads.by-request-id.$get": lookup });

      await runCommand(
        ["thread", "show", "--request-id", "req-1", "--project", "proj-1"],
        register,
      );

      expect(lookup).toHaveBeenCalledWith({
        query: { projectId: "proj-1", requestId: "req-1" },
      });
      expect(collectLogLines(vi.mocked(console.log))).toEqual([line]);
    },
  );

  it("room-cli thread show --request-id --json prints the lookup (#3556)", async () => {
    stubServerApi({
      "v1.threads.by-request-id.$get": vi.fn(async () => ({
        state: "none",
        threadId: null,
        thread: null,
      })),
    });

    await runCommand(
      [
        "thread",
        "show",
        "--request-id",
        "req-1",
        "--project",
        "proj-1",
        "--json",
      ],
      register,
    );

    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
    ).toEqual({
      requestId: "req-1",
      projectId: "proj-1",
      state: "none",
      threadId: null,
      thread: null,
    });
  });

  it.each([
    [["--request-id", "req-1"], "--request-id requires --project <id>."],
    [
      ["thr_x", "--request-id", "req-1", "--project", "proj-1"],
      "Cannot combine --request-id with a thread ID or --self.",
    ],
    [
      ["thr_x", "--project", "proj-1"],
      "--project is only used with --request-id.",
    ],
  ])("room-cli thread show %j is refused (#3556)", async (args, message) => {
    await expect(
      runCommand(["thread", "show", ...args], register),
    ).rejects.toThrow("process.exit:1");

    expect(collectLogLines(vi.mocked(console.error))).toContain(
      `Error: ${message}`,
    );
  });

  it("room-cli thread show --git-diff uses the environment base branch before the repository default", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-show-diff-base",
      projectId: "proj-1",
      providerId: "codex",
      environmentId: "env-diff-base",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const environment = fixtures.makeEnvironment({
      id: "env-diff-base",
      projectId: "proj-1",
      hostId: "host-1",
      baseBranch: "release",
      defaultBranch: "main",
      mergeBaseBranch: null,
      createdAt: 1,
      updatedAt: 2,
    });
    const gitDiff: domain.ThreadGitDiffResponse = {
      diff: "",
      files: "M\tsrc/file.ts\n",
      mergeBaseRef: "abc1234",
      shortstat: " 1 file changed, 1 insertion(+)",
      truncated: false,
    };
    const get = vi.fn(async () => thread);
    const environmentGet = vi.fn(async () => environment);
    const diffResponse: serverContract.EnvironmentDiffResponse = {
      outcome: "available",
      diff: gitDiff,
    };
    const diffGet = vi.fn(async () => diffResponse);
    const pullRequestGet = vi.fn(async () => ({ outcome: "absent" }));
    const timelineGet = fixtures.makeEmptyTimelineGetMock();
    stubServerApi({
      "v1.environments.:id.$get": environmentGet,
      "v1.environments.:id.diff.$get": diffGet,
      "v1.environments.:id.pull-request.$get": pullRequestGet,
      "v1.threads.:id.$get": get,
      "v1.threads.:id.timeline.$get": timelineGet,
    });

    await runCommand(
      ["thread", "show", "thread-show-diff-base", "--git-diff"],
      register,
    );

    expect(diffGet).toHaveBeenCalledWith({
      param: { id: "env-diff-base" },
      query: {
        mergeBaseBranch: "release",
        target: "all",
      },
    });
  });

  it("room-cli thread show --git-diff renders an available uncommitted diff response", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-show-uncommitted-diff",
      projectId: "proj-1",
      providerId: "codex",
      environmentId: "env-uncommitted-diff",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const environment = fixtures.makeEnvironment({
      id: "env-uncommitted-diff",
      projectId: "proj-1",
      hostId: "host-1",
      createdAt: 1,
      updatedAt: 2,
    });
    const diffResponse: serverContract.EnvironmentDiffResponse = {
      outcome: "available",
      diff: {
        diff: "diff --git a/smoke.txt b/smoke.txt\nnew file mode 100644\n",
        files: "A\tsmoke.txt\n",
        mergeBaseRef: null,
        shortstat: "1 file changed\n",
        truncated: false,
      },
    };
    const get = vi.fn(async () => thread);
    const environmentGet = vi.fn(async () => environment);
    const diffGet = vi.fn(async () => diffResponse);
    const pullRequestGet = vi.fn(async () => ({ outcome: "absent" }));
    const timelineGet = fixtures.makeEmptyTimelineGetMock();
    stubServerApi({
      "v1.environments.:id.$get": environmentGet,
      "v1.environments.:id.diff.$get": diffGet,
      "v1.environments.:id.pull-request.$get": pullRequestGet,
      "v1.threads.:id.$get": get,
      "v1.threads.:id.timeline.$get": timelineGet,
    });

    await runCommand(
      [
        "thread",
        "show",
        "thread-show-uncommitted-diff",
        "--git-diff",
        "--diff-target",
        "uncommitted",
      ],
      register,
    );

    expect(diffGet).toHaveBeenCalledWith({
      param: { id: "env-uncommitted-diff" },
      query: {
        target: "uncommitted",
      },
    });
    const output = collectLogLines(vi.mocked(console.log)).join("\n");
    expect(output).toContain("Git diff:");
    expect(output).toContain("A\tsmoke.txt");
    expect(output).toContain("Summary: 1 file changed");
    expect(output).toContain("diff --git a/smoke.txt b/smoke.txt");
  });

  it("room-cli thread show prints pull request details for the thread environment", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-show-pr",
      projectId: "proj-1",
      providerId: "codex",
      environmentId: "env-show-pr",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const environment = fixtures.makeEnvironment({
      id: "env-show-pr",
      projectId: "proj-1",
      hostId: "host-1",
      branchName: "bb/thread-show-pr",
      createdAt: 1,
      updatedAt: 2,
    });
    const pullRequest = makePullRequest({
      title: "Show pull requests in thread show",
      attention: "ready_to_merge",
    });
    const get = vi.fn(async () => thread);
    const environmentGet = vi.fn(async () => environment);
    const pullRequestGet = vi.fn(async () => ({
      outcome: "available",
      pullRequest,
    }));
    const timelineGet = fixtures.makeEmptyTimelineGetMock();
    stubServerApi({
      "v1.environments.:id.$get": environmentGet,
      "v1.environments.:id.pull-request.$get": pullRequestGet,
      "v1.threads.:id.$get": get,
      "v1.threads.:id.timeline.$get": timelineGet,
    });

    await runCommand(["thread", "show", "thread-show-pr"], register);

    expect(pullRequestGet).toHaveBeenCalledWith(
      { param: { id: "env-show-pr" } },
      { init: { signal: expect.any(AbortSignal) } },
    );
    const output = collectLogLines(vi.mocked(console.log)).join("\n");
    expect(output.indexOf("Environment:")).toBeLessThan(
      output.indexOf("Pull request:"),
    );
    expect(output).toContain(
      "Pull request: #42 open - Show pull requests in thread show",
    );
    expect(output).toContain("#42 open - Show pull requests in thread show");
    expect(output).toContain("https://github.com/example/bb/pull/42");
    expect(output).toContain("Branch:       bb/thread-show-pr -> main");
    expect(output).toContain(
      "Checks:       passing (3 passed, 0 failed, 0 pending, 3 total)",
    );
    expect(output).toContain("Review:       review_required (1 requested)");
    expect(output).toContain("Merge:        mergeable");
  });

  it("room-cli thread show reports a failed pull request lookup distinctly from none", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-show-pr-down",
      projectId: "proj-1",
      providerId: "codex",
      environmentId: "env-show-pr-down",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const environment = fixtures.makeEnvironment({
      id: "env-show-pr-down",
      projectId: "proj-1",
      hostId: "host-1",
      createdAt: 1,
      updatedAt: 2,
    });
    const get = vi.fn(async () => thread);
    const environmentGet = vi.fn(async () => environment);
    const pullRequestGet = vi.fn(async () => ({
      outcome: "unavailable",
      message: "gh pr view failed: authentication required",
    }));
    const timelineGet = fixtures.makeEmptyTimelineGetMock();
    stubServerApi({
      "v1.environments.:id.$get": environmentGet,
      "v1.environments.:id.pull-request.$get": pullRequestGet,
      "v1.threads.:id.$get": get,
      "v1.threads.:id.timeline.$get": timelineGet,
    });

    await runCommand(["thread", "show", "thread-show-pr-down"], register);

    const output = collectLogLines(vi.mocked(console.log)).join("\n");
    expect(output).toContain("Pull request: unavailable");
    expect(output).toContain("gh pr view failed: authentication required");
    expect(output).not.toContain("Pull request: none");
  });

  it("room-cli thread show --json includes pull request details", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-json-show-pr",
      projectId: "proj-1",
      providerId: "codex",
      environmentId: "env-json-show-pr",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const environment = fixtures.makeEnvironment({
      id: "env-json-show-pr",
      projectId: "proj-1",
      hostId: "host-1",
      createdAt: 1,
      updatedAt: 2,
    });
    const pullRequest = makePullRequest();
    const get = vi.fn(async () => thread);
    const environmentGet = vi.fn(async () => environment);
    const pullRequestGet = vi.fn(async () => ({
      outcome: "available",
      pullRequest,
    }));
    const timelineGet = fixtures.makeEmptyTimelineGetMock();
    stubServerApi({
      "v1.environments.:id.$get": environmentGet,
      "v1.environments.:id.pull-request.$get": pullRequestGet,
      "v1.threads.:id.$get": get,
      "v1.threads.:id.default-execution-options.$get": vi.fn(async () => null),
      "v1.threads.:id.timeline.$get": timelineGet,
    });

    await runCommand(
      ["thread", "show", "thread-json-show-pr", "--json"],
      register,
    );

    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
    ).toEqual({
      thread,
      execution: null,
      environment: {
        ...environment,
        pullRequest: {
          status: "available",
          pullRequest,
        },
      },
      pendingTodos: null,
    });
  });

  it("room-cli thread show --no-pr skips the pull request lookup", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-show-no-pr",
      projectId: "proj-1",
      providerId: "codex",
      environmentId: "env-show-no-pr",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const environment = fixtures.makeEnvironment({
      id: "env-show-no-pr",
      projectId: "proj-1",
      hostId: "host-1",
      createdAt: 1,
      updatedAt: 2,
    });
    const pullRequestGet = vi.fn(() => new Promise<never>(() => {}));
    stubServerApi({
      "v1.environments.:id.$get": vi.fn(async () => environment),
      "v1.environments.:id.pull-request.$get": pullRequestGet,
      "v1.threads.:id.$get": vi.fn(async () => thread),
      "v1.threads.:id.timeline.$get": fixtures.makeEmptyTimelineGetMock(),
    });

    await runCommand(
      ["thread", "show", "thread-show-no-pr", "--json", "--no-pr"],
      register,
    );

    expect(pullRequestGet).not.toHaveBeenCalled();
    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])).environment
        .pullRequest,
    ).toEqual({ status: "skipped", pullRequest: null });
  });

  it.each(["starting", "active"] as const)(
    "room-cli thread show prints a %s thread when every detail read stalls (#2446)",
    async (status) => {
      const thread = fixtures.makeThread({
        id: "thread-show-slow",
        projectId: "proj-1",
        providerId: "codex",
        environmentId: "env-show-slow",
        status,
      });
      // Each detail read answers only when its deadline aborts it, like a busy server behind Connect.
      const stalled = vi.fn(
        (_args: unknown, options?: { init?: { signal?: AbortSignal } }) =>
          new Promise<never>((_resolve, reject) =>
            options?.init?.signal?.addEventListener("abort", () =>
              reject(options.init?.signal?.reason),
            ),
          ),
      );
      const deadline = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
      stubServerApi({
        "v1.threads.:id.$get": vi.fn(async () => thread),
        "v1.environments.:id.$get": stalled,
        "v1.environments.:id.pull-request.$get": stalled,
        "v1.threads.:id.timeline.$get": stalled,
        "v1.threads.:id.default-execution-options.$get": stalled,
        "v1.threads.:id.output.$get": stalled,
      });

      const shown = runCommand(
        ["thread", "show", "thread-show-slow", "--json"],
        register,
      );
      // All at once, and the environment only once, so the deadline bounds the whole command.
      await vi.waitFor(() =>
        expect(stalled).toHaveBeenCalledTimes(status === "active" ? 5 : 4),
      );
      deadline.abort(
        new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        ),
      );
      await shown;

      expect(
        JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
      ).toEqual({
        thread,
        execution: null,
        // A failed lookup says why instead of passing for a thread with no model (#3764).
        executionError: expect.stringContaining("timeout"),
        environment: null,
        pendingTodos: null,
      });
    },
  );

  it("room-cli thread show --json prints the thread in status payload format", async () => {
    const thread: domain.Thread = fixtures.makeThread({
      id: "thread-json-show",
      projectId: "proj-1",
      providerId: "codex",
      status: "idle",
      createdAt: 1,
      updatedAt: 2,
    });
    const get = vi.fn(async () => thread);
    const timelineGet = fixtures.makeEmptyTimelineGetMock();
    stubServerApi({
      "v1.threads.:id.$get": get,
      "v1.threads.:id.default-execution-options.$get": vi.fn(async () => ({
        model: "gpt-5",
        permissionMode: "accept-edits",
        reasoningLevel: "high",
        serviceTier: "fast",
        source: "client/turn/requested",
      })),
      "v1.threads.:id.timeline.$get": timelineGet,
    });

    await runCommand(
      ["thread", "show", "thread-json-show", "--json"],
      register,
    );

    expect(
      JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])),
    ).toEqual({
      thread,
      // The permission mode a parent or machine limit may have lowered (#3764).
      execution: {
        model: "gpt-5",
        reasoningLevel: "high",
        permissionMode: "accept-edits",
        serviceTier: "fast",
      },
      environment: null,
      pendingTodos: null,
    });
  });
});
