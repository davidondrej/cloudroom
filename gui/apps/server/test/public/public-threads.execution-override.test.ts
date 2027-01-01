import { describe, expect, it, vi } from "vitest";
import {
  getThread,
  getThreadExecutionOverride,
  listEvents,
  setThreadExecutionOverride,
  upsertProjectExecutionDefaults,
} from "@cloudroom/db";
import { threadSchema, turnScope } from "@cloudroom/domain";
import {
  registerHostRpcResponder,
  registerProviderHostRpcResponder,
  type HostRpcHandlerResult,
} from "../helpers/host-rpc.js";
import { readJson } from "../helpers/json.js";
import {
  createUserAnswerResolution,
  createUserQuestionPayload,
} from "../helpers/pending-interactions.js";
import {
  catalogAnswer,
  healthAnswer,
  modelList,
} from "../helpers/provider-model-catalogs.js";
import { availableModelFixture } from "../helpers/available-models.js";
import {
  seedEnvironment,
  seedEvent,
  seedHostSession,
  seedProjectWithSource,
  seedQueuedMessage,
  seedStoredEvent,
  seedThread,
  seedThreadFixture,
  seedThreadRuntimeState,
} from "../helpers/seed.js";
import { textInput } from "../helpers/prompt-input.js";
import { withTestHarness } from "../helpers/test-app.js";
import { readAttachment } from "../../src/services/projects/attachments.js";
import { pendingHarnessSwitchSeed } from "../../src/services/threads/thread-transcript.js";
import { runQueuedMessageDispatch } from "../../src/services/threads/queued-message-dispatch.js";
import { resolveExistingThreadPermissionMode } from "../../src/services/threads/thread-execution-plan.js";
import type { TestAppHarness } from "../helpers/test-app.js";

function stubProviderCatalog(
  harness: TestAppHarness,
  hostId: string,
  sessionId: string,
  providerId: string,
  model: string,
): void {
  registerProviderHostRpcResponder(harness, {
    hostId,
    sessionId,
    modelsByProviderId: {
      [providerId]: {
        models: [
          {
            id: model,
            model,
            displayName: model,
            description: "",
            supportedReasoningEfforts: [
              { reasoningEffort: "low", description: "" },
              { reasoningEffort: "medium", description: "" },
              { reasoningEffort: "high", description: "" },
              { reasoningEffort: "xhigh", description: "" },
              { reasoningEffort: "max", description: "" },
            ],
            defaultReasoningEffort: "medium",
            isDefault: true,
          },
        ],
        selectedOnlyModels: [],
      },
    },
  });
}

function seedProviderThread(
  harness: TestAppHarness,
  providerId = "claude-code",
) {
  const { host, session } = seedHostSession(harness.deps, {
    id: `host-override-${providerId}`,
  });
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const environment = seedEnvironment(harness.deps, {
    hostId: host.id,
    projectId: project.id,
  });
  const thread = seedThread(harness.deps, {
    projectId: project.id,
    environmentId: environment.id,
    providerId,
  });
  return { host, session, thread };
}

function patchThread(harness: TestAppHarness, threadId: string, body: unknown) {
  return harness.app.request(`/api/v1/threads/${threadId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

it("explains when a parent limits a Pi child's requested permission mode (#5996)", async () => {
  await withTestHarness(async (harness) => {
    const { host, session, thread: parent } = seedProviderThread(harness);
    const model = "openai/gpt-5.4";
    stubProviderCatalog(harness, host.id, session.id, "pi", model);
    seedThreadRuntimeState(harness.deps, {
      threadId: parent.id,
      environmentId: parent.environmentId,
      providerThreadId: "claude-parent",
      permissionMode: "auto",
    });
    const spawn = async (permissionMode: string) => {
      const response = await harness.app.request("/api/v1/threads", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          origin: "cli",
          projectId: parent.projectId,
          parentThreadId: parent.id,
          startedOnBehalfOf: { initiator: "agent", senderThreadId: parent.id },
          environment: { type: "reuse", environmentId: parent.environmentId },
          providerId: "pi",
          model,
          permissionMode,
          input: textInput("Start child"),
        }),
      });
      expect(response.status).toBe(400);
      return readJson(response);
    };
    const message = "Provider pi only supports full permission mode.";
    await expect(spawn("auto")).resolves.toEqual({ code: "invalid_request", message });
    await expect(spawn("full")).resolves.toEqual({
      code: "invalid_request",
      message: `${message} The parent thread limits this child to auto.`,
    });
  });
});

it("keeps a Local child's spawn effort on tells before its first turn (#5885)", async () => {
  await withTestHarness(async (harness) => {
    const { host, session, thread: parent } = seedProviderThread(harness);
    const { projectId, providerId } = parent;
    const model = "claude-opus-5-6";
    stubProviderCatalog(harness, host.id, session.id, providerId, model);
    upsertProjectExecutionDefaults(harness.db, {
      projectId,
      providerId,
      model: "claude-opus-5[1m]",
      permissionMode: "full",
      serviceTier: "default",
      reasoningLevel: "xhigh",
    });
    const post = async (path: string, body: object) =>
      readJson(await harness.app.request(`/api/v1/threads${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }));
    const child = threadSchema.parse(await post("", {
      projectId,
      providerId,
      model,
      reasoningLevel: "high",
      origin: "cli",
      parentThreadId: parent.id,
      startedOnBehalfOf: { initiator: "agent", senderThreadId: parent.id },
      environment: { type: "reuse", environmentId: parent.environmentId },
      input: textInput("Start later"),
      sendAt: Date.now() + 60_000,
    }));
    const tell = (reasoningLevel?: string) => post(`/${child.id}/send`, {
      senderThreadId: parent.id,
      input: textInput("Follow up"),
      mode: "steer-if-active",
      reasoningLevel,
    });
    expect(await tell()).toMatchObject({ queuedMessage: { model, reasoningLevel: "high" } });
    expect(await tell("low")).toMatchObject({ queuedMessage: { model, reasoningLevel: "low" } });
  });
});

describe("PATCH /threads/:id execution override", () => {
  for (const provider of [
    { id: "codex", model: "gpt-5.6-sol" },
    { id: "claude-code", model: "claude-opus-4-8" },
    { id: "pi", model: "openai/gpt-5.4" },
    { id: "acp-cursor", model: "gpt-5.3-codex" },
  ]) {
    it(`persists a catalog-scoped model + reasoning override for ${provider.id}`, async () => {
      await withTestHarness(async (harness) => {
        const { host, session, thread } = seedProviderThread(
          harness,
          provider.id,
        );
        stubProviderCatalog(
          harness,
          host.id,
          session.id,
          provider.id,
          provider.model,
        );

        const rejected = await patchThread(harness, thread.id, { idleSessionOnly: true, providerId: "other", model: provider.model });
        expect(rejected.status).toBe(409);
        const response = await patchThread(harness, thread.id, {
          idleSessionOnly: true,
          providerId: provider.id,
          model: provider.model,
          reasoningLevel: "high",
        });

        expect(response.status).toBe(200);
        const reopened = await harness.app.request(`/api/v1/threads/${thread.id}/default-execution-options`);
        expect(await reopened.json()).toMatchObject({ model: provider.model, reasoningLevel: "high" });
        expect(getThreadExecutionOverride(harness.db, thread.id)).toEqual({
          modelOverride: provider.model,
          reasoningLevelOverride: "high",
        });
      });
    });
  }

  it("rejects a model that is not in the provider's catalog", async () => {
    await withTestHarness(async (harness) => {
      const { host, session, thread } = seedProviderThread(harness);
      stubProviderCatalog(
        harness,
        host.id,
        session.id,
        "claude-code",
        "claude-opus-4-8",
      );

      const response = await patchThread(harness, thread.id, {
        model: "gpt-5",
      });

      expect(response.status).toBe(400);
      const body = await readJson(response);
      expect(JSON.stringify(body)).toContain(
        "not available in this thread's claude-code model catalog",
      );
      expect(getThreadExecutionOverride(harness.db, thread.id)).toEqual({
        modelOverride: null,
        reasoningLevelOverride: null,
      });
    });
  });

  // #856: a failed turn can leave the host running one, which refuses the new agent.
  function registerSwitchHost(
    harness: TestAppHarness,
    ids: { host: { id: string }; session: { id: string } },
    options: {
      refusesStart?: boolean;
      stop?: () => Promise<HostRpcHandlerResult>;
    } = {},
  ): void {
    let staleTurn = true;
    registerHostRpcResponder(harness, {
      hostId: ids.host.id,
      sessionId: ids.session.id,
      handle: ({ command }) => {
        if (command.type === "provider.health") return healthAnswer("ready");
        if (command.type === "provider.list_models")
          return catalogAnswer(modelList("gpt-5"));
        if (command.type === "host.list_files")
          return { ok: true, result: { files: [], truncated: false } };
        if (command.type === "thread.stop") {
          if (options.stop) return options.stop();
          // Like the host, a plain release keeps a running turn.
          if (command.intent !== "release" || command.immediate)
            staleTurn = false;
          return { ok: true, result: { providerCheckpointId: null } };
        }
        if (
          command.type === "thread.start" &&
          !staleTurn &&
          !options.refusesStart
        )
          return { ok: true, result: { providerThreadId: "codex-1" } };
        if (command.type === "thread.start")
          return { ok: false, errorCode: "busy", errorMessage: "turn busy" };
        return { ok: false, errorCode: "ENOENT", errorMessage: "missing" };
      },
    });
  }
  const resendToCodex = { providerId: "codex", model: "gpt-5", resend: true };

  for (const refusesStart of [false, true]) {
    it(
      refusesStart
        ? "fails a resend whose new agent the host refuses to start"
        : "releases a turn the host still runs, then starts the new agent",
      async () => {
        await withTestHarness(async (harness) => {
          const seeded = seedProviderThread(harness);
          registerSwitchHost(harness, seeded, { refusesStart });

          const response = await patchThread(
            harness,
            seeded.thread.id,
            resendToCodex,
          );

          expect(response.status).toBe(refusesStart ? 502 : 200);
          expect(await readJson(response)).toMatchObject(
            refusesStart
              ? {
                  code: "resend_failed",
                  message: expect.stringContaining("turn busy"),
                }
              : { resend: "started", status: "active" },
          );
          expect(getThread(harness.db, seeded.thread.id)?.providerId).toBe(
            "codex",
          );
        });
      },
    );
  }

  it("sends a message scheduled before an unstarted side chat's switch on the new agent's model (#4018)", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "host-4018-side-chat",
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
        providerId: "claude-code",
        originKind: "fork",
      });
      registerSwitchHost(harness, { host, session });
      seedQueuedMessage(harness.deps, {
        threadId: thread.id,
        content: textInput("Scheduled first message"),
        model: "claude-opus-4-8",
        reasoningLevel: "max",
        waitingOn: { kind: "time" },
        sendAt: Date.now() + 60_000,
      });

      const switched = await patchThread(harness, thread.id, {
        providerId: "codex",
        model: "gpt-5",
      });
      expect(switched.status).toBe(200);
      await runQueuedMessageDispatch(harness.deps, {
        kind: "time-reached",
        now: Date.now() + 120_000,
      });

      const request = listEvents(harness.db, { threadId: thread.id }).find(
        (event) => event.type === "client/turn/requested",
      );
      expect(JSON.parse(request?.data ?? "{}").execution?.model).toBe("gpt-5");
    });
  });

  it("answers before the relay's 30 s when the old agent is slow to stop, and never switches later", async () => {
    await withTestHarness(async (harness) => {
      const seeded = seedProviderThread(harness);
      let stopped: (() => void) | undefined;
      registerSwitchHost(harness, seeded, {
        stop: () =>
          new Promise((resolve) => {
            stopped = () =>
              resolve({ ok: true, result: { providerCheckpointId: null } });
          }),
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      try {
        const response = patchThread(harness, seeded.thread.id, resendToCodex);
        await vi.waitFor(() => expect(stopped).toBeDefined());
        await vi.advanceTimersByTimeAsync(20_000);

        expect((await response).status).toBe(504);
        stopped!();
        await vi.advanceTimersByTimeAsync(0);
        expect(getThread(harness.db, seeded.thread.id)?.providerId).toBe(
          "claude-code",
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("reconciles xhigh effort on a Local switch to Grok so ordinary and automated sends succeed (#2692)", async () => {
    await withTestHarness(async (harness) => {
      const { host, session, thread } = seedProviderThread(
        harness,
        "claude-code",
      );
      const sender = seedThread(harness.deps, {
        projectId: thread.projectId,
        environmentId: thread.environmentId,
        providerId: "claude-code",
      });
      seedThreadRuntimeState(harness.deps, {
        environmentId: thread.environmentId!,
        model: "claude-opus-4-8",
        reasoningLevel: "xhigh",
        providerThreadId: "claude-1",
        threadId: thread.id,
      });
      const startedLevels: string[] = [];
      let stopCallOffset = -1;
      const prepareSpy = vi.spyOn(harness.db.$client, "prepare");
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: ({ command }) => {
          if (command.type === "provider.health") return healthAnswer("ready");
          if (command.type === "provider.list_models") {
            return catalogAnswer([
              availableModelFixture({
                model: "grok-4.5",
                reasoningLevels: ["low", "medium", "high"],
                defaultReasoningLevel: "medium",
              }),
            ]);
          }
          if (command.type === "host.list_files")
            return { ok: true, result: { files: [], truncated: false } };
          if (command.type === "thread.stop") {
            // Stopping saves the old agent's last reply, which the new agent's seed must include.
            seedStoredEvent(harness.deps, {
              threadId: thread.id,
              sequence: 10,
              type: "item/completed",
              scope: turnScope("turn-1"),
              itemKind: "agentMessage",
              data: {
                item: {
                  id: "reply",
                  type: "agentMessage",
                  text: "Saved on stop",
                },
              },
            });
            stopCallOffset = prepareSpy.mock.calls.length;
            return { ok: true, result: { providerCheckpointId: null } };
          }
          if (command.type === "thread.start") {
            startedLevels.push(command.options.reasoningLevel);
            return { ok: true, result: { providerThreadId: "grok-1" } };
          }
          return { ok: false, errorCode: "ENOENT", errorMessage: "missing" };
        },
      });

      const switched = await patchThread(harness, thread.id, {
        providerId: "acp-grok",
        model: "grok-4.5",
      });
      expect(switched.status).toBe(200);
      expect(stopCallOffset).toBeGreaterThanOrEqual(0);
      expect(
        prepareSpy.mock.calls.filter(
          ([source]) =>
            typeof source === "string" &&
            source.startsWith(
              'select "model_override", "reasoning_level_override" from "threads"',
            ),
        ),
      ).toHaveLength(0);
      // Inherited effort comes from the history read after stop, not a post-stop latest-turn read (#2692).
      expect(
        prepareSpy.mock.calls.slice(stopCallOffset).filter(
          ([source]) =>
            typeof source === "string" &&
            source.startsWith(
              'select "created_at", "data", "sequence", "thread_id", "type" from "events"',
            ),
        ),
      ).toHaveLength(0);
      prepareSpy.mockRestore();
      expect(getThreadExecutionOverride(harness.db, thread.id)).toEqual({
        modelOverride: "grok-4.5",
        reasoningLevelOverride: "high",
      });
      const switchEvent = listEvents(harness.db, { threadId: thread.id }).find(
        (event) => JSON.parse(event.data).operation === "harness_switch",
      );
      expect(switchEvent?.data).toContain("Saved on stop");

      const send = (body: Record<string, unknown>) =>
        harness.app.request(`/api/v1/threads/${thread.id}/send`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mode: "steer-if-active",
            input: [{ type: "text", text: "follow-up", mentions: [] }],
            ...body,
          }),
        });

      expect((await send({})).status).toBe(200);
      expect(startedLevels).toEqual(["high"]);
      const tell = await send({
        mode: "queue-if-active",
        senderThreadId: sender.id,
      });
      expect(tell.status).toBe(200);
      expect(await readJson(tell)).toMatchObject({
        queuedMessage: { reasoningLevel: "high" },
      });
      expect((await send({ reasoningLevel: "xhigh" })).status).toBe(400);
    });
  });

  it("runs the switch's model when the first send after a switch names the old agent's model (#3315)", async () => {
    await withTestHarness(async (harness) => {
      const { host, session, thread } = seedProviderThread(harness);
      seedThreadRuntimeState(harness.deps, {
        environmentId: thread.environmentId!,
        model: "claude-opus-5-5[1m]",
        reasoningLevel: "max",
        providerThreadId: "claude-1",
        threadId: thread.id,
      });
      const started: Array<{ model: string; reasoningLevel: string }> = [];
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: ({ command }) => {
          if (command.type === "provider.health") return healthAnswer("ready");
          if (command.type === "provider.list_models")
            return catalogAnswer([
              availableModelFixture({
                model: "gemini-4-neon",
                reasoningLevels: ["low", "high"],
              }),
            ]);
          if (command.type === "host.list_files")
            return { ok: true, result: { files: [], truncated: false } };
          if (command.type === "thread.stop")
            return { ok: true, result: { providerCheckpointId: null } };
          if (command.type === "thread.start") {
            started.push({
              model: command.options.model,
              reasoningLevel: command.options.reasoningLevel,
            });
            return { ok: true, result: { providerThreadId: "agy-1" } };
          }
          return { ok: false, errorCode: "ENOENT", errorMessage: "missing" };
        },
      });
      const switched = await patchThread(harness, thread.id, {
        providerId: "acp-antigravity",
        model: "gemini-4-neon",
      });
      expect(switched.status).toBe(200);

      // A composer or script still holding the old agent's model and effort: refused (400) or rejected by agy before.
      const sent = await harness.app.request(
        `/api/v1/threads/${thread.id}/send`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mode: "steer-if-active",
            input: [{ type: "text", text: "follow-up", mentions: [] }],
            model: "claude-opus-5-5[1m]",
            reasoningLevel: "max",
          }),
        },
      );
      expect(sent.status).toBe(200);
      expect(started).toEqual([
        { model: "gemini-4-neon", reasoningLevel: "high" },
      ]);
      expect(
        getThreadExecutionOverride(harness.db, thread.id)?.modelOverride,
      ).toBe("gemini-4-neon");
    });
  });

  it("keeps a pick the new agent runs, and the message's speed, on the first send after a switch (#3315)", async () => {
    await withTestHarness(async (harness) => {
      const { host, session, thread: first } = seedProviderThread(harness);
      const levels = ["low", "high", "max"] as const;
      const catalogs: Record<string, string[]> = {
        // Antigravity also runs Claude's Opus; Claude's own list omits the [1m] ID its CLI still runs.
        "acp-antigravity": ["gemini-4-neon", "claude-opus-5-5[1m]"],
        "claude-code": ["claude-sonnet-5-5"],
        codex: ["gpt-5.6-sol"],
      };
      const started: Array<Record<string, string>> = [];
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: ({ command }) => {
          if (command.type === "provider.health") return healthAnswer("ready");
          if (command.type === "provider.list_models")
            return catalogAnswer(
              (catalogs[command.providerId] ?? []).map((model) =>
                availableModelFixture({ model, reasoningLevels: [...levels] }),
              ),
            );
          if (command.type === "host.list_files")
            return { ok: true, result: { files: [], truncated: false } };
          if (command.type === "thread.stop")
            return { ok: true, result: { providerCheckpointId: null } };
          if (command.type === "thread.start") {
            const { model, reasoningLevel, serviceTier } = command.options;
            started.push({ model, reasoningLevel, serviceTier });
            return { ok: true, result: { providerThreadId: "new-1" } };
          }
          return { ok: false, errorCode: "ENOENT", errorMessage: "missing" };
        },
      });
      // A Claude thread whose last turn ran Opus [1m] at max, switched as given, then sent `body`.
      const firstSend = async (
        switches: Array<{ providerId: string; model: string }>,
        body: Record<string, unknown>,
      ) => {
        const thread = seedThread(harness.deps, {
          projectId: first.projectId,
          environmentId: first.environmentId,
          providerId: "claude-code",
        });
        seedThreadRuntimeState(harness.deps, {
          environmentId: thread.environmentId!,
          model: "claude-opus-5-5[1m]",
          reasoningLevel: "max",
          providerThreadId: `claude-${thread.id}`,
          threadId: thread.id,
        });
        for (const target of switches)
          expect((await patchThread(harness, thread.id, target)).status).toBe(
            200,
          );
        const sent = await harness.app.request(
          `/api/v1/threads/${thread.id}/send`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              mode: "steer-if-active",
              input: [{ type: "text", text: "follow-up", mentions: [] }],
              ...body,
            }),
          },
        );
        expect(sent.status).toBe(200);
        return started.at(-1);
      };
      const gemini = { providerId: "acp-antigravity", model: "gemini-4-neon" };

      // Back on Claude, the composer's pick of its last model runs again.
      expect(
        await firstSend(
          [gemini, { providerId: "claude-code", model: "claude-sonnet-5-5" }],
          {
            model: "claude-opus-5-5[1m]",
            executionInputSources: { model: "client-preference" },
          },
        ),
      ).toMatchObject({ model: "claude-opus-5-5[1m]" });
      // A model both agents run stays, with its effort.
      expect(
        await firstSend([gemini], {
          model: "claude-opus-5-5[1m]",
          reasoningLevel: "low",
        }),
      ).toMatchObject({ model: "claude-opus-5-5[1m]", reasoningLevel: "low" });
      // Another model only the old agent lists yields too (Claude's list loaded on the switch back above).
      expect(
        await firstSend([gemini], { model: "claude-sonnet-5-5" }),
      ).toMatchObject({ model: "gemini-4-neon" });
      // The old model and its effort drop; the message's own speed runs.
      expect(
        await firstSend([{ providerId: "codex", model: "gpt-5.6-sol" }], {
          model: "claude-opus-5-5[1m]",
          reasoningLevel: "low",
          serviceTier: "fast",
        }),
      ).toEqual({
        model: "gpt-5.6-sol",
        reasoningLevel: "max",
        serviceTier: "fast",
      });
    });
  });

  it("preserves explicit null, model-catalog levels, and saved effort on model-only sends (#2692)", async () => {
    await withTestHarness(async (harness) => {
      const { host, session, thread } = seedProviderThread(
        harness,
        "acp-cursor",
      );
      seedThreadRuntimeState(harness.deps, {
        environmentId: thread.environmentId!,
        model: "glm-5",
        reasoningLevel: "max",
        providerThreadId: "cursor-1",
        threadId: thread.id,
      });
      setThreadExecutionOverride(harness.db, {
        threadId: thread.id,
        modelOverride: null,
        reasoningLevelOverride: "max",
      });
      const sentOptions: Array<{ model: string; reasoningLevel: string }> = [];
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: ({ command }) => {
          if (command.type === "provider.health") return healthAnswer("ready");
          if (command.type === "provider.list_models") {
            return catalogAnswer(
              command.providerId === "acp-grok"
                ? [
                    availableModelFixture({
                      model: "grok-4.5",
                      reasoningLevels: ["low", "medium", "high"],
                      defaultReasoningLevel: "medium",
                    }),
                  ]
                : [
                    availableModelFixture({
                      model: "glm-5",
                      reasoningLevels: ["high", "max"],
                      defaultReasoningLevel: "high",
                    }),
                    availableModelFixture({
                      model: "gpt-5.6-sol",
                      reasoningLevels: [
                        "none",
                        "low",
                        "medium",
                        "high",
                        "xhigh",
                        "max",
                      ],
                      defaultReasoningLevel: "high",
                    }),
                    availableModelFixture({
                      model: "claude-opus-5",
                      reasoningLevels: [
                        "none",
                        "low",
                        "medium",
                        "high",
                        "xhigh",
                        "max",
                      ],
                      defaultReasoningLevel: "high",
                    }),
                    availableModelFixture({
                      model: "composer-2.5",
                      reasoningLevels: ["medium"],
                      defaultReasoningLevel: "medium",
                    }),
                  ],
            );
          }
          if (command.type === "host.list_files")
            return { ok: true, result: { files: [], truncated: false } };
          if (command.type === "thread.stop")
            return { ok: true, result: { providerCheckpointId: null } };
          if (
            command.type === "turn.submit" ||
            command.type === "thread.start"
          ) {
            sentOptions.push({
              model: command.options.model,
              reasoningLevel: command.options.reasoningLevel,
            });
            return {
              ok: true,
              result: { turnId: "t2", providerThreadId: "cursor-1" },
            };
          }
          return { ok: false, errorCode: "ENOENT", errorMessage: "missing" };
        },
      });
      await harness.deps.lifecycleDedupers.providerModelCatalogs.read(
        harness.deps,
        {
          cwd: null,
          hostId: host.id,
          provider: harness.deps.providerRegistry.get("acp-cursor")!.info,
          access: { kind: "picker" },
        },
      );

      // Model-only send runs composer-2.5 at medium without failing against glm-5 or overwriting saved max.
      const tellRes = await harness.app.request(
        `/api/v1/threads/${thread.id}/send`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mode: "steer-if-active",
            model: "composer-2.5",
            input: [{ type: "text", text: "one-off", mentions: [] }],
          }),
        },
      );
      expect(tellRes.status).toBe(200);
      expect(sentOptions).toEqual([
        { model: "composer-2.5", reasoningLevel: "medium" },
      ]);
      expect(getThreadExecutionOverride(harness.db, thread.id)).toEqual({
        modelOverride: null,
        reasoningLevelOverride: "max",
      });

      // Explicit reasoningLevel: null clears the override on harness switch.
      const clearSwitch = await patchThread(harness, thread.id, {
        providerId: "acp-grok",
        model: "grok-4.5",
        reasoningLevel: null,
      });
      expect(clearSwitch.status).toBe(200);
      expect(getThreadExecutionOverride(harness.db, thread.id)).toEqual({
        modelOverride: "grok-4.5",
        reasoningLevelOverride: null,
      });

      // Switching to a model catalog offering `none` succeeds even when the provider ladder omits `none`,
      // stays `none` on flagless send, and stays `none` when changing only the model to another `none`-capable model.
      const noneSwitch = await patchThread(harness, thread.id, {
        providerId: "acp-cursor",
        model: "gpt-5.6-sol",
        reasoningLevel: "none",
      });
      expect(noneSwitch.status).toBe(200);
      expect(getThreadExecutionOverride(harness.db, thread.id)).toEqual({
        modelOverride: "gpt-5.6-sol",
        reasoningLevelOverride: "none",
      });
      const noneDefaults = await harness.app.request(
        `/api/v1/threads/${thread.id}/default-execution-options`,
      );
      expect(await readJson(noneDefaults)).toMatchObject({
        model: "gpt-5.6-sol",
        reasoningLevel: "none",
      });

      const noneSend = await harness.app.request(
        `/api/v1/threads/${thread.id}/send`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mode: "steer-if-active",
            input: [{ type: "text", text: "flagless", mentions: [] }],
          }),
        },
      );
      expect(noneSend.status).toBe(200);
      expect(sentOptions).toEqual([
        { model: "composer-2.5", reasoningLevel: "medium" },
        { model: "gpt-5.6-sol", reasoningLevel: "none" },
      ]);

      const modelOnlySwitch = await patchThread(harness, thread.id, {
        model: "claude-opus-5",
      });
      expect(modelOnlySwitch.status).toBe(200);
      expect(getThreadExecutionOverride(harness.db, thread.id)).toEqual({
        modelOverride: "claude-opus-5",
        reasoningLevelOverride: "none",
      });

      const opusDefaults = await harness.app.request(
        `/api/v1/threads/${thread.id}/default-execution-options`,
      );
      expect(await readJson(opusDefaults)).toMatchObject({
        model: "claude-opus-5",
        reasoningLevel: "none",
      });
    });
  });

  it("carries only resolved answers into the Local switch history and inline summary (#5854)", async () => {
    await withTestHarness(async (harness) => {
      const seeded = seedProviderThread(harness);
      const { thread } = seeded;
      registerSwitchHost(harness, seeded);
      seedThreadRuntimeState(harness.deps, {
        threadId: thread.id,
        environmentId: thread.environmentId,
        providerThreadId: "claude-1",
      });
      for (const [sequence, status] of (["pending", "resolved"] as const).entries()) {
        seedEvent(harness.deps, {
          threadId: thread.id,
          sequence: sequence + 3,
          type: "system/interaction/lifecycle",
          scope: turnScope("turn-1"),
          data: {
            interaction: {
              id: "question",
              origin: { kind: "provider", providerId: "claude-code", providerRequestId: "ask" },
              status,
              statusReason: null,
              payload: createUserQuestionPayload({ prompt: "Where?" }),
              resolution: status === "pending" ? null : createUserAnswerResolution({ freeText: "Only today" }),
            },
          },
        });
      }
      const switched = await patchThread(harness, thread.id, { providerId: "codex", model: "gpt-5" });
      expect(switched.status).toBe(200);
      const [note, file] = pendingHarnessSwitchSeed(harness.db, thread.id)?.input ?? [];
      if (note?.type !== "text" || file?.type !== "localFile") throw new Error("Missing history");
      const history = await readAttachment(harness.deps.config.dataDir, thread.projectId, file.path);
      for (const text of [note.text, history.content.toString()]) {
        expect(text).toContain("## Agent\n\nWhere?\n\n## User\n\nStaging\nOnly today");
        expect(text.match(/Where\?/g)).toHaveLength(1);
        expect(text).not.toContain("Production");
      }
    });
  });

  it("skips switch history for pending Local threads (#2365)", async () => {
    await withTestHarness(async (harness) => {
      const { thread } = seedThreadFixture(harness, {
        thread: { status: "pending" },
      });
      setThreadExecutionOverride(harness.db, {
        threadId: thread.id,
        modelOverride: "gpt-5",
        reasoningLevelOverride: null,
      });
      const prepare = vi.spyOn(harness.db.$client, "prepare");
      try {
        const defaults = await harness.app.request(
          `/api/v1/threads/${thread.id}/default-execution-options`,
        );
        const permissionMode = resolveExistingThreadPermissionMode(
          harness.deps,
          thread.id,
        );
        expect(await readJson(defaults)).toMatchObject({ permissionMode });
        expect(prepare).not.toHaveBeenCalledWith(
          expect.stringContaining("$.metadata.permissionMode"),
        );
      } finally {
        prepare.mockRestore();
      }
    });
  });

  it.each([
    ["pi", null],
    ["acp-opencode", "fork"],
  ] as const)(
    "keeps Full through a first switch to %s despite stale project defaults (#2365)",
    async (providerId, originKind) => {
      await withTestHarness(async (harness) => {
        const seeded = seedThreadFixture(harness, {
          thread: { providerId: "claude-code", originKind },
        });
        const { thread } = seeded;
        registerSwitchHost(harness, seeded);
        setThreadExecutionOverride(harness.db, {
          threadId: thread.id,
          modelOverride: "claude-opus-4-8",
          reasoningLevelOverride: null,
        });
        const target = { providerId, model: "gpt-5" };
        upsertProjectExecutionDefaults(harness.db, {
          projectId: thread.projectId,
          ...target,
          permissionMode: "accept-edits",
          reasoningLevel: "low",
          serviceTier: "default",
        });
        const path = `/api/v1/threads/${thread.id}/default-execution-options`;
        const defaults = async () => readJson(await harness.app.request(path));
        expect(await defaults()).toMatchObject({ permissionMode: "full" });
        const switched = await patchThread(harness, thread.id, target);
        expect(switched.status).toBe(200);
        expect(await defaults()).toMatchObject({
          model: target.model,
          permissionMode: "full",
        });
      });
    },
  );

  it("keeps inherited Auto across switches before the first turn (#2365)", async () => {
    await withTestHarness(async (harness) => {
      const seeded = seedProviderThread(harness);
      const { thread } = seeded;
      registerSwitchHost(harness, seeded);
      upsertProjectExecutionDefaults(harness.db, {
        projectId: thread.projectId,
        providerId: thread.providerId,
        model: "claude-opus-4-8",
        permissionMode: "auto",
        reasoningLevel: "low",
        serviceTier: "default",
      });
      const switchTo = (providerId: string) =>
        patchThread(harness, thread.id, { providerId, model: "gpt-5" });
      expect((await switchTo("pi")).status).toBe(400);
      expect((await switchTo("codex")).status).toBe(200);
      expect((await switchTo("acp-opencode")).status).toBe(400);
      expect(getThread(harness.db, thread.id)?.providerId).toBe("codex");
    });
  });

  it("validates Local permission mode before stopping the old agent and never escalates auto to full", async () => {
    await withTestHarness(async (harness) => {
      const { host, session, thread } = seedProviderThread(
        harness,
        "claude-code",
      );
      seedThreadRuntimeState(harness.deps, {
        environmentId: thread.environmentId!,
        model: "claude-opus-4-8",
        permissionMode: "auto",
        providerThreadId: "claude-1",
        threadId: thread.id,
      });

      let stopCalls = 0;
      const startedModes: string[] = [];
      const listedProviders: string[] = [];
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: ({ command }) => {
          if (command.type === "provider.health") return healthAnswer("ready");
          if (command.type === "provider.list_models") {
            listedProviders.push(command.providerId);
            return catalogAnswer([
              availableModelFixture({ model: "opencode/model-a" }),
              availableModelFixture({ model: "gemini-3-pro" }),
            ]);
          }
          if (command.type === "host.list_files") {
            return { ok: true, result: { files: [], truncated: false } };
          }
          if (command.type === "thread.stop") {
            stopCalls += 1;
            return { ok: true, result: { providerCheckpointId: null } };
          }
          if (command.type === "thread.start") {
            startedModes.push(command.options.permissionMode);
            return { ok: true, result: { providerThreadId: "agy-1" } };
          }
          return { ok: false, errorCode: "ENOENT", errorMessage: "missing" };
        },
      });

      // acp-opencode only supports full: switching from auto must fail before stop and never escalate.
      const rejected = await patchThread(harness, thread.id, {
        providerId: "acp-opencode",
        model: "opencode/model-a",
      });
      expect(rejected.status).toBe(400);
      expect(stopCalls).toBe(0);
      // Nor does it list OpenCode's models first: that starts OpenCode in the thread's folder.
      expect(listedProviders).not.toContain("acp-opencode");
      expect(getThread(harness.db, thread.id)?.providerId).toBe("claude-code");

      // acp-antigravity supports accept-edits and full: auto steps down to accept-edits.
      const steppedDown = await patchThread(harness, thread.id, {
        providerId: "acp-antigravity",
        model: "gemini-3-pro",
        resend: true,
      });
      expect(steppedDown.status).toBe(200);
      expect(stopCalls).toBe(1);
      expect(getThread(harness.db, thread.id)?.providerId).toBe(
        "acp-antigravity",
      );
      expect(startedModes).toEqual(["accept-edits"]);
    });
  });
});
