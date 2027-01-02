import { join } from "node:path";
import { eq } from "drizzle-orm";
import {
  ThreadHistoryStore,
  events,
  listStoredEventRows,
  setThreadExecutionOverride,
  updateHost,
  upsertProjectExecutionDefaults,
} from "@cloudroom/db";
import type { PermissionMode } from "@cloudroom/domain";
import { describe, expect, it } from "vitest";
import {
  buildExistingThreadExecutionInput,
  resolveExistingThreadExecutionPlan,
  resolveExistingThreadPermissionMode,
  tryResolveExistingThreadExecutionPlan,
} from "../../../src/services/threads/thread-execution-plan.js";
import { resolveProjectExecutionDefaultsForCreate } from "../../../src/services/threads/project-execution-defaults.js";
import { availableModelFixture } from "../../helpers/available-models.js";
import { registerProviderHostRpcResponder } from "../../helpers/host-rpc.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
  seedThreadRuntimeState,
} from "../../helpers/seed.js";
import {
  withTestHarness,
  type TestAppHarness,
} from "../../helpers/test-app.js";

describe("thread execution plan input sources", () => {
  it("treats supplied execution fields as explicit when legacy callers omit sources", () => {
    expect(
      buildExistingThreadExecutionInput({
        model: "gpt-5",
        permissionMode: "accept-edits",
        reasoningLevel: "high",
        serviceTier: "fast",
      }),
    ).toEqual({
      model: { source: "explicit", value: "gpt-5" },
      permissionMode: { source: "explicit", value: "accept-edits" },
      reasoningLevel: { source: "explicit", value: "high" },
      serviceTier: { source: "explicit", value: "fast" },
    });
  });

  it("ignores displayed-only values when new callers provide empty source metadata", () => {
    expect(
      buildExistingThreadExecutionInput({
        model: "gpt-5",
        permissionMode: "accept-edits",
        reasoningLevel: "high",
        serviceTier: "fast",
        executionInputSources: {},
      }),
    ).toEqual({});
  });

  it("keeps caller-owned source metadata on supplied execution fields", () => {
    expect(
      buildExistingThreadExecutionInput({
        model: "gpt-5",
        permissionMode: "accept-edits",
        reasoningLevel: "high",
        serviceTier: "fast",
        executionInputSources: {
          model: "client-preference",
          permissionMode: "explicit",
          reasoningLevel: "client-preference",
          serviceTier: "explicit",
        },
      }),
    ).toEqual({
      model: { source: "client-preference", value: "gpt-5" },
      permissionMode: { source: "explicit", value: "accept-edits" },
      reasoningLevel: { source: "client-preference", value: "high" },
      serviceTier: { source: "explicit", value: "fast" },
    });
  });

  it("uses source metadata before resolving create provider defaults", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-source-aware-create-defaults",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      upsertProjectExecutionDefaults(harness.deps.db, {
        projectId: project.id,
        providerId: "codex",
        model: "gpt-5",
        reasoningLevel: "medium",
        permissionMode: "auto",
        serviceTier: "default",
      });

      const ignoredDisplayedValue = resolveProjectExecutionDefaultsForCreate(
        harness.deps,
        {
          executionInputSources: {},
          model: "openai-codex/gpt-5.4",
          projectId: project.id,
          providerId: "pi",
        },
      );
      const legacyExplicitValue = resolveProjectExecutionDefaultsForCreate(
        harness.deps,
        {
          model: "openai-codex/gpt-5.4",
          projectId: project.id,
          providerId: "pi",
        },
      );
      const clientPreferredProvider = resolveProjectExecutionDefaultsForCreate(
        harness.deps,
        {
          executionInputSources: { providerId: "client-preference" },
          model: "openai-codex/gpt-5.4",
          projectId: project.id,
          providerId: "pi",
        },
      );

      expect(ignoredDisplayedValue.providerId).toBe("codex");
      expect(ignoredDisplayedValue.executionDefaults?.model).toBe("gpt-5");
      expect(legacyExplicitValue.providerId).toBe("pi");
      expect(legacyExplicitValue.executionDefaults).toBeNull();
      expect(clientPreferredProvider.providerId).toBe("pi");
      expect(clientPreferredProvider.executionDefaults).toBeNull();
      expect(clientPreferredProvider.requestedModel).toBeNull();
    });
  });

  it("uses the product provider when create metadata has no caller-owned provider or model", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-source-aware-standard-product-defaults",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });

      const resolution = resolveProjectExecutionDefaultsForCreate(
        harness.deps,
        {
          executionInputSources: {},
          model: "openai-codex/gpt-5.4",
          projectId: project.id,
          providerId: "pi",
        },
      );

      expect(resolution.providerId).toBe("claude-code");
      expect(resolution.executionDefaults).toBeNull();
      expect(resolution.requestedModel).toBeNull();
    });
  });
});
describe("machine permission ceiling", () => {
  async function seedCappedThread(
    harness: TestAppHarness,
    args: { maxPermissionMode: PermissionMode; providerId: string; id: string },
  ) {
    const { host } = seedHostSession(harness.deps, { id: args.id });
    updateHost(harness.db, harness.hub, host.id, {
      maxPermissionMode: args.maxPermissionMode,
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
      providerId: args.providerId,
    });
    seedThreadRuntimeState(harness.deps, {
      environmentId: environment.id,
      permissionMode: "full",
      providerThreadId: `provider-${args.id}`,
      threadId: thread.id,
    });
    return thread;
  }

  it("clamps an explicitly requested mode down to the machine's ceiling", async () => {
    await withTestHarness(async (harness) => {
      const thread = await seedCappedThread(harness, {
        id: "host-ceiling-explicit",
        maxPermissionMode: "auto",
        providerId: "codex",
      });

      const plan = await resolveExistingThreadExecutionPlan(harness.deps, {
        executionSource: "client/turn/requested",
        input: { permissionMode: { source: "explicit", value: "full" } },
        threadId: thread.id,
      });

      expect(plan.resolvedExecution.permissionMode).toBe("auto");
      expect(resolveExistingThreadPermissionMode(harness.deps, thread.id)).toBe(
        "auto",
      );
    });
  });

  it("falls back to the highest supported mode under the ceiling", async () => {
    await withTestHarness(async (harness) => {
      const thread = await seedCappedThread(harness, {
        id: "host-ceiling-acp",
        maxPermissionMode: "auto",
        providerId: "acp-cursor",
      });

      const plan = await resolveExistingThreadExecutionPlan(harness.deps, {
        executionSource: "client/turn/requested",
        input: { permissionMode: { source: "explicit", value: "full" } },
        threadId: thread.id,
      });

      expect(plan.resolvedExecution.permissionMode).toBe("accept-edits");
    });
  });

  it("reads as no default execution options instead of failing the page", async () => {
    await withTestHarness(async (harness) => {
      const thread = await seedCappedThread(harness, {
        id: "host-ceiling-pi-read",
        maxPermissionMode: "accept-edits",
        providerId: "pi",
      });

      await expect(
        tryResolveExistingThreadExecutionPlan(harness.deps, {
          executionSource: "client/turn/requested",
          input: {},
          threadId: thread.id,
        }),
      ).resolves.toBeNull();
    });
  });

  it("refuses a provider that cannot run under the ceiling", async () => {
    await withTestHarness(async (harness) => {
      const thread = await seedCappedThread(harness, {
        id: "host-ceiling-pi",
        maxPermissionMode: "accept-edits",
        providerId: "pi",
      });

      await expect(
        resolveExistingThreadExecutionPlan(harness.deps, {
          executionSource: "client/turn/requested",
          input: {},
          threadId: thread.id,
        }),
      ).rejects.toMatchObject({
        body: { code: "host_permission_ceiling_conflict" },
      });
    });
  });

  it("leaves work alone on an uncapped machine", async () => {
    await withTestHarness(async (harness) => {
      const thread = await seedCappedThread(harness, {
        id: "host-ceiling-none",
        maxPermissionMode: "full",
        providerId: "codex",
      });

      const plan = await resolveExistingThreadExecutionPlan(harness.deps, {
        executionSource: "client/turn/requested",
        input: {},
        threadId: thread.id,
      });

      expect(plan.resolvedExecution.permissionMode).toBe("full");
    });
  });

  it("reconciles inherited effort after a switch to Grok while rejecting explicit unsupported levels (#2692)", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-grok-effort",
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
        providerId: "acp-grok",
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: environment.id,
        model: "claude-opus-4-8",
        reasoningLevel: "xhigh",
        providerThreadId: "claude-prev",
        threadId: thread.id,
      });
      setThreadExecutionOverride(harness.db, {
        threadId: thread.id,
        modelOverride: "grok-4.5",
        reasoningLevelOverride: null,
      });

      const plan = await resolveExistingThreadExecutionPlan(harness.deps, {
        executionSource: "client/turn/requested",
        input: {},
        threadId: thread.id,
      });
      expect(plan.resolvedExecution.reasoningLevel).toBe("xhigh");

      // Warm in-memory catalog on an ephemeral host (including selectedOnlyModels) is reused without SQLite.
      updateHost(harness.db, harness.hub, host.id, { type: "ephemeral" });
      harness.deps.lifecycleDedupers.providerModelCatalogs.forgetHost(
        harness.deps,
        host.id,
      );
      registerProviderHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        modelsByProviderId: {
          "acp-grok": {
            models: [],
            selectedOnlyModels: [
              availableModelFixture({
                model: "grok-4.5",
                reasoningLevels: ["low", "medium"],
                defaultReasoningLevel: "medium",
              }),
            ],
          },
        },
      });
      await harness.deps.lifecycleDedupers.providerModelCatalogs.read(
        harness.deps,
        {
          cwd: null,
          hostId: host.id,
          provider: harness.deps.providerRegistry.get("acp-grok")!.info,
          access: { kind: "picker" },
        },
      );
      const modelClamped = await resolveExistingThreadExecutionPlan(
        harness.deps,
        {
          executionSource: "client/turn/requested",
          input: {},
          threadId: thread.id,
        },
      );
      expect(modelClamped.resolvedExecution.reasoningLevel).toBe("medium");

      await expect(
        resolveExistingThreadExecutionPlan(harness.deps, {
          executionSource: "client/turn/requested",
          input: { reasoningLevel: { source: "explicit", value: "none" } },
          threadId: thread.id,
        }),
      ).rejects.toMatchObject({
        status: 400,
        body: { code: "invalid_request" },
      });
    });
  });

  it("rehydrates a journal-moved parent thread before reading its inherited permission mode (#4149)", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-rehydrate-parent-permission",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
      });
      upsertProjectExecutionDefaults(harness.deps.db, {
        projectId: project.id,
        providerId: "claude-code",
        model: "claude-fable-5-2",
        reasoningLevel: "medium",
        permissionMode: "accept-edits",
        serviceTier: "default",
      });
      const parentThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        providerId: "claude-code",
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: environment.id,
        model: "claude-fable-5-2",
        permissionMode: "full",
        providerThreadId: "provider-parent-moved",
        threadId: parentThread.id,
      });
      const historyStore = new ThreadHistoryStore({
        rootDir: join(harness.deps.config.dataDir, "history"),
      });
      const depsWithHistory = { ...harness.deps, historyStore };
      const movedRows = listStoredEventRows(harness.db, {
        threadId: parentThread.id,
      });
      historyStore.writeSnapshotSync(parentThread.id, movedRows);
      harness.db
        .delete(events)
        .where(eq(events.threadId, parentThread.id))
        .run();

      const childThread = seedThread(harness.deps, {
        projectId: project.id,
        environmentId: environment.id,
        parentThreadId: parentThread.id,
        providerId: "claude-code",
      });

      expect(
        resolveExistingThreadPermissionMode(depsWithHistory, childThread.id),
      ).toBe("full");

      // Move parent rows again so resolveExistingThreadExecutionPlan rehydrates them too.
      historyStore.writeSnapshotSync(parentThread.id, movedRows);
      harness.db
        .delete(events)
        .where(eq(events.threadId, parentThread.id))
        .run();

      const plan = await resolveExistingThreadExecutionPlan(depsWithHistory, {
        executionSource: "client/turn/requested",
        input: {
          model: { source: "explicit", value: "claude-fable-5-2" },
        },
        threadId: childThread.id,
      });

      expect(plan.resolvedExecution.permissionMode).toBe("full");
    });
  });
});

describe("Devin offers only Full access", () => {
  it("never moves a Devin thread saved in Manual to Full access on its own", async () => {
    await withTestHarness(async (harness) => {
      const { host } = seedHostSession(harness.deps, {
        id: "host-devin-saved-manual",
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
        providerId: "acp-devin",
      });
      // Its last turn ran in Manual, before Devin offered only Full access.
      seedThreadRuntimeState(harness.deps, {
        environmentId: environment.id,
        model: "swe-1.6",
        permissionMode: "accept-edits",
        providerThreadId: "provider-devin-saved-manual",
        threadId: thread.id,
      });
      const reuseSavedMode = {
        executionSource: "client/turn/requested",
        input: {},
        threadId: thread.id,
      } as const;

      // The composer gets no defaults, so it shows and sends no mode.
      await expect(
        tryResolveExistingThreadExecutionPlan(harness.deps, reuseSavedMode),
      ).resolves.toBeNull();
      await expect(
        resolveExistingThreadExecutionPlan(harness.deps, reuseSavedMode),
      ).rejects.toMatchObject({
        body: {
          code: "invalid_request",
          message: `Provider acp-devin only supports full permission mode. This thread is set to accept-edits, and Cloudroom won't widen its access on its own: the user can send it a message with \`room-cli thread tell ${thread.id} --permission-mode full\` on their computer.`,
        },
      });
      await expect(
        resolveExistingThreadExecutionPlan(harness.deps, {
          ...reuseSavedMode,
          input: {
            permissionMode: { source: "explicit", value: "accept-edits" },
          },
        }),
      ).rejects.toMatchObject({
        body: {
          code: "invalid_request",
          message: "Provider acp-devin only supports full permission mode.",
        },
      });

      const plan = await resolveExistingThreadExecutionPlan(harness.deps, {
        ...reuseSavedMode,
        input: { permissionMode: { source: "explicit", value: "full" } },
      });
      expect(plan.resolvedExecution.permissionMode).toBe("full");
    });
  });
});
