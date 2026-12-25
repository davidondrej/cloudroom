import type { DiscoveredWorkspaceProperties } from "@cloudroom/domain";
import type {
  HostDaemonEnvironmentChange,
  HostDaemonWatchSet,
  HostDaemonWatchSetThreadStorageTarget,
  HostDaemonWatchSetWorkspaceTarget,
} from "@cloudroom/host-daemon-contract";
import type {
  HostWatcher,
  ThreadStorageWatchError,
  WorkspaceStatusWatchChangeKind,
  WorkspaceWatchError,
} from "@cloudroom/host-watcher";
import {
  provisionWorkspace,
  type HostWorkspace,
  type ProvisionWorkspaceArgs,
} from "@cloudroom/host-workspace";
import { userExecutableProcessOptions } from "./user-executable-env.js";

type StopHandle = () => void | Promise<void>;

const NOOP_STOP: StopHandle = () => undefined;

export interface WatchManagerOptions {
  readonly hostWatcher?: HostWatcher;
  readonly provisionWorkspace?: (
    args: ProvisionWorkspaceArgs,
  ) => Promise<HostWorkspace>;
  readonly refreshWorkspace?: (args: {
    environmentId: string;
    provision: ProvisionWorkspaceArgs;
    workspacePath: string;
  }) => Promise<HostWorkspace>;
  readonly shellEnv?: () => NodeJS.ProcessEnv;
  readonly threadStorageRootPath?: string | null;
  readonly onThreadStorageChanged?: (args: {
    environmentId: string;
    threadId: string;
  }) => void;
  readonly onThreadStorageWatchError?: (args: {
    error: ThreadStorageWatchError;
  }) => void;
  readonly onWorkspaceStatusChanged?: (args: {
    changeKinds: HostDaemonEnvironmentChange[];
    environmentId: string;
  }) => void;
  readonly onWorkspaceMetadataChanged?: (args: {
    environmentId: string;
    workspace: DiscoveredWorkspaceProperties;
  }) => void;
  readonly onWorkspaceStatusWatchError?: (args: {
    error: WorkspaceWatchError;
  }) => void;
}

function normalizeErrorText(error: unknown): string {
  return error instanceof Error && error.message.trim().length > 0
    ? error.message
    : "Unknown workspace watch error";
}

function isLocalChangeKind(kind: WorkspaceStatusWatchChangeKind): boolean {
  return (
    kind === "workspace-content-changed" ||
    kind === "workspace-git-changed" ||
    kind === "workspace-git-repository-created"
  );
}

class WorkspaceWatchSession {
  private stopUnderlying: StopHandle = NOOP_STOP;
  private disposed = false;
  private localHash: string | null = null;
  private refsHash: string | null = null;
  private readonly pendingKinds = new Set<WorkspaceStatusWatchChangeKind>();
  private activeDrain: Promise<void> | null = null;

  constructor(
    readonly target: HostDaemonWatchSetWorkspaceTarget,
    private workspace: HostWorkspace,
    private readonly callbacks: {
      readonly refreshWorkspace: (args: {
        environmentId: string;
        provision: ProvisionWorkspaceArgs;
        workspacePath: string;
      }) => Promise<HostWorkspace>;
      readonly onStatusChanged: (
        changes: HostDaemonEnvironmentChange[],
      ) => void;
      readonly onMetadataChanged: (
        workspace: DiscoveredWorkspaceProperties,
      ) => void;
      readonly onError: (error: unknown) => void;
    },
  ) {}

  matches(candidate: HostDaemonWatchSetWorkspaceTarget): boolean {
    return (
      this.target.environmentId === candidate.environmentId &&
      this.target.workspaceContext.workspacePath ===
        candidate.workspaceContext.workspacePath
    );
  }

  attach(
    watcher: HostWatcher,
    onNativeError: (err: WorkspaceWatchError) => void,
  ): void {
    this.stopUnderlying = watcher.watchWorkspace({
      environmentId: this.target.environmentId,
      workspacePath: this.workspace.path,
      onChange: (ev) => this.handleChanges(ev.changeKinds),
      onReady: () => this.handleChanges(["workspace-content-changed"]),
      onWatchError: onNativeError,
    });
    void this.seedInitialFingerprints();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.pendingKinds.clear();
    const stop = this.stopUnderlying;
    this.stopUnderlying = NOOP_STOP;
    await stop();
  }

  private async seedInitialFingerprints(): Promise<void> {
    if (!this.workspace.isGitRepo) return;
    // Settle both probes independently so one failure does not block seeding the other (#2189).
    const [localOutcome, refsOutcome] = await Promise.allSettled([
      this.workspace.getLocalStateFingerprint(),
      this.workspace.getSharedGitRefsFingerprint(),
    ]);
    if (this.disposed) return;

    if (localOutcome.status === "fulfilled") {
      if (this.localHash === null) this.localHash = localOutcome.value;
    } else {
      this.callbacks.onError(localOutcome.reason);
    }

    if (refsOutcome.status === "fulfilled") {
      if (this.refsHash === null) this.refsHash = refsOutcome.value;
    } else {
      this.callbacks.onError(refsOutcome.reason);
    }
  }

  private handleChanges(
    kinds: readonly WorkspaceStatusWatchChangeKind[],
  ): void {
    if (this.disposed) return;
    if (kinds.includes("workspace-content-changed")) {
      this.callbacks.onStatusChanged(["work-status-changed"]);
    }
    for (const kind of kinds) this.pendingKinds.add(kind);
    if (this.activeDrain === null) {
      this.pumpDrain();
    }
  }

  private pumpDrain(): void {
    const task = this.drainOnce().finally(() => {
      if (this.activeDrain === task) this.activeDrain = null;
      if (!this.disposed && this.pendingKinds.size > 0) {
        this.pumpDrain();
      }
    });
    this.activeDrain = task;
  }

  private async drainOnce(): Promise<void> {
    const snapshot = new Set(this.pendingKinds);
    this.pendingKinds.clear();

    try {
      const touchedLocal = [...snapshot].some(isLocalChangeKind);
      if (
        touchedLocal &&
        snapshot.has("workspace-git-repository-created") &&
        !this.workspace.isGitRepo
      ) {
        await this.detectNewGitRepository();
        if (this.disposed) return;
      }

      const probeLocal =
        touchedLocal &&
        this.workspace.isGitRepo &&
        !snapshot.has("workspace-content-changed");
      const probeRefs =
        this.workspace.isGitRepo && snapshot.has("shared-git-refs-changed");

      const changes: HostDaemonEnvironmentChange[] = [];
      if (probeLocal && probeRefs) {
        // Probe local state and shared git refs independently so a local failure never drops ref changes (#2189).
        const [localResult, refsResult] = await Promise.allSettled([
          this.workspace.getLocalStateFingerprint(),
          this.workspace.getSharedGitRefsFingerprint(),
        ]);
        if (this.disposed) return;
        if (localResult.status === "fulfilled") {
          if (localResult.value !== this.localHash) {
            this.localHash = localResult.value;
            changes.push("work-status-changed");
          }
        } else {
          this.callbacks.onError(localResult.reason);
        }
        if (refsResult.status === "fulfilled") {
          if (refsResult.value !== this.refsHash) {
            this.refsHash = refsResult.value;
            changes.push("git-refs-changed");
          }
        } else {
          this.callbacks.onError(refsResult.reason);
        }
      } else if (probeLocal) {
        try {
          const nextLocal = await this.workspace.getLocalStateFingerprint();
          if (this.disposed) return;
          if (nextLocal !== this.localHash) {
            this.localHash = nextLocal;
            changes.push("work-status-changed");
          }
        } catch (error) {
          if (!this.disposed) this.callbacks.onError(error);
        }
      } else if (probeRefs) {
        try {
          const nextRefs = await this.workspace.getSharedGitRefsFingerprint();
          if (this.disposed) return;
          if (nextRefs !== this.refsHash) {
            this.refsHash = nextRefs;
            changes.push("git-refs-changed");
          }
        } catch (error) {
          if (!this.disposed) this.callbacks.onError(error);
        }
      }

      if (!this.disposed && changes.length > 0) {
        this.callbacks.onStatusChanged(changes);
      }
    } catch (error) {
      if (!this.disposed) this.callbacks.onError(error);
    }
  }

  private async detectNewGitRepository(): Promise<void> {
    const workspacePath = this.target.workspaceContext.workspacePath;
    const refreshed = await this.callbacks.refreshWorkspace({
      environmentId: this.target.environmentId,
      provision: { path: workspacePath },
      workspacePath,
    });
    if (!refreshed.isGitRepo) return;

    const [branchName, defaultBranch, refsHash] = await Promise.all([
      refreshed.getCurrentBranch(),
      refreshed.getDefaultBranch(),
      refreshed.getSharedGitRefsFingerprint(),
    ]);
    this.workspace = refreshed;
    this.refsHash = refsHash;
    this.callbacks.onMetadataChanged({
      path: refreshed.path,
      isGitRepo: true,
      isWorktree: refreshed.isWorktree,
      branchName,
      defaultBranch: defaultBranch ?? branchName,
    });
  }
}

export class WatchManager {
  private readonly sessions = new Map<string, WorkspaceWatchSession>();
  private readonly threadTargets = new Map<
    string,
    HostDaemonWatchSetThreadStorageTarget
  >();
  private lastGeneration = -1;
  private serialTail: Promise<void> = Promise.resolve();
  private stopThreadStorage: StopHandle = NOOP_STOP;
  private readonly provisionWorkspaceFn: (
    args: ProvisionWorkspaceArgs,
  ) => Promise<HostWorkspace>;
  private readonly refreshWorkspaceFn: (args: {
    environmentId: string;
    provision: ProvisionWorkspaceArgs;
    workspacePath: string;
  }) => Promise<HostWorkspace>;

  constructor(private readonly options: WatchManagerOptions = {}) {
    const baseProvision = options.provisionWorkspace ?? provisionWorkspace;
    this.provisionWorkspaceFn = (args) =>
      baseProvision({
        ...args,
        ...userExecutableProcessOptions(options.shellEnv?.() ?? {}),
      });
    this.refreshWorkspaceFn =
      options.refreshWorkspace ??
      ((args) => this.provisionWorkspaceFn(args.provision));
  }

  replaceWatchSet(watchSet: HostDaemonWatchSet): Promise<void> {
    return this.enqueue(async () => {
      if (watchSet.generation <= this.lastGeneration) return;
      await this.applyWatchSet(watchSet);
    });
  }

  replaceAuthoritativeWatchSet(watchSet: HostDaemonWatchSet): Promise<void> {
    return this.enqueue(() => this.applyWatchSet(watchSet));
  }

  removeEnvironmentWorkspaceWatch(environmentId: string): Promise<void> {
    return this.enqueue(async () => {
      const session = this.sessions.get(environmentId);
      if (session === undefined) return;
      this.sessions.delete(environmentId);
      await session.dispose();
    });
  }

  shutdown(): Promise<void> {
    return this.enqueue(async () => {
      const active = [...this.sessions.values()];
      this.sessions.clear();
      this.threadTargets.clear();
      await Promise.all(active.map((session) => session.dispose()));
      await this.teardownThreadStorageWatch();
    });
  }

  workspaceWatchCount(): number {
    return this.sessions.size;
  }

  threadStorageWatchTargetCount(): number {
    return this.threadTargets.size;
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.serialTail.then(work, work);
    this.serialTail = next.catch(() => undefined);
    return next;
  }

  private async applyWatchSet(watchSet: HostDaemonWatchSet): Promise<void> {
    await this.syncWorkspaces(watchSet.workspaceTargets);
    await this.syncThreadStorage(watchSet.threadStorageTargets);
    this.lastGeneration = watchSet.generation;
  }

  private async syncWorkspaces(
    targets: readonly HostDaemonWatchSetWorkspaceTarget[],
  ): Promise<void> {
    const nextMap = new Map(targets.map((t) => [t.environmentId, t]));
    const disposals: Promise<void>[] = [];

    for (const [envId, session] of this.sessions) {
      const desired = nextMap.get(envId);
      if (desired !== undefined && session.matches(desired)) {
        nextMap.delete(envId);
        continue;
      }
      this.sessions.delete(envId);
      disposals.push(session.dispose());
    }
    await Promise.all(disposals);

    for (const target of nextMap.values()) {
      await this.openWorkspaceSession(target);
    }
  }

  private async openWorkspaceSession(
    target: HostDaemonWatchSetWorkspaceTarget,
  ): Promise<void> {
    const watcher = this.options.hostWatcher;
    if (watcher === undefined) return;

    try {
      const workspace = await this.provisionWorkspaceFn({
        path: target.workspaceContext.workspacePath,
      });
      const session = new WorkspaceWatchSession(target, workspace, {
        refreshWorkspace: this.refreshWorkspaceFn,
        onStatusChanged: (changeKinds) => {
          this.options.onWorkspaceStatusChanged?.({
            changeKinds,
            environmentId: target.environmentId,
          });
        },
        onMetadataChanged: (props) => {
          this.options.onWorkspaceMetadataChanged?.({
            environmentId: target.environmentId,
            workspace: props,
          });
        },
        onError: (err) => this.reportWorkspaceError(target, err),
      });
      this.sessions.set(target.environmentId, session);
      session.attach(watcher, (error) => {
        this.options.onWorkspaceStatusWatchError?.({ error });
      });
    } catch (error) {
      this.sessions.delete(target.environmentId);
      this.reportWorkspaceError(target, error);
    }
  }

  private async syncThreadStorage(
    targets: readonly HostDaemonWatchSetThreadStorageTarget[],
  ): Promise<void> {
    this.threadTargets.clear();
    for (const target of targets) {
      this.threadTargets.set(target.threadId, target);
    }
    if (this.threadTargets.size === 0) {
      await this.teardownThreadStorageWatch();
      return;
    }
    this.ensureThreadStorageWatch();
  }

  private ensureThreadStorageWatch(): void {
    const watcher = this.options.hostWatcher;
    const rootPath = this.options.threadStorageRootPath;
    if (
      watcher === undefined ||
      !rootPath ||
      this.stopThreadStorage !== NOOP_STOP
    ) {
      return;
    }
    this.stopThreadStorage = watcher.watchThreadStorageRoot({
      threadStorageRootPath: rootPath,
      resolveThreadTarget: (threadId) =>
        this.threadTargets.get(threadId) ?? null,
      onChange: (event) => {
        if (event.kind !== "thread-storage-changed") return;
        this.options.onThreadStorageChanged?.({
          environmentId: event.environmentId,
          threadId: event.threadId,
        });
      },
      onWatchError: (error) => {
        this.options.onThreadStorageWatchError?.({ error });
      },
    });
  }

  private async teardownThreadStorageWatch(): Promise<void> {
    const stop = this.stopThreadStorage;
    this.stopThreadStorage = NOOP_STOP;
    await stop();
  }

  private reportWorkspaceError(
    target: HostDaemonWatchSetWorkspaceTarget,
    error: unknown,
  ): void {
    this.options.onWorkspaceStatusWatchError?.({
      error: {
        environmentId: target.environmentId,
        kind: "workspace-watch-error",
        message: normalizeErrorText(error),
        rootPath: target.workspaceContext.workspacePath,
      },
    });
  }
}
