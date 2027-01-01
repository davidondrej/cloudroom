import { setTimeout as sleep } from "node:timers/promises";
import { createThread, getThread, listEvents, markThreadDeleted } from "@cloudroom/db";
import type { EnvironmentRow } from "@cloudroom/db";
import type { Thread } from "@cloudroom/domain";
import { describe, expect, it } from "vitest";
import {
  finalizeStoppedThread,
  hasLiveThreadStopInFlight,
  requestThreadStorageDeletion,
  requestThreadStopForCurrentState,
  stopThreadForCurrentState,
} from "../../src/services/threads/thread-lifecycle.js";
import { archiveThreadAndChildren } from "../../src/services/threads/thread-archive.js";
import {
  internalAuthHeaders,
  listQueuedThreadCommands,
  reportQueuedCommandError,
  reportQueuedCommandSuccess,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import {
  seedEnvironment,
  seedHost,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

interface ActiveThreadStopFixture {
  environment: EnvironmentRow;
  sessionId: string;
  thread: Thread;
}

interface SeedActiveThreadStopFixtureArgs {
  harness: TestAppHarness;
  status?: Thread["status"];
  value: number;
}

interface WaitForStopRpcIdleArgs {
  threadId: string;
}

function seedActiveThreadStopFixture(
  args: SeedActiveThreadStopFixtureArgs,
): ActiveThreadStopFixture {
  const { host, session } = seedHostSession(args.harness.deps, {
    id: `host-thread-stop-retry-${args.value}`,
  });
  const { project } = seedProjectWithSource(args.harness.deps, {
    hostId: host.id,
    path: `/tmp/thread-stop-retry-${args.value}`,
  });
  const environment = seedEnvironment(args.harness.deps, {
    hostId: host.id,
    projectId: project.id,
    path: `/tmp/thread-stop-retry-${args.value}`,
    status: "ready",
  });
  const thread = seedThread(args.harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
    status: args.status ?? "active",
  });

  return { environment, sessionId: session.id, thread };
}

async function waitForStopRpcIdle(args: WaitForStopRpcIdleArgs): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    if (!hasLiveThreadStopInFlight(args.threadId)) {
      return;
    }
    await sleep(10);
  }

  throw new Error("Timed out waiting for live thread stop RPC to settle");
}

describe("thread stop dispatch", () => {
  it("keeps a deleted thread tombstone until storage deletion succeeds", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedActiveThreadStopFixture({
        harness,
        value: 5,
      });
      markThreadDeleted(harness.db, harness.hub, { threadId: thread.id });

      requestThreadStorageDeletion(harness.deps, thread, environment);
      const failedDelete = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.storage.delete" &&
          command.threadId === thread.id,
      );
      expect(getThread(harness.db, thread.id)).toMatchObject({
        deletedAt: expect.any(Number),
        storageDeletedAt: null,
      });

      await reportQueuedCommandError(harness, failedDelete, {
        errorCode: "test_storage_delete_failure",
        errorMessage: "Test storage delete failure",
      });
      await sleep(10);
      expect(getThread(harness.db, thread.id)).toMatchObject({
        storageDeletedAt: null,
      });

      requestThreadStorageDeletion(harness.deps, thread, environment);
      const successfulDelete = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.storage.delete" &&
          command.threadId === thread.id,
      );
      await reportQueuedCommandSuccess(harness, successfulDelete, {
        providerCheckpointId: null,
      });

      expect(getThread(harness.db, thread.id)).toBeNull();
    });
  });

  it("keeps attached storage pending when its environment is unavailable", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedActiveThreadStopFixture({ harness, value: 6 });
      markThreadDeleted(harness.db, harness.hub, { threadId: thread.id });

      requestThreadStorageDeletion(harness.deps, thread, null);

      expect(getThread(harness.db, thread.id)).toMatchObject({
        deletedAt: expect.any(Number),
        storageDeletedAt: null,
      });
      expect(
        listQueuedThreadCommands(harness, "thread.storage.delete", thread.id),
      ).toHaveLength(0);
    });
  });

  it("does not re-dispatch the stop after a live stop RPC failure", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedActiveThreadStopFixture({
        harness,
        value: 1,
      });

      requestThreadStopForCurrentState(harness.deps, thread, environment);

      const stopCommand = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.stop" && command.threadId === thread.id,
      );
      expect(hasLiveThreadStopInFlight(thread.id)).toBe(true);
      expect(getThread(harness.db, thread.id)).toMatchObject({
        status: "stopping",
      });

      await reportQueuedCommandError(harness, stopCommand, {
        errorCode: "test_thread_stop_failure",
        errorMessage: "Test live stop failure",
      });
      await waitForStopRpcIdle({ threadId: thread.id });

      expect(hasLiveThreadStopInFlight(thread.id)).toBe(false);
      expect(getThread(harness.db, thread.id)).toMatchObject({
        status: "stopping",
      });
      expect(
        listQueuedThreadCommands(harness, "thread.stop", thread.id),
      ).toHaveLength(0);
    });
  });

  it("keeps a thread stopping and says so when one more stop can't confirm it (#917)", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedActiveThreadStopFixture({
        harness,
        value: 9,
      });
      const stop = () =>
        stopThreadForCurrentState(
          harness.deps,
          getThread(harness.db, thread.id)!,
          environment,
        ).catch((error: unknown) => error);
      const failNextStop = async (immediate?: true) => {
        const command = await waitForQueuedCommand(
          harness,
          ({ command }) =>
            command.type === "thread.stop" &&
            command.threadId === thread.id &&
            command.immediate === immediate,
        );
        await reportQueuedCommandError(harness, command, {
          errorCode: "command_timeout",
          errorMessage: "Timed out waiting for command result",
        });
      };

      const first = stop();
      await failNextStop();
      await failNextStop(true);
      expect(await first).toMatchObject({
        body: { code: "thread_stop_unconfirmed" },
      });

      // No turn has started, yet a later Stop still asks the host.
      const second = stop();
      await failNextStop(true);
      expect(await second).toMatchObject({
        body: { code: "thread_stop_unconfirmed" },
      });
      expect(getThread(harness.db, thread.id)?.status).toBe("stopping");
    });
  });

  it("reports thread_stop_unconfirmed instead of ok when Stop hits an offline host on an active thread (#2690)", async () => {
    await withTestHarness(async (harness) => {
      const host = seedHost(harness.deps, {
        id: "host-thread-stop-offline-2690",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/thread-stop-offline-2690",
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/thread-stop-offline-2690",
        status: "ready",
      });
      const activeThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        status: "active",
      });
      const idleThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        status: "idle",
      });
      const warnMessages: string[] = [];
      const originalWarn = harness.deps.logger.warn.bind(harness.deps.logger);
      harness.deps.logger.warn = ((...args: unknown[]) => {
        warnMessages.push(String(args[args.length - 1]));
        return originalWarn(...(args as Parameters<typeof originalWarn>));
      }) as typeof harness.deps.logger.warn;

      const activeStop = await stopThreadForCurrentState(
        harness.deps,
        activeThread,
        environment,
      ).catch((error: unknown) => error);
      expect(activeStop).toMatchObject({
        status: 502,
        body: { code: "thread_stop_unconfirmed" },
      });
      expect(getThread(harness.db, activeThread.id)?.status).toBe("stopping");
      expect(hasLiveThreadStopInFlight(activeThread.id)).toBe(false);

      // A repeated Stop while still offline stays stopping and never starts a
      // confirming background retry loop.
      const secondStop = await stopThreadForCurrentState(
        harness.deps,
        getThread(harness.db, activeThread.id)!,
        environment,
      ).catch((error: unknown) => error);
      expect(secondStop).toMatchObject({
        status: 502,
        body: { code: "thread_stop_unconfirmed" },
      });
      expect(getThread(harness.db, activeThread.id)?.status).toBe("stopping");
      expect(warnMessages).not.toContain("Thread stop could not be confirmed");

      // Releasing an already-idle thread still succeeds while offline.
      await expect(
        stopThreadForCurrentState(harness.deps, idleThread, environment),
      ).resolves.toBeUndefined();
      expect(getThread(harness.db, idleThread.id)?.status).toBe("idle");
    });
  });

  it.each(["archive", "delete"] as const)(
    "forgets an offline Stop on %s, so a later Stop settles the thread (#2690)",
    async (how) => {
      await withTestHarness(async (harness) => {
        const host = seedHost(harness.deps, { id: `host-offline-${how}` });
        const { project } = seedProjectWithSource(harness.deps, {
          hostId: host.id,
          path: `/tmp/thread-stop-offline-${how}`,
        });
        const environment = seedEnvironment(harness.deps, {
          hostId: host.id,
          projectId: project.id,
          path: `/tmp/thread-stop-offline-${how}`,
          status: "ready",
        });
        const thread = seedThread(harness.deps, {
          projectId: project.id,
          environmentId: environment.id,
          status: "active",
        });
        await expect(
          stopThreadForCurrentState(harness.deps, thread, environment),
        ).rejects.toMatchObject({ body: { code: "thread_stop_unconfirmed" } });

        if (how === "archive") {
          archiveThreadAndChildren(harness.deps, {
            parentThread: getThread(harness.db, thread.id)!,
            includeLive: true,
          });
        } else {
          markThreadDeleted(harness.db, harness.deps.hub, {
            threadId: thread.id,
          });
          requestThreadStorageDeletion(harness.deps, thread, environment);
        }
        await waitForStopRpcIdle({ threadId: thread.id });

        // Still tracked, this would ask the offline host again and fail.
        await stopThreadForCurrentState(
          harness.deps,
          getThread(harness.db, thread.id)!,
          environment,
        );
        expect(getThread(harness.db, thread.id)?.status).toBe("idle");
      });
    },
  );

  it("settles a stopped thread when the host reports no runtime exists", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedActiveThreadStopFixture({
        harness,
        value: 4,
      });

      requestThreadStopForCurrentState(harness.deps, thread, environment);

      const stopCommand = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.stop" && command.threadId === thread.id,
      );
      expect(getThread(harness.db, thread.id)).toMatchObject({
        status: "stopping",
      });

      await reportQueuedCommandError(harness, stopCommand, {
        errorCode: "unknown_environment",
        errorMessage: "No runtime exists for environment env_missing_runtime",
      });
      await waitForStopRpcIdle({ threadId: thread.id });

      expect(getThread(harness.db, thread.id)).toMatchObject({
        status: "idle",
      });
      const threadEvents = listEvents(harness.db, { threadId: thread.id });
      expect(
        threadEvents.filter(
          (event) => event.type === "system/thread/interrupted",
        ),
      ).toHaveLength(1);
      expect(
        threadEvents.filter((event) => event.type === "turn/completed"),
      ).toHaveLength(0);
    });
  });

  it("stops a thread the memory guard reports as a stop, never a retryable failure", async () => {
    await withTestHarness(async (harness) => {
      const { sessionId, thread } = seedActiveThreadStopFixture({
        harness,
        value: 7,
      });

      const response = await harness.app.request(
        "/internal/session/thread-memory-limit",
        {
          method: "POST",
          headers: internalAuthHeaders(harness),
          body: JSON.stringify({
            sessionId,
            threadId: thread.id,
            usedBytes: 70 * 2 ** 30,
            totalBytes: 128 * 2 ** 30,
          }),
        },
      );
      expect(response.status).toBe(200);
      const stopCommand = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.stop" && command.threadId === thread.id,
      );
      await reportQueuedCommandError(harness, stopCommand, {
        errorCode: "unknown_environment",
        errorMessage: "No runtime exists for environment env_missing_runtime",
      });
      await waitForStopRpcIdle({ threadId: thread.id });

      // Idle, not error: a stop settles without `turn.failed`, so no retry.
      expect(getThread(harness.db, thread.id)).toMatchObject({
        status: "idle",
      });
      const interrupted = listEvents(harness.db, {
        threadId: thread.id,
      }).filter((event) => event.type === "system/thread/interrupted");
      // The banner shows what the guard measured (#1965).
      expect(interrupted.map((event) => JSON.parse(event.data))).toEqual([
        {
          reason: "memory-limit",
          memory: { usedBytes: 70 * 2 ** 30, totalBytes: 128 * 2 ** 30 },
        },
      ]);
    });
  });

  it("reports a memory kill without a daemon turn end only for a delegated child", async () => {
    await withTestHarness(async (harness) => {
      const { environment, sessionId, thread: parent } = seedActiveThreadStopFixture({
        harness, status: "idle", value: 9,
      });
      const environmentId = environment.id;
      seedThreadRuntimeState(harness.deps, { environmentId, threadId: parent.id, providerThreadId: "provider-parent" });
      const childArgs = { environmentId, parentThreadId: parent.id, projectId: parent.projectId, status: "active" } as const;
      const fork = seedThread(harness.deps, { ...childArgs, originKind: "fork", originPluginId: "side-chat" });
      const child = seedThread(harness.deps, childArgs);
      for (const { id: threadId } of [fork, child]) {
        seedTurnStarted(harness.deps, { environmentId, threadId, turnId: `turn-${threadId}` });
        const response = await harness.app.request("/internal/session/thread-memory-limit", {
          method: "POST",
          headers: internalAuthHeaders(harness),
          body: JSON.stringify({ sessionId, threadId, usedBytes: 10 * 2 ** 30, totalBytes: 16 * 2 ** 30 }),
        });
        expect(response.status).toBe(200);
        const stop = await waitForQueuedCommand(harness, ({ command }) =>
          command.type === "thread.stop" && command.threadId === threadId,
        );
        await reportQueuedCommandError(harness, stop, { errorCode: "unknown_environment", errorMessage: "Runtime gone" });
        await waitForStopRpcIdle({ threadId });
        expect(getThread(harness.db, threadId)?.status).toBe("idle");
      }
      const { command } = await waitForQueuedCommand(harness, ({ command }) =>
        command.type === "turn.submit" && command.threadId === parent.id, 3_500,
      );
      const input = command.type === "turn.submit" ? command.input[0] : undefined;
      const text = input?.type === "text" ? input.text : "";
      expect(text).toContain(`@thread:${child.id} was interrupted (memory protection: its processes used 10 GB of the computer's 16 GB).`);
      expect(text).not.toContain(fork.id);
    });
  });

  it("acknowledges a Cloud mac run memory report but still rejects a Local thread without an environment", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps);
      const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
      for (const executionTarget of ["cloud", "local"] as const) {
        const thread = createThread(harness.db, harness.hub, {
          projectId: project.id,
          executionTarget,
          providerId: "codex",
          status: "active",
        });
        const response = await harness.app.request("/internal/session/thread-memory-limit", {
          method: "POST",
          headers: internalAuthHeaders(harness),
          body: JSON.stringify({
            sessionId: session.id,
            threadId: thread.id,
            usedBytes: 10 * 2 ** 30,
            totalBytes: 16 * 2 ** 30,
          }),
        });
        expect(response.status).toBe(executionTarget === "cloud" ? 200 : 409);
        expect(getThread(harness.db, thread.id)?.status).toBe("active");
      }
    });
  });

  it("records a late memory report on a thread that already failed, once", async () => {
    await withTestHarness(async (harness) => {
      const { sessionId, thread } = seedActiveThreadStopFixture({
        harness,
        status: "error",
        value: 8,
      });
      const report = () =>
        harness.app.request("/internal/session/thread-memory-limit", {
          method: "POST",
          headers: internalAuthHeaders(harness),
          body: JSON.stringify({
            sessionId,
            threadId: thread.id,
            usedBytes: 70 * 2 ** 30,
            totalBytes: 128 * 2 ** 30,
          }),
        });

      expect((await report()).status).toBe(200);
      expect((await report()).status).toBe(200);

      const interrupted = listEvents(harness.db, {
        threadId: thread.id,
      }).filter((event) => event.type === "system/thread/interrupted");
      expect(interrupted.map((event) => JSON.parse(event.data))).toEqual([
        {
          reason: "memory-limit",
          memory: { usedBytes: 70 * 2 ** 30, totalBytes: 128 * 2 ** 30 },
        },
      ]);
    });
  });

  it("treats a second stop completion as a no-op after the stop already settled", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedActiveThreadStopFixture({
        harness,
        value: 3,
      });
      seedTurnStarted(harness.deps, {
        environmentId: environment.id,
        threadId: thread.id,
        turnId: "turn-stop-settles-twice",
      });

      requestThreadStopForCurrentState(harness.deps, thread, environment);
      const stopCommand = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.stop" && command.threadId === thread.id,
      );
      await reportQueuedCommandSuccess(harness, stopCommand, {
        providerCheckpointId: "pi-entry-at-stop",
      });
      const settled = getThread(harness.db, thread.id);
      expect(settled).toMatchObject({
        status: "idle",
      });

      finalizeStoppedThread(harness.deps, {
        threadId: thread.id,
      });

      expect(getThread(harness.db, thread.id)).toEqual(settled);
      const threadEvents = listEvents(harness.db, { threadId: thread.id });
      expect(
        threadEvents.filter((event) => event.type === "turn/completed"),
      ).toHaveLength(1);
      const completion = threadEvents.find(
        (event) => event.type === "turn/completed",
      );
      expect(completion).toBeDefined();
      expect(JSON.parse(completion?.data ?? "{}")).toMatchObject({
        providerCheckpointId: "pi-entry-at-stop",
        status: "interrupted",
      });
      expect(
        threadEvents.filter(
          (event) => event.type === "system/thread/interrupted",
        ),
      ).toHaveLength(1);
    });
  });

  it("does not queue duplicate stop commands while a stop RPC is in flight", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedActiveThreadStopFixture({
        harness,
        value: 2,
      });

      requestThreadStopForCurrentState(harness.deps, thread, environment);

      const firstStopCommand = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.stop" && command.threadId === thread.id,
      );
      expect(hasLiveThreadStopInFlight(thread.id)).toBe(true);

      requestThreadStopForCurrentState(harness.deps, thread, environment);

      expect(
        listQueuedThreadCommands(harness, "thread.stop", thread.id),
      ).toHaveLength(1);

      await reportQueuedCommandSuccess(harness, firstStopCommand, {
        providerCheckpointId: null,
      });
      await waitForStopRpcIdle({ threadId: thread.id });
    });
  });
});
