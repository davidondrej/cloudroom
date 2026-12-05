import type {
  ProviderNativeRoots,
  AvailableModel,
  ExtensionKind,
  JsonValue,
  PermissionMode,
  ProviderFork,
  ProviderInfo,
  ReasoningLevel,
} from "@cloudroom/domain";
import { parseExtensionKind } from "@cloudroom/domain";
import { countThreads, type DbQueryConnection } from "@cloudroom/db";
import type {
  PluginProviderExtensionKindDeclaration,
  PluginProviderOptionsContext,
} from "@cloudroom/plugin-sdk";
import { providerAlreadyRegisteredMessage } from "@cloudroom/plugin-sdk/internal/host-policy";

export interface ProviderHealthCacheKey {
  hostId: string;
  providerId: string;
}

export interface ProviderServerCapabilities {
  reasoningLevels: readonly ReasoningLevel[];
  fork: ProviderFork;
  supportsManualCompaction: boolean;
  resumesInNewFolder?: boolean;
}

export interface ProviderInstallRank {
  bundledIndex: number | null;
  installedAt: number;
}

export type ProviderExtensionKindSchemas = Readonly<
  Record<string, PluginProviderExtensionKindDeclaration>
>;

export interface ProviderRegistration {
  info: ProviderInfo;
  serverCapabilities: ProviderServerCapabilities;
  bridgeOptions: Readonly<Record<string, JsonValue>>;
  extensionKinds: ProviderExtensionKindSchemas;
  visibility: "always" | "installed";
  pluginId: string;
  fallbackModels: readonly AvailableModel[];
  modelDiscoveryRestart?: boolean;
  envPassthrough: readonly string[];
  nativeSkillRoots: ProviderNativeRoots;
  nativeCommandRoots: ProviderNativeRoots;
  resolvesNativeRoots: boolean;
  deriveProviderOptions: (
    context: Omit<PluginProviderOptionsContext, "settings">,
  ) => Readonly<Record<string, JsonValue>>;
  icon?: { bytes: Uint8Array; contentType: string; hash: string };
  iconNames: ReadonlySet<string>;
}

const PROVIDER_INSTALLED_CACHE_TTL_MS = 5 * 60_000;

export interface ProviderRegistryService {
  list(): ProviderRegistration[];
  getUserDefaultProviderId(): string | null;
  get(providerId: string): ProviderRegistration | null;
  getRegistrationRevision(): number;
  lookupInstalled(key: ProviderHealthCacheKey): Promise<boolean> | undefined;
  rememberInstalled(key: ProviderHealthCacheKey, value: Promise<boolean>): void;
  revalidateInstalled(
    key: ProviderHealthCacheKey,
    probe: () => Promise<boolean>,
  ): Promise<void>;
  forgetInstalledKey(key: ProviderHealthCacheKey): void;
  forgetAllInstalled(): void;
  getServerCapabilities(providerId: string): ProviderServerCapabilities | null;
  getSupportedPermissionModes(
    providerId: string,
  ): readonly PermissionMode[] | null;
  supportsFork(providerId: string): boolean;
  supportsSessionRewind(providerId: string): boolean;
  supportsManualCompaction(providerId: string): boolean;
  /** Whether a moved thread keeps its native session in the new folder. */
  resumesInNewFolder(providerId: string): boolean;
  getExtensionKindSchemas(
    kind: ExtensionKind,
  ): PluginProviderExtensionKindDeclaration | null;
  register(
    registration: ProviderRegistration & {
      installRank?: ProviderInstallRank;
    },
  ): { dispose(): void };
  whenProviderRegistered(providerId: string): Promise<void>;
  whenRegistrationsSettled(): Promise<void>;
  markRegistrationsSettled(): void;
}

// The default harness order starts with these, when installed; every other harness follows in install order
// (ADR 20261126-220000).
const CLOUDROOM_AGENT_ID = "cloudroom-agent";
const UNCENSORED_ID = "uncensored";
const LEADING_PROVIDER_IDS = ["claude-code", "codex", "acp-antigravity", CLOUDROOM_AGENT_ID, UNCENSORED_ID, "pi", "acp-hermes-agent", "acp-cursor"];
function leadingIndex(id: string): number {
  const index = LEADING_PROVIDER_IDS.indexOf(id);
  return index === -1 ? LEADING_PROVIDER_IDS.length : index;
}

const REGISTRATIONS_SETTLED_TIMEOUT_MS = 30_000;
const PROVIDER_USAGE_WINDOW_MS = 72 * 60 * 60 * 1000;
const PROVIDER_USAGE_CACHE_MS = 60_000;

/** Threads started per harness in the last 72 hours, re-read at most once a minute. */
export function createProviderUsageReader(
  db: DbQueryConnection,
  cacheMs = PROVIDER_USAGE_CACHE_MS,
): () => ReadonlyMap<string, number> {
  let cached = { readAt: Number.NEGATIVE_INFINITY, usage: new Map<string, number>() };
  return () => {
    const now = Date.now();
    if (now - cached.readAt < cacheMs) return cached.usage;
    const { groups = [] } = countThreads(db, {
      groupBy: "provider",
      includeArchived: true,
      includeHidden: true,
      createdAfter: now - PROVIDER_USAGE_WINDOW_MS,
    });
    const usage = new Map<string, number>();
    for (const { key, count } of groups) if (key !== null) usage.set(key, count);
    cached = { readAt: now, usage };
    return usage;
  };
}

interface ProviderRegistryDeps {
  readUserProviderPreferences?: () => {
    defaultProviderId: string | null;
    /** Threads started per harness lately; the picker lists the most used first. */
    usage: ReadonlyMap<string, number>;
    /** Harnesses the user removed; they go last, so they never become the default. */
    hiddenProviderIds?: readonly string[];
    /** The order the user dragged in Settings; it replaces the usage order. */
    customOrder?: readonly string[];
  };
  deferRegistrationsSettled?: boolean;
}

export function createProviderRegistryService(
  deps: ProviderRegistryDeps = {},
): ProviderRegistryService {
  const pluginRegistrations = new Map<string, ProviderRegistration>();
  const registrationRanks = new Map<
    ProviderRegistration,
    { installRank: ProviderInstallRank | null; sequence: number }
  >();
  const providerRegistrationWaiters = new Map<string, Set<() => void>>();
  let registrationRevision = 0;
  const installedByHostId = new Map<
    string,
    Map<
      string,
      {
        registrationRevision: number;
        expiresAt: number;
        value: Promise<boolean>;
        revalidating: boolean;
      }
    >
  >();
  let registrationSequence = 0;

  function compareInstallRank(
    a: ProviderRegistration,
    b: ProviderRegistration,
  ): number {
    const leadA = leadingIndex(a.info.id);
    const leadB = leadingIndex(b.info.id);
    if (leadA !== leadB) return leadA - leadB;
    const rankA = registrationRanks.get(a);
    const rankB = registrationRanks.get(b);
    const installA = rankA?.installRank ?? null;
    const installB = rankB?.installRank ?? null;
    if (installA !== null || installB !== null) {
      if (installA === null) return 1;
      if (installB === null) return -1;
      const bundledA = installA.bundledIndex;
      const bundledB = installB.bundledIndex;
      if (bundledA !== null || bundledB !== null) {
        if (bundledA === null) return 1;
        if (bundledB === null) return -1;
        if (bundledA !== bundledB) return bundledA - bundledB;
      } else if (installA.installedAt !== installB.installedAt) {
        return installA.installedAt - installB.installedAt;
      }
    }
    return (rankA?.sequence ?? 0) - (rankB?.sequence ?? 0);
  }
  let settle: (() => void) | null = null;
  const settled: Promise<void> =
    deps.deferRegistrationsSettled === true
      ? new Promise<void>((resolve) => {
          settle = resolve;
        })
      : Promise.resolve();

  function getRegistration(providerId: string): ProviderRegistration | null {
    return pluginRegistrations.get(providerId) ?? null;
  }

  function releaseProviderRegistrationWaiters(providerId: string): void {
    const waiters = providerRegistrationWaiters.get(providerId);
    if (waiters === undefined) return;
    providerRegistrationWaiters.delete(providerId);
    for (const resolve of waiters) resolve();
  }

  function releaseAllProviderRegistrationWaiters(): void {
    for (const waiters of providerRegistrationWaiters.values()) {
      for (const resolve of waiters) resolve();
    }
    providerRegistrationWaiters.clear();
  }

  async function waitUntilSettledOrTimeout(
    readiness: Promise<void>,
  ): Promise<void> {
    if (settle === null) {
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      readiness,
      settled,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, REGISTRATIONS_SETTLED_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
  }

  const service: ProviderRegistryService = {
    list() {
      const entries = [...pluginRegistrations.values()].sort(
        compareInstallRank,
      );
      const preferences = deps.readUserProviderPreferences?.();
      if (preferences === undefined) {
        return entries;
      }
      // The user's own order if set, else the default harness first; then the most used,
      // removed ones last; ties keep install order.
      const { defaultProviderId, usage, hiddenProviderIds = [], customOrder = [] } = preferences;
      const rank = ({ info: { id } }: ProviderRegistration): number => {
        if (hiddenProviderIds.includes(id)) return -1;
        const pinned = customOrder.indexOf(id);
        if (pinned !== -1) return Number.MAX_SAFE_INTEGER - pinned;
        if (id === defaultProviderId) return Number.MAX_SAFE_INTEGER - customOrder.length;
        return usage.get(id) ?? 0;
      };
      const sorted = entries.sort((a, b) => rank(b) - rank(a));
      // In the usage order Cloudroom Agent never drops below 4th: it is the way past a plan limit. A dragged order wins.
      const agentAt = sorted.findIndex(({ info }) => info.id === CLOUDROOM_AGENT_ID);
      if (customOrder.length === 0 && agentAt > 3 && !hiddenProviderIds.includes(CLOUDROOM_AGENT_ID)) {
        sorted.splice(3, 0, ...sorted.splice(agentAt, 1));
      }
      return sorted;
    },

    getUserDefaultProviderId() {
      const preferred =
        deps.readUserProviderPreferences?.().defaultProviderId ?? null;
      if (preferred === null || !pluginRegistrations.has(preferred)) {
        return null;
      }
      return preferred;
    },

    get(providerId) {
      return getRegistration(providerId);
    },

    getRegistrationRevision() {
      return registrationRevision;
    },

    lookupInstalled(key) {
      return installedByHostId.get(key.hostId)?.get(key.providerId)?.value;
    },

    rememberInstalled(key, value) {
      let hostEntries = installedByHostId.get(key.hostId);
      if (hostEntries === undefined) {
        hostEntries = new Map();
        installedByHostId.set(key.hostId, hostEntries);
      }
      hostEntries.set(key.providerId, {
        registrationRevision,
        expiresAt: Date.now() + PROVIDER_INSTALLED_CACHE_TTL_MS,
        value,
        revalidating: false,
      });
    },

    revalidateInstalled(key, probe) {
      const entry = installedByHostId.get(key.hostId)?.get(key.providerId);
      if (
        entry === undefined ||
        entry.revalidating ||
        (entry.registrationRevision === registrationRevision &&
          entry.expiresAt > Date.now())
      ) {
        return Promise.resolve();
      }
      entry.revalidating = true;
      const isCurrent = () =>
        installedByHostId.get(key.hostId)?.get(key.providerId) === entry;
      return probe().then(
        (installed) => {
          if (isCurrent()) {
            service.rememberInstalled(key, Promise.resolve(installed));
          }
        },
        () => {
          if (isCurrent()) {
            service.forgetInstalledKey(key);
          }
        },
      );
    },

    forgetInstalledKey(key) {
      const hostEntries = installedByHostId.get(key.hostId);
      if (hostEntries === undefined) return;
      hostEntries.delete(key.providerId);
      if (hostEntries.size === 0) installedByHostId.delete(key.hostId);
    },

    forgetAllInstalled() {
      installedByHostId.clear();
    },

    getServerCapabilities(providerId) {
      return getRegistration(providerId)?.serverCapabilities ?? null;
    },

    getSupportedPermissionModes(providerId) {
      return (
        getRegistration(providerId)?.info.capabilities.permissionModes ?? null
      );
    },

    supportsFork(providerId) {
      return (
        getRegistration(providerId)?.info.capabilities.supportsFork ?? false
      );
    },

    supportsSessionRewind(providerId) {
      return (
        getRegistration(providerId)?.info.capabilities.supportsSessionRewind ??
        false
      );
    },

    supportsManualCompaction(providerId) {
      return (
        getRegistration(providerId)?.serverCapabilities
          .supportsManualCompaction ?? false
      );
    },

    resumesInNewFolder(providerId) {
      return (
        getRegistration(providerId)?.serverCapabilities.resumesInNewFolder ??
        false
      );
    },

    getExtensionKindSchemas(kind) {
      const { pluginId, name } = parseExtensionKind(kind);
      for (const registration of pluginRegistrations.values()) {
        if (registration.pluginId !== pluginId) {
          continue;
        }
        const declared = registration.extensionKinds[name];
        if (declared !== undefined) {
          return declared;
        }
      }
      return null;
    },

    register(registration) {
      const providerId = registration.info.id;
      if (pluginRegistrations.has(providerId)) {
        throw new Error(providerAlreadyRegisteredMessage(providerId));
      }
      const { installRank, ...entry } = registration;
      pluginRegistrations.set(providerId, entry);
      registrationSequence += 1;
      registrationRanks.set(entry, {
        installRank: installRank ?? null,
        sequence: registrationSequence,
      });
      registrationRevision += 1;
      releaseProviderRegistrationWaiters(providerId);
      return {
        dispose() {
          if (pluginRegistrations.get(providerId) === entry) {
            pluginRegistrations.delete(providerId);
            registrationRanks.delete(entry);
            registrationRevision += 1;
          }
        },
      };
    },

    async whenProviderRegistered(providerId) {
      if (pluginRegistrations.has(providerId) || settle === null) {
        return;
      }
      let release!: () => void;
      const registered = new Promise<void>((resolve) => {
        release = resolve;
      });
      const waiters = providerRegistrationWaiters.get(providerId) ?? new Set();
      waiters.add(release);
      providerRegistrationWaiters.set(providerId, waiters);
      try {
        await waitUntilSettledOrTimeout(registered);
      } finally {
        const currentWaiters = providerRegistrationWaiters.get(providerId);
        currentWaiters?.delete(release);
        if (currentWaiters?.size === 0) {
          providerRegistrationWaiters.delete(providerId);
        }
      }
    },

    async whenRegistrationsSettled() {
      await waitUntilSettledOrTimeout(settled);
    },

    markRegistrationsSettled() {
      settle?.();
      settle = null;
      releaseAllProviderRegistrationWaiters();
    },
  };
  return service;
}
