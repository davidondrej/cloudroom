import { toProviderExternalThreadName } from "@cloudroom/domain";
import {
  ignoredJsonRpcResultSchema,
  sendJsonRpc,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import { z } from "zod";
import type { AdapterCommand } from "../provider-adapter.js";
import type { RuntimeProviderProcessManager } from "../runtime-provider-process.js";
import type {
  AgentRuntime,
  AgentRuntimeBridgeLaunch,
  RenameThreadArgs,
  SetThreadGoalArgs,
} from "../types.js";
import {
  THREAD_GOAL_CLEAR_EVENT_TIMEOUT_MS,
  THREAD_STOP_REQUESTED_METHOD,
  requireRequestCommandPlan,
  resolveProviderProcessKey,
} from "./provider-policy.js";
import type { RuntimeCommandTransport } from "./request-recovery.js";
import type { RuntimeThreadStore } from "./thread-store.js";

const goalClearResultSchema = z.object({ cleared: z.boolean() }).strict();

interface ThreadCommandsDeps {
  processes: RuntimeProviderProcessManager;
  runThreadOperation: <TResult>(
    threadId: string,
    work: () => Promise<TResult>,
  ) => Promise<TResult>;
  store: RuntimeThreadStore;
  transport: RuntimeCommandTransport;
}

export class RuntimeThreadCommands {
  constructor(private readonly deps: ThreadCommandsDeps) {}

  clearThreadGoal(threadId: string): Promise<{ cleared: boolean }> {
    return this.deps.runThreadOperation(threadId, async () => {
      const { commandPlan, proc } = this.prepareBoundCommand(
        threadId,
        (providerThreadId) => ({
          providerThreadId,
          threadId,
          type: "thread/goal/clear",
        }),
      );
      const revisionBefore =
        this.deps.store.goalState.getClearRevision(threadId);
      const result = await this.deps.transport.sendCommand({
        message: commandPlan,
        proc,
        resultSchema: goalClearResultSchema,
      });
      if (
        !result.cleared &&
        this.deps.store.goalState.getClearRevision(threadId) > revisionBefore
      ) {
        return { cleared: true };
      }
      const confirmed = await this.deps.store.goalState.waitForGoalClear({
        afterRevision: revisionBefore,
        threadId,
        timeoutMs: THREAD_GOAL_CLEAR_EVENT_TIMEOUT_MS,
      });
      return { cleared: confirmed };
    });
  }

  setThreadGoal(args: SetThreadGoalArgs): Promise<void> {
    return this.deps.runThreadOperation(args.threadId, async () => {
      const { commandPlan, proc } = this.prepareBoundCommand(
        args.threadId,
        (providerThreadId) => ({
          providerThreadId,
          threadId: args.threadId,
          type: "thread/goal/set",
          ...(args.status ? { status: args.status } : {}),
          ...(args.objective ? { objective: args.objective } : {}),
        }),
      );
      await this.deps.transport.sendCommand({
        message: commandPlan,
        proc,
        resultSchema: z.unknown(),
      });
    });
  }

  renameThread(args: RenameThreadArgs): Promise<void> {
    return this.deps.runThreadOperation(args.threadId, async () => {
      const { commandPlan, proc, providerId, providerThreadId } =
        this.prepareBoundCommand(
          args.threadId,
          (pidThreadId) => ({
            providerThreadId: pidThreadId,
            threadId: args.threadId,
            title: toProviderExternalThreadName(args.title),
            type: "thread/name/set",
          }),
          (adapter, providerId) => {
            if (!adapter.capabilities.supportsThreadRename) {
              throw new Error(
                `Provider "${providerId}" does not support thread rename.`,
              );
            }
          },
        );
      await this.deps.transport.sendCommand({
        message: commandPlan,
        proc,
        recovery: {
          providerId,
          providerThreadId,
          threadId: args.threadId,
        },
        resultSchema: ignoredJsonRpcResultSchema,
      });
    });
  }

  archiveThread(
    args: Parameters<AgentRuntime["archiveThread"]>[0],
  ): Promise<void> {
    return this.deps.runThreadOperation(args.threadId, () =>
      this.executeArchiveTransition({
        ...args,
        commandType: "thread/archive",
      }),
    );
  }

  unarchiveThread(
    args: Parameters<AgentRuntime["unarchiveThread"]>[0],
  ): Promise<void> {
    return this.deps.runThreadOperation(args.threadId, () =>
      this.executeArchiveTransition({
        ...args,
        commandType: "thread/unarchive",
      }),
    );
  }

  async executeArchiveTransition(params: {
    bridgeLaunch?: AgentRuntimeBridgeLaunch;
    commandType: "thread/archive" | "thread/unarchive";
    providerId: string;
    providerThreadId: string;
    threadId: string;
  }): Promise<void> {
    const { commandType, providerId, providerThreadId, threadId } = params;
    const threadConfig = this.deps.store.getConfig(threadId);
    const bridgeLaunch = params.bridgeLaunch ?? threadConfig?.bridgeLaunch;
    if (!bridgeLaunch) {
      throw new Error(
        `Cannot ${commandType} thread "${threadId}" on "${providerId}": the thread has no live session and the request carried no bridge launch`,
      );
    }
    const processKey =
      threadConfig?.processKey ??
      resolveProviderProcessKey(providerId, bridgeLaunch);
    await this.deps.processes.ensureProvider({
      bridgeLaunch,
      processKey,
      providerId,
    });
    const proc = this.deps.processes.requireProviderProcess({
      processKey,
      providerId,
    });
    if (!proc.adapter.capabilities.supportsThreadArchive) {
      throw new Error(
        `Provider "${providerId}" does not support thread archive.`,
      );
    }

    const command: AdapterCommand = {
      providerThreadId,
      threadId,
      type: commandType,
    };
    const plan = requireRequestCommandPlan(
      providerId,
      command.type,
      proc.adapter.buildCommandPlan(command),
    );
    await this.deps.transport.sendCommand({
      message: plan,
      proc,
      resultSchema: ignoredJsonRpcResultSchema,
    });
    if (commandType === "thread/archive") {
      this.deps.store.teardownThread(threadId, {
        providerState: proc.identity,
      });
    }
    await this.deps.transport.releaseIdleProcess(proc);
  }

  notifyStopRequested(threadId: string, stop?: boolean): void {
    let proc: ReturnType<RuntimeCommandTransport["requireProcessForThread"]>;
    try {
      proc = this.deps.transport.requireProcessForThread(threadId);
    } catch {
      return;
    }
    sendJsonRpc(proc.child, {
      jsonrpc: "2.0",
      method: THREAD_STOP_REQUESTED_METHOD,
      params: { threadId, ...(stop ? { stop: true } : {}) },
    });
  }

  private prepareBoundCommand(
    threadId: string,
    buildCommand: (providerThreadId: string) => AdapterCommand,
    checkCapabilities?: (
      adapter: ReturnType<
        RuntimeCommandTransport["requireProcessForThread"]
      >["adapter"],
      providerId: string,
    ) => void,
  ) {
    const providerId =
      this.deps.store.identity.resolveProviderForThread(threadId);
    const proc = this.deps.transport.requireProcessForThread(threadId);
    checkCapabilities?.(proc.adapter, providerId);
    const providerThreadId = this.deps.store.requireProviderThreadId(threadId);
    const command = buildCommand(providerThreadId);
    const commandPlan = requireRequestCommandPlan(
      providerId,
      command.type,
      proc.adapter.buildCommandPlan(command),
    );
    return { commandPlan, proc, providerId, providerThreadId };
  }
}
