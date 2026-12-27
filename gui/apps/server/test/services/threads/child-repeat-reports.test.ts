import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createQueuedThreadMessage, threads } from "@cloudroom/db";
import { threadScope, turnScope, type QueuedMessageSystemNotice } from "@cloudroom/domain";
import {
  isRepeatedChildReport,
  isStaleChildReport,
  rememberChildReport,
  type ChildTurnReport,
} from "../../../src/services/threads/child-thread-notifications.js";
import { textInput } from "../../helpers/prompt-input.js";
import { seedHostSession, seedProjectWithSource, seedStoredEvent, seedThread } from "../../helpers/seed.js";
import { withTestHarness } from "../../helpers/test-app.js";

// #1395: a child's reply that repeats the one its parent last got is not reported again.
describe("repeated child reports", () => {
  it("drops only a repeat of what the parent last got", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-1395" });
      const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
      const parent = seedThread(harness.deps, { projectId: project.id, title: "Parent" });
      const child = seedThread(harness.deps, { projectId: project.id, title: "Child", parentThreadId: parent.id });
      const db = harness.deps.db;
      let seq = 100;
      let turns = 0;
      const event = (type: "turn/started" | "client/turn/requested", data: Record<string, unknown>, turnId?: string) =>
        seedStoredEvent(harness.deps, {
          createdAt: Date.now(), threadId: child.id, sequence: ++seq, type, data,
          scope: turnId ? turnScope(turnId) : threadScope(),
        });
      // A turn ends with `reply`: returns whether its parent would hear of it, and records it if so.
      const turn = (reply: string | null, extra: Partial<ChildTurnReport> = {}) => {
        const turnId = `t${++turns}`;
        event("turn/started", {}, turnId);
        const report = { childThreadId: child.id, parentThreadId: parent.id, reply, turnId, turnStatus: "completed", local: true, ...extra };
        if (isRepeatedChildReport(db, report)) return false;
        rememberChildReport(db, report);
        return true;
      };
      const message = (senderThreadId: string | null) => event("client/turn/requested", { senderThreadId });

      expect(turn("No change.")).toBe(true);
      expect(turn(" No   change.\n")).toBe(false);
      message(null); // the user's or a loop's message
      expect(turn("No change.")).toBe(false);
      message(parent.id);
      expect(turn("No change.")).toBe(true);
      expect(turn("Shipped.")).toBe(true);
      expect(turn("Shipped.", { waiting: true })).toBe(true); // work still runs
      expect(turn("Shipped.")).toBe(true); // the final reply after it
      expect(turn("Shipped.")).toBe(false);
      expect(turn(null, { turnStatus: "failed" })).toBe(true);
      expect(turn(null, { turnStatus: "failed", failure: "Login expired." })).toBe(true);
      expect(turn(null, { turnStatus: "failed", failure: " Login  expired." })).toBe(false); // the same cause (#700)
      expect(turn(null, { turnStatus: "failed", failure: "Rate limited." })).toBe(true);
      const quota = (reset: string) =>
        `Individual quota reached. Resets in ${reset}.`;
      expect(
        turn(null, { turnStatus: "failed", failure: quota("93h21m5s") }),
      ).toBe(true);
      expect(
        turn(null, { turnStatus: "failed", failure: quota("93h 16m2s") }),
      ).toBe(false); // only its countdown moved (#3995)
      expect(turn("Shipped.")).toBe(true);
      expect(turn("Shipped.", { turnId: undefined })).toBe(true); // no turn: never judged
      expect(turn("Shipped.", { parentThreadId: "thr_new_parent" })).toBe(true);
      // #2887: a second empty reply is dropped only when no tool or task finished across both turns.
      expect(turn(null)).toBe(true);
      expect(turn("  ")).toBe(false);
      const item = (type: "item/started" | "item/completed" | "item/delegation/completed", id: string, kind: "commandExecution" | "delegation") =>
        seedStoredEvent(harness.deps, {
          createdAt: Date.now(), threadId: child.id, sequence: ++seq, type, data: { item: { id, type: kind } },
          itemId: id, itemKind: kind, scope: turnScope(`t${turns}`),
        });
      item("item/completed", "cmd", "commandExecution");
      expect(turn(null)).toBe(true);
      expect(turn(null)).toBe(false);
      message(null); // any message counts, even one saved without its sender
      expect(turn(null)).toBe(true);
      item("item/started", "agent", "delegation");
      item("item/delegation/completed", "agent", "delegation");
      item("item/started", "agent", "delegation"); // reopened: its older completion doesn't close it
      expect(turn(null)).toBe(true);
      expect(turn(null)).toBe(true);
      item("item/delegation/completed", "agent", "delegation");
      expect(turn(null)).toBe(true);
      expect(turn(null)).toBe(false);
      expect(turn(null, { turnStatus: "interrupted" })).toBe(true);
      // A Cloud child's empty replies always report: the server doesn't own its events or pending work.
      db.update(threads).set({ executionTarget: "cloud" }).where(eq(threads.id, child.id)).run();
      expect(turn(null, { local: false })).toBe(true);
      expect(turn(null, { local: false })).toBe(true);
      // Back on Local, a report cached while it ran in Cloud is never the one repeated.
      db.update(threads).set({ executionTarget: "local" }).where(eq(threads.id, child.id)).run();
      expect(turn(null, { local: false })).toBe(true); // a delayed Cloud report, flushed after the move
      expect(turn(null)).toBe(true);
      expect(turn(null)).toBe(false);
    });
  });

  // F#5952: only a child's newest queued report wakes its parent.
  it("drops a queued report a newer one covers, or a failure whose child runs again", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, { id: "host-stale" });
      const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
      const parent = seedThread(harness.deps, { projectId: project.id, title: "Parent" });
      const [child, sibling] = ["Child", "Sibling"].map((title) =>
        seedThread(harness.deps, { projectId: project.id, title, parentThreadId: parent.id }),
      );
      const queue = (kind: QueuedMessageSystemNotice["kind"], sequences: Record<string, number>) => {
        const systemNotice = { kind, subject: null, childReport: { at: Date.now(), sequences } };
        const row = createQueuedThreadMessage(harness.db, harness.deps.hub, {
          threadId: parent.id, content: textInput("report"), model: "gpt-5", reasoningLevel: "medium",
          permissionMode: "full", serviceTier: "default", waitingOn: null, sendAt: null,
          payload: { kind: "inline" }, systemNotice,
        });
        return () => isStaleChildReport(harness.db, row, systemNotice);
      };
      const old = queue("child-completed", { [child!.id]: 1 });
      const batch = queue("child-outcome-batch", { [child!.id]: 1, [sibling!.id]: 1 });
      const failed = queue("child-failed", { [sibling!.id]: 1 });
      const newer = queue("child-completed", { [child!.id]: 2 });
      expect([old(), batch(), failed(), newer()]).toEqual([true, false, false, false]);
      // A queued failure counts as heard, until the drain drops it unsent.
      const failure = { childThreadId: sibling!.id, parentThreadId: parent.id, reply: null, turnId: "t1", turnStatus: "failed", failure: "Rate limited." };
      rememberChildReport(harness.db, failure);
      expect(isRepeatedChildReport(harness.db, { ...failure, turnId: "t2" })).toBe(true);
      harness.db.update(threads).set({ status: "active" }).where(eq(threads.id, sibling!.id)).run();
      expect([batch(), failed()]).toEqual([false, true]);
      // So the retry that fails alike still reports.
      expect(isRepeatedChildReport(harness.db, { ...failure, turnId: "t2" })).toBe(false);
    });
  });
});
