import {
  archiveThread,
  claimQueuedThreadMessage,
  createQueuedThreadMessage,
  getQueuedThreadMessage,
  listEvents,
  listQueuedThreadMessages,
  setQueuedThreadMessageFailureReason,
  unarchiveThread,
} from "@cloudroom/db";
import type { PluginHookName } from "@cloudroom/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../../src/errors.js";
import {
  setPluginHookProvider,
  type PluginHookRegistration,
} from "../../src/services/plugins/plugin-hook-registry.js";
import { noteDispatchRequeued } from "../../src/services/threads/dispatch-hooks.js";
import { archiveThreadAndChildren } from "../../src/services/threads/thread-archive.js";
import { recordQueuedMessageDrainFailure } from "../../src/services/threads/queue-drain-failure.js";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import { toThreadQueuedMessage } from "../../src/services/threads/thread-queued-messages.js";
import { textInput } from "../helpers/prompt-input.js";
import {
  seedEnvironment,
  seedHost,
  seedHostSession,
  seedProjectWithSource,
  seedQueuedMessage,
  seedThread,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const WORKSPACE_PATH = "/tmp/queue-drain-failure-project";

type HookRegistry = {
  [K in PluginHookName]: PluginHookRegistration<K>[];
};

/**
 * A thread with a queued row on a host that is either connected or not.
 *
 * `seedHostSession` opens a daemon session; `seedHost` alone leaves the host
 * enrolled but away, which is exactly the state a drain hits when a laptop
 * shuts. Nothing else about the fixture differs, so a test that flips this flag
 * is testing the host's liveness and nothing else.
 */
function seedQueuedRow(
  harness: TestAppHarness,
  args: { hostConnected: boolean; hostName: string; sendAt?: number },
) {
  const host = args.hostConnected
    ? seedHostSession(harness.deps, { name: args.hostName }).host
    : seedHost(harness.deps, { name: args.hostName });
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
    projectId: project.id,
    environmentId: environment.id,
  });
  const row = seedQueuedMessage(harness.deps, {
    threadId: thread.id,
    content: textInput("Capture the Safari trace"),
    waitingOn: { kind: "thread-busy" },
    ...(args.sendAt === undefined ? {} : { sendAt: args.sendAt }),
  });
  return { host, thread, row };
}

function reread(harness: TestAppHarness, queuedMessageId: string) {
  const row = getQueuedThreadMessage(harness.db, queuedMessageId);
  if (row === null) throw new Error("the queued row vanished");
  return toThreadQueuedMessage(row);
}

describe("host-connected queue dispatch", () => {
  it("dispatches only the returning machine's rows after its daemon connects", async () => {
    await withTestHarness(async (harness) => {
      const away = seedQueuedRow(harness, {
        hostConnected: false,
        hostName: "M4",
      });
      const otherAway = seedQueuedRow(harness, {
        hostConnected: false,
        hostName: "M2",
      });
      for (const seeded of [away, otherAway]) {
        recordQueuedMessageDrainFailure(harness.deps, {
          error: new ApiError(502, "host_unavailable", "Host is not connected"),
          row: seeded.row,
          thread: seeded.thread,
        });
      }

      await runQueuedMessageDispatch(harness.deps, {
        hostId: away.host.id,
        kind: "host-connected",
      });
      expect(reread(harness, away.row.id).waitingOn).toEqual({
        kind: "host-offline",
        hostName: "M4",
      });
      seedHostSession(harness.deps, { id: away.host.id, name: "M4" });
      seedThreadRuntimeState(harness.deps, {
        environmentId: away.thread.environmentId,
        providerThreadId: "returning-machine-thread",
        threadId: away.thread.id,
      });
      await runQueuedMessageDispatch(harness.deps, {
        hostId: away.host.id,
        kind: "host-connected",
      });
      expect(getQueuedThreadMessage(harness.db, away.row.id)).toBeNull();
      expect(reread(harness, otherAway.row.id).waitingOn).toEqual({
        kind: "host-offline",
        hostName: "M2",
      });
    });
  });

  it("keeps a child notice queued for the idle sweep when its parent changed mid-delivery", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { name: "M4" });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: WORKSPACE_PATH,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: WORKSPACE_PATH,
      });
      const parent = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
        status: "active",
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: environment.id,
        providerThreadId: "provider-parent",
        threadId: parent.id,
      });
      seedTurnStarted(harness.deps, {
        environmentId: environment.id,
        providerThreadId: "provider-parent",
        threadId: parent.id,
        turnId: "turn-parent",
      });
      const notice = createQueuedThreadMessage(harness.db, harness.deps.hub, {
        threadId: parent.id,
        content: textInput("Child completed"),
        model: "gpt-5",
        reasoningLevel: "medium",
        permissionMode: "auto",
        serviceTier: "default",
        senderThreadId: null,
        waitingOn: { kind: "turn-starting" },
        sendAt: null,
        payload: { kind: "inline" },
        systemNotice: { kind: "unlabeled", subject: null },
      });
      archiveThread(harness.db, harness.hub, parent.id);

      await runQueuedMessageDispatch(harness.deps, {
        kind: "turn-started",
        threadId: parent.id,
      });

      const row = getQueuedThreadMessage(harness.db, notice.id);
      expect(row?.failureReason).toBeNull();
      expect(row?.claimToken).toBeNull();
      expect(row?.waitingOn).toBeNull();
    });
  });
});

describe("recordQueuedMessageDrainFailure", () => {
  it("does not automatically re-attempt a terminally failed row", async () => {
    await withTestHarness(async (harness) => {
      let attempts = 0;
      const registry: HookRegistry = { "message.dispatch": [] };
      registry["message.dispatch"].push({
        pluginId: "rejector",
        handler: () => {
          attempts += 1;
          return { action: "reject", message: "Rejected for testing" } as const;
        },
      });
      setPluginHookProvider({
        listHooks: (hook) => registry[hook],
        invokeHook: async (_pluginId, _label, run) => ({
          ok: true,
          value: await run(),
        }),
        decisionTimeoutMs: 10_000,
      });

      try {
        const { row, thread } = seedQueuedRow(harness, {
          hostConnected: true,
          hostName: "M4",
        });

        await runQueuedMessageDispatch(harness.deps, {
          kind: "thread-ready",
          threadId: thread.id,
        });
        expect(reread(harness, row.id).failureReason).toBe(
          "Rejected for testing",
        );

        await runQueuedMessageDispatch(harness.deps, {
          kind: "thread-ready",
          threadId: thread.id,
        });
        await runQueuedMessageDispatch(harness.deps, {
          kind: "thread-ready",
          threadId: thread.id,
        });

        expect(attempts).toBe(1);
        expect(
          claimQueuedThreadMessage(harness.db, harness.deps.hub, row.id),
        ).not.toBeNull();
      } finally {
        setPluginHookProvider(undefined);
      }
    });
  });

  it("records a terminal failure from the turn-started wake", async () => {
    await withTestHarness(async (harness) => {
      const registry: HookRegistry = { "message.dispatch": [] };
      registry["message.dispatch"].push({
        pluginId: "rejector",
        handler: () =>
          ({ action: "reject", message: "Rejected on turn start" }) as const,
      });
      setPluginHookProvider({
        listHooks: (hook) => registry[hook],
        invokeHook: async (_pluginId, _label, run) => ({
          ok: true,
          value: await run(),
        }),
        decisionTimeoutMs: 10_000,
      });

      try {
        const { host } = seedHostSession(harness.deps, { name: "M4" });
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
          status: "active",
        });
        seedThreadRuntimeState(harness.deps, {
          environmentId: environment.id,
          providerThreadId: "provider-turn-started",
          threadId: thread.id,
        });
        seedTurnStarted(harness.deps, {
          environmentId: environment.id,
          providerThreadId: "provider-turn-started",
          threadId: thread.id,
          turnId: "turn-started",
        });
        const row = seedQueuedMessage(harness.deps, {
          content: textInput("Wait for the turn"),
          threadId: thread.id,
          waitingOn: { kind: "turn-starting" },
        });
        noteDispatchRequeued(thread.id);

        await runQueuedMessageDispatch(harness.deps, {
          kind: "turn-started",
          threadId: thread.id,
        });

        expect(reread(harness, row.id).failureReason).toBe(
          "Rejected on turn start",
        );
      } finally {
        setPluginHookProvider(undefined);
      }
    });
  });

  it("re-queues on the named host when the machine is the thing that is missing", async () => {
    await withTestHarness(async (harness) => {
      const { thread, row } = seedQueuedRow(harness, {
        hostConnected: false,
        hostName: "M4",
        // A due row that could not be delivered: the instant has passed and
        // keeping it would leave the due sweep re-claiming a row that cannot go.
        sendAt: Date.now() - 1_000,
      });

      recordQueuedMessageDrainFailure(harness.deps, {
        error: new ApiError(502, "host_unavailable", "Host is not connected"),
        row,
        thread,
      });

      const queued = reread(harness, row.id);
      expect(queued.waitingOn).toEqual({
        kind: "host-offline",
        hostName: "M4",
      });
      expect(queued.sendAt).toBeNull();
      // An absent machine is a wait, not a failure: the row recovers by itself
      // when the host comes back, so presenting it as an error would be wrong.
      expect(queued.failureReason).toBeNull();
      // A drain failure changes the row, not the transcript.
      expect(listEvents(harness.db, { threadId: thread.id })).toEqual([]);
    });
  });

  it("records the reason and keeps the wait when the host is present", async () => {
    await withTestHarness(async (harness) => {
      const { thread, row } = seedQueuedRow(harness, {
        hostConnected: true,
        hostName: "M4",
      });

      recordQueuedMessageDrainFailure(harness.deps, {
        error: new ApiError(409, "thread_not_writable", "Thread is archived"),
        row,
        thread,
      });

      const queued = reread(harness, row.id);
      expect(queued.failureReason).toBe("Thread is archived");
      // The row is still waiting on what queued it. A failure says what went
      // wrong last time, not what the row is waiting for, and a queue would
      // have erased it on the very next attempt.
      expect(queued.waitingOn).toEqual({ kind: "thread-busy" });
      expect(listEvents(harness.db, { threadId: thread.id })).toEqual([]);
    });
  });

  it("does not leak an internal fault's wording onto the row", async () => {
    await withTestHarness(async (harness) => {
      const { thread, row } = seedQueuedRow(harness, {
        hostConnected: true,
        hostName: "M4",
      });

      const capture = vi.fn();
      harness.deps.telemetry = { ...harness.deps.telemetry, capture };
      recordQueuedMessageDrainFailure(harness.deps, {
        error: new Error("Cannot read properties of undefined (reading 'id')"),
        row,
        thread,
      });
      // We hear about it, with the fault but no message text or IDs (#1341).
      expect(capture).toHaveBeenCalledWith({
        name: "queue_delivery",
        properties: {
          outcome: "failed",
          message: "user",
          waiting_on: "thread-busy",
          thread_status: thread.status,
          error: "Error",
          detail: "Cannot read properties of undefined (reading 'id')",
        },
      });

      // `ApiError` messages are written for a caller; anything else was
      // written for a log and has no business on a queued row.
      expect(reread(harness, row.id).failureReason).toBe(
        "The message could not be sent.",
      );
    });
  });

  it("lets a later successful queue clear a failure the row was showing", async () => {
    await withTestHarness(async (harness) => {
      const { thread, row } = seedQueuedRow(harness, {
        hostConnected: false,
        hostName: "M4",
      });

      setQueuedThreadMessageFailureReason(harness.db, harness.deps.hub, {
        id: row.id,
        threadId: row.threadId,
        failureReason: "Thread is archived",
      });

      recordQueuedMessageDrainFailure(harness.deps, {
        error: new ApiError(502, "host_unavailable", "Host is not connected"),
        row,
        thread,
      });

      // The host is away, so this attempt re-queues rather than failing — and a
      // fresh statement of why the row is waiting supersedes the stale failure
      // instead of showing the reader two contradictory explanations.
      const queued = reread(harness, row.id);
      expect(queued.waitingOn).toEqual({
        kind: "host-offline",
        hostName: "M4",
      });
      expect(queued.failureReason).toBeNull();
    });
  });

  it("tells an agent sender once that its accepted message failed (#2662)", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedQueuedRow(harness, {
        hostConnected: true,
        hostName: "M4",
      });
      const sender = seedThread(harness.deps, {
        environmentId: thread.environmentId,
        projectId: thread.projectId,
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: thread.environmentId,
        providerThreadId: "provider-sender",
        threadId: sender.id,
      });
      const row = seedQueuedMessage(harness.deps, {
        content: textInput("Run the build"),
        senderThreadId: sender.id,
        threadId: thread.id,
      });
      const notices = () =>
        [
          ...listQueuedThreadMessages(harness.db, sender.id).map(
            (r) => r.content,
          ),
          ...listEvents(harness.db, { threadId: sender.id }).map((e) => e.data),
        ].filter((text) => text.includes(`queue send ${thread.id} ${row.id}`));
      const fail = () =>
        recordQueuedMessageDrainFailure(harness.deps, {
          error: new ApiError(409, "invalid_request", "Rejected"),
          row,
          thread,
        });

      fail();
      fail();
      await vi.waitFor(() => expect(notices()).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(notices()).toHaveLength(1);
    });
  });

  it("tells an agent sender once when its queued message's thread is archived, apart from failures (#1852)", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedQueuedRow(harness, {
        hostConnected: true,
        hostName: "M4",
      });
      const sender = seedThread(harness.deps, {
        environmentId: thread.environmentId,
        projectId: thread.projectId,
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: thread.environmentId,
        providerThreadId: "provider-sender",
        threadId: sender.id,
      });
      const rows = ["Run the build", "Then the tests"].map((text) =>
        seedQueuedMessage(harness.deps, {
          content: textInput(text),
          senderThreadId: sender.id,
          threadId: thread.id,
        }),
      );
      // A row that already failed got its #2662 notice and is left out.
      const failed = seedQueuedMessage(harness.deps, {
        content: textInput("Already failed"),
        senderThreadId: sender.id,
        threadId: thread.id,
      });
      setQueuedThreadMessageFailureReason(harness.db, harness.deps.hub, {
        id: failed.id,
        threadId: failed.threadId,
        failureReason: "Rejected",
      });
      const notices = () =>
        [
          ...listQueuedThreadMessages(harness.db, sender.id).map(
            (r) => r.content,
          ),
          ...listEvents(harness.db, { threadId: sender.id }).map((e) => e.data),
        ].filter((text) =>
          text.includes(
            `was archived, so your queued messages there were not sent: ${rows[0]!.id}, ${rows[1]!.id}.`,
          ),
        );

      archiveThreadAndChildren(harness.deps, { parentThread: thread });
      await vi.waitFor(() => expect(notices()).toHaveLength(1));
      // The messages stay for an unarchive.
      expect(listQueuedThreadMessages(harness.db, thread.id)).toHaveLength(4);

      // A later failure still gets its own #2662 notice.
      unarchiveThread(harness.db, harness.hub, thread.id);
      recordQueuedMessageDrainFailure(harness.deps, {
        error: new ApiError(409, "invalid_request", "Rejected"),
        row: rows[0]!,
        thread,
      });
      await vi.waitFor(() =>
        expect(
          [
            ...listQueuedThreadMessages(harness.db, sender.id).map(
              (r) => r.content,
            ),
            ...listEvents(harness.db, { threadId: sender.id }).map(
              (e) => e.data,
            ),
          ].filter((text) =>
            text.includes(`queue send ${thread.id} ${rows[0]!.id}`),
          ),
        ).toHaveLength(1),
      );
    });
  });
});
