import {
  getAppSettings,
  getThreadExecutionOverride,
  setAppSettings,
  setThreadExecutionOverride,
} from "@cloudroom/db";
import { describe, expect, it } from "vitest";
import {
  recoverThreadModelOverride,
  requireOfferedMessageModel,
  resolveHarnessSwitchOverride,
} from "../../../src/services/threads/thread-execution-override.js";
import { buildExecutionOptions } from "../../../src/services/threads/thread-commands.js";
import { availableModelFixture } from "../../helpers/available-models.js";
import { registerProviderHostRpcResponder } from "../../helpers/host-rpc.js";
import {
  seedEnvironment,
  seedHostSession,
  seedProjectWithSource,
  seedThread,
} from "../../helpers/seed.js";
import { withTestHarness } from "../../helpers/test-app.js";

describe("stale model recovery", () => {
  const savedModels = ["claude-mythos-5", "claude-opus-4-8[1m]"];
  it.each(savedModels)("recovers %s", async (savedModel) => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-stale-model-recovery",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/stale-model-recovery",
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/stale-model-recovery",
        status: "ready",
      });
      const thread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
        providerId: "claude-code",
        status: "idle",
      });
      setThreadExecutionOverride(harness.db, {
        threadId: thread.id,
        modelOverride: savedModel,
        reasoningLevelOverride: "max",
      });
      registerProviderHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        modelsByProviderId: {
          "claude-code": {
            models: [
              availableModelFixture({
                model: "claude-opus-4-8[1m]",
                reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
              }),
            ],
            selectedOnlyModels: [],
          },
        },
      });

      await recoverThreadModelOverride(harness.deps, {
        model: "claude-opus-4-8[1m]",
        modelSource: "explicit",
        resolvedModel: "claude-opus-4-8[1m]",
        reasoningLevel: "high",
        reasoningLevelSource: "explicit",
        thread,
      });

      expect(getThreadExecutionOverride(harness.db, thread.id)).toEqual({
        modelOverride: "claude-opus-4-8[1m]",
        reasoningLevelOverride: "high",
      });
      await expect(
        buildExecutionOptions(harness.deps, {}, { threadId: thread.id }),
      ).resolves.toMatchObject({
        model: "claude-opus-4-8[1m]",
        reasoningLevel: "high",
      });
    });
  });

  it("distinguishes temporary discovery failure from a missing replacement", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-stale-model-errors",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/stale-model-errors",
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/stale-model-errors",
        status: "ready",
      });
      const thread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
        providerId: "claude-code",
        status: "idle",
      });
      setThreadExecutionOverride(harness.db, {
        threadId: thread.id,
        modelOverride: "claude-mythos-5",
      });
      const temporaryFailure = registerProviderHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        modelErrorsByProviderId: {
          "claude-code": {
            errorCode: "provider_rpc_error",
            errorMessage: "temporary discovery failure",
          },
        },
      });
      const recovery = {
        model: "claude-opus-4-8[1m]",
        modelSource: "explicit" as const,
        resolvedModel: "claude-opus-4-8[1m]",
        reasoningLevel: undefined,
        reasoningLevelSource: undefined,
        thread,
      };

      await expect(
        recoverThreadModelOverride(harness.deps, recovery),
      ).rejects.toMatchObject({
        status: 503,
        body: {
          code: "model_catalog_unavailable",
          // The real cause, not "Try again once the host is connected" (#1291).
          message: expect.stringContaining("failed to list its models"),
        },
      });
      // A switch still accepts the built-in fallback models (Marko, 2026-11-10).
      const fallback =
        harness.deps.providerRegistry.get("claude-code")!.fallbackModels[0]!
          .model;
      const resolveOverride = await resolveHarnessSwitchOverride(
        harness.deps,
        thread,
        { providerId: "claude-code", model: fallback, reasoningLevel: null },
      );
      expect(resolveOverride(null)).toMatchObject({ modelOverride: fallback });
      temporaryFailure.unregister();
      registerProviderHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        modelsByProviderId: {
          "claude-code": {
            models: [availableModelFixture({ model: "claude-sonnet-5" })],
            selectedOnlyModels: [],
          },
        },
      });

      await expect(
        recoverThreadModelOverride(harness.deps, recovery),
      ).rejects.toMatchObject({
        status: 400,
        body: { code: "invalid_request" },
      });
      expect(getThreadExecutionOverride(harness.db, thread.id)).toEqual({
        modelOverride: "claude-mythos-5",
        reasoningLevelOverride: null,
      });
    });
  });

  it("refuses a message model the provider doesn't list, unless it can't tell (#3815)", async () => {
    const customModels = [
      { providerId: "acp-opencode", model: "opencode-go/mine" },
    ];
    await withTestHarness({ customModels }, async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-offered-message-model",
      });
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.id,
        path: "/tmp/offered-message-model",
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.id,
        projectId: project.id,
        path: "/tmp/offered-message-model",
        status: "ready",
      });
      const seed = (providerId: string) =>
        seedThread(harness.deps, {
          environmentId: environment.id,
          projectId: project.id,
          providerId,
          status: "idle",
        });
      const responder = registerProviderHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        modelsByProviderId: {
          "acp-opencode": {
            models: [availableModelFixture({ model: "opencode-go/flash" })],
            selectedOnlyModels: [],
          },
          // Discovery that found no list (#3815 round 1), and Pi hiding bare Ollama IDs.
          "acp-antigravity": {
            models: [availableModelFixture({ model: "acp-default" })],
            selectedOnlyModels: [],
          },
          pi: {
            models: [availableModelFixture({ model: "ollama/qwen3:8b" })],
            selectedOnlyModels: [],
          },
        },
        modelErrorsByProviderId: {
          codex: { errorCode: "provider_rpc_error", errorMessage: "slow" },
        },
      });
      const opencode = seed("acp-opencode");
      const check = (thread: typeof opencode, model: string) =>
        requireOfferedMessageModel(harness.deps, thread, { model }).then(
          () => undefined,
        );

      await expect(check(opencode, "opencode/flash")).rejects.toMatchObject({
        status: 400,
        body: { message: expect.stringContaining('"opencode-go/flash"?') },
      });
      await expect(
        check(opencode, "opencode-go/flash"),
      ).resolves.toBeUndefined();
      // Streamer mode hides config.json's custom models from the picker, not from the check.
      setAppSettings(harness.db, {
        ...getAppSettings(harness.db),
        streamerMode: true,
      });
      await expect(
        check(opencode, "opencode-go/mine"),
      ).resolves.toBeUndefined();
      // Claude Code and Pi run IDs their catalogs omit; a failed or placeholder-only listing refuses nothing.
      await expect(
        check(seed("claude-code"), "claude-opus-5-5"),
      ).resolves.toBeUndefined();
      await expect(check(seed("pi"), "qwen3:8b")).resolves.toBeUndefined();
      await expect(check(seed("codex"), "gpt-x")).resolves.toBeUndefined();
      await expect(
        check(seed("acp-antigravity"), "gemini-4-neon"),
      ).resolves.toBeUndefined();
      // A model the plan ignores, or the one the thread already runs, reads no catalog.
      setThreadExecutionOverride(harness.db, {
        threadId: opencode.id,
        modelOverride: "opencode/flash",
      });
      const reads = responder.requests.length;
      await expect(check(opencode, "opencode/flash")).resolves.toBeUndefined();
      await expect(
        requireOfferedMessageModel(harness.deps, opencode, {
          model: "opencode/other",
          executionInputSources: {},
        }),
      ).resolves.toEqual({
        model: "opencode/other",
        executionInputSources: {},
      });
      expect(responder.requests).toHaveLength(reads);
    });
  });
});
