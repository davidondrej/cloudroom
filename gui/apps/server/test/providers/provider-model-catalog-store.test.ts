import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getAppSettings,
  getStoredProviderModelCatalog,
  setAppSettings,
  updateHost,
} from "@cloudroom/db";
import {
  unofferedModelMessage,
  type JsonValue,
  type ProviderFork,
} from "@cloudroom/domain";
import type { HostDaemonOnlineRpcRequestMessage } from "@cloudroom/host-daemon-contract";
import { createDeferredPromise } from "@cloudroom/test-helpers";
import { describe, expect, it, vi } from "vitest";
import * as hostEnvironment from "../../src/services/hosts/host-environment.js";
import {
  resolveSystemExecutionOptions,
  resolveSystemProviderModels,
  restartSystemModelDiscovery,
} from "../../src/services/system/execution-options.js";
import { resolveBridgeLaunchForProviderId } from "../../src/services/system/provider-bridge-launch.js";
import { applyThreadExecutionOverride } from "../../src/services/threads/thread-execution-override.js";
import { availableModelFixture } from "../helpers/available-models.js";
import {
  registerHostRpcResponder,
  type HostRpcHandlerResult,
} from "../helpers/host-rpc.js";
import {
  captureLogLines,
  capturePushes,
  catalogAnswer,
  errorAnswer,
  healthAnswer,
  installCatalogStore,
  modelList,
  requireRegistration,
  settleTimers,
} from "../helpers/provider-model-catalogs.js";
import {
  seedEnvironment,
  seedHostSession,
  seedPrimaryHost,
  seedProjectWithSource,
  seedSession,
  seedThread,
} from "../helpers/seed.js";
import { withTestHarness, type TestAppHarness } from "../helpers/test-app.js";

const BASE_NOW = 1_800_000_000_000;
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const SETTLED = "Provider model catalog refresh settled";

type ListModelsCommand = Extract<
  HostDaemonOnlineRpcRequestMessage["command"],
  { type: "provider.list_models" }
>;

type ListModelsAnswer = (
  command: ListModelsCommand,
) => HostRpcHandlerResult | Promise<HostRpcHandlerResult>;

function setupCatalogHost(
  harness: TestAppHarness,
  args: { id: string; memoryEntryLimit?: number },
) {
  const clock = { now: BASE_NOW };
  const store = installCatalogStore(harness, {
    clock,
    memoryEntryLimit: args.memoryEntryLimit,
  });
  const { host, session } = seedHostSession(harness.deps, { id: args.id });
  let answer: ListModelsAnswer = (command) =>
    catalogAnswer(modelList(`${command.providerId}-model`));
  const connect = (sessionId: string) => {
    const responder = registerHostRpcResponder(harness, {
      hostId: host.id,
      sessionId,
      handle: (request) => {
        switch (request.command.type) {
          case "provider.health":
            return healthAnswer("not_installed");
          case "provider.list_models":
            return answer(request.command);
          case "provider.installation.run":
            return {
              ok: true,
              result: {
                events: [
                  {
                    type: "completed",
                    provider: request.command.providerId,
                    exitCode: 0,
                    signal: null,
                    success: true,
                  },
                ],
              },
            };
          default:
            throw new Error(`Unexpected RPC command ${request.command.type}`);
        }
      },
    });
    return (providerId?: string): ListModelsCommand[] =>
      responder.requests.flatMap((request) =>
        request.command.type === "provider.list_models" &&
        (providerId === undefined || request.command.providerId === providerId)
          ? [request.command]
          : [],
      );
  };
  return {
    clock,
    store,
    hostId: host.id,
    sessionId: session.id,
    connect,
    listRequests: connect(session.id),
    setAnswer(next: ListModelsAnswer) {
      answer = next;
    },
    read(providerId: string, environmentId?: string) {
      return resolveSystemExecutionOptions(
        harness.deps,
        environmentId === undefined
          ? { hostId: host.id, providerId }
          : { environmentId, providerId },
      );
    },
  };
}

function reloadSettings(harness: TestAppHarness) {
  return harness.app.request("/api/v1/system/config/reload", {
    method: "POST",
  });
}

function modelIds(response: { models: readonly { model: string }[] }) {
  return response.models.map((model) => model.model);
}

function fallbackModelIds(harness: TestAppHarness, providerId: string) {
  const ids = requireRegistration(harness, providerId).fallbackModels.map(
    (model) => model.model,
  );
  expect(ids.length).toBeGreaterThan(0);
  return ids;
}

function registerCatalogProbe(
  harness: TestAppHarness,
  args: {
    bridgeOptions?: Readonly<Record<string, JsonValue>>;
    fork?: ProviderFork;
  },
) {
  const base = requireRegistration(harness, "claude-code");
  return harness.deps.providerRegistry.register({
    ...base,
    info: { ...base.info, id: "catalog-probe" },
    bridgeOptions: args.bridgeOptions ?? base.bridgeOptions,
    serverCapabilities: {
      ...base.serverCapabilities,
      fork: args.fork ?? base.serverCapabilities.fork,
    },
  });
}

function seedEnvironmentPath(
  harness: TestAppHarness,
  hostId: string,
  path: string,
): string {
  const { project } = seedProjectWithSource(harness.deps, { hostId, path });
  return seedEnvironment(harness.deps, { hostId, projectId: project.id, path })
    .id;
}

describe("provider model catalog store", () => {
  it("keeps catalogs across a daemon reconnect, an unrelated registration and a capability-only re-registration", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-catalog-identity" });
      const probe = registerCatalogProbe(harness, {});
      const fork = resolveBridgeLaunchForProviderId(
        harness.deps,
        "catalog-probe",
      )?.capabilities.fork;
      await host.read("codex");
      await host.read("catalog-probe");

      harness.hub.unregisterDaemon(host.sessionId);
      const nextRequests = host.connect(
        seedSession(harness.deps, host.hostId).id,
      );
      const codex = requireRegistration(harness, "codex");
      harness.deps.providerRegistry.register({
        ...codex,
        pluginId: "unrelated-plugin",
        info: { ...codex.info, id: "unrelated-provider" },
      });
      probe.dispose();
      registerCatalogProbe(harness, { fork: fork === "none" ? "tip" : "none" });
      expect(
        resolveBridgeLaunchForProviderId(harness.deps, "catalog-probe")
          ?.capabilities.fork,
      ).not.toBe(fork);

      expect(modelIds(await host.read("codex"))).toEqual(["codex-model"]);
      expect(modelIds(await host.read("catalog-probe"))).toEqual([
        "catalog-probe-model",
      ]);
      expect(nextRequests()).toHaveLength(0);
    });
  });

  it("treats a fingerprint change as a missing catalog and never serves the old models", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, {
        id: "host-catalog-fingerprint",
      });
      await host.read("claude-code");
      const artifact = harness.deps.pluginHostArtifacts.get(
        "provider-claude-code",
      );
      if (artifact === undefined) {
        throw new Error("Missing claude-code artifact");
      }
      harness.deps.pluginHostArtifacts.set("provider-claude-code", {
        ...artifact,
        digest: "b".repeat(64),
      });
      host.setAnswer(() => errorAnswer("command_failed"));

      const response = await host.read("claude-code");
      expect(response.modelLoadError).toEqual({
        providerId: "claude-code",
        code: "failed",
        canRestart: true,
        detail: "model list command_failed",
      });
      expect(modelIds(response)).toEqual(
        fallbackModelIds(harness, "claude-code"),
      );
      expect(host.listRequests()).toHaveLength(2);
    });
  });

  it("serves a stale catalog at once with one background refresh and pushes only when the list changes", async () => {
    await withTestHarness(async (harness) => {
      const logLines = captureLogLines(harness);
      const host = setupCatalogHost(harness, { id: "host-catalog-stale" });
      await host.read("claude-code");
      await settleTimers();
      const pushes = capturePushes(harness);
      const held = createDeferredPromise<HostRpcHandlerResult>();

      host.clock.now += 10 * MINUTE;
      host.setAnswer(() => held.promise);
      const [first, second] = await Promise.all([
        host.read("claude-code"),
        host.read("claude-code"),
      ]);
      expect(modelIds(first)).toEqual(["claude-code-model"]);
      expect(modelIds(second)).toEqual(["claude-code-model"]);
      expect(host.listRequests()).toHaveLength(2);
      held.resolve(catalogAnswer(modelList("claude-next")));
      await vi.waitFor(async () => {
        expect(modelIds(await host.read("claude-code"))).toEqual([
          "claude-next",
        ]);
      });
      await settleTimers();
      expect(pushes).toEqual([host.hostId]);

      host.clock.now += 10 * MINUTE;
      host.setAnswer(() => catalogAnswer(modelList("claude-next")));
      await host.read("claude-code");
      await vi.waitFor(() => {
        expect(host.listRequests()).toHaveLength(3);
      });
      await settleTimers();
      expect(pushes).toEqual([host.hostId]);
      expect(
        logLines(SETTLED).map(({ level, outcome, changed }) => [
          level,
          outcome,
          changed,
        ]),
      ).toEqual([
        ["info", "success", true],
        ["info", "success", true],
        ["info", "success", false],
      ]);
      expect(logLines(SETTLED)[0]).toMatchObject({
        hostId: host.hostId,
        providerId: "claude-code",
        scope: "host",
        modelCount: 1,
        durationMs: expect.any(Number),
      });
    });
  });

  it("lists Pi on this computer again after 5 s, so a local server's model switch shows on the next read (#3978)", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-catalog-local-pi" });
      let answer = () => catalogAnswer(modelList("qwen-a"));
      host.setAnswer(() => answer());
      expect(modelIds(await host.read("pi"))).toEqual(["qwen-a"]);

      answer = () => catalogAnswer(modelList("gemma-b"));
      host.clock.now += 5 * SECOND;
      // Another machine's Pi, and a thread start here, keep the cached list.
      expect(modelIds(await host.read("pi"))).toEqual(["qwen-a"]);
      seedPrimaryHost(harness.deps, host.hostId);
      expect(
        modelIds(
          await resolveSystemProviderModels(harness.deps, {
            hostId: host.hostId,
            providerId: "pi",
          }),
        ),
      ).toEqual(["qwen-a"]);
      expect(host.listRequests("pi")).toHaveLength(1);

      expect(modelIds(await host.read("pi"))).toEqual(["gemma-b"]);
      expect(modelIds(await host.read("pi"))).toEqual(["gemma-b"]);
      expect(host.listRequests("pi")).toHaveLength(2);

      // A failed listing keeps the last list and its 30 s backoff.
      answer = () => errorAnswer("command_failed");
      host.clock.now += 5 * SECOND;
      const failed = await host.read("pi");
      expect(modelIds(failed)).toEqual(["gemma-b"]);
      expect(failed.modelLoadError).toBeNull();
      host.clock.now += 5 * SECOND;
      expect(modelIds(await host.read("pi"))).toEqual(["gemma-b"]);
      expect(host.listRequests("pi")).toHaveLength(3);
    });
  });

  it("keeps Pi's models when a 5 s relisting finds none, until the usual 10 minute refresh (#3978)", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, {
        id: "host-catalog-local-pi-empty",
      });
      const rowKey = { hostId: host.hostId, providerId: "pi", scopeKey: "" };
      seedPrimaryHost(harness.deps, host.hostId);
      host.setAnswer(() => catalogAnswer(modelList("gemma-b")));
      expect(modelIds(await host.read("pi"))).toEqual(["gemma-b"]);
      const row = getStoredProviderModelCatalog(harness.db, rowKey);

      // A busy llama.cpp answers its probe too late, so Pi lists nothing.
      host.setAnswer(() => catalogAnswer([]));
      host.clock.now += 5 * SECOND;
      expect(modelIds(await host.read("pi"))).toEqual(["gemma-b"]);
      const threadStart = await resolveSystemProviderModels(harness.deps, {
        hostId: host.hostId,
        providerId: "pi",
      });
      expect(modelIds(threadStart)).toEqual(["gemma-b"]);
      expect(threadStart.modelLoadError).toBeNull();
      expect(getStoredProviderModelCatalog(harness.db, rowKey)).toEqual(row);
      expect(host.listRequests("pi")).toHaveLength(2);

      // Servers that are really gone show by the usual refresh, as on main.
      host.clock.now += 10 * MINUTE;
      expect(modelIds(await host.read("pi"))).toEqual([]);
    });
  });

  it.each([
    {
      label: "fails",
      answer: errorAnswer("command_failed"),
      level: "warn",
      outcome: "failed",
    },
    {
      label: "times out",
      answer: errorAnswer("command_timeout"),
      level: "warn",
      outcome: "timeout",
    },
    {
      label: "answers for another command type",
      answer: null,
      level: "error",
      outcome: "failed",
    },
  ])(
    "keeps serving the last good catalog when a refresh $label, without a push or a row rewrite",
    async ({ answer, level, outcome }) => {
      await withTestHarness(async (harness) => {
        const logLines = captureLogLines(harness);
        const host = setupCatalogHost(harness, {
          id: "host-catalog-last-good",
        });
        await host.read("claude-code");
        await settleTimers();
        const pushes = capturePushes(harness);
        const rowKey = {
          hostId: host.hostId,
          providerId: "claude-code",
          scopeKey: "",
        };
        const row = getStoredProviderModelCatalog(harness.db, rowKey);
        if (answer === null) {
          const request = harness.hub.requestHostOnlineRpc.bind(harness.hub);
          vi.spyOn(harness.hub, "requestHostOnlineRpc").mockImplementation(
            async (args) =>
              args.message.command.type === "provider.list_models"
                ? {
                    type: "host-rpc.response",
                    requestId: args.message.requestId,
                    commandType: "provider.installation.run",
                    ok: true,
                    result: { events: [] },
                  }
                : request(args),
          );
        } else {
          host.setAnswer(() => answer);
        }

        host.clock.now += 10 * MINUTE;
        await host.read("claude-code");
        await vi.waitFor(() => {
          expect(logLines(SETTLED)).toHaveLength(2);
        });
        await settleTimers();
        const response = await host.read("claude-code");
        expect(response.modelLoadError).toBeNull();
        expect(modelIds(response)).toEqual(["claude-code-model"]);
        expect(getStoredProviderModelCatalog(harness.db, rowKey)).toEqual(row);
        await settleTimers();
        expect(pushes).toEqual([]);
        expect(logLines(SETTLED)).toHaveLength(2);
        expect(logLines(SETTLED)[1]).toMatchObject({
          level,
          outcome,
          changed: false,
        });
      });
    },
  );

  it("answers recorded failures without waiting for 30 seconds, then waits once for auth_required and refreshes a timeout in the background", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, {
        id: "host-catalog-negative-cache",
      });
      const held = createDeferredPromise<HostRpcHandlerResult>();
      let codexAnswer = () => errorAnswer("auth_required");
      let claudeAnswer = ():
        | HostRpcHandlerResult
        | Promise<HostRpcHandlerResult> => errorAnswer("command_timeout");
      host.setAnswer((command) =>
        command.providerId === "codex" ? codexAnswer() : claudeAnswer(),
      );
      const readError = async (providerId: string) =>
        (await host.read(providerId)).modelLoadError?.code;

      expect(await readError("codex")).toBe("auth_required");
      expect(await readError("claude-code")).toBe("timeout");
      host.clock.now += 29 * SECOND;
      expect(await readError("codex")).toBe("auth_required");
      expect(await readError("claude-code")).toBe("timeout");
      expect(host.listRequests()).toHaveLength(2);

      host.clock.now += SECOND;
      codexAnswer = () => catalogAnswer(modelList("gpt-ready"));
      claudeAnswer = () => held.promise;
      expect(await readError("claude-code")).toBe("timeout");
      await vi.waitFor(() => {
        expect(host.listRequests("claude-code")).toHaveLength(2);
      });
      expect(modelIds(await host.read("codex"))).toEqual(["gpt-ready"]);
      expect(host.listRequests("codex")).toHaveLength(2);
      held.resolve(errorAnswer("command_timeout"));

      host.clock.now += 10 * MINUTE;
      codexAnswer = () => errorAnswer("auth_required");
      expect(modelIds(await host.read("codex"))).toEqual(["gpt-ready"]);
      await vi.waitFor(() => {
        expect(host.listRequests("codex")).toHaveLength(3);
      });
      await settleTimers();
      const surfaced = await host.read("codex");
      expect(surfaced.modelLoadError).toEqual({
        providerId: "codex",
        code: "auth_required",
      });
      expect(surfaced.models).toEqual([]);
    });
  });

  it("keeps the host's scrubbed error on a failed listing, so a broken CLI isn't read as signed out (#3519)", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-catalog-broken-cli" });
      host.setAnswer(() => ({
        ok: false,
        errorCode: "command_failed",
        errorMessage:
          "codex app-server exited (code 1, signal null): write EPIPE\nmise ERROR No version is set for shim: /home/alice/.local/share/mise/shims/codex\napi_key=abc123secret",
      }));

      expect((await host.read("codex")).modelLoadError).toEqual({
        providerId: "codex",
        code: "failed",
        canRestart: true,
        detail:
          "codex app-server exited (code 1, signal null): write EPIPE mise ERROR No version is set for shim: ~/.local/share/mise/shims/codex api_key=***",
      });
    });
  });

  it("waits through recorded failures for validation and refreshes a catalog at least a minute old that lacks the override's model", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-catalog-validation" });
      let codexAnswer = () => catalogAnswer(modelList("gpt-5"));
      host.setAnswer((command) =>
        command.providerId === "codex"
          ? codexAnswer()
          : errorAnswer("command_failed"),
      );
      await host.read("claude-code");
      await host.read("claude-code");
      expect(host.listRequests("claude-code")).toHaveLength(1);
      const validated = await resolveSystemProviderModels(harness.deps, {
        hostId: host.hostId,
        providerId: "claude-code",
      });
      expect(validated.modelLoadError?.code).toBe("failed");
      expect(host.listRequests("claude-code")).toHaveLength(2);

      const { project } = seedProjectWithSource(harness.deps, {
        hostId: host.hostId,
        path: "/tmp/catalog-override",
      });
      const environment = seedEnvironment(harness.deps, {
        hostId: host.hostId,
        projectId: project.id,
        path: "/tmp/catalog-override",
      });
      const thread = seedThread(harness.deps, {
        environmentId: environment.id,
        projectId: project.id,
        providerId: "codex",
        status: "idle",
      });
      const override = (model: string) =>
        applyThreadExecutionOverride(harness.deps, {
          thread,
          patch: { model },
        });
      const invalidModel = { status: 400, body: { code: "invalid_request" } };
      await host.read("codex", environment.id);

      host.clock.now += 61 * SECOND;
      codexAnswer = () => catalogAnswer(modelList("gpt-5", "gpt-new"));
      await override("gpt-new");
      expect(host.listRequests("codex")).toHaveLength(2);

      host.clock.now += 30 * SECOND;
      codexAnswer = () => catalogAnswer(modelList("gpt-5", "gpt-newer"));
      await expect(override("gpt-newer")).rejects.toMatchObject(invalidModel);
      expect(host.listRequests("codex")).toHaveLength(2);

      host.clock.now += 31 * SECOND;
      await expect(override("gpt-unknown")).rejects.toMatchObject(invalidModel);
      expect(host.listRequests("codex")).toHaveLength(3);

      host.clock.now += 61 * SECOND;
      codexAnswer = () => errorAnswer("command_timeout");
      await expect(override("gpt-other")).rejects.toMatchObject(invalidModel);
      expect(host.listRequests("codex")).toHaveLength(4);
    });
  });

  it("serves a catalog saved before a restart at once, refreshes it in the background, and treats a corrupt row as missing", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, {
        id: "host-catalog-persistence",
      });
      await host.read("codex");

      host.clock.now += SECOND;
      installCatalogStore(harness, { clock: host.clock });
      host.setAnswer(() => catalogAnswer(modelList("codex-upgraded")));
      expect(modelIds(await host.read("codex"))).toEqual(["codex-model"]);
      await vi.waitFor(async () => {
        expect(modelIds(await host.read("codex"))).toEqual([
          "codex-upgraded",
        ]);
      });
      expect(host.listRequests()).toHaveLength(2);

      harness.db.$client
        .prepare(
          "UPDATE provider_model_catalogs SET models_json = ? WHERE host_id = ?",
        )
        .run("{not json", host.hostId);
      installCatalogStore(harness, { clock: host.clock });
      expect(modelIds(await host.read("codex"))).toEqual(["codex-upgraded"]);
      expect(host.listRequests()).toHaveLength(3);
    });
  });

  it("keeps the saved list across token renewals, but isolates a different account", async ({ onTestFinished }) => {
    const login = vi.spyOn(hostEnvironment, "providerLoginEnv");
    onTestFinished(() => login.mockRestore());
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-renew" });
      const select = (account: string, token: string) => login.mockResolvedValue({
        CLOUDROOM_CODEX_ACCOUNT_ID: account,
        CLOUDROOM_CODEX_ACCESS_TOKEN: token,
      });
      select("one", "first");
      await host.read("codex");
      host.setAnswer(() => errorAnswer("command_timeout"));
      select("one", "renewed");
      expect(modelIds(await host.read("codex"))).toEqual(["codex-model"]);
      await vi.waitFor(() => expect(host.listRequests()).toHaveLength(2));
      host.clock.now += SECOND;
      installCatalogStore(harness, { clock: host.clock });
      select("one", "renewed-again");
      expect(modelIds(await host.read("codex"))).toEqual(["codex-model"]);
      select("two", "another");
      expect(modelIds(await host.read("codex"))).toEqual([]);
    });
  });

  it("only refreshes Claude's picker after a turn started on the new login", async ({ onTestFinished }) => {
    const login = vi.spyOn(hostEnvironment, "providerLoginEnv");
    onTestFinished(() => login.mockRestore());
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-claude-switch" });
      const models = async () => modelIds(await host.read("claude-code"));
      const opus = "claude-opus-5-6";
      login.mockResolvedValue({ CLAUDE_CONFIG_DIR: "one" });
      host.setAnswer(() => catalogAnswer(modelList(opus)));
      await models();
      host.clock.now += SECOND;
      login.mockResolvedValue({ CLAUDE_CONFIG_DIR: "two" });
      host.setAnswer(() => catalogAnswer(modelList("claude-opus-5-5")));
      expect(await models()).toContain(opus);
      host.store.afterClaudeTurn(harness.deps, host.hostId, BASE_NOW);
      expect(await models()).toContain(opus);
      expect(host.listRequests()).toHaveLength(2);
      host.setAnswer(() => catalogAnswer(modelList(opus, "claude-sonnet-5-6")));
      host.store.afterClaudeTurn(harness.deps, host.hostId, ++host.clock.now);
      await vi.waitFor(async () => expect(await models()).toContain("claude-sonnet-5-6"));
    });
  });

  it("restarts Claude Code's discovery, and lists at once after settings reload but keeps the list if that fails (#5223)", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-claude-cli-upgrade" });
      const reload = () => reloadSettings(harness);
      const listed = ["claude-opus-5-5", "claude-opus-5-6"];
      host.setAnswer(() => catalogAnswer(modelList(listed[0]!)));
      await host.read("claude-code");
      host.setAnswer(() => catalogAnswer(modelList(...listed)));
      const restarted = await restartSystemModelDiscovery(harness.deps, {
        hostId: host.hostId,
        providerId: "claude-code",
      });
      expect(modelIds(restarted)).toEqual(listed);
      expect(host.listRequests().at(-1)?.restart).toBe(true);

      listed.push("claude-sonnet-5-6");
      const held = createDeferredPromise<HostRpcHandlerResult>();
      host.setAnswer(() => held.promise);
      expect((await reload()).status).toBe(200);
      const first = host.read("claude-code");
      await vi.waitFor(() => expect(host.listRequests()).toHaveLength(3));
      // A picker asking while it lists (it reads the clock as it decides), and a machine
      // asking with its own login, get the new list too.
      const decided = vi.fn(() => BASE_NOW);
      Object.defineProperty(host.clock, "now", { get: decided });
      const second = host.read("claude-code");
      await vi.waitFor(() => expect(decided).toHaveBeenCalled());
      const machine = resolveSystemExecutionOptions(
        harness.deps,
        { hostId: host.hostId, providerId: "claude-code" },
        { omitProviderLoginEnv: true },
      );
      held.resolve(catalogAnswer(modelList(...listed)));
      for (const read of [first, second, machine]) {
        expect(modelIds(await read)).toEqual(listed);
      }
      host.setAnswer(() => errorAnswer("command_timeout"));
      await reload();
      expect(modelIds(await host.read("claude-code"))).toEqual(listed);
      expect(host.listRequests()).toHaveLength(5);
    });
  });

  it("lists again at once when a machine's CLI status shows another version (#5223)", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-cli-version" });
      const note = (currentVersion: string, executablePath = "/opt/claude") =>
        host.store.noteCli(harness.deps, host.hostId, "claude-code", {
          currentVersion,
          executablePath,
        });
      note("2.1.352");
      await host.read("claude-code");
      note("2.1.352");
      await host.read("claude-code");
      expect(host.listRequests()).toHaveLength(1);
      host.setAnswer(() =>
        catalogAnswer(modelList("claude-code-model", "claude-opus-5-6")),
      );
      note("2.1.358");
      expect(modelIds(await host.read("claude-code"))).toContain(
        "claude-opus-5-6",
      );
      // On this computer another path (another Node version's claude) lists again, though its file didn't change.
      seedPrimaryHost(harness.deps, host.hostId);
      note("2.1.358", "/opt/node-22/bin/claude");
      await host.read("claude-code");
      expect(host.listRequests()).toHaveLength(3);
    });
  });

  it.each([
    {
      answer: catalogAnswer(modelList("claude-code-model", "claude-opus-5-6")),
      listed: ["claude-code-model", "claude-opus-5-6"],
    },
    {
      // Signed out: the list is kept, and isn't listed again on every read.
      answer: {
        ok: true as const,
        result: { models: [], selectedOnlyModels: [], signedOut: true },
      },
      listed: ["claude-code-model"],
    },
  ])(
    "lists this computer's models again once when its CLI file changed after the last listing started (#5223)",
    async ({ answer, listed }) => {
      const dir = mkdtempSync(join(tmpdir(), "catalog-cli-"));
      const cli = join(dir, "claude");
      writeFileSync(cli, "");
      await withTestHarness(async (harness) => {
        const host = setupCatalogHost(harness, { id: "host-cli-file" });
        // Listed a minute before the CLI file changed (file times are wall-clock times).
        host.clock.now = Date.now() - MINUTE;
        seedPrimaryHost(harness.deps, host.hostId);
        host.store.noteCli(harness.deps, host.hostId, "claude-code", {
          currentVersion: "2.1.352",
          executablePath: cli,
        });
        await host.read("claude-code");
        host.clock.now += 2 * MINUTE;
        host.setAnswer(() => answer);
        expect(modelIds(await host.read("claude-code"))).toEqual(listed);
        // A status read that finds the same upgrade doesn't list it again.
        host.store.noteCli(harness.deps, host.hostId, "claude-code", {
          currentVersion: "2.1.358",
          executablePath: cli,
        });
        await host.read("claude-code");
        await host.read("claude-code");
        expect(host.listRequests()).toHaveLength(2);
      }).finally(() => rmSync(dir, { recursive: true, force: true }));
    },
  );

  it("starts a thread from the saved list after settings reload, and lists again in the background (#5223)", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-reload-thread" });
      host.setAnswer(() => catalogAnswer(modelList("gpt-6-astra")));
      await host.read("codex");
      await reloadSettings(harness);
      host.setAnswer(() => errorAnswer("command_timeout"));
      const threadStart = await resolveSystemProviderModels(harness.deps, {
        hostId: host.hostId,
        providerId: "codex",
        requiredModel: "astra",
      });
      expect(modelIds(threadStart)).toEqual(["gpt-6-astra"]);
      expect(threadStart.modelLoadError).toBeNull();
      await vi.waitFor(() => expect(host.listRequests()).toHaveLength(2));
    });
  });

  it("keeps Pi's models when listing again after settings reload finds none (#5223)", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-reload-pi" });
      host.setAnswer(() => catalogAnswer(modelList("gemma-b")));
      await host.read("pi");
      await reloadSettings(harness);
      host.setAnswer(() => catalogAnswer([]));
      expect(modelIds(await host.read("pi"))).toEqual(["gemma-b"]);
      expect(host.listRequests("pi")).toHaveLength(2);
    });
  });

  it("keeps a model the account refused off the default after settings reload (#5223)", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-reload-refused" });
      host.setAnswer(() =>
        catalogAnswer([
          availableModelFixture({ model: "gpt-sol", isDefault: true }),
          availableModelFixture({ model: "gpt-luna", isDefault: false }),
        ]),
      );
      await host.read("codex");
      await host.store.refreshRefusedModel(harness.deps, {
        hostId: host.hostId,
        provider: requireRegistration(harness, "codex").info,
        model: "gpt-sol",
      });
      await reloadSettings(harness);
      const listed = await host.read("codex");
      expect(listed.models.find((model) => model.isDefault)?.model).toBe(
        "gpt-luna",
      );
      expect(host.listRequests()).toHaveLength(2);
    });
  });

  it("reports a restart that succeeded while a status read saw a new CLI, then lists once more (#5223)", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-restart-cli" });
      const note = (currentVersion: string) =>
        host.store.noteCli(harness.deps, host.hostId, "claude-code", {
          currentVersion,
          executablePath: "/opt/claude",
        });
      note("2.1.352");
      await host.read("claude-code");
      const held = createDeferredPromise<HostRpcHandlerResult>();
      host.setAnswer(() => held.promise);
      const restart = restartSystemModelDiscovery(harness.deps, {
        hostId: host.hostId,
        providerId: "claude-code",
      });
      await vi.waitFor(() => expect(host.listRequests()).toHaveLength(2));
      note("2.1.358");
      held.resolve(catalogAnswer(modelList("claude-opus-5-6")));
      expect(modelIds(await restart)).toEqual(["claude-opus-5-6"]);
      await host.read("claude-code");
      expect(host.listRequests()).toHaveLength(3);
    });
  });

  it("persists one row per workspace path for workspace-scoped providers and one host row otherwise", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-catalog-workspace" });
      const [environmentA, environmentB] = [
        "/tmp/catalog-pi-a",
        "/tmp/catalog-pi-b",
      ].map((path) => seedEnvironmentPath(harness, host.hostId, path));
      await host.read("pi", environmentA);
      await host.read("pi", environmentB);
      await host.read("pi", environmentA);
      await host.read("claude-code", environmentA);

      const rowExists = (providerId: string, scopeKey: string) =>
        getStoredProviderModelCatalog(harness.db, {
          hostId: host.hostId,
          providerId,
          scopeKey,
        }) !== null;
      expect([
        rowExists("pi", "/tmp/catalog-pi-a"),
        rowExists("pi", "/tmp/catalog-pi-b"),
        rowExists("pi", ""),
        rowExists("claude-code", ""),
      ]).toEqual([true, true, false, true]);
      expect(host.listRequests().map((command) => command.cwd)).toEqual([
        "/tmp/catalog-pi-a",
        "/tmp/catalog-pi-b",
        undefined,
      ]);
    });
  });

  it("lists a refusing agent's folder at once past its cache, in one probe, and relists its other folders (#1236)", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-catalog-rejected" });
      const [worktree, checkout] = ["/tmp/rejected-a", "/tmp/rejected-b"].map(
        (path) => seedEnvironmentPath(harness, host.hostId, path),
      );
      host.setAnswer(() => catalogAnswer(modelList("opencode/x")));
      await host.read("pi", worktree);
      await host.read("pi", checkout);
      host.setAnswer(() => catalogAnswer(modelList("opencode-go/x")));
      const refusal = {
        hostId: host.hostId,
        provider: requireRegistration(harness, "pi").info,
        model: "opencode/x",
        cwd: "/tmp/rejected-a",
        fresh: true,
      };

      // The listing is seconds old, so a plain refresh would wait a minute.
      await Promise.all([
        host.store.refreshRefusedModel(harness.deps, refusal),
        host.store.refreshRefusedModel(harness.deps, refusal),
      ]);
      expect(host.listRequests().slice(2)).toEqual([
        expect.objectContaining({ cwd: "/tmp/rejected-a", fresh: true }),
      ]);
      expect(modelIds(await host.read("pi", worktree))).toEqual([
        "opencode-go/x",
      ]);
      await vi.waitFor(async () => {
        expect(modelIds(await host.read("pi", checkout))).toEqual([
          "opencode-go/x",
        ]);
      });

      // A plain listing already running may be the bridge's cached list, so a refusal doesn't join it.
      const plain = createDeferredPromise<HostRpcHandlerResult>();
      host.setAnswer(() => plain.promise);
      host.store.markProviderStale(host.hostId, "pi");
      await host.read("pi", worktree);
      host.setAnswer(() => catalogAnswer(modelList("opencode-zen/x")));
      const refused = host.store.refreshRefusedModel(harness.deps, {
        ...refusal,
        model: "opencode-go/x",
      });
      plain.resolve(catalogAnswer(modelList("opencode-go/x")));
      await refused;
      expect(modelIds(await host.read("pi", worktree))).toEqual([
        "opencode-zen/x",
      ]);
    });
  });

  it("keeps offering a model the account refused, but not as the default, until a login or a listing without it (#4366)", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-catalog-refused" });
      const pushes = capturePushes(harness);
      const listing = (...ids: string[]) =>
        catalogAnswer(
          ids.map((model, index) =>
            availableModelFixture({ model, isDefault: index === 0 }),
          ),
        );
      host.setAnswer(() => listing("gpt-sol", "gpt-luna"));
      const defaults = async () =>
        (await host.read("codex")).models.flatMap((model) =>
          model.isDefault ? [model.model] : [],
        );
      const refuse = () =>
        host.store.refreshRefusedModel(harness.deps, {
          hostId: host.hostId,
          provider: requireRegistration(harness, "codex").info,
          model: "gpt-sol",
        });
      expect(await defaults()).toEqual(["gpt-sol"]);
      // Observe the refusal separately from the initial listing's coalesced notification.
      await vi.waitFor(() => expect(pushes).toEqual([host.hostId]));
      pushes.length = 0;

      // Refused seconds after the listing: no new listing, but the next model is the default and the picker hears.
      await refuse();
      await refuse();
      expect(host.listRequests()).toHaveLength(1);
      const listed = await host.read("codex");
      expect(modelIds(listed)).toEqual(["gpt-luna"]);
      expect(listed.selectedOnlyModels[0]?.model).toBe("gpt-sol");
      expect(await defaults()).toEqual(["gpt-luna"]);
      await vi.waitFor(() => expect(pushes).toEqual([host.hostId]));

      // The 10-minute relisting keeps it off the default; a Codex login forgets the refusal.
      host.clock.now += 11 * MINUTE;
      await host.read("codex");
      await vi.waitFor(() => expect(host.listRequests()).toHaveLength(2));
      expect(await defaults()).toEqual(["gpt-luna"]);
      host.store.markProviderStale(host.hostId, "codex");
      expect(await defaults()).toEqual(["gpt-sol"]);

      // A listing that drops the model forgets it too, so it's the default again when it comes back.
      await refuse();
      host.setAnswer(() => listing("gpt-luna"));
      host.clock.now += 11 * MINUTE;
      await host.read("codex");
      await vi.waitFor(async () =>
        expect(await defaults()).toEqual(["gpt-luna"]),
      );
      host.setAnswer(() => listing("gpt-sol", "gpt-luna"));
      host.clock.now += 11 * MINUTE;
      await host.read("codex");
      await vi.waitFor(async () =>
        expect(await defaults()).toEqual(["gpt-sol"]),
      );
    });
  });

  it("records no failure and sends no push when a refresh fails after its daemon session changed or because the host is not active, and tells only that reader the machine is offline (#3519)", async () => {
    await withTestHarness(async (harness) => {
      const logLines = captureLogLines(harness);
      const host = setupCatalogHost(harness, {
        id: "host-catalog-host-unavailable",
      });
      const pushes = capturePushes(harness);
      const lateFailure = createDeferredPromise<void>();
      const request = harness.hub.requestHostOnlineRpc.bind(harness.hub);
      let holdNextList = true;
      vi.spyOn(harness.hub, "requestHostOnlineRpc").mockImplementation(
        async (args) => {
          if (
            args.message.command.type !== "provider.list_models" ||
            !holdNextList
          ) {
            return request(args);
          }
          holdNextList = false;
          await lateFailure.promise;
          return {
            type: "host-rpc.response",
            requestId: args.message.requestId,
            commandType: "provider.list_models",
            ok: false,
            errorCode: "command_failed",
            errorMessage: "Runtime shutting down",
          };
        },
      );

      const pending = host.read("claude-code");
      await vi.waitFor(() => {
        expect(holdNextList).toBe(false);
      });
      const nextRequests = host.connect(
        seedSession(harness.deps, host.hostId).id,
      );
      lateFailure.resolve();
      const failed = await pending;
      // The old session's own error isn't the machine going offline.
      expect(failed.modelLoadError).toEqual({
        providerId: "claude-code",
        code: "failed",
        canRestart: true,
      });
      expect(modelIds(failed)).toEqual(
        fallbackModelIds(harness, "claude-code"),
      );

      updateHost(harness.db, harness.hub, host.hostId, { phase: "creating" });
      expect((await host.read("claude-code")).modelLoadError).toEqual({
        providerId: "claude-code",
        code: "failed",
        hostUnavailable: "disconnected",
      });
      expect(
        (
          await restartSystemModelDiscovery(harness.deps, {
            hostId: host.hostId,
            providerId: "codex",
          })
        ).modelLoadError,
      ).toEqual({
        providerId: "codex",
        code: "failed",
        hostUnavailable: "disconnected",
      });
      updateHost(harness.db, harness.hub, host.hostId, { phase: "active" });
      expect(modelIds(await host.read("claude-code"))).toEqual([
        "claude-code-model",
      ]);
      expect(nextRequests()).toHaveLength(1);
      await settleTimers();
      expect(pushes).toEqual([host.hostId]);
      expect(
        logLines(SETTLED).map(({ outcome, errorCode }) => [outcome, errorCode]),
      ).toEqual([
        ["host_unavailable", "command_failed"],
        ["host_unavailable", "host_unavailable"],
        ["host_unavailable", "host_unavailable"],
        ["success", undefined],
      ]);
    });
  });

  it("ignores a refresh that settles after a later refresh under another fingerprint", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-catalog-superseded" });
      const base = requireRegistration(harness, "claude-code");
      const heldOne = createDeferredPromise<HostRpcHandlerResult>();
      const heldTwo = createDeferredPromise<HostRpcHandlerResult>();
      host.setAnswer((command) =>
        command.bridgeLaunch.providerOptions.catalogProbe === "one"
          ? heldOne.promise
          : heldTwo.promise,
      );
      const firstProbe = registerCatalogProbe(harness, {
        bridgeOptions: { ...base.bridgeOptions, catalogProbe: "one" },
      });
      const first = host.read("catalog-probe");
      await vi.waitFor(() => {
        expect(host.listRequests()).toHaveLength(1);
      });
      firstProbe.dispose();
      registerCatalogProbe(harness, {
        bridgeOptions: { ...base.bridgeOptions, catalogProbe: "two" },
      });
      const second = host.read("catalog-probe");
      await vi.waitFor(() => {
        expect(host.listRequests()).toHaveLength(2);
      });

      heldTwo.resolve(catalogAnswer(modelList("model-two")));
      expect(modelIds(await second)).toEqual(["model-two"]);
      heldOne.resolve(catalogAnswer(modelList("model-one")));
      await first;

      expect(modelIds(await host.read("catalog-probe"))).toEqual(["model-two"]);
      expect(host.listRequests()).toHaveLength(2);
      expect(
        getStoredProviderModelCatalog(harness.db, {
          hostId: host.hostId,
          providerId: "catalog-probe",
          scopeKey: "",
        })?.modelsJson,
      ).toContain("model-two");
    });
  });

  it("clears a provider's recorded failure in every workspace scope after a successful install", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-catalog-install" });
      const environmentId = seedEnvironmentPath(
        harness,
        host.hostId,
        "/tmp/catalog-install",
      );
      host.setAnswer(() => errorAnswer("missing_executable"));
      await host.read("pi", environmentId);
      await host.read("pi", environmentId);
      expect(host.listRequests("pi")).toHaveLength(1);

      const install = await harness.app.request(
        `/api/v1/hosts/${host.hostId}/provider-clis/install`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: "pi", actionKind: "install" }),
        },
      );
      expect(install.status).toBe(200);
      expect(await install.text()).toContain('"success":true');
      host.setAnswer(() => catalogAnswer(modelList("pi-installed")));

      expect(modelIds(await host.read("pi", environmentId))).toEqual([
        "pi-installed",
      ]);
      expect(host.listRequests("pi")).toHaveLength(2);
    });
  });

  it("marks catalogs stale and drops failures when the machine environment is saved, including a refresh that was in flight", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, {
        id: "host-catalog-machine-environment",
      });
      setAppSettings(harness.db, {
        ...getAppSettings(harness.db),
        machineGitCredentialsEnabled: false,
      });
      const held = createDeferredPromise<HostRpcHandlerResult>();
      let saved = false;
      host.setAnswer((command) => {
        if (saved) {
          return catalogAnswer(modelList(`${command.providerId}-after`));
        }
        switch (command.providerId) {
          case "claude-code":
            return errorAnswer("auth_required");
          case "pi":
            return held.promise;
          default:
            return catalogAnswer(modelList(`${command.providerId}-before`));
        }
      });
      await host.read("codex");
      await host.read("claude-code");
      const coldPi = host.read("pi");
      await vi.waitFor(() => {
        expect(host.listRequests("pi")).toHaveLength(1);
      });

      const response = await harness.app.request(
        "/api/v1/settings/machine-environment",
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            variables: [{ name: "CATALOG_REGION", value: "two", note: null }],
          }),
        },
      );
      expect(response.status).toBe(200);
      held.resolve(catalogAnswer(modelList("pi-before")));
      expect(modelIds(await coldPi)).toEqual(["pi-before"]);
      saved = true;

      expect(modelIds(await host.read("claude-code"))).toEqual([
        "claude-code-after",
      ]);
      for (const providerId of ["codex", "pi"]) {
        expect(modelIds(await host.read(providerId))).toEqual([
          `${providerId}-before`,
        ]);
        await vi.waitFor(async () => {
          expect(modelIds(await host.read(providerId))).toEqual([
            `${providerId}-after`,
          ]);
        });
        expect(host.listRequests(providerId)).toHaveLength(2);
      }
    });
  });

  it("never evicts an entry with an in-flight refresh and reloads evicted entries from SQLite", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, {
        id: "host-catalog-eviction",
        memoryEntryLimit: 2,
      });
      const held = createDeferredPromise<HostRpcHandlerResult>();
      host.setAnswer((command) =>
        command.providerId === "claude-code"
          ? held.promise
          : catalogAnswer(modelList(`${command.providerId}-model`)),
      );
      const heldRead = host.read("claude-code");
      await vi.waitFor(() => {
        expect(host.listRequests("claude-code")).toHaveLength(1);
      });
      await host.read("codex");
      await host.read("acp-cursor");
      const joinedRead = host.read("claude-code");
      await settleTimers();
      expect(host.listRequests("claude-code")).toHaveLength(1);
      held.resolve(catalogAnswer(modelList("claude-held")));
      expect(modelIds(await heldRead)).toEqual(["claude-held"]);
      expect(modelIds(await joinedRead)).toEqual(["claude-held"]);

      harness.db.$client
        .prepare(
          "UPDATE provider_model_catalogs SET models_json = ? WHERE host_id = ? AND provider_id = 'codex'",
        )
        .run(JSON.stringify(modelList("codex-from-sqlite")), host.hostId);
      expect(modelIds(await host.read("codex"))).toEqual(["codex-from-sqlite"]);
      expect(host.listRequests("codex")).toHaveLength(1);
    });
  });

  it("forgets a removed host's catalogs, persists and pushes nothing for its in-flight refreshes, and never persists ephemeral hosts", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, { id: "host-catalog-forget" });
      const environmentId = seedEnvironmentPath(
        harness,
        host.hostId,
        "/tmp/catalog-forget",
      );
      await host.read("pi", environmentId);
      await host.read("claude-code");
      const held = createDeferredPromise<HostRpcHandlerResult>();
      host.setAnswer(() => held.promise);
      const pending = host.read("codex");
      await vi.waitFor(() => {
        expect(host.listRequests("codex")).toHaveLength(1);
      });
      const pushes = capturePushes(harness);
      const rowCount = () =>
        harness.db.$client
          .prepare(
            "SELECT COUNT(*) AS count FROM provider_model_catalogs WHERE host_id = ?",
          )
          .get(host.hostId);

      host.store.forgetHost(harness.deps, host.hostId);
      expect(rowCount()).toEqual({ count: 0 });
      held.resolve(catalogAnswer(modelList("late-model")));
      expect((await pending).modelLoadError?.code).toBe("failed");
      await settleTimers();
      expect(pushes).toEqual([]);
      expect(rowCount()).toEqual({ count: 0 });
      await host.read("claude-code");
      expect(host.listRequests("claude-code")).toHaveLength(2);

      const ephemeral = seedHostSession(harness.deps, {
        id: "host-catalog-ephemeral",
      });
      updateHost(harness.db, harness.hub, ephemeral.host.id, {
        type: "ephemeral",
      });
      registerHostRpcResponder(harness, {
        hostId: ephemeral.host.id,
        sessionId: ephemeral.session.id,
        handle: (request) =>
          request.command.type === "provider.list_models"
            ? catalogAnswer(modelList("gpt-5"))
            : healthAnswer("not_installed"),
      });
      const response = await resolveSystemExecutionOptions(harness.deps, {
        hostId: ephemeral.host.id,
        providerId: "codex",
      });
      expect(modelIds(response)).toEqual(["gpt-5"]);
      expect(
        getStoredProviderModelCatalog(harness.db, {
          hostId: ephemeral.host.id,
          providerId: "codex",
          scopeKey: "",
        }),
      ).toBeNull();
    });
  });

  it("never replaces a real cached catalog with acp-default and refreshes a cold placeholder after 60 s", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, {
        id: "host-catalog-placeholder",
      });
      host.setAnswer(() =>
        catalogAnswer(modelList("gemini-4-neon", "gemini-4-carbon")),
      );
      expect(modelIds(await host.read("acp-cursor"))).toEqual([
        "gemini-4-neon",
        "gemini-4-carbon",
      ]);

      // A stale refresh returning only acp-default keeps the real list and SQLite row.
      host.clock.now += 10 * MINUTE + SECOND;
      host.setAnswer(() => catalogAnswer(modelList("acp-default")));
      expect(modelIds(await host.read("acp-cursor"))).toEqual([
        "gemini-4-neon",
        "gemini-4-carbon",
      ]);
      await vi.waitFor(() => {
        expect(host.listRequests("acp-cursor")).toHaveLength(2);
      });
      await settleTimers();
      expect(modelIds(await host.read("acp-cursor"))).toEqual([
        "gemini-4-neon",
        "gemini-4-carbon",
      ]);
      expect(
        getStoredProviderModelCatalog(harness.db, {
          hostId: host.hostId,
          providerId: "acp-cursor",
          scopeKey: "",
        })?.modelsJson,
      ).toContain("gemini-4-neon");

      // Past the 30 s failure backoff, a background refresh recovers with the real list.
      host.clock.now += 31 * SECOND;
      host.setAnswer(() => catalogAnswer(modelList("gemini-4-hydrogen")));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        await host.read("acp-cursor");
        await vi.advanceTimersByTimeAsync(0);
        const interim = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"];
        expect(modelIds(await host.read("acp-cursor"))).toEqual(interim);
        await vi.advanceTimersByTimeAsync(5 * SECOND);
        expect(modelIds(await host.read("acp-cursor"))).toEqual(interim);
        await vi.advanceTimersByTimeAsync(MINUTE);
        expect(host.listRequests().slice(-2).map((cmd) => cmd.fresh)).toEqual([true, true]);
        expect(modelIds(await host.read("acp-cursor"))).toEqual(["gemini-4-hydrogen"]);
      } finally {
        vi.useRealTimers();
      }

      // After auth_required, a restart returning acp-default keeps both auth_required and the real SQLite row.
      host.setAnswer(() => errorAnswer("auth_required"));
      await expect(
        restartSystemModelDiscovery(harness.deps, {
          hostId: host.hostId,
          providerId: "acp-cursor",
        }),
      ).resolves.toMatchObject({ modelLoadError: { code: "auth_required" } });
      host.setAnswer(() => catalogAnswer(modelList("acp-default")));
      await expect(
        restartSystemModelDiscovery(harness.deps, {
          hostId: host.hostId,
          providerId: "acp-cursor",
        }),
      ).resolves.toMatchObject({ modelLoadError: { code: "auth_required" } });
      expect(
        getStoredProviderModelCatalog(harness.db, {
          hostId: host.hostId,
          providerId: "acp-cursor",
          scopeKey: "",
        })?.modelsJson,
      ).toContain("gemini-4-hydrogen");

      // A cold placeholder-only list refreshes after 60 s instead of sticking for 10 min.
      host.setAnswer(() => catalogAnswer(modelList("acp-default")));
      expect(modelIds(await host.read("codex"))).toEqual(["acp-default"]);
      host.clock.now += MINUTE + SECOND;
      host.setAnswer(() => catalogAnswer(modelList("gpt-6-astra")));
      await host.read("codex");
      await vi.waitFor(async () => {
        expect(modelIds(await host.read("codex"))).toEqual(["gpt-6-astra"]);
      });
    });
  });

  it("allows unofferedModelMessage when validation refresh fails on a stale catalog, while keeping cached models for the picker", async () => {
    await withTestHarness(async (harness) => {
      const host = setupCatalogHost(harness, {
        id: "host-catalog-unverified-validation",
      });
      host.setAnswer(() => catalogAnswer(modelList("gemini-3-pro")));
      expect(modelIds(await host.read("acp-cursor"))).toEqual(["gemini-3-pro"]);

      host.clock.now += 61 * SECOND;
      host.setAnswer(() => errorAnswer("command_failed"));
      const check = () =>
        unofferedModelMessage("acp-cursor", "gemini-4-neon", () =>
          resolveSystemProviderModels(harness.deps, {
            hostId: host.hostId,
            providerId: "acp-cursor",
            requiredModel: "gemini-4-neon",
          }),
        );

      // Both the failing refresh and reads during the 30 s failure backoff let the model through.
      expect(await check()).toBeNull();
      expect(await check()).toBeNull();
      expect(host.listRequests("acp-cursor")).toHaveLength(2);
      // The picker still serves the cached catalog without surfacing an error.
      const picker = await host.read("acp-cursor");
      expect(modelIds(picker)).toEqual(["gemini-3-pro"]);
      expect(picker.modelLoadError).toBeNull();
    });
  });
});
