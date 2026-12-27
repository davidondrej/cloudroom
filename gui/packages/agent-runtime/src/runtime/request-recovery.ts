import {
  JsonRpcResponseError,
  ignoredJsonRpcResultSchema,
  sendJsonRpcRequest,
  type SendJsonRpcRequestArgs,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import {
  hasChildProcessExited,
  type RuntimeProviderProcess,
  type RuntimeProviderProcessManager,
} from "../runtime-provider-process.js";
import type {
  AgentRuntimeBridgeLaunch,
  AgentRuntimeOptions,
  AgentRuntimeProviderRecoveryHint,
} from "../types.js";
import { AgentRuntimeRecoveryError } from "./errors.js";
import {
  DEFAULT_RATE_LIMITED_RETRY_DELAYS_MS,
  FAILED_CONSTRUCTION_RELEASE_TIMEOUT_MS,
} from "./provider-policy.js";
import type { RuntimeThreadStore } from "./thread-store.js";

export interface RequestRecoveryContext {
  bridgeLaunch?: AgentRuntimeBridgeLaunch;
  providerId: string;
  providerThreadId: string;
  threadId: string;
}

export interface SendCommandArgs<TResult> {
  message: SendJsonRpcRequestArgs<TResult>["message"];
  proc: RuntimeProviderProcess;
  recovery?: RequestRecoveryContext;
  resultSchema: SendJsonRpcRequestArgs<TResult>["resultSchema"];
  timeoutMs?: number;
}

interface RecoveryTransportCallbacks {
  archiveOrUnarchiveThread: (params: {
    bridgeLaunch?: AgentRuntimeBridgeLaunch;
    commandType: "thread/archive" | "thread/unarchive";
    providerId: string;
    providerThreadId: string;
    threadId: string;
  }) => Promise<void>;
  getNextRequestId: () => number;
  onRecoveryHint: (params: {
    hint: AgentRuntimeProviderRecoveryHint;
    proc: RuntimeProviderProcess;
    source: "rejection" | "unsolicited";
  }) => void;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function extractRejectionHint(
  error: unknown,
  providerId: string,
  threadId?: string,
): AgentRuntimeProviderRecoveryHint | null {
  if (!(error instanceof JsonRpcResponseError) || error.recovery === null) {
    return null;
  }
  return {
    providerId,
    ...(threadId !== undefined ? { threadId } : {}),
    ...error.recovery,
  };
}

function wrapRecoveryError(
  code: AgentRuntimeRecoveryError["code"],
  hint: AgentRuntimeProviderRecoveryHint,
  cause: unknown,
): AgentRuntimeRecoveryError {
  return new AgentRuntimeRecoveryError({
    cause,
    code,
    message: hint.message,
    recovery: hint,
  });
}

export class RuntimeCommandTransport {
  private readonly retryDelaysMs: readonly number[];

  constructor(
    private readonly options: AgentRuntimeOptions,
    private readonly processes: RuntimeProviderProcessManager,
    private readonly store: RuntimeThreadStore,
    private readonly callbacks: RecoveryTransportCallbacks,
  ) {
    this.retryDelaysMs =
      options.rateLimitRetry?.delaysMs ?? DEFAULT_RATE_LIMITED_RETRY_DELAYS_MS;
  }

  requireProcessForThread(threadId: string): RuntimeProviderProcess {
    const providerId = this.store.identity.resolveProviderForThread(threadId);
    const config = this.store.getConfig(threadId);
    if (!config) {
      throw new Error(
        `Thread "${threadId}" has no live provider session on "${providerId}"`,
      );
    }
    return this.processes.requireProviderProcess({
      processKey: config.processKey,
      providerId,
    });
  }

  sendCommand<TResult>(args: SendCommandArgs<TResult>): Promise<TResult> {
    const request: SendJsonRpcRequestArgs<TResult> = {
      child: args.proc.child,
      getNextId: this.callbacks.getNextRequestId,
      message: args.message,
      pending: args.proc.pending,
      resultSchema: args.resultSchema,
      ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    };
    return this.dispatchWithRecovery({
      allowUnarchive: true,
      proc: args.proc,
      recovery: args.recovery,
      request,
    });
  }

  async releaseThreadOnBridgeBestEffort(
    proc: RuntimeProviderProcess,
    threadId: string,
  ): Promise<void> {
    if (hasChildProcessExited(proc.child)) return;
    const providerThreadId =
      this.store.identity.getProviderThreadId(threadId) ?? threadId;
    const plan = proc.adapter.buildCommandPlan({
      activeTurnId: null,
      providerThreadId,
      threadId,
      type: "thread/stop",
    });
    if (plan.kind !== "request") return;

    try {
      await this.sendCommand({
        message: plan,
        proc,
        resultSchema: ignoredJsonRpcResultSchema,
        timeoutMs: FAILED_CONSTRUCTION_RELEASE_TIMEOUT_MS,
      });
    } catch (error) {
      this.options.onStderr?.(
        `Best-effort release of thread "${threadId}" after a failed session construction did not complete: ${error instanceof Error ? error.message : String(error)}`,
        threadId,
      );
    }
  }

  async releaseIdleProcess(proc: RuntimeProviderProcess): Promise<void> {
    if (proc.identity.threadIds.size > 0) return;
    await this.processes.shutdownProvider({
      processKey: proc.processKey,
      providerId: proc.providerId,
    });
  }

  async abandonFailedConstruction(
    proc: RuntimeProviderProcess,
    threadId: string,
  ): Promise<void> {
    await this.releaseThreadOnBridgeBestEffort(proc, threadId);
    this.store.teardownThread(threadId, { providerState: proc.identity });
    try {
      await this.releaseIdleProcess(proc);
    } catch (error) {
      this.options.onStderr?.(
        `Failed to retire the provider after thread "${threadId}" session construction failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * A thread that starts or resumes on another bridge process (its launch
   * changed) first leaves the one hosting it. Otherwise that bridge's agent
   * keeps the thread open where Stop can't reach it, and Codex refuses every
   * resume with "already has an active writer" (#1717).
   */
  async releaseThreadFromOtherProcess(
    threadId: string,
    nextProcessKey: string,
  ): Promise<void> {
    const previous = this.store.getConfig(threadId);
    if (!previous || previous.processKey === nextProcessKey) return;
    let proc: RuntimeProviderProcess;
    try {
      proc = this.processes.requireProviderProcess(previous);
    } catch {
      return;
    }
    await this.abandonFailedConstruction(proc, threadId);
  }

  private async dispatchWithRecovery<TResult>(params: {
    allowUnarchive: boolean;
    proc: RuntimeProviderProcess;
    recovery: RequestRecoveryContext | undefined;
    request: SendJsonRpcRequestArgs<TResult>;
  }): Promise<TResult> {
    try {
      return await sendJsonRpcRequest({
        ...params.request,
        child: params.proc.child,
        pending: params.proc.pending,
      });
    } catch (error) {
      const hint = extractRejectionHint(
        error,
        params.proc.providerId,
        params.recovery?.threadId,
      );
      if (!hint) throw error;
      return this.handleRejection({ ...params, error, hint });
    }
  }

  private async handleRejection<TResult>(params: {
    allowUnarchive: boolean;
    error: unknown;
    hint: AgentRuntimeProviderRecoveryHint;
    proc: RuntimeProviderProcess;
    recovery: RequestRecoveryContext | undefined;
    request: SendJsonRpcRequestArgs<TResult>;
  }): Promise<TResult> {
    const { allowUnarchive, error, hint, proc, recovery, request } = params;
    switch (hint.kind) {
      case "sessionArchived":
        if (recovery && hint.retryable && allowUnarchive) {
          return this.unarchiveAndRetry({ error, proc, recovery, request });
        }
        throw error;
      case "rateLimited":
        if (recovery && hint.retryable) {
          return this.retryRateLimited({
            allowUnarchive,
            error,
            hint,
            proc,
            recovery,
            request,
          });
        }
        this.callbacks.onRecoveryHint({ hint, proc, source: "rejection" });
        throw wrapRecoveryError("rate_limited", hint, error);
      case "authRequired":
        this.callbacks.onRecoveryHint({ hint, proc, source: "rejection" });
        throw wrapRecoveryError("auth_required", hint, error);
      case "restartRecommended":
        this.callbacks.onRecoveryHint({ hint, proc, source: "rejection" });
        throw error;
      case "staleTurn":
        throw error;
    }
  }

  private async unarchiveAndRetry<TResult>(params: {
    error: unknown;
    proc: RuntimeProviderProcess;
    recovery: RequestRecoveryContext;
    request: SendJsonRpcRequestArgs<TResult>;
  }): Promise<TResult> {
    const { error, proc, recovery, request } = params;
    this.options.onStderr?.(
      `Session "${recovery.providerThreadId}" is archived; unarchiving before retrying thread "${recovery.threadId}".`,
    );
    let nextProc: RuntimeProviderProcess;
    try {
      await this.callbacks.archiveOrUnarchiveThread({
        commandType: "thread/unarchive",
        ...recovery,
      });
      nextProc = this.processes.requireProviderProcess({
        processKey: proc.processKey,
        providerId: proc.providerId,
      });
    } catch (recoveryError) {
      const originalMsg =
        error instanceof Error ? error.message : String(error);
      // Say the unarchive failed: the provider's advice ("run codex unarchive") can fail the same way (#3043).
      // Fixed text: the provider's reason (in `cause`) can read as a missing session, which starts a fresh one.
      throw new Error(
        `${originalMsg}\n\nCloudroom tried to unarchive it first, but that failed too.`,
        { cause: recoveryError },
      );
    }

    return this.dispatchWithRecovery({
      allowUnarchive: false,
      proc: nextProc,
      recovery,
      request,
    });
  }

  private async retryRateLimited<TResult>(params: {
    allowUnarchive: boolean;
    error: unknown;
    hint: AgentRuntimeProviderRecoveryHint;
    proc: RuntimeProviderProcess;
    recovery: RequestRecoveryContext;
    request: SendJsonRpcRequestArgs<TResult>;
  }): Promise<TResult> {
    let lastError = params.error;
    let lastHint = params.hint;

    for (const waitMs of this.retryDelaysMs) {
      this.options.onStderr?.(
        `Provider "${params.recovery.providerId}" is rate limited; retrying thread "${params.recovery.threadId}" in ${waitMs}ms.`,
      );
      await sleepMs(waitMs);
      const liveProc = this.processes.requireProviderProcess({
        processKey: params.proc.processKey,
        providerId: params.proc.providerId,
      });
      try {
        return await sendJsonRpcRequest({
          ...params.request,
          child: liveProc.child,
          pending: liveProc.pending,
        });
      } catch (retryError) {
        const nextHint = extractRejectionHint(
          retryError,
          params.recovery.providerId,
          params.recovery.threadId,
        );
        if (!nextHint) throw retryError;
        if (nextHint.kind !== "rateLimited" || !nextHint.retryable) {
          return this.handleRejection({
            allowUnarchive: params.allowUnarchive,
            error: retryError,
            hint: nextHint,
            proc: liveProc,
            recovery: params.recovery,
            request: params.request,
          });
        }
        lastError = retryError;
        lastHint = nextHint;
      }
    }

    this.callbacks.onRecoveryHint({
      hint: lastHint,
      proc: params.proc,
      source: "rejection",
    });
    throw wrapRecoveryError("rate_limited", lastHint, lastError);
  }
}
