import path from "node:path";
import { nodeModeExecPath } from "@cloudroom/process-utils";
import { RuntimeProviderProcessManager } from "./runtime-provider-process.js";
import type {
  AgentRuntime,
  AgentRuntimeOptions,
  AgentRuntimeSkillRoot,
  EnsureProviderArgs,
} from "./types.js";
import { BridgeRestartCoordinator } from "./runtime/bridge-restart.js";
import { RuntimeEnvironmentSync } from "./runtime/environment-sync.js";
import {
  AgentRuntimeRecoveryError,
  AgentRuntimeTurnBusyError,
} from "./runtime/errors.js";
import { RuntimeInboundDispatcher } from "./runtime/inbound-dispatch.js";
import {
  DEFAULT_THREAD_CREATION_REQUEST_TIMEOUT_MS,
  resolveProviderProcessKey,
  slowProviderRpcTimeoutMs,
} from "./runtime/provider-policy.js";
import { RuntimeProviderMaintenance } from "./runtime/provider-maintenance.js";
import { RuntimeCommandTransport } from "./runtime/request-recovery.js";
import { ThreadRewindManager } from "./runtime/rewind-manager.js";
import { RuntimeSessionOps } from "./runtime/session-ops.js";
import { RuntimeThreadCommands } from "./runtime/thread-commands.js";
import { RuntimeThreadStore } from "./runtime/thread-store.js";
import { RuntimeTurnOps } from "./runtime/turn-ops.js";
import { RuntimeWatchdogs } from "./runtime/watchdogs.js";

export {
  AgentRuntimeRecoveryError,
  AgentRuntimeTurnBusyError,
  slowProviderRpcTimeoutMs,
};

function verifySkillRootPaths(roots: readonly AgentRuntimeSkillRoot[]): void {
  const relative = roots.find((entry) => !path.isAbsolute(entry.path));
  if (relative) {
    throw new Error(
      `Agent runtime skill root "${relative.id}" must use an absolute path: ${relative.path}`,
    );
  }
}

class AgentRuntimeHost {
  private readonly envSync: RuntimeEnvironmentSync;
  private readonly inbound: RuntimeInboundDispatcher;
  private readonly maintenance: RuntimeProviderMaintenance;
  private nextRequestId = 1;
  private readonly processes: RuntimeProviderProcessManager;
  private readonly restarts: BridgeRestartCoordinator;
  private readonly rewinds: ThreadRewindManager;
  private readonly sessionOps: RuntimeSessionOps;
  private readonly store = new RuntimeThreadStore();
  private readonly threadCommands: RuntimeThreadCommands;
  private readonly transport: RuntimeCommandTransport;
  private readonly turnOps: RuntimeTurnOps;
  private readonly watchdogs: RuntimeWatchdogs;

  constructor(options: AgentRuntimeOptions) {
    const skillRoots = options.skillRoots ?? [];
    verifySkillRootPaths(skillRoots);

    const configuredTimeoutMs = options.threadCreation?.requestTimeoutMs;
    const threadCreationTimeoutMs =
      configuredTimeoutMs ?? DEFAULT_THREAD_CREATION_REQUEST_TIMEOUT_MS;
    const allocRequestId = () => this.nextRequestId++;
    const runExclusive = <T>(threadId: string, work: () => Promise<T>) =>
      this.runThreadOperation(threadId, work);
    const ensure = (args: EnsureProviderArgs) => this.ensureProvider(args);

    this.envSync = new RuntimeEnvironmentSync(options, this.store);
    this.processes = new RuntimeProviderProcessManager({
      additionalWorkspaceWriteRoots:
        options.additionalWorkspaceWriteRoots ?? [],
      bridgeBundleDir: options.bridgeBundleDir,
      ...(process.versions.electron === undefined
        ? {}
        : { bridgeNodeEnv: { ELECTRON_RUN_AS_NODE: "1" } }),
      bridgeNodeExecutablePath: nodeModeExecPath(),
      captureThreadExitState: (id) => this.store.captureExitState(id),
      createProviderIdentityState: (providerId) =>
        this.store.identity.createProviderState({ providerId }),
      env: options.env,
      getNextRequestId: allocRequestId,
      handleStdoutLine: ({ line, providerProcess }) =>
        this.inbound.handleStdoutLine(line, providerProcess),
      onProcessExit: options.onProcessExit,
      onProviderThreadDetached: (id) =>
        this.store.teardownThread(id, { cancelToolCalls: true }),
      onStderr: options.onStderr,
      onWarning: options.onWarning,
      skillRoots,
      workspacePath: options.workspacePath,
    });

    this.transport = new RuntimeCommandTransport(
      options,
      this.processes,
      this.store,
      {
        archiveOrUnarchiveThread: (params) =>
          this.threadCommands.executeArchiveTransition(params),
        getNextRequestId: allocRequestId,
        onRecoveryHint: (params) => this.restarts.handleRecoveryHint(params),
      },
    );
    this.watchdogs = new RuntimeWatchdogs(options, this.store, async (id) => {
      await this.sessionOps.stopThread({ threadId: id });
    });
    this.restarts = new BridgeRestartCoordinator({
      options,
      processes: this.processes,
      resumeThread: (args) => this.sessionOps.resumeThread(args),
      runThreadOperation: runExclusive,
      store: this.store,
    });
    this.inbound = new RuntimeInboundDispatcher({
      options,
      restarts: this.restarts,
      store: this.store,
      watchdogs: this.watchdogs,
    });
    this.rewinds = new ThreadRewindManager({
      ensureProvider: ensure,
      envSync: this.envSync,
      options,
      processes: this.processes,
      runThreadOperation: runExclusive,
      store: this.store,
      threadCreationTimeoutMs,
      transport: this.transport,
    });
    this.turnOps = new RuntimeTurnOps({
      configuredTimeoutMs,
      envSync: this.envSync,
      options,
      restarts: this.restarts,
      runThreadOperation: runExclusive,
      store: this.store,
      transport: this.transport,
      watchdogs: this.watchdogs,
    });
    this.sessionOps = new RuntimeSessionOps({
      configuredTimeoutMs,
      ensureProvider: ensure,
      envSync: this.envSync,
      options,
      processes: this.processes,
      runThreadOperation: runExclusive,
      runTurn: (args) => this.turnOps.runTurn(args),
      store: this.store,
      threadCreationTimeoutMs,
      transport: this.transport,
    });
    this.threadCommands = new RuntimeThreadCommands({
      processes: this.processes,
      runThreadOperation: runExclusive,
      store: this.store,
      transport: this.transport,
    });
    this.maintenance = new RuntimeProviderMaintenance({
      ensureProvider: ensure,
      options,
      processes: this.processes,
      store: this.store,
      transport: this.transport,
    });
  }

  private ensureProvider({
    bridgeLaunch,
    providerId,
  }: EnsureProviderArgs): Promise<void> {
    return this.processes.ensureProvider({
      bridgeLaunch,
      processKey: resolveProviderProcessKey(providerId, bridgeLaunch),
      providerId,
    });
  }

  private async runThreadOperation<T>(
    threadId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    this.store.beginOperation(threadId);
    try {
      return await work();
    } finally {
      if (this.store.finishOperation(threadId)) {
        this.restarts.onThreadOperationsDrained(threadId);
      }
    }
  }

  private canStopUnopenedTurns(threadId: string): boolean {
    try {
      return this.transport.requireProcessForThread(threadId).adapter
        .stopsUnopenedTurns;
    } catch {
      return false;
    }
  }

  private async shutdownAll(): Promise<void> {
    this.watchdogs.stop();
    await this.rewinds.discardAll();
    this.store.clearAll();
    await this.processes.shutdown();
  }

  toPublicApi(): AgentRuntime {
    return {
      archiveThread: (a) => this.threadCommands.archiveThread(a),
      clearThreadGoal: ({ threadId }) =>
        this.threadCommands.clearThreadGoal(threadId),
      configureSkillRoots: async (a) => {
        verifySkillRootPaths(a.roots);
        await this.processes.configureSkillRoots(a);
      },
      discardThreadRewind: ({ leaseId }) => this.rewinds.discard(leaseId),
      ensureProvider: (a) => this.ensureProvider(a),
      getActiveTurnId: (id) => this.store.turnState.getActiveTurnId(id),
      getLiveThreadIds: () => this.store.getLiveThreadIds(),
      getProviderSession: (id) => this.store.getProviderSession(id),
      hasOpenBackgroundWork: () => this.store.backgroundWork.hasOpenWork(),
      hasStagedRewind: (id) => this.rewinds.hasStagedRewind(id),
      hasThread: (id) => this.store.getProviderSession(id) !== null,
      listModels: (a) => this.maintenance.listModels(a),
      listRunningProviders: () => this.processes.listRunningProviders(),
      shutdownIdleMaintenanceProviders: () =>
        this.processes.shutdownIdleMaintenanceProviders(),
      notifyThreadStopRequested: (id, stop) =>
        this.threadCommands.notifyStopRequested(id, stop),
      prepareThreadRewind: (a) => this.rewinds.prepare(a),
      providerHealth: (a) => this.maintenance.providerHealth(a),
      providerInstallationRun: (a) =>
        this.maintenance.providerInstallationRun(a),
      providerInstallationStatus: (a) =>
        this.maintenance.providerInstallationStatus(a),
      providerUsage: (a) => this.maintenance.providerUsage(a),
      reapIdleProviderSessions: (a) =>
        this.sessionOps.reapIdleProviderSessions(a),
      renameThread: (a) => this.threadCommands.renameThread(a),
      resumeThread: (a) => this.sessionOps.resumeThread(a),
      runTurn: (a) => this.turnOps.runTurn(a),
      setThreadGoal: (a) => this.threadCommands.setThreadGoal(a),
      shutdown: () => this.shutdownAll(),
      shutdownProvider: ({ bridgeLaunch, providerId }) =>
        this.processes.shutdownProvider({
          processKey: resolveProviderProcessKey(providerId, bridgeLaunch),
          providerId,
        }),
      startThread: (a) => this.sessionOps.startThread(a),
      steerTurn: (a) => this.turnOps.steerTurn(a),
      stopThread: (a) => this.sessionOps.stopThread(a),
      stopsUnopenedTurns: (id) => this.canStopUnopenedTurns(id),
      unarchiveThread: (a) => this.threadCommands.unarchiveThread(a),
      waitForActiveTurn: (threadId, { timeoutMs }) =>
        this.store.turnState.waitForActiveTurn({ threadId, timeoutMs }),
    };
  }
}

export function createAgentRuntime(options: AgentRuntimeOptions): AgentRuntime {
  return new AgentRuntimeHost(options).toPublicApi();
}
