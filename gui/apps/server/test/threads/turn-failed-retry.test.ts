import {
  claimQueuedThreadMessage,
  getLatestThreadSequence,
  getQueuedThreadMessage,
  getThread,
  listEvents,
  listQueuedThreadMessages,
  setThreadExecutionOverride,
  updateQueuedThreadMessage,
} from "@cloudroom/db";
import {
  THREAD_HARNESS_SWITCH_OPERATION,
  turnScope,
  type ThreadQueuedMessage,
} from "@cloudroom/domain";
import {
  groupHostDaemonEvents,
  type HostDaemonEventEnvelope,
} from "@cloudroom/host-daemon-contract";
import type { PluginHookName } from "@cloudroom/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  invokePluginInline,
  setPluginHookProvider,
  type PluginHookRegistration,
} from "../../src/services/plugins/plugin-hook-registry.js";
import { setPluginThreadEventEmitter } from "../../src/services/plugins/plugin-thread-events.js";
import { applyLoggedThreadLifecycleEvent } from "../../src/services/threads/lifecycle-outcome.js";
import { resolveDeferredFirstTurnContext } from "../../src/services/threads/deferred-first-turn-context.js";
import { queueParentSystemMessage } from "../../src/services/threads/parent-system-messages.js";
import { requeueRefusedTurnRequest } from "../../src/services/threads/queue-waits.js";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import { acceptThreadSendRequest } from "../../src/services/threads/thread-send-request.js";
import { toThreadQueuedMessage } from "../../src/services/threads/thread-queued-messages.js";
import { buildTurnFailedEvent } from "../../src/services/threads/turn-failed.js";
import { retryFailedTurn } from "../../src/services/threads/turn-retry.js";
import {
  internalAuthHeaders,
  reportQueuedCommandSuccess,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import { readJson } from "../helpers/json.js";
import { textInput } from "../helpers/prompt-input.js";
import {
  seedEnvironment,
  seedEvent,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
  seedThreadRuntimeState,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const WORKSPACE_PATH = "/tmp/turn-failed-project";

type MessageDispatchRegistration = PluginHookRegistration<"message.dispatch">;

/**
 * The hook registry. Reading a mapped type through a generic key is sound,
 * which is what lets the fake provider satisfy `listHooks<K>` with no cast.
 */
type HookRegistry = {
  [K in PluginHookName]: PluginHookRegistration<K>[];
};

function installHooks(
  handlers: Partial<{ "message.dispatch": MessageDispatchRegistration[] }>,
): void {
  const registry: HookRegistry = {
    "message.dispatch": handlers["message.dispatch"] ?? [],
  };
  setPluginHookProvider({
    listHooks: (hook) => registry[hook],
    invokeHook: (_pluginId, _label, run) => invokePluginInline(run),
    decisionTimeoutMs: 10_000,
  });
}

afterEach(() => {
  setPluginHookProvider(undefined);
  setPluginThreadEventEmitter(undefined);
});

/**
 * Records which lifecycle seams announced a `turn.failed`, through the very
 * bridge createApp registers the plugin service through.
 */
function recordTurnFailedAnnouncements(): string[] {
  const announced: string[] = [];
  setPluginThreadEventEmitter({
    emitThreadEvents: () => {},
    emitTerminalInput: () => {},
    emitThreadCreated: () => {},
    emitThreadActive: () => {},
    emitThreadIdle: () => {},
    emitThreadFailed: () => {},
    emitThreadArchived: () => {},
    emitThreadDeleted: () => {},
    emitInteractionPending: () => {},
    emitMessageQueued: () => {},
    emitMessageDispatched: () => {},
    emitMessageCancelled: () => {},
    emitThreadUnarchived: () => {},
    emitThreadParentChanged: () => {},
    emitTurnFailed: (threadId) => announced.push(threadId),
    turnFailuresSettled: () => null,
  });
  return announced;
}

/**
 * A thread whose most recent turn is the user's original request.
 *
 * `seedThreadRuntimeState` writes that request itself, so this deliberately
 * does not add another: the retry tests are about how many `client/turn/
 * requested` events exist, and a second seeded one would hide a duplicate.
 */
function seedFailableThread(
  harness: TestAppHarness,
  hostId: string,
  providerId?: string,
) {
  const { host } = seedHostSession(harness.deps, { id: hostId });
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
    ...(providerId ? { providerId } : {}),
  });
  seedThreadRuntimeState(harness.deps, {
    environmentId: environment.id,
    inputText: "Do the thing",
    providerThreadId: `provider-${hostId}`,
    threadId: thread.id,
  });
  return {
    environment,
    host,
    project,
    thread,
    requestId: lastTurnRequest(harness, thread.id).requestId,
  };
}

interface StoredTurnRequest {
  execution: { model: string };
  initiator: string;
  input: { text: string; visibility?: string }[];
  requestId: string;
  retryAttempt?: number;
  retryOfRequestId?: string;
}

function turnRequestData(event: { data: string }): StoredTurnRequest {
  return JSON.parse(event.data) as StoredTurnRequest;
}

function lastTurnRequest(
  harness: TestAppHarness,
  threadId: string,
): StoredTurnRequest {
  const events = turnRequests(harness, threadId);
  const last = events[events.length - 1];
  if (last === undefined) throw new Error("expected a turn request");
  return turnRequestData(last);
}

function seedRateLimitFailure(
  harness: TestAppHarness,
  args: {
    environmentId: string;
    threadId: string;
    resetsAtMs: number;
    category?: string;
  },
) {
  const providerThreadId = "provider-session";
  seedEvent(harness.deps, {
    threadId: args.threadId,
    environmentId: args.environmentId,
    providerThreadId,
    sequence:
      getLatestThreadSequence(harness.db, { threadId: args.threadId }) + 1,
    type: "provider/rateLimits/updated",
    scope: { kind: "thread" },
    data: {
      providerThreadId,
      rateLimits: {
        providerId: "codex",
        status: "blocked",
        kind: "subscription-window",
        windows: [
          {
            providerKey: "primary",
            label: "Current session",
            status: "blocked",
            resetsAtMs: args.resetsAtMs,
          },
        ],
        reachedReason: "rate_limit_reached",
        overageStatus: null,
        overageReason: null,
      },
    },
  });
  seedEvent(harness.deps, {
    threadId: args.threadId,
    environmentId: args.environmentId,
    providerThreadId,
    sequence:
      getLatestThreadSequence(harness.db, { threadId: args.threadId }) + 1,
    type: "provider/error",
    scope: { kind: "thread" },
    data: {
      providerThreadId,
      message: "Usage limit reached",
      errorInfo: {
        category: args.category ?? "rate-limit",
        providerCode: "usage_limit_reached",
        httpStatusCode: 429,
      },
    },
  });
}

/**
 * The provider's acceptance record for a request, as the assembler stores it.
 * Its presence is what makes a later failure "accepted-then-failed".
 */
function seedInputAccepted(
  harness: TestAppHarness,
  args: { environmentId: string; threadId: string; requestId: string },
) {
  const providerThreadId = "provider-session";
  seedEvent(harness.deps, {
    threadId: args.threadId,
    environmentId: args.environmentId,
    providerThreadId,
    sequence:
      getLatestThreadSequence(harness.db, { threadId: args.threadId }) + 1,
    type: "turn/input/accepted",
    scope: { kind: "turn", turnId: "turn-1" },
    data: {
      providerThreadId,
      clientRequestId: args.requestId,
    },
  });
}

/**
 * The rejection row the command-failure settlement writes when a dispatch dies
 * at the door: `reason` carries the daemon's error code verbatim, which for a
 * runtime-typed rejection is `rate_limited` or `auth_required`.
 */
function seedDoorRejection(
  harness: TestAppHarness,
  args: {
    environmentId: string;
    threadId: string;
    requestId: string;
    reason: string;
  },
) {
  seedEvent(harness.deps, {
    threadId: args.threadId,
    environmentId: args.environmentId,
    sequence:
      getLatestThreadSequence(harness.db, { threadId: args.threadId }) + 1,
    type: "client/turn/rejected",
    scope: { kind: "thread" },
    data: {
      requestId: args.requestId,
      reason: args.reason,
      message: "Command turn.submit failed",
    },
  });
}

function failThread(harness: TestAppHarness, threadId: string): void {
  applyLoggedThreadLifecycleEvent(harness.deps, {
    event: { type: "run.failed" },
    threadId,
  });
}

/** Fails the thread's turn as a lost host does (#2636). */
function loseHost(
  harness: TestAppHarness,
  seeded: { environment: { id: string }; thread: { id: string } },
): void {
  seedEvent(harness.deps, {
    threadId: seeded.thread.id,
    environmentId: seeded.environment.id,
    sequence:
      getLatestThreadSequence(harness.db, { threadId: seeded.thread.id }) + 1,
    type: "system/thread/interrupted",
    scope: { kind: "thread" },
    data: { reason: "host-daemon-restarted", cause: "host-connection-lost" },
  });
  failThread(harness, seeded.thread.id);
}

function turnRequests(harness: TestAppHarness, threadId: string) {
  return listEvents(harness.db, { threadId }).filter(
    (event) => event.type === "client/turn/requested",
  );
}

/** The thread's queued rows: a live queued row with a wait on it. */
function queuedRows(
  harness: TestAppHarness,
  threadId: string,
): ThreadQueuedMessage[] {
  return listQueuedThreadMessages(harness.db, threadId)
    .map(toThreadQueuedMessage)
    .filter((entry) => entry.waitingOn !== null);
}

function onlyQueuedRow(
  harness: TestAppHarness,
  threadId: string,
): ThreadQueuedMessage {
  const rows = queuedRows(harness, threadId);
  if (rows.length !== 1 || rows[0] === undefined) {
    throw new Error(`expected exactly one queued row, found ${rows.length}`);
  }
  return rows[0];
}

/** The thread row as the retry service takes it. */
function requireThread(harness: TestAppHarness, threadId: string) {
  const thread = getThread(harness.db, threadId);
  if (thread === null) throw new Error("expected a thread");
  return thread;
}

/**
 * Fires the due sweep as the timer would once the retry's `sendAt` passed.
 * The sweep re-attempts the row through the same dispatch checkpoint an inline
 * send uses, which is what these tests are actually about.
 */
async function sweepPastResume(harness: TestAppHarness): Promise<void> {
  await runQueuedMessageDispatch(harness.deps, {
    kind: "time-reached",
    now: Date.now() + 120_000,
  });
}

describe("the turn.failed announcement", () => {
  it("carries the failed turn's ids and the provider's failure facts", async () => {
    await withTestHarness(async (harness) => {
      const { environment, requestId, thread } = seedFailableThread(
        harness,
        "host-ctx",
      );
      const resetsAtMs = Date.now() + 3_600_000;
      seedRateLimitFailure(harness, {
        environmentId: environment.id,
        threadId: thread.id,
        resetsAtMs,
      });

      failThread(harness, thread.id);

      const event = buildTurnFailedEvent(harness.db, thread.id);
      if (event === null) throw new Error("expected a turn.failed payload");
      expect(event.threadId).toBe(thread.id);
      expect(event.requestId).toBe(requestId);
      // A first failure is attempt 1; the retry marker is what makes it 2.
      expect(event.attemptNumber).toBe(1);
      expect(event.errorInfo).toEqual({
        category: "rate-limit",
        providerCode: "usage_limit_reached",
        httpStatusCode: 429,
      });
      expect(event.rateLimits?.windows[0]?.resetsAtMs).toBe(resetsAtMs);
    });
  });

  it("labels a typed door rejection and reports the input as never accepted", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedFailableThread(
        harness,
        "host-door",
      );
      // A previous account reported a real limit. This new request fails before reporting one.
      seedRateLimitFailure(harness, {
        environmentId: environment.id, threadId: thread.id, resetsAtMs: Date.now() + 3_600_000,
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: environment.id, threadId: thread.id, inputText: "Try the other account",
        providerThreadId: "provider-host-door",
        sequenceStart: getLatestThreadSequence(harness.db, { threadId: thread.id }) + 1,
      });
      const newRequest = lastTurnRequest(harness, thread.id);
      seedDoorRejection(harness, {
        environmentId: environment.id,
        threadId: thread.id,
        requestId: newRequest.requestId,
        reason: "rate_limited",
      });
      failThread(harness, thread.id);

      const event = buildTurnFailedEvent(harness.db, thread.id);
      // The rejection never reached a provider turn, so the typed code on the
      // rejection row is the failure's only classification — without this
      // mapping a door-rejected rate limit is invisible to a retry policy.
      expect(event?.rateLimits).toBeNull();
      expect(event?.errorInfo).toEqual({
        category: "rate-limit",
        providerCode: null,
        httpStatusCode: null,
      });
      expect(event?.turnId).toBeNull();
      expect(event?.inputAccepted).toBe(false);

      const unmapped = seedFailableThread(harness, "host-door-unmapped");
      seedDoorRejection(harness, {
        environmentId: unmapped.environment.id,
        threadId: unmapped.thread.id,
        requestId: unmapped.requestId,
        reason: "stale_turn",
      });
      failThread(harness, unmapped.thread.id);
      // A reason without a typed classification stays null rather than
      // guessing a category.
      expect(
        buildTurnFailedEvent(harness.db, unmapped.thread.id)?.errorInfo,
      ).toBeNull();
    });
  });

  it("reports acceptance when the provider took the input before failing", async () => {
    await withTestHarness(async (harness) => {
      const { environment, requestId, thread } = seedFailableThread(
        harness,
        "host-accepted",
      );
      seedInputAccepted(harness, {
        environmentId: environment.id,
        threadId: thread.id,
        requestId,
      });
      seedRateLimitFailure(harness, {
        environmentId: environment.id,
        threadId: thread.id,
        resetsAtMs: Date.now() + 3_600_000,
      });
      failThread(harness, thread.id);

      expect(buildTurnFailedEvent(harness.db, thread.id)?.inputAccepted).toBe(
        true,
      );
    });
  });

  it("is announced for a failure and for nothing else", async () => {
    await withTestHarness(async (harness) => {
      const announced = recordTurnFailedAnnouncements();
      const succeeding = seedFailableThread(harness, "host-ok").thread;
      const failing = seedFailableThread(harness, "host-not-ok").thread;

      // A turn that finished is not news to a retry policy, and neither is a
      // thread the user stopped: only `run.failed` announces.
      applyLoggedThreadLifecycleEvent(harness.deps, {
        event: { type: "run.succeeded" },
        threadId: succeeding.id,
      });
      expect(announced).toEqual([]);

      failThread(harness, failing.id);
      expect(announced).toEqual([failing.id]);
    });
  });

  it("holds child notices while the parent is at its plan limit, until it switches model (#1723)", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedFailableThread(harness, "host-1723");
      seedRateLimitFailure(harness, {
        environmentId: environment.id,
        threadId: thread.id,
        resetsAtMs: Date.now() + 7 * 24 * 3_600_000,
      });
      failThread(harness, thread.id);
      for (const text of ["child 1 detached", "child 2 detached"]) {
        await queueParentSystemMessage(harness.deps, {
          input: textInput(text),
          parentThreadId: thread.id,
          systemMessageKind: "ownership-removed",
          systemMessageSubject: null,
        });
      }
      const sweep = () =>
        runQueuedMessageDispatch(harness.deps, {
          kind: "idle-recovery",
          now: Date.now() + 60_000,
        });
      await sweep();
      // Before, each notice woke the parent into the same refusal.
      expect(turnRequests(harness, thread.id)).toHaveLength(1);
      expect(queuedRows(harness, thread.id)).toHaveLength(2);

      setThreadExecutionOverride(harness.db, {
        threadId: thread.id,
        modelOverride: "gpt-5-mini",
      });
      await sweep();
      expect(turnRequests(harness, thread.id)).toHaveLength(3);

      // That turn, a child report's, hits the limit too, which spends the
      // thread's one release (#225): only a fresh report wakes it now, with
      // the oldest notice first and itself in that turn (#2253).
      seedRateLimitFailure(harness, {
        environmentId: environment.id,
        threadId: thread.id,
        resetsAtMs: Date.now() + 7 * 24 * 3_600_000,
      });
      failThread(harness, thread.id);
      const detach = (text: string) =>
        queueParentSystemMessage(harness.deps, {
          input: textInput(text),
          parentThreadId: thread.id,
          systemMessageKind: "ownership-removed",
          systemMessageSubject: null,
        });
      // While the plan limit holds, a fresh report wakes nothing (#1723).
      await detach("child 3 detached");
      expect(turnRequests(harness, thread.id)).toHaveLength(3);
      setThreadExecutionOverride(harness.db, {
        threadId: thread.id,
        modelOverride: "gpt-5-nano",
      });
      await sweep();
      expect(turnRequests(harness, thread.id)).toHaveLength(3);
      await detach("child 4 detached");
      // The wake runs after the thread's dispatch in flight, if any.
      await vi.waitFor(() =>
        expect(turnRequests(harness, thread.id)).toHaveLength(5),
      );
      expect(
        turnRequests(harness, thread.id).map(
          (event) => turnRequestData(event).input[0]?.text,
        ),
      ).toEqual([
        "Do the thing",
        "child 1 detached",
        "child 2 detached",
        "child 3 detached",
        "child 4 detached",
      ]);
      expect(queuedRows(harness, thread.id)).toEqual([]);
    });
  });

  it("holds messages from other threads while the thread's login failed (#2019)", async () => {
    await withTestHarness(async (harness) => {
      const { environment, thread } = seedFailableThread(harness, "host-2019");
      seedRateLimitFailure(harness, {
        environmentId: environment.id,
        threadId: thread.id,
        resetsAtMs: 0,
        category: "unauthorized",
      });
      failThread(harness, thread.id);
      const sender = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: thread.projectId,
      });
      const sent = await acceptThreadSendRequest(harness.deps, {
        thread: requireThread(harness, thread.id),
        payload: {
          input: textInput("Status?"),
          mode: "steer-if-active",
          senderThreadId: sender.id,
        },
      });
      const sweep = () =>
        runQueuedMessageDispatch(harness.deps, {
          kind: "idle-recovery",
          now: Date.now() + 60_000,
        });
      await sweep();
      // Before, each one started a turn that failed on the same login and
      // notified the parent again.
      expect(sent.delivery).toBe("queued");
      expect(turnRequests(harness, thread.id)).toHaveLength(1);

      // Switching agent or model ends the hold.
      setThreadExecutionOverride(harness.db, {
        threadId: thread.id,
        modelOverride: "gpt-5-mini",
      });
      await sweep();
      expect(turnRequests(harness, thread.id)).toHaveLength(2);
    });
  });
});

describe("retrying a failed turn", () => {
  it("queues a by-reference row on the clock and re-submits the original turn", async () => {
    await withTestHarness(async (harness) => {
      const sendAt = Date.now() + 60_000;
      const { requestId, thread } = seedFailableThread(harness, "host-retry");
      failThread(harness, thread.id);

      const result = await retryFailedTurn(harness.deps, {
        thread: requireThread(harness, thread.id),
        request: { turnRequestId: requestId, sendAt, reason: "Rate limited" },
      });

      expect(result).toMatchObject({
        delivery: "queued",
        turnRequestId: requestId,
        attempt: 2,
      });
      const queued = onlyQueuedRow(harness, thread.id);
      // A by-reference row: it names the request it will re-submit and carries
      // the retrier's reason, and it is due at `sendAt` so the ordinary due
      // sweep — the same one a scheduled send uses — is what wakes it.
      expect(queued.payload).toEqual({
        kind: "retry",
        retryOfTurnRequestId: requestId,
        attempt: 2,
        reason: "Rate limited",
      });
      expect(queued.waitingOn).toEqual({ kind: "time" });
      expect(queued.sendAt).toBe(sendAt);

      await sweepPastResume(harness);

      const requests = turnRequests(harness, thread.id);
      expect(requests).toHaveLength(2);
      const retryRequest = requests[1];
      if (retryRequest === undefined) throw new Error("expected a retry turn");
      const data = turnRequestData(retryRequest);

      // The retry marker is on the new attempt, pointing back at the original.
      expect(data.retryOfRequestId).toBe(requestId);
      expect(data.retryAttempt).toBe(2);
      // The provider is asked the identical question...
      expect(data.input[0]?.text).toBe("Do the thing");
      expect(data.execution.model).toBe("gpt-5");
      // ...but nothing re-enters the conversation as the user: the retry is a
      // system dispatch whose blocks are agent-only, which is what keeps the
      // timeline from showing "Do the thing" twice.
      expect(data.initiator).toBe("system");
      expect(data.input[0]?.visibility).toBe("agent-only");
      const userRequests = turnRequests(harness, thread.id).filter(
        (event) => turnRequestData(event).initiator === "user",
      );
      expect(userRequests).toHaveLength(1);
      // The row was consumed by the dispatch rather than left on the queue.
      expect(listQueuedThreadMessages(harness.db, thread.id)).toEqual([]);

      failThread(harness, thread.id);
      await retryFailedTurn(harness.deps, {
        thread: requireThread(harness, thread.id),
        request: { turnRequestId: null, sendAt, reason: "Rate limited" },
      });
      // Another turn can finish while the scheduled retry is waiting.
      applyLoggedThreadLifecycleEvent(harness.deps, {
        event: { type: "run.started" },
        threadId: thread.id,
      });
      applyLoggedThreadLifecycleEvent(harness.deps, {
        event: { type: "run.succeeded" },
        threadId: thread.id,
      });
      await sweepPastResume(harness);
      expect(lastTurnRequest(harness, thread.id)).toMatchObject({
        initiator: "system",
        retryOfRequestId: requestId,
        retryAttempt: 3,
      });
      expect(listQueuedThreadMessages(harness.db, thread.id)).toEqual([]);
    });
  });

  it("continues an accepted turn instead of re-asking it", async () => {
    await withTestHarness(async (harness) => {
      const { environment, requestId, thread } = seedFailableThread(
        harness,
        "host-continue",
      );
      seedInputAccepted(harness, {
        environmentId: environment.id,
        threadId: thread.id,
        requestId,
      });
      seedEvent(harness.deps, {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: "provider-session",
        sequence:
          getLatestThreadSequence(harness.db, { threadId: thread.id }) + 1,
        type: "item/completed",
        scope: { kind: "turn", turnId: "turn-1" },
        data: {
          item: {
            type: "agentMessage",
            id: "msg-1",
            text: "Checking\nthe build",
          },
        },
      });
      const seedFailure = (
        type: "provider/error" | "system/error",
        turnId: string,
        data: Record<string, unknown>,
      ) =>
        seedEvent(harness.deps, {
          threadId: thread.id,
          environmentId: environment.id,
          providerThreadId: "provider-session",
          sequence:
            getLatestThreadSequence(harness.db, { threadId: thread.id }) + 1,
          type,
          scope: { kind: "turn", turnId },
          data: { providerThreadId: "provider-session", ...data },
        });
      const overloaded = {
        message: "Provider error",
        errorInfo: {
          category: "overloaded",
          providerCode: null,
          httpStatusCode: 503,
        },
      };
      // An earlier turn's error doesn't explain this failure (#3031).
      seedFailure("provider/error", "turn-0", overloaded);
      // Nor does an error the turn recovered from on its own.
      seedFailure("provider/error", "turn-1", {
        ...overloaded,
        willRetry: true,
      });
      // A thread-wide system error may be another turn's: only a provider error from this turn names a reason.
      seedFailure("system/error", "turn-1", {
        message: "Failed",
        code: "provider_process_exited",
      });
      failThread(harness, thread.id);

      const result = await retryFailedTurn(harness.deps, {
        thread: requireThread(harness, thread.id),
        request: {
          turnRequestId: requestId,
          sendAt: null,
          reason: "Rate limited",
        },
      });
      expect(result.delivery).toBe("sent");

      const requests = turnRequests(harness, thread.id);
      expect(requests).toHaveLength(2);
      const retryRequest = requests[1];
      if (retryRequest === undefined) throw new Error("expected a retry turn");
      const data = turnRequestData(retryRequest);
      // The provider accepted "Do the thing" into its conversation before the
      // failure, and nothing rolls that back — so re-sending it would ask the
      // same question twice in a row. The retry nudges the accepted turn
      // forward instead, still marked as the same attempt chain.
      expect(data.retryOfRequestId).toBe(requestId);
      expect(data.retryAttempt).toBe(2);
      expect(data.input).toHaveLength(1);
      expect(data.input[0]?.text).toMatch(/^\[Cloudroom\] Automatic retry: /);
      // A reply lost with the host is still in the agent's context (#2636).
      expect(data.input[0]?.text).toContain(
        'The last reply the user saw from you starts: "Checking the build"',
      );
      expect(data.input[0]?.text).toContain(
        "stopped with an error before it finished",
      );
      expect(data.input[0]?.text).not.toMatch(/overloaded|exited/);
      expect(data.input[0]?.visibility).toBe("agent-only");

      // The retry's own turn fails with an overload: the notice names it, and that its actions may have run (#3031).
      seedInputAccepted(harness, {
        environmentId: environment.id,
        threadId: thread.id,
        requestId: data.requestId,
      });
      seedFailure("provider/error", "turn-1", overloaded);
      // A later error from another turn doesn't hide this turn's own.
      seedFailure("provider/error", "turn-0", {
        ...overloaded,
        errorInfo: { ...overloaded.errorInfo, category: "rate-limit" },
      });
      failThread(harness, thread.id);
      await retryFailedTurn(harness.deps, {
        thread: requireThread(harness, thread.id),
        request: {
          turnRequestId: data.requestId,
          sendAt: null,
          reason: "Provider overloaded",
        },
      });
      const again = lastTurnRequest(harness, thread.id).input[0]?.text;
      expect(again).toContain(
        "stopped with an error (overloaded) before it finished",
      );
      expect(again).toContain("check which ones did");
    });
  });

  it("quotes no reply from before the last context clear (#2636)", async () => {
    await withTestHarness(async (harness) => {
      const { environment, requestId, thread } = seedFailableThread(
        harness,
        "host-cleared",
      );
      seedInputAccepted(harness, {
        environmentId: environment.id,
        threadId: thread.id,
        requestId,
      });
      const next = () =>
        getLatestThreadSequence(harness.db, { threadId: thread.id }) + 1;
      seedEvent(harness.deps, {
        threadId: thread.id,
        environmentId: environment.id,
        providerThreadId: "provider-session",
        sequence: next(),
        type: "item/completed",
        scope: { kind: "turn", turnId: "turn-1" },
        data: { item: { type: "agentMessage", id: "msg-1", text: "Cleared" } },
      });
      seedEvent(harness.deps, {
        threadId: thread.id,
        environmentId: environment.id,
        sequence: next(),
        type: "system/operation",
        scope: { kind: "thread" },
        data: {
          operation: "context_clear",
          operationId: "clear-1",
          status: "completed",
          message: "Earlier chat is hidden from the active timeline.",
        },
      });
      failThread(harness, thread.id);

      await retryFailedTurn(harness.deps, {
        thread: requireThread(harness, thread.id),
        request: { turnRequestId: requestId, sendAt: null, reason: "Retry" },
      });
      const retryRequest = turnRequests(harness, thread.id)[1];
      if (retryRequest === undefined) throw new Error("expected a retry turn");
      const text = turnRequestData(retryRequest).input[0]?.text;
      expect(text).toContain("The user has seen no reply from you yet.");
      expect(text).not.toContain("Cleared");
    });
  });

  it.each([
    { providerId: "claude-code", cause: undefined, refusals: true },
    {
      providerId: "claude-code",
      cause: "host-connection-lost",
      refusals: false,
    },
    { providerId: "codex", cause: undefined, refusals: false },
  ] as const)(
    "tells a $providerId agent a host loss ($cause) cut off its turn (#2732)",
    async ({ providerId, cause, refusals }) => {
      await withTestHarness(async (harness) => {
        const { environment, requestId, thread } = seedFailableThread(
          harness,
          "host-lost",
          providerId,
        );
        seedInputAccepted(harness, {
          environmentId: environment.id,
          threadId: thread.id,
          requestId,
        });
        seedEvent(harness.deps, {
          threadId: thread.id,
          environmentId: environment.id,
          sequence:
            getLatestThreadSequence(harness.db, { threadId: thread.id }) + 1,
          type: "system/thread/interrupted",
          scope: { kind: "thread" },
          data: {
            reason: "host-daemon-restarted",
            ...(cause ? { cause } : {}),
          },
        });
        failThread(harness, thread.id);

        await retryFailedTurn(harness.deps, {
          thread: requireThread(harness, thread.id),
          request: { turnRequestId: requestId, sendAt: null, reason: "Retry" },
        });

        const text = lastTurnRequest(harness, thread.id).input[0]?.text;
        expect(text).toContain(
          cause ? "Cloudroom lost its connection" : "Cloudroom restarted",
        );
        expect(text).toContain("check their output before you rerun them");
        expect(text).toContain("The user has seen no reply from you yet."); // #2636
        // Only a restart ends Claude's bridge, and only then does Claude write
        // its own "The user doesn't want to take this action right now".
        if (refusals) {
          expect(text).toContain(
            '"The user doesn\'t want to take this action right now" or "[Request interrupted by user for tool use]" came from the restart',
          );
          expect(text).toContain("were the user's and still stand");
          expect(text).toContain("If unsure, ask the user");
        } else {
          expect(text).not.toContain("The user doesn't want");
        }
      });
    },
  );

  it("dispatches immediately when no instant is named", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedFailableThread(harness, "host-retry-now");
      failThread(harness, thread.id);

      const result = await retryFailedTurn(harness.deps, {
        thread: requireThread(harness, thread.id),
        request: { turnRequestId: null, sendAt: null, reason: "Retry" },
      });

      // No row ever exists for a retry nothing is holding: it takes the same
      // path an unblocked send takes.
      expect(result.delivery).toBe("sent");
      expect(listQueuedThreadMessages(harness.db, thread.id)).toEqual([]);
      expect(turnRequests(harness, thread.id)).toHaveLength(2);
    });
  });

  it.each([
    // The user moved the thread's sticky model AFTER the failure. The retry
    // re-runs a turn that was already composed against gpt-5, so the new
    // override must not silently swap the model under it — and replaying the
    // tuple must not overwrite the override the user just set, either.
    { switchedFrom: null, model: "gpt-5" },
    // After a switch from another provider, the old model would be rejected (#1571).
    { switchedFrom: "grok", model: "gpt-6-pro" },
  ])(
    "replays the failed attempt's execution unless the provider changed (from $switchedFrom)",
    async ({ switchedFrom, model }) => {
      await withTestHarness(async (harness) => {
        const { requestId, thread } = seedFailableThread(harness, "host-exec");
        failThread(harness, thread.id);
        setThreadExecutionOverride(harness.db, {
          threadId: thread.id,
          modelOverride: "gpt-6-pro",
          reasoningLevelOverride: "max",
        });
        if (switchedFrom !== null) {
          seedEvent(harness.deps, {
            threadId: thread.id,
            environmentId: thread.environmentId,
            sequence:
              getLatestThreadSequence(harness.db, { threadId: thread.id }) + 1,
            type: "system/operation",
            scope: { kind: "thread" },
            data: {
              operation: "harness_switch",
              operationId: "op-switch",
              status: "completed",
              message: "Switched",
              metadata: { from: switchedFrom, to: thread.providerId },
            },
          });
        }

        await retryFailedTurn(harness.deps, {
          thread: requireThread(harness, thread.id),
          request: { turnRequestId: requestId, sendAt: null, reason: "Retry" },
        });

        const requests = turnRequests(harness, thread.id);
        const retryRequest = requests[1];
        if (retryRequest === undefined)
          throw new Error("expected a retry turn");
        expect(turnRequestData(retryRequest).execution.model).toBe(model);
        expect(requireThread(harness, thread.id).modelOverride).toBe(
          "gpt-6-pro",
        );
        expect(requireThread(harness, thread.id).reasoningLevelOverride).toBe(
          "max",
        );
      });
    },
  );

  it("drops a retry queued before a switch to another agent (#4018)", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedFailableThread(harness, "host-4018");
      failThread(harness, thread.id);
      await retryFailedTurn(harness.deps, {
        thread: requireThread(harness, thread.id),
        request: {
          turnRequestId: null,
          sendAt: Date.now() + 60_000,
          reason: "Rate limited",
        },
      });
      const [retry] = listQueuedThreadMessages(harness.db, thread.id);
      // A switch whose own cancel never ran, as when the app quit right after it saved.
      seedEvent(harness.deps, {
        threadId: thread.id,
        environmentId: thread.environmentId,
        sequence:
          getLatestThreadSequence(harness.db, { threadId: thread.id }) + 1,
        type: "system/operation",
        scope: { kind: "thread" },
        createdAt: retry!.createdAt + 1,
        data: {
          operation: "harness_switch",
          operationId: "op-switch",
          status: "completed",
          message: "Switched",
          metadata: { from: "claude-code", to: thread.providerId },
        },
      });

      await sweepPastResume(harness);

      // Before, it re-ran the old agent's turn with that agent's model.
      expect(listQueuedThreadMessages(harness.db, thread.id)).toEqual([]);
      expect(turnRequests(harness, thread.id)).toHaveLength(1);
    });
  });

  it.each([
    { providerId: "claude-code", providerCode: "model_not_found" },
    { providerId: "codex", providerCode: "modelNotFound" },
  ])(
    "refuses to replay a model $providerId rejected as unknown until the provider changes (#3048)",
    async ({ providerId, providerCode }) => {
      await withTestHarness(async (harness) => {
        const { requestId, thread } = seedFailableThread(
          harness,
          `host-${providerId}-404`,
          providerId,
        );
        const seedNext = (
          type: "provider/error" | "system/operation",
          data: Record<string, unknown>,
        ) =>
          seedEvent(harness.deps, {
            threadId: thread.id,
            environmentId: thread.environmentId,
            providerThreadId: "provider-session",
            sequence:
              getLatestThreadSequence(harness.db, { threadId: thread.id }) + 1,
            type,
            scope: { kind: "thread" },
            data,
          });
        seedNext("provider/error", {
          providerThreadId: "provider-session",
          message: "Provider error",
          errorInfo: {
            category: "bad-request",
            providerCode,
            httpStatusCode: 404,
          },
        });
        failThread(harness, thread.id);
        const retry = () =>
          retryFailedTurn(harness.deps, {
            thread: requireThread(harness, thread.id),
            request: {
              turnRequestId: requestId,
              sendAt: null,
              reason: "Retry",
            },
          });
        const model = lastTurnRequest(harness, thread.id).execution.model;

        await expect(retry()).rejects.toMatchObject({
          body: {
            code: "model_rejected",
            message: expect.stringContaining(
              `"${model}" as unknown (HTTP 404)`,
            ),
            details: { providerId, model },
          },
        });
        expect(turnRequests(harness, thread.id)).toHaveLength(1);

        seedNext("system/operation", {
          operation: "harness_switch",
          operationId: "op-switch",
          status: "completed",
          message: "Switched",
          metadata: { from: providerId, to: "grok" },
        });
        await expect(retry()).resolves.toMatchObject({ delivery: "sent" });
        expect(turnRequests(harness, thread.id)).toHaveLength(2);
      });
    },
  );

  it("refuses the second of two concurrent retries of one failure", async () => {
    await withTestHarness(async (harness) => {
      const { requestId, thread } = seedFailableThread(harness, "host-race");
      failThread(harness, thread.id);
      const retry = () =>
        retryFailedTurn(harness.deps, {
          thread: requireThread(harness, thread.id),
          request: {
            turnRequestId: requestId,
            sendAt: Date.now() + 60_000,
            reason: "Rate limited",
          },
        });

      // Two clients click Retry together. The queued-row check alone cannot
      // see a concurrent call that has passed it but written nothing yet, so
      // without the in-flight guard both would queue the same turn.
      const outcomes = await Promise.allSettled([retry(), retry()]);

      expect(
        outcomes.filter((outcome) => outcome.status === "fulfilled"),
      ).toHaveLength(1);
      const rejected = outcomes.find(
        (outcome) => outcome.status === "rejected",
      );
      expect(
        (rejected as PromiseRejectedResult | undefined)?.reason,
      ).toMatchObject({ body: { code: "retry_already_queued" } });
      expect(queuedRows(harness, thread.id)).toHaveLength(1);
    });
  });

  it("counts a retry's own failure as a later attempt of the same original", async () => {
    await withTestHarness(async (harness) => {
      const { requestId, thread } = seedFailableThread(
        harness,
        "host-attempts",
      );
      failThread(harness, thread.id);
      await retryFailedTurn(harness.deps, {
        thread: requireThread(harness, thread.id),
        request: {
          turnRequestId: requestId,
          sendAt: Date.now() + 60_000,
          reason: "Rate limited",
        },
      });
      await sweepPastResume(harness);

      failThread(harness, thread.id);
      const failedAgain = buildTurnFailedEvent(harness.db, thread.id);
      // The second failure is the RETRY's, so the policy sees attempt 2 and
      // the id of the attempt that just failed — core walks the chain back to
      // the user's turn itself when it queues the next one.
      expect(failedAgain?.attemptNumber).toBe(2);
      expect(failedAgain?.requestId).not.toBe(requestId);

      await retryFailedTurn(harness.deps, {
        thread: requireThread(harness, thread.id),
        request: {
          turnRequestId: failedAgain?.requestId ?? null,
          sendAt: Date.now() + 60_000,
          reason: "Rate limited",
        },
      });
      expect(onlyQueuedRow(harness, thread.id).payload).toEqual({
        kind: "retry",
        retryOfTurnRequestId: requestId,
        attempt: 3,
        reason: "Rate limited",
      });
    });
  });

  it("still passes the dispatch hook when the retry comes back", async () => {
    await withTestHarness(async (harness) => {
      let dispatchCalls = 0;
      installHooks({
        "message.dispatch": [
          {
            pluginId: "concurrency-limit",
            handler: (context) => {
              dispatchCalls += 1;
              if (context.queuedMessage === null) {
                return { action: "proceed" };
              }
              // The re-attempt must look like a re-decision about an existing
              // queued row, not a fresh send, or a limiter would double-count
              // it — and the row it names is the retry, not a user message.
              expect(context.queuedMessage?.payload.kind).toBe("retry");
              return { action: "wait", reason: "At capacity" };
            },
          },
        ],
      });
      const { thread } = seedFailableThread(harness, "host-limit");
      failThread(harness, thread.id);
      await retryFailedTurn(harness.deps, {
        thread: requireThread(harness, thread.id),
        request: {
          turnRequestId: null,
          sendAt: Date.now() + 60_000,
          reason: "Rate limited",
        },
      });

      await sweepPastResume(harness);

      expect(dispatchCalls).toBe(2);
      // The turn did not dispatch; the same row is queued again, this time by
      // the limiter, and its schedule is cleared because the limiter named no
      // instant of its own.
      expect(turnRequests(harness, thread.id)).toHaveLength(1);
      const requeued = onlyQueuedRow(harness, thread.id);
      expect(requeued.waitingOn).toEqual({
        kind: "plugin",
        pluginId: "concurrency-limit",
        reason: "At capacity",
      });
      expect(requeued.sendAt).toBeNull();
      expect(requeued.payload.kind).toBe("retry");
    });
  });

  it("is cancelled by a user stop, even when claimed, due, or being scheduled while the stop runs", async () => {
    await withTestHarness(async (harness) => {
      const queueRetry = async (hostId: string) => {
        const { thread } = seedFailableThread(harness, hostId);
        failThread(harness, thread.id);
        await retryFailedTurn(harness.deps, {
          thread: requireThread(harness, thread.id),
          request: {
            turnRequestId: null,
            sendAt: Date.now() + 60_000,
            reason: "Rate limited",
          },
        });
        return {
          threadId: thread.id,
          retryId: onlyQueuedRow(harness, thread.id).id,
        };
      };
      const stop = async (
        threadId: string,
        whileStopping: () => Promise<void>,
      ) => {
        const response = harness.app.request(
          `/api/v1/threads/${threadId}/stop`,
          { method: "POST" },
        );
        const command = await waitForQueuedCommand(
          harness,
          ({ command }) =>
            command.type === "thread.stop" && command.threadId === threadId,
        );
        await whileStopping();
        await reportQueuedCommandSuccess(harness, command, {
          providerCheckpointId: null,
        });
        return readJson(await response);
      };

      const due = await queueRetry("host-stop-due");
      await expect(
        stop(due.threadId, () => sweepPastResume(harness)),
      ).resolves.toEqual({ ok: true, cancelledRetries: 1 });
      expect(getQueuedThreadMessage(harness.db, due.retryId)).toBeNull();
      expect(turnRequests(harness, due.threadId)).toHaveLength(1);

      const draining = await queueRetry("host-stop-draining");
      const scheduled = seedFailableThread(harness, "host-stop-scheduled");
      const immediate = seedFailableThread(harness, "host-stop-immediate");
      failThread(harness, scheduled.thread.id);
      failThread(harness, immediate.thread.id);
      let hookEntered = () => {};
      const entered = new Promise<void>((resolve) => {
        hookEntered = resolve;
      });
      let releaseHook = () => {};
      const hookGate = new Promise<void>((resolve) => {
        releaseHook = resolve;
      });
      installHooks({
        "message.dispatch": [
          {
            pluginId: "slow-policy",
            handler: async () => {
              hookEntered();
              await hookGate;
              return { action: "proceed" };
            },
          },
        ],
      });
      const sweeping = sweepPastResume(harness);
      await entered;
      const automaticRetry = (
        seeded: ReturnType<typeof seedFailableThread>,
        sendAt: number | null,
      ) =>
        retryFailedTurn(harness.deps, {
          thread: requireThread(harness, seeded.thread.id),
          request: {
            turnRequestId: seeded.requestId,
            sendAt,
            reason: "Rate limited",
          },
        });
      const inFlight = [
        automaticRetry(scheduled, Date.now() + 60_000),
        automaticRetry(immediate, null),
      ].map((retry) =>
        expect(retry).rejects.toMatchObject({
          body: { code: "no_failed_turn" },
        }),
      );
      await expect(stop(draining.threadId, async () => {})).resolves.toEqual({
        ok: true,
        cancelledRetries: 1,
      });
      for (const seeded of [scheduled, immediate]) {
        await expect(stop(seeded.thread.id, async () => {})).resolves.toEqual({
          ok: true,
          cancelledRetries: 0,
        });
      }
      releaseHook();
      await sweeping;
      await Promise.all(inFlight);
      await expect(
        automaticRetry(scheduled, Date.now() + 60_000),
      ).rejects.toMatchObject({ body: { code: "no_failed_turn" } });
      await sweepPastResume(harness);
      expect(getQueuedThreadMessage(harness.db, draining.retryId)).toBeNull();
      for (const threadId of [
        draining.threadId,
        scheduled.thread.id,
        immediate.thread.id,
      ]) {
        expect(listQueuedThreadMessages(harness.db, threadId)).toEqual([]);
        expect(turnRequests(harness, threadId)).toHaveLength(1);
      }
      await expect(
        retryFailedTurn(harness.deps, {
          thread: requireThread(harness, scheduled.thread.id),
          request: { turnRequestId: null, sendAt: null, reason: "Retry" },
        }),
      ).resolves.toMatchObject({ delivery: "sent" });
    });
  });

  it("drops a retry still being scheduled when a reconnect revives its thread (#2636)", async () => {
    await withTestHarness(async (harness) => {
      const seeded = seedFailableThread(harness, "host-revived");
      failThread(harness, seeded.thread.id);
      let hookEntered = () => {};
      const entered = new Promise<void>((resolve) => {
        hookEntered = resolve;
      });
      let releaseHook = () => {};
      const hookGate = new Promise<void>((resolve) => {
        releaseHook = resolve;
      });
      installHooks({
        "message.dispatch": [
          {
            pluginId: "slow-policy",
            handler: async () => {
              hookEntered();
              await hookGate;
              return { action: "proceed" };
            },
          },
        ],
      });
      const retry = retryFailedTurn(harness.deps, {
        thread: requireThread(harness, seeded.thread.id),
        request: {
          turnRequestId: seeded.requestId,
          sendAt: null,
          reason: "App restarted",
        },
      });
      await entered;
      applyLoggedThreadLifecycleEvent(harness.deps, {
        event: { type: "run.started" },
        threadId: seeded.thread.id,
      });
      releaseHook();

      await expect(retry).rejects.toMatchObject({
        body: { code: "no_failed_turn" },
      });
      expect(listQueuedThreadMessages(harness.db, seeded.thread.id)).toEqual(
        [],
      );
    });
  });

  it("keeps a retry of words the agent never got a retry once its turn recovers (#2636)", async () => {
    await withTestHarness(async (harness) => {
      // The agent never took "Do the thing", so its retry carries those words.
      const seeded = seedFailableThread(harness, "host-recovered");
      loseHost(harness, seeded);
      await retryFailedTurn(harness.deps, {
        thread: requireThread(harness, seeded.thread.id),
        request: {
          turnRequestId: seeded.requestId,
          sendAt: Date.now() + 60_000,
          reason: "App restarted",
        },
      });
      let hookEntered = () => {};
      const entered = new Promise<void>((resolve) => {
        hookEntered = resolve;
      });
      let releaseHook = () => {};
      const hookGate = new Promise<void>((resolve) => {
        releaseHook = resolve;
      });
      installHooks({
        "message.dispatch": [
          {
            pluginId: "slow-policy",
            handler: async () => {
              hookEntered();
              await hookGate;
              return { action: "proceed" };
            },
          },
        ],
      });
      const sweeping = sweepPastResume(harness);
      await entered;
      // The host's late success revives and settles the thread while a hook decides the retry.
      for (const type of ["run.started", "run.succeeded"] as const) {
        applyLoggedThreadLifecycleEvent(harness.deps, {
          event: { type },
          threadId: seeded.thread.id,
        });
      }
      releaseHook();
      await sweeping;

      const sent = lastTurnRequest(harness, seeded.thread.id);
      expect(turnRequests(harness, seeded.thread.id)).toHaveLength(2);
      // That attempt had no turn for the host to lose, so it retries as before.
      expect(sent).toMatchObject({
        input: [{ text: "Do the thing" }],
        retryOfRequestId: seeded.requestId,
        retryAttempt: 2,
      });
      expect(listQueuedThreadMessages(harness.db, seeded.thread.id)).toEqual(
        [],
      );
    });
  });

  it("decides a recovered retry again when a newer request fails while a hook decides it (#2636)", async () => {
    await withTestHarness(async (harness) => {
      const seeded = seedFailableThread(harness, "host-refailed");
      const threadId = seeded.thread.id;
      loseHost(harness, seeded);
      await retryFailedTurn(harness.deps, {
        thread: requireThread(harness, threadId),
        request: {
          turnRequestId: seeded.requestId,
          sendAt: Date.now() + 60_000,
          reason: "App restarted",
        },
      });
      // The agent took "Do the thing" late and the user edited its retry, so it would go as an ordinary message.
      seedInputAccepted(harness, {
        environmentId: seeded.environment.id,
        threadId,
        requestId: seeded.requestId,
      });
      const row = onlyQueuedRow(harness, threadId);
      updateQueuedThreadMessage(harness.db, harness.deps.hub, {
        content: textInput("Do the other thing"),
        expectedUpdatedAt: row.updatedAt,
        id: row.id,
        threadId,
      });
      for (const type of ["run.started", "run.succeeded"] as const) {
        applyLoggedThreadLifecycleEvent(harness.deps, {
          event: { type },
          threadId,
        });
      }
      let hookEntered = () => {};
      const entered = new Promise<void>((resolve) => {
        hookEntered = resolve;
      });
      let releaseHook = () => {};
      const hookGate = new Promise<void>((resolve) => {
        releaseHook = resolve;
      });
      installHooks({
        "message.dispatch": [
          {
            pluginId: "slow-policy",
            handler: async () => {
              hookEntered();
              await hookGate;
              return { action: "proceed" };
            },
          },
        ],
      });
      const sweeping = sweepPastResume(harness);
      await entered;
      // The user's next message runs and fails while the hook decides the retry.
      seedThreadRuntimeState(harness.deps, {
        environmentId: seeded.environment.id,
        inputText: "Next task",
        providerThreadId: "provider-host-refailed",
        sequenceStart: getLatestThreadSequence(harness.db, { threadId }) + 1,
        threadId,
      });
      for (const type of ["run.started", "run.failed"] as const) {
        applyLoggedThreadLifecycleEvent(harness.deps, {
          event: { type },
          threadId,
        });
      }
      releaseHook();
      await sweeping;

      expect(
        turnRequests(harness, threadId).map(
          (event) => turnRequestData(event).input[0]?.text,
        ),
      ).toEqual(["Do the thing", "Next task"]);
      expect(listQueuedThreadMessages(harness.db, threadId)).toEqual([]);
    });
  });

  it("drops a recovered retry whose words the agent took late, unless the user edited them (#2636)", async () => {
    await withTestHarness(async (harness) => {
      for (const edited of [false, true]) {
        const seeded = seedFailableThread(harness, `host-late-${edited}`);
        loseHost(harness, seeded);
        await retryFailedTurn(harness.deps, {
          thread: requireThread(harness, seeded.thread.id),
          request: {
            turnRequestId: seeded.requestId,
            sendAt: Date.now() + 60_000,
            reason: "App restarted",
          },
        });
        const row = onlyQueuedRow(harness, seeded.thread.id);
        if (edited) {
          updateQueuedThreadMessage(harness.db, harness.deps.hub, {
            content: textInput("Do the other thing"),
            expectedUpdatedAt: row.updatedAt,
            id: row.id,
            threadId: seeded.thread.id,
          });
        }
        // The host reports that the agent took "Do the thing" after all, then the turn's late success.
        seedInputAccepted(harness, {
          environmentId: seeded.environment.id,
          threadId: seeded.thread.id,
          requestId: seeded.requestId,
        });
        for (const type of ["run.started", "run.succeeded"] as const) {
          applyLoggedThreadLifecycleEvent(harness.deps, {
            event: { type },
            threadId: seeded.thread.id,
          });
        }
        await sweepPastResume(harness);

        expect(
          turnRequests(harness, seeded.thread.id).map(
            (event) => turnRequestData(event).input[0]?.text,
          ),
        ).toEqual(
          edited ? ["Do the thing", "Do the other thing"] : ["Do the thing"],
        );
        expect(listQueuedThreadMessages(harness.db, seeded.thread.id)).toEqual(
          [],
        );
      }
    });
  });

  it("drops a recovered retry once a newer request ran, so its words don't go twice (#2636)", async () => {
    await withTestHarness(async (harness) => {
      const seeded = seedFailableThread(harness, "host-superseded");
      loseHost(harness, seeded);
      await retryFailedTurn(harness.deps, {
        thread: requireThread(harness, seeded.thread.id),
        request: {
          turnRequestId: seeded.requestId,
          sendAt: Date.now() + 60_000,
          reason: "App restarted",
        },
      });
      // The agent took it, the turn's late success settles it, then the user's next message runs before the retry drains.
      seedInputAccepted(harness, {
        environmentId: seeded.environment.id,
        threadId: seeded.thread.id,
        requestId: seeded.requestId,
      });
      for (const type of ["run.started", "run.succeeded"] as const) {
        applyLoggedThreadLifecycleEvent(harness.deps, {
          event: { type },
          threadId: seeded.thread.id,
        });
      }
      seedThreadRuntimeState(harness.deps, {
        environmentId: seeded.environment.id,
        inputText: "Next task",
        providerThreadId: "provider-host-superseded",
        sequenceStart:
          getLatestThreadSequence(harness.db, { threadId: seeded.thread.id }) +
          1,
        threadId: seeded.thread.id,
      });
      await sweepPastResume(harness);

      expect(
        turnRequests(harness, seeded.thread.id).map(
          (event) => turnRequestData(event).input[0]?.text,
        ),
      ).toEqual(["Do the thing", "Next task"]);
      expect(listQueuedThreadMessages(harness.db, seeded.thread.id)).toEqual(
        [],
      );
    });
  });

  it("keeps a refused start's requeue a retry, after a newer request or a host loss too (#1584, #2636)", async () => {
    await withTestHarness(async (harness) => {
      for (const [newer, lost] of [
        [false, false],
        [true, false],
        [false, true],
        [true, true],
      ]) {
        const seeded = seedFailableThread(
          harness,
          `host-busy-${newer}-${lost}`,
        );
        const threadId = seeded.thread.id;
        // The host refused "Do the thing" as competing with its live turn, so it waits for that turn (#1584).
        harness.db.transaction((tx) =>
          requeueRefusedTurnRequest(
            { db: tx, hub: harness.deps.hub },
            { requestId: seeded.requestId, threadId },
          ),
        );
        if (lost) {
          // The host drops while that other turn runs, then the reconnect revives it.
          loseHost(harness, seeded);
          applyLoggedThreadLifecycleEvent(harness.deps, {
            event: { type: "run.started" },
            threadId,
          });
        }
        if (newer) {
          seedThreadRuntimeState(harness.deps, {
            environmentId: seeded.environment.id,
            inputText: "Steer",
            providerThreadId: `provider-host-busy-${newer}-${lost}`,
            sequenceStart:
              getLatestThreadSequence(harness.db, { threadId }) + 1,
            threadId,
          });
        }
        applyLoggedThreadLifecycleEvent(harness.deps, {
          event: { type: "run.succeeded" },
          threadId,
        });
        // The idle drain sends it. A host loss already made it wait for a
        // turn end, as no start was coming (#2253).
        await runQueuedMessageDispatch(harness.deps, {
          kind: "thread-ready",
          threadId,
        });

        expect(lastTurnRequest(harness, threadId)).toMatchObject({
          input: [{ text: "Do the thing" }],
          retryOfRequestId: seeded.requestId,
          retryAttempt: 2,
        });
        expect(listQueuedThreadMessages(harness.db, threadId)).toEqual([]);
      }
    });
  });

  it("refuses a thread that has not failed, a turn that is not the failed one, and a second live retry", async () => {
    await withTestHarness(async (harness) => {
      const { requestId, thread } = seedFailableThread(harness, "host-refuse");
      const retry = (turnRequestId: string | null) =>
        retryFailedTurn(harness.deps, {
          thread: requireThread(harness, thread.id),
          request: {
            turnRequestId,
            sendAt: Date.now() + 60_000,
            reason: "Retry",
          },
        });

      // Still running: there is no failed turn to re-submit.
      await expect(retry(null)).rejects.toMatchObject({
        body: { code: "no_failed_turn" },
      });

      failThread(harness, thread.id);
      // A turn the caller decided about that is not the one that failed: the
      // thread moved on, so the decision no longer applies.
      await expect(retry("creq_2222222222")).rejects.toMatchObject({
        body: { code: "no_failed_turn" },
      });

      await retry(requestId);
      // One failure earns one retry; a duplicate or replayed failure must not
      // queue the same turn twice.
      await expect(retry(requestId)).rejects.toMatchObject({
        body: { code: "retry_already_queued" },
      });
      expect(queuedRows(harness, thread.id)).toHaveLength(1);

      // The due sweep has claimed the retry and is deciding about it: it
      // vanishes from the live queue, but it is still the one live retry of
      // this turn.
      const claimed = claimQueuedThreadMessage(
        harness.db,
        harness.deps.hub,
        onlyQueuedRow(harness, thread.id).id,
      );
      expect(claimed).not.toBeNull();
      await expect(retry(requestId)).rejects.toMatchObject({
        body: { code: "retry_already_queued" },
      });
    });
  });

  it("never carries a skill from a refused retry into later messages (#1038)", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedFailableThread(harness, "host-skill");
      failThread(harness, thread.id);
      const resource = {
        kind: "command",
        trigger: "/",
        name: "demo",
        source: "skill",
        origin: "user",
        label: "demo",
        argumentHint: null,
      };
      const sent = await harness.app.request(
        `/api/v1/threads/${thread.id}/send`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            input: [
              {
                type: "text",
                text: "/demo go",
                mentions: [{ start: 0, end: 5, resource }],
              },
            ],
            mode: "auto",
          }),
        },
      );
      expect(sent.status).toBe(200);
      failThread(harness, thread.id);
      await retryFailedTurn(harness.deps, {
        thread: requireThread(harness, thread.id),
        request: { turnRequestId: null, sendAt: null, reason: "Retry" },
      });
      failThread(harness, thread.id);

      expect(resolveDeferredFirstTurnContext(harness.db, thread)).toBeNull();
    });
  });

  it("re-sends the message once when a retry of a retry fires (#1153)", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedFailableThread(harness, "host-twice");
      const retry = async () => {
        failThread(harness, thread.id);
        await retryFailedTurn(harness.deps, {
          thread: requireThread(harness, thread.id),
          request: { turnRequestId: null, sendAt: null, reason: "Retry" },
        });
      };
      await retry();
      await retry();

      const last = lastTurnRequest(harness, thread.id);
      expect(last.retryAttempt).toBe(3);
      expect(last.input.map(({ text }) => text)).toEqual(["Do the thing"]);
    });
  });

  it("auto-recovers a Local Antigravity thread once on the real ACP provider/error + turn/completed media-budget sequence, and skips /compact", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-agy-media",
      });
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
        providerId: "acp-antigravity",
        status: "active",
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: environment.id,
        providerThreadId: "agy-poisoned-1",
        threadId: thread.id,
        inputText: "Investigate the video bug",
      });

      const postEvents = (events: HostDaemonEventEnvelope[]) =>
        harness.app.request("/internal/session/events", {
          method: "POST",
          headers: internalAuthHeaders(harness),
          body: JSON.stringify({
            sessionId: session.id,
            eventGroups: groupHostDaemonEvents(events),
          }),
        });

      const mediaDetail =
        "agent executor error: generating and executing: resolving message[82] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824";
      const res = await postEvents([
        {
          threadId: thread.id,
          event: {
            threadId: thread.id,
            providerThreadId: "agy-poisoned-1",
            scope: turnScope("turn-1"),
            type: "turn/started",
          },
        } as HostDaemonEventEnvelope,
        {
          threadId: thread.id,
          event: {
            threadId: thread.id,
            providerThreadId: "agy-poisoned-1",
            scope: turnScope("turn-1"),
            type: "provider/error",
            message: "Provider error",
            detail: mediaDetail,
            willRetry: false,
          },
        } as HostDaemonEventEnvelope,
        {
          threadId: thread.id,
          event: {
            threadId: thread.id,
            providerThreadId: "agy-poisoned-1",
            scope: turnScope("turn-1"),
            type: "turn/completed",
            status: "failed",
          },
        } as HostDaemonEventEnvelope,
      ]);
      expect(res.status, await res.clone().text()).toBe(200);

      // Recovery must first stop the poisoned agy process cleanly.
      const stopCmd = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          command.type === "thread.stop" && command.threadId === thread.id,
      );
      await reportQueuedCommandSuccess(harness, stopCmd, {
        providerCheckpointId: null,
      });

      // Once stopped, server appends same-provider harness switch + fresh turn start (no old providerThreadId).
      const startCmd = await waitForQueuedCommand(
        harness,
        ({ command }) =>
          (command.type === "thread.start" || command.type === "turn.submit") &&
          command.threadId === thread.id,
      );
      expect(startCmd.command.type).toBe("thread.start");
      const switches = listEvents(harness.db, {
        threadId: thread.id,
        limit: 100,
      }).filter(
        (row) =>
          row.type === "system/operation" &&
          (JSON.parse(row.data) as { operation?: string }).operation ===
            THREAD_HARNESS_SWITCH_OPERATION,
      );
      expect(switches).toHaveLength(1);
      const retryReq = lastTurnRequest(harness, thread.id);
      expect(retryReq.retryAttempt).toBe(2);

      // A second media-budget failure on the recovery turn (retryAttempt === 2) must NOT auto-recover again.
      await reportQueuedCommandSuccess(harness, startCmd, {
        providerThreadId: "agy-fresh-2",
      });
      const secondRes = await postEvents([
        {
          threadId: thread.id,
          event: {
            threadId: thread.id,
            providerThreadId: "agy-fresh-2",
            scope: turnScope("turn-2"),
            type: "turn/started",
          },
        } as HostDaemonEventEnvelope,
        {
          threadId: thread.id,
          event: {
            threadId: thread.id,
            providerThreadId: "agy-fresh-2",
            scope: turnScope("turn-2"),
            type: "provider/error",
            message: "Provider error",
            detail: mediaDetail,
            willRetry: false,
          },
        } as HostDaemonEventEnvelope,
        {
          threadId: thread.id,
          event: {
            threadId: thread.id,
            providerThreadId: "agy-fresh-2",
            scope: turnScope("turn-2"),
            type: "turn/completed",
            status: "failed",
          },
        } as HostDaemonEventEnvelope,
      ]);
      expect(secondRes.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const switchesAfterSecond = listEvents(harness.db, {
        threadId: thread.id,
        limit: 100,
      }).filter(
        (row) =>
          row.type === "system/operation" &&
          (JSON.parse(row.data) as { operation?: string }).operation ===
            THREAD_HARNESS_SWITCH_OPERATION,
      );
      expect(switchesAfterSecond).toHaveLength(1);
      expect(lastTurnRequest(harness, thread.id).retryAttempt).toBe(2);

      // A failed /compact on a poisoned Antigravity thread must NOT auto-recover into agent work.
      const compactThread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
        providerId: "acp-antigravity",
        status: "active",
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: environment.id,
        providerThreadId: "agy-poisoned-2",
        threadId: compactThread.id,
        inputText: "/compact",
      });
      const compactRes = await postEvents([
        {
          threadId: compactThread.id,
          event: {
            threadId: compactThread.id,
            providerThreadId: "agy-poisoned-2",
            scope: turnScope("turn-compact-1"),
            type: "turn/started",
          },
        } as HostDaemonEventEnvelope,
        {
          threadId: compactThread.id,
          event: {
            threadId: compactThread.id,
            providerThreadId: "agy-poisoned-2",
            scope: turnScope("turn-compact-1"),
            type: "provider/error",
            message: "Provider error",
            detail: mediaDetail,
            willRetry: false,
          },
        } as HostDaemonEventEnvelope,
        {
          threadId: compactThread.id,
          event: {
            threadId: compactThread.id,
            providerThreadId: "agy-poisoned-2",
            scope: turnScope("turn-compact-1"),
            type: "turn/completed",
            status: "failed",
          },
        } as HostDaemonEventEnvelope,
      ]);
      expect(compactRes.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const compactSwitches = listEvents(harness.db, {
        threadId: compactThread.id,
        limit: 100,
      }).filter(
        (row) =>
          row.type === "system/operation" &&
          (JSON.parse(row.data) as { operation?: string }).operation ===
            THREAD_HARNESS_SWITCH_OPERATION,
      );
      expect(compactSwitches).toHaveLength(0);
    });
  });
});
