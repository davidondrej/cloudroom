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
import { PROVIDER_MAINTENANCE_CONCURRENCY } from "../system/provider-maintenance-concurrency.js";

export interface ProviderHealthCacheKey {
  hostId: string;
  providerId: string;
}

export interface ProviderInstalledProbeResult {
  installed: boolean;
  canInstall: boolean;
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
  lookupInstalled(
    key: ProviderHealthCacheKey,
  ): Promise<ProviderInstalledProbeResult> | undefined;
  rememberInstalled(
    key: ProviderHealthCacheKey,
    value: Promise<ProviderInstalledProbeResult>,
  ): void;
  revalidateInstalled(
    key: ProviderHealthCacheKey,
    probe: () => Promise<ProviderInstalledProbeResult>,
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
// (ADR 20261208-232500, replacing 20261126-220000 for the 4th slot).
const CLOUDROOM_AGENT_ID = "cloudroom-agent";
const UNCENSORED_ID = "uncensored";
const LEADING_PROVIDER_IDS = [
  "claude-code",
  "codex",
  "acp-antigravity",
  UNCENSORED_ID,
  CLOUDROOM_AGENT_ID,
  "pi",
  "acp-hermes-agent",
  "acp-grok",
  "acp-cursor",
];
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
  let cached = {
    readAt: Number.NEGATIVE_INFINITY,
    usage: new Map<string, number>(),
  };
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
    for (const { key, count } of groups)
      if (key !== null) usage.set(key, count);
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
  interface InstalledEntry {
    registrationRevision: number;
    expiresAt: number;
    value: Promise<ProviderInstalledProbeResult>;
    revalidating: boolean;
  }
  const installedByHostId = new Map<string, Map<string, InstalledEntry>>();
  let registrationSequence = 0;
  // Each probe starts a bridge worker on its host: an expired cache must not start one per provider at once, and a
  // slow machine must not hold up another's checks (#3830).
  interface QueuedRevalidation {
    key: ProviderHealthCacheKey;
    entry: InstalledEntry;
    registration: ProviderRegistration | null;
    probe: () => Promise<ProviderInstalledProbeResult>;
    done: () => void;
  }
  const revalidationsByHostId = new Map<
    string,
    { queued: QueuedRevalidation[]; running: number }
  >();
  const isCurrentEntry = ({ key, entry }: QueuedRevalidation) =>
    installedByHostId.get(key.hostId)?.get(key.providerId) === entry;
  // A check queued or run for a provider since replaced (a plugin update) must not answer for the new one.
  const isCurrentCheck = (check: QueuedRevalidation) =>
    isCurrentEntry(check) &&
    getRegistration(check.key.providerId) === check.registration;

  function finishRevalidation(check: QueuedRevalidation): void {
    // A skipped or outdated check lets the next listing queue a fresh one.
    if (isCurrentEntry(check)) check.entry.revalidating = false;
    check.done();
  }

  async function runRevalidation(check: QueuedRevalidation): Promise<void> {
    if (isCurrentCheck(check)) {
      try {
        const installed = await check.probe();
        if (isCurrentCheck(check)) {
          service.rememberInstalled(check.key, Promise.resolve(installed));
          return check.done();
        }
      } catch {
        if (isCurrentCheck(check)) {
          service.forgetInstalledKey(check.key);
          return check.done();
        }
      }
    }
    finishRevalidation(check);
  }

  function startRevalidations(hostId: string): void {
    const lane = revalidationsByHostId.get(hostId);
    if (lane === undefined) return;
    while (lane.running < PROVIDER_MAINTENANCE_CONCURRENCY) {
      const next = lane.queued.shift();
      if (next === undefined) break;
      lane.running += 1;
      void runRevalidation(next).finally(() => {
        lane.running -= 1;
        startRevalidations(hostId);
      });
    }
    if (lane.running === 0) revalidationsByHostId.delete(hostId);
  }

  function dropQueuedRevalidations(
    matches: (check: QueuedRevalidation) => boolean,
  ): void {
    // A lane always has a running check; the last one to finish removes it.
    for (const lane of revalidationsByHostId.values()) {
      const dropped = lane.queued.filter(matches);
      lane.queued = lane.queued.filter((check) => !matches(check));
      for (const check of dropped) finishRevalidation(check);
    }
  }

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
      const {
        defaultProviderId,
        usage,
        hiddenProviderIds = [],
        customOrder = [],
      } = preferences;
      const rank = ({ info: { id } }: ProviderRegistration): number => {
        if (hiddenProviderIds.includes(id)) return -1;
        const pinned = customOrder.indexOf(id);
        if (pinned !== -1) return Number.MAX_SAFE_INTEGER - pinned;
        if (id === defaultProviderId)
          return Number.MAX_SAFE_INTEGER - customOrder.length;
        return usage.get(id) ?? 0;
      };
      const sorted = entries.sort((a, b) => rank(b) - rank(a));
      // In the usage order Uncensored never drops below 4th (ADR 20261208-232500), and Cloudroom Agent stays at least
      // 5th (or 4th when Uncensored is hidden/uninstalled) as the way past a plan limit. A dragged order wins.
      const uncensoredAt = sorted.findIndex(
        ({ info }) => info.id === UNCENSORED_ID,
      );
      const uncensoredVisible =
        uncensoredAt !== -1 && !hiddenProviderIds.includes(UNCENSORED_ID);
      if (customOrder.length === 0 && uncensoredVisible && uncensoredAt > 3) {
        sorted.splice(3, 0, ...sorted.splice(uncensoredAt, 1));
      }
      const agentAt = sorted.findIndex(
        ({ info }) => info.id === CLOUDROOM_AGENT_ID,
      );
      const agentFloor = uncensoredVisible ? 4 : 3;
      if (
        customOrder.length === 0 &&
        agentAt > agentFloor &&
        !hiddenProviderIds.includes(CLOUDROOM_AGENT_ID)
      ) {
        sorted.splice(agentFloor, 0, ...sorted.splice(agentAt, 1));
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
      const registration = getRegistration(key.providerId);
      return new Promise<void>((done) => {
        let lane = revalidationsByHostId.get(key.hostId);
        if (lane === undefined) {
          lane = { queued: [], running: 0 };
          revalidationsByHostId.set(key.hostId, lane);
        }
        lane.queued.push({ key, entry, registration, probe, done });
        startRevalidations(key.hostId);
      });
    },

    forgetInstalledKey(key) {
      const hostEntries = installedByHostId.get(key.hostId);
      if (hostEntries === undefined) return;
      hostEntries.delete(key.providerId);
      if (hostEntries.size === 0) installedByHostId.delete(key.hostId);
    },

    forgetAllInstalled() {
      installedByHostId.clear();
      dropQueuedRevalidations(() => true);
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
            dropQueuedRevalidations(
              (check) => check.key.providerId === providerId,
            );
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
