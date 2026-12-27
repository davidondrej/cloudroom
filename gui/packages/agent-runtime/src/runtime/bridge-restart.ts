import type {
  RuntimeProviderProcess,
  RuntimeProviderProcessManager,
} from "../runtime-provider-process.js";
import type {
  AgentRuntimeExecutionOptions,
  AgentRuntimeOptions,
  AgentRuntimeProviderRecoveryHint,
  ResumeThreadArgs,
} from "../types.js";
import type {
  RuntimeThreadStore,
  ThreadRuntimeConfig,
} from "./thread-store.js";

interface BridgeRestartDeps {
  options: AgentRuntimeOptions;
  processes: RuntimeProviderProcessManager;
  resumeThread: (
    args: ResumeThreadArgs,
  ) => Promise<{ providerThreadId: string }>;
  runThreadOperation: <TResult>(
    threadId: string,
    work: () => Promise<TResult>,
  ) => Promise<TResult>;
  store: RuntimeThreadStore;
}

interface HostedSessionSnapshot {
  config: ThreadRuntimeConfig;
  providerThreadId: string;
  threadId: string;
}

export class BridgeRestartCoordinator {
  constructor(private readonly deps: BridgeRestartDeps) {}

  handleRecoveryHint(params: {
    hint: AgentRuntimeProviderRecoveryHint;
    proc: RuntimeProviderProcess;
    source: "rejection" | "unsolicited";
  }): void {
    const { hint, source } = params;
    this.deps.options.onProviderRecovery?.(hint);
    if (hint.kind === "restartRecommended" && hint.threadId !== undefined) {
      this.scheduleRestart({
        hint,
        retryOnIdle: source === "unsolicited",
        threadId: hint.threadId,
      });
    }
  }

  onThreadOperationsDrained(threadId: string): void {
    if (!this.deps.store.isRetryingRestartOnIdle(threadId)) {
      return;
    }
    queueMicrotask(() => {
      const hint = this.deps.store.getPendingRestartHint(threadId);
      if (!hint) {
        this.deps.store.setRetryRestartOnIdle(threadId, false);
        return;
      }
      if (
        this.deps.store.hasInFlightOperation(threadId) ||
        this.deps.store.turnState.getActiveTurnId(threadId) !== null
      ) {
        return;
      }
      this.deps.store.setRetryRestartOnIdle(threadId, false);
      this.scheduleRestart({ hint, retryOnIdle: true, threadId });
    });
  }

  scheduleRestart(params: {
    hint: AgentRuntimeProviderRecoveryHint;
    retryOnIdle: boolean;
    threadId: string;
  }): void {
    const { hint, retryOnIdle, threadId } = params;
    if (!this.deps.store.getConfig(threadId)) return;

    this.deps.store.setPendingRestartHint(threadId, hint);
    if (this.deps.store.turnState.getActiveTurnId(threadId) !== null) {
      return;
    }
    if (this.deps.store.hasInFlightOperation(threadId)) {
      if (retryOnIdle) {
        this.deps.store.setRetryRestartOnIdle(threadId, true);
      }
      return;
    }
    this.deps.store.setRetryRestartOnIdle(threadId, false);

    void this.deps
      .runThreadOperation(threadId, async () => {
        const config = this.deps.store.getConfig(threadId);
        if (!config) {
          this.deps.store.clearPendingRestartHint(threadId);
          return;
        }
        await this.restartIfRecommended({
          instructions: config.instructions,
          options: config.options,
          threadId,
        });
      })
      .catch((error: unknown) => {
        this.deps.options.onStderr?.(
          `Bridge restart for thread "${threadId}" failed: ${error instanceof Error ? error.message : String(error)}`,
          threadId,
        );
      });
  }

  async restartIfRecommended(params: {
    instructions: string | undefined;
    options: AgentRuntimeExecutionOptions;
    threadId: string;
  }): Promise<void> {
    const { store } = this.deps;
    const hint = store.getPendingRestartHint(params.threadId);
    if (!hint) return;

    const currentConfig = store.getConfig(params.threadId);
    if (!currentConfig) {
      store.clearPendingRestartHint(params.threadId);
      return;
    }
    if (store.turnState.getActiveTurnId(params.threadId) !== null) {
      return;
    }

    const proc = this.deps.processes.requireProviderProcess({
      processKey: currentConfig.processKey,
      providerId: currentConfig.providerId,
    });
    const siblingThreadIds = [...proc.identity.threadIds].filter(
      (id) => id !== params.threadId,
    );
    const busySibling = siblingThreadIds.find((id) => this.isThreadBusy(id));
    if (busySibling !== undefined) {
      this.deps.options.onStderr?.(
        `Deferring the "${currentConfig.providerId}" bridge restart recommended for thread "${params.threadId}": thread "${busySibling}" is mid-turn or has open background work on the same process.`,
        params.threadId,
      );
      return;
    }

    store.clearPendingRestartHint(params.threadId);
    const targetProviderThreadId = store.requireProviderThreadId(
      params.threadId,
    );
    const siblings = this.snapshotHostedSessions(siblingThreadIds);

    this.deps.options.onStderr?.(
      `Restarting the "${currentConfig.providerId}" bridge for thread "${params.threadId}": ${hint.message}`,
      params.threadId,
    );
    await this.deps.processes.shutdownProvider({
      processKey: proc.processKey,
      providerId: proc.providerId,
    });

    await this.resumeFromSavedConfig({
      config: currentConfig,
      instructions: params.instructions,
      options: params.options,
      providerThreadId: targetProviderThreadId,
      threadId: params.threadId,
    });

    await this.resumeSiblingSessions(siblings);
  }

  private isThreadBusy(threadId: string): boolean {
    const { store } = this.deps;
    return (
      store.turnState.getActiveTurnId(threadId) !== null ||
      store.hasPendingStart(threadId) ||
      store.hasInFlightOperation(threadId) ||
      store.backgroundWork.hasOpenThreadWork(threadId)
    );
  }

  private snapshotHostedSessions(threadIds: string[]): HostedSessionSnapshot[] {
    const snapshots: HostedSessionSnapshot[] = [];
    for (const threadId of threadIds) {
      const config = this.deps.store.getConfig(threadId);
      const providerThreadId =
        this.deps.store.identity.getProviderThreadId(threadId);
      if (config && providerThreadId) {
        snapshots.push({ config, providerThreadId, threadId });
      }
    }
    return snapshots;
  }

  private async resumeSiblingSessions(
    siblings: HostedSessionSnapshot[],
  ): Promise<void> {
    const { store } = this.deps;
    for (const sibling of siblings) {
      if (
        store.getProviderSession(sibling.threadId) !== null ||
        store.hasInFlightOperation(sibling.threadId) ||
        store.hasPendingStart(sibling.threadId) ||
        store.turnState.getActiveTurnId(sibling.threadId) !== null
      ) {
        continue;
      }
      try {
        await this.resumeFromSavedConfig({
          config: sibling.config,
          instructions: sibling.config.instructions,
          options: sibling.config.options,
          providerThreadId: sibling.providerThreadId,
          threadId: sibling.threadId,
        });
      } catch (error) {
        this.deps.options.onStderr?.(
          `Failed to resume thread "${sibling.threadId}" after the bridge restart: ${error instanceof Error ? error.message : String(error)}`,
          sibling.threadId,
        );
      }
    }
  }

  private async resumeFromSavedConfig(params: {
    config: ThreadRuntimeConfig;
    instructions: string | undefined;
    options: AgentRuntimeExecutionOptions;
    providerThreadId: string;
    threadId: string;
  }): Promise<void> {
    const { config } = params;
    const instructions = params.instructions ?? config.instructions;
    await this.deps.resumeThread({
      bridgeLaunch: config.bridgeLaunch,
      contributedEnv: config.contributedEnv,
      environmentId: config.environmentId,
      instructionMode: config.instructionMode,
      options: params.options,
      providerId: config.providerId,
      providerThreadId: params.providerThreadId,
      threadId: params.threadId,
      ...(config.projectId !== undefined
        ? { projectId: config.projectId }
        : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      ...(config.dynamicTools !== undefined
        ? { dynamicTools: config.dynamicTools }
        : {}),
      ...(config.disallowedTools !== undefined
        ? { disallowedTools: config.disallowedTools }
        : {}),
    });
  }
}
