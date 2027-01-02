import { HUMAN_CLICK_THREAD_HEADER } from "@cloudroom/config/human-click";
import { and, eq } from "drizzle-orm";
import {
  events,
  getThread,
  listQueuedThreadMessages,
  setQueuedThreadMessageWaitingOn,
  threads,
} from "@cloudroom/db";
import {
  threadScope,
  turnRequestEventDataSchema,
  turnScope,
} from "@cloudroom/domain";
import {
  groupHostDaemonEvents,
  type HostDaemonEventEnvelope,
} from "@cloudroom/host-daemon-contract";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { hasHeldChildThreadReport, queueChildThreadTurnNotificationBestEffort } from "../../../src/services/threads/child-thread-notifications.js";
import { applyLoggedThreadLifecycleEvent } from "../../../src/services/threads/lifecycle-outcome.js";
import { requestQueuedMessageDispatch } from "../../../src/services/threads/queued-message-dispatch.js";
import { isHardQueueHeld } from "../../../src/services/threads/thread-parent.js";
import { sendThreadMessage } from "../../../src/services/threads/thread-send.js";
import { acceptThreadSendRequest } from "../../../src/services/threads/thread-send-request.js";
import { parseStoredQueuedThreadMessageWaitingOn } from "../../../src/services/threads/thread-queued-messages.js";
import { retryFailedTurn } from "../../../src/services/threads/turn-retry.js";
import {
  internalAuthHeaders,
  reportQueuedCommandError,
  reportQueuedCommandSuccess,
  waitForQueuedCommand,
} from "../../helpers/commands.js";
import { textInput } from "../../helpers/prompt-input.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedQueuedMessage,
  seedThread,
  seedThreadRuntimeState,
} from "../../helpers/seed.js";
import {
  withTestHarness,
  type TestAppHarness,
} from "../../helpers/test-app.js";

interface FamilyFixture {
  child: ReturnType<typeof seedThread>;
  environment: ReturnType<typeof seedEnvironment>;
  parent: ReturnType<typeof seedThread>;
  sessionId: string;
}

function seedFamily(harness: TestAppHarness, suffix: string): FamilyFixture {
  const { host, session } = seedHostSession(harness.deps, {
    id: `host-${suffix}`,
  });
  const { project } = seedProjectWithSource(harness.deps, {
    hostId: host.id,
  });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
  });
  const parent = seedThread(harness.deps, {
    environmentId: environment.id,
    projectId: project.id,
    title: "Parent",
  });
  seedThreadRuntimeState(harness.deps, {
    environmentId: environment.id,
    providerThreadId: `provider-parent-${suffix}`,
    threadId: parent.id,
  });
  const child = seedThread(harness.deps, {
    environmentId: environment.id,
    parentThreadId: parent.id,
    projectId: project.id,
    title: "Child",
  });
  seedThreadRuntimeState(harness.deps, {
    environmentId: environment.id,
    providerThreadId: `provider-child-${suffix}`,
    threadId: child.id,
  });
  return {
    child,
    environment,
    parent,
    sessionId: session.id,
  };
}

async function postEventBatch(args: {
  events: HostDaemonEventEnvelope[];
  harness: TestAppHarness;
  sessionId: string;
}): Promise<Response> {
  return args.harness.app.request("/internal/session/events", {
    method: "POST",
    headers: internalAuthHeaders(args.harness),
    body: JSON.stringify({
      sessionId: args.sessionId,
      eventGroups: groupHostDaemonEvents(args.events),
    }),
  });
}

/** Posts a family thread's events in one turn (#4543). */
function familyPoster(
  harness: TestAppHarness,
  fixture: FamilyFixture,
  suffix: string,
) {
  return (threadId: string, turnId: string, ...list: object[]) =>
    postEventBatch({
      harness,
      sessionId: fixture.sessionId,
      events: list.map(
        (data) =>
          ({
            threadId,
            event: {
              threadId,
              providerThreadId: `provider-${threadId === fixture.parent.id ? "parent" : "child"}-${suffix}`,
              scope: turnScope(turnId),
              ...data,
            },
          }) as HostDaemonEventEnvelope,
      ),
    });
}

function backgroundTask(taskType: string, done: boolean) {
  return {
    type: "backgroundTask",
    id: `task:${taskType}`,
    taskType,
    description: "Review loop",
    status: done ? "completed" : "pending",
    taskStatus: done ? "completed" : "running",
    skipTranscript: false,
  };
}

function parentSystemMessageKinds(
  harness: TestAppHarness,
  parentThreadId: string,
): string[] {
  return harness.db
    .select()
    .from(events)
    .where(
      and(
        eq(events.threadId, parentThreadId),
        eq(events.type, "client/turn/requested"),
      ),
    )
    .all()
    .flatMap((row) => {
      const data = turnRequestEventDataSchema.parse(JSON.parse(row.data));
      return data.initiator === "system" && data.systemMessageKind
        ? [data.systemMessageKind]
        : [];
    });
}

describe("child outcome reconciliation", () => {
  it("does not report a failed outcome after a later accepted turn becomes active", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFamily(harness, "late-acceptance");
      await sendThreadMessage(harness.deps, {
        environment: fixture.environment,
        payload: {
          input: textInput("continue"),
          mode: "start",
          model: "gpt-5",
          permissionMode: "full",
          reasoningLevel: "medium",
          serviceTier: "default",
        },
        thread: fixture.child,
        trigger: "user",
      });
      const queued = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "turn.submit" &&
          command.threadId === fixture.child.id,
      );
      if (queued.command.type !== "turn.submit") {
        throw new Error("Expected a turn submission");
      }

      await reportQueuedCommandError(harness, queued, {
        errorCode: "command_timeout",
        errorMessage: "Timed out waiting for command result",
      });
      expect(getThread(harness.db, fixture.child.id)?.status).toBe("active");
      const turnId = "turn-late-acceptance";
      const response = await postEventBatch({
        harness,
        sessionId: fixture.sessionId,
        events: [
          {
            threadId: fixture.child.id,
            event: {
              type: "turn/started",
              threadId: fixture.child.id,
              providerThreadId: `provider-child-late-acceptance`,
              scope: turnScope(turnId),
            },
          },
          {
            threadId: fixture.child.id,
            event: {
              type: "turn/input/accepted",
              threadId: fixture.child.id,
              providerThreadId: `provider-child-late-acceptance`,
              scope: turnScope(turnId),
              clientRequestId: queued.command.requestId,
            },
          },
        ],
      });
      expect(response.status).toBe(200);
      expect(getThread(harness.db, fixture.child.id)?.status).toBe("active");

      await new Promise((resolve) => setTimeout(resolve, 2_100));

      expect(getThread(harness.db, fixture.child.id)?.status).toBe("active");
      expect(parentSystemMessageKinds(harness, fixture.parent.id)).toEqual([]);
    });
  });

  it("delivers both quick replies from one child in order, ignoring a replay (#4972)", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFamily(harness, "quick-replies");
      const post = familyPoster(harness, fixture, "quick-replies");
      for (const turn of ["first", "second", "second"]) {
        const text = turn === "first" ? "first reply" : "second reply " + "x".repeat(4_000);
        const response = await post(
          fixture.child.id,
          turn,
          { type: "turn/started" },
          { type: "item/completed", item: { type: "agentMessage", id: turn, text } },
          { type: "turn/completed", status: "completed" },
        );
        expect(response.status).toBe(200);
      }
      const { command } = await waitForQueuedCommand(
        harness,
        ({ command }) => command.type === "turn.submit" && command.threadId === fixture.parent.id,
        4_000,
      );
      if (command.type !== "turn.submit") throw new Error("Expected a turn submission");
      const input = JSON.stringify(command.input);
      expect(input.match(/(?:first|second) reply/g)).toEqual([
        "first reply",
        "second reply",
      ]);
      expect(input).toContain("[... output truncated ...]");
    });
  });

  it("keeps one outcome when the same child is queued twice", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFamily(harness, "duplicate");
      for (let index = 0; index < 2; index += 1) {
        await queueChildThreadTurnNotificationBestEffort(harness.deps, {
          childThread: fixture.child,
          parentThreadId: fixture.parent.id,
          turnStatus: "failed",
        });
      }

      await new Promise((resolve) => setTimeout(resolve, 2_100));

      expect(parentSystemMessageKinds(harness, fixture.parent.id)).toEqual([
        "child-failed",
      ]);

      // A daemon that lost its post's reply sends a turn's end again (#1671).
      for (let index = 0; index < 2; index += 1) {
        await queueChildThreadTurnNotificationBestEffort(harness.deps, {
          childThread: fixture.child,
          parentThreadId: fixture.parent.id,
          turnId: "turn-replayed",
          turnStatus: "completed",
        });
        await new Promise((resolve) => setTimeout(resolve, 2_100));
      }
      expect([
        ...parentSystemMessageKinds(harness, fixture.parent.id),
        ...listQueuedThreadMessages(harness.db, fixture.parent.id).map(
          (row) => JSON.parse(row.systemNotice ?? "{}").kind,
        ),
      ]).toEqual(["child-failed", "child-completed"]);
    });
  }, 10_000);

  // A parent that heard the failure hears "continued"; one whose turn was
  // still being prepared hears nothing yet, and a queued failure delivered
  // meanwhile carries the line itself (#2255).
  it.each([
    ["after the failure went", "sent", ["child-failed", "unlabeled"]],
    ["during the parent's slow preparation", "slow", []],
    ["while its queued failure is delivered", "queued", ["child-failed"]],
  ] as const)(
    "an account switch %s",
    async (_, mode, expected) => {
      await withTestHarness(async (harness) => {
        const { child, parent } = seedFamily(harness, "account-switch");
        const sleep = (ms: number) =>
          new Promise((resolve) => setTimeout(resolve, ms));
        const run = (
          type: "run.started" | "run.failed" | "run.succeeded",
          threadId: string,
        ) =>
          applyLoggedThreadLifecycleEvent(harness.deps, {
            event: { type },
            threadId,
          });
        run("run.started", child.id);
        run("run.failed", child.id);
        // An active parent can take a steer. A pending approval guarantees the
        // report actually queues before we stall its delivery.
        const approval = mode === "queued"
          ? vi.spyOn(harness.deps.pendingInteractions, "hasPendingThreadInteraction")
              .mockImplementation((id) => id === parent.id)
          : null;
        await queueChildThreadTurnNotificationBestEffort(harness.deps, {
          childThread: child,
          parentThreadId: parent.id,
          turnStatus: "failed",
        });
        let signalPreparing!: () => void;
        let release!: () => void;
        const preparing = new Promise<void>((resolve) => { signalPreparing = resolve; });
        const gate = new Promise<void>((resolve) => { release = resolve; });
        const stall = () =>
          vi.spyOn(harness.deps.providerRegistry, "whenRegistrationsSettled")
            .mockImplementationOnce(() => {
              signalPreparing();
              return gate;
            });
        if (approval) {
          await vi.waitFor(
            () => expect(listQueuedThreadMessages(harness.db, parent.id)).toHaveLength(1),
            { timeout: 5_000 },
          );
          approval.mockRestore();
          stall();
          requestQueuedMessageDispatch(harness.deps, {
            kind: "interaction-settled",
            threadId: parent.id,
          });
        } else if (mode === "slow") {
          stall();
        } else {
          await sleep(2_100);
          run("run.succeeded", parent.id);
        }
        if (mode !== "sent") await preparing;
        await retryFailedTurn(harness.deps, {
          thread: getThread(harness.db, child.id)!,
          request: {
            turnRequestId: null,
            sendAt: null,
            reason: "Switched account",
            accountSwitch: { provider: "claude-code", from: "A", to: "B" },
          },
        });
        await sleep(2_100);
        release();
        await sleep(500);

        expect([
          ...parentSystemMessageKinds(harness, parent.id),
          ...listQueuedThreadMessages(harness.db, parent.id),
        ]).toEqual(expected);
        if (mode === "queued")
          expect(
            JSON.stringify(
              harness.db
                .select()
                .from(events)
                .where(eq(events.threadId, parent.id))
                .all(),
            ),
          ).toContain("has since continued on another account");
      });
    },
    15_000,
  );

  // full/free: writes fail with SQLITE_FULL or work; stall/pass: deliveries
  // stall on a gate or run; open: reopens gates oldest first; held: notices
  // queue behind a pending interaction (#1542).
  it.each([
    [
      ["full", "stall", "failed", "pass", "open", "free", "wait"],
      "child-failed",
    ],
    [
      ["full", "stall", "failed", "completed", "pass", "open", "free", "wait"],
      "child-completed",
    ],
    [
      ["full", "failed", "free", "stall", "wait", "pass", "completed", "open"],
      "child-completed",
    ],
    [
      ["full", "failed", "free", "held", "wait", "completed"],
      "child-completed",
    ],
  ] as const)(
    "after %j the parent gets one %s",
    async (steps, expected) => {
      await withTestHarness(async (harness) => {
        const fixture = seedFamily(harness, "disk-full");
        const sleep = (ms: number) =>
          new Promise((resolve) => setTimeout(resolve, ms));
        const gates: (() => void)[] = [];
        let full: { mockRestore(): void } | undefined;
        let stall: { mockRestore(): void } | undefined;
        for (const step of steps) {
          if (step === "full") {
            full = vi
              .spyOn(harness.db, "transaction")
              .mockImplementation(() => {
                throw new Database.SqliteError(
                  "database or disk is full",
                  "SQLITE_FULL",
                );
              });
          } else if (step === "free") full?.mockRestore();
          else if (step === "held") {
            vi.spyOn(
              harness.deps.pendingInteractions,
              "hasPendingThreadInteraction",
            ).mockReturnValue(true);
          } else if (step === "stall") {
            stall = vi
              .spyOn(harness.deps.providerRegistry, "whenRegistrationsSettled")
              .mockImplementation(
                () => new Promise<void>((resolve) => gates.push(resolve)),
              );
          } else if (step === "pass") stall?.mockRestore();
          else if (step === "open") {
            for (const open of gates.splice(0)) {
              open();
              await sleep(500);
            }
          } else if (step === "wait") await sleep(5_500);
          else {
            await queueChildThreadTurnNotificationBestEffort(harness.deps, {
              childThread: fixture.child,
              parentThreadId: fixture.parent.id,
              turnStatus: step,
            });
            await sleep(2_100);
          }
        }

        // Sent or queued, the parent hears of the child exactly once.
        const queued = listQueuedThreadMessages(harness.db, fixture.parent.id);
        expect([
          ...parentSystemMessageKinds(harness, fixture.parent.id),
          ...queued.map((row) => JSON.parse(row.systemNotice ?? "{}").kind),
        ]).toEqual([expected]);
      });
    },
    20_000,
  );

  it.each([false, true])("keeps a child's result and skips empty wakes after archive (background job: %s, #540)", async (background) => {
    await withTestHarness(async (harness) => {
      const fixture = seedFamily(harness, "archive-wake");
      const { child, parent } = fixture;
      const post = familyPoster(harness, fixture, "archive-wake");
      const start = { type: "turn/started" };
      await post(child.id, "original", start);
      if (background) await post(child.id, "original", { type: "item/started", item: backgroundTask("local_bash", false) });
      const archive = await harness.app.request(`/api/v1/threads/${child.id}/archive-all`, {
        method: "POST",
        headers: { [HUMAN_CLICK_THREAD_HEADER]: child.id },
      });
      expect(archive.status).toBe(200);
      const done = { type: "turn/completed", status: "completed" };
      const reply = (id: string, text: string) => ({ type: "item/completed", item: { type: "agentMessage", id, text } });
      await post(child.id, "original", reply("first", background ? "Running tests." : "Review finished."), done);
      if (background) {
        await vi.waitFor(() => expect(hasHeldChildThreadReport(child.id, parent.id)).toBe(true));
        await post(child.id, "result", start,
          { type: "item/backgroundTask/completed", scope: threadScope(), item: backgroundTask("local_bash", true) },
          reply("last", "All tests passed."), done);
      }
      const wake = await post(child.id, "wake", start, done);
      expect(wake.status).toBe(200);
      const { command } = await waitForQueuedCommand(
        harness,
        ({ command }) => command.type === "turn.submit" && command.threadId === parent.id,
        4_000,
      );
      if (command.type !== "turn.submit") throw new Error("Expected a turn submission");
      const input = JSON.stringify(command.input);
      expect(input).toContain(background ? "All tests passed." : "Review finished.");
      expect(input).not.toContain("No final output was recorded.");
    });
  });

  it("releases Hard Queue when a child with a held background report is archived", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFamily(harness, "held-archive");
      const { child, parent } = fixture;
      await familyPoster(harness, fixture, "held-archive")(
        child.id,
        "child-1",
        { type: "turn/started" },
        { type: "item/started", item: backgroundTask("local_bash", false) },
        { type: "turn/completed", status: "completed" },
      );
      expect(getThread(harness.db, child.id)?.status).toBe("idle");
      await vi.waitFor(() => expect(isHardQueueHeld(harness.db, parent)).toBe(true));
      const response = await harness.app.request(
        `/api/v1/threads/${child.id}/archive-all`,
        { method: "POST" },
      );
      expect(response.status).toBe(200);
      expect(isHardQueueHeld(harness.db, parent)).toBe(false);
    });
  });

  it("holds a waiting child's report until its background work ends, then sends it if no turn started (#862, F#6639)", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFamily(harness, "waiting");
      const event = (turnId: string, data: Record<string, unknown>) =>
        ({
          threadId: fixture.child.id,
          event: {
            threadId: fixture.child.id,
            providerThreadId: "provider-child-waiting",
            scope: turnScope(turnId),
            ...data,
          },
        }) as HostDaemonEventEnvelope;
      const task = (id: string, done: boolean) => ({
        type: "backgroundTask",
        id,
        taskType: "local_bash",
        description: "Wait for tests",
        status: done ? "completed" : "pending",
        taskStatus: done ? "completed" : "running",
        skipTranscript: false,
      });
      const finished = (id: string) =>
        event("turn-2", {
          type: "item/backgroundTask/completed",
          scope: threadScope(),
          item: task(id, true),
        });
      const notices = () =>
        parentSystemMessageKinds(harness, fixture.parent.id).length +
        listQueuedThreadMessages(harness.db, fixture.parent.id).length;
      // Each turn ends with work still running, so none reports, not even
      // turn-2, which finishes one command and starts another.
      for (const turnId of ["turn-1", "turn-2"]) {
        await postEventBatch({
          harness,
          sessionId: fixture.sessionId,
          events: [
            event(turnId, { type: "turn/started" }),
            ...(turnId === "turn-2" ? [finished("task:turn-1")] : []),
            event(turnId, {
              type: "item/started",
              item: task(`task:${turnId}`, false),
            }),
            event(turnId, { type: "turn/completed", status: "completed" }),
          ],
        });
        await new Promise((resolve) => setTimeout(resolve, 2_100));
        expect(notices()).toBe(0);
      }
      // Its last command ends and it starts no turn: the held report goes.
      await postEventBatch({
        harness,
        sessionId: fixture.sessionId,
        events: [finished("task:turn-2")],
      });
      await new Promise((resolve) => setTimeout(resolve, 7_300));
      expect(notices()).toBe(1);
    });
  }, 20_000);

  it("still reports at once to an idle parent whose background command runs (#4543)", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFamily(harness, "command-parent");
      const post = familyPoster(harness, fixture, "command-parent");
      // A dev server or watcher holds nothing.
      await post(
        fixture.parent.id,
        "parent-1",
        { type: "turn/started" },
        { type: "item/started", item: backgroundTask("local_bash", false) },
        { type: "turn/completed", status: "completed" },
      );
      await post(
        fixture.child.id,
        "child-1",
        { type: "turn/started" },
        { type: "turn/completed", status: "completed" },
      );
      await vi.waitFor(
        () =>
          expect(parentSystemMessageKinds(harness, fixture.parent.id)).toEqual([
            "child-completed",
          ]),
        { timeout: 4_000 },
      );
      expect(listQueuedThreadMessages(harness.db, fixture.parent.id)).toEqual(
        [],
      );
    });
  }, 20_000);

  it("holds a child's report while its idle parent's workflow runs, then sends it (#4543)", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFamily(harness, "busy-parent");
      const post = familyPoster(harness, fixture, "busy-parent");
      // The parent's turn ends with its workflow still running.
      await post(
        fixture.parent.id,
        "parent-1",
        { type: "turn/started" },
        { type: "item/started", item: backgroundTask("local_workflow", false) },
        { type: "turn/completed", status: "completed" },
      );
      await post(
        fixture.child.id,
        "child-1",
        { type: "turn/started" },
        { type: "turn/completed", status: "completed" },
      );
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      // No turn would cancel the workflow; the report waits in the queue.
      expect(parentSystemMessageKinds(harness, fixture.parent.id)).toEqual([]);
      const [held] = listQueuedThreadMessages(harness.db, fixture.parent.id);
      expect(held?.systemNotice).not.toBeNull();
      // A user's message queued behind it still sends; the report stays held.
      seedQueuedMessage(harness.deps, {
        threadId: fixture.parent.id,
        content: textInput("Status?"),
        waitingOn: { kind: "thread-busy" },
      });
      requestQueuedMessageDispatch(harness.deps, {
        kind: "idle-recovery",
        now: Date.now(),
      });
      await vi.waitFor(() =>
        expect(
          listQueuedThreadMessages(harness.db, fixture.parent.id).map(
            (row) => row.id,
          ),
        ).toEqual([held?.id]),
      );
      const request = harness.db
        .select()
        .from(events)
        .where(
          and(
            eq(events.threadId, fixture.parent.id),
            eq(events.type, "client/turn/requested"),
          ),
        )
        .all()
        .map((row) => turnRequestEventDataSchema.parse(JSON.parse(row.data)))
        .find((data) => data.initiator === "user");
      await post(
        fixture.parent.id,
        "parent-2",
        { type: "turn/started" },
        { type: "turn/input/accepted", clientRequestId: request?.requestId },
        { type: "turn/completed", status: "completed" },
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(getThread(harness.db, fixture.parent.id)?.status).toBe("idle");
      expect(parentSystemMessageKinds(harness, fixture.parent.id)).toEqual([]);
      // The workflow ends: the report goes.
      await post(fixture.parent.id, "parent-1", {
        type: "item/backgroundTask/completed",
        scope: threadScope(),
        item: backgroundTask("local_workflow", true),
      });
      await vi.waitFor(() =>
        expect(
          parentSystemMessageKinds(harness, fixture.parent.id),
        ).toHaveLength(1),
      );
      expect(listQueuedThreadMessages(harness.db, fixture.parent.id)).toEqual(
        [],
      );
    });
  }, 20_000);

  it("turns a host-offline notice its parent's workflow holds into a thread-busy one the workflow's end sends (#4543)", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFamily(harness, "offline-parent");
      const post = familyPoster(harness, fixture, "offline-parent");
      await post(
        fixture.parent.id,
        "parent-1",
        { type: "turn/started" },
        { type: "item/started", item: backgroundTask("local_workflow", false) },
        { type: "turn/completed", status: "completed" },
      );
      await post(
        fixture.child.id,
        "child-1",
        { type: "turn/started" },
        { type: "turn/completed", status: "completed" },
      );
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      const [held] = listQueuedThreadMessages(harness.db, fixture.parent.id);
      expect(held?.systemNotice).not.toBeNull();
      // The report queued while the host was away.
      setQueuedThreadMessageWaitingOn(harness.db, harness.deps.hub, {
        id: held!.id,
        threadId: fixture.parent.id,
        waitingOn: { kind: "host-offline", hostName: "Host" },
        sendAt: null,
      });
      requestQueuedMessageDispatch(harness.deps, {
        kind: "host-connected",
        hostId: fixture.environment.hostId,
      });
      await vi.waitFor(() =>
        expect(
          listQueuedThreadMessages(harness.db, fixture.parent.id).map(
            (row) => parseStoredQueuedThreadMessageWaitingOn(row)?.kind,
          ),
        ).toEqual(["thread-busy"]),
      );
      expect(parentSystemMessageKinds(harness, fixture.parent.id)).toEqual([]);
      await post(fixture.parent.id, "parent-1", {
        type: "item/backgroundTask/completed",
        scope: threadScope(),
        item: backgroundTask("local_workflow", true),
      });
      await vi.waitFor(() =>
        expect(
          parentSystemMessageKinds(harness, fixture.parent.id),
        ).toHaveLength(1),
      );
    });
  }, 20_000);

  it("keeps a report its parent's workflow held for the user after a Stop of the idle parent (#4543, #821)", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedFamily(harness, "stopped-parent");
      const post = familyPoster(harness, fixture, "stopped-parent");
      await post(
        fixture.parent.id,
        "parent-1",
        { type: "turn/started" },
        { type: "item/started", item: backgroundTask("local_workflow", false) },
        { type: "turn/completed", status: "completed" },
      );
      await post(
        fixture.child.id,
        "child-1",
        { type: "turn/started" },
        { type: "turn/completed", status: "completed" },
      );
      await new Promise((resolve) => setTimeout(resolve, 2_100));
      expect(
        listQueuedThreadMessages(harness.db, fixture.parent.id),
      ).toHaveLength(1);
      const response = harness.app.request(
        `/api/v1/threads/${fixture.parent.id}/stop`,
        { method: "POST" },
      );
      const stop = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.stop" &&
          command.threadId === fixture.parent.id,
      );
      // The stopped agent's workflow ends with it.
      await post(fixture.parent.id, "parent-1", {
        type: "item/backgroundTask/completed",
        scope: threadScope(),
        item: backgroundTask("local_workflow", true),
      });
      await reportQueuedCommandSuccess(harness, stop, {
        providerCheckpointId: null,
      });
      expect((await response).status).toBe(200);
      requestQueuedMessageDispatch(harness.deps, {
        kind: "idle-recovery",
        now: Date.now(),
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(parentSystemMessageKinds(harness, fixture.parent.id)).toEqual([]);
      expect(
        listQueuedThreadMessages(harness.db, fixture.parent.id),
      ).toHaveLength(1);
    });
  }, 20_000);

  // #2671: a child that tells its parent a result and ends that turn with the
  // same words wakes it again only if the parent turn that took the tell didn't
  // complete. The report waits for that turn, and new input to the child sends
  // it into the turn at once, after approval-held messages (#851).
  it.each([
    ["completes before the report", ["completed", "report"], []],
    ["completes after the report", ["report", "completed"], []],
    [
      "is interrupted after the report",
      ["report", "interrupted"],
      ["child-completed"],
    ],
    [
      "runs while the child gets new input",
      ["report", "next task", "completed"],
      ["child-completed"],
    ],
    ["took other words", ["changed", "completed"], ["child-completed"]],
    // Held until that work ends (#862).
    ["completes, but work still runs", ["completed", "waiting"], []],
    [
      "completes, but a later tell corrected it",
      ["completed", "correction", "report"],
      ["child-completed"],
    ],
    [
      "completes, but the queue delivered the tell",
      ["queued", "completed", "report"],
      ["child-completed"],
    ],
    [
      "completes after the parent answered",
      ["next task", "completed", "report"],
      ["child-completed"],
    ],
    [
      "runs as the child gets new input in the batch delay",
      ["quick report", "next task", "pause"],
      ["child-completed"],
    ],
    [
      "waits on an approval as the child gets new input",
      ["report", "approval", "user task", "approved", "pause"],
      ["child-completed"],
    ],
    [
      "clears an approval as the child gets new input",
      [
        "report",
        "approval",
        "progress",
        "progress",
        "approved",
        "user task",
        "pause",
      ],
      ["progress", "progress", "child-completed"],
    ],
    [
      "waits on an approval when the report comes",
      ["approval", "report", "approved", "pause", "completed"],
      [],
    ],
    [
      "is starting as the child gets new input",
      ["report", "starting", "user task"],
      ["queued"],
    ],
    [
      "completes, but the child is a Cloud thread",
      ["cloud", "completed", "report"],
      ["child-completed"],
    ],
    [
      "waits on an approval as the child tells its next task",
      ["report", "approval", "user task", "task 2", "approved", "pause"],
      ["child-completed", "task 2"],
    ],
  ] as const)(
    "a report repeating a tell: the parent turn that took it %s",
    async (_, steps, expected) => {
      await withTestHarness(async (harness) => {
        const { child, environment, parent, sessionId } = seedFamily(
          harness,
          "told",
        );
        const post = (threadId: string, turnId: string, ...list: object[]) =>
          postEventBatch({
            harness,
            sessionId,
            events: list.map(
              (event) =>
                ({
                  threadId,
                  event: {
                    threadId,
                    providerThreadId: `provider-${threadId === parent.id ? "parent" : "child"}-told`,
                    scope: turnScope(turnId),
                    ...event,
                  },
                }) as HostDaemonEventEnvelope,
            ),
          });
        const tell = (from: string | undefined, to: string, text: string) =>
          acceptThreadSendRequest(harness.deps, {
            thread: getThread(harness.db, to)!,
            payload: {
              input: textInput(text),
              mode: "steer-if-active",
              ...(from ? { senderThreadId: from } : {}),
            },
          });
        const requests = () =>
          harness.db
            .select()
            .from(events)
            .where(
              and(
                eq(events.threadId, parent.id),
                eq(events.type, "client/turn/requested"),
              ),
            )
            .all()
            .map((row) =>
              turnRequestEventDataSchema.parse(JSON.parse(row.data)),
            );
        const accept = (requestId: string | undefined) =>
          post(parent.id, "p1", {
            type: "turn/input/accepted",
            clientRequestId: requestId,
          });
        const report = (text: string, ...before: object[]) =>
          post(
            child.id,
            "t1",
            ...before,
            {
              type: "item/completed",
              item: { type: "agentMessage", id: "m1", text },
            },
            { type: "turn/completed", status: "completed" },
          );
        const pending = vi.spyOn(
          harness.deps.pendingInteractions,
          "hasPendingThreadInteraction",
        );
        const approval = (on: boolean) =>
          pending.mockImplementation((id) => on && id === parent.id);
        const sibling = seedThread(harness.deps, {
          environmentId: environment.id,
          parentThreadId: parent.id,
          projectId: parent.projectId,
          title: "Sibling",
        });
        const reply = "All 12  tests\npass.";
        const actions: Record<
          (typeof steps)[number],
          [() => Promise<unknown>, number]
        > = {
          completed: [
            () =>
              post(parent.id, "p1", {
                type: "turn/completed",
                status: "completed",
              }),
            500,
          ],
          interrupted: [
            () =>
              post(parent.id, "p1", {
                type: "turn/completed",
                status: "interrupted",
              }),
            2_100,
          ],
          report: [() => report(reply), 2_100],
          "quick report": [() => report(reply), 300],
          changed: [() => report("3 tests fail."), 2_100],
          waiting: [
            () =>
              report(reply, {
                type: "item/started",
                item: {
                  type: "backgroundTask",
                  id: "bg",
                  taskType: "local_bash",
                  description: "Wait",
                  status: "pending",
                  taskStatus: "running",
                  skipTranscript: false,
                },
              }),
            2_100,
          ],
          "next task": [() => tell(parent.id, child.id, "Now task 2."), 500],
          "user task": [() => tell(undefined, child.id, "Now task 2."), 500],
          correction: [
            async () => {
              await tell(child.id, parent.id, "One test fails, fixing.");
              await post(parent.id, "p2", { type: "turn/started" });
            },
            500,
          ],
          queued: [
            async () => {
              approval(true);
              await tell(child.id, parent.id, "All 12 tests pass.");
              approval(false);
              requestQueuedMessageDispatch(harness.deps, {
                kind: "interaction-settled",
                threadId: parent.id,
              });
              await new Promise((resolve) => setTimeout(resolve, 500));
              await accept(requests().at(-1)?.requestId);
            },
            500,
          ],
          approval: [async () => approval(true), 0],
          progress: [() => tell(sibling.id, parent.id, "Progress."), 0],
          approved: [
            async () => {
              approval(false);
              requestQueuedMessageDispatch(harness.deps, {
                kind: "interaction-settled",
                threadId: parent.id,
              });
            },
            0,
          ],
          pause: [async () => undefined, 2_100],
          starting: [
            async () => {
              for (const type of ["run.succeeded", "run.preparing"] as const)
                applyLoggedThreadLifecycleEvent(harness.deps, {
                  event: { type },
                  threadId: parent.id,
                });
            },
            0,
          ],
          cloud: [
            async () =>
              harness.db
                .update(threads)
                .set({ executionTarget: "cloud" })
                .where(eq(threads.id, child.id))
                .run(),
            0,
          ],
          "task 2": [() => tell(child.id, parent.id, "Task 2 done."), 0],
        };
        applyLoggedThreadLifecycleEvent(harness.deps, {
          event: { type: "run.started" },
          threadId: child.id,
        });
        await post(child.id, "t1", { type: "turn/started" });
        const told = await tell(child.id, parent.id, "All 12 tests pass.");
        await post(parent.id, "p1", { type: "turn/started" });
        await accept(told.delivery === "sent" ? told.requestId : undefined);
        for (const step of steps) {
          const [act, wait] = actions[step];
          await act();
          if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
        }
        expect([
          ...requests().flatMap((data) =>
            data.initiator === "system"
              ? [data.systemMessageKind]
              : data.senderThreadId === sibling.id
                ? ["progress"]
                : JSON.stringify(data.input).includes("Task 2 done.")
                  ? ["task 2"]
                  : [],
          ),
          ...listQueuedThreadMessages(harness.db, parent.id).map(
            (row) => row.failureReason ?? "queued",
          ),
        ]).toEqual(expected);
      });
    },
    15_000,
  );
});
