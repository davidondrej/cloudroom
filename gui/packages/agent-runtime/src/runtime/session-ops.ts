import { threadIdentityResultSchema } from "@cloudroom/provider-bridge-protocol";
import { z } from "zod";
import { assertProviderSupportsExecutionOptions } from "../execution-options.js";
import type {
  AdapterCommand,
  ProviderExecutionContext,
} from "../provider-adapter.js";
import type {
  RuntimeProviderProcess,
  RuntimeProviderProcessManager,
} from "../runtime-provider-process.js";
import type {
  AgentRuntimeBridgeLaunch,
  AgentRuntimeContributedEnvEntry,
  AgentRuntimeExecutionOptions,
  AgentRuntimeOptions,
  EnsureProviderArgs,
  ReapIdleProviderSessionsArgs,
  ReapIdleProviderSessionsResult,
  ReapedIdleProviderSession,
  ResumeThreadArgs,
  ResumeThreadResult,
  RunTurnArgs,
  StartThreadArgs,
  StartThreadResult,
  StopThreadArgs,
  StopThreadResult,
} from "../types.js";
import type {
  ResolvedRuntimeEnvironment,
  RuntimeEnvironmentSync,
} from "./environment-sync.js";
import {
  requireRequestCommandPlan,
  resolveProviderProcessKey,
  resolveResumeRpcTimeoutMs,
} from "./provider-policy.js";
import type {
  RequestRecoveryContext,
  RuntimeCommandTransport,
} from "./request-recovery.js";
import type {
  RuntimeThreadStore,
  ThreadRuntimeConfig,
} from "./thread-store.js";

const stopResultSchema = z
  .object({
    providerCheckpointId: z.string().min(1).nullable().optional(),
    sessionKept: z.boolean().optional(),
  })
  .passthrough();

interface SessionOpsDeps {
  configuredTimeoutMs: number | undefined;
  ensureProvider: (args: EnsureProviderArgs) => Promise<void>;
  envSync: RuntimeEnvironmentSync;
  options: AgentRuntimeOptions;
  processes: RuntimeProviderProcessManager;
  runThreadOperation: <TResult>(
    threadId: string,
    work: () => Promise<TResult>,
  ) => Promise<TResult>;
  runTurn: (args: RunTurnArgs) => Promise<void>;
  store: RuntimeThreadStore;
  threadCreationTimeoutMs: number;
  transport: RuntimeCommandTransport;
}

interface CommonSessionOpenInput {
  bridgeLaunch: AgentRuntimeBridgeLaunch;
  contributedEnv: readonly AgentRuntimeContributedEnvEntry[];
  disallowedTools?: readonly string[];
  dynamicTools?: StartThreadArgs["dynamicTools"];
  environmentId: string;
  instructionMode: NonNullable<StartThreadArgs["instructionMode"]>;
  instructions?: string;
  options: AgentRuntimeExecutionOptions;
  projectId?: string;
  providerId: string;
  threadId: string;
}

interface OpenSessionPlan {
  command: Extract<
    AdapterCommand,
    { type: "thread/fork" | "thread/resume" | "thread/start" }
  >;
  noopProviderThreadId?: string;
  recovery?: RequestRecoveryContext;
  timeoutMs: number | undefined;
}

interface ReapCandidate {
  idleSinceMs: number;
  providerThreadId: string;
  runtimeConfig: ThreadRuntimeConfig;
  threadId: string;
}

export class RuntimeSessionOps {
  constructor(private readonly deps: SessionOpsDeps) {}

  startThread(args: StartThreadArgs): Promise<StartThreadResult> {
    const {
      clientRequestId,
      contributedEnv = [],
      fork,
      input,
      instructionMode = "append",
      replacesProviderThreadId,
    } = args;

    return this.deps.runThreadOperation(args.threadId, async () => {
      // A start replaces the thread's session, which ends a live turn's
      // agent, so a competing start is refused before it touches it (#1584).
      this.deps.store.assertCanStartTurn(args.threadId);

      const { providerThreadId } = await this.openSession(
        {
          bridgeLaunch: args.bridgeLaunch,
          contributedEnv,
          disallowedTools: args.disallowedTools,
          dynamicTools: args.dynamicTools,
          environmentId: args.environmentId,
          instructionMode,
          instructions: args.instructions,
          options: args.options,
          projectId: args.projectId,
          providerId: args.providerId,
          threadId: args.threadId,
        },
        (execCtx) => {
          const command: OpenSessionPlan["command"] = fork
            ? {
                cwd: this.deps.options.workspacePath,
                disallowedTools: args.disallowedTools,
                dynamicTools: args.dynamicTools,
                instructionMode,
                options: execCtx,
                sourceProviderThreadId: fork.sourceProviderThreadId,
                threadId: args.threadId,
                type: "thread/fork",
                ...(fork.sourceProviderCheckpointId !== undefined
                  ? {
                      sourceProviderCheckpointId:
                        fork.sourceProviderCheckpointId,
                    }
                  : {}),
                ...(replacesProviderThreadId !== undefined
                  ? { replacesProviderThreadId }
                  : {}),
              }
            : {
                cwd: this.deps.options.workspacePath,
                disallowedTools: args.disallowedTools,
                dynamicTools: args.dynamicTools,
                instructionMode,
                options: execCtx,
                threadId: args.threadId,
                type: "thread/start",
                ...(replacesProviderThreadId !== undefined
                  ? { replacesProviderThreadId }
                  : {}),
              };
          return {
            command,
            timeoutMs: this.deps.threadCreationTimeoutMs,
            ...(fork
              ? {
                  recovery: {
                    providerId: args.providerId,
                    providerThreadId: fork.sourceProviderThreadId,
                    threadId: args.threadId,
                  },
                }
              : {}),
          };
        },
      );

      if (input && input.length > 0) {
        if (clientRequestId === undefined) {
          throw new Error(
            `Thread start with input requires a client request id for ${args.threadId}`,
          );
        }
        await this.deps.runTurn({
          clientRequestId,
          contributedEnv,
          input,
          instructions: args.instructions,
          options: args.options,
          threadId: args.threadId,
        });
      }

      this.deps.store.markIdleIfHosted(args.threadId);
      // The first turn may have moved the thread to a new session (#568).
      return {
        providerThreadId:
          this.deps.store.identity.getProviderThreadId(args.threadId) ??
          providerThreadId,
      };
    });
  }

  resumeThread(args: ResumeThreadArgs): Promise<ResumeThreadResult> {
    const { contributedEnv = [], instructionMode = "append" } = args;

    return this.deps.runThreadOperation(args.threadId, async () => {
      const outcome = await this.openSession(
        {
          bridgeLaunch: args.bridgeLaunch,
          contributedEnv,
          disallowedTools: args.disallowedTools,
          dynamicTools: args.dynamicTools,
          environmentId: args.environmentId,
          instructionMode,
          instructions: args.instructions,
          options: args.options,
          projectId: args.projectId,
          providerId: args.providerId,
          threadId: args.threadId,
        },
        (execCtx, proc) => {
          if (args.providerThreadId) {
            this.deps.store.identity.recordProviderThreadIdentity({
              providerState: proc.identity,
              providerThreadId: args.providerThreadId,
              threadId: args.threadId,
            });
          }
          const targetProviderThreadId =
            args.providerThreadId ??
            this.deps.store.requireProviderThreadId(args.threadId);
          return {
            command: {
              cwd: this.deps.options.workspacePath,
              disallowedTools: args.disallowedTools,
              dynamicTools: args.dynamicTools,
              instructionMode,
              options: execCtx,
              providerThreadId: targetProviderThreadId,
              threadId: args.threadId,
              type: "thread/resume",
            },
            noopProviderThreadId: targetProviderThreadId,
            recovery: {
              providerId: args.providerId,
              providerThreadId: targetProviderThreadId,
              threadId: args.threadId,
            },
            timeoutMs: resolveResumeRpcTimeoutMs(
              args.providerId,
              this.deps.threadCreationTimeoutMs,
              this.deps.configuredTimeoutMs,
            ),
          };
        },
      );

      if (!outcome.wasNoop) {
        this.deps.store.markIdleIfHosted(args.threadId);
      }
      return { providerThreadId: outcome.providerThreadId };
    });
  }

  stopThread(args: StopThreadArgs): Promise<StopThreadResult> {
    this.deps.store.cancelThreadToolCalls(args.threadId);
    return this.deps.runThreadOperation(args.threadId, async () => {
      const pid = this.deps.store.identity.resolveProviderForThread(
        args.threadId,
      );
      const proc = this.deps.transport.requireProcessForThread(args.threadId);
      const providerThreadId = this.deps.store.requireProviderThreadId(
        args.threadId,
      );
      const activeTurnId = this.deps.store.turnState.getActiveTurnId(
        args.threadId,
      );
      const plan = proc.adapter.buildCommandPlan({
        activeTurnId,
        providerThreadId,
        threadId: args.threadId,
        type: "thread/stop",
        ...(args.keepSession ? { keepSession: true } : {}),
      });

      if (plan.kind === "noop") {
        if (activeTurnId) {
          throw new Error(
            `Adapter "${pid}" returned no provider request for thread/stop with active turn: ${plan.reason}`,
          );
        }
        this.deps.store.teardownThread(args.threadId, {
          providerState: proc.identity,
        });
        await this.deps.transport.releaseIdleProcess(proc);
        return { providerCheckpointId: null };
      }

      const result = await this.deps.transport.sendCommand({
        message: plan,
        proc,
        resultSchema: stopResultSchema,
      });

      // The provider stays up for the thread's next turn; the idle reaper ends it later.
      if (result.sessionKept === true) {
        this.deps.store.onSessionKeptStop(args.threadId);
        return { providerCheckpointId: result.providerCheckpointId ?? null };
      }

      this.deps.store.teardownThread(args.threadId, {
        providerState: proc.identity,
      });
      await this.deps.transport.releaseIdleProcess(proc);
      return { providerCheckpointId: result.providerCheckpointId ?? null };
    });
  }

  async reapIdleProviderSessions(
    args: ReapIdleProviderSessionsArgs,
  ): Promise<ReapIdleProviderSessionsResult> {
    const targetIds = args.threadId
      ? [args.threadId]
      : this.deps.store.getConfiguredThreadIds();

    const outcomes = await Promise.allSettled(
      targetIds.map((threadId) => {
        const attempt = () => this.reapOneSession(threadId, args);
        return args.runThreadExclusive
          ? args.runThreadExclusive(threadId, attempt)
          : attempt();
      }),
    );
    return {
      reapedSessions: outcomes.flatMap((outcome) =>
        outcome.status === "fulfilled" && outcome.value ? [outcome.value] : [],
      ),
    };
  }

  private async openSession(
    input: CommonSessionOpenInput,
    buildPlan: (
      execCtx: ProviderExecutionContext,
      proc: RuntimeProviderProcess,
    ) => OpenSessionPlan,
  ): Promise<{ providerThreadId: string; wasNoop: boolean }> {
    const processKey = resolveProviderProcessKey(
      input.providerId,
      input.bridgeLaunch,
    );
    await this.deps.ensureProvider({
      bridgeLaunch: input.bridgeLaunch,
      providerId: input.providerId,
    });
    const proc = this.deps.processes.requireProviderProcess({
      processKey,
      providerId: input.providerId,
    });
    assertProviderSupportsExecutionOptions({
      adapter: proc.adapter,
      options: input.options,
      providerId: input.providerId,
    });
    await this.deps.transport.releaseThreadFromOtherProcess(
      input.threadId,
      processKey,
    );

    const { execCtx, resolvedEnv } = this.deps.envSync.resolveExecutionContext({
      contributedEnv: input.contributedEnv,
      environmentId: input.environmentId,
      execOpts: input.options,
      instructions: input.instructions,
      projectId: input.projectId,
      threadId: input.threadId,
    });
    this.deps.store.identity.registerThreadProvider({
      providerId: input.providerId,
      providerState: proc.identity,
      threadId: input.threadId,
    });
    this.deps.store.setConfig(input.threadId, {
      bridgeLaunch: input.bridgeLaunch,
      contributedEnv: input.contributedEnv,
      disallowedTools: input.disallowedTools,
      dynamicTools: input.dynamicTools,
      envVars: resolvedEnv.envVars,
      environmentId: input.environmentId,
      instructionMode: input.instructionMode,
      instructions: input.instructions,
      options: input.options,
      processKey,
      projectId: input.projectId,
      providerId: input.providerId,
      sessionRestorable: false,
    });

    const openPlan = buildPlan(execCtx, proc);
    return this.dispatchOpenSessionPlan(proc, input, openPlan, resolvedEnv);
  }

  private async dispatchOpenSessionPlan(
    proc: RuntimeProviderProcess,
    input: CommonSessionOpenInput,
    openPlan: OpenSessionPlan,
    resolvedEnv: ResolvedRuntimeEnvironment,
  ): Promise<{ providerThreadId: string; wasNoop: boolean }> {
    let providerThreadId: string;
    let wasNoop = false;
    try {
      const plan = proc.adapter.buildCommandPlan(openPlan.command);
      if (plan.kind === "noop" && openPlan.noopProviderThreadId !== undefined) {
        providerThreadId = openPlan.noopProviderThreadId;
        wasNoop = true;
      } else {
        const commandPlan = requireRequestCommandPlan(
          input.providerId,
          openPlan.command.type,
          plan,
        );
        providerThreadId = await this.executeOpenSessionRpc({
          commandPlan,
          input,
          openPlan,
          proc,
        });
      }
      this.deps.envSync.emitResolved({
        providerId: input.providerId,
        providerThreadId,
        resolved: resolvedEnv,
        threadId: input.threadId,
      });
      return { providerThreadId, wasNoop };
    } catch (error) {
      if (!wasNoop) {
        await this.deps.transport.abandonFailedConstruction(
          proc,
          input.threadId,
        );
      }
      throw error;
    }
  }

  private async executeOpenSessionRpc(params: {
    commandPlan: ReturnType<typeof requireRequestCommandPlan>;
    input: CommonSessionOpenInput;
    openPlan: OpenSessionPlan;
    proc: RuntimeProviderProcess;
  }): Promise<string> {
    const { commandPlan, input, openPlan, proc } = params;
    const result = await this.deps.transport.sendCommand({
      message: commandPlan,
      proc,
      resultSchema: threadIdentityResultSchema,
      ...(openPlan.timeoutMs !== undefined
        ? { timeoutMs: openPlan.timeoutMs }
        : {}),
      ...(openPlan.recovery !== undefined
        ? { recovery: openPlan.recovery }
        : {}),
    });
    this.deps.store.identity.recordProviderThreadIdentity({
      providerState: proc.identity,
      providerThreadId: result.providerThreadId,
      threadId: input.threadId,
    });
    this.deps.store.updateSessionRestorable(
      input.threadId,
      result.sessionRestorable,
    );
    return result.providerThreadId;
  }

  private findReapCandidate(
    threadId: string,
    idleForMs: number,
    nowMs: number,
  ): ReapCandidate | null {
    const { store } = this.deps;
    if (
      store.hasInFlightOperation(threadId) ||
      store.hasPendingStart(threadId) ||
      store.turnState.getActiveTurnId(threadId) !== null
    ) {
      return null;
    }
    const runtimeConfig = store.getConfig(threadId);
    if (!runtimeConfig?.sessionRestorable) return null;

    const providerThreadId = store.identity.getProviderThreadId(threadId);
    if (!providerThreadId) return null;

    const idleSinceMs = store.getIdleSinceMs(threadId);
    if (idleSinceMs === undefined) return null;

    // A zero age frees the session now, even if a job just restarted its idle clock.
    if (idleForMs > 0 && nowMs - idleSinceMs < idleForMs) {
      return null;
    }
    return { idleSinceMs, providerThreadId, runtimeConfig, threadId };
  }

  private async reapOneSession(
    threadId: string,
    args: ReapIdleProviderSessionsArgs,
  ): Promise<ReapedIdleProviderSession | null> {
    const candidate = this.findReapCandidate(
      threadId,
      args.idleForMs,
      args.nowMs,
    );
    if (!candidate) return null;

    try {
      this.deps.processes.requireProviderProcess({
        processKey: candidate.runtimeConfig.processKey,
        providerId: candidate.runtimeConfig.providerId,
      });
    } catch {
      return null;
    }

    if (
      args.endBackgroundWork !== true &&
      (this.deps.store.backgroundWork.hasOpenThreadWork(candidate.threadId) ||
        args.keepsSession?.(candidate.threadId) === true)
    ) {
      return null;
    }

    try {
      await this.stopThread({ threadId: candidate.threadId });
    } catch (error) {
      this.deps.options.onStderr?.(
        `Provider session release failed for ${candidate.threadId}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }

    return {
      idleForMs: Math.max(0, args.nowMs - candidate.idleSinceMs),
      providerId: candidate.runtimeConfig.providerId,
      providerThreadId: candidate.providerThreadId,
      threadId: candidate.threadId,
    };
  }
}
