import { describe, expect, it, vi } from "vitest";
import * as domain from "@cloudroom/domain";
import {
  setupCommandOutputTestEnvironment,
  collectLogLines,
  runCommand,
  stubServerApi,
} from "../helpers/command-output-harness.js";
import type { CommandRegistrar } from "../helpers/command-output-harness.js";
import * as fixtures from "../helpers/command-output-fixtures.js";
import { registerThreadCommands } from "../../commands/thread/index.js";

describe("room-cli thread wait command output", () => {
  setupCommandOutputTestEnvironment();

  const register: CommandRegistrar = (program) =>
    registerThreadCommands(program, () => "http://server");

  it("room-cli thread wait defaults to waiting for idle", async () => {
    const get = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-wait-default",
        projectId: "proj-1",
        providerId: "codex",
        status: "idle",
        createdAt: 1,
        updatedAt: 2,
      }),
    );
    stubServerApi({ "v1.threads.:id.$get": get });

    await runCommand(["thread", "wait", "thread-wait-default"], register);

    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-wait-default reached status idle.",
    );
  });

  it("room-cli thread wait --status succeeds when the thread is already at the requested status", async () => {
    const get = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-wait",
        projectId: "proj-1",
        providerId: "codex",
        status: "idle",
        createdAt: 1,
        updatedAt: 2,
      }),
    );
    stubServerApi({ "v1.threads.:id.$get": get });

    await runCommand(
      ["thread", "wait", "thread-wait", "--status", "idle"],
      register,
    );

    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-wait reached status idle.",
    );
  });

  it.each([
    // #1111: idle with a queued (or claimed, dispatching) follow-up is the gap
    // before it starts; the deadline still bounds a row that never starts.
    // Reads are "status queued dispatching"; the last one repeats.
    { timeout: "5", poll: "1", reads: ["idle 1 0", "active 0 0", "idle 0 0"] },
    {
      timeout: "5",
      poll: "1",
      reads: ["idle 1 0", "idle 0 1", "active 0 0", "idle 0 0"],
    },
    { timeout: "0", poll: "1", reads: ["idle 1 0"] },
    { timeout: "1", poll: "10000", reads: ["idle 1 0", "idle 1 0"] },
  ])("thread wait --timeout $timeout reads $reads", async (row) => {
    const get = vi.fn(async () => {
      const i = Math.min(get.mock.calls.length, row.reads.length) - 1;
      const [status, queued, dispatching] = row.reads[i]!.split(" ");
      return {
        id: "t",
        status,
        queuedMessageCount: Number(queued),
        dispatchingMessageCount: Number(dispatching),
      };
    });
    stubServerApi({ "v1.threads.:id.$get": get });
    const args = ["--timeout", row.timeout, "--poll-interval", row.poll];
    await runCommand(["thread", "wait", "t", ...args], register);
    expect(get).toHaveBeenCalledTimes(row.reads.length);
  });

  it("room-cli thread wait --children prints each settled child, and exits 2 while one still works", async () => {
    const child = (id: string, status: "idle" | "error" | "active") =>
      fixtures.makeThread({
        id,
        projectId: "proj-1",
        providerId: "codex",
        status,
        title: id,
        createdAt: 1,
        updatedAt: 2,
      });
    const list = vi.fn(async () => [
      child("child-done", "idle"),
      child("child-failed", "error"),
    ]);
    // A silent child's line drops Codex's clipped 403 page (no </html>) but keeps what to do (#977, #2601).
    // A page clipped with nothing after it (Pi's Mistral adapter) runs to the end of the text.
    const page = `<!DOCTYPE html><html><head><title>Just a moment...</title><style>${"x".repeat(1_000)}...`;
    stubServerApi({
      "v1.threads.$get": list,
      "v1.threads.:id.output.$get": async ({
        param,
      }: {
        param: { id: string };
      }) => ({
        output: null,
        error: `The provider has made no progress for 10 minutes, only 3 retries (last: ${param.id === "child-clipped" ? `HTTP 502: ${page}` : `Reconnecting... 2/5: unexpected status 403 Forbidden: ${page}, url: https://chatgpt.com/backend-api/codex/responses, cf-ray: 9a6f1c2d3e4b5a69-FRA, request id: req_1`}). It may be stalled. Stop the thread, then send the message again.`,
      }),
    });
    // A brief connection reset is retried instead of ending the wait (#2283).
    list.mockRejectedValueOnce(
      new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }),
    );

    await runCommand(["thread", "wait", "parent", "--children"], register);

    expect(collectLogLines(vi.mocked(console.log))).toEqual([
      `${"done".padEnd(11)}  @thread:child-done  child-done`,
      `${"failed".padEnd(11)}  @thread:child-failed  child-failed`,
    ]);

    list.mockResolvedValue([
      child("child-busy", "active"),
      child("child-clipped", "active"),
    ]);
    await expect(
      runCommand(
        ["thread", "wait", "parent", "--children", "--timeout", "0"],
        register,
      ),
    ).rejects.toThrow("process.exit:2");
    const [warning, clipped] = collectLogLines(vi.mocked(console.log)).filter(
      (line) => line.includes("no progress"),
    );
    expect(warning).not.toContain("xxx");
    expect(warning).toMatch(
      /request id: req_1\)\. It may be stalled\. Stop the thread, then send the message again\. \(room-cli thread stop child-busy\)$/u,
    );
    expect(clipped).toBe(
      `             The provider has made no progress for 10 minutes, only 3 retries (last: HTTP 502: [HTML page "Just a moment..." omitted]). It may be stalled. Stop the thread, then send the message again. (room-cli thread stop child-clipped)`,
    );
  });

  it("room-cli thread wait --children waits out a server restart, but not a server that never answered (#3872)", async () => {
    const child = (status: "idle" | "active") =>
      fixtures.makeThread({
        id: "child-1",
        projectId: "proj-1",
        providerId: "codex",
        status,
        title: "child-1",
      });
    const refused = () =>
      new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } });
    const list = vi.fn().mockRejectedValueOnce(refused());
    stubServerApi({ "v1.threads.$get": list });
    await expect(
      runCommand(["thread", "wait", "parent", "--children"], register),
    ).rejects.toThrow("process.exit:1");
    expect(list).toHaveBeenCalledTimes(1);

    list
      .mockResolvedValueOnce([child("active")])
      .mockRejectedValueOnce(refused())
      .mockResolvedValueOnce([child("idle")]);
    await runCommand(
      ["thread", "wait", "parent", "--children", "--poll-interval", "1"],
      register,
    );
    expect(list).toHaveBeenCalledTimes(4);
    expect(collectLogLines(vi.mocked(console.log))).toEqual([
      `${"done".padEnd(11)}  @thread:child-1  child-1`,
    ]);
  });

  it("room-cli thread wait --status exits with timeout code when the status is not reached", async () => {
    const get = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-wait-timeout",
        projectId: "proj-1",
        providerId: "codex",
        status: "active",
        createdAt: 1,
        updatedAt: 2,
      }),
    );
    stubServerApi({ "v1.threads.:id.$get": get });

    await expect(
      runCommand(
        [
          "thread",
          "wait",
          "thread-wait-timeout",
          "--status",
          "idle",
          "--timeout",
          "0",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:2");
  });

  it("room-cli thread wait --status idle fails fast when the thread is stuck in error", async () => {
    const get = vi.fn(async () =>
      fixtures.makeThread({
        id: "thread-wait-error",
        projectId: "proj-1",
        providerId: "codex",
        status: "error",
        createdAt: 1,
        updatedAt: 2,
      }),
    );
    stubServerApi({ "v1.threads.:id.$get": get });

    await expect(
      runCommand(
        ["thread", "wait", "thread-wait-error", "--status", "idle"],
        register,
      ),
    ).rejects.toThrow("process.exit:4");

    expect(collectLogLines(vi.mocked(console.error))).toContain(
      "Error: Thread thread-wait-error is in status error and will not reach idle by waiting alone. Inspect it with 'room-cli thread show thread-wait-error' and recover by sending a follow-up.",
    );
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("room-cli thread wait --event reports server errors instead of schema errors", async () => {
    const waitGet = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ code: "not_found", message: "Thread not found" }),
          {
            status: 404,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );
    stubServerApi({ "v1.threads.:id.events.wait.$get": waitGet });

    await expect(
      runCommand(
        [
          "thread",
          "wait",
          "thread-404",
          "--event",
          "turn/completed",
          "--timeout",
          "5",
        ],
        register,
      ),
    ).rejects.toThrow("process.exit:1");

    const errorLines = collectLogLines(vi.mocked(console.error));
    const hasServerError = errorLines.some(
      (line) => line.includes("404") && !line.includes("ZodError"),
    );
    expect(hasServerError).toBe(true);
  });

  it("room-cli thread wait --event --timeout 0 returns immediately when event exists", async () => {
    const waitGet = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ...domain.buildThreadEventRow({
              id: "evt-1",
              scope: domain.turnScope("turn-1"),
              threadId: "thread-t0",
              seq: 3,
              createdAt: Date.now(),
              event: {
                type: "turn/completed",
                threadId: "thread-t0",
                providerThreadId: "provider-thread-t0",
                turnId: "turn-1",
                scope: domain.turnScope("turn-1"),
                status: "completed",
              },
            }),
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );
    stubServerApi({ "v1.threads.:id.events.wait.$get": waitGet });

    await runCommand(
      [
        "thread",
        "wait",
        "thread-t0",
        "--event",
        "turn/completed",
        "--timeout",
        "0",
      ],
      register,
    );

    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread thread-t0 observed event turn/completed at seq 3.",
    );
  });

  it("room-cli thread wait --event asks for less than Connect's 30 s and retries its 504 (#2446)", async () => {
    const row = {
      id: "e",
      scope: { kind: "turn", turnId: "u" },
      threadId: "t",
      seq: 4,
      createdAt: 1,
      type: "turn/completed",
      data: { providerThreadId: "p", turnId: "u", status: "completed" },
    };
    const waitGet = vi.fn(async (_args: { query: { waitMs: string } }) =>
      Response.json(row),
    );
    waitGet.mockResolvedValueOnce(
      new Response("cloudroom: timed out waiting for the tunnel client\n", {
        status: 504,
      }),
    );
    stubServerApi({ "v1.threads.:id.events.wait.$get": waitGet });

    await runCommand(
      ["thread", "wait", "t", "--event", "turn/completed", "--timeout", "55"],
      register,
    );

    expect(waitGet.mock.calls.map(([args]) => args.query.waitMs)).toEqual([
      "20000",
      "20000",
    ]);
    expect(collectLogLines(vi.mocked(console.log))).toContain(
      "Thread t observed event turn/completed at seq 4.",
    );
  });
});
