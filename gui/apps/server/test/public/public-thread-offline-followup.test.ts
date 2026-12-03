import {
  archiveThread,
  createQueuedThreadMessage,
  getThread,
  hostDaemonSessions,
  listEvents,
  listQueuedThreadMessages,
} from "@cloudroom/db";
import { eq } from "drizzle-orm";
import { queuedMessageWaitingOnSchema } from "@cloudroom/domain";
import { sendMessageResponseSchema } from "@cloudroom/server-contract";
import { describe, expect, it, vi } from "vitest";
import { applyLoggedThreadLifecycleEvent } from "../../src/services/threads/lifecycle-outcome.js";
import { queueParentSystemMessage } from "../../src/services/threads/parent-system-messages.js";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import {
  onDaemonSocketClose,
  onDaemonSocketOpen,
} from "../../src/ws/daemon-protocol.js";
import {
  listQueuedThreadCommands,
  registerTestHostRpcCapture,
  reportQueuedCommandSuccess,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import { readJson } from "../helpers/json.js";
import {
  seedEnvironment,
  seedHost,
  seedProjectWithSource,
  seedSession,
  seedThread,
  seedThreadRuntimeState,
  seedTurnStarted,
} from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

describe("offline host follow-ups", () => {
  it.each([
    {
      mode: "steer-if-active",
      status: "idle",
      waitingOn: { kind: "host-offline", hostName: "M5" },
    },
    {
      mode: "queue-if-active",
      status: "active",
      waitingOn: { kind: "thread-busy" },
    },
    {
      // The daemon drops during the send's own host reads (#1283).
      dropsDuringSend: true,
      mode: "steer-if-active",
      status: "idle",
      waitingOn: { kind: "host-offline", hostName: "M5" },
    },
    {
      // A loaded host never answers the send's skill scan (#3493)...
      slowHost: "scan",
      mode: "steer-if-active",
      status: "active",
      waitingOn: { kind: "thread-busy" },
    },
    {
      // ...but a thread archived meanwhile refuses it (#3493)...
      slowHost: "scan",
      archivedDuringSend: true,
      mode: "steer-if-active",
      status: "active",
      waitingOn: { kind: "thread-busy" },
    },
    {
      // ...or went silent with its socket still open, a stale lease (#3493).
      slowHost: "lease",
      mode: "steer-if-active",
      status: "active",
      waitingOn: { kind: "thread-busy" },
    },
  ] as const)("queues an offline $status follow-up", async (testCase) => {
    await withTestHarness(async (harness) => {
      const host = seedHost(harness.deps, {
        id: "host-offline-followup",
        name: "M5",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/offline-followup",
        });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        status: testCase.status,
      });
      seedThreadRuntimeState(harness.deps, {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: "provider-offline-followup",
      });
      if (testCase.status === "active") {
        seedTurnStarted(harness.deps, {
          environmentId: environment.id,
          providerThreadId: "provider-offline-followup",
          threadId: thread.id,
          turnId: "turn-current",
        });
      }
      if ("dropsDuringSend" in testCase) {
        const session = seedSession(harness.deps, host.id);
        const socket = registerTestHostRpcCapture(harness.deps, {
          hostId: host.id,
          sessionId: session.id,
        });
        const send = socket.send.bind(socket);
        socket.send = (data) =>
          data.includes('"host.list_files"')
            ? queueMicrotask(() => onDaemonSocketClose(harness.deps, session.id))
            : send(data);
      }
      const input = [
        {
          type: "text" as const,
          text: "Continue when M5 reconnects",
          mentions: [],
        },
      ];
      const sendFollowUp = (text = input) =>
        harness.app.request(`/api/v1/threads/${thread.id}/send`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            input: text,
            mode: testCase.mode,
            model: "gpt-5",
            permissionMode: "full",
            reasoningLevel: "medium",
            serviceTier: "default",
          }),
        });
      if ("slowHost" in testCase) {
        const session = seedSession(harness.deps, host.id);
        const socket = registerTestHostRpcCapture(harness.deps, {
          hostId: host.id,
          sessionId: session.id,
        });
        const send = socket.send.bind(socket);
        socket.send = (data) => {
          if (
            testCase.slowHost !== "scan" ||
            !data.includes('"host.list_files"')
          )
            return send(data);
          if ("archivedDuringSend" in testCase)
            archiveThread(harness.db, harness.hub, thread.id);
        };
        if (testCase.slowHost === "lease") {
          // A message this session read the thread's setup, which a silent
          // host must not reuse: the turn would never reach it.
          const primed = await sendFollowUp([
            { type: "text", text: "Earlier", mentions: [] },
          ]);
          expect(await readJson(primed)).toMatchObject({ delivery: "sent" });
          await reportQueuedCommandSuccess(
            harness,
            await waitForQueuedCommand(
              harness,
              ({ command }) => command.type === "turn.submit",
            ),
            { appliedAs: "steer" },
          );
          harness.db
            .update(hostDaemonSessions)
            .set({ leaseExpiresAt: Date.now() - 1 })
            .where(eq(hostDaemonSessions.id, session.id))
            .run();
        }
        vi.useFakeTimers({
          toFake: ["setTimeout", "clearTimeout", "Date"],
          shouldAdvanceTime: true,
        });
      }
      const eventCountBeforeSend = listEvents(harness.db, {
        threadId: thread.id,
      }).length;

      let answered = false;
      const sending = Promise.resolve(sendFollowUp()).finally(() => {
        answered = true;
      });
      // A host that never answers: the send waits out its timeouts.
      while ("slowHost" in testCase && !answered) {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      vi.useRealTimers();
      const response = await sending;
      if ("archivedDuringSend" in testCase) {
        expect(response.status).toBe(409);
        expect(listQueuedThreadMessages(harness.db, thread.id)).toEqual([]);
        return;
      }

      expect(response.status).toBe(200);
      const body = sendMessageResponseSchema.parse(await readJson(response));
      expect(body).toMatchObject({
        delivery: "queued",
        queuedMessage: { sendAt: null },
      });
      if (body.delivery !== "queued") {
        throw new Error("expected the offline follow-up to queue");
      }
      expect(getThread(harness.db, thread.id)?.status).toBe(testCase.status);

      const queued = listQueuedThreadMessages(harness.db, thread.id);
      expect(queued).toHaveLength(1);
      expect(queued[0]).toMatchObject({
        id: body.queuedMessage.id,
        sendAt: null,
        failureReason: null,
      });
      expect(listEvents(harness.db, { threadId: thread.id })).toHaveLength(
        eventCountBeforeSend,
      );

      const reconnectSession = seedSession(harness.deps, host.id);
      const reconnectSocket = registerTestHostRpcCapture(harness.deps, {
        hostId: host.id,
        sessionId: reconnectSession.id,
      });
      onDaemonSocketOpen(harness.deps, {
        hostId: host.id,
        sessionId: reconnectSession.id,
        socket: reconnectSocket,
      });

      if (testCase.status === "active") {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(
          listQueuedThreadCommands(harness, "turn.submit", thread.id),
        ).toEqual([]);
      }
      expect(body).toMatchObject({
        queuedMessage: { waitingOn: testCase.waitingOn },
      });
      expect(
        queuedMessageWaitingOnSchema.parse(JSON.parse(queued[0]!.waitingOn!)),
      ).toEqual(testCase.waitingOn);

      if (testCase.status === "active") {
        applyLoggedThreadLifecycleEvent(harness.deps, {
          event: { type: "run.succeeded" },
          threadId: thread.id,
        });
        await runQueuedMessageDispatch(harness.deps, {
          kind: "thread-ready",
          threadId: thread.id,
        });
      }

      const dispatched = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "turn.submit" && command.threadId === thread.id,
      );
      if (dispatched.command.type !== "turn.submit") {
        throw new Error("expected the queued follow-up to dispatch");
      }
      expect(dispatched.command).toMatchObject({
        threadId: thread.id,
        input,
        target: { mode: "start" },
      });
      expect(listQueuedThreadMessages(harness.db, thread.id)).toEqual([]);
      expect(listEvents(harness.db, { threadId: thread.id })).toHaveLength(
        eventCountBeforeSend + 1,
      );
    });
  });

  it("holds a queued message the host dropped after it was sent (#2279)", async () => {
    await withTestHarness(async (harness) => {
      const host = seedHost(harness.deps, {
        id: "host-unconfirmed",
        name: "M5",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/unconfirmed",
      });
      const thread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      seedThreadRuntimeState(harness.deps, {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: "provider-unconfirmed",
      });
      const connect = () => {
        const session = seedSession(harness.deps, host.id);
        const socket = registerTestHostRpcCapture(harness.deps, {
          hostId: host.id,
          sessionId: session.id,
        });
        onDaemonSocketOpen(harness.deps, {
          hostId: host.id,
          sessionId: session.id,
          socket,
        });
        return { session, socket };
      };
      const { session, socket } = connect();
      const send = socket.send.bind(socket);
      socket.send = (data) => {
        send(data);
        if (data.includes('"turn.submit"')) {
          queueMicrotask(() => onDaemonSocketClose(harness.deps, session.id));
        }
      };
      const queued = createQueuedThreadMessage(harness.db, harness.hub, {
        threadId: thread.id,
        content: [{ type: "text", text: "Queued work", mentions: [] }],
        model: "gpt-5",
        reasoningLevel: "medium",
        permissionMode: "full",
        serviceTier: "default",
        waitingOn: { kind: "thread-busy" },
        sendAt: null,
        payload: { kind: "inline" },
        systemNotice: null,
      });
      const sendNow = await harness.app.request(
        `/api/v1/threads/${thread.id}/queued-messages/${queued.id}/send`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: "auto" }),
        },
      );
      expect(sendNow.status).toBe(200);
      await waitForQueuedCommand(
        harness,
        ({ command }) => command.type === "turn.submit",
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 20));

      // The host may still have it: held, never sent again by itself.
      const [held] = listQueuedThreadMessages(harness.db, thread.id);
      expect(held).toMatchObject({
        payloadKind: "retry",
        sortKey: queued.sortKey,
        failureReason: expect.stringContaining("It may still arrive"),
      });
      connect();
      await runQueuedMessageDispatch(harness.deps, {
        kind: "host-connected",
        hostId: host.id,
      });
      expect(
        listQueuedThreadCommands(harness, "turn.submit", thread.id),
      ).toEqual([]);
      expect(listQueuedThreadMessages(harness.db, thread.id)).toEqual([held]);
    });
  });

  it("keeps a child report the offline host missed and sends it once on reconnect (#917)", async () => {
    await withTestHarness(async (harness) => {
      const host = seedHost(harness.deps, { id: "host-offline-report" });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/offline-report",
      });
      const parent = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
      });
      seedThreadRuntimeState(harness.deps, {
        threadId: parent.id,
        environmentId: environment.id,
        providerThreadId: "provider-offline-report",
      });

      await queueParentSystemMessage(harness.deps, {
        input: [{ type: "text", text: "Child finished", mentions: [] }],
        parentThreadId: parent.id,
        systemMessageKind: "child-completed",
        systemMessageSubject: {
          kind: "thread",
          threadId: "child-1",
          threadName: "Child",
        },
      });
      expect(
        JSON.parse(
          listQueuedThreadMessages(harness.db, parent.id)[0]!.waitingOn!,
        ),
      ).toMatchObject({ kind: "host-offline" });

      const session = seedSession(harness.deps, host.id);
      const socket = registerTestHostRpcCapture(harness.deps, {
        hostId: host.id,
        sessionId: session.id,
      });
      onDaemonSocketOpen(harness.deps, {
        hostId: host.id,
        sessionId: session.id,
        socket,
      });
      await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "turn.submit" && command.threadId === parent.id,
      );
      await runQueuedMessageDispatch(harness.deps, {
        kind: "host-connected",
        hostId: host.id,
      });
      expect(
        listQueuedThreadCommands(harness, "turn.submit", parent.id),
      ).toHaveLength(1);
      expect(listQueuedThreadMessages(harness.db, parent.id)).toEqual([]);
    });
  });
});
