import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  cloudroomCommands,
  cloudroomThreads,
  createThread,
  getThread,
} from "@cloudroom/db";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import {
  command,
  saveTeleportProgress,
} from "../../src/services/cloudroom/store.js";
import { withTestHarness } from "../helpers/test-app.js";
import { seedHostSession, seedProjectWithSource, seedThread } from "../helpers/seed.js";

type Internals = {
  children: {
    holdChildReport(child: string, status: string, turn: string): Promise<void>;
    deliverChildReports(): Promise<void>;
    saveAgentFork(requestId: string, threadId: string): Promise<void>;
    agentFork(parent: unknown, client: unknown, record: unknown): Promise<void>;
  };
  stop(): void;
  childTurnEnded?: (child: { id: string }, status: string) => void;
};

it("delivers a child report held during Teleport once, after the app restarts", async () => {
  await withTestHarness(async (harness) => {
    const { host } = seedHostSession(harness.deps);
    const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
    const parent = seedThread(harness.deps, { projectId: project.id });
    const child = createThread(harness.db, harness.hub, { projectId: project.id, parentThreadId: parent.id, executionTarget: "cloud", providerId: "codex", status: "idle" });
    const progress = { id: "teleport-1", owner: "test", completed: 0, total: 1 };
    saveTeleportProgress(harness.db, parent.id, { ...progress, phase: "uploading" });

    const before = cloudroom(harness.deps) as unknown as Internals;
    const lost = vi.fn();
    before.childTurnEnded = lost;
    await before.children.holdChildReport(child.id, "completed", "turn-1");
    before.stop();

    const after = new (before.constructor as new (deps: unknown) => Internals)(harness.deps);
    const reports = vi.fn();
    after.childTurnEnded = reports;
    saveTeleportProgress(harness.db, parent.id, { ...progress, phase: "complete" });
    await after.children.deliverChildReports();
    await after.children.deliverChildReports();

    expect(lost).not.toHaveBeenCalled();
    expect(reports).toHaveBeenCalledTimes(1);
    expect(reports.mock.calls[0]![0]).toMatchObject({ id: child.id, parentThreadId: parent.id });
    expect(reports.mock.calls[0]![1]).toBe("completed");
  });
});

it("answers a retried agent fork with its first thread after Teleport and 200 later requests", async () => {
  await withTestHarness(async (harness) => {
    const { host } = seedHostSession(harness.deps);
    const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
    const parent = seedThread(harness.deps, { projectId: project.id });
    const fork = seedThread(harness.deps, { projectId: project.id });
    const service = cloudroom(harness.deps) as unknown as Internals;
    const requestId = `fork_${createHash("sha256").update(`${parent.id}:fork_first`).digest("hex").slice(0, 40)}`;
    await service.children.saveAgentFork(requestId, fork.id);
    for (let i = 0; i < 205; i++) await service.children.saveAgentFork(`fork_later_${i}`, `thr_later_${i}`);

    const answerChild = vi.fn(async () => ({}));
    await service.children.agentFork(
      { threadId: parent.id, sessionId: "cr_parent", model: "gpt-6-luna", reasoning: "low" },
      { answerChild },
      { kind: "fork_request", sequence: 1, timestamp_ms: Date.now(), data: { id: "fork_first", prompt: "continue" } },
    );

    expect(answerChild).toHaveBeenCalledTimes(1);
    expect(answerChild).toHaveBeenCalledWith("cr_parent", "fork_first", { thread: fork.id });
    expect(getThread(harness.db, fork.id)?.archivedAt).toBeNull();
  });
});

it("keeps an unattended loop's mark on its agent fork's first message, and only then (#5005)", async () => {
  await withTestHarness(async (harness) => {
    const { host } = seedHostSession(harness.deps);
    const { project } = seedProjectWithSource(harness.deps, {
      hostId: host.id,
    });
    const parent = seedThread(harness.deps, { projectId: project.id });
    const service = cloudroom(harness.deps) as unknown as Internals;
    try {
      for (const [id, unattended] of [
        ["fork_left", true],
        ["fork_user", undefined],
      ] as const) {
        const fork = seedThread(harness.deps, { projectId: project.id });
        await service.children.saveAgentFork(
          `fork_${createHash("sha256").update(`${parent.id}:${id}`).digest("hex").slice(0, 40)}`,
          fork.id,
        );
        harness.db
          .insert(cloudroomThreads)
          .values({
            threadId: fork.id,
            coreUrl: `sandbox://${fork.id}`,
            startRequestId: id,
            model: "test",
            reasoning: "low",
          })
          .run();
        harness.db
          .insert(cloudroomCommands)
          .values({
            id: `first_${fork.id}`,
            threadId: fork.id,
            command: "prompt",
            input: JSON.stringify({ text: "go", awaiting_core: true }),
            createdAt: Date.now(),
          })
          .run();
        const data = {
          id,
          prompt: "go",
          ...(unattended ? { unattended } : {}),
        };
        await service.children.agentFork(
          { threadId: parent.id, sessionId: "cr_parent" },
          { answerChild: vi.fn(async () => ({})) },
          { kind: "fork_request", sequence: 1, timestamp_ms: Date.now(), data },
        );
        expect(
          JSON.parse(command(harness.db, `first_${fork.id}`)!.input),
        ).toEqual({ text: "go", ...(unattended ? { unattended } : {}) });
      }
    } finally {
      service.stop();
    }
  });
});
