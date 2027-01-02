import {
  getAppSettings,
  getHost,
  heartbeatSession,
  setAppSettings,
  updateHost,
} from "@cloudroom/db";
import { setPluginMachineProviderBridge } from "../../src/services/plugins/plugin-machine-provider-registry.js";
import type {
  HostDaemonOnlineRpcRequestMessage,
  ProviderCliStatusResponse,
} from "@cloudroom/host-daemon-contract";
import { systemProviderInfoSchema } from "@cloudroom/server-contract";
import { DEFAULT_ROOM_REQUEST_TIMEOUT_MS } from "@cloudroom/sdk";
import {
  validatePluginProviderDeclaration,
  validatePluginMachineProviderDeclaration,
} from "@cloudroom/plugin-sdk/internal/host-policy";
import { describe, expect, it, vi } from "vitest";
import { COMMAND_TIMEOUT_MS } from "../../src/constants.js";
import { buildPluginProviderRegistration } from "../../src/services/providers/plugin-provider-registration.js";
import {
  aggregateProviderInstallations,
  PROVIDER_INSTALLATION_STATUS_TIMEOUT_MS,
} from "../../src/services/system/provider-installations.js";
import {
  PROVIDER_AUTO_UPDATE_INTERVAL_MS,
  PROVIDER_AUTO_UPDATE_RECHECK_MS,
  runProviderAutoUpdates,
} from "../../src/services/system/provider-auto-update.js";
import { createDeferredPromise } from "@cloudroom/test-helpers";
import { PROVIDER_CLI_INSTALL_KEEPALIVE_MS } from "../../src/routes/hosts.js";
import {
  type HostRpcHandlerResult,
  registerHostRpcResponder,
} from "../helpers/host-rpc.js";
import { readJson } from "../helpers/json.js";
import { seedHostSession, seedPrimaryHost } from "../helpers/seed.js";
import { type TestAppHarness, withTestHarness } from "../helpers/test-app.js";

const API = "/api/v1";

function registerInstallationProviders(
  harness: TestAppHarness,
  providerIds: readonly string[],
  visibility: "always" | "installed" = "always",
): void {
  const bridgeArtifact = harness.deps.pluginHostArtifacts.get("provider-acp");
  if (bridgeArtifact === undefined) {
    throw new Error("Expected the test ACP provider bridge artifact");
  }
  for (const providerId of providerIds) {
    const pluginId = `provider-${providerId}`;
    harness.deps.providerRegistry.register({
      ...buildPluginProviderRegistration({
        iconHash: null,
        available: true,
        pluginId,
        declaration: validatePluginProviderDeclaration({
          id: providerId,
          displayName: providerId,
          experimental_visibility: visibility,
          maintenance: {
            health: visibility === "installed",
            usage: false,
            installation: true,
          },
          capabilities: {
            supportsServiceTier: false,
            supportsNativeUserQuestion: false,
            fork: "none",
            supportsManualCompaction: false,
            supportsThreadArchive: false,
            supportsThreadRename: false,
            permissionModes: ["full"],
            reasoningLevels: ["medium"],
          },
          composerActions: [],
        }),
        readSettings: () => ({}),
      }),
      pluginId,
      iconNames: new Set<string>(),
    });
    harness.deps.pluginHostArtifacts.set(pluginId, bridgeArtifact);
  }
}

function installationStatus(providerId: string) {
  const executableName =
    providerId === "claude-code"
      ? "claude"
      : providerId === "acp-cursor"
        ? "cursor-agent"
        : providerId === "pi"
          ? "pi"
          : "codex";
  return {
    executableName,
    executablePath: `/usr/local/bin/${executableName}`,
    installed: true,
    installSource: "external" as const,
    currentVersion: "1.0.0",
    latestVersion: "1.1.0",
    minimumSupportedVersion: null,
    npmPackageName: null,
    npmGlobalPackageVersion: null,
    installAction: {
      kind: "update" as const,
      label: "Update" as const,
      command: `${executableName} update`,
    },
    needsUpdate: true,
    versionUnsupported: false,
  };
}

function handleProviderInstallationRpc(
  request: HostDaemonOnlineRpcRequestMessage,
  installed = false,
) {
  const { command } = request;
  if (command.type === "provider.health") {
    return {
      ok: true as const,
      result: {
        supported: true as const,
        health: {
          status: installed ? ("ready" as const) : ("not_installed" as const),
          statusMessage: null,
          accountEmail: null,
          planLabel: null,
          installedVersion: null,
          minimumSupportedVersion: null,
          canInstall: false,
          canUpdate: false,
          loginCommand: null,
        },
      },
    };
  }
  if (command.type === "provider.installation.status") {
    return {
      ok: true as const,
      result: installationStatus(command.providerId),
    };
  }
  if (command.type === "provider.installation.run") {
    return {
      ok: true as const,
      result: {
        events: [
          {
            type: "completed" as const,
            provider: command.providerId,
            exitCode: 0,
            signal: null,
            success: true,
          },
        ],
      },
    };
  }
  throw new Error(`Unexpected host RPC ${command.type}`);
}

describe("public provider installation routes", () => {
  it("lists installation-capable registered providers in registry order", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "provider-installation-status-host",
      });
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: handleProviderInstallationRpc,
      });

      const response = await harness.app.request(
        `${API}/hosts/${host.id}/provider-clis/status`,
      );

      expect(response.status).toBe(200);
      const body = (await readJson(response)) as ProviderCliStatusResponse;
      expect(Object.keys(body)).toEqual([
        "claude-code",
        "codex",
        "acp-antigravity",
        "pi",
        "acp-hermes-agent",
        "acp-grok",
        "acp-cursor",
        "acp-dsh",
      ]);
      expect(Object.values(body).map((status) => status.displayName)).toEqual([
        "Claude Code",
        "Codex",
        "Antigravity",
        "Pi",
        "Hermes Agent",
        "Grok Build",
        "Cursor",
        "DeepSeek Harness",
      ]);
      expect(
        responder.requests
          .filter((request) => request.command.type === "provider.health")
          .map((request) =>
            request.command.type === "provider.health"
              ? request.command.providerId
              : null,
          ),
      ).toEqual([
        "acp-opencode",
        "acp-omp",
        "acp-fx",
        "acp-openclaw",
        "acp-droid",
        "acp-kilo",
        "acp-cline",
        "acp-kimi",
        "acp-agent-zero",
      ]);
      expect(
        responder.requests
          .filter(
            (request) =>
              request.command.type === "provider.installation.status",
          )
          .map((request) =>
            request.command.type === "provider.installation.status"
              ? request.command.providerId
              : null,
          ),
      ).toEqual([
        "claude-code",
        "codex",
        "acp-antigravity",
        "pi",
        "acp-hermes-agent",
        "acp-grok",
        "acp-cursor",
        "acp-dsh",
      ]);
    });
  });

  it("preserves healthy providers in registry order when one status request fails", async () => {
    await withTestHarness(async (harness) => {
      const warn = vi.fn();
      harness.deps.logger = { ...harness.deps.logger, warn };
      const { host, session } = seedHostSession(harness.deps, {
        id: "provider-installation-partial-status-host",
      });
      let claudeFails = true;
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: (request) => {
          if (
            claudeFails &&
            request.command.type === "provider.installation.status" &&
            request.command.providerId === "claude-code"
          ) {
            return {
              ok: false,
              errorCode: "provider_status_failed",
              errorMessage: "provider status failed",
            };
          }
          return handleProviderInstallationRpc(request);
        },
      });

      const response = await harness.app.request(
        `${API}/hosts/${host.id}/provider-clis/status`,
      );

      expect(response.status).toBe(200);
      const body = (await readJson(response)) as ProviderCliStatusResponse;
      expect(Object.keys(body)).toEqual([
        "codex",
        "acp-antigravity",
        "pi",
        "acp-hermes-agent",
        "acp-grok",
        "acp-cursor",
        "acp-dsh",
      ]);
      expect(Object.values(body).map((status) => status.displayName)).toEqual([
        "Codex",
        "Antigravity",
        "Pi",
        "Hermes Agent",
        "Grok Build",
        "Cursor",
        "DeepSeek Harness",
      ]);
      expect(warn).toHaveBeenCalledWith(
        {
          failure: "status_request_failed",
          hostId: host.id,
          providerId: "claude-code",
        },
        "Failed to load provider installation status; omitting provider",
      );

      // After one good answer, a later failure reports it instead (#2670).
      claudeFails = false;
      await harness.app.request(`${API}/hosts/${host.id}/provider-clis/status`);
      claudeFails = true;
      const again = (await readJson(
        await harness.app.request(
          `${API}/hosts/${host.id}/provider-clis/status`,
        ),
      )) as ProviderCliStatusResponse;
      expect(again["claude-code"]?.installed).toBe(true);

      // An answer older than 5 minutes is not reported.
      const realNow = Date.now;
      vi.spyOn(Date, "now").mockImplementation(() => realNow() + 6 * 60_000);
      heartbeatSession(harness.db, session.id, Date.now() + 60_000);
      const stale = (await readJson(
        await harness.app.request(
          `${API}/hosts/${host.id}/provider-clis/status`,
        ),
      )) as ProviderCliStatusResponse;
      vi.restoreAllMocks();
      expect(stale["claude-code"]).toBeUndefined();
    });
  });

  it("preserves the host unavailable route error when the target host is offline", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "provider-installation-offline-host",
      });
      harness.hub.unregisterDaemon(session.id);

      const response = await harness.app.request(
        `${API}/hosts/${host.id}/provider-clis/status`,
      );

      expect(response.status).toBe(502);
      expect(await readJson(response)).toMatchObject({
        code: "host_unavailable",
      });
    });
  });

  it.each(["suspended", "suspending"] as const)(
    "does not resume a %s machine when reading provider status",
    async (phase) => {
      await withTestHarness(async (harness) => {
        const { host } = seedHostSession(harness.deps, {
          id: "provider-installation-suspended-host",
        });
        registerInstallationProviders(
          harness,
          ["suspended-installed-provider"],
          "installed",
        );
        const resume = vi.fn(async () => ({ resource: { id: "owned" } }));
        const record = {
          pluginId: "test-machine",
          provider: validatePluginMachineProviderDeclaration({
            description: "Provision a test machine.",
            icon: "Terminal",
            id: "test-machine",
            displayName: "Test machine",

            reconcileCleanup: async () => ({ status: "removed" }),
            create: async () => ({
              status: "created",
              name: "Test machine",
              hostId: host.id,
              resource: { id: "owned" },
            }),
            suspend: async () => ({ resource: { id: "owned" } }),
            resume,
            remove: async () => ({ status: "removed" }),
          }),
        };
        setPluginMachineProviderBridge({
          listMachineProviders: () => [record],
          getMachineProvider: () => record,
          invokeProvider: async (_pluginId, _label, run) => ({
            ok: true,
            value: await run(),
          }),
          decisionTimeoutMs: 10_000,
        });
        try {
          updateHost(harness.db, harness.hub, host.id, {
            machineProviderId: "test-machine",
            phase,
            suspendedAt: phase === "suspended" ? Date.now() : null,
            resource: { id: "owned" },
          });
          const rpc = vi.spyOn(harness.hub, "requestHostOnlineRpc");
          const response = await harness.app.request(
            `${API}/hosts/${host.id}/provider-clis/status`,
          );
          expect(response.status).toBe(502);
          expect(await readJson(response)).toMatchObject({
            code: "host_unavailable",
          });
          expect(getHost(harness.db, host.id)?.phase).toBe(phase);
          expect(resume).not.toHaveBeenCalled();
          expect(rpc).not.toHaveBeenCalled();
        } finally {
          setPluginMachineProviderBridge(undefined);
        }
      });
    },
  );

  it("finishes stalled provider aggregation before the SDK request timeout", async () => {
    const statusRequestBatchSize = 3;
    const expectedStatusRequestCount = 9;
    const providers = Array.from({ length: 11 }, (_, index) => ({
      id: `stalled-installation-${index + 1}`,
      displayName: `Stalled installation ${index + 1}`,
    }));
    const statusTimeouts: number[] = [];
    const deadlineExceededProviderIds: string[] = [];
    const pendingStatusRequests: Array<{
      resolve: (value: null) => void;
      timeoutMs: number;
    }> = [];
    let now = 0;
    let resolveStatusRequestBatch: (() => void) | null = null;
    const waitForStatusRequestBatch = async (): Promise<void> => {
      if (pendingStatusRequests.length === statusRequestBatchSize) return;
      await new Promise<void>((resolve) => {
        resolveStatusRequestBatch = resolve;
      });
    };
    const responsePromise = aggregateProviderInstallations(providers, {
      deadlineMs: PROVIDER_INSTALLATION_STATUS_TIMEOUT_MS,
      now: () => now,
      onDeadlineExceeded: (provider) => {
        deadlineExceededProviderIds.push(provider.id);
      },
      prepare: () => async (timeoutMs) => {
        statusTimeouts.push(timeoutMs);
        return new Promise<null>((resolve) => {
          pendingStatusRequests.push({ resolve, timeoutMs });
          if (pendingStatusRequests.length === statusRequestBatchSize) {
            resolveStatusRequestBatch?.();
            resolveStatusRequestBatch = null;
          }
        });
      },
    });

    for (
      let completedRequests = 0;
      completedRequests < expectedStatusRequestCount;
      completedRequests += statusRequestBatchSize
    ) {
      await waitForStatusRequestBatch();
      const batch = pendingStatusRequests.splice(0, statusRequestBatchSize);
      now += Math.max(...batch.map(({ timeoutMs }) => timeoutMs));
      for (const { resolve } of batch) resolve(null);
    }

    await expect(responsePromise).resolves.toEqual({});
    expect(now).toBe(PROVIDER_INSTALLATION_STATUS_TIMEOUT_MS);
    expect(now).toBeLessThan(DEFAULT_ROOM_REQUEST_TIMEOUT_MS);
    expect(statusTimeouts).toHaveLength(expectedStatusRequestCount);
    expect(statusTimeouts.some((timeout) => timeout < COMMAND_TIMEOUT_MS)).toBe(
      true,
    );
    expect(deadlineExceededProviderIds).toEqual([
      "stalled-installation-10",
      "stalled-installation-11",
    ]);
    expect(pendingStatusRequests).toEqual([]);
  });

  it("dispatches install/update by registered provider id", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "provider-installation-run-host",
      });
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: handleProviderInstallationRpc,
      });

      const response = await harness.app.request(
        `${API}/hosts/${host.id}/provider-clis/install`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            provider: "claude-code",
            actionKind: "update",
          }),
        },
      );

      expect(response.status).toBe(200);
      expect(await response.text()).toContain(
        '"type":"completed","provider":"claude-code"',
      );
      expect(responder.requests.at(-1)?.command).toMatchObject({
        type: "provider.installation.run",
        providerId: "claude-code",
        action: "update",
      });

      const unsupported = await harness.app.request(
        `${API}/hosts/${host.id}/provider-clis/install`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            provider: "no-such-provider",
            actionKind: "install",
          }),
        },
      );
      expect(unsupported.status).toBe(404);
      expect(await readJson(unsupported)).toMatchObject({
        code: "provider_installation_unavailable",
      });
    });
  });

  // undici drops a request with no headers, or no body bytes, for 300s (#4444).
  it("answers a slow install at once, keeps it alive, and ends with its HTTP error", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "provider-installation-slow-host",
      });
      const held = createDeferredPromise<HostRpcHandlerResult>();
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: () => held.promise,
      });
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        const response = await harness.app.request(
          `${API}/hosts/${host.id}/provider-clis/install`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              provider: "claude-code",
              actionKind: "install",
            }),
          },
        );
        expect(response.status).toBe(200);
        const reader = response
          .body!.pipeThrough(new TextDecoderStream())
          .getReader();
        vi.advanceTimersByTime(PROVIDER_CLI_INSTALL_KEEPALIVE_MS);
        expect(await reader.read()).toEqual({ done: false, value: "\n" });
        held.resolve({
          ok: false,
          errorCode: "host_offline",
          errorMessage: "The machine went away",
        });
        expect(JSON.parse((await reader.read()).value!)).toEqual({
          error: {
            status: 502,
            body: expect.objectContaining({ code: "host_offline" }),
          },
        });
        expect((await reader.read()).done).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("stops the keepalive, not the install, when the client leaves", async () => {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "provider-installation-left-host",
      });
      const held = createDeferredPromise<HostRpcHandlerResult>();
      registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: () => held.promise,
      });
      const notified = new Promise<void>((resolve) => {
        const stop = harness.hub.onChangedMessage((message) => {
          if (
            message.entity === "host" &&
            message.changes.includes("provider-cli-status-changed")
          ) {
            stop();
            resolve();
          }
        });
      });
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        const response = await harness.app.request(
          `${API}/hosts/${host.id}/provider-clis/install`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              provider: "claude-code",
              actionKind: "install",
            }),
          },
        );
        await response.body!.cancel();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
      held.resolve({
        ok: true,
        result: {
          events: [
            {
              type: "completed",
              provider: "claude-code",
              exitCode: 0,
              signal: null,
              success: true,
            },
          ],
        },
      });
      await notified;
    });
  });

  it("refreshes an installed-only provider after a successful install", async () => {
    await withTestHarness(async (harness) => {
      registerInstallationProviders(
        harness,
        ["installable-agent"],
        "installed",
      );
      const { host, session } = seedHostSession(harness.deps, {
        id: "provider-installation-refresh-host",
      });
      let installed = false;
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: (request) => {
          if (request.command.type === "provider.installation.run") {
            installed = true;
          }
          return handleProviderInstallationRpc(request, installed);
        },
      });
      const listProviderIds = async (): Promise<string[]> => {
        const response = await harness.app.request(
          `${API}/system/providers?hostId=${host.id}`,
        );
        expect(response.status).toBe(200);
        return systemProviderInfoSchema
          .array()
          .parse(await readJson(response))
          .map((provider) => provider.id);
      };
      const installProvider = () =>
        harness.app.request(`${API}/hosts/${host.id}/provider-clis/install`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            provider: "installable-agent",
            actionKind: "install",
          }),
        });
      const providerHealthRequests = () =>
        responder.requests.filter(
          (request) =>
            request.command.type === "provider.health" &&
            request.command.providerId === "installable-agent",
        );

      expect(await listProviderIds()).not.toContain("installable-agent");
      const installResponse = await installProvider();
      expect(installResponse.status).toBe(200);
      expect(await installResponse.text()).toContain('"success":true');
      expect(await listProviderIds()).toContain("installable-agent");
      expect(providerHealthRequests()).toHaveLength(2);
    });
  });

  // Each status read can make the host run npm and `claude doctor` (#3070).
  const upToDate = {
    ...installationStatus("claude-code"),
    latestVersion: "1.0.0",
    installAction: null,
    needsUpdate: false,
  };
  async function withAutoUpdateSweep(
    status: Omit<ProviderCliStatusResponse[string], "displayName">,
    run: (
      sweepAt: (minutes: number) => Promise<string[]>,
      setAutoUpdate: (providers: string[]) => Promise<() => string[]>,
    ) => Promise<void>,
  ) {
    await withTestHarness(async (harness) => {
      const { host, session } = seedHostSession(harness.deps, {
        id: "provider-auto-update-host",
      });
      setAppSettings(harness.db, {
        ...getAppSettings(harness.db),
        providerAutoUpdate: ["claude-code"],
      });
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: (request) =>
          request.command.type === "provider.installation.status"
            ? { ok: true, result: status }
            : {
                ok: true,
                result: {
                  events: [
                    {
                      type: "completed",
                      provider: "claude-code",
                      exitCode: 1,
                      signal: null,
                      success: false,
                    },
                  ],
                },
              },
      });
      // An update notifies once when it starts and once when it ends.
      let notices = 0;
      const stop = harness.hub.onChangedMessage((message) => {
        if (
          message.entity === "host" &&
          message.changes.includes("provider-cli-status-changed")
        )
          notices++;
      });
      const sentSince = (seen: number) => () =>
        responder.requests.slice(seen).map((request) => request.command.type);
      const start = Date.now();
      let clock = start;
      vi.spyOn(Date, "now").mockImplementation(() => clock);
      try {
        await run(
          async (minutes) => {
            clock = start + minutes * 60_000;
            heartbeatSession(harness.db, session.id, clock + 60_000);
            const [seen, noticed] = [responder.requests.length, notices];
            await runProviderAutoUpdates(harness.deps);
            await vi.waitFor(() => expect(notices - noticed).not.toBe(1));
            return sentSince(seen)();
          },
          async (providers) => {
            const sent = sentSince(responder.requests.length);
            const put = await harness.app.request(`${API}/settings/general`, {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                ...getAppSettings(harness.db),
                providerAutoUpdate: providers,
              }),
            });
            expect(put.status).toBe(200);
            return sent;
          },
        );
      } finally {
        stop();
        vi.restoreAllMocks();
      }
    });
  }

  it("re-reads an up-to-date provider at most every 30 minutes in the background", async () => {
    await withAutoUpdateSweep(upToDate, async (sweepAt) => {
      expect(await sweepAt(0)).toEqual(["provider.installation.status"]);
      expect(await sweepAt(2)).toEqual([]);
      const recheck = PROVIDER_AUTO_UPDATE_RECHECK_MS / 60_000;
      expect(await sweepAt(recheck - 1)).toEqual([]);
      expect(await sweepAt(recheck)).toEqual(["provider.installation.status"]);
    });
  });

  it("still retries a failed background update after two minutes", async () => {
    await withAutoUpdateSweep(
      installationStatus("claude-code"),
      async (sweepAt) => {
        expect(await sweepAt(0)).toEqual([
          "provider.installation.status",
          "provider.installation.run",
        ]);
        expect(
          await sweepAt(PROVIDER_AUTO_UPDATE_INTERVAL_MS / 60_000 + 1),
        ).toEqual([
          "provider.installation.status",
          "provider.installation.run",
        ]);
      },
    );
  });

  it("checks a provider at once when its auto-update is turned back on", async () => {
    const status = { ...upToDate };
    await withAutoUpdateSweep(status, async (sweepAt, setAutoUpdate) => {
      expect(await sweepAt(0)).toEqual(["provider.installation.status"]);
      await setAutoUpdate([]);
      Object.assign(status, installationStatus("claude-code"));
      const sent = await setAutoUpdate(["claude-code"]);
      await vi.waitFor(() =>
        expect(sent()).toEqual([
          "provider.installation.status",
          "provider.installation.run",
        ]),
      );
    });
  });

  it("leaves missing Hermes alone until the user requests installation", async () => {
    await withTestHarness(async (harness) => {
      const provider = "acp-hermes-agent";
      const { host, session } = seedHostSession(harness.deps);
      seedPrimaryHost(harness.deps, host.id);
      const missing = {
        ...upToDate,
        executableName: "hermes",
        executablePath: null,
        installed: false,
        installSource: "notInstalled",
        currentVersion: null,
        latestVersion: null,
        installAction: { kind: "install", label: "Install", command: "install.sh" },
      } as const;
      const responder = registerHostRpcResponder(harness, {
        hostId: host.id,
        sessionId: session.id,
        handle: (request) =>
          request.command.type === "provider.installation.status"
            ? { ok: true, result: missing }
            : handleProviderInstallationRpc(request),
      });

      // The old first-launch installer skipped test environments.
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");
      try {
        await runProviderAutoUpdates(harness.deps);
        expect(responder.requests).toHaveLength(0);
        setAppSettings(harness.db, {
          ...getAppSettings(harness.db),
          providerAutoUpdate: [provider],
        });
        await runProviderAutoUpdates(harness.deps, host.id);
      } finally {
        vi.unstubAllEnvs();
      }
      const commands = () => responder.requests.map(({ command }) => command);
      const status = { type: "provider.installation.status", providerId: provider };
      expect(commands()).toMatchObject([status]);

      const response = await harness.app.request(
        `${API}/hosts/${host.id}/provider-clis/install`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider, actionKind: "install" }),
        },
      );
      expect(response.status).toBe(200);
      expect(commands()).toMatchObject([
        status,
        { type: "provider.installation.run", providerId: provider, action: "install" },
      ]);
    });
  });
});
