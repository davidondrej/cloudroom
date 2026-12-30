import {
  getThread,
  hostDaemonSessions,
  listQueuedThreadMessages,
  threads,
} from "@cloudroom/db";
import { eq } from "drizzle-orm";
import type { PromptInput } from "@cloudroom/domain";
import type { SendMessageRequest } from "@cloudroom/server-contract";
import { afterEach, expect, it, vi } from "vitest";
import { ApiError } from "../../src/errors.js";
import { applyLoggedThreadLifecycleEvent } from "../../src/services/threads/lifecycle-outcome.js";
import {
  AUTOMATION_RUN_HEADER,
  MAX_TRACKED_REPEAT_SCOPES,
  REPEATED_MESSAGE_COOLDOWN_MS as COOLDOWN,
  REPEATED_MESSAGE_LIMIT as LIMIT,
  REPEATED_MESSAGE_WINDOW_MS as WINDOW,
  reserveRepeatedMessageSend,
} from "../../src/services/threads/repeated-message-guard.js";
import { acceptThreadSendRequest } from "../../src/services/threads/thread-send-request.js";
import { textInput } from "../helpers/prompt-input.js";
import * as seed from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

// Repeat rate limit (#264), driven through the real `tell` send path.
type H = TestAppHarness;
type Extra = Partial<SendMessageRequest>;
const TEXT = "keep going";
const P = "provider-repeat";

function seedIdleThread(h: H): string {
  const environment = { path: "/tmp/repeat", status: "ready" as const };
  const { thread } = seed.seedThreadFixture(h, { environment });
  const { environmentId, id: threadId } = thread;
  const runtime = { environmentId: environmentId!, providerThreadId: P };
  seed.seedThreadRuntimeState(h.deps, { ...runtime, threadId });
  return threadId;
}

const thread = (h: H, id: string) => getThread(h.db, id)!;
const cards = (h: H, id: string) => listQueuedThreadMessages(h.db, id);

function send(h: H, id: string, extra: Extra = {}, automationRunId?: string) {
  const base = { input: textInput(TEXT), mode: "queue-if-active" as const };
  return acceptThreadSendRequest(h.deps, {
    automationRunId,
    payload: { ...base, ...extra },
    thread: thread(h, id),
  });
}

function finish(h: H, id: string) {
  applyLoggedThreadLifecycleEvent(h.deps, {
    event: { type: "run.succeeded" },
    threadId: id,
  });
}

async function tell(
  h: H,
  id: string,
  n = 1,
  extra: Extra = {},
  automationRunId?: string,
) {
  for (let i = 0; i < n; i += 1) {
    const res = await send(h, id, extra, automationRunId);
    expect(res.delivery).toBe("sent");
    if (thread(h, id).status === "active") finish(h, id);
  }
}

function keepDaemonAlive(h: H, now: number) {
  h.db
    .update(hostDaemonSessions)
    .set({ leaseExpiresAt: now + 30_000 })
    .run();
}

afterEach(() => vi.restoreAllMocks());

it("returns 429 after the limit without parking queue cards, and auto-heals after quiet cooldown", async () => {
  await withTestHarness(async (h) => {
    const id = seedIdleThread(h);
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);

    await tell(h, id, LIMIT);

    await expect(send(h, id)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ApiError &&
        err.status === 429 &&
        err.body.code === "repeated_message_limited",
    );
    expect(thread(h, id).status).toBe("idle");
    expect(cards(h, id)).toEqual([]);

    // Hammering during cooldown refreshes it instead of leaking extra turns.
    now += COOLDOWN - 5_000;
    keepDaemonAlive(h, now);
    await expect(send(h, id)).rejects.toMatchObject({ status: 429 });

    now += COOLDOWN - 5_000;
    keepDaemonAlive(h, now);
    await expect(send(h, id)).rejects.toMatchObject({ status: 429 });

    // Going quiet for the full cooldown auto-heals with no manual cleanup.
    now += COOLDOWN;
    keepDaemonAlive(h, now);
    await tell(h, id, 1);
  });
});

it("blocks concurrent bursts at ingress without filling the queue", async () => {
  await withTestHarness(async (h) => {
    const id = seedIdleThread(h);
    const results = await Promise.allSettled(
      Array.from({ length: LIMIT + 5 }, () => send(h, id)),
    );
    const ok = results.filter((r) => r.status === "fulfilled");
    const blocked = results.filter(
      (r) =>
        r.status === "rejected" &&
        r.reason instanceof ApiError &&
        r.reason.status === 429,
    );
    expect(ok).toHaveLength(LIMIT);
    expect(blocked).toHaveLength(5);
    expect(cards(h, id)).toHaveLength(LIMIT - 1);
  });
});

it("allows 1-minute monitors and identical text with different attachments", async () => {
  await withTestHarness(async (h) => {
    const id = seedIdleThread(h);
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);

    // 1 message per minute never exceeds 7 in 5 minutes.
    for (let i = 0; i < LIMIT + 2; i += 1) {
      await tell(h, id, 1);
      now += 60_000;
      keepDaemonAlive(h, now);
    }

    // Same text with different attachments is not treated as identical spam.
    for (let i = 0; i < LIMIT + 1; i += 1) {
      await tell(h, id, 1, {
        input: [
          ...textInput("analyze"),
          { type: "localFile", path: `/tmp/${i}.png` } as PromptInput,
        ],
      });
    }
  });
});

it("resets on a different message or composer input, and never limits composer sends", async () => {
  await withTestHarness(async (h) => {
    const id = seedIdleThread(h);

    await tell(h, id, LIMIT);
    await expect(send(h, id)).rejects.toMatchObject({ status: 429 });
    await tell(h, id, 1, { input: textInput("something else") });
    await tell(h, id, 1);

    await tell(h, id, LIMIT - 1);
    await expect(send(h, id)).rejects.toMatchObject({ status: 429 });
    const typed = { fromComposer: true as const };
    await tell(h, id, LIMIT + 1, typed);
    await tell(h, id, 1);
  });
});

it("exempts agent loops, cloud loops, and distinct script loop runs, while still stopping a tight loop inside one script run", async () => {
  await withTestHarness(async (h) => {
    const id = seedIdleThread(h);

    await tell(h, id, LIMIT + 2, {
      input: textInput("[room-cli automation due:a1] Check CI"),
    });
    await tell(h, id, LIMIT + 2, {
      input: textInput('[Cloudroom automation "Watch" due: c1]\n\nCheck prod'),
    });

    // Scheduled script loop ticks each carry their own ROOM_AUTOMATION_RUN_ID.
    for (let i = 0; i < LIMIT + 4; i += 1) {
      await tell(h, id, 1, {}, `arun_${i}`);
    }

    // A buggy loop inside a single script run shares one run ID and still trips.
    await tell(h, id, LIMIT, {}, "arun_buggy");
    await expect(send(h, id, {}, "arun_buggy")).rejects.toMatchObject({
      status: 429,
    });

    // HTTP route forwards x-cloudroom-automation-run-id cleanly.
    const res = await h.app.request(`/api/v1/threads/${id}/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [AUTOMATION_RUN_HEADER]: "arun_buggy",
      },
      body: JSON.stringify({
        input: textInput(TEXT),
        mode: "queue-if-active",
      }),
    });
    expect(res.status).toBe(429);

    // Distinct run ID via HTTP route succeeds even while arun_buggy is limited.
    const okRes = await h.app.request(`/api/v1/threads/${id}/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [AUTOMATION_RUN_HEADER]: "arun_fresh",
      },
      body: JSON.stringify({
        input: textInput(TEXT),
        mode: "queue-if-active",
      }),
    });
    expect(okRes.status).toBe(200);
  });
});

it("rolls back failed sends and isolates senders from each other", async () => {
  await withTestHarness(async (h) => {
    const id = seedIdleThread(h);
    const senderA = seedIdleThread(h);
    const senderB = seedIdleThread(h);

    // A rejected dispatch (archived thread) rolls back and does not consume budget.
    h.db
      .update(threads)
      .set({ archivedAt: Date.now() })
      .where(eq(threads.id, id))
      .run();
    for (let i = 0; i < LIMIT + 2; i += 1) {
      await expect(send(h, id)).rejects.toThrow();
    }
    h.db
      .update(threads)
      .set({ archivedAt: null })
      .where(eq(threads.id, id))
      .run();
    await tell(h, id, LIMIT);

    // Sender A hitting its limit does not block sender B on the same thread.
    await tell(h, id, LIMIT, { senderThreadId: senderA });
    await expect(
      send(h, id, { senderThreadId: senderA }),
    ).rejects.toMatchObject({ status: 429 });
    await tell(h, id, 1, { senderThreadId: senderB });

    // Outside the window, old sends drop off naturally.
    let now = Date.now() + WINDOW + 1;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    keepDaemonAlive(h, now);
    await tell(h, id, 1, { senderThreadId: senderA });
  });
});

it("does not stick in cooldown after concurrent failures, failed composer sends, or replays", async () => {
  await withTestHarness(async (h) => {
    const id = seedIdleThread(h);

    // 8 concurrent rejected sends must not leave a phantom cooldown with 0 accepted sends.
    h.db
      .update(threads)
      .set({ archivedAt: Date.now() })
      .where(eq(threads.id, id))
      .run();
    await Promise.allSettled(
      Array.from({ length: LIMIT + 2 }, () => send(h, id)),
    );
    h.db
      .update(threads)
      .set({ archivedAt: null })
      .where(eq(threads.id, id))
      .run();
    await tell(h, id, LIMIT);
    await expect(send(h, id)).rejects.toMatchObject({ status: 429 });

    // A failed composer send (rejected inside dispatch) must not clear an active cooldown.
    h.db
      .update(threads)
      .set({ archivedAt: Date.now() })
      .where(eq(threads.id, id))
      .run();
    await expect(send(h, id, { fromComposer: true })).rejects.toThrow();
    h.db
      .update(threads)
      .set({ archivedAt: null })
      .where(eq(threads.id, id))
      .run();
    await expect(send(h, id)).rejects.toMatchObject({ status: 429 });

    // Replays of already-accepted Cloud messages (skipRepeatGuard) are never dropped.
    for (let i = 0; i < LIMIT + 2; i += 1) {
      const res = await acceptThreadSendRequest(h.deps, {
        payload: { input: textInput(TEXT), mode: "queue-if-active" },
        skipRepeatGuard: true,
        thread: thread(h, id),
      });
      expect(res.delivery).toBe("sent");
      if (thread(h, id).status === "active") finish(h, id);
    }

    // Active scope tracking stays strictly bounded under burst churn.
    const fakeDb = {};
    for (let i = 0; i < MAX_TRACKED_REPEAT_SCOPES + 50; i += 1) {
      reserveRepeatedMessageSend(fakeDb, {
        input: textInput("ping"),
        threadId: `thr_${i}`,
      });
    }
    // The earliest scope was evicted to respect MAX_TRACKED_REPEAT_SCOPES.
    for (let i = 0; i < LIMIT; i += 1) {
      reserveRepeatedMessageSend(fakeDb, {
        input: textInput("ping"),
        threadId: "thr_0",
      });
    }
    expect(() =>
      reserveRepeatedMessageSend(fakeDb, {
        input: textInput("ping"),
        threadId: "thr_0",
      }),
    ).toThrow(ApiError);
  });
});
