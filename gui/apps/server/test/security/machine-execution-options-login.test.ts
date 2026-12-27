import { CALLER_TOKEN_HEADER } from "@cloudroom/config/caller-proof";
import {
  getAppSettings,
  getStoredProviderModelCatalog,
  setAppSettings,
} from "@cloudroom/db";
import type { HostDaemonOnlineRpcRequestMessage } from "@cloudroom/host-daemon-contract";
import { createDeferredPromise } from "@cloudroom/test-helpers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { setPluginAgentContributions } from "../../src/services/plugins/plugin-agent-contributions.js";
import { resolveSystemExecutionOptions } from "../../src/services/system/execution-options.js";
import { availableModelFixture } from "../helpers/available-models.js";
import { registerHostRpcResponder } from "../helpers/host-rpc.js";
import { readJson } from "../helpers/json.js";
import {
  capturePushes,
  catalogAnswer,
  errorAnswer,
  healthAnswer,
  installCatalogStore,
  modelList,
  settleTimers,
} from "../helpers/provider-model-catalogs.js";
import {
  seedEnvironment,
  seedHost,
  seedHostSession,
  seedPrimaryHost,
  seedProjectWithSource,
  seedSession,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const API = "/api/v1";
const BASE_NOW = 1_800_000_000_000;

type ListModelsCommand = Extract<
  HostDaemonOnlineRpcRequestMessage["command"],
  { type: "provider.list_models" }
>;

function machineHeaders(harness: TestAppHarness, machineId: string) {
  return {
    [CALLER_TOKEN_HEADER]: harness.deps.callerProofs.issueInternal(),
    "x-room-gate-auth": "machine",
    "x-room-gate-machine-id": machineId,
    "content-type": "application/json",
  };
}

function seedRemoteHostSession(
  harness: TestAppHarness,
  args: { id: string; connectMachineId: string },
) {
  const host = seedHost(harness.deps, {
    id: args.id,
    connectMachineId: args.connectMachineId,
  });
  const session = seedSession(harness.deps, host.id);
  return { host, session };
}

function installOwnerProviderLogins(
  harness: TestAppHarness,
  tokens: {
    claudeToken?: string;
    codexToken?: string;
    codexAccountId?: string;
    cursorKey?: string;
  },
) {
  const resolveProviderEnv = vi.fn(
    async (args: { providerId: string }) => {
      if (args.providerId === "claude-code" && tokens.claudeToken) {
        return {
          entries: [
            {
              name: "CLAUDE_CODE_OAUTH_TOKEN",
              value: tokens.claudeToken,
              source: { plugin: "accounts" },
              reason: "Cloudroom account owner@example.com",
            },
          ],
        };
      }
      if (args.providerId === "acp-cursor" && tokens.cursorKey) {
        return {
          entries: [
            {
              name: "CURSOR_API_KEY",
              value: tokens.cursorKey,
              source: { plugin: "accounts" },
              reason: "Cloudroom account owner@example.com",
            },
          ],
        };
      }
      return { entries: [] };
    },
  );
  setPluginAgentContributions({
    listSkillRootContributions: () => [],
    listAgentTools: () => [],
    listInstructionContributions: () => [],
    findAgentTool: () => undefined,
    invokeAgentTool: async () => {
      throw new Error("unexpected tool call");
    },
    resolveMention: async () => ({ ok: false, error: "unused" }),
    resolveProviderEnv,
  });
  const codexEnv = vi
    .spyOn(cloudroom(harness.deps).codexAccounts, "environment")
    .mockImplementation(async () =>
      tokens.codexToken
        ? [
            {
              name: "CLOUDROOM_CODEX_ACCESS_TOKEN",
              value: tokens.codexToken,
              source: { core: "machine-environment" as const },
              reason: "Cloudroom Codex account",
            },
            {
              name: "CLOUDROOM_CODEX_ACCOUNT_ID",
              value: tokens.codexAccountId ?? "acct-1",
              source: { core: "machine-environment" as const },
              reason: "Cloudroom Codex account",
            },
          ]
        : [],
    );
  return { resolveProviderEnv, codexEnv };
}

afterEach(() => {
  setPluginAgentContributions(undefined);
  vi.restoreAllMocks();
});

describe("Machine GET /api/v1/system/execution-options login isolation (#4859)", () => {
  it("never pushes owner Claude, Codex, or Cursor login tokens on machine execution-options lookups or account switches", async () => {
    await withTestHarness(async (harness) => {
      installCatalogStore(harness, { clock: { now: BASE_NOW } });
      const { host: primary } = seedHostSession(harness.deps, {
        id: "host_primary_4859",
      });
      seedPrimaryHost(harness.deps, primary.id);
      const { host: remote, session: remoteSession } = seedRemoteHostSession(
        harness,
        {
          id: "host_remote_zero_projects",
          connectMachineId: "machine_remote_zero",
        },
      );
      const tokens = {
        claudeToken: "sk-ant-oat01-owner-secret",
        codexToken: "codex-access-token-account-1",
        codexAccountId: "acct-1",
        cursorKey: "cursor-api-key-owner-secret",
      };
      const { resolveProviderEnv, codexEnv } = installOwnerProviderLogins(
        harness,
        tokens,
      );

      const listRequests: ListModelsCommand[] = [];
      registerHostRpcResponder(harness, {
        hostId: remote.id,
        sessionId: remoteSession.id,
        handle: (request) => {
          if (request.command.type === "provider.health") {
            return healthAnswer("not_installed");
          }
          if (request.command.type === "provider.list_models") {
            listRequests.push(request.command);
            return catalogAnswer(modelList(`${request.command.providerId}-own`));
          }
          throw new Error(`Unexpected RPC ${request.command.type}`);
        },
      });

      const headers = machineHeaders(harness, "machine_remote_zero");

      for (const providerId of ["claude-code", "codex", "acp-cursor"]) {
        const res = await harness.app.request(
          `${API}/system/execution-options?providerId=${providerId}`,
          { method: "GET", headers },
        );
        expect(res.status, providerId).toBe(200);
      }

      // Switching the owner's Codex account on Mac must not push the new token or re-probe on machine polls.
      tokens.codexToken = "codex-access-token-account-2";
      tokens.codexAccountId = "acct-2";
      const secondCodex = await harness.app.request(
        `${API}/system/execution-options?providerId=codex`,
        { method: "GET", headers },
      );
      expect(secondCodex.status).toBe(200);

      expect(resolveProviderEnv).not.toHaveBeenCalled();
      expect(codexEnv).not.toHaveBeenCalled();
      expect(listRequests).toHaveLength(3);
      for (const req of listRequests) {
        expect(req.env).toEqual({});
      }

      // Owner-originated picker on the same remote host still sends the owner's selected login.
      const ownerRes = await harness.app.request(
        `${API}/system/execution-options?hostId=${remote.id}&providerId=codex`,
        { method: "GET" },
      );
      expect(ownerRes.status).toBe(200);
      const ownerCodexRequest = listRequests.at(-1);
      expect(ownerCodexRequest).toMatchObject({
        providerId: "codex",
        env: {
          CLOUDROOM_CODEX_ACCESS_TOKEN: "codex-access-token-account-2",
          CLOUDROOM_CODEX_ACCOUNT_ID: "acct-2",
        },
      });
    });
  });

  it("does not dispatch provider.list_models for hidden or uninstalled providers on machine lookups or before health checks", async () => {
    await withTestHarness(async (harness) => {
      installCatalogStore(harness, { clock: { now: BASE_NOW } });
      const { host: primary } = seedHostSession(harness.deps, {
        id: "host_primary_hidden_4859",
      });
      seedPrimaryHost(harness.deps, primary.id);
      const { host: remote, session: remoteSession } = seedRemoteHostSession(
        harness,
        {
          id: "host_remote_hidden_4859",
          connectMachineId: "machine_remote_hidden",
        },
      );
      setAppSettings(harness.db, {
        ...getAppSettings(harness.db),
        hiddenProviderIds: ["claude-code"],
      });
      installOwnerProviderLogins(harness, {
        claudeToken: "sk-ant-oat01-hidden-secret",
      });

      const listRequests: ListModelsCommand[] = [];
      const healthStarted = createDeferredPromise<void>();
      const healthGate = createDeferredPromise<void>();
      registerHostRpcResponder(harness, {
        hostId: remote.id,
        sessionId: remoteSession.id,
        handle: async (request) => {
          if (request.command.type === "provider.health") {
            if (request.command.providerId === "acp-opencode") {
              healthStarted.resolve();
              await healthGate.promise;
            }
            return healthAnswer("not_installed");
          }
          if (request.command.type === "provider.list_models") {
            listRequests.push(request.command);
            return catalogAnswer(modelList("should-not-run"));
          }
          throw new Error(`Unexpected RPC ${request.command.type}`);
        },
      });

      const headers = machineHeaders(harness, "machine_remote_hidden");
      const uninstalledMachineCall = harness.app.request(
        `${API}/system/execution-options?providerId=acp-opencode`,
        { method: "GET", headers },
      );
      await healthStarted.promise;
      // Must not start provider.list_models before provider.health completes.
      expect(listRequests).toHaveLength(0);
      healthGate.resolve();
      const uninstalledRes = await uninstalledMachineCall;
      expect(uninstalledRes.status).toBe(200);
      expect(await readJson(uninstalledRes)).toMatchObject({
        models: [],
        modelLoadError: null,
      });

      const hiddenRes = await harness.app.request(
        `${API}/system/execution-options?providerId=claude-code`,
        { method: "GET", headers },
      );
      expect(hiddenRes.status).toBe(200);
      expect(await readJson(hiddenRes)).toMatchObject({
        models: [],
        modelLoadError: null,
      });
      expect(listRequests).toHaveLength(0);
    });
  });

  it("isolates machine model lookups from the owner cache, SQLite catalog, and picker notifications while reusing matching empty-login catalogs", async () => {
    await withTestHarness(async (harness) => {
      const clock = { now: BASE_NOW };
      installCatalogStore(harness, { clock });
      const { host: primary } = seedHostSession(harness.deps, {
        id: "host_primary_cache_4859",
      });
      seedPrimaryHost(harness.deps, primary.id);
      const { host: remote, session: remoteSession } = seedRemoteHostSession(
        harness,
        {
          id: "host_remote_cache_4859",
          connectMachineId: "machine_remote_cache",
        },
      );
      installOwnerProviderLogins(harness, {
        codexToken: "owner-codex-token",
        codexAccountId: "acct-owner",
      });

      const listRequests: ListModelsCommand[] = [];
      registerHostRpcResponder(harness, {
        hostId: remote.id,
        sessionId: remoteSession.id,
        handle: (request) => {
          if (request.command.type === "provider.health") {
            return healthAnswer("not_installed");
          }
          if (request.command.type === "provider.list_models") {
            listRequests.push(request.command);
            if (request.command.providerId === "codex") {
              if (request.command.env?.CLOUDROOM_CODEX_ACCESS_TOKEN) {
                return catalogAnswer(modelList("gpt-6.2-sol"));
              }
              return errorAnswer("auth_required");
            }
            return catalogAnswer(modelList(`${request.command.providerId}-m1`));
          }
          throw new Error(`Unexpected RPC ${request.command.type}`);
        },
      });

      // Owner loads Codex (with owner token) and Pi (with empty env).
      const ownerCodex = await resolveSystemExecutionOptions(harness.deps, {
        hostId: remote.id,
        providerId: "codex",
      });
      expect(ownerCodex.models.map((m) => m.model)).toEqual(["gpt-6.2-sol"]);

      const ownerPi = await resolveSystemExecutionOptions(harness.deps, {
        hostId: remote.id,
        providerId: "pi",
      });
      expect(ownerPi.models.map((m) => m.model)).toEqual(["pi-m1"]);
      await settleTimers();

      const pushes = capturePushes(harness);
      const headers = machineHeaders(harness, "machine_remote_cache");
      const beforeMachineCount = listRequests.length;

      // Machine lookup for Pi reuses the fresh empty-login owner catalog without another RPC.
      const machinePi = await harness.app.request(
        `${API}/system/execution-options?providerId=pi`,
        { method: "GET", headers },
      );
      expect(machinePi.status).toBe(200);
      expect(await readJson(machinePi)).toMatchObject({
        models: [expect.objectContaining({ model: "pi-m1" })],
      });
      expect(listRequests).toHaveLength(beforeMachineCount);

      // Machine lookup for Codex fails auth_required with env: {}, without poisoning owner's cache, SQLite, or picker.
      const machineCodex = await harness.app.request(
        `${API}/system/execution-options?providerId=codex`,
        { method: "GET", headers },
      );
      expect(machineCodex.status).toBe(200);
      expect(await readJson(machineCodex)).toMatchObject({
        modelLoadError: { providerId: "codex", code: "auth_required" },
      });
      await settleTimers();
      expect(pushes).toEqual([]);

      // Owner's cached Codex catalog and SQLite row remain intact without re-probing.
      const ownerCodexAfter = await resolveSystemExecutionOptions(harness.deps, {
        hostId: remote.id,
        providerId: "codex",
      });
      expect(ownerCodexAfter.models.map((m) => m.model)).toEqual([
        "gpt-6.2-sol",
      ]);
      expect(ownerCodexAfter.modelLoadError).toBeNull();
      expect(
        getStoredProviderModelCatalog(harness.db, {
          hostId: remote.id,
          providerId: "codex",
          scopeKey: "",
        })?.modelsJson,
      ).toContain("gpt-6.2-sol");
    });
  });

  it("resolves bare family names on Local thread create against the selected account, keeps retries idempotent, respects exact IDs, and fails on timeout", async () => {
    await withTestHarness(async (harness) => {
      installCatalogStore(harness, { clock: { now: BASE_NOW } });
      const { host: primary } = seedHostSession(harness.deps, {
        id: "host_primary_family_4859",
      });
      seedPrimaryHost(harness.deps, primary.id);
      const { host: remote, session: remoteSession } = seedRemoteHostSession(
        harness,
        {
          id: "host_remote_family_4859",
          connectMachineId: "machine_remote_family",
        },
      );
      const { project } = seedProjectWithSource(harness.deps, {
        hostId: remote.id,
        path: "/tmp/remote-family-project",
      });
      const remoteEnv = seedEnvironment(harness.deps, {
        hostId: remote.id,
        projectId: project.id,
        path: "/tmp/remote-family-project",
      });
      const tokens = {
        codexToken: "owner-codex-v61-token",
        codexAccountId: "acct-v61",
      };
      installOwnerProviderLogins(harness, tokens);

      let timeoutCodex = false;
      const listRequests: ListModelsCommand[] = [];
      registerHostRpcResponder(harness, {
        hostId: remote.id,
        sessionId: remoteSession.id,
        handle: (request) => {
          if (request.command.type === "provider.health") {
            return healthAnswer("not_installed");
          }
          if (request.command.type === "provider.list_models") {
            listRequests.push(request.command);
            if (timeoutCodex) {
              return errorAnswer("command_timeout");
            }
            if (
              request.command.env?.CLOUDROOM_CODEX_ACCESS_TOKEN ===
              "owner-codex-v62-token"
            ) {
              return catalogAnswer([
                availableModelFixture({ model: "gpt-6.1-sol" }),
                availableModelFixture({ model: "gpt-6.2-sol", isDefault: true }),
              ]);
            }
            return catalogAnswer([
              availableModelFixture({ model: "gpt-6.1-sol", isDefault: true }),
            ]);
          }
          return { ok: true, result: { ok: true } as never };
        },
      });

      const headers = machineHeaders(harness, "machine_remote_family");
      const postCreate = (body: Record<string, unknown>) =>
        harness.app.request(`${API}/threads`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            origin: "cli",
            projectId: project.id,
            providerId: "codex",
            input: [{ type: "text", text: "Hello from remote" }],
            environment: { type: "reuse", environmentId: remoteEnv.id },
            ...body,
          }),
        });
      const readExecution = async (threadId: string) =>
        (await readJson(
          await harness.app.request(
            `${API}/threads/${threadId}/default-execution-options`,
            { method: "GET", headers },
          ),
        )) as { model: string };

      // Warm owner cache on Account 1 (gpt-6.1-sol), then switch owner to Account 2 (gpt-6.2-sol).
      const ownerV61 = await resolveSystemExecutionOptions(harness.deps, {
        hostId: remote.id,
        providerId: "codex",
      });
      expect(ownerV61.models.map((m) => m.model)).toEqual(["gpt-6.1-sol"]);
      tokens.codexToken = "owner-codex-v62-token";
      tokens.codexAccountId = "acct-v62";

      // Bare family "sol" resolves against the newly selected account (6.2), not Account 1 or the machine's local CLI (6.1).
      const familyRes = await postCreate({
        requestId: "req-sol-1",
        model: "sol",
      });
      expect(familyRes.status, await familyRes.clone().text()).toBe(201);
      const familyThread = (await readJson(familyRes)) as { id: string };
      expect(await readExecution(familyThread.id)).toMatchObject({
        model: "gpt-6.2-sol",
      });

      // Second bare family create while Account 2's catalog is fresh does not repeat discovery.
      const beforeCachedFamily = listRequests.length;
      const secondFamilyRes = await postCreate({
        requestId: "req-sol-2",
        model: "sol",
      });
      expect(secondFamilyRes.status).toBe(201);
      expect(listRequests).toHaveLength(beforeCachedFamily);

      // Identical retry with requestId and bare "sol" returns the same thread (not 409).
      const retryRes = await postCreate({
        requestId: "req-sol-1",
        model: "sol",
      });
      expect(retryRes.status).toBe(201);
      expect((await readJson(retryRes)) as { id: string }).toMatchObject({
        id: familyThread.id,
      });

      // Conflicting retry with a different family or exact model ID returns 409.
      expect(
        (await postCreate({ requestId: "req-sol-1", model: "astra" })).status,
      ).toBe(409);
      expect(
        (await postCreate({ requestId: "req-sol-1", model: "gpt-6.2-sol" }))
          .status,
      ).toBe(409);

      // Exact model ID "gpt-6.1-sol" is respected without upgrading to 6.2.
      const exactRes = await postCreate({
        requestId: "req-exact-61",
        model: "gpt-6.1-sol",
      });
      expect(exactRes.status, await exactRes.clone().text()).toBe(201);
      const exactThread = (await readJson(exactRes)) as { id: string };
      expect(await readExecution(exactThread.id)).toMatchObject({
        model: "gpt-6.1-sol",
      });
      // Reusing an exact-model requestId with a bare family conflicts.
      expect(
        (await postCreate({ requestId: "req-exact-61", model: "sol" })).status,
      ).toBe(409);

      // Timeout while resolving a bare family fails with 503 instead of creating a thread with literal "sol".
      harness.deps.lifecycleDedupers.providerModelCatalogs.forgetHost(
        harness.deps,
        remote.id,
      );
      timeoutCodex = true;
      const timeoutRes = await postCreate({
        requestId: "req-sol-timeout",
        model: "sol",
      });
      expect(timeoutRes.status).toBe(503);

      // Retrying the timed-out request with the same requestId and bare "sol" succeeds once discovery recovers.
      timeoutCodex = false;
      const recoveredRes = await postCreate({
        requestId: "req-sol-timeout",
        model: "sol",
      });
      expect(recoveredRes.status, await recoveredRes.clone().text()).toBe(201);
      const recoveredThread = (await readJson(recoveredRes)) as { id: string };
      expect(await readExecution(recoveredThread.id)).toMatchObject({
        model: "gpt-6.2-sol",
      });
    });
  });
});
