import {
  closeSession,
  getAppSettings,
  getLatestThreadSequence,
  getThread,
  listEvents,
  listQueuedThreadMessages,
  setAppSettings,
  setThreadExecutionOverride,
} from "@cloudroom/db";
import {
  groupHostDaemonEvents,
  HOST_DAEMON_PROTOCOL_VERSION,
  hostDaemonServerWsMessageSchema,
} from "@cloudroom/host-daemon-contract";
import {
  encodeClientTurnRequestIdNumber,
  threadScope,
  turnScope,
  type ClientTurnRequestId,
  type ThreadEvent,
} from "@cloudroom/domain";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { settleDanglingBackgroundTasks } from "../../src/services/threads/background-task-reconciliation.js";
import { retryFailedTurn } from "../../src/services/threads/turn-retry.js";
import { buildTurnFailedEvent } from "../../src/services/threads/turn-failed.js";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import { applyLoggedThreadLifecycleEvent } from "../../src/services/threads/lifecycle-outcome.js";
import {
  finalizeStoppedThread,
  reconcileDaemonReportedThreads,
  requestThreadStopForCurrentState,
} from "../../src/services/threads/thread-lifecycle.js";
import { runStartupRecoverySweep } from "../../src/services/system/periodic-sweeps.js";
import { applyTurnCompletedEvent } from "../../src/internal/turn-completed-events.js";
import {
  handleDaemonSocketClosed,
  startRunningTurnDeadlinesAfterRestart,
} from "../../src/internal/session-owner-side-effects.js";
import {
  DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS,
  DAEMON_DISCONNECT_GRACE_MS,
} from "../../src/constants.js";
import {
  createTestDaemonEventEnvelope,
  internalAuthHeaders,
  listQueuedThreadCommands,
} from "../helpers/commands.js";
import {
  seedEnvironment,
  seedHost,
  seedProjectWithSource,
  seedStoredEvent,
  seedThread,
  seedThreadFixture,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import { createMockHubSocket } from "../helpers/mock-hub-socket.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

function backgroundTaskItemData(args: {
  itemId: string;
  taskStatus: string;
  status: string;
}): Record<string, unknown> {
  return {
    providerThreadId: "claude-session-1",
    item: {
      id: args.itemId,
      type: "backgroundTask",
      taskType: "local_workflow",
      description: "fixture workflow",
      status: args.status,
      taskStatus: args.taskStatus,
      skipTranscript: false,
      workflowName: "fixture-mini",
      usage: { totalTokens: 100, toolUses: 2, durationMs: 1500 },
    },
  };
}

interface SeedOpenBackgroundTaskArgs {
  /** The task runs in a child of the fixture thread. */
  asChild?: boolean;
  itemId?: string;
  taskStatus?: string;
  status?: string;
}

function seedOpenBackgroundTaskThread(
  harness: TestAppHarness,
  args: SeedOpenBackgroundTaskArgs = {},
) {
  const fixture = seedThreadFixture(harness, {});
  const thread = args.asChild
    ? seedThread(harness.deps, {
        projectId: fixture.project.id,
        environmentId: fixture.environment.id,
        parentThreadId: fixture.thread.id,
      })
    : fixture.thread;
  const itemId = args.itemId ?? "task:wf-1";
  seedStoredEvent(harness.deps, {
    threadId: thread.id,
    environmentId: fixture.environment.id,
    sequence: 1,
    type: "turn/started",
    scope: turnScope("turn-1"),
    providerThreadId: "claude-session-1",
    data: { providerThreadId: "claude-session-1" },
  });
  seedStoredEvent(harness.deps, {
    threadId: thread.id,
    environmentId: fixture.environment.id,
    sequence: 2,
    type: "item/started",
    scope: turnScope("turn-1"),
    providerThreadId: "claude-session-1",
    itemId,
    itemKind: "backgroundTask",
    data: backgroundTaskItemData({
      itemId,
      status: "pending",
      taskStatus: "running",
    }),
  });
  seedStoredEvent(harness.deps, {
    threadId: thread.id,
    environmentId: fixture.environment.id,
    sequence: 3,
    type: "item/backgroundTask/progress",
    scope: threadScope(),
    providerThreadId: "claude-session-1",
    itemId,
    itemKind: "backgroundTask",
    data: backgroundTaskItemData({
      itemId,
      status: args.status ?? "pending",
      taskStatus: args.taskStatus ?? "running",
    }),
  });
  return { ...fixture, parent: fixture.thread, thread, itemId };
}

function seedActiveTurnThread(harness: TestAppHarness) {
  const fixture = seedThreadFixture(harness, {
    thread: { status: "active" },
  });
  seedTurnStarted(harness.deps, {
    environmentId: fixture.environment.id,
    threadId: fixture.thread.id,
    turnId: "turn-live-1",
  });
  return fixture;
}

function listSettledBackgroundTaskItems(
  harness: TestAppHarness,
  threadId: string,
): Array<{ status: string; taskStatus: string }> {
  return listEvents(harness.deps.db, { threadId })
    .filter((row) => row.type === "item/backgroundTask/completed")
    .map((row) => {
      const { item } = JSON.parse(row.data) as {
        item: { status: string; taskStatus: string };
      };
      return { status: item.status, taskStatus: item.taskStatus };
    });
}

describe("settleDanglingBackgroundTasks", () => {
  it("settles open backgroundTask items as interrupted and is idempotent", async () => {
    await withTestHarness(async (harness) => {
      const host = seedHost(harness.deps);
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
      });

      seedStoredEvent(harness.deps, {
        threadId: thread.id,
        sequence: 1,
        type: "turn/started",
        scope: turnScope("turn-1"),
        providerThreadId: "claude-session-1",
        data: { providerThreadId: "claude-session-1" },
      });
      seedStoredEvent(harness.deps, {
        threadId: thread.id,
        sequence: 2,
        type: "item/started",
        scope: turnScope("turn-1"),
        providerThreadId: "claude-session-1",
        itemId: "task:wf-1",
        itemKind: "backgroundTask",
        data: backgroundTaskItemData({
          itemId: "task:wf-1",
          status: "pending",
          taskStatus: "running",
        }),
      });
      seedStoredEvent(harness.deps, {
        threadId: thread.id,
        sequence: 3,
        type: "item/backgroundTask/progress",
        scope: threadScope(),
        providerThreadId: "claude-session-1",
        itemId: "task:wf-1",
        itemKind: "backgroundTask",
        data: backgroundTaskItemData({
          itemId: "task:wf-1",
          status: "pending",
          taskStatus: "running",
        }),
      });

      settleDanglingBackgroundTasks(harness.deps, { hostId: host.id });

      const rows = listEvents(harness.deps.db, { threadId: thread.id });
      const completed = rows.filter(
        (row) => row.type === "item/backgroundTask/completed",
      );
      expect(completed).toHaveLength(1);
      const data = JSON.parse(completed[0]!.data) as {
        item: { status: string; taskStatus: string; workflowName: string };
      };
      expect(data.item.status).toBe("interrupted");
      expect(data.item.taskStatus).toBe("stopped");
      expect(data.item.workflowName).toBe("fixture-mini");

      settleDanglingBackgroundTasks(harness.deps, { hostId: host.id });
      expect(
        listEvents(harness.deps.db, { threadId: thread.id }).filter(
          (row) => row.type === "item/backgroundTask/completed",
        ),
      ).toHaveLength(1);
    });
  });

  it("does not touch already-settled tasks or other hosts", async () => {
    await withTestHarness(async (harness) => {
      const host = seedHost(harness.deps);
      const otherHost = seedHost(harness.deps, {
        id: "host_other",
        name: "Other Host",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
      });

      seedStoredEvent(harness.deps, {
        threadId: thread.id,
        sequence: 1,
        type: "turn/started",
        scope: turnScope("turn-1"),
        data: { providerThreadId: "claude-session-1" },
      });
      seedStoredEvent(harness.deps, {
        threadId: thread.id,
        sequence: 2,
        type: "item/started",
        scope: turnScope("turn-1"),
        itemId: "task:wf-done",
        itemKind: "backgroundTask",
        data: backgroundTaskItemData({
          itemId: "task:wf-done",
          status: "pending",
          taskStatus: "running",
        }),
      });
      seedStoredEvent(harness.deps, {
        threadId: thread.id,
        sequence: 3,
        type: "item/backgroundTask/completed",
        scope: threadScope(),
        itemId: "task:wf-done",
        itemKind: "backgroundTask",
        data: backgroundTaskItemData({
          itemId: "task:wf-done",
          status: "completed",
          taskStatus: "completed",
        }),
      });

      settleDanglingBackgroundTasks(harness.deps, { hostId: otherHost.id });
      settleDanglingBackgroundTasks(harness.deps, { hostId: host.id });

      const completed = listEvents(harness.deps.db, {
        threadId: thread.id,
      }).filter((row) => row.type === "item/backgroundTask/completed");
      expect(completed).toHaveLength(1);
      const data = JSON.parse(completed[0]!.data) as {
        item: { status: string };
      };
      expect(data.item.status).toBe("completed");
    });
  });

  it("preserves an already-finished task status instead of stomping it to interrupted", async () => {
    await withTestHarness(async (harness) => {
      const { host, thread } = seedOpenBackgroundTaskThread(harness, {
        status: "completed",
        taskStatus: "completed",
      });

      settleDanglingBackgroundTasks(harness.deps, { hostId: host.id });

      expect(listSettledBackgroundTaskItems(harness, thread.id)).toEqual([
        { status: "completed", taskStatus: "completed" },
      ]);
    });
  });
});

describe("background-task lifecycle reconciliation triggers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("settles open tasks when a restarted daemon re-registers after its previous session already closed", async () => {
    await withTestHarness(async (harness) => {
      const { host, session, thread } = seedOpenBackgroundTaskThread(harness);

      closeSession(
        harness.deps.db,
        harness.deps.hub,
        session.id,
        "daemon-disconnect",
      );

      const response = await harness.app.request("/internal/session/open", {
        method: "POST",
        headers: internalAuthHeaders(harness, {
          hostId: host.id,
        }),
        body: JSON.stringify({
          hostId: host.id,
          instanceId: "instance-restarted",
          hostName: host.name,
          hasMachineCredential: false,
          platform: "darwin",
          dataDir: "/tmp/host-daemon-task-settle-restart",
          localApiPort: null,
          protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
          activeThreads: [],
        }),
      });

      expect(response.status).toBe(201);
      expect(listSettledBackgroundTaskItems(harness, thread.id)).toEqual([
        { status: "interrupted", taskStatus: "stopped" },
      ]);
    });
  });

  it("settles a thread's open tasks when its provider process exits, not when a turn fails to start (#3972)", async () => {
    await withTestHarness(async (harness) => {
      const { host, session, thread } = seedOpenBackgroundTaskThread(harness);
      const postSystemError = (code: string) =>
        harness.app.request("/internal/session/events", {
          method: "POST",
          headers: internalAuthHeaders(harness, { hostId: host.id }),
          body: JSON.stringify({
            sessionId: session.id,
            eventGroups: groupHostDaemonEvents([
              createTestDaemonEventEnvelope({
                event: {
                  type: "system/error",
                  threadId: thread.id,
                  scope: threadScope(),
                  code,
                  message: "Provider failed",
                },
              }),
            ]),
          }),
        });

      // The provider still runs: its tasks may too.
      await postSystemError("provider_turn_start_failed");
      expect(listSettledBackgroundTaskItems(harness, thread.id)).toEqual([]);

      await postSystemError("provider_process_exited");
      expect(listSettledBackgroundTaskItems(harness, thread.id)).toEqual([
        { status: "interrupted", taskStatus: "stopped" },
      ]);
    });
  });

  it("does not settle tasks when the same daemon instance reconnects", async () => {
    await withTestHarness(async (harness) => {
      const { host, session, thread } = seedOpenBackgroundTaskThread(harness);

      closeSession(
        harness.deps.db,
        harness.deps.hub,
        session.id,
        "daemon-disconnect",
      );

      const response = await harness.app.request("/internal/session/open", {
        method: "POST",
        headers: internalAuthHeaders(harness, {
          hostId: host.id,
        }),
        body: JSON.stringify({
          hostId: host.id,
          instanceId: "instance-1",
          hostName: host.name,
          hasMachineCredential: false,
          platform: "darwin",
          dataDir: "/tmp/host-daemon-task-settle-same-instance",
          localApiPort: null,
          protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
          activeThreads: [],
        }),
      });

      expect(response.status).toBe(201);
      expect(listSettledBackgroundTaskItems(harness, thread.id)).toEqual([]);
    });
  });

  it("does not tell a live daemon to shut down when that same instance reconnects", async () => {
    await withTestHarness(async (harness) => {
      setAppSettings(harness.db, { ...getAppSettings(harness.db), stripAiCoAuthorsEnabled: false });
      const { host, session, thread } = seedOpenBackgroundTaskThread(harness);
      const previousSocket = createMockHubSocket();
      harness.deps.hub.registerDaemon(session.id, host.id, previousSocket);

      const response = await harness.app.request("/internal/session/open", {
        method: "POST",
        headers: internalAuthHeaders(harness, {
          hostId: host.id,
        }),
        body: JSON.stringify({
          hostId: host.id,
          instanceId: session.instanceId,
          hostName: host.name,
          hasMachineCredential: false,
          platform: "darwin",
          dataDir: "/tmp/host-daemon-task-live-same-instance",
          localApiPort: null,
          protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
          activeThreads: [],
        }),
      });

      expect(response.status).toBe(201);
      expect(
        previousSocket.messages.map((message) =>
          hostDaemonServerWsMessageSchema.parse(JSON.parse(message)),
        ),
      ).toEqual([
        {
          type: "machine-environment.replace",
          environment: { revision: expect.any(Number), entries: [] },
        },
      ]);
      expect(previousSocket.closed).toEqual([
        { code: 1000, reason: "replaced" },
      ]);
      expect(listSettledBackgroundTaskItems(harness, thread.id)).toEqual([]);
    });
  });

  it("still tells a superseded daemon instance to shut down", async () => {
    await withTestHarness(async (harness) => {
      setAppSettings(harness.db, { ...getAppSettings(harness.db), stripAiCoAuthorsEnabled: false });
      const { host, session, thread } = seedOpenBackgroundTaskThread(harness);
      const previousSocket = createMockHubSocket();
      harness.deps.hub.registerDaemon(session.id, host.id, previousSocket);

      const response = await harness.app.request("/internal/session/open", {
        method: "POST",
        headers: internalAuthHeaders(harness, {
          hostId: host.id,
        }),
        body: JSON.stringify({
          hostId: host.id,
          instanceId: "instance-restarted",
          hostName: host.name,
          hasMachineCredential: false,
          platform: "darwin",
          dataDir: "/tmp/host-daemon-task-live-restarted",
          localApiPort: null,
          protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
          activeThreads: [],
        }),
      });

      expect(response.status).toBe(201);
      expect(
        previousSocket.messages.map((message) =>
          hostDaemonServerWsMessageSchema.parse(JSON.parse(message)),
        ),
      ).toEqual([
        {
          type: "machine-environment.replace",
          environment: { revision: expect.any(Number), entries: [] },
        },
        { type: "session-close", reason: "replaced" },
      ]);
      expect(previousSocket.closed).toEqual([
        { code: 1000, reason: "replaced" },
      ]);
      expect(listSettledBackgroundTaskItems(harness, thread.id)).toEqual([
        { status: "interrupted", taskStatus: "stopped" },
      ]);
    });
  });

  it.each([
    ["a new daemon tells", "instance-restarted", 1],
    ["the same daemon never tells", "instance-1", 0],
  ])(
    "%s an idle child's parent about its lost background work",
    async (_label, instanceId, notices) => {
      await withTestHarness(async (harness) => {
        const { host, session, parent } = seedOpenBackgroundTaskThread(
          harness,
          { asChild: true },
        );
        setThreadExecutionOverride(harness.deps.db, {
          threadId: parent.id,
          modelOverride: "gpt-5",
        });
        vi.useFakeTimers({ toFake: ["setTimeout"] });
        handleDaemonSocketClosed(harness.deps, { sessionId: session.id });
        vi.advanceTimersByTime(DAEMON_DISCONNECT_GRACE_MS + 1);
        vi.useRealTimers();

        await harness.app.request("/internal/session/open", {
          method: "POST",
          headers: internalAuthHeaders(harness, { hostId: host.id }),
          body: JSON.stringify({
            hostId: host.id,
            instanceId,
            hostName: host.name,
            hasMachineCredential: false,
            platform: "darwin",
            dataDir: "/tmp/host-daemon-task-lost-notice",
            localApiPort: null,
            protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
            activeThreads: [],
          }),
        });

        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(
          [
            ...listQueuedThreadMessages(harness.deps.db, parent.id),
            ...listEvents(harness.deps.db, { threadId: parent.id }),
          ].filter((row) =>
            JSON.stringify(row).includes("lost its background work"),
          ),
        ).toHaveLength(notices);
      });
    },
  );

  it("settles open tasks after the disconnect grace elapses without a reconnect, until that daemon reports their end", async () => {
    await withTestHarness(async (harness) => {
      const { host, session, thread, itemId } =
        seedOpenBackgroundTaskThread(harness);

      vi.useFakeTimers();
      handleDaemonSocketClosed(harness.deps, { sessionId: session.id });

      expect(listSettledBackgroundTaskItems(harness, thread.id)).toEqual([]);

      vi.advanceTimersByTime(DAEMON_DISCONNECT_GRACE_MS + 1);
      expect(listSettledBackgroundTaskItems(harness, thread.id)).toEqual([
        { status: "interrupted", taskStatus: "stopped" },
      ]);

      // The same daemon comes back and reports the real end (#1774).
      vi.useRealTimers();
      const opened = await harness.app.request("/internal/session/open", {
        method: "POST",
        headers: internalAuthHeaders(harness, { hostId: host.id }),
        body: JSON.stringify({
          hostId: host.id,
          instanceId: "instance-1",
          hostName: host.name,
          hasMachineCredential: false,
          platform: "darwin",
          dataDir: "/tmp/host-daemon-task-late-end",
          localApiPort: null,
          protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
          activeThreads: [],
        }),
      });
      const { sessionId } = (await opened.json()) as { sessionId: string };
      const { item } = backgroundTaskItemData({
        itemId,
        status: "completed",
        taskStatus: "completed",
      });
      await harness.app.request("/internal/session/events", {
        method: "POST",
        headers: internalAuthHeaders(harness, { hostId: host.id }),
        body: JSON.stringify({
          sessionId,
          eventGroups: groupHostDaemonEvents([
            createTestDaemonEventEnvelope({
              event: {
                type: "item/backgroundTask/completed",
                threadId: thread.id,
                providerThreadId: "claude-session-1",
                scope: threadScope(),
                item,
              } as ThreadEvent,
            }),
          ]),
        }),
      });
      expect(listSettledBackgroundTaskItems(harness, thread.id)).toEqual([
        { status: "interrupted", taskStatus: "stopped" },
        { status: "completed", taskStatus: "completed" },
      ]);
    });
  });
});

describe("active thread disconnect reconciliation triggers", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // After a tunnel flap the daemon can wait its full 30 s reconnect backoff,
  // so each case reconnects 31 s after the drop (#1956).
  async function reopenSameInstance(
    harness: TestAppHarness,
    args: {
      hostId: string;
      hostName: string;
      activeThreadIds: string[];
      turnEnded?: true;
    },
  ): Promise<string> {
    await vi.advanceTimersByTimeAsync(31_000);
    const response = await harness.app.request("/internal/session/open", {
      method: "POST",
      headers: internalAuthHeaders(harness, { hostId: args.hostId }),
      body: JSON.stringify({
        hostId: args.hostId,
        instanceId: "instance-1",
        hostName: args.hostName,
        hasMachineCredential: false,
        platform: "darwin",
        dataDir: "/tmp/host-daemon-active-same-instance",
        localApiPort: null,
        protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
        activeThreads: args.activeThreadIds.map((threadId) => ({
          threadId,
          ...(args.turnEnded ? { turnEnded: true } : {}),
        })),
      }),
    });
    expect(response.status).toBe(201);
    return ((await response.json()) as { sessionId: string }).sessionId;
  }

  function listTypesAfterTurnStart(harness: TestAppHarness, threadId: string) {
    return listEvents(harness.deps.db, { threadId })
      .filter((row) => row.type !== "turn/started")
      .map((row) => row.type);
  }

  it("keeps a running turn when the same daemon's socket comes back within the grace", async () => {
    await withTestHarness(async (harness) => {
      const { host, session, thread } = seedActiveTurnThread(harness);

      vi.useFakeTimers();
      handleDaemonSocketClosed(harness.deps, { sessionId: session.id });
      const sessionId = await reopenSameInstance(harness, {
        hostId: host.id,
        hostName: host.name,
        activeThreadIds: [thread.id],
      });
      harness.deps.hub.registerDaemon(
        sessionId,
        host.id,
        createMockHubSocket(),
      );
      await vi.advanceTimersByTimeAsync(DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS);

      expect(getThread(harness.deps.db, thread.id)?.status).toBe("active");
      expect(listTypesAfterTurnStart(harness, thread.id)).toEqual([]);
    });
  });

  it("interrupts by the deadline when the session reopens but its socket never arrives", async () => {
    await withTestHarness(async (harness) => {
      const { host, session, thread } = seedActiveTurnThread(harness);

      vi.useFakeTimers();
      handleDaemonSocketClosed(harness.deps, { sessionId: session.id });
      await reopenSameInstance(harness, {
        hostId: host.id,
        hostName: host.name,
        activeThreadIds: [thread.id],
      });
      await vi.advanceTimersByTimeAsync(
        DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS - 31_000 - 1,
      );
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("active");

      await vi.advanceTimersByTimeAsync(1);
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("error");
      expect(listTypesAfterTurnStart(harness, thread.id)).toEqual([
        "turn/completed",
        "system/error",
        "system/thread/interrupted",
      ]);
    });
  });

  it("starts the deadline when a reopen replaces the socket before its close callback runs", async () => {
    await withTestHarness(async (harness) => {
      const { host, session, thread } = seedActiveTurnThread(harness);
      harness.deps.hub.registerDaemon(
        session.id,
        host.id,
        createMockHubSocket(),
      );

      vi.useFakeTimers();
      await reopenSameInstance(harness, {
        hostId: host.id,
        hostName: host.name,
        activeThreadIds: [thread.id],
      });
      // The old socket's close callback arrives after the replacement.
      handleDaemonSocketClosed(harness.deps, { sessionId: session.id });
      await vi.advanceTimersByTimeAsync(
        DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS - 1,
      );
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("active");

      await vi.advanceTimersByTimeAsync(1);
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("error");
    });
  });

  it("re-arms the running-turn deadline when an HTTP-only reopen revives an interrupted turn", async () => {
    await withTestHarness(async (harness) => {
      const { host, session, thread } = seedActiveTurnThread(harness);

      vi.useFakeTimers();
      handleDaemonSocketClosed(harness.deps, { sessionId: session.id });
      await vi.advanceTimersByTimeAsync(DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS);
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("error");

      // The daemon still runs the turn, but its new socket never arrives.
      await reopenSameInstance(harness, {
        hostId: host.id,
        hostName: host.name,
        activeThreadIds: [thread.id],
      });
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("active");
      await vi.advanceTimersByTimeAsync(DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS);
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("error");
    });
  });

  it("keeps a turn that ended on the host, fails it if that end never lands, and settles it without its restart retry if it lands late (#2636)", async () => {
    await withTestHarness(async (harness) => {
      const { environment, host, session, thread } = seedThreadFixture(
        harness,
        { thread: { status: "active" } },
      );
      const providerThreadId = "claude-session-1";
      seedThreadRuntimeState(harness.deps, {
        environmentId: environment.id,
        providerThreadId,
        threadId: thread.id,
      });
      seedTurnStarted(harness.deps, {
        environmentId: environment.id,
        providerThreadId,
        threadId: thread.id,
        turnId: "turn-1",
      });
      const [request] = listEvents(harness.deps.db, { threadId: thread.id })
        .filter((row) => row.type === "client/turn/requested")
        .map(
          (row) => JSON.parse(row.data) as { requestId: ClientTurnRequestId },
        );
      if (request === undefined) throw new Error("expected a turn request");
      seedStoredEvent(harness.deps, {
        threadId: thread.id,
        sequence: 4,
        type: "turn/input/accepted",
        scope: turnScope("turn-1"),
        providerThreadId,
        data: { providerThreadId, clientRequestId: request.requestId },
      });
      vi.useFakeTimers();
      handleDaemonSocketClosed(harness.deps, { sessionId: session.id });
      await vi.advanceTimersByTimeAsync(DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS);
      // The provider-retry plugin's restart retry: a nudge, since the agent took the input.
      await retryFailedTurn(harness.deps, {
        thread: getThread(harness.deps.db, thread.id) ?? thread,
        request: {
          turnRequestId: request.requestId,
          sendAt: Date.now() + 60_000,
          reason: "App restarted",
        },
      });

      const sessionId = await reopenSameInstance(harness, {
        hostId: host.id,
        hostName: host.name,
        activeThreadIds: [thread.id],
        turnEnded: true,
      });
      harness.deps.hub.registerDaemon(
        sessionId,
        host.id,
        createMockHubSocket(),
      );

      expect(getThread(harness.deps.db, thread.id)?.status).toBe("active");
      // The turn's end never lands: the turn fails again, as a reconnect on main fails it.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("error");

      // Its success lands late after all: the turn settles.
      const prepare = vi.spyOn(harness.db.$client, "prepare");
      await harness.app.request("/internal/session/events", {
        method: "POST",
        headers: internalAuthHeaders(harness, { hostId: host.id }),
        body: JSON.stringify({
          sessionId,
          eventGroups: groupHostDaemonEvents([
            createTestDaemonEventEnvelope({
              event: {
                type: "turn/completed",
                threadId: thread.id,
                providerThreadId,
                scope: turnScope("turn-1"),
                status: "completed",
              },
            }),
          ]),
        }),
      });
      const sqls = prepare.mock.calls.map(([sql]) => String(sql));
      prepare.mockRestore();
      // It reads the latest request once. Each status update also looks up who sent it (one indexed read).
      expect(
        sqls.filter(
          (sql) =>
            sql.includes("client/turn/requested") &&
            !sql.includes("$.senderThreadId"),
        ),
      ).toHaveLength(1);
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("idle");

      // The restart retry reaches dispatch: the turn it would redo recovered, so it doesn't run.
      await runQueuedMessageDispatch(harness.deps, {
        kind: "time-reached",
        now: Date.now() + 120_000,
      });
      expect(
        listEvents(harness.deps.db, { threadId: thread.id }).filter(
          (row) => row.type === "client/turn/requested",
        ),
      ).toHaveLength(1);
      expect(listQueuedThreadMessages(harness.deps.db, thread.id)).toEqual([]);
    });
  });

  it("settles a late success with no restart retry to cancel, and only after a host loss (#2636)", async () => {
    await withTestHarness(async (harness) => {
      const { environment, host, project, session, thread } =
        seedActiveTurnThread(harness);
      const failed = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        status: "error",
      });
      seedTurnStarted(harness.deps, {
        environmentId: environment.id,
        threadId: failed.id,
        turnId: "t-1",
      });
      vi.useFakeTimers();
      handleDaemonSocketClosed(harness.deps, { sessionId: session.id });
      await vi.advanceTimersByTimeAsync(DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS);
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("error");

      // Its end was in flight at reconnect, and its retry is still being scheduled, was declined or was cancelled.
      const sessionId = await reopenSameInstance(harness, {
        hostId: host.id,
        hostName: host.name,
        activeThreadIds: [],
      });
      const postCompleted = (threadId: string, turnId: string) =>
        harness.app.request("/internal/session/events", {
          method: "POST",
          headers: internalAuthHeaders(harness, { hostId: host.id }),
          body: JSON.stringify({
            sessionId,
            eventGroups: groupHostDaemonEvents([
              createTestDaemonEventEnvelope({
                event: {
                  type: "turn/completed",
                  threadId,
                  providerThreadId: `provider-${turnId}`,
                  scope: turnScope(turnId),
                  status: "completed",
                },
              }),
            ]),
          }),
        });
      await postCompleted(thread.id, "turn-live-1");
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("idle");
      // A thread that failed for another reason stays failed, as before.
      await postCompleted(failed.id, "t-1");
      expect(getThread(harness.deps.db, failed.id)?.status).toBe("error");
    });
  });

  it.each([
    ["revived", "active", "idle"],
    ["finished offline", "error", "idle"],
    ["top-level", "active", "idle"],
    ["top-level", "error", "idle"],
    ["wrong request", "error", "error"],
    ["also stopped", "error", "error"],
  ] as const)(
    "settles a late success only for its accepted request after host loss (%s, %s, #3460)",
    async (scenario, status, expected) => {
      await withTestHarness(async (harness) => {
        const { deps, db } = harness;
        const { session, thread: parent } = seedThreadFixture(harness);
        const { projectId, environmentId } = parent;
        const isChild = scenario !== "top-level";
        const { id: threadId } = seedThread(deps, {
          environmentId,
          projectId,
          parentThreadId: isChild ? parent.id : null,
          status,
        });
        seedThreadRuntimeState(deps, {
          threadId: parent.id,
          environmentId,
          providerThreadId: "parent",
        });
        const turn = {
          threadId,
          providerThreadId: "review",
          scope: turnScope("t1"),
        };
        const completed = {
          ...turn,
          type: "turn/completed",
          status: "completed",
        } as const;
        seedThreadRuntimeState(deps, { ...turn, environmentId });
        const clientRequestId = encodeClientTurnRequestIdNumber({
          value: scenario === "wrong request" ? 2 : 1,
        });
        const stop = {
          threadId,
          type: "system/thread/interrupted" as const,
          scope: threadScope(),
        };
        seedStoredEvent(deps, {
          ...stop,
          sequence: 3,
          data: {
            reason: "host-daemon-restarted",
            cause: "host-connection-lost",
          },
        });
        if (scenario === "also stopped") {
          seedStoredEvent(deps, {
            ...stop,
            sequence: 4,
            data: { reason: "manual-stop" },
          });
        }
        vi.useFakeTimers();
        const prepare = vi.spyOn(db.$client, "prepare");
        onTestFinished(() => prepare.mockRestore());
        const response = await harness.app.request("/internal/session/events", {
          method: "POST",
          headers: internalAuthHeaders(harness),
          body: JSON.stringify({
            sessionId: session.id,
            eventGroups: groupHostDaemonEvents([
              { threadId, event: { ...turn, type: "turn/started" } },
              {
                threadId,
                event: {
                  ...turn,
                  type: "turn/input/accepted",
                  clientRequestId,
                },
              },
              { threadId, event: completed },
            ]),
          }),
        });
        expect(response.status).toBe(200);
        expect(getThread(db, threadId)?.status).toBe(expected);
        if (expected === "idle") {
          // The early interruption check already proved host loss.
          expect(prepare).not.toHaveBeenCalledWith(
            expect.stringMatching(/count\(\*\).*host-daemon-restarted/),
          );
          // A replay needs only the thread row, even with its full turn history.
          prepare.mockClear();
          applyTurnCompletedEvent(deps, completed, 2);
          expect(prepare).toHaveBeenCalledTimes(1);
        }
        await vi.advanceTimersByTimeAsync(3_000);
        vi.useRealTimers();
        const notices = () =>
          listQueuedThreadCommands(harness, "turn.submit", parent.id);
        await expect
          .poll(notices)
          .toHaveLength(isChild && expected === "idle" ? 1 : 0);
      });
    },
  );

  it("settles a thread still active after its turn completed at a restart, not one whose newest turn didn't (#3460)", async () => {
    await withTestHarness(async (harness) => {
      const { environment, host, project, thread } = seedThreadFixture(
        harness,
        { thread: { status: "active" } },
      );
      const providerThreadId = "claude-session-1";
      const request = (threadId: string) =>
        seedThreadRuntimeState(harness.deps, {
          environmentId: environment.id,
          providerThreadId,
          threadId,
          sequenceStart: getLatestThreadSequence(harness.db, { threadId }) + 1,
        });
      const start = (threadId: string, turnId: string) =>
        seedTurnStarted(harness.deps, {
          environmentId: environment.id,
          providerThreadId,
          threadId,
          turnId,
        });
      const end = (
        threadId: string,
        turnId: string,
        status: "completed" | "interrupted",
      ) =>
        seedStoredEvent(harness.deps, {
          threadId,
          sequence: getLatestThreadSequence(harness.db, { threadId }) + 1,
          type: "turn/completed",
          scope: turnScope(turnId),
          providerThreadId,
          data: { providerThreadId, status },
        });
      const active = () =>
        seedThread(harness.deps, {
          projectId: project.id,
          environmentId: environment.id,
          status: "active",
        }).id;
      // Its turn's success landed but left it active.
      request(thread.id);
      start(thread.id, "turn-1");
      end(thread.id, "turn-1", "completed");
      // Revived, then lost again: only Cloudroom's `interrupted` end.
      const revived = active();
      request(revived);
      start(revived, "turn-1");
      end(revived, "turn-1", "interrupted");
      // The agent's own turn after a background job (#1114), lost after the first one completed.
      const background = active();
      request(background);
      start(background, "turn-1");
      end(background, "turn-1", "completed");
      start(background, "turn-2");
      end(background, "turn-2", "interrupted");
      // A steer into the running turn, then that turn's success: no turn started after the steer.
      const steered = active();
      request(steered);
      start(steered, "turn-1");
      request(steered);
      end(steered, "turn-1", "completed");

      const response = await harness.app.request("/internal/session/open", {
        method: "POST",
        headers: internalAuthHeaders(harness, { hostId: host.id }),
        body: JSON.stringify({
          hostId: host.id,
          instanceId: "instance-restarted",
          hostName: host.name,
          hasMachineCredential: false,
          platform: "darwin",
          dataDir: "/tmp/host-daemon-stale-active",
          localApiPort: null,
          protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
          activeThreads: [],
        }),
      });

      expect(response.status).toBe(201);
      // Nothing failed, so no restart retry runs its finished work again.
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("idle");
      expect(
        listEvents(harness.deps.db, { threadId: thread.id }).at(-1)?.type,
      ).toBe("turn/completed");
      // The others fail as before, with what provider-retry's "App restarted" retry reads.
      for (const threadId of [revived, background, steered]) {
        expect(getThread(harness.deps.db, threadId)?.status).toBe("error");
        expect(
          buildTurnFailedEvent(harness.deps.db, threadId)?.interruptionReason,
        ).toBe("host-daemon-restarted");
      }
    });
  });

  it("never fails a turn sent after a Stop inside the turn-end deadline (#2636)", async () => {
    await withTestHarness(async (harness) => {
      const { environment, host, session, thread } =
        seedActiveTurnThread(harness);
      vi.useFakeTimers();
      handleDaemonSocketClosed(harness.deps, { sessionId: session.id });
      await vi.advanceTimersByTimeAsync(DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS);
      const sessionId = await reopenSameInstance(harness, {
        hostId: host.id,
        hostName: host.name,
        activeThreadIds: [thread.id],
        turnEnded: true,
      });
      harness.deps.hub.registerDaemon(
        sessionId,
        host.id,
        createMockHubSocket(),
      );
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("active");

      // Stop, then a new message whose turn/started hasn't landed when the old deadline is due.
      requestThreadStopForCurrentState(harness.deps, thread, environment);
      finalizeStoppedThread(harness.deps, { threadId: thread.id });
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("idle");
      const send = () =>
        seedThreadRuntimeState(harness.deps, {
          environmentId: environment.id,
          providerThreadId: "provider-turn-live-1",
          sequenceStart:
            getLatestThreadSequence(harness.deps.db, { threadId: thread.id }) +
            1,
          threadId: thread.id,
        });
      send();
      applyLoggedThreadLifecycleEvent(harness.deps, {
        event: { type: "run.started" },
        threadId: thread.id,
      });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("active");

      // A newer request's unsent end replaces the deadline its predecessor armed.
      const listEnded = () =>
        reconcileDaemonReportedThreads(harness.deps, {
          activeThreadIds: [thread.id],
          turnEndedThreadIds: [thread.id],
          hostId: host.id,
          sessionId,
          sameDaemonInstance: true,
        });
      await listEnded();
      send();
      await listEnded();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("error");
    });
  });

  it("leaves the restart re-arm to the listener, not the startup sweep", async () => {
    await withTestHarness(async (harness) => {
      const { session, thread } = seedActiveTurnThread(harness);
      harness.deps.hub.unregisterDaemon(session.id);

      vi.useFakeTimers();
      await runStartupRecoverySweep(harness.deps);
      await vi.advanceTimersByTimeAsync(DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS);
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("active");
    });
  });

  it("starts the running-turn deadline again after a server restart", async () => {
    await withTestHarness(async (harness) => {
      // A restarted server: a running turn, no daemon socket and no timers.
      const { session, thread } = seedActiveTurnThread(harness);
      harness.deps.hub.unregisterDaemon(session.id);

      vi.useFakeTimers();
      startRunningTurnDeadlinesAfterRestart(harness.deps);
      await vi.advanceTimersByTimeAsync(
        DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS - 1,
      );
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("active");

      await vi.advanceTimersByTimeAsync(1);
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("error");
    });
  });

  it.each(["instance-1", "instance-restarted"])(
    "distinguishes a missing turn from a daemon restart for %s",
    async (instanceId) => {
      await withTestHarness(async (harness) => {
        const { host, session, thread } = seedActiveTurnThread(harness);

        handleDaemonSocketClosed(harness.deps, { sessionId: session.id });

        const response = await harness.app.request("/internal/session/open", {
          method: "POST",
          headers: internalAuthHeaders(harness, {
            hostId: host.id,
          }),
          body: JSON.stringify({
            hostId: host.id,
            instanceId,
            hostName: host.name,
            hasMachineCredential: false,
            platform: "darwin",
            dataDir: "/tmp/host-daemon-active-restarted-instance",
            localApiPort: null,
            protocolVersion: HOST_DAEMON_PROTOCOL_VERSION,
            activeThreads: [],
          }),
        });

        expect(response.status).toBe(201);
        expect(getThread(harness.deps.db, thread.id)?.status).toBe("error");
        const rows = listEvents(harness.deps.db, {
          threadId: thread.id,
        }).filter((row) => row.type !== "turn/started");
        expect(rows.map((row) => row.type)).toEqual([
          "turn/completed",
          "system/error",
          "system/thread/interrupted",
        ]);
        expect(JSON.parse(rows[0]!.data)).toMatchObject({
          status: "interrupted",
        });
        expect(JSON.parse(rows[1]!.data)).toMatchObject({
          code: "thread_command_failed",
          message:
            instanceId === "instance-1"
              ? "Thread interrupted because the connection to the host was lost"
              : "Thread interrupted because the host daemon disconnected",
          detail: "Please retry the thread to continue.",
        });
        expect(JSON.parse(rows[2]!.data)).toEqual({
          reason: "host-daemon-restarted",
          ...(instanceId === "instance-1"
            ? { cause: "host-connection-lost" }
            : {}),
        });
      });
    },
  );

  it.each([
    ["a started turn", true],
    ["a turn the daemon had not started yet", false],
  ])("tells a running child's parent once for %s, through a restart, a revive, a second deadline and a late report", async (_label, started) => {
    await withTestHarness(async (harness) => {
      const { host, session, environment, project, thread: parent } =
        seedThreadFixture(harness, {});
      setThreadExecutionOverride(harness.deps.db, { threadId: parent.id, modelOverride: "gpt-5" });
      const child = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        parentThreadId: parent.id,
        status: "active",
      });
      if (started) {
        seedTurnStarted(harness.deps, { environmentId: environment.id, threadId: child.id, turnId: "turn-1" });
      }
      const open = async (activeThreads: { threadId: string }[]) => {
        const response = await harness.app.request("/internal/session/open", {
          method: "POST",
          headers: internalAuthHeaders(harness, { hostId: host.id }),
          body: JSON.stringify({
            hostId: host.id, instanceId: "instance-restarted", hostName: host.name, hasMachineCredential: false,
            platform: "darwin", dataDir: "/tmp/host-daemon-child-failure", localApiPort: null,
            protocolVersion: HOST_DAEMON_PROTOCOL_VERSION, activeThreads,
          }),
        });
        return ((await response.json()) as { sessionId: string }).sessionId;
      };
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      handleDaemonSocketClosed(harness.deps, { sessionId: session.id });
      await open([]); // A new daemon: the turn fails.
      await vi.advanceTimersByTimeAsync(3_000);
      const sessionId = await open([{ threadId: child.id }]); // HTTP-only revive.
      expect(getThread(harness.deps.db, child.id)?.status).toBe("active");
      await vi.advanceTimersByTimeAsync(DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS + 3_000);
      expect(getThread(harness.deps.db, child.id)?.status).toBe("error");
      await harness.app.request("/internal/session/events", {
        method: "POST",
        headers: internalAuthHeaders(harness, { hostId: host.id }),
        body: JSON.stringify({
          sessionId,
          eventGroups: groupHostDaemonEvents([
            ...(started
              ? []
              : [
                  createTestDaemonEventEnvelope({
                    event: {
                      type: "turn/started", threadId: child.id, providerThreadId: "claude-session-1",
                      scope: turnScope("turn-1"),
                    },
                  }),
                ]),
            createTestDaemonEventEnvelope({
              event: {
                type: "turn/completed", threadId: child.id, providerThreadId: "claude-session-1",
                scope: turnScope("turn-1"), status: "interrupted",
              },
            }),
          ]),
        }),
      });
      await vi.advanceTimersByTimeAsync(3_000);

      expect(
        listQueuedThreadMessages(harness.deps.db, parent.id).filter((row) =>
          row.content.includes(child.id),
        ),
      ).toHaveLength(1);
    });
  });

  it("records a lost host connection after the live event window elapses without a reconnect", async () => {
    await withTestHarness(async (harness) => {
      const { session, thread } = seedActiveTurnThread(harness);

      vi.useFakeTimers();
      handleDaemonSocketClosed(harness.deps, { sessionId: session.id });

      await vi.advanceTimersByTimeAsync(DAEMON_DISCONNECT_GRACE_MS + 1);
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("active");
      expect(
        listEvents(harness.deps.db, { threadId: thread.id })
          .filter((row) => row.type !== "turn/started")
          .map((row) => row.type),
      ).toEqual([]);

      await vi.advanceTimersByTimeAsync(
        DAEMON_ACTIVE_WORK_DISCONNECT_GRACE_MS - DAEMON_DISCONNECT_GRACE_MS,
      );
      expect(getThread(harness.deps.db, thread.id)?.status).toBe("error");
      expect(
        listEvents(harness.deps.db, { threadId: thread.id })
          .filter((row) => row.type !== "turn/started")
          .map((row) => ({
            data: JSON.parse(row.data),
            type: row.type,
          })),
      ).toEqual([
        expect.objectContaining({
          type: "turn/completed",
        }),
        expect.objectContaining({
          data: expect.objectContaining({
            code: "thread_command_failed",
            message:
              "Thread interrupted because the connection to the host was lost",
            detail: "Please retry the thread to continue.",
          }),
          type: "system/error",
        }),
        expect.objectContaining({
          data: {
            reason: "host-daemon-restarted",
            cause: "host-connection-lost",
          },
          type: "system/thread/interrupted",
        }),
      ]);
    });
  });
});
