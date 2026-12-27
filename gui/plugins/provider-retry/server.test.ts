import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeQueueEntry,
  makeTurnFailedEvent,
  type CreateFakePluginHostOptions,
} from "@cloudroom/plugin-sdk/testing";
import type { PluginTurnFailedEvent } from "@cloudroom/plugin-sdk";
import plugin from "./server.js";
import {
  MAX_RETRY_ATTEMPTS,
  OVERLOAD_RETRY_BASE_MS,
  RESET_BUFFER_MS,
  RESET_GRACE_MS,
  RESET_JITTER_MS,
  decideRetry,
} from "./retry-policy.js";

type QueueEntry = ReturnType<typeof makeQueueEntry>;

const NOW_MS = Date.parse("2026-08-05T12:00:00.000Z");
const RESET_AT_MS = NOW_MS + 5 * 60 * 60 * 1_000;
const THREAD_ID = "thread-limited";
const REQUEST_ID = "creq_aaaaaaaaaa";
const PLUGIN_ID = "provider-retry";

type RateLimits = NonNullable<PluginTurnFailedEvent["rateLimits"]>;

function rateLimits(overrides: Partial<RateLimits> = {}): RateLimits {
  return {
    providerId: "codex",
    status: "blocked",
    kind: "subscription-window",
    windows: [
      {
        providerKey: "primary",
        label: "Current session",
        status: "blocked",
        resetsAtMs: RESET_AT_MS,
      },
    ],
    reachedReason: "rate_limit_reached",
    overageStatus: null,
    overageReason: null,
    ...overrides,
  };
}

function failure(
  overrides: Partial<PluginTurnFailedEvent> = {},
): PluginTurnFailedEvent {
  return makeTurnFailedEvent({
    threadId: THREAD_ID,
    requestId: REQUEST_ID,
    errorInfo: {
      category: "rate-limit",
      providerCode: "usage_limit_reached",
      httpStatusCode: 429,
    },
    rateLimits: rateLimits(),
    ...overrides,
  });
}

function overloadedFailure(
  overrides: Partial<PluginTurnFailedEvent> = {},
): PluginTurnFailedEvent {
  return failure({
    errorInfo: {
      category: "overloaded",
      providerCode: "serverOverloaded",
      httpStatusCode: 529,
    },
    rateLimits: null,
    ...overrides,
  });
}

/**
 * A queued retry as the server would return it: a retry payload and a `sendAt`
 * for core's due sweep.
 */
function queuedRetry(overrides: Partial<QueueEntry> = {}): QueueEntry {
  return makeQueueEntry({
    id: "queued_1",
    threadId: THREAD_ID,
    sendAt: RESET_AT_MS + RESET_BUFFER_MS,
    waitingOn: { kind: "time" },
    payload: {
      kind: "retry",
      retryOfTurnRequestId: REQUEST_ID,
      attempt: 2,
      reason: "Rate limited",
    },
    ...overrides,
  });
}

interface QueuedMessageTarget {
  threadId: string;
  queuedMessageId: string;
}
interface QueuedMessageSend extends QueuedMessageTarget {
  mode: string;
}

interface RetryRequest {
  threadId: string;
  turnRequestId?: string;
  sendAt?: number;
  reason?: string;
}

/** `queued` is the server's live queue: a delete removes its row, and a row already gone is a 404. */
function createHost(queued: QueueEntry[] = []) {
  const deleted: QueuedMessageTarget[] = [];
  const sent: QueuedMessageSend[] = [];
  const retries: RetryRequest[] = [];
  const sdk: CreateFakePluginHostOptions["sdk"] = {
    threads: {
      queue: { list: async () => [...queued] },
      get: async () => ({ dispatchingMessageCount: 0 }),
      retry: async (args: RetryRequest) => {
        retries.push(args);
        return {
          ok: true,
          delivery: "queued",
          turnRequestId: args.turnRequestId ?? REQUEST_ID,
          attempt: 2,
          queuedMessageId: "queued_1",
          waitingOn: { kind: "time" },
          sendAt: args.sendAt ?? null,
        };
      },
      queuedMessages: {
        delete: async (args: QueuedMessageTarget) => {
          deleted.push(args);
          const index = queued.findIndex(
            (row) => row.id === args.queuedMessageId,
          );
          if (index < 0)
            throw Object.assign(new Error("gone"), { status: 404 });
          queued.splice(index, 1);
          return { ok: true };
        },
        send: async (args: QueuedMessageSend) => {
          sent.push(args);
          return { ok: true };
        },
      },
    },
  };
  return {
    ...createFakePluginHost({ pluginId: PLUGIN_ID, sdk }),
    deleted,
    retries,
    sent,
  };
}

describe("provider retry policy", () => {
  it("waits for the reported reset plus a buffer, jittered within its bound", () => {
    // The jitter is what keeps every thread on one exhausted account from
    // retrying in the same instant, so its bounds are the contract: never
    // before the buffer, never a full jitter window past it.
    const earliest = decideRetry({
      failure: failure(),
      maximumWaitMs: null,
      now: NOW_MS,
      random: 0,
    });
    const latest = decideRetry({
      failure: failure(),
      maximumWaitMs: null,
      now: NOW_MS,
      random: 0.999_999,
    });
    expect(earliest).toEqual({
      kind: "retry",
      sendAt: RESET_AT_MS + RESET_BUFFER_MS,
      reason: "Rate limited",
    });
    expect(latest.kind).toBe("retry");
    if (latest.kind !== "retry") return;
    expect(latest.sendAt).toBeGreaterThan(RESET_AT_MS + RESET_BUFFER_MS);
    expect(latest.sendAt).toBeLessThan(
      RESET_AT_MS + RESET_BUFFER_MS + RESET_JITTER_MS,
    );
  });

  it("retries a reset that just passed, and declines one long past", () => {
    // A provider a little late to reset heals on a retry; one repeating a
    // stale reset would be retried every 15 s until the attempt cap (#2678).
    const passed = (agoMs: number) =>
      decideRetry({
        failure: failure({
          rateLimits: rateLimits({
            windows: [
              {
                providerKey: "primary",
                label: "Current session",
                status: "blocked",
                resetsAtMs: NOW_MS - agoMs,
              },
            ],
          }),
        }),
        maximumWaitMs: null,
        now: NOW_MS,
        random: 0,
      });
    expect(passed(60_000)).toEqual({
      kind: "retry",
      sendAt: NOW_MS + RESET_BUFFER_MS,
      reason: "Rate limited",
    });
    expect(passed(RESET_GRACE_MS)).toEqual({
      kind: "decline",
      reason: "reset-passed",
    });
  });

  it("waits for the latest blocked window, not the first to open", () => {
    const weekly = RESET_AT_MS + 48 * 60 * 60 * 1_000;
    const decision = decideRetry({
      failure: failure({
        rateLimits: rateLimits({
          windows: [
            {
              providerKey: "session",
              label: "Session",
              status: "blocked",
              resetsAtMs: RESET_AT_MS,
            },
            {
              providerKey: "weekly",
              label: "Weekly",
              status: "blocked",
              resetsAtMs: weekly,
            },
          ],
        }),
      }),
      maximumWaitMs: null,
      now: NOW_MS,
      random: 0,
    });
    expect(decision).toEqual({
      kind: "retry",
      sendAt: weekly + RESET_BUFFER_MS,
      reason: "Rate limited",
    });
  });

  it("declines a reset beyond the configured maximum wait", () => {
    expect(
      decideRetry({
        failure: failure(),
        maximumWaitMs: 60 * 60 * 1_000,
        now: NOW_MS,
        random: 0,
      }),
    ).toEqual({ kind: "decline", reason: "beyond-maximum-wait" });
    // The same window is fine once the limit is raised past it.
    expect(
      decideRetry({
        failure: failure(),
        maximumWaitMs: 24 * 60 * 60 * 1_000,
        now: NOW_MS,
        random: 0,
      }).kind,
    ).toBe("retry");
  });

  it("retries overloads with exponential backoff and bounded jitter", () => {
    const overloaded = overloadedFailure();
    expect(
      decideRetry({
        failure: overloaded,
        maximumWaitMs: null,
        now: NOW_MS,
        random: 0,
      }),
    ).toEqual({
      kind: "retry",
      sendAt: NOW_MS + OVERLOAD_RETRY_BASE_MS,
      reason: "Provider overloaded",
    });
    const fourthAttempt = decideRetry({
      failure: { ...overloaded, attemptNumber: 4 },
      maximumWaitMs: null,
      now: NOW_MS,
      random: 0.999_999,
    });
    expect(fourthAttempt.kind).toBe("retry");
    if (fourthAttempt.kind !== "retry") return;
    const fourthDelay = OVERLOAD_RETRY_BASE_MS * 2 ** 3;
    expect(fourthAttempt.sendAt).toBeGreaterThan(NOW_MS + fourthDelay);
    expect(fourthAttempt.sendAt).toBeLessThan(NOW_MS + fourthDelay * 2);
  });

  it("declines failures that are not retryable, and limits that do not reset", () => {
    expect(
      decideRetry({
        failure: failure({
          errorInfo: {
            category: "internal",
            providerCode: null,
            httpStatusCode: 500,
          },
        }),
        maximumWaitMs: null,
        now: NOW_MS,
        random: 0,
      }),
    ).toEqual({ kind: "decline", reason: "not-retryable" });
    expect(
      decideRetry({
        failure: failure({ rateLimits: null }),
        maximumWaitMs: null,
        now: NOW_MS,
        random: 0,
      }),
    ).toEqual({ kind: "decline", reason: "no-rate-limit-state" });
    // Credits do not come back on a clock, so waiting is not a fix.
    expect(
      decideRetry({
        failure: failure({ rateLimits: rateLimits({ kind: "credits" }) }),
        maximumWaitMs: null,
        now: NOW_MS,
        random: 0,
      }),
    ).toEqual({ kind: "decline", reason: "not-resettable" });
  });

  it("never resumes a turn that was running when the computer restarted", () => {
    expect(
      decideRetry({
        failure: overloadedFailure({
          interruptionReason: "host-daemon-restarted",
          turnStartedBeforeBoot: true,
        }),
        maximumWaitMs: null,
        now: NOW_MS,
        random: 0,
      }),
    ).toEqual({ kind: "decline", reason: "machine-restarted" });
    expect(
      decideRetry({
        failure: failure({ interruptionReason: "host-daemon-restarted" }),
        maximumWaitMs: null,
        now: NOW_MS,
        random: 0,
      }),
    ).toEqual({
      kind: "retry",
      sendAt: NOW_MS + 5_000,
      reason: "App restarted",
    });
  });

  it("gives up once a turn has been retried its maximum number of times", () => {
    expect(
      decideRetry({
        failure: failure({ attemptNumber: MAX_RETRY_ATTEMPTS }),
        maximumWaitMs: null,
        now: NOW_MS,
        random: 0,
      }),
    ).toEqual({ kind: "decline", reason: "attempts-exhausted" });
    expect(
      decideRetry({
        failure: failure({ attemptNumber: MAX_RETRY_ATTEMPTS - 1 }),
        maximumWaitMs: null,
        now: NOW_MS,
        random: 0,
      }).kind,
    ).toBe("retry");
    expect(
      decideRetry({
        failure: overloadedFailure({ attemptNumber: MAX_RETRY_ATTEMPTS }),
        maximumWaitMs: null,
        now: NOW_MS,
        random: 0,
      }),
    ).toEqual({ kind: "decline", reason: "attempts-exhausted" });
  });
});

describe("provider retry plugin", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("listens for one event and answers no hook", async () => {
    // The load-bearing half is the empty hook slot. This plugin must never
    // intercept a send: a remembered rate limit is a stale cache of provider
    // state, and refusing an attempt on it strands a user who fixed the limit
    // out of band.
    const host = createHost();
    await plugin(host.bb);

    expect(host.harness.registrations.settingsDescriptors).toEqual({
      maximumWait: {
        type: "select",
        label: "Maximum automatic wait",
        description:
          "Do not schedule a subscription-limit retry when its reset is farther away than this.",
        options: ["6 hours", "24 hours", "No limit"],
        default: "6 hours",
      },
    });
    expect(host.harness.registrations.threadEventHandlers["turn.failed"]).toBe(
      1,
    );
    expect(host.harness.registrations.hooks["message.dispatch"]).toBeNull();
    expect(
      host.harness.registrations.cli?.commands.map((command) => command.name),
    ).toEqual(["status", "cancel", "retry"]);
    await host.harness.dispose();
  });

  it("asks core to retry the failed turn at the reset window", async () => {
    const host = createHost();
    await plugin(host.bb);

    const { errors } = await host.harness.behavior.emitThreadEvent(
      "turn.failed",
      failure(),
    );

    expect(errors).toEqual([]);
    expect(host.retries).toHaveLength(1);
    const retry = host.retries[0];
    expect(retry?.threadId).toBe(THREAD_ID);
    // By reference: core re-submits the turn itself, so the id is the whole of
    // what this plugin has to say about WHAT to retry.
    expect(retry?.turnRequestId).toBe(REQUEST_ID);
    expect(retry?.sendAt).toBeGreaterThanOrEqual(RESET_AT_MS + RESET_BUFFER_MS);
    // Just the cause, no time: every surface renders the row's `sendAt`
    // itself, so a time here shows up twice on the card and in the queue list.
    expect(retry?.reason).toBe("Rate limited");
    await host.harness.dispose();
  });

  it("asks core to retry an overloaded turn after backoff", async () => {
    const host = createHost();
    await plugin(host.bb);

    const { errors } = await host.harness.behavior.emitThreadEvent(
      "turn.failed",
      overloadedFailure(),
    );

    expect(errors).toEqual([]);
    expect(host.retries).toHaveLength(1);
    expect(host.retries[0]).toMatchObject({
      threadId: THREAD_ID,
      turnRequestId: REQUEST_ID,
      reason: "Provider overloaded",
    });
    expect(host.retries[0]?.sendAt).toBeGreaterThanOrEqual(
      NOW_MS + OVERLOAD_RETRY_BASE_MS,
    );
    expect(host.retries[0]?.sendAt).toBeLessThan(
      NOW_MS + OVERLOAD_RETRY_BASE_MS * 2,
    );
    await host.harness.dispose();
  });

  it("leaves ordinary failures alone", async () => {
    const host = createHost();
    await plugin(host.bb);

    await host.harness.behavior.emitThreadEvent(
      "turn.failed",
      failure({
        errorInfo: {
          category: "internal",
          providerCode: null,
          httpStatusCode: 500,
        },
      }),
    );

    expect(host.retries).toEqual([]);
    await host.harness.dispose();
  });

  it("re-reads the maximum wait when the setting changes", async () => {
    // The listener closes over a cached number, so the `onChange` wiring is the
    // only thing that stops a raised limit from being ignored until restart.
    const host = createHost();
    await plugin(host.bb);
    const beyondSixHours = failure({
      rateLimits: rateLimits({
        windows: [
          {
            providerKey: "primary",
            label: "Weekly",
            status: "blocked",
            resetsAtMs: NOW_MS + 7 * 60 * 60 * 1_000,
          },
        ],
      }),
    });

    await host.harness.behavior.emitThreadEvent("turn.failed", beyondSixHours);
    expect(host.retries).toEqual([]);

    await host.harness.setSettings({ maximumWait: "No limit" });
    await host.harness.behavior.emitThreadEvent("turn.failed", beyondSixHours);
    expect(host.retries).toHaveLength(1);
    await host.harness.dispose();
  });

  it("reports pending retries from the queue rather than private state", async () => {
    // A failed row is skipped by core's due sweep, so status must say why it
    // is still listed past its time rather than "retrying" a past instant.
    const host = createHost([
      queuedRetry(),
      queuedRetry({ id: "queued_2", sendAt: NOW_MS, failureReason: "offline" }),
    ]);
    await plugin(host.bb);

    const status = await host.harness.runCli(["status", THREAD_ID, "--json"]);
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout ?? "")).toEqual({
      retries: [
        {
          id: "queued_1",
          threadId: THREAD_ID,
          sendAt: RESET_AT_MS + RESET_BUFFER_MS,
          failureReason: null,
        },
        {
          id: "queued_2",
          threadId: THREAD_ID,
          sendAt: NOW_MS,
          failureReason: "offline",
        },
      ],
    });
    const text = await host.harness.runCli(["status", THREAD_ID]);
    // The hint names the failed row itself: `provider-retry retry` would pick
    // the thread's first retry, which is queued_1 here.
    expect(text.stdout).toBe(
      `${THREAD_ID}\tqueued_1\tretrying ${new Date(RESET_AT_MS + RESET_BUFFER_MS).toISOString()}\n` +
        `${THREAD_ID}\tqueued_2\tfailed, \`room-cli thread queue send ${THREAD_ID} queued_2\` sends it again: offline\n`,
    );
    // Scoped to the thread the user asked about; a retry is identified by its
    // payload, not by a wait this plugin owns.
    expect(
      host.harness.inspection.sdk.callsTo("threads.queue.list")[0]?.[0],
    ).toEqual({ threadId: THREAD_ID });
    await host.harness.dispose();
  });

  it("cancels by deleting the queued row and retries by sending it now", async () => {
    // Both are the affordances the user already has on the queued card, rather
    // than a second mechanism this plugin owns.
    const host = createHost([queuedRetry()]);
    await plugin(host.bb);

    const retried = await host.harness.runCli(["retry", THREAD_ID]);
    expect(retried.exitCode).toBe(0);
    expect(host.sent).toEqual([
      { threadId: THREAD_ID, queuedMessageId: "queued_1", mode: "auto" },
    ]);

    const cancelled = await host.harness.runCli(["cancel", THREAD_ID]);
    expect(cancelled.exitCode).toBe(0);
    expect(host.deleted).toEqual([
      { threadId: THREAD_ID, queuedMessageId: "queued_1" },
    ]);
    await host.harness.dispose();
  });

  it("cancels every retry of the thread and keeps its other queued messages (#3447)", async () => {
    // Core requeues a user's follow-up as a retry of it when the computer
    // never confirmed it or refused it for a running turn: still the user's.
    // A requeued retry (attempt 3) is still a retry.
    const requeued = (id: string, reason: string, attempt: number) =>
      queuedRetry({
        id,
        payload: { kind: "retry", retryOfTurnRequestId: id, attempt, reason },
      });
    const host = createHost([
      queuedRetry(),
      makeQueueEntry({ id: "queued_user", threadId: THREAD_ID }),
      requeued("queued_unconfirmed", "Computer disconnected", 2),
      requeued("queued_refused", "Another turn was running", 2),
      queuedRetry({ id: "queued_2" }),
      requeued("queued_retry_refused", "Another turn was running", 3),
    ]);
    await plugin(host.bb);

    const cancelled = await host.harness.runCli(["cancel", THREAD_ID]);
    expect(cancelled).toMatchObject({
      exitCode: 0,
      stdout: `Cancelled 3 provider retries for ${THREAD_ID}.\n`,
    });
    expect(host.deleted.map((row) => row.queuedMessageId)).toEqual([
      "queued_1",
      "queued_2",
      "queued_retry_refused",
    ]);
    await host.harness.dispose();
  });

  it("says a retry may still run instead of claiming it cancelled (#3447)", async () => {
    // queued_1 is sent between the list and its delete, and queued_3 is
    // scheduled while the cancel runs; a drain is sending another row.
    const queued = [queuedRetry(), queuedRetry({ id: "queued_2" })];
    const host = createHost(queued);
    host.harness.sdk.stub("threads.queuedMessages.delete", async (args) => {
      const { queuedMessageId } = args as QueuedMessageTarget;
      if (queuedMessageId === "queued_1") {
        throw Object.assign(new Error("gone"), { status: 404 });
      }
      queued.splice(0, 2, queuedRetry({ id: "queued_3" }));
      return { ok: true };
    });
    host.harness.sdk.stub("threads.get", async () => ({
      dispatchingMessageCount: 1,
    }));
    await plugin(host.bb);

    const cancelled = await host.harness.runCli([
      "cancel",
      THREAD_ID,
      "--json",
    ]);
    expect(cancelled.exitCode).toBe(1);
    expect(JSON.parse(cancelled.stdout ?? "")).toEqual({
      ok: false,
      threadId: THREAD_ID,
      cancelled: ["queued_2"],
      missed: ["queued_1"],
      remaining: ["queued_3"],
      dispatching: 1,
    });

    // The drain claimed the only retry before the cancel listed the queue.
    queued.splice(0);
    const claimed = await host.harness.runCli(["cancel", THREAD_ID]);
    expect(claimed.exitCode).toBe(1);
    expect(claimed.stderr).toContain(
      `Cloudroom is sending a queued message to ${THREAD_ID} right now, which may be a retry.`,
    );
    await host.harness.dispose();
  });

  it("reports no pending retry when no row is queued", async () => {
    const host = createHost();
    await plugin(host.bb);

    const status = await host.harness.runCli(["status"]);
    expect(status.stdout).toBe("No provider retries are pending.\n");
    const cancelled = await host.harness.runCli(["cancel", THREAD_ID]);
    expect(cancelled.exitCode).toBe(1);
    expect(host.deleted).toEqual([]);
    await host.harness.dispose();
  });

  it("ignores Cloud plan-limit failures handled by Core's own resume loop", async () => {
    const host = createHost();
    await plugin(host.bb);

    await host.harness.behavior.emitThreadEvent("turn.failed", {
      threadId: THREAD_ID,
      requestId: "cloud-plan-limit",
      turnId: null,
      errorInfo: {
        category: "rate-limit",
        providerCode: "cloud_plan_limit",
        httpStatusCode: null,
      },
      inputAccepted: false,
      rateLimits: rateLimits(),
      attemptNumber: 1,
      interruptionReason: null,
      turnStartedBeforeBoot: false,
    });

    expect(host.retries).toEqual([]);
    await host.harness.dispose();
  });

  it("declines blocked windows with null reset instead of reading unblocked windows", () => {
    expect(
      decideRetry({
        failure: failure({
          rateLimits: rateLimits({
            windows: [
              {
                providerKey: "session",
                label: "Session",
                status: "blocked",
                resetsAtMs: null,
              },
              {
                providerKey: "weekly",
                label: "Weekly",
                status: "allowed",
                resetsAtMs: RESET_AT_MS,
              },
            ],
          }),
        }),
        maximumWaitMs: null,
        now: NOW_MS,
        random: 0,
      }),
    ).toEqual({ kind: "decline", reason: "not-resettable" });
    expect(
      decideRetry({
        failure: failure({ rateLimits: rateLimits({ status: "allowed" }) }),
        maximumWaitMs: null,
        now: NOW_MS,
        random: 0,
      }),
    ).toEqual({ kind: "decline", reason: "no-rate-limit-state" });
  });

  it("rejects missing or empty thread ids before calling delete or send", async () => {
    const host = createHost([queuedRetry()]);
    await plugin(host.bb);

    const missing = await host.harness.runCli(["cancel"]);
    expect(missing.exitCode).toBe(2);
    expect(missing.stderr).toContain(
      "room-cli provider-retry cancel <thread-id>",
    );

    // An explicit empty thread id or blank context must fail rather than widen scope or fall back.
    const emptyCancel = await host.harness.runCli(["cancel", "   "], {
      threadId: THREAD_ID,
    });
    expect(emptyCancel.exitCode).toBe(2);
    const emptyRetry = await host.harness.runCli(["retry", ""], {
      threadId: THREAD_ID,
    });
    expect(emptyRetry.exitCode).toBe(2);
    const emptyStatus = await host.harness.runCli(["status", ""], {
      threadId: THREAD_ID,
    });
    expect(emptyStatus.exitCode).toBe(2);
    const blankContextStatus = await host.harness.runCli(["status", "--json"], {
      threadId: "   ",
    });
    expect(blankContextStatus.exitCode).toBe(2);
    const unknownFlag = await host.harness.runCli(
      ["cancel", "--thread-id=other"],
      { threadId: THREAD_ID },
    );
    expect(unknownFlag.exitCode).toBe(2);
    const extraPositional = await host.harness.runCli([
      "cancel",
      THREAD_ID,
      "extra",
    ]);
    expect(extraPositional.exitCode).toBe(2);
    expect(host.deleted).toEqual([]);
    expect(host.sent).toEqual([]);
    expect(
      host.harness.inspection.sdk.callsTo("threads.queue.list"),
    ).toHaveLength(0);

    // Padded IDs stay literal and never silently act on a trimmed thread id.
    const paddedCancel = await host.harness.runCli([
      "cancel",
      ` ${THREAD_ID} `,
    ]);
    expect(paddedCancel.exitCode).toBe(1);
    expect(host.deleted).toEqual([]);

    const unknown = await host.harness.runCli(["unknown"]);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stderr).toContain("Usage: room-cli provider-retry");
    await host.harness.dispose();
  });

  it("uses context threadId, skips invalid/non-retry rows, and handles out-of-range timestamps", async () => {
    const nonRetry = makeQueueEntry({
      id: "queued_msg",
      threadId: THREAD_ID,
      sendAt: null,
    });
    const blankIdRetry = queuedRetry({ id: "   ", sendAt: 1e16 });
    const pendingRetry = queuedRetry({ id: "queued_pending", sendAt: null });
    const otherThreadRetry = queuedRetry({
      id: "queued_other",
      threadId: "thread-other",
    });
    const host = createHost([
      nonRetry,
      otherThreadRetry,
      blankIdRetry,
      pendingRetry,
    ]);
    await plugin(host.bb);

    const status = await host.harness.runCli(["status"], {
      threadId: THREAD_ID,
    });
    expect(status.exitCode).toBe(0);
    expect(status.stdout).toBe(
      `${THREAD_ID}\t   \tpending\n${THREAD_ID}\tqueued_pending\tpending\n`,
    );

    const cancelJson = await host.harness.runCli(["cancel", "--json"], {
      threadId: THREAD_ID,
    });
    expect(cancelJson.exitCode).toBe(0);
    expect(JSON.parse(cancelJson.stdout ?? "")).toEqual({
      ok: true,
      threadId: THREAD_ID,
      cancelled: ["queued_pending"],
      missed: [],
      remaining: [],
      dispatching: 0,
    });
    expect(host.deleted).toEqual([
      { threadId: THREAD_ID, queuedMessageId: "queued_pending" },
    ]);

    const missJson = await host.harness.runCli([
      "retry",
      "thread-missing",
      "--json",
    ]);
    expect(missJson.exitCode).toBe(1);
    expect(JSON.parse(missJson.stdout ?? "")).toEqual({
      ok: false,
      threadId: "thread-missing",
    });
    await host.harness.dispose();
  });

  it("handles loopFallback RPC reads and updates and swallows retry SDK errors", async () => {
    const automationsCalls: unknown[] = [];
    const saved: {
      fallback: boolean;
      agents: { provider: string; model: string; reasoning?: string }[];
      refusal_fallback: "off" | "uncensored" | "gemini";
    } = {
      fallback: true,
      agents: [{ provider: "acp-antigravity", model: "gemini-4-neon", reasoning: "high" }],
      refusal_fallback: "off",
    };
    const host = createFakePluginHost({
      pluginId: PLUGIN_ID,
      sdk: {
        threads: {
          retry: async () => {
            throw new Error("already queued");
          },
        },
        cloudroom: {
          automations: async (args: {
            action: string;
            fallback?: boolean;
            agents?: { harness: string; model: string; reasoning?: string }[];
            refusal_fallback?: "off" | "uncensored" | "gemini";
          }) => {
            automationsCalls.push(args);
            if (args.fallback !== undefined) saved.fallback = args.fallback;
            if (args.agents) saved.agents = args.agents.map(({ harness, ...agent }) => ({ provider: harness, ...agent }));
            if (args.refusal_fallback !== undefined) saved.refusal_fallback = args.refusal_fallback;
            return saved;
          },
        },
      },
    });
    await plugin(host.bb);

    const neon = { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high" };
    const astra = { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high" };
    expect(await host.harness.callRpc("loopFallback", {})).toEqual({ fallback: true, agents: [neon], refusalFallback: "off" });
    expect(await host.harness.callRpc("loopFallback", { fallback: false })).toEqual({ fallback: false, agents: [neon], refusalFallback: "off" });
    expect(await host.harness.callRpc("loopFallback", { agents: [{ ...astra, serviceTier: "fast" }, neon] })).toEqual({ fallback: false, agents: [astra, neon], refusalFallback: "off" });
    expect(await host.harness.callRpc("loopFallback", { refusalFallback: "uncensored" })).toEqual({ fallback: false, agents: [astra, neon], refusalFallback: "uncensored" });
    expect(automationsCalls).toEqual([
      { action: "settings" },
      { action: "settings", fallback: false },
      { action: "settings", agents: [{ harness: "codex", model: "gpt-6.3-astra", reasoning: "high" }, { harness: "acp-antigravity", model: "gemini-4-neon", reasoning: "high" }] },
      { action: "settings", refusal_fallback: "uncensored" },
    ]);

    const { errors } = await host.harness.behavior.emitThreadEvent(
      "turn.failed",
      failure(),
    );
    expect(errors).toEqual([]);
    await host.harness.dispose();
  });
});
