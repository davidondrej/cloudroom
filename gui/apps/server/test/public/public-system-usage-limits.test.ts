import type {
  ProviderUsage,
  ProviderUsageResponse,
} from "@cloudroom/host-daemon-contract";
import { describe, expect, it, vi } from "vitest";
import { registerHostRpcResponder } from "../helpers/host-rpc.js";
import { readJson } from "../helpers/json.js";
import { minimalProviderRegistration } from "../helpers/provider-registry.js";
import { seedHost, seedHostSession, seedPrimaryHost } from "../helpers/seed.js";
import { withTestHarness } from "../helpers/test-app.js";

const USAGE_RESPONSE: ProviderUsageResponse = {
  codex: {
    status: "ok",
    accountEmail: "codex@example.com",
    planLabel: "Plus",
    windows: [{ label: "5-hour", usedPercent: 42, resetsAt: null }],
  },
  "claude-code": { status: "unauthenticated" },
  "acp-cursor": { status: "unauthenticated" },
  "acp-grok": { status: "unauthenticated" },
};

function providerUsage(providerId: string): ProviderUsage | null {
  return USAGE_RESPONSE[providerId] ?? null;
}

function handleUsageRequest(
  request: Parameters<
    Parameters<typeof registerHostRpcResponder>[1]["handle"]
  >[0],
) {
  if (request.command.type === "provider.health") {
    return {
      ok: true as const,
      result: {
        supported: true as const,
        health: {
          status: "not_installed" as const,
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
  if (request.command.type === "provider.usage") {
    const usage = providerUsage(request.command.providerId);
    return usage === null
      ? { ok: true as const, result: { supported: false as const } }
      : {
          ok: true as const,
          result: { supported: true as const, usage },
        };
  }
  throw new Error(`Unexpected command ${request.command.type}`);
}

describe("GET /api/v1/system/usage-limits", () => {
  it("does not start a usage probe the provider did not declare", async () => {
    await withTestHarness(async (harness) => {
      harness.deps.providerRegistry.register(
        minimalProviderRegistration({
          pluginId: "provider-no-usage",
          info: {
            id: "no-usage",
            pluginId: "provider-no-usage",
            displayName: "No Usage",
            logoUrl: null,
            available: true,
            maintenance: { health: false, usage: false, installation: false },
            capabilities: {
              supportsThreadArchive: false,
              supportsThreadRename: false,
              supportsServiceTier: false,
              supportsNativeUserQuestion: false,
              supportsFork: false,
              supportsSessionRewind: false,
              modelCatalogScope: "workspace",
              permissionModes: ["full"],
            },
            composerActions: [],
            completedTurnDisplay: "collapse",
          },
          serverCapabilities: {
            reasoningLevels: ["medium"],
            fork: "none",
            supportsManualCompaction: false,
          },
        }),
      );
      const primary = seedHostSession(harness.deps, { id: "host-primary" });
      seedPrimaryHost(harness.deps, primary.host.id);
      const responder = registerHostRpcResponder(harness, {
        hostId: primary.host.id,
        sessionId: primary.session.id,
        handle: handleUsageRequest,
      });

      const response = await harness.app.request("/api/v1/system/usage-limits");

      expect(response.status).toBe(200);
      expect(await readJson(response)).toEqual(USAGE_RESPONSE);
      expect(
        responder.requests.some(
          (request) =>
            request.command.type === "provider.usage" &&
            request.command.providerId === "no-usage",
        ),
      ).toBe(false);
      expect(
        responder.requests.some(
          (request) => request.command.type === "provider.health",
        ),
      ).toBe(false);
    });
  });

  it("loads one provider without waiting for its peers", async () => {
    await withTestHarness(async (harness) => {
      const primary = seedHostSession(harness.deps, { id: "host-primary" });
      seedPrimaryHost(harness.deps, primary.host.id);
      const responder = registerHostRpcResponder(harness, {
        hostId: primary.host.id,
        sessionId: primary.session.id,
        handle: handleUsageRequest,
      });

      const response = await harness.app.request(
        "/api/v1/system/usage-limits?providerId=codex",
      );

      expect(response.status).toBe(200);
      expect(await readJson(response)).toEqual({ codex: USAGE_RESPONSE.codex });
      expect(
        responder.requests.flatMap((request) =>
          request.command.type === "provider.usage"
            ? [request.command.providerId]
            : [],
        ),
      ).toEqual(["codex"]);
      expect(
        responder.requests.some(
          (request) => request.command.type === "provider.health",
        ),
      ).toBe(false);
    });
  });

  it("continues to use the primary machine when no host is selected", async () => {
    await withTestHarness(async (harness) => {
      const primary = seedHostSession(harness.deps, { id: "host-primary" });
      seedPrimaryHost(harness.deps, primary.host.id);
      const responder = registerHostRpcResponder(harness, {
        hostId: primary.host.id,
        sessionId: primary.session.id,
        handle: handleUsageRequest,
      });

      const response = await harness.app.request("/api/v1/system/usage-limits");

      expect(response.status).toBe(200);
      expect(await readJson(response)).toEqual(USAGE_RESPONSE);
      // Claude's probe starts after the saved-account lookup, so only the set is fixed.
      expect(
        responder.requests
          .flatMap((request) =>
            request.command.type === "provider.usage"
              ? [request.command.providerId]
              : [],
          )
          .sort(),
      ).toEqual(["acp-antigravity", "acp-cursor", "acp-grok", "claude-code", "codex"]);
    });
  });

  it("reports the saved Claude account in use on this computer, not the CLI's own login (#3558)", async () => {
    await withTestHarness(async (harness) => {
      const primary = seedHostSession(harness.deps, { id: "host-primary" });
      seedPrimaryHost(harness.deps, primary.host.id);
      const remote = seedHostSession(harness.deps, { id: "host-remote" });
      const localLogin: ProviderUsage = {
        status: "ok",
        accountEmail: "local@example.com",
        planLabel: "Pro",
        windows: [{ label: "Weekly limit", usedPercent: 5, resetsAt: null }],
      };
      const handle: typeof handleUsageRequest = (request) =>
        request.command.type === "provider.usage" &&
        request.command.providerId === "claude-code"
          ? { ok: true, result: { supported: true, usage: localLogin } }
          : handleUsageRequest(request);
      const responders = [primary, remote].map((seeded) =>
        registerHostRpcResponder(harness, {
          hostId: seeded.host.id,
          sessionId: seeded.session.id,
          handle,
        }),
      );
      const view = { limitedUntil: null, error: null, credits: null };
      const weekly = { label: "Weekly limit", usedPercent: 80 };
      let accounts = [
        { ...view, id: "local", email: "local@example.com", plan: "Pro" },
        { ...view, id: "work", email: "work@example.com", plan: "Max 20x" },
      ].map((account) => ({
        ...account,
        inUse: account.id === "work",
        signedOut: false,
        localSignedOut: false,
        windows: [{ ...weekly, resetsAt: Date.UTC(2026, 11, 7) }],
      }));
      vi.spyOn(harness.pluginService, "list").mockReturnValue([
        { id: "accounts", source: "builtin:accounts" },
      ] as ReturnType<typeof harness.pluginService.list>);
      vi.spyOn(harness.pluginService, "getRpcHandler").mockReturnValue({
        outcome: "found",
        value: {} as never,
      });
      vi.spyOn(harness.pluginService, "invokeRpcHandler").mockImplementation(
        async () => ({ ok: true, result: accounts }),
      );
      const claude = async (query = "") =>
        (
          (await readJson(
            await harness.app.request(
              `/api/v1/system/usage-limits?providerId=claude-code${query}`,
            ),
          )) as ProviderUsageResponse
        )["claude-code"];

      expect(await claude()).toEqual({
        status: "ok",
        accountEmail: "work@example.com",
        planLabel: "Max 20x",
        windows: [{ ...weekly, resetsAt: "2026-12-07T00:00:00.000Z" }],
        credits: null,
      });
      expect(responders[0]!.requests).toHaveLength(0);
      // A rejected one-year token whose full login still runs Local turns is not signed out here.
      accounts = accounts.map((account) => ({ ...account, signedOut: true }));
      expect(await claude()).toMatchObject({
        status: "ok",
        accountEmail: "work@example.com",
      });
      accounts = accounts.map((account) => ({
        ...account,
        localSignedOut: account.id === "work",
      }));
      expect(await claude()).toEqual({ status: "expired" });
      accounts = accounts.map((account) => ({
        ...account,
        signedOut: false,
        localSignedOut: false,
      }));
      // Another machine runs Claude on its own login there, and the usage box shows it as that machine's row.
      expect(await claude(`&hostId=${remote.host.id}`)).toEqual(localLogin);
      accounts = accounts.map((account) => ({
        ...account,
        inUse: account.id === "local",
      }));
      expect(await claude()).toEqual(localLogin);
    });
  });

  it("reports the saved Codex account in use, and This Mac's own Codex login when a read names this computer (#3759)", async () => {
    await withTestHarness(async (harness) => {
      const primary = seedHostSession(harness.deps, { id: "host-primary" });
      seedPrimaryHost(harness.deps, primary.host.id);
      const responder = registerHostRpcResponder(harness, {
        hostId: primary.host.id,
        sessionId: primary.session.id,
        handle: handleUsageRequest,
      });
      const weekly = { label: "Weekly limit", usedPercent: 30 };
      let accounts = [
        { id: "local", email: null, plan: null },
        { id: "work", email: "work@example.com", plan: "Pro" },
      ].map((account) => ({
        ...account,
        inUse: account.id === "work",
        limitedUntil: null,
        error: null,
        credits: null,
        localSignedOut: false,
        windows: [{ ...weekly, resetsAt: Date.UTC(2026, 11, 7) }],
      }));
      vi.spyOn(harness.pluginService, "list").mockReturnValue([
        { id: "accounts", source: "builtin:accounts" },
      ] as ReturnType<typeof harness.pluginService.list>);
      vi.spyOn(harness.pluginService, "getRpcHandler").mockReturnValue({
        outcome: "found",
        value: {} as never,
      });
      const list = vi
        .spyOn(harness.pluginService, "invokeRpcHandler")
        .mockImplementation(async () => ({ ok: true, result: accounts }));
      const codex = async (query = "") =>
        (
          (await readJson(
            await harness.app.request(
              `/api/v1/system/usage-limits?providerId=codex${query}`,
            ),
          )) as ProviderUsageResponse
        ).codex;

      expect(await codex()).toEqual({
        status: "ok",
        accountEmail: "work@example.com",
        planLabel: "Pro",
        windows: [{ ...weekly, resetsAt: "2026-12-07T00:00:00.000Z" }],
        credits: null,
      });
      expect(list.mock.calls[0]?.[3]).toEqual({ provider: "codex" });
      expect(responder.requests).toHaveLength(0);
      // The usage box and the Accounts page read This Mac's row by naming it, so it never asks the plugin back.
      expect(await codex(`&hostId=${primary.host.id}`)).toEqual(
        USAGE_RESPONSE.codex,
      );
      expect(list).toHaveBeenCalledTimes(1);
      accounts = accounts.map((account) => ({
        ...account,
        inUse: account.id === "local",
      }));
      expect(await codex()).toEqual(USAGE_RESPONSE.codex);
    });
  });

  it("shares saved Cursor usage with Grok but keeps a named machine's own login (#6322)", async () => {
    await withTestHarness(async (harness) => {
      const primary = seedHostSession(harness.deps, { id: "host-primary" });
      seedPrimaryHost(harness.deps, primary.host.id);
      registerHostRpcResponder(harness, {
        hostId: primary.host.id,
        sessionId: primary.session.id,
        handle: handleUsageRequest,
      });
      const windows = [{ label: "Plan usage", usedPercent: 24, resetsAt: null }];
      const account = {
        id: "work", email: "work@example.com", plan: "Pro", inUse: true,
        limitedUntil: null, error: null, credits: null, localSignedOut: false, windows,
      };
      vi.spyOn(harness.pluginService, "list").mockReturnValue([
        { id: "accounts", source: "builtin:accounts" },
      ] as ReturnType<typeof harness.pluginService.list>);
      vi.spyOn(harness.pluginService, "getRpcHandler").mockReturnValue({
        outcome: "found",
        value: {} as never,
      });
      vi.spyOn(harness.pluginService, "invokeRpcHandler").mockImplementation(
        async (_id, _method, _handler, input) => ({
          ok: true,
          result: (input as { provider: string }).provider === "acp-cursor" ? [account] : [],
        }),
      );

      const path = "/api/v1/system/usage-limits";
      const saved = {
        status: "ok", accountEmail: account.email, planLabel: "Pro", windows, credits: null,
      };
      expect(await readJson(await harness.app.request(path))).toEqual({
        ...USAGE_RESPONSE,
        "acp-cursor": saved,
        "acp-grok": saved,
      });
      const named = await harness.app.request(`${path}?hostId=${primary.host.id}`);
      expect(await readJson(named)).toEqual(USAGE_RESPONSE);
    });
  });

  it("routes an explicit machine selection to that host daemon", async () => {
    await withTestHarness(async (harness) => {
      const primary = seedHost(harness.deps, { id: "host-primary" });
      seedPrimaryHost(harness.deps, primary.id);
      const remote = seedHostSession(harness.deps, {
        id: "host-remote",
        name: "builder",
      });
      const responder = registerHostRpcResponder(harness, {
        hostId: remote.host.id,
        sessionId: remote.session.id,
        handle: handleUsageRequest,
      });

      const response = await harness.app.request(
        `/api/v1/system/usage-limits?hostId=${remote.host.id}`,
      );

      expect(response.status).toBe(200);
      expect(await readJson(response)).toEqual(USAGE_RESPONSE);
      expect(
        responder.requests.flatMap((request) =>
          request.command.type === "provider.usage"
            ? [request.command.providerId]
            : [],
        ),
      ).toEqual(["claude-code", "codex", "acp-antigravity", "acp-grok", "acp-cursor"]);
    });
  });
});
