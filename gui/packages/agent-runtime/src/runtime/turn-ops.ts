import { BRIDGE_JSON_RPC_ERRORS } from "@cloudroom/provider-bridge-protocol";
import {
  JsonRpcResponseError,
  ignoredJsonRpcResultSchema,
  type ProviderRequestCommandPlan,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { assertProviderSupportsExecutionOptions } from "../execution-options.js";
import type {
  AdapterCommand,
  ProviderExecutionContext,
} from "../provider-adapter.js";
import type { RuntimeProviderProcess } from "../runtime-provider-process.js";
import type {
  AgentRuntimeContributedEnvEntry,
  AgentRuntimeExecutionOptions,
  AgentRuntimeOptions,
  RunTurnArgs,
  SteerTurnArgs,
  SteerTurnResult,
} from "../types.js";
import type { BridgeRestartCoordinator } from "./bridge-restart.js";
import type {
  ResolvedRuntimeEnvironment,
  RuntimeEnvironmentSync,
} from "./environment-sync.js";
import {
  createTurnStartFailedError,
  isTurnStartFailedError,
} from "./errors.js";
import {
  getTurnStartFailureMessages,
  requireRequestCommandPlan,
  resolveExtendedStartWaitCapMs,
  resolveSteerRpcTimeoutMs,
  slowProviderRpcTimeoutMs,
} from "./provider-policy.js";
import type { RuntimeCommandTransport } from "./request-recovery.js";
import type {
  PendingTurnStartRecord,
  RuntimeThreadStore,
  ThreadRuntimeConfig,
} from "./thread-store.js";
import type { RuntimeWatchdogs } from "./watchdogs.js";

interface TurnOpsDeps {
  configuredTimeoutMs: number | undefined;
  envSync: RuntimeEnvironmentSync;
  options: AgentRuntimeOptions;
  restarts: BridgeRestartCoordinator;
  runThreadOperation: <TResult>(
    threadId: string,
    work: () => Promise<TResult>,
  ) => Promise<TResult>;
  store: RuntimeThreadStore;
  transport: RuntimeCommandTransport;
  watchdogs: RuntimeWatchdogs;
}

interface PreparedTurnDispatch {
  commandPlan: ProviderRequestCommandPlan;
  contributedEnv: readonly AgentRuntimeContributedEnvEntry[];
  currentConfig: ThreadRuntimeConfig;
  proc: RuntimeProviderProcess;
  providerId: string;
  providerThreadId: string;
  recordedConfig: ThreadRuntimeConfig;
  resolvedEnv: ResolvedRuntimeEnvironment;
}

export class RuntimeTurnOps {
  constructor(private readonly deps: TurnOpsDeps) {}

  runTurn(args: RunTurnArgs): Promise<void> {
    return this.deps.runThreadOperation(args.threadId, async () => {
      const providerId = this.deps.store.identity.resolveProviderForThread(
        args.threadId,
      );
      this.deps.transport.requireProcessForThread(args.threadId);
      this.deps.store.assertCanStartTurn(args.threadId);

      const prepared = await this.prepareTurnDispatch({
        buildCommand: ({ execCtx, providerThreadId }) => ({
          clientRequestId: args.clientRequestId,
          input: args.input,
          options: execCtx,
          providerThreadId,
          threadId: args.threadId,
          type: "turn/start",
        }),
        contributedEnv: args.contributedEnv,
        execOpts: args.options,
        instructions: args.instructions,
        providerId,
        threadId: args.threadId,
      });

      // Second synchronous check right before recording pending start (no await between).
      this.deps.store.assertCanStartTurn(args.threadId);

      const extendedWaitCapMs = resolveExtendedStartWaitCapMs(
        providerId,
        prepared.proc.adapter.stopsUnopenedTurns,
      );
      const usesExtendedWait = extendedWaitCapMs !== undefined;
      const nowMs = Date.now();
      const pendingStart: PendingTurnStartRecord = {
        accepted: false,
        lastReason: "",
        sinceMs: nowMs,
        stopping: false,
        watchdogFired: false,
        ...(usesExtendedWait
          ? {
              warnAtMs:
                nowMs +
                Math.min(
                  extendedWaitCapMs,
                  this.deps.watchdogs.startThresholdMs,
                ),
            }
          : {}),
      };
      this.deps.store.setPendingStart(args.threadId, pendingStart);

      const timeoutMs = usesExtendedWait
        ? this.deps.watchdogs.startStopAfterMs + 30_000
        : slowProviderRpcTimeoutMs(providerId, this.deps.configuredTimeoutMs);

      try {
        await this.deps.transport.sendCommand({
          message: prepared.commandPlan,
          proc: prepared.proc,
          recovery: {
            providerId,
            providerThreadId: prepared.providerThreadId,
            threadId: args.threadId,
          },
          resultSchema: ignoredJsonRpcResultSchema,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        pendingStart.accepted = true;

        if (usesExtendedWait && pendingStart.stopping) {
          const copy = getTurnStartFailureMessages(providerId);
          throw createTurnStartFailedError(copy.lateAckAfterDeadline);
        }
        if (
          usesExtendedWait &&
          this.deps.store.getConfig(args.threadId) !== prepared.recordedConfig
        ) {
          return;
        }
        this.deps.envSync.commitTurnEnvironment({
          contributedEnv: prepared.contributedEnv,
          currentConfig: prepared.currentConfig,
          execOpts: args.options,
          // The bridge may have moved the thread to a new session during the turn (#568).
          providerThreadId:
            this.deps.store.identity.getProviderThreadId(args.threadId) ??
            prepared.providerThreadId,
          resolved: prepared.resolvedEnv,
          threadId: args.threadId,
        });
      } catch (error) {
        if (this.deps.store.deletePendingStart(args.threadId, pendingStart)) {
          this.deps.store.markIdleIfHosted(args.threadId);
        }
        // The start watchdog stopped Pi after the prompt went out. Report a
        // failed start, never "stopped before send", which requeues it.
        if (
          usesExtendedWait &&
          pendingStart.stopping &&
          !isTurnStartFailedError(error)
        ) {
          const copy = getTurnStartFailureMessages(providerId);
          throw createTurnStartFailedError(copy.stopRejectedAfterDeadline);
        }
        throw error;
      }
    });
  }

  steerTurn(args: SteerTurnArgs): Promise<SteerTurnResult> {
    return this.deps.runThreadOperation(args.threadId, async () => {
      const providerId = this.deps.store.identity.resolveProviderForThread(
        args.threadId,
      );
      const currentProc = this.deps.transport.requireProcessForThread(
        args.threadId,
      );
      assertProviderSupportsExecutionOptions({
        adapter: currentProc.adapter,
        options: args.options,
        providerId,
      });

      const activeTurnId = this.deps.store.turnState.getActiveTurnId(
        args.threadId,
      );
      if (activeTurnId !== args.expectedTurnId) {
        this.deps.options.onStderr?.(
          `Ignoring stale steer for thread "${args.threadId}" on turn "${args.expectedTurnId}"; active turn is ${activeTurnId ?? "none"}.`,
        );
        return { activeTurnId, status: "stale" };
      }

      const prepared = await this.prepareTurnDispatch({
        buildCommand: ({ execCtx, providerThreadId }) => ({
          clientRequestId: args.clientRequestId,
          expectedTurnId: args.expectedTurnId,
          input: args.input,
          options: execCtx,
          providerThreadId,
          threadId: args.threadId,
          type: "turn/steer",
          ...(args.interrupt ? { interrupt: true } : {}),
        }),
        contributedEnv: args.contributedEnv,
        execOpts: args.options,
        instructions: args.instructions,
        providerId,
        threadId: args.threadId,
      });

      const steerTimeoutMs = resolveSteerRpcTimeoutMs(
        providerId,
        this.deps.configuredTimeoutMs,
      );

      try {
        await this.deps.transport.sendCommand({
          message: prepared.commandPlan,
          proc: prepared.proc,
          recovery: {
            providerId,
            providerThreadId: prepared.providerThreadId,
            threadId: args.threadId,
          },
          resultSchema: ignoredJsonRpcResultSchema,
          ...(steerTimeoutMs !== undefined
            ? { timeoutMs: steerTimeoutMs }
            : {}),
        });
        this.deps.envSync.commitTurnEnvironment({
          contributedEnv: prepared.contributedEnv,
          currentConfig: prepared.currentConfig,
          execOpts: args.options,
          // The bridge may have moved the thread to a new session during the turn (#568).
          providerThreadId:
            this.deps.store.identity.getProviderThreadId(args.threadId) ??
            prepared.providerThreadId,
          resolved: prepared.resolvedEnv,
          threadId: args.threadId,
        });
        return { status: "steered" };
      } catch (error) {
        if (
          error instanceof JsonRpcResponseError &&
          (error.recovery?.kind === "staleTurn" ||
            error.code === BRIDGE_JSON_RPC_ERRORS.NO_ACTIVE_TURN)
        ) {
          this.deps.options.onStderr?.(
            `Dropping stale steer for thread "${args.threadId}": ${error.recovery?.message ?? error.message}`,
            args.threadId,
          );
          // A provider can start its next turn before the old steer's reply.
          const currentActive = this.deps.store.clearStaleTurn(
            args.threadId,
            args.expectedTurnId,
          );
          return { activeTurnId: currentActive, status: "stale" };
        }
        throw error;
      }
    });
  }

  private async prepareTurnDispatch(params: {
    buildCommand: (args: {
      execCtx: ProviderExecutionContext;
      providerThreadId: string;
    }) => Extract<AdapterCommand, { type: "turn/start" | "turn/steer" }>;
    contributedEnv: readonly AgentRuntimeContributedEnvEntry[] | undefined;
    execOpts: AgentRuntimeExecutionOptions;
    instructions: string | undefined;
    providerId: string;
    threadId: string;
  }): Promise<PreparedTurnDispatch> {
    await this.deps.restarts.restartIfRecommended({
      instructions: params.instructions,
      options: params.execOpts,
      threadId: params.threadId,
    });
    const proc = this.deps.transport.requireProcessForThread(params.threadId);
    assertProviderSupportsExecutionOptions({
      adapter: proc.adapter,
      options: params.execOpts,
      providerId: params.providerId,
    });

    const currentConfig = this.deps.store.getConfig(params.threadId);
    if (!currentConfig) {
      throw new Error(`No runtime configuration for thread ${params.threadId}`);
    }

    const contributedEnv =
      params.contributedEnv ?? currentConfig.contributedEnv;
    const { execCtx, resolvedEnv } = this.deps.envSync.resolveExecutionContext({
      contributedEnv,
      environmentId: currentConfig.environmentId,
      execOpts: params.execOpts,
      instructions: params.instructions,
      projectId: currentConfig.projectId,
      threadId: params.threadId,
    });
    this.deps.store.updateExecutionOptions(params.threadId, params.execOpts);
    const recordedConfig =
      this.deps.store.getConfig(params.threadId) ?? currentConfig;

    const providerThreadId = this.deps.store.requireProviderThreadId(
      params.threadId,
    );
    const adapterCommand = params.buildCommand({ execCtx, providerThreadId });
    const commandPlan = requireRequestCommandPlan(
      params.providerId,
      adapterCommand.type,
      proc.adapter.buildCommandPlan(adapterCommand),
    );

    return {
      commandPlan,
      contributedEnv,
      currentConfig,
      proc,
      providerId: params.providerId,
      providerThreadId,
      recordedConfig,
      resolvedEnv,
    };
  }
}
