import { threadIdentityResultSchema } from "@cloudroom/provider-bridge-protocol";
import { ignoredJsonRpcResultSchema } from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { assertProviderSupportsExecutionOptions } from "../execution-options.js";
import type { AdapterCommand } from "../provider-adapter.js";
import type {
  RuntimeProviderProcess,
  RuntimeProviderProcessManager,
} from "../runtime-provider-process.js";
import type {
  AgentRuntime,
  AgentRuntimeOptions,
  EnsureProviderArgs,
} from "../types.js";
import type { RuntimeEnvironmentSync } from "./environment-sync.js";
import {
  PREPARED_THREAD_REWIND_RETRY_MS,
  PREPARED_THREAD_REWIND_TTL_MS,
  requireRequestCommandPlan,
  resolveProviderProcessKey,
} from "./provider-policy.js";
import type { RuntimeCommandTransport } from "./request-recovery.js";
import type { RuntimeThreadStore } from "./thread-store.js";

type PrepareRewindArgs = Parameters<AgentRuntime["prepareThreadRewind"]>[0];

interface PreparedRewindLease {
  cleanupPromise: Promise<void> | null;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
  processKey: string;
  providerId: string;
  providerState: RuntimeProviderProcess["identity"];
  providerThreadId: string;
  stagingThreadId: string;
  state: "prepared";
  threadId: string;
}

interface PreparingRewindLease {
  promise: Promise<{ providerThreadId: string }>;
  state: "preparing";
  threadId: string;
}

type RewindLease = PreparedRewindLease | PreparingRewindLease;

interface RewindManagerDeps {
  ensureProvider: (args: EnsureProviderArgs) => Promise<void>;
  envSync: RuntimeEnvironmentSync;
  options: AgentRuntimeOptions;
  processes: RuntimeProviderProcessManager;
  runThreadOperation: <TResult>(
    threadId: string,
    work: () => Promise<TResult>,
  ) => Promise<TResult>;
  store: RuntimeThreadStore;
  threadCreationTimeoutMs: number;
  transport: RuntimeCommandTransport;
}

export class ThreadRewindManager {
  private readonly leases = new Map<string, RewindLease>();

  constructor(private readonly deps: RewindManagerDeps) {}

  hasStagedRewind(threadId: string): boolean {
    for (const lease of this.leases.values()) {
      if (lease.threadId === threadId) return true;
    }
    return false;
  }

  async prepare(
    args: PrepareRewindArgs,
  ): Promise<{ providerThreadId: string }> {
    const existing = this.leases.get(args.leaseId);
    if (existing) {
      return existing.state === "preparing"
        ? existing.promise
        : { providerThreadId: existing.providerThreadId };
    }

    const preparation = this.deps.runThreadOperation(args.threadId, () =>
      this.executePreparation(args),
    );
    this.leases.set(args.leaseId, {
      promise: preparation,
      state: "preparing",
      threadId: args.threadId,
    });

    try {
      return await preparation;
    } catch (error) {
      const current = this.leases.get(args.leaseId);
      if (current?.state === "preparing" && current.promise === preparation) {
        this.leases.delete(args.leaseId);
      }
      throw error;
    }
  }

  async discard(leaseId: string): Promise<void> {
    const existing = this.leases.get(leaseId);
    if (existing?.state === "preparing") {
      try {
        await existing.promise;
      } catch {
        return;
      }
    }
    const prepared = this.leases.get(leaseId);
    if (!prepared || prepared.state !== "prepared") return;
    if (prepared.cleanupPromise) {
      await prepared.cleanupPromise;
      return;
    }

    const cleanup = this.performDiscard(leaseId, prepared);
    prepared.cleanupPromise = cleanup;
    try {
      await cleanup;
    } finally {
      if (
        this.leases.get(leaseId) === prepared &&
        prepared.cleanupPromise === cleanup
      ) {
        prepared.cleanupPromise = null;
      }
    }
  }

  async discardAll(): Promise<void> {
    await Promise.all(
      [...this.leases.keys()].map((leaseId) => this.discard(leaseId)),
    );
  }

  private async executePreparation(
    args: PrepareRewindArgs,
  ): Promise<{ providerThreadId: string }> {
    const {
      bridgeLaunch,
      contributedEnv = [],
      disallowedTools,
      dynamicTools,
      environmentId,
      instructionMode = "append",
      instructions,
      leaseId,
      options: execOpts,
      projectId,
      providerId,
      retainThroughProviderCheckpoint,
      sourceProviderThreadId,
      threadId,
    } = args;

    const processKey = resolveProviderProcessKey(providerId, bridgeLaunch);
    await this.deps.ensureProvider({ bridgeLaunch, providerId });
    const proc = this.deps.processes.requireProviderProcess({
      processKey,
      providerId,
    });
    if (!proc.adapter.capabilities.supportsFork) {
      throw new Error(
        `Preparing a thread rewind is not supported by ${providerId}`,
      );
    }
    assertProviderSupportsExecutionOptions({
      adapter: proc.adapter,
      options: execOpts,
      providerId,
    });

    const stagingThreadId = `${threadId}:rewind:${leaseId}`;
    this.deps.store.suppressThreadEvents(stagingThreadId);
    this.deps.store.identity.registerThreadProvider({
      providerId,
      providerState: proc.identity,
      threadId: stagingThreadId,
    });

    let retained = false;
    let createdProviderThreadId: string | undefined;
    try {
      const { execCtx } = this.deps.envSync.resolveExecutionContext({
        contributedEnv,
        environmentId,
        execOpts,
        instructions,
        projectId,
        threadId,
      });
      const forkCmd: AdapterCommand = {
        cwd: this.deps.options.workspacePath,
        disallowedTools,
        dynamicTools,
        instructionMode,
        options: execCtx,
        sourceProviderCheckpointId: retainThroughProviderCheckpoint,
        sourceProviderThreadId,
        threadId: stagingThreadId,
        type: "thread/fork",
      };
      const plan = requireRequestCommandPlan(
        providerId,
        forkCmd.type,
        proc.adapter.buildCommandPlan(forkCmd),
      );
      const result = await this.deps.transport.sendCommand({
        message: plan,
        proc,
        recovery: {
          bridgeLaunch,
          providerId,
          providerThreadId: sourceProviderThreadId,
          threadId: stagingThreadId,
        },
        resultSchema: threadIdentityResultSchema,
        timeoutMs: this.deps.threadCreationTimeoutMs,
      });

      createdProviderThreadId = result.providerThreadId;
      this.deps.store.identity.recordProviderThreadIdentity({
        providerState: proc.identity,
        providerThreadId: createdProviderThreadId,
        threadId: stagingThreadId,
      });

      const prepared: PreparedRewindLease = {
        cleanupPromise: null,
        cleanupTimer: null,
        processKey,
        providerId,
        providerState: proc.identity,
        providerThreadId: createdProviderThreadId,
        stagingThreadId,
        state: "prepared",
        threadId,
      };
      this.leases.set(leaseId, prepared);
      this.scheduleCleanupTimer(
        leaseId,
        prepared,
        PREPARED_THREAD_REWIND_TTL_MS,
      );
      retained = true;
      return { providerThreadId: createdProviderThreadId };
    } finally {
      if (!retained) {
        await this.cleanupUnretainedStaging(
          leaseId,
          proc,
          stagingThreadId,
          createdProviderThreadId,
        );
      }
    }
  }

  private async cleanupUnretainedStaging(
    leaseId: string,
    proc: RuntimeProviderProcess,
    stagingThreadId: string,
    providerThreadId: string | undefined,
  ): Promise<void> {
    if (providerThreadId !== undefined) {
      try {
        await this.sendDiscardCommand(proc, stagingThreadId, providerThreadId);
      } catch (error) {
        this.deps.options.onStderr?.(
          `Failed to discard unretained staged rewind ${leaseId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      await this.deps.transport.releaseThreadOnBridgeBestEffort(
        proc,
        stagingThreadId,
      );
    }
    this.deps.store.unsuppressThreadEvents(stagingThreadId);
    this.deps.store.teardownThread(stagingThreadId, {
      providerState: proc.identity,
    });
  }

  private async performDiscard(
    leaseId: string,
    prepared: PreparedRewindLease,
  ): Promise<void> {
    let proc: RuntimeProviderProcess;
    try {
      proc = this.deps.processes.requireProviderProcess({
        processKey: prepared.processKey,
        providerId: prepared.providerId,
      });
    } catch {
      this.deps.store.teardownThread(prepared.stagingThreadId, {
        providerState: prepared.providerState,
      });
      this.finalizeLeaseCleanup(leaseId, prepared);
      return;
    }

    try {
      await this.sendDiscardCommand(
        proc,
        prepared.stagingThreadId,
        prepared.providerThreadId,
      );
    } catch (error) {
      this.scheduleCleanupTimer(
        leaseId,
        prepared,
        PREPARED_THREAD_REWIND_RETRY_MS,
      );
      this.deps.options.onStderr?.(
        `Failed to discard staged rewind ${leaseId}; retrying: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }

    this.deps.store.teardownThread(prepared.stagingThreadId, {
      providerState: proc.identity,
    });
    this.finalizeLeaseCleanup(leaseId, prepared);
    try {
      await this.deps.transport.releaseIdleProcess(proc);
    } catch (error) {
      this.deps.options.onStderr?.(
        `Failed to stop the idle provider after discarding staged rewind ${leaseId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async sendDiscardCommand(
    proc: RuntimeProviderProcess,
    stagingThreadId: string,
    providerThreadId: string,
  ): Promise<void> {
    const plan = proc.adapter.buildCommandPlan({
      providerThreadId,
      threadId: stagingThreadId,
      type: "thread/discard",
    });
    if (plan.kind === "request") {
      await this.deps.transport.sendCommand({
        message: plan,
        proc,
        resultSchema: ignoredJsonRpcResultSchema,
      });
    }
  }

  private scheduleCleanupTimer(
    leaseId: string,
    prepared: PreparedRewindLease,
    delayMs: number,
  ): void {
    if (prepared.cleanupTimer !== null) {
      clearTimeout(prepared.cleanupTimer);
    }
    prepared.cleanupTimer = setTimeout(() => {
      void this.discard(leaseId);
    }, delayMs);
    prepared.cleanupTimer.unref?.();
  }

  private finalizeLeaseCleanup(
    leaseId: string,
    prepared: PreparedRewindLease,
  ): void {
    if (prepared.cleanupTimer !== null) {
      clearTimeout(prepared.cleanupTimer);
      prepared.cleanupTimer = null;
    }
    if (this.leases.get(leaseId) === prepared) {
      this.leases.delete(leaseId);
    }
    this.deps.store.unsuppressThreadEvents(prepared.stagingThreadId);
  }
}
