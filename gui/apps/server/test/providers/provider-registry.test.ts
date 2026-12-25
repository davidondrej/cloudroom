import { createDeferredPromise } from "@cloudroom/test-helpers";
import { describe, expect, it, vi } from "vitest";
import {
  createProviderRegistryService,
  type ProviderInstalledProbeResult,
} from "../../src/services/providers/provider-registry.js";
import { minimalProviderRegistration } from "../helpers/provider-registry.js";

const CURSOR_LIKE_INFO = {
  pluginId: "provider-acp",
  available: true,
  maintenance: { health: true, usage: true, installation: false },
  capabilities: {
    supportsThreadArchive: false,
    supportsThreadRename: false,
    supportsServiceTier: false,
    supportsNativeUserQuestion: false,
    supportsFork: false,
    supportsSessionRewind: false,
    modelCatalogScope: "workspace" as const,
    permissionModes: ["full" as const],
  },
  composerActions: [],
  completedTurnDisplay: "collapse" as const,
  displayName: "Plugin Provider",
  id: "plugin-provider",
  logoUrl: null,
};

const MINIMAL_SERVER_CAPABILITIES = {
  supportsManualCompaction: false,
  reasoningLevels: ["medium" as const],
  fork: "none" as const,
};

function registerProvider(
  registry: ReturnType<typeof createProviderRegistryService>,
  id: string,
  pluginId: string,
  installRank?: { bundledIndex: number | null; installedAt: number },
): { dispose(): void } {
  return registry.register({
    ...minimalProviderRegistration({
      pluginId,
      info: { ...CURSOR_LIKE_INFO, id },
      serverCapabilities: MINIMAL_SERVER_CAPABILITIES,
    }),
    ...(installRank === undefined ? {} : { installRank }),
  });
}

describe("provider registry policy accessors", () => {
  it("answers from the registration, not a core seed", () => {
    const registry = createProviderRegistryService();
    registry.register(
      minimalProviderRegistration({
        pluginId: "provider-codex",
        info: {
          ...CURSOR_LIKE_INFO,
          id: "codex",
          capabilities: {
            ...CURSOR_LIKE_INFO.capabilities,
            supportsFork: true,
            supportsSessionRewind: true,
            modelCatalogScope: "workspace",
            permissionModes: ["accept-edits", "full"],
          },
        },
        serverCapabilities: MINIMAL_SERVER_CAPABILITIES,
      }),
    );
    expect(registry.getServerCapabilities("codex")).toStrictEqual(
      MINIMAL_SERVER_CAPABILITIES,
    );
    expect(registry.getSupportedPermissionModes("codex")).toStrictEqual([
      "accept-edits",
      "full",
    ]);
    expect(registry.supportsFork("codex")).toBe(true);
  });

  it("answers for an unregistered acp-* id exactly as for any unknown id", () => {
    const registry = createProviderRegistryService();
    expect(registry.getServerCapabilities("acp-custom-agent")).toBeNull();
    expect(registry.getSupportedPermissionModes("acp-custom-agent")).toBeNull();
    expect(registry.supportsFork("acp-custom-agent")).toBe(false);
    expect(registry.supportsSessionRewind("acp-custom-agent")).toBe(false);
    expect(registry.supportsManualCompaction("acp-opencode")).toBe(false);
  });

  it("answers null/false for unknown provider ids", () => {
    const registry = createProviderRegistryService();
    expect(registry.getServerCapabilities("nope")).toBeNull();
    expect(registry.getSupportedPermissionModes("nope")).toBeNull();
    expect(registry.supportsFork("nope")).toBe(false);
  });

  it("stops claiming capabilities for a provider whose plugin is gone", () => {
    const registry = createProviderRegistryService();
    const handle = registry.register(
      minimalProviderRegistration({
        pluginId: "provider-codex",
        info: { ...CURSOR_LIKE_INFO, id: "codex" },
        serverCapabilities: {
          ...MINIMAL_SERVER_CAPABILITIES,
          supportsManualCompaction: true,
        },
      }),
    );
    expect(registry.supportsManualCompaction("codex")).toBe(true);

    handle.dispose();
    expect(registry.get("codex")).toBeNull();
    expect(registry.supportsManualCompaction("codex")).toBe(false);
    expect(registry.getServerCapabilities("codex")).toBeNull();
  });
});

describe("provider registry ordering", () => {
  it("lists bundled plugins first in bundled order, then others by install time", () => {
    const registry = createProviderRegistryService();
    registerProvider(registry, "late-agent", "late", {
      bundledIndex: null,
      installedAt: 2_000,
    });
    registerProvider(registry, "pi", "provider-pi", {
      bundledIndex: 2,
      installedAt: 5_000,
    });
    registerProvider(registry, "early-agent", "early", {
      bundledIndex: null,
      installedAt: 1_000,
    });
    registerProvider(registry, "codex", "provider-codex", {
      bundledIndex: 0,
      installedAt: 9_000,
    });

    expect(registry.list().map((entry) => entry.info.id)).toStrictEqual([
      "codex",
      "pi",
      "early-agent",
      "late-agent",
    ]);
  });

  it("keeps registration order among entries with no install rank", () => {
    const registry = createProviderRegistryService();
    registerProvider(registry, "zeta-agent", "zeta");
    registerProvider(registry, "alpha-agent", "alpha");
    registerProvider(registry, "codex", "provider-codex", {
      bundledIndex: 0,
      installedAt: 0,
    });

    expect(registry.list().map((entry) => entry.info.id)).toStrictEqual([
      "codex",
      "zeta-agent",
      "alpha-agent",
    ]);
  });

  it("re-enabling a provider plugin restores its listing position", () => {
    const registry = createProviderRegistryService();
    registerProvider(registry, "codex", "provider-codex", {
      bundledIndex: 0,
      installedAt: 0,
    });
    const pi = registerProvider(registry, "pi", "provider-pi", {
      bundledIndex: 1,
      installedAt: 0,
    });
    registerProvider(registry, "acp-opencode", "provider-acp", {
      bundledIndex: 2,
      installedAt: 0,
    });

    pi.dispose();
    expect(registry.list().map((entry) => entry.info.id)).toStrictEqual([
      "codex",
      "acp-opencode",
    ]);

    registerProvider(registry, "pi", "provider-pi", {
      bundledIndex: 1,
      installedAt: 0,
    });
    expect(registry.list().map((entry) => entry.info.id)).toStrictEqual([
      "codex",
      "pi",
      "acp-opencode",
    ]);
  });

  it("lists the default first, then the most used, and reads a default only when registered", () => {
    const preferences = {
      usage: new Map([
        ["acp-opencode", 9],
        ["ghost", 5],
        ["pi", 2],
      ]) as ReadonlyMap<string, number>,
      defaultProviderId: "ghost" as string | null,
    };
    const registry = createProviderRegistryService({
      readUserProviderPreferences: () => preferences,
    });
    registerProvider(registry, "codex", "provider-codex", {
      bundledIndex: 0,
      installedAt: 0,
    });
    registerProvider(registry, "pi", "provider-pi", {
      bundledIndex: 1,
      installedAt: 0,
    });
    registerProvider(registry, "acp-opencode", "provider-acp", {
      bundledIndex: 2,
      installedAt: 0,
    });

    expect(registry.list().map((entry) => entry.info.id)).toStrictEqual([
      "acp-opencode",
      "pi",
      "codex",
    ]);
    expect(registry.getUserDefaultProviderId()).toBeNull();
    preferences.defaultProviderId = "codex";
    expect(registry.getUserDefaultProviderId()).toBe("codex");
    expect(registry.list().map((entry) => entry.info.id)).toStrictEqual([
      "codex",
      "acp-opencode",
      "pi",
    ]);
    const hidden = createProviderRegistryService({
      readUserProviderPreferences: () => ({
        ...preferences,
        hiddenProviderIds: ["acp-opencode"],
      }),
    });
    for (const entry of registry.list()) hidden.register(entry);
    expect(hidden.list().map((entry) => entry.info.id)).toStrictEqual([
      "codex",
      "pi",
      "acp-opencode",
    ]);
    preferences.defaultProviderId = null;
    preferences.usage = new Map();
    expect(registry.list().map((entry) => entry.info.id)).toStrictEqual([
      "codex",
      "pi",
      "acp-opencode",
    ]);
  });
});

describe("provider registry", () => {
  it("starts empty: providers exist only while a plugin declares them", () => {
    expect(createProviderRegistryService().list()).toStrictEqual([]);
  });

  it("rejects plugin registrations that shadow an existing provider", () => {
    const registry = createProviderRegistryService();
    registerProvider(registry, "third-party-agent", "first-plugin");
    expect(() =>
      registerProvider(registry, "third-party-agent", "impostor"),
    ).toThrow(/already registered/);
  });

  it("frees an id the moment its registration is disposed", () => {
    const registry = createProviderRegistryService();
    for (const providerId of ["codex", "pi", "acp-cursor", "acp-anything"]) {
      const handle = registerProvider(registry, providerId, "first-plugin");
      expect(() =>
        registerProvider(registry, providerId, "second-plugin"),
      ).toThrow(/already registered/);
      handle.dispose();
      registerProvider(registry, providerId, "second-plugin").dispose();
    }
  });

  it("adds and disposes plugin registrations", () => {
    const registry = createProviderRegistryService();
    const handle = registry.register(
      minimalProviderRegistration({
        pluginId: "some-plugin",
        info: CURSOR_LIKE_INFO,
        serverCapabilities: MINIMAL_SERVER_CAPABILITIES,
      }),
    );
    expect(registry.get("plugin-provider")).toMatchObject({
      pluginId: "some-plugin",
    });
    expect(registry.list()).toHaveLength(1);

    handle.dispose();
    expect(registry.get("plugin-provider")).toBeNull();
    expect(registry.list()).toHaveLength(0);

    const second = registry.register(
      minimalProviderRegistration({
        pluginId: "other-plugin",
        info: CURSOR_LIKE_INFO,
        serverCapabilities: MINIMAL_SERVER_CAPABILITIES,
      }),
    );
    handle.dispose();
    expect(registry.get("plugin-provider")).toMatchObject({
      pluginId: "other-plugin",
    });
    second.dispose();
  });

  it("releases a provider-scoped boot wait as soon as that provider registers", async () => {
    const registry = createProviderRegistryService({
      deferRegistrationsSettled: true,
    });
    let requestedProviderReady = false;
    let unrelatedProviderReady = false;
    const requestedWait = registry.whenProviderRegistered("codex").then(() => {
      requestedProviderReady = true;
    });
    const unrelatedWait = registry
      .whenProviderRegistered("claude-code")
      .then(() => {
        unrelatedProviderReady = true;
      });

    registerProvider(registry, "codex", "provider-codex");
    await requestedWait;

    expect(requestedProviderReady).toBe(true);
    expect(unrelatedProviderReady).toBe(false);

    registry.markRegistrationsSettled();
    await unrelatedWait;
    expect(unrelatedProviderReady).toBe(true);
  });

  it("releases an ACP wait only on that agent's own registration", async () => {
    const registry = createProviderRegistryService({
      deferRegistrationsSettled: true,
    });
    let released = false;
    const ready = registry.whenProviderRegistered("acp-opencode").then(() => {
      released = true;
    });

    registerProvider(registry, "acp-cursor", "provider-acp");
    await Promise.resolve();
    expect(released).toBe(false);

    registerProvider(registry, "acp-opencode", "provider-acp");
    await ready;
    expect(registry.get("acp-opencode")).not.toBeNull();
  });
});

describe("installed-state cache", () => {
  const INSTALLED: ProviderInstalledProbeResult = {
    installed: true,
    canInstall: true,
  };
  const NOT_INSTALLED: ProviderInstalledProbeResult = {
    installed: false,
    canInstall: false,
  };

  it("serves a remembered answer and dedupes concurrent probes", async () => {
    const registry = createProviderRegistryService({});
    registerProvider(registry, "codex", "provider-codex");
    const key = {
      hostId: "host_1",
      providerId: "codex",
    };

    expect(registry.lookupInstalled(key)).toBeUndefined();

    let probes = 0;
    const probe = () => {
      probes += 1;
      return Promise.resolve(INSTALLED);
    };
    const inFlight = probe();
    registry.rememberInstalled(key, inFlight);

    expect(await registry.lookupInstalled(key)).toEqual(INSTALLED);
    expect(await registry.lookupInstalled(key)).toEqual(INSTALLED);
    expect(probes).toBe(1);
  });

  it("serves the answer when the registration revision moves and replaces it after exactly one revalidation", async () => {
    const registry = createProviderRegistryService({});
    registerProvider(registry, "codex", "provider-codex");
    const key = {
      hostId: "host_1",
      providerId: "codex",
    };
    registry.rememberInstalled(key, Promise.resolve(INSTALLED));
    const held = createDeferredPromise<ProviderInstalledProbeResult>();
    const probe = vi.fn(() => held.promise);
    await registry.revalidateInstalled(key, probe);
    expect(probe).not.toHaveBeenCalled();

    registerProvider(registry, "claude-code", "provider-claude-code");

    expect(await registry.lookupInstalled(key)).toEqual(INSTALLED);
    const revalidation = registry.revalidateInstalled(key, probe);
    void registry.revalidateInstalled(key, probe);
    expect(probe).toHaveBeenCalledTimes(1);
    held.resolve(NOT_INSTALLED);
    await revalidation;
    expect(await registry.lookupInstalled(key)).toEqual(NOT_INSTALLED);
    await registry.revalidateInstalled(key, probe);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("runs three revalidations at once and skips one whose answer was replaced while it waited (#3830)", async () => {
    const registry = createProviderRegistryService({});
    const keys = ["a", "b", "c", "d", "e"].map((providerId) => ({
      hostId: "host_1",
      providerId,
    }));
    for (const key of keys) {
      registry.rememberInstalled(key, Promise.resolve(INSTALLED));
    }
    registerProvider(registry, "codex", "provider-codex");
    const held = keys.map(() =>
      createDeferredPromise<ProviderInstalledProbeResult>(),
    );
    const fourthStarted = createDeferredPromise<void>();
    const probes = held.map((deferred, index) =>
      vi.fn(() => {
        if (index === 3) fourthStarted.resolve();
        return deferred.promise;
      }),
    );
    const revalidations = keys.map((key, index) =>
      registry.revalidateInstalled(key, probes[index]!),
    );
    expect(probes.map((probe) => probe.mock.calls.length)).toEqual([
      1, 1, 1, 0, 0,
    ]);

    registry.rememberInstalled(keys[4]!, Promise.resolve(INSTALLED));
    held[0]!.resolve(NOT_INSTALLED);
    await fourthStarted.promise;
    for (const deferred of held) deferred.resolve(NOT_INSTALLED);
    await Promise.all(revalidations);
    expect(probes[4]).not.toHaveBeenCalled();
    expect(await registry.lookupInstalled(keys[0]!)).toEqual(NOT_INSTALLED);
    expect(await registry.lookupInstalled(keys[4]!)).toEqual(INSTALLED);
  });

  it("gives each machine its own three revalidation slots (#3830)", async () => {
    const registry = createProviderRegistryService({});
    const keys = [
      ...["a", "b", "c", "d"].map((providerId) => ({
        hostId: "host_1",
        providerId,
      })),
      { hostId: "host_2", providerId: "a" },
    ];
    for (const key of keys) {
      registry.rememberInstalled(key, Promise.resolve(INSTALLED));
    }
    registerProvider(registry, "codex", "provider-codex");
    const held = createDeferredPromise<ProviderInstalledProbeResult>();
    const probe = vi.fn(() => held.promise);
    const revalidations = keys.map((key) =>
      registry.revalidateInstalled(key, probe),
    );
    expect(probe).toHaveBeenCalledTimes(4);
    held.resolve(NOT_INSTALLED);
    await Promise.all(revalidations);
    expect(probe).toHaveBeenCalledTimes(5);
  });

  it("never lets a check for a replaced provider run or answer, and checks the new one next time (#3830)", async () => {
    const registry = createProviderRegistryService({});
    const codex = registerProvider(registry, "codex", "provider-codex");
    const pi = registerProvider(registry, "pi", "provider-pi");
    const keys = ["codex", "a", "b", "pi"].map((providerId) => ({
      hostId: "host_1",
      providerId,
    }));
    for (const key of keys) {
      registry.rememberInstalled(key, Promise.resolve(INSTALLED));
    }
    registerProvider(registry, "claude-code", "provider-claude-code");
    const held = createDeferredPromise<ProviderInstalledProbeResult>();
    const probe = vi.fn(() => held.promise);
    const revalidations = keys.map((key) =>
      registry.revalidateInstalled(key, probe),
    );
    expect(probe).toHaveBeenCalledTimes(3);

    codex.dispose();
    pi.dispose();
    registerProvider(registry, "codex", "provider-codex");
    registerProvider(registry, "pi", "provider-pi");
    held.resolve(NOT_INSTALLED);
    await Promise.all(revalidations);
    expect(probe).toHaveBeenCalledTimes(3);
    expect(await registry.lookupInstalled(keys[0]!)).toEqual(INSTALLED);
    expect(await registry.lookupInstalled(keys[1]!)).toEqual(NOT_INSTALLED);

    const next = vi.fn(() => Promise.resolve(NOT_INSTALLED));
    await registry.revalidateInstalled(keys[0]!, next);
    await registry.revalidateInstalled(keys[3]!, next);
    expect(next).toHaveBeenCalledTimes(2);
    expect(await registry.lookupInstalled(keys[3]!)).toEqual(NOT_INSTALLED);
  });

  it("drops an expired answer when its revalidation fails and never writes a revalidation over a newer answer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(1_800_000_000_000);
      const registry = createProviderRegistryService({});
      const failing = { hostId: "host_1", providerId: "codex" };
      const replaced = { hostId: "host_1", providerId: "pi" };
      registry.rememberInstalled(failing, Promise.resolve(INSTALLED));
      registry.rememberInstalled(replaced, Promise.resolve(INSTALLED));
      vi.setSystemTime(1_800_000_000_000 + 5 * 60_000);

      await registry.revalidateInstalled(failing, () =>
        Promise.reject(new Error("health failed")),
      );
      expect(registry.lookupInstalled(failing)).toBeUndefined();

      const held = createDeferredPromise<ProviderInstalledProbeResult>();
      const revalidation = registry.revalidateInstalled(
        replaced,
        () => held.promise,
      );
      registry.forgetAllInstalled();
      registry.rememberInstalled(replaced, Promise.resolve(INSTALLED));
      held.resolve(NOT_INSTALLED);
      await revalidation;
      expect(await registry.lookupInstalled(replaced)).toEqual(INSTALLED);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets one host-provider answer or all answers", async () => {
    const registry = createProviderRegistryService({});
    registerProvider(registry, "codex", "provider-codex");
    const hostOneCodex = {
      hostId: "host_1",
      providerId: "codex",
    };
    const hostTwoCodex = {
      hostId: "host_2",
      providerId: "codex",
    };
    const hostOnePi = {
      hostId: "host_1",
      providerId: "pi",
    };
    registry.rememberInstalled(hostOneCodex, Promise.resolve(INSTALLED));
    registry.rememberInstalled(hostTwoCodex, Promise.resolve(NOT_INSTALLED));
    registry.rememberInstalled(hostOnePi, Promise.resolve(NOT_INSTALLED));

    registry.forgetInstalledKey(hostOneCodex);
    expect(registry.lookupInstalled(hostOneCodex)).toBeUndefined();
    expect(await registry.lookupInstalled(hostTwoCodex)).toEqual(NOT_INSTALLED);
    expect(await registry.lookupInstalled(hostOnePi)).toEqual(NOT_INSTALLED);

    registry.forgetAllInstalled();
    expect(registry.lookupInstalled(hostOnePi)).toBeUndefined();
  });
});
