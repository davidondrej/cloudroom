import { and, eq } from "drizzle-orm";
import {
  events,
  listEvents,
  listQueuedThreadMessages,
  threads,
} from "@cloudroom/db";
import {
  turnRequestEventDataSchema,
  type SystemMessageKind,
  type SystemMessageSubject,
  type ThreadEventTurnStatus,
} from "@cloudroom/domain";
import { describe, expect, it } from "vitest";
import {
  reportQueuedCommandSuccess,
  waitForQueuedCommand,
} from "../helpers/commands.js";
import {
  queueChildThreadNeedsAttentionNotificationBestEffort,
  queueChildThreadStuckNotice,
  queueChildThreadTurnNotificationBestEffort,
} from "../../src/services/threads/child-thread-notifications.js";
import { handleThreadOwnershipChange } from "../../src/services/threads/thread-ownership.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
  seedThreadRuntimeState,
} from "../helpers/seed.js";
import { createTestAppHarness, withTestHarness } from "../helpers/test-app.js";

type TestHarness = Awaited<ReturnType<typeof createTestAppHarness>>;

interface ParentFixture {
  hostId: string;
  parentThreadId: string;
  projectId: string;
}

function seedParentFixture(
  harness: TestHarness,
  hostId: string,
): ParentFixture {
  const { host } = seedHostSession(harness.deps, { id: hostId });
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
    path: `/tmp/${hostId}-environment`,
  });
  const parent = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
    title: "Manager",
  });
  seedThreadRuntimeState(harness.deps, {
    threadId: parent.id,
    environmentId: environment.id,
    providerThreadId: `provider-${hostId}`,
    inputText: "Manage things",
    model: "fake-model",
  });
  return {
    hostId: host.id,
    parentThreadId: parent.id,
    projectId: project.id,
  };
}

interface StampedSystemMessage {
  systemMessageKind: SystemMessageKind;
  systemMessageSubject: SystemMessageSubject | null;
}

async function waitForStampedSystemMessage(
  harness: TestHarness,
  parentThreadId: string,
  timeoutMs = 4_000,
): Promise<StampedSystemMessage> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = harness.db
      .select()
      .from(events)
      .where(
        and(
          eq(events.threadId, parentThreadId),
          eq(events.type, "client/turn/requested"),
        ),
      )
      .orderBy(events.sequence)
      .all();
    for (const row of rows) {
      const data = turnRequestEventDataSchema.parse(JSON.parse(row.data));
      if (data.initiator === "system") {
        return {
          systemMessageKind: data.systemMessageKind ?? "unlabeled",
          systemMessageSubject: data.systemMessageSubject ?? null,
        };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Timed out waiting for a stamped system message");
}

describe("Family B emit-site discriminator stamping", () => {
  const childTurnStatuses: ReadonlyArray<{
    turnStatus: ThreadEventTurnStatus;
    expectedKind: SystemMessageKind;
  }> = [
    { turnStatus: "completed", expectedKind: "child-completed" },
    { turnStatus: "failed", expectedKind: "child-failed" },
    { turnStatus: "interrupted", expectedKind: "child-interrupted" },
  ];

  for (const { turnStatus, expectedKind } of childTurnStatuses) {
    it(`stamps a single ${turnStatus} child outcome as ${expectedKind}`, async () => {
      await withTestHarness(async (harness) => {
        const fixture = seedParentFixture(harness, `host-child-${turnStatus}`);
        const child = seedThread(harness.deps, {
          projectId: fixture.projectId,
          title: "Worker child",
          parentThreadId: fixture.parentThreadId,
        });

        await queueChildThreadTurnNotificationBestEffort(harness.deps, {
          childThread: child,
          parentThreadId: fixture.parentThreadId,
          turnStatus,
        });

        const stamped = await waitForStampedSystemMessage(
          harness,
          fixture.parentThreadId,
        );
        expect(stamped.systemMessageKind).toBe(expectedKind);
        expect(stamped.systemMessageSubject).toEqual({
          kind: "thread",
          threadId: child.id,
          threadName: "Worker child",
        });
      });
    });
  }

  it("stamps a multi-child batch as child-outcome-batch with a count subject", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedParentFixture(harness, "host-child-batch");
      const childA = seedThread(harness.deps, {
        projectId: fixture.projectId,
        title: "Worker A",
        parentThreadId: fixture.parentThreadId,
      });
      const childB = seedThread(harness.deps, {
        projectId: fixture.projectId,
        title: "Worker B",
        parentThreadId: fixture.parentThreadId,
      });

      await queueChildThreadTurnNotificationBestEffort(harness.deps, {
        childThread: childA,
        parentThreadId: fixture.parentThreadId,
        turnStatus: "completed",
      });
      await queueChildThreadTurnNotificationBestEffort(harness.deps, {
        childThread: childB,
        parentThreadId: fixture.parentThreadId,
        turnStatus: "interrupted",
      });

      const stamped = await waitForStampedSystemMessage(
        harness,
        fixture.parentThreadId,
      );
      expect(stamped.systemMessageKind).toBe("child-outcome-batch");
      expect(stamped.systemMessageSubject).toEqual({
        kind: "thread-batch",
        count: 2,
      });
    });
  });

  it("stamps a needs-attention notification as child-needs-attention", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedParentFixture(harness, "host-child-attention");
      const child = seedThread(harness.deps, {
        projectId: fixture.projectId,
        title: "Blocked child",
        parentThreadId: fixture.parentThreadId,
      });

      await queueChildThreadNeedsAttentionNotificationBestEffort(harness.deps, {
        childThread: child,
        interactionId: "pint_test",
        parentThreadId: fixture.parentThreadId,
        blockerSummary: null,
      });

      const stamped = await waitForStampedSystemMessage(
        harness,
        fixture.parentThreadId,
      );
      expect(stamped.systemMessageKind).toBe("child-needs-attention");
      expect(stamped.systemMessageSubject).toEqual({
        kind: "thread",
        threadId: child.id,
        threadName: "Blocked child",
      });
    });
  });

  it("stamps ownership assignment as ownership-assigned naming the child", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedParentFixture(harness, "host-ownership-assign");
      const child = seedThread(harness.deps, {
        projectId: fixture.projectId,
        title: "Assigned child",
        parentThreadId: fixture.parentThreadId,
      });
      // An archived child's move tells its parent nothing (#2639).
      const archived = seedThread(harness.deps, {
        projectId: fixture.projectId,
        parentThreadId: fixture.parentThreadId,
      });
      await handleThreadOwnershipChange(harness.deps, {
        previousThread: { ...archived, parentThreadId: null },
        updatedThread: { ...archived, archivedAt: 1 },
      });

      await handleThreadOwnershipChange(harness.deps, {
        previousThread: { ...child, parentThreadId: null },
        updatedThread: { ...child, parentThreadId: fixture.parentThreadId },
      });

      const stamped = await waitForStampedSystemMessage(
        harness,
        fixture.parentThreadId,
      );
      expect(stamped.systemMessageKind).toBe("ownership-assigned");
      expect(stamped.systemMessageSubject).toEqual({
        kind: "thread",
        threadId: child.id,
        threadName: "Assigned child",
      });
    });
  });

  it("stamps ownership removal as ownership-removed naming the child", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedParentFixture(harness, "host-ownership-remove");
      const child = seedThread(harness.deps, {
        projectId: fixture.projectId,
        title: "Released child",
        parentThreadId: null,
      });

      await handleThreadOwnershipChange(harness.deps, {
        previousThread: { ...child, parentThreadId: fixture.parentThreadId },
        updatedThread: { ...child, parentThreadId: null },
      });

      const stamped = await waitForStampedSystemMessage(
        harness,
        fixture.parentThreadId,
      );
      expect(stamped.systemMessageKind).toBe("ownership-removed");
      expect(stamped.systemMessageSubject).toEqual({
        kind: "thread",
        threadId: child.id,
        threadName: "Released child",
      });
    });
  });

  // ADR 20261128-121637.
  it("tells a parent once about its stuck children, leaving out one that moved on", async () => {
    await withTestHarness(async (harness) => {
      const fixture = seedParentFixture(harness, "host-stuck-children");
      const child = (title: string, status: "active" | "idle" | "pending") =>
        seedThread(harness.deps, {
          projectId: fixture.projectId,
          parentThreadId: fixture.parentThreadId,
          status,
          title,
        });
      const silent = [child("Silent A", "active"), child("Silent B", "active")];
      const finished = child("Finished", "idle");
      const moved = child("Moved", "active");
      const unstarted = child("Unstarted", "pending");
      // Only children the queued notice names hear back that it is queued (#3574).
      const queued = new Set<string>();
      for (const { id } of [...silent, finished, moved]) {
        queueChildThreadStuckNotice(
          harness.deps,
          {
            childThreadId: id,
            kind: "silent",
            // A failed save skips no other child's.
            queued: () => {
              queued.add(id);
              if (id === silent[0]!.id) throw new Error("write failed");
            },
          },
          0,
        );
      }
      queueChildThreadStuckNotice(
        harness.deps,
        {
          childThreadId: unstarted.id,
          kind: "not-started",
          reason: "You used this month's 10 Cloud threads.",
          queued: () => queued.add(unstarted.id),
        },
        0,
      );
      // It moves to another parent before the notice goes out.
      harness.db
        .update(threads)
        .set({ parentThreadId: silent[0]!.id })
        .where(eq(threads.id, moved.id))
        .run();
      const told = () =>
        [
          ...listEvents(harness.db, {
            threadId: fixture.parentThreadId,
          }).filter((row) => row.type === "client/turn/requested"),
          ...listQueuedThreadMessages(harness.db, fixture.parentThreadId),
        ]
          .map((row) => JSON.stringify(row))
          .filter((text) => text.includes("[system]"));
      await expect.poll(told, { timeout: 4_000 }).toHaveLength(2);
      const [batch, single] = [
        told().find((text) => text.includes(silent[0]!.id)),
        told().find((text) => text.includes(unstarted.id)),
      ];
      expect(batch).toContain(silent[1]!.id);
      expect(batch).toContain(
        "has sent nothing for 10 minutes and may be stuck",
      );
      expect(batch).not.toContain(finished.id);
      expect(batch).not.toContain(moved.id);
      expect(single).toContain(
        "has not started after 10 minutes: You used this month's 10 Cloud threads.",
      );
      expect(single).toContain("don't spawn a duplicate");
      // Sent is not yet delivered: nothing runs until the host accepts each one.
      expect([...queued]).toEqual([]);
      for (let notice = 0; notice < 2; notice += 1) {
        const submit = await waitForQueuedCommand(
          harness,
          ({ command }) =>
            command.type === "turn.submit" &&
            command.threadId === fixture.parentThreadId,
        );
        await reportQueuedCommandSuccess(harness, submit, {
          appliedAs: notice === 0 ? "new-turn" : "steer",
        });
      }
      await expect
        .poll(() => [...queued].sort())
        .toEqual([silent[0]!.id, silent[1]!.id, unstarted.id].sort());
    });
  });
});
