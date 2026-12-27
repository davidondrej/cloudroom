import {
  createQueuedThreadMessage,
  getThread,
  listEvents,
  listQueuedThreadMessages,
  threads,
} from "@cloudroom/db";
import { eq } from "drizzle-orm";
import type { PluginHookName } from "@cloudroom/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  setPluginHookProvider,
  type PluginHookRegistration,
} from "../../src/services/plugins/plugin-hook-registry.js";
import {
  hasPendingChildThreadNotifications,
  queueChildThreadTurnNotificationBestEffort,
} from "../../src/services/threads/child-thread-notifications.js";
import {
  requestQueuedMessageDispatch,
  runQueuedMessageDispatch,
} from "../../src/services/threads/queued-message-dispatch.js";
import { sendQueuedMessage } from "../../src/services/threads/queued-messages.js";
import { handleThreadQueueRequest } from "../../src/services/cloudroom/thread-access.js";
import { toThreadQueuedMessage } from "../../src/services/threads/thread-queued-messages.js";
import { isHardQueueHeld } from "../../src/services/threads/thread-parent.js";
import { acceptThreadSendRequest } from "../../src/services/threads/thread-send-request.js";
import { textInput } from "../helpers/prompt-input.js";
import {
  reportQueuedCommandSuccess,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedQueuedMessage,
  seedThread,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

function runTimeWake(harness: TestAppHarness, now: number): Promise<void> {
  return runQueuedMessageDispatch(harness.deps, { kind: "time-reached", now });
}

function runPluginWake(harness: TestAppHarness): Promise<void> {
  return runQueuedMessageDispatch(harness.deps, { kind: "plugin-recheck" });
}

function requestPluginWake(harness: TestAppHarness): void {
  requestQueuedMessageDispatch(harness.deps, { kind: "plugin-recheck" });
}

const WORKSPACE_PATH = "/tmp/requested-drain-project";

type HookRegistry = {
  [K in PluginHookName]: PluginHookRegistration<K>[];
};

function installHooks(registry: HookRegistry): void {
  setPluginHookProvider({
    listHooks: (hook) => registry[hook],
    invokeHook: async (_pluginId, _label, run) => ({
      ok: true,
      value: await run(),
    }),
    decisionTimeoutMs: 10_000,
  });
}

afterEach(() => {
  setPluginHookProvider(undefined);
  vi.useRealTimers();
});

function seedRunnableThread(
  harness: TestAppHarness,
  args: { hostId: string; status: "idle" | "active" },
) {
  const { host } = seedHostSession(harness.deps, { id: args.hostId });
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
    path: WORKSPACE_PATH,
  });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
    path: WORKSPACE_PATH,
  });
  const thread = seedThread(harness.deps, {
    environmentId: environment.id,
    projectId: project.id,
    status: args.status,
  });
  seedThreadRuntimeState(harness.deps, {
    environmentId: environment.id,
    providerThreadId: `provider-${args.hostId}`,
    threadId: thread.id,
  });
  if (args.status === "active") {
    seedTurnStarted(harness.deps, {
      environmentId: environment.id,
      threadId: thread.id,
      turnId: `turn-${args.hostId}`,
      providerThreadId: `provider-${args.hostId}`,
    });
  }
  return { environment, project, thread };
}

function turnRequests(harness: TestAppHarness, threadId: string) {
  return listEvents(harness.db, { threadId }).filter(
    (event) => event.type === "client/turn/requested",
  );
}

async function stopThread(harness: TestAppHarness, threadId: string) {
  const response = harness.app.request(`/api/v1/threads/${threadId}/stop`, {
    method: "POST",
  });
  const stop = await waitForQueuedCommand(
    harness,
    ({ command }) =>
      command.type === "thread.stop" && command.threadId === threadId,
  );
  await reportQueuedCommandSuccess(harness, stop, {
    providerCheckpointId: null,
  });
  expect((await response).status).toBe(200);
}

describe("the requested queue drain", () => {
  it("preserves user, agent, and system senders in queue API responses", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedRunnableThread(harness, {
        hostId: "host-queue-senders",
        status: "active",
      });
      const user = seedQueuedMessage(harness.deps, {
        threadId: thread.id,
        content: textInput("User follow-up"),
      });
      const agent = seedQueuedMessage(harness.deps, {
        threadId: thread.id,
        content: textInput("Agent follow-up"),
        senderThreadId: "thr_sender",
      });
      const system = createQueuedThreadMessage(harness.db, harness.deps.hub, {
        threadId: thread.id,
        content: textInput("System notice"),
        model: "gpt-5",
        reasoningLevel: "medium",
        permissionMode: "auto",
        serviceTier: "default",
        senderThreadId: null,
        waitingOn: null,
        sendAt: null,
        payload: { kind: "inline" },
        systemNotice: { kind: "unlabeled", subject: null },
      });
      for (const path of [
        `/api/v1/threads/${thread.id}/queued-messages`,
        "/api/v1/queued-messages",
      ]) {
        const response = await harness.app.request(path);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: user.id,
              initiator: "user",
              senderThreadId: null,
            }),
            expect.objectContaining({
              id: agent.id,
              initiator: "agent",
              senderThreadId: "thr_sender",
            }),
            expect.objectContaining({
              id: system.id,
              initiator: "system",
              senderThreadId: null,
            }),
          ]),
        );
      }
    });
  });

  it("re-attempts a plugin-queued row once the hook lets it through", async () => {
    // The release path that replaced a plugin releasing its own wait: core
    // re-attempts, the hook re-decides, and a row that is still blocked simply
    // re-queues. No plugin has to work out which row deserves the freed slot.
    await withTestHarness(async (harness) => {
      let full = true;
      const registry: HookRegistry = { "message.dispatch": [] };
      registry["message.dispatch"].push({
        pluginId: "limiter",
        handler: () =>
          full
            ? ({
                action: "wait",
                reason: "1 of 1 running on all hosts",
              } as const)
            : ({ action: "proceed" } as const),
      });
      installHooks(registry);
      const { thread } = seedRunnableThread(harness, {
        hostId: "host-freed-drain",
        status: "idle",
      });

      // Queued inline, so the re-queue pacing window never opens.
      const sent = await acceptThreadSendRequest(harness.deps, {
        payload: { input: textInput("held work"), mode: "auto" },
        thread,
      });
      const turnsBefore = turnRequests(harness, thread.id).length;
      expect(listQueuedThreadMessages(harness.db, thread.id)).toHaveLength(1);

      full = false;
      await runPluginWake(harness);

      expect(listQueuedThreadMessages(harness.db, thread.id)).toHaveLength(0);
      expect(turnRequests(harness, thread.id)).toHaveLength(turnsBefore + 1);
      // The request names the row it delivered, with its text, so the sender can find its turn (#1100).
      const request = JSON.parse(turnRequests(harness, thread.id).at(-1)!.data);
      expect(sent.delivery === "queued" && sent.queuedMessage.id).toBe(request.queuedMessageId);
      expect(sent.delivery === "queued" && sent.queuedMessage.content).toEqual(request.input);
    });
  });

  it.each(["scheduled", "plugin"] as const)(
    "dispatches independently %s work after a manual stop",
    async (kind) => {
      await withTestHarness(async (harness) => {
        installHooks({
          "message.dispatch": [
            {
              pluginId: "limiter",
              handler: () => ({ action: "proceed" }) as const,
            },
          ],
        });
        const { thread } = seedRunnableThread(harness, {
          hostId: `host-stopped-${kind}`,
          status: "active",
        });
        seedQueuedMessage(harness.deps, {
          threadId: thread.id,
          content: textInput(`${kind} work`),
          waitingOn:
            kind === "scheduled"
              ? { kind: "time" }
              : { kind: "plugin", pluginId: "limiter", reason: "held" },
          sendAt: kind === "scheduled" ? Date.now() - 1_000 : null,
        });
        const turnsBefore = turnRequests(harness, thread.id).length;
        await stopThread(harness, thread.id);

        if (kind === "scheduled") {
          await runTimeWake(harness, Date.now());
        } else {
          await runPluginWake(harness);
        }

        expect(listQueuedThreadMessages(harness.db, thread.id)).toEqual([]);
        expect(turnRequests(harness, thread.id)).toHaveLength(turnsBefore + 1);
      });
    },
  );

  it("resumes host-offline work without releasing ordinary work paused by Stop", async () => {
    await withTestHarness(async (harness) => {
      const { thread, environment } = seedRunnableThread(harness, {
        hostId: "host-stopped-offline",
        status: "active",
      });
      const ordinary = seedQueuedMessage(harness.deps, {
        threadId: thread.id,
        content: textInput("Work queued before Stop"),
        waitingOn: { kind: "thread-busy" },
      });
      await stopThread(harness, thread.id);
      seedQueuedMessage(harness.deps, {
        threadId: thread.id,
        content: textInput("Follow-up waiting for the machine"),
        waitingOn: { kind: "host-offline", hostName: "Test Host" },
      });
      const turnsBefore = turnRequests(harness, thread.id).length;

      await runQueuedMessageDispatch(harness.deps, {
        kind: "host-connected",
        hostId: environment.hostId,
      });

      expect(listQueuedThreadMessages(harness.db, thread.id)).toMatchObject([
        { id: ordinary.id },
      ]);
      expect(turnRequests(harness, thread.id)).toHaveLength(turnsBefore + 1);
    });
  });

  it("leaves rows on core waits alone", async () => {
    // A `thread-busy` row is waiting on its own thread's turn ending, not on
    // somebody else's slot. Re-attempting it on every completion in the server
    // would be pure churn.
    await withTestHarness(async (harness) => {
      const seen: string[] = [];
      const registry: HookRegistry = { "message.dispatch": [] };
      const { thread } = seedRunnableThread(harness, {
        hostId: "host-core-wait",
        status: "active",
      });
      await acceptThreadSendRequest(harness.deps, {
        payload: {
          input: textInput("after this turn"),
          mode: "queue-if-active",
        },
        thread,
      });
      const queued = listQueuedThreadMessages(harness.db, thread.id);
      expect(queued).toHaveLength(1);

      registry["message.dispatch"].push({
        pluginId: "limiter",
        handler: (context) => {
          seen.push(context.thread.id);
          return { action: "proceed" } as const;
        },
      });
      installHooks(registry);
      await runPluginWake(harness);

      expect(seen).toEqual([]);
      expect(listQueuedThreadMessages(harness.db, thread.id)).toHaveLength(1);
    });
  });

  it("honours the re-queue pacing so a plugin that stays full is not re-asked in a loop", async () => {
    await withTestHarness(async (harness) => {
      let passes = 0;
      const registry: HookRegistry = { "message.dispatch": [] };
      registry["message.dispatch"].push({
        pluginId: "limiter",
        handler: () => {
          passes += 1;
          return { action: "wait", reason: "still full" } as const;
        },
      });
      installHooks(registry);
      const { thread } = seedRunnableThread(harness, {
        hostId: "host-freed-pacing",
        status: "idle",
      });
      await acceptThreadSendRequest(harness.deps, {
        payload: { input: textInput("held work"), mode: "auto" },
        thread,
      });
      expect(passes).toBe(1);

      // The first drain re-queues, which starts the thread's cooldown; the
      // second finds it and does nothing, so a burst of completions costs one
      // hook pass per thread rather than one per completion.
      await runPluginWake(harness);
      expect(passes).toBe(2);
      await runPluginWake(harness);
      expect(passes).toBe(2);
    });
  });

  it("walks the queued rows in queue order", async () => {
    // A limit can be expressed over any grouping, so core cannot pick which
    // row deserves the freed slot — it re-offers them oldest first and lets the
    // hook decide. A full pool therefore drains in the order it filled.
    await withTestHarness(async (harness) => {
      let admit = false;
      const seen: string[] = [];
      const registry: HookRegistry = { "message.dispatch": [] };
      registry["message.dispatch"].push({
        pluginId: "limiter",
        handler: (context) => {
          seen.push(context.thread.id);
          return admit
            ? ({ action: "proceed" } as const)
            : ({ action: "wait", reason: "full" } as const);
        },
      });
      installHooks(registry);
      const first = seedRunnableThread(harness, {
        hostId: "host-order-first",
        status: "idle",
      }).thread;
      await acceptThreadSendRequest(harness.deps, {
        payload: { input: textInput("first in"), mode: "auto" },
        thread: first,
      });
      const second = seedRunnableThread(harness, {
        hostId: "host-order-second",
        status: "idle",
      }).thread;
      await acceptThreadSendRequest(harness.deps, {
        payload: { input: textInput("second in"), mode: "auto" },
        thread: second,
      });

      seen.length = 0;
      admit = true;
      await runPluginWake(harness);

      expect(seen).toEqual([first.id, second.id]);
      expect(listQueuedThreadMessages(harness.db, first.id)).toHaveLength(0);
      expect(listQueuedThreadMessages(harness.db, second.id)).toHaveLength(0);
    });
  });
});

describe("requesting a drain", () => {
  it("schedules one batch when unregistering a plugin releases multiple threads", async () => {
    await withTestHarness(async (harness) => {
      const threads = ["host-unregister-a", "host-unregister-b"].map(
        (hostId) =>
          seedRunnableThread(harness, { hostId, status: "idle" }).thread,
      );
      for (const thread of threads) {
        seedQueuedMessage(harness.deps, {
          content: textInput("released by plugin removal"),
          threadId: thread.id,
          waitingOn: {
            kind: "plugin",
            pluginId: "removed-plugin",
            reason: "Held for testing",
          },
        });
      }

      vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
      try {
        requestQueuedMessageDispatch(harness.deps, {
          kind: "plugin-unregistered",
          pluginId: "removed-plugin",
        });
        expect(vi.getTimerCount()).toBe(1);
        await vi.runAllTimersAsync();
      } finally {
        vi.useRealTimers();
      }

      await vi.waitFor(() => {
        for (const thread of threads) {
          expect(listQueuedThreadMessages(harness.db, thread.id)).toEqual([]);
          expect(turnRequests(harness, thread.id)).toHaveLength(2);
        }
      });
    });
  });

  it("coalesces a burst of requests into one walk", async () => {
    // Five turns finishing together are five requests, and one walk of the
    // queue fills as many freed slots as the hook allows. Without the
    // coalescing flag each request would schedule its own walk over the same
    // rows. Asserted on the scheduled work itself: the re-queue pacing makes a
    // redundant walk invisible in the hook-pass count, which is exactly why it
    // must not be the thing under test here.
    await withTestHarness(async (harness) => {
      let passes = 0;
      const registry: HookRegistry = { "message.dispatch": [] };
      registry["message.dispatch"].push({
        pluginId: "limiter",
        handler: () => {
          passes += 1;
          return { action: "wait", reason: "full" } as const;
        },
      });
      installHooks(registry);
      const { thread } = seedRunnableThread(harness, {
        hostId: "host-burst",
        status: "idle",
      });
      await acceptThreadSendRequest(harness.deps, {
        payload: { input: textInput("held work"), mode: "auto" },
        thread,
      });
      expect(passes).toBe(1);

      vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
      try {
        requestPluginWake(harness);
        requestPluginWake(harness);
        requestPluginWake(harness);
        expect(vi.getTimerCount()).toBe(1);
        // Let it run rather than dropping it: the pending flag clears when the
        // walk starts, and a walk that never starts would suppress every later
        // request in the process.
        await vi.runAllTimersAsync();
      } finally {
        vi.useRealTimers();
      }
      expect(passes).toBe(2);

      // The flag cleared when that walk started, so the next burst is its own
      // walk — a thread freeing mid-walk is not silently dropped.
      vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
      try {
        requestPluginWake(harness);
        expect(vi.getTimerCount()).toBe(1);
        await vi.runAllTimersAsync();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("scopes coalescing to one server instance", async () => {
    await withTestHarness(async (first) => {
      await withTestHarness(async (second) => {
        vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
        try {
          requestPluginWake(first);
          requestPluginWake(first);
          requestPluginWake(second);
          expect(vi.getTimerCount()).toBe(2);
          await vi.runAllTimersAsync();
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });
});

describe("queue recovery", () => {
  it("releases only waits held by missing plugins", async () => {
    await withTestHarness(async (harness) => {
      const missing = seedRunnableThread(harness, {
        hostId: "host-missing-plugin",
        status: "idle",
      }).thread;
      const loaded = seedRunnableThread(harness, {
        hostId: "host-loaded-plugin",
        status: "idle",
      }).thread;
      seedQueuedMessage(harness.deps, {
        content: textInput("missing plugin work"),
        threadId: missing.id,
        waitingOn: {
          kind: "plugin",
          pluginId: "missing",
          reason: "held",
        },
      });
      seedQueuedMessage(harness.deps, {
        content: textInput("loaded plugin work"),
        threadId: loaded.id,
        waitingOn: {
          kind: "plugin",
          pluginId: "loaded",
          reason: "held",
        },
      });

      await runQueuedMessageDispatch(harness.deps, {
        kind: "orphaned-plugin-recovery",
        plugins: { isPluginLoaded: (pluginId) => pluginId === "loaded" },
      });

      expect(listQueuedThreadMessages(harness.db, missing.id)).toEqual([]);
      expect(listQueuedThreadMessages(harness.db, loaded.id)).toHaveLength(1);
    });
  });
});

describe("Hard Queue FIFO barrier and batch delay guard", () => {
  it("clears a Cloud queue through the host bridge without releasing its followers", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedRunnableThread(harness, { hostId: "host-clear", status: "idle" });
      const target = { ...thread, executionTarget: "cloud" as const };
      const queue = ["held", "later"].map((text) =>
        toThreadQueuedMessage(seedQueuedMessage(harness.deps, {
          threadId: thread.id,
          content: textInput(text),
        })),
      );
      const ids = queue.map((row) => row.id);
      const cancelled: string[] = [];
      const result = await handleThreadQueueRequest(
        {
          getThread: () => target,
          queuedMessages: vi.fn(),
          deleteQueuedLocal: vi.fn(),
          clearQueuedLocal: vi.fn(),
        },
        {
          queue: () => queue,
          paused: () => false,
          cancelQueued: async (_, id) => { cancelled.push(id); },
        },
        target,
        { action: "queue_clear", id: "clear", thread: thread.id },
      );
      expect(cancelled).toEqual([ids[1], ids[0]]);
      expect(result).toEqual({ id: thread.id, deleted: ids, count: 2 });
    });
  });

  it("holds later user messages behind a held Hard Queue head while allowing reports, tells, and Send now", async () => {
    await withTestHarness(async (harness) => {
      const { environment, project, thread: parent } = seedRunnableThread(
        harness,
        {
          hostId: "host-hard-queue-fifo",
          status: "idle",
        },
      );
      const child = seedThread(harness.deps, {
        environmentId: environment.id,
        parentThreadId: parent.id,
        projectId: project.id,
        status: "active",
      });

      const normal1 = seedQueuedMessage(harness.deps, {
        threadId: parent.id,
        content: textInput("/gpt-review"),
      });
      const hard = createQueuedThreadMessage(harness.db, harness.deps.hub, {
        threadId: parent.id,
        content: textInput("which do you agree with"),
        model: "gpt-5",
        reasoningLevel: "medium",
        permissionMode: "full",
        serviceTier: "default",
        waitingOn: { kind: "thread-busy" },
        sendAt: null,
        payload: { kind: "inline" },
        systemNotice: null,
        hardQueue: true,
      });
      const normal2 = seedQueuedMessage(harness.deps, {
        threadId: parent.id,
        content: textInput("fix them"),
      });
      const normal3 = seedQueuedMessage(harness.deps, {
        threadId: parent.id,
        content: textInput("open PR"),
      });
      const normal4 = seedQueuedMessage(harness.deps, {
        threadId: parent.id,
        content: textInput("/self-archive"),
      });

      const baseline = turnRequests(harness, parent.id).length;

      // 1. Leading normal message before Hard Queue dispatches normally.
      await runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: parent.id,
      });
      expect(
        listQueuedThreadMessages(harness.db, parent.id).map((r) => r.id),
      ).toEqual([hard.id, normal2.id, normal3.id, normal4.id]);
      expect(turnRequests(harness, parent.id)).toHaveLength(baseline + 1);

      const setThreadStatus = (
        id: string,
        status: "idle" | "active",
      ): void => {
        harness.db
          .update(threads)
          .set({ status })
          .where(eq(threads.id, id))
          .run();
      };

      // Simulate first turn finishing while child is still active.
      setThreadStatus(parent.id, "idle");

      // 2. With Hard Queue at the head, normal2..normal4 must NOT leapfrog it.
      await runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: parent.id,
      });
      expect(
        listQueuedThreadMessages(harness.db, parent.id).map((r) => r.id),
      ).toEqual([hard.id, normal2.id, normal3.id, normal4.id]);
      expect(turnRequests(harness, parent.id)).toHaveLength(baseline + 1);

      // 3. A direct composer send on the idle thread queues behind the held Hard Queue head.
      const direct = await acceptThreadSendRequest(harness.deps, {
        thread: getThread(harness.db, parent.id)!,
        payload: {
          input: textInput("direct composer message"),
          mode: "auto",
          fromComposer: true,
        },
      });
      expect(direct.delivery).toBe("queued");
      const directId =
        direct.delivery === "queued" ? direct.queuedMessage.id : "";
      expect(
        listQueuedThreadMessages(harness.db, parent.id).map((r) => r.id),
      ).toEqual([hard.id, normal2.id, normal3.id, normal4.id, directId]);
      expect(turnRequests(harness, parent.id)).toHaveLength(baseline + 1);

      // 4. An agent tell (`senderThreadId`) bypasses the held Hard Queue head.
      const tell = seedQueuedMessage(harness.deps, {
        threadId: parent.id,
        content: textInput("child progress tell"),
        senderThreadId: child.id,
      });
      await runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: parent.id,
      });
      expect(
        listQueuedThreadMessages(harness.db, parent.id).map((r) => r.id),
      ).toEqual([hard.id, normal2.id, normal3.id, normal4.id, directId]);
      expect(
        listQueuedThreadMessages(harness.db, parent.id).some(
          (r) => r.id === tell.id,
        ),
      ).toBe(false);
      expect(turnRequests(harness, parent.id)).toHaveLength(baseline + 2);
      setThreadStatus(parent.id, "idle");

      // 5. A child report (`systemNotice`) also bypasses the held Hard Queue head.
      const report = createQueuedThreadMessage(harness.db, harness.deps.hub, {
        threadId: parent.id,
        content: textInput("child finished"),
        model: "gpt-5",
        reasoningLevel: "medium",
        permissionMode: "full",
        serviceTier: "default",
        waitingOn: { kind: "thread-busy" },
        sendAt: null,
        payload: { kind: "inline" },
        systemNotice: {
          kind: "child-completed",
          subject: {
            kind: "thread",
            threadId: child.id,
            threadName: "Child",
          },
        },
      });
      await runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: parent.id,
      });
      expect(
        listQueuedThreadMessages(harness.db, parent.id).some(
          (r) => r.id === report.id,
        ),
      ).toBe(false);
      expect(turnRequests(harness, parent.id)).toHaveLength(baseline + 3);
      setThreadStatus(parent.id, "idle");

      // 6. Explicit Send now overrides the Hard Queue barrier even while child is active.
      await sendQueuedMessage(harness.deps, {
        claimPolicy: { kind: "explicit-send" },
        mode: "auto",
        queuedMessageId: normal4.id,
        threadId: parent.id,
      });
      expect(
        listQueuedThreadMessages(harness.db, parent.id).map((r) => r.id),
      ).toEqual([hard.id, normal2.id, normal3.id, directId]);
      expect(turnRequests(harness, parent.id)).toHaveLength(baseline + 4);
      setThreadStatus(parent.id, "idle");

      // 7. Once the child finishes, Hard Queue releases first, followed by normal2 in FIFO order.
      setThreadStatus(child.id, "idle");
      await runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: parent.id,
      });
      expect(
        listQueuedThreadMessages(harness.db, parent.id).map((r) => r.id),
      ).toEqual([normal2.id, normal3.id, directId]);
      expect(normal1.id).toBeTruthy();
      expect(turnRequests(harness, parent.id)).toHaveLength(baseline + 5);
    });
  });

  it("holds Hard Queue during the 2-second child notification batch window until the report flushes", async () => {
    await withTestHarness(async (harness) => {
      const { environment, project, thread: parent } = seedRunnableThread(
        harness,
        {
          hostId: "host-hard-queue-batch",
          status: "idle",
        },
      );
      const child = seedThread(harness.deps, {
        environmentId: environment.id,
        parentThreadId: parent.id,
        projectId: project.id,
        status: "idle",
      });
      const hard = createQueuedThreadMessage(harness.db, harness.deps.hub, {
        threadId: parent.id,
        content: textInput("after child report"),
        model: "gpt-5",
        reasoningLevel: "medium",
        permissionMode: "full",
        serviceTier: "default",
        waitingOn: { kind: "thread-busy" },
        sendAt: null,
        payload: { kind: "inline" },
        systemNotice: null,
        hardQueue: true,
      });

      const baseline = turnRequests(harness, parent.id).length;
      await queueChildThreadTurnNotificationBestEffort(harness.deps, {
        childThread: {
          id: child.id,
          projectId: project.id,
          title: child.title,
        },
        parentThreadId: parent.id,
        turnStatus: "completed",
      });

      expect(hasPendingChildThreadNotifications(parent.id)).toBe(true);
      expect(isHardQueueHeld(harness.db, parent)).toBe(true);

      // Drain during the 2-second batch window must NOT release Hard Queue early.
      await runQueuedMessageDispatch(harness.deps, {
        kind: "thread-ready",
        threadId: parent.id,
      });
      expect(
        listQueuedThreadMessages(harness.db, parent.id).map((r) => r.id),
      ).toEqual([hard.id]);
      expect(turnRequests(harness, parent.id)).toHaveLength(baseline);

      // Once the 2-second batch timer fires, the child report delivers first while Hard Queue waits.
      await vi.waitFor(
        () => {
          expect(hasPendingChildThreadNotifications(parent.id)).toBe(false);
          expect(turnRequests(harness, parent.id)).toHaveLength(baseline + 1);
        },
        { timeout: 5_000 },
      );
      expect(
        listQueuedThreadMessages(harness.db, parent.id).map((r) => r.id),
      ).toEqual([hard.id]);
    });
  });
});
