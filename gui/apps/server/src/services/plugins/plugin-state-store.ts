import type { InstalledPluginRow } from "@cloudroom/db";
import type {
  PluginHandlerStats,
  PluginRuntimeStatus,
} from "@cloudroom/server-contract";
import type {
  PluginAppBundleSnapshot,
  PluginBrandingAssetSet,
} from "./app-bundle.js";
import type { PluginManifest } from "./manifest.js";
import { PluginHostArtifactRegistry } from "./plugin-host-artifact-registry.js";
import type {
  LoadedPlugin,
  PluginHostArtifactSnapshot,
} from "./plugin-service-internal.js";

export type PluginDevBuildKind = "frontend" | "host";

export interface PluginStatusEntry {
  status: PluginRuntimeStatus;
  detail: string | null;
}

export type PluginStatusListener = (
  status: PluginRuntimeStatus,
  detail: string | null,
) => void;

export interface PluginIdentityRecord {
  manifest: PluginManifest;
  brandingAssets: PluginBrandingAssetSet;
}

const DEV_BUILD_LABELS: Record<PluginDevBuildKind, string> = {
  frontend: "frontend bundle build failed",
  host: "host bundle build failed",
};

interface PluginStateSlot {
  status?: PluginStatusEntry;
  baseStatus?: PluginStatusEntry;
  devBuildProblems?: Partial<Record<PluginDevBuildKind, string>>;
  statusListeners?: Set<PluginStatusListener>;
  stabilizing?: boolean;
  disposing?: boolean;
  appBundle?: PluginAppBundleSnapshot;
  brandingAssets?: PluginBrandingAssetSet;
  identity?: PluginIdentityRecord;
  hungServices?: Set<string>;
  needsConfiguration?: string;
  agentToolProblem?: string;
  handlerStats?: PluginHandlerStats;
  handlerFailuresLoggedAt?: Map<string, number>;
  loadRetry?: { attempt: number; timer: NodeJS.Timeout };
  pendingInvocations?: Set<Promise<void>>;
  staleCallbackLogged?: boolean;
  unavailableProviders?: Array<{ dispose(): void }>;
}

export class PluginStateStore {
  private readonly loaded = new Map<string, LoadedPlugin>();
  private readonly slots = new Map<string, PluginStateSlot>();
  private readonly hostArtifacts: PluginHostArtifactRegistry;
  readonly statusesView: { get(id: string): PluginStatusEntry | undefined };

  constructor(hostArtifacts?: PluginHostArtifactRegistry) {
    this.hostArtifacts = hostArtifacts ?? new PluginHostArtifactRegistry();
    this.statusesView = { get: (id) => this.slots.get(id)?.status };
  }

  private ensure(id: string): PluginStateSlot {
    let slot = this.slots.get(id);
    if (!slot) this.slots.set(id, (slot = {}));
    return slot;
  }

  private prune(id: string): void {
    const slot = this.slots.get(id);
    if (slot && Object.keys(slot).length === 0) this.slots.delete(id);
  }

  read(id: string): Readonly<PluginStateSlot> | undefined {
    return this.slots.get(id);
  }

  getLoaded(id: string) {
    return this.loaded.get(id);
  }
  hasLoaded(id: string) {
    return this.loaded.has(id);
  }
  loadedEntries(): Array<[string, LoadedPlugin]> {
    return [...this.loaded.entries()];
  }
  clearLoaded(id: string) {
    this.loaded.delete(id);
  }

  commitLoaded(
    id: string,
    args: {
      plugin: LoadedPlugin;
      appBundle: PluginAppBundleSnapshot;
      hostArtifact: PluginHostArtifactSnapshot | null;
      brandingAssets: PluginBrandingAssetSet;
    },
  ): void {
    this.cancelLoadRetry(id);
    this.loaded.set(id, args.plugin);
    const slot = this.ensure(id);
    slot.appBundle = args.appBundle;
    slot.brandingAssets = args.brandingAssets;
    delete slot.needsConfiguration;
    delete slot.agentToolProblem;
    if (args.hostArtifact === null) this.hostArtifacts.delete(id);
    else this.hostArtifacts.set(id, args.hostArtifact);
  }

  getStatus(id: string) {
    return this.slots.get(id)?.status;
  }

  getStatusForRow(
    row: Pick<InstalledPluginRow, "id" | "enabled">,
  ): PluginStatusEntry {
    return (
      this.slots.get(row.id)?.status ?? {
        status: row.enabled ? "starting" : "disabled",
        detail: null,
      }
    );
  }

  setStatus(
    id: string,
    status: PluginRuntimeStatus,
    detail: string | null = null,
  ): void {
    const slot = this.ensure(id);
    slot.baseStatus = { status, detail };
    const effective =
      [detail, slot.devBuildProblems?.frontend, slot.devBuildProblems?.host]
        .filter((p): p is string => p !== null && p !== undefined)
        .join("; ") || null;
    slot.status = { status, detail: effective };
    if (!slot.statusListeners?.size) return;
    for (const fn of [...slot.statusListeners]) fn(status, effective);
  }

  subscribeStatus(id: string, listener: PluginStatusListener): () => void {
    (this.ensure(id).statusListeners ??= new Set()).add(listener);
    return () => {
      const cur = this.slots.get(id);
      if (!cur?.statusListeners) return;
      cur.statusListeners.delete(listener);
      if (cur.statusListeners.size === 0) delete cur.statusListeners;
      this.prune(id);
    };
  }

  setDevBuildProblem(
    id: string,
    kind: PluginDevBuildKind,
    message: string | null,
  ): void {
    if (message === null && !this.slots.get(id)?.devBuildProblems?.[kind])
      return;
    const slot = this.ensure(id);
    const problems = { ...slot.devBuildProblems };
    if (message === null) delete problems[kind];
    else problems[kind] = `${DEV_BUILD_LABELS[kind]}: ${message}`;
    if (Object.keys(problems).length === 0) delete slot.devBuildProblems;
    else slot.devBuildProblems = problems;
    if (slot.baseStatus) {
      this.setStatus(id, slot.baseStatus.status, slot.baseStatus.detail);
    } else {
      this.prune(id);
    }
  }

  private clearField<K extends keyof PluginStateSlot>(id: string, key: K) {
    const slot = this.slots.get(id);
    if (!slot) return;
    delete slot[key];
    this.prune(id);
  }

  setFlag(id: string, key: "stabilizing" | "disposing", active: boolean): void {
    if (active) this.ensure(id)[key] = true;
    else this.clearField(id, key);
  }

  getHostArtifact(id: string) {
    return this.hostArtifacts.get(id);
  }
  clearHostArtifact(id: string) {
    this.hostArtifacts.delete(id);
  }
  listLoadedHostArtifactGenerations() {
    return [...this.hostArtifacts.entries()]
      .filter(([id]) => this.loaded.has(id))
      .map(([pluginId, art]) => ({ pluginId, generation: art.generation }))
      .sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  }

  getEffectiveBrandingAssets(id: string) {
    const slot = this.slots.get(id);
    return this.loaded.has(id)
      ? slot?.brandingAssets
      : slot?.identity?.brandingAssets;
  }

  setIdentity(id: string, record: PluginIdentityRecord | null): void {
    if (record) this.ensure(id).identity = record;
    else this.clearField(id, "identity");
  }

  addHungService(id: string, name: string) {
    (this.ensure(id).hungServices ??= new Set()).add(name);
  }
  clearHungService(id: string, name: string): boolean {
    const slot = this.slots.get(id);
    if (!slot?.hungServices?.delete(name)) return false;
    if (slot.hungServices.size === 0) delete slot.hungServices;
    this.prune(id);
    return true;
  }
  hasHungServices(id: string) {
    return (this.slots.get(id)?.hungServices?.size ?? 0) > 0;
  }

  setNeedsConfiguration(id: string, msg: string) {
    this.ensure(id).needsConfiguration = msg;
  }
  setAgentToolProblem(id: string, msg: string) {
    this.ensure(id).agentToolProblem = msg;
  }

  private isTracked(id: string): boolean {
    return this.loaded.has(id) || this.slots.has(id);
  }

  recordHandlerCall(id: string, elapsedMs: number, errored: boolean): void {
    if (!this.isTracked(id)) return;
    const stats = (this.ensure(id).handlerStats ??= {
      count: 0,
      totalMs: 0,
      maxMs: 0,
      errorCount: 0,
    });
    stats.count += 1;
    stats.totalMs += elapsedMs;
    if (elapsedMs > stats.maxMs) stats.maxMs = elapsedMs;
    if (errored) stats.errorCount += 1;
  }

  shouldLogHandlerFailure(
    id: string,
    line: string,
    nowMs: number,
    intervalMs: number,
  ): boolean {
    if (!this.isTracked(id)) return false;
    const map = (this.ensure(id).handlerFailuresLoggedAt ??= new Map());
    const last = map.get(line);
    if (last !== undefined && nowMs - last < intervalMs) return false;
    for (const [k, at] of map) if (nowMs - at >= intervalMs) map.delete(k);
    map.set(line, nowMs);
    return true;
  }

  clearHandlerFailureLog(id: string): void {
    this.clearField(id, "handlerFailuresLoggedAt");
  }

  setLoadRetry(id: string, attempt: number, timer: NodeJS.Timeout): void {
    this.cancelLoadRetry(id);
    this.ensure(id).loadRetry = { attempt, timer };
  }

  cancelLoadRetry(id: string): void {
    const slot = this.slots.get(id);
    if (!slot?.loadRetry) return;
    clearTimeout(slot.loadRetry.timer);
    delete slot.loadRetry;
    this.prune(id);
  }

  cancelAllLoadRetries(): void {
    for (const id of [...this.slots.keys()]) this.cancelLoadRetry(id);
  }

  trackInvocation(id: string, marker: Promise<void>): () => void {
    if (!this.isTracked(id)) return () => {};
    (this.ensure(id).pendingInvocations ??= new Set()).add(marker);
    return () => {
      const cur = this.slots.get(id);
      if (!cur?.pendingInvocations) return;
      cur.pendingInvocations.delete(marker);
      if (cur.pendingInvocations.size === 0) delete cur.pendingInvocations;
      this.prune(id);
    };
  }

  markStaleCallbackLogged(id: string): boolean {
    if (!this.isTracked(id) || this.slots.get(id)?.staleCallbackLogged) {
      return false;
    }
    this.ensure(id).staleCallbackLogged = true;
    return true;
  }

  setUnavailableProviders(id: string, regs: Array<{ dispose(): void }>): void {
    if (regs.length > 0) this.ensure(id).unavailableProviders = regs;
  }

  disposeUnavailableProviders(id: string): void {
    const slot = this.slots.get(id);
    if (!slot?.unavailableProviders) return;
    const regs = slot.unavailableProviders;
    delete slot.unavailableProviders;
    this.prune(id);
    for (const reg of regs) reg.dispose();
  }

  listDisposablePluginIds(): string[] {
    const ids = new Set<string>(this.loaded.keys());
    for (const [id, slot] of this.slots) {
      if (slot.unavailableProviders?.length) ids.add(id);
    }
    return [...ids];
  }

  forget(id: string): void {
    const slot = this.slots.get(id);
    if (slot?.loadRetry) clearTimeout(slot.loadRetry.timer);
    const unavailable = slot?.unavailableProviders;
    this.slots.delete(id);
    this.loaded.delete(id);
    this.hostArtifacts.delete(id);
    if (unavailable) for (const reg of unavailable) reg.dispose();
  }

  hasAnyState(id: string): boolean {
    return (
      this.slots.has(id) ||
      this.loaded.has(id) ||
      this.hostArtifacts.get(id) !== undefined
    );
  }
}

export function createPluginStateStore(
  hostArtifacts?: PluginHostArtifactRegistry,
): PluginStateStore {
  return new PluginStateStore(hostArtifacts);
}
