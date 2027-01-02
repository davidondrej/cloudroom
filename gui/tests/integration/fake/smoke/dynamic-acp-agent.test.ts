import path from "node:path";
import { chmodSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { systemExecutionOptionsResponseSchema } from "@cloudroom/server-contract";
import { describe, expect, it } from "vitest";
import {
  createReuseThread,
  getThread,
  getThreadOutput,
  sendTextMessage,
  stopThread,
} from "../../helpers/api.js";
import {
  waitForEventType,
  waitForHostConnected,
  waitForThreadOutputContaining,
  waitForThreadStatus,
} from "../../helpers/assertions.js";
import { withHarness, type IntegrationHarness } from "../../helpers/harness.js";
import { registerConfiguredAcpProvider } from "../../../../apps/server/test/helpers/provider-registry.js";
import { scaleTimeoutMs } from "../../helpers/time.js";
import {
  createProjectFixture,
  createReadyThread,
  DEFAULT_TIMEOUT_MS,
  TURN_TIMEOUT_MS,
} from "./shared.js";

const DYNAMIC_ACP_TEST_TIMEOUT_MS = scaleTimeoutMs(120_000);

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../fixtures/dynamic-acp-agent.mjs",
);
chmodSync(fixturePath, 0o755);

async function registerDynamicAcpAgents(
  harness: IntegrationHarness,
): Promise<void> {
  const registry = harness.server.providerRegistry;
  await registerConfiguredAcpProvider(registry, {
    id: "smoke",
    displayName: "Smoke ACP",
    command: fixturePath,
    args: [],
    env: { ROOM_DYNAMIC_ACP_SMOKE: "thread" },
    modelCli: {
      listArgs: ["--list-models"],
      selectFlag: "--model",
      primaryModels: ["bb-dynamic-smoke-medium"],
    },
  });
  await registerConfiguredAcpProvider(registry, {
    id: "nomodelcli",
    displayName: "No Model CLI ACP",
    command: fixturePath,
    args: [],
    env: {},
  });
}

describe.sequential("dynamic ACP integration smoke", () => {
  it("keeps a turn stoppable when a steer requires a different permission mode", () =>
    withHarness(async (harness) => {
      const { api } = harness;
      await registerConfiguredAcpProvider(harness.server.providerRegistry, {
        id: "gated",
        displayName: "Gated ACP",
        command: path.resolve(
          import.meta.dirname,
          "../../../../packages/provider-bridge-acp/src/bridge/fake-acp-agent.mjs",
        ),
        permissionCli: { full: ["--always-approve"] },
      });
      const project = await createProjectFixture(harness, "ACP steer");
      const { thread: parent, environment } = await createReadyThread(harness, {
        projectId: project.id,
        workspace: { type: "unmanaged", path: harness.repoDir },
      });
      const { id } = await createReuseThread(api, {
        parentThreadId: parent.id,
        environmentId: environment.id,
        projectId: project.id,
        providerId: "acp-gated",
        execution: { model: "acp-default", permissionMode: "accept-edits" },
        input: [{ type: "text", text: "hang", mentions: [] }],
      });
      await waitForThreadStatus(api, id, "active", TURN_TIMEOUT_MS);
      const tell = () =>
        api.threads[":id"].send.$post({
          param: { id },
          json: {
            senderThreadId: parent.id,
            mode: "steer-if-active",
            input: [
              { type: "text", text: "request-titled-permission", mentions: [] },
            ],
            permissionMode: "full",
          },
        });
      expect((await tell()).status).toBe(200);
      const rejection = await waitForEventType(api, id, "client/turn/rejected");
      expect(rejection.data).toMatchObject({
        message: expect.stringContaining("permission mode"),
      });
      expect((await getThread(api, id)).status).toBe("active");
      const output = await api.threads[":id"].output.$get({ param: { id } });
      expect((await output.json()).error).toContain("message was not sent");
      await waitForThreadOutputContaining(
        api,
        parent.id,
        "message was not sent",
      );

      await stopThread(api, id);
      await waitForThreadStatus(api, id, "idle", TURN_TIMEOUT_MS);
      expect((await tell()).status).toBe(200);
      await waitForThreadOutputContaining(
        api,
        id,
        "permission:yes",
        TURN_TIMEOUT_MS,
      );
    }));

  it(
    "spawns configured ACP agents for model list, start, submit, and lazy resume",
    () =>
      withHarness(async (harness) => {
        await registerDynamicAcpAgents(harness);

        const providersResponse = await harness.api.system.providers.$get({});
        expect(providersResponse.status).toBe(200);
        const providers = await providersResponse.json();
        expect(providers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: "acp-smoke",
              displayName: "Smoke ACP",
            }),
            expect.objectContaining({
              id: "acp-nomodelcli",
              displayName: "No Model CLI ACP",
            }),
          ]),
        );

        const listedModelsResponse = await harness.api.system[
          "execution-options"
        ].$get({
          query: { hostId: harness.hostId, providerId: "acp-smoke" },
        });
        expect(listedModelsResponse.status).toBe(200);
        const listedOptions = systemExecutionOptionsResponseSchema.parse(
          await listedModelsResponse.json(),
        );
        expect(listedOptions.modelLoadError).toBeNull();
        expect(listedOptions.providers).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: "acp-smoke",
              displayName: "Smoke ACP",
            }),
          ]),
        );
        expect(listedOptions.models.map((model) => model.model)).toContain(
          "bb-dynamic-smoke-medium",
        );

        const defaultModelsResponse = await harness.api.system[
          "execution-options"
        ].$get({
          query: { hostId: harness.hostId, providerId: "acp-nomodelcli" },
        });
        expect(defaultModelsResponse.status).toBe(200);
        const defaultOptions = systemExecutionOptionsResponseSchema.parse(
          await defaultModelsResponse.json(),
        );
        expect(defaultOptions.modelLoadError).toBeNull();
        expect(defaultOptions.models.map((model) => model.model)).toEqual([
          "bb-dynamic-acp-native-default",
          "bb-dynamic-acp-native-strong",
        ]);
        expect(defaultOptions.models.map((model) => model.model)).not.toEqual([
          "acp-default",
        ]);

        const project = await createProjectFixture(
          harness,
          "Dynamic ACP Smoke",
        );
        const { thread: nativeThread } = await createReadyThread(harness, {
          execution: {
            model: "bb-dynamic-acp-native-strong",
            reasoningLevel: "medium",
            permissionMode: "accept-edits",
          },
          input: [{ type: "text", text: "native selection", mentions: [] }],
          projectId: project.id,
          providerId: "acp-nomodelcli",
          workspace: {
            type: "unmanaged",
            path: harness.repoDir,
          },
        });

        await waitForThreadOutputContaining(
          harness.api,
          nativeThread.id,
          "dynamic-acp:model=bb-dynamic-acp-native-strong:native selection",
          TURN_TIMEOUT_MS,
        );

        const { thread } = await createReadyThread(harness, {
          execution: {
            model: "bb-dynamic-smoke-medium",
            reasoningLevel: "medium",
            permissionMode: "accept-edits",
          },
          input: [{ type: "text", text: "start launch spec", mentions: [] }],
          projectId: project.id,
          providerId: "acp-smoke",
          workspace: {
            type: "unmanaged",
            path: harness.repoDir,
          },
        });

        await waitForThreadOutputContaining(
          harness.api,
          thread.id,
          "dynamic-acp:model=bb-dynamic-smoke-medium:start launch spec",
          TURN_TIMEOUT_MS,
        );

        await sendTextMessage(harness.api, thread.id, {
          execution: {
            model: "bb-dynamic-smoke-medium",
            reasoningLevel: "medium",
            permissionMode: "accept-edits",
          },
          text: "submit launch spec",
        });
        await waitForThreadOutputContaining(
          harness.api,
          thread.id,
          "dynamic-acp:model=bb-dynamic-smoke-medium:submit launch spec",
          TURN_TIMEOUT_MS,
        );
        await waitForThreadStatus(
          harness.api,
          thread.id,
          "idle",
          TURN_TIMEOUT_MS,
        );

        await harness.restartDaemon("dynamic-acp-resume");
        await waitForHostConnected(harness.api, DEFAULT_TIMEOUT_MS);

        await sendTextMessage(harness.api, thread.id, {
          execution: {
            model: "bb-dynamic-smoke-medium",
            reasoningLevel: "medium",
            permissionMode: "accept-edits",
          },
          text: "resume launch spec",
        });
        await waitForThreadOutputContaining(
          harness.api,
          thread.id,
          "dynamic-acp:model=bb-dynamic-smoke-medium:resume launch spec",
          TURN_TIMEOUT_MS,
        );

        const output = await getThreadOutput(harness.api, thread.id);
        expect(output).toContain(
          "dynamic-acp:model=bb-dynamic-smoke-medium:resume launch spec",
        );
      }),
    DYNAMIC_ACP_TEST_TIMEOUT_MS,
  );
});
