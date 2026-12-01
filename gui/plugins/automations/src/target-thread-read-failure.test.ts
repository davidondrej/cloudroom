import { describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@cloudroom/plugin-sdk/testing";
import plugin from "./server.js";
import { createAutomationService } from "./service.js";
import { THREAD_ARCHIVED_ERROR } from "./data.js";
import { reconcileArchivePausedAutomations } from "./run.js";

const PROJECT_ID = "proj_test";
const THREAD_ID = "thr_target";

async function createHost(
  threadRead: Error | object = new Error("temporary thread read failure"),
  sent: unknown[] = [],
) {
  const host = createFakePluginHost({
    pluginId: "automations",
    sdk: {
      projects: {
        async get({ projectId }) {
          return { id: projectId, name: "Test Project", deletedAt: null };
        },
        async list() {
          return [{ id: PROJECT_ID, name: "Test Project", deletedAt: null }];
        },
      },
      providers: {
        async list() {
          return [
            {
              id: "codex",
              capabilities: {
                permissionModes: ["accept-edits", "auto", "full"],
              },
            },
          ] as never;
        },
      },
      threads: {
        async get() {
          if (threadRead instanceof Error) throw threadRead;
          return threadRead;
        },
        async send(args) {
          sent.push(args);
          return { ok: true };
        },
        async spawn() {
          throw new Error("unexpected spawn");
        },
      },
    },
  });
  await plugin(host.bb as unknown as Parameters<typeof plugin>[0]);
  return host;
}

function createService(host: Awaited<ReturnType<typeof createHost>>) {
  return createAutomationService({
    bb: host.bb as never,
    db: host.bb.storage.database(),
    pluginDataDir: "/tmp/bb-automations-read-failure-test",
    serverUrl: "http://127.0.0.1:38886",
  });
}

async function createTargetAutomation(
  service: ReturnType<typeof createService>,
  name: string,
) {
  return service.create({
    projectId: PROJECT_ID,
    name,
    enabled: true,
    trigger: {
      triggerType: "once",
      runAt: Date.now() + 60_000,
    },
    execution: {
      mode: "agent",
      prompt: "run the check",
      providerId: "codex",
      model: "gpt-5",
      reasoningLevel: "high",
      permissionMode: "accept-edits",
      environment: { type: "project-default" },
      targetThreadId: THREAD_ID,
    },
    origin: "human",
  });
}

async function waitForFailedRun(
  service: ReturnType<typeof createService>,
  automationId: string,
) {
  await vi.waitFor(() =>
    expect(
      service.runs({
        projectId: PROJECT_ID,
        automationId,
        limit: 50,
      }).runs[0]?.status,
    ).toBe("failed"),
  );
}

describe("target thread read failures", () => {
  it("keeps all target automations enabled after a temporary read failure", async () => {
    const host = await createHost();
    const service = createService(host);
    const first = await createTargetAutomation(service, "First target");
    const second = await createTargetAutomation(service, "Second target");

    await service.run({
      projectId: PROJECT_ID,
      automationId: first.id,
    });

    await waitForFailedRun(service, first.id);
    const states = await Promise.all([
      service.get({ projectId: PROJECT_ID, automationId: first.id }),
      service.get({ projectId: PROJECT_ID, automationId: second.id }),
    ]);
    expect(states).toMatchObject([
      {
        enabled: true,
        lastError: "temporary thread read failure",
      },
      {
        enabled: true,
        lastError: null,
      },
    ]);

    await host.harness.dispose();
  });

  it("disables target automations after a verified missing-thread error", async () => {
    const host = await createHost(
      Object.assign(new Error("thread not found"), { status: 404 }),
    );
    const service = createService(host);
    const first = await createTargetAutomation(service, "First target");
    const second = await createTargetAutomation(service, "Second target");

    await service.run({
      projectId: PROJECT_ID,
      automationId: first.id,
    });

    await waitForFailedRun(service, first.id);
    const states = await Promise.all([
      service.get({ projectId: PROJECT_ID, automationId: first.id }),
      service.get({ projectId: PROJECT_ID, automationId: second.id }),
    ]);
    expect(states).toMatchObject([
      {
        enabled: false,
        lastError: "Target thread thr_target is unavailable: thread not found",
      },
      {
        enabled: false,
        lastError: "target thread deleted",
      },
    ]);

    await host.harness.dispose();
  });
});

describe("target thread sends", () => {
  it("keeps the target thread's own permission mode", async () => {
    const sent: unknown[] = [];
    const host = await createHost(
      { id: THREAD_ID, status: "idle", archivedAt: null, deletedAt: null },
      sent,
    );
    const service = createService(host);
    const automation = await createTargetAutomation(service, "Target");

    await service.run({ projectId: PROJECT_ID, automationId: automation.id });

    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).not.toHaveProperty("permissionMode");

    await host.harness.dispose();
  });
});

describe("archived target threads (#609)", () => {
  async function setup() {
    const thread = {
      id: THREAD_ID,
      status: "idle",
      archivedAt: 1 as number | null,
      deletedAt: null,
    };
    const host = await createHost(thread);
    const service = createService(host);
    const loop = await createTargetAutomation(service, "Target");
    const state = () =>
      service.get({ projectId: PROJECT_ID, automationId: loop.id });
    const unarchive = () => {
      thread.archivedAt = null;
      return host.harness.emitThreadEvent("thread.unarchived", {
        thread: thread as never,
      });
    };
    const runWhileArchived = async () => {
      thread.archivedAt = 1;
      await service.run({ projectId: PROJECT_ID, automationId: loop.id });
      await vi.waitFor(async () =>
        expect(await state()).toMatchObject({
          enabled: false,
          lastError: THREAD_ARCHIVED_ERROR,
        }),
      );
    };
    return { thread, host, service, loop, state, unarchive, runWhileArchived };
  }

  it("pauses on archive and resumes on unarchive, or at startup if it was missed", async () => {
    const { thread, host, state, unarchive, runWhileArchived } = await setup();
    await runWhileArchived();
    await unarchive();
    expect(await state()).toMatchObject({ enabled: true, lastError: null });

    await runWhileArchived();
    thread.archivedAt = null;
    await reconcileArchivePausedAutomations(
      host.bb as never,
      host.bb.storage.database() as never,
    );
    expect(await state()).toMatchObject({ enabled: true, lastError: null });
    await host.harness.dispose();
  });

  it("keeps the archive reason through Run now, but a manual Pause stays paused", async () => {
    const { host, service, loop, state, unarchive, runWhileArchived } =
      await setup();
    await runWhileArchived();
    await runWhileArchived();
    await unarchive();
    expect(await state()).toMatchObject({ enabled: true });

    await runWhileArchived();
    service.pause({ projectId: PROJECT_ID, automationId: loop.id });
    await unarchive();
    expect(await state()).toMatchObject({ enabled: false, lastError: null });
    await host.harness.dispose();
  });

  it("runs a one-time loop right after unarchive when its time passed", async () => {
    const { host, state, unarchive, runWhileArchived } = await setup();
    await runWhileArchived();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 120_000);
      await unarchive();
      expect(await state()).toMatchObject({
        enabled: true,
        nextRunAt: Date.now(),
      });
    } finally {
      vi.useRealTimers();
    }
    await host.harness.dispose();
  });
});
