import { performance } from "node:perf_hooks";
import {
  hostDaemonEnvironmentLaneForCommand,
  hostDaemonOnlineRpcResponseMessageSchema,
  isHostDaemonCommand,
  parseHostDaemonCommandResultForCommand,
  parseHostDaemonOnlineRpcResultForCommand,
  shouldFlushEventsBeforeReportingCommandResult,
  type HostDaemonCommand,
  type HostDaemonCommandEnvironmentLane,
  type HostDaemonCommandResultForCommand,
  type HostDaemonOnlineRpcCommand,
  type HostDaemonOnlineRpcRequestMessage,
  type HostDaemonOnlineRpcResponseMessage,
  type HostDaemonOnlineRpcResultForCommand,
  type HostDaemonRpcCommand,
  type HostDaemonRpcResultForCommand,
} from "@cloudroom/host-daemon-contract";
import { roundDurationMs } from "@cloudroom/process-utils";
import {
  dispatchCommand,
  dispatchOnlineRpcCommand,
  getErrorCode,
  type CommandDispatchOptions,
} from "./command-dispatch.js";
import { isExpectedOnlineRpcFailureError } from "./command-dispatch-support.js";
import type { HostDaemonLogger } from "./logger.js";
import type { PluginHostManager } from "./plugin-host-manager.js";
import type { RuntimeManager } from "./runtime-manager.js";
import { runInSerialLane } from "./serial-lane.js";

const SLOW_RPC_LOG_THRESHOLD_MS = 1_000;

const THREAD_END_COMMANDS = new Set<HostDaemonCommand["type"]>([
  "thread.stop",
  "thread.archive",
  "thread.storage.delete",
]);

const THREAD_TURN_LANE_COMMANDS = new Set<HostDaemonCommand["type"]>([
  "thread.start",
  "turn.submit",
  "thread.goal.set",
  "thread.goal.clear",
  "thread.rewind.prepare",
  "thread.processes.stop",
]);

const THREAD_EXECUTION_LANE_COMMANDS = new Set<HostDaemonCommand["type"]>([
  "thread.start",
  "turn.submit",
  "thread.archive",
  "interactive.resolve",
  "thread.stop",
  "thread.storage.delete",
  "thread.plan.cancel",
  "thread.goal.clear",
  "thread.goal.set",
]);

interface ReadWriteQueue {
  tail: Promise<void>;
  writeTail: Promise<void>;
}

export interface CommandRouterOptions {
  readonly emitEnvironmentHookProgress?: CommandDispatchOptions["emitEnvironmentHookProgress"];
  readonly desktopBrowserBroker?: CommandDispatchOptions["desktopBrowserBroker"];
  readonly dataDir: CommandDispatchOptions["dataDir"];
  readonly fetchProjectAttachment: CommandDispatchOptions["fetchProjectAttachment"];
  readonly getSessionSignal?: () => AbortSignal;
  readonly fetchSkillTree?: CommandDispatchOptions["fetchSkillTree"];
  readonly fetchPluginHostArtifact?: CommandDispatchOptions["fetchPluginHostArtifact"];
  readonly runtimeManager: RuntimeManager;
  readonly eventSink: CommandDispatchOptions["eventSink"];
  readonly listModels: CommandDispatchOptions["listModels"];
  readonly providerHealth: CommandDispatchOptions["providerHealth"];
  readonly providerUsage: CommandDispatchOptions["providerUsage"];
  readonly providerInstallationStatus: CommandDispatchOptions["providerInstallationStatus"];
  readonly providerInstallationRun: CommandDispatchOptions["providerInstallationRun"];
  readonly refreshShellEnv: CommandDispatchOptions["refreshShellEnv"];
  readonly resolveInteractiveRequest?: CommandDispatchOptions["resolveInteractiveRequest"];
  readonly pluginHostManager?: PluginHostManager;
  readonly ensureConnectTunnelIdentity?: CommandDispatchOptions["ensureConnectTunnelIdentity"];
  readonly terminals?: CommandDispatchOptions["terminals"];
  readonly threadStorageRootPath: string;
  readonly logger: Pick<HostDaemonLogger, "debug" | "warn">;
}

export class CommandRouter {
  private readonly envQueues = new Map<string, ReadWriteQueue>();
  private readonly threadLanes = new Map<string, Promise<void>>();
  private readonly turnLanes = new Map<string, Promise<void>>();
  private readonly unarchiveBarriers = new Map<string, Promise<void>>();
  private readonly activeInterruptingStops = new Map<string, number>();
  /** Stops, archives and deletes received so far, per thread (#3282). */
  private readonly threadEndCounters = new Map<string, number>();
  /**
   * Abort controllers for in-flight `environment.attach` commands: cancels run
   * outside the environment lane an attach may still wait in, so it aborts them on arrival (#2171).
   */
  private readonly activeAttachControllers = new Map<
    string,
    Set<AbortController>
  >();

  constructor(private readonly options: CommandRouterOptions) {}

  async handleOnlineRpcRequest(
    message: HostDaemonOnlineRpcRequestMessage,
  ): Promise<HostDaemonOnlineRpcResponseMessage> {
    const startedAt = performance.now();
    try {
      const result = await this.routeAnyCommand(
        message.command,
        this.options.getSessionSignal?.(),
      );
      this.recordRpcTelemetry(
        message.command.type,
        performance.now() - startedAt,
        true,
      );
      return hostDaemonOnlineRpcResponseMessageSchema.parse({
        type: "host-rpc.response",
        requestId: message.requestId,
        commandType: message.command.type,
        ok: true,
        result,
      });
    } catch (thrown) {
      const errorCode = getErrorCode(thrown);
      if (!isExpectedOnlineRpcFailureError(thrown)) {
        this.options.logger.warn(
          { type: message.command.type, err: thrown },
          "online host RPC failed",
        );
      }
      this.recordRpcTelemetry(
        message.command.type,
        performance.now() - startedAt,
        false,
        errorCode,
      );
      return {
        type: "host-rpc.response",
        requestId: message.requestId,
        commandType: message.command.type,
        ok: false,
        errorCode,
        errorMessage: thrown instanceof Error ? thrown.message : String(thrown),
      };
    }
  }

  private routeAnyCommand(
    command: HostDaemonRpcCommand,
    sessionSignal?: AbortSignal,
  ): Promise<HostDaemonRpcResultForCommand> {
    if (isHostDaemonCommand(command)) {
      return this.routeSettledCommand(command, sessionSignal);
    }
    return this.routeOnlineRpc(command);
  }

  private routeOnlineRpc(
    command: HostDaemonOnlineRpcCommand,
  ): Promise<HostDaemonOnlineRpcResultForCommand> {
    if (
      command.type === "plugin.host.call" ||
      command.type === "plugin.host.cancel" ||
      command.type === "plugin.host.dispose"
    ) {
      const manager = this.options.pluginHostManager;
      if (!manager) {
        return Promise.reject(new Error("host plugin runtime is unavailable"));
      }
      if (command.type === "plugin.host.call") {
        return manager.call(command);
      }
      if (command.type === "plugin.host.cancel") {
        return Promise.resolve(manager.cancel(command));
      }
      return manager.dispose(command);
    }

    const envLaneMode = hostDaemonEnvironmentLaneForCommand(command);
    const run = () =>
      dispatchOnlineRpcCommand(command, this.buildDispatchOptions());
    const promise =
      envLaneMode && "environmentId" in command
        ? this.enqueueEnvLane(command.environmentId, envLaneMode, run)
        : run();
    return promise.then((value) =>
      parseHostDaemonOnlineRpcResultForCommand(command, value),
    );
  }

  private notifyBridgesOfPendingStop(
    command: HostDaemonCommand,
    isInterruptingStop: boolean,
  ): void {
    if (
      command.type !== "thread.archive" &&
      command.type !== "thread.storage.delete" &&
      !(command.type === "thread.stop" && isInterruptingStop)
    ) {
      return;
    }
    for (const entry of this.options.runtimeManager.listThreadOwnerEntries(
      command.threadId,
    )) {
      if (
        command.type === "thread.storage.delete" &&
        entry.runtime.getProviderSession(command.threadId)?.providerId !== "pi"
      ) {
        continue;
      }
      // Tell the bridge right away so a resume still retrying gives up instead (#104).
      entry.runtime.notifyThreadStopRequested?.(
        command.threadId,
        isInterruptingStop,
      );
    }
  }

  private trackAttachController(environmentId: string): {
    signal: AbortSignal;
    release: () => void;
  } {
    let set = this.activeAttachControllers.get(environmentId);
    if (!set) {
      set = new Set<AbortController>();
      this.activeAttachControllers.set(environmentId, set);
    }
    const controller = new AbortController();
    set.add(controller);
    const ownerSet = set;
    return {
      signal: controller.signal,
      release: () => {
        ownerSet.delete(controller);
        if (
          ownerSet.size === 0 &&
          this.activeAttachControllers.get(environmentId) === ownerSet
        ) {
          this.activeAttachControllers.delete(environmentId);
        }
      },
    };
  }

  private routeSettledCommand(
    command: HostDaemonCommand,
    sessionSignal?: AbortSignal,
  ): Promise<HostDaemonCommandResultForCommand> {
    const isInterruptingStop =
      command.type === "thread.stop" &&
      (command.intent === "interrupt" || command.immediate === true);

    const endThreadId = "threadId" in command ? command.threadId : "";
    if (THREAD_END_COMMANDS.has(command.type)) {
      this.threadEndCounters.set(
        endThreadId,
        (this.threadEndCounters.get(endThreadId) ?? 0) + 1,
      );
    }
    const endGenAtReceipt = this.threadEndCounters.get(endThreadId) ?? 0;

    this.notifyBridgesOfPendingStop(command, isInterruptingStop);

    if (command.type === "environment.attach.cancel") {
      for (const ctrl of this.activeAttachControllers.get(
        command.environmentId,
      ) ?? []) {
        ctrl.abort();
      }
    }

    const attachHandle =
      command.type === "environment.attach"
        ? this.trackAttachController(command.environmentId)
        : null;
    const envLaneMode = hostDaemonEnvironmentLaneForCommand(command);
    const threadLaneKey = this.threadLaneKeyFor(command);

    const task = this.waitUnarchiveBarrier(command, () =>
      this.enterTurnLane(command, () =>
        this.enterExecutionLanes(
          command,
          envLaneMode,
          threadLaneKey,
          async () => {
            const output = await dispatchCommand(command, {
              ...this.buildDispatchOptions(),
              ...(attachHandle
                ? { attachCancelSignal: attachHandle.signal }
                : {}),
              ...(sessionSignal ? { sessionSignal } : {}),
              isThreadEnded: () =>
                (this.threadEndCounters.get(endThreadId) ?? 0) !==
                endGenAtReceipt,
            });
            if (shouldFlushEventsBeforeReportingCommandResult(command)) {
              await this.options.eventSink.flush();
            }
            return parseHostDaemonCommandResultForCommand(command, output);
          },
        ),
      ),
    );

    if (attachHandle) {
      void task.then(attachHandle.release, attachHandle.release);
    }
    if (command.type === "thread.unarchive") {
      this.recordUnarchiveBarrier(command.threadId, task);
    }
    if (isInterruptingStop) {
      this.trackPendingStop(command.threadId, task);
    }
    return task;
  }

  private trackPendingStop(threadId: string, task: Promise<unknown>): void {
    this.activeInterruptingStops.set(
      threadId,
      (this.activeInterruptingStops.get(threadId) ?? 0) + 1,
    );
    const decrement = (): void => {
      const remaining = (this.activeInterruptingStops.get(threadId) ?? 1) - 1;
      if (remaining > 0) {
        this.activeInterruptingStops.set(threadId, remaining);
      } else {
        this.activeInterruptingStops.delete(threadId);
      }
    };
    void task.then(decrement, decrement);
  }

  private async waitUnarchiveBarrier<TResult>(
    command: HostDaemonCommand,
    work: () => Promise<TResult>,
  ): Promise<TResult> {
    if (command.type === "turn.submit" || command.type === "thread.start") {
      const barrier = this.unarchiveBarriers.get(command.threadId);
      if (barrier) {
        await barrier;
      }
    }
    return work();
  }

  private recordUnarchiveBarrier(
    threadId: string,
    task: Promise<unknown>,
  ): void {
    const barrier = task.then(
      () => undefined,
      () => undefined,
    );
    this.unarchiveBarriers.set(threadId, barrier);
    void barrier.finally(() => {
      if (this.unarchiveBarriers.get(threadId) === barrier) {
        this.unarchiveBarriers.delete(threadId);
      }
    });
  }

  private enterTurnLane<TResult>(
    command: HostDaemonCommand,
    work: () => Promise<TResult>,
  ): Promise<TResult> {
    // Serialize turn starts, submits, goals, rewinds, and archive process cleanup
    // across environments so cleanup never ends new work (#607).
    if (THREAD_TURN_LANE_COMMANDS.has(command.type) && "threadId" in command) {
      return runInSerialLane(this.turnLanes, command.threadId, work);
    }
    return work();
  }

  private enterExecutionLanes<TResult>(
    command: HostDaemonCommand,
    envLaneMode: HostDaemonCommandEnvironmentLane | null,
    threadLaneKey: string | null,
    work: () => Promise<TResult>,
  ): Promise<TResult> {
    const runInThread =
      threadLaneKey === null
        ? work
        : () => runInSerialLane(this.threadLanes, threadLaneKey, work);
    if (!envLaneMode) {
      return runInThread();
    }
    if (!("environmentId" in command) || !command.environmentId) {
      throw new Error(`Command ${command.type} is missing environmentId`);
    }
    return this.enqueueEnvLane(command.environmentId, envLaneMode, runInThread);
  }

  private enqueueEnvLane<TResult>(
    environmentId: string,
    mode: HostDaemonCommandEnvironmentLane,
    work: () => Promise<TResult>,
  ): Promise<TResult> {
    let queue = this.envQueues.get(environmentId);
    if (!queue) {
      const seed = Promise.resolve();
      queue = { tail: seed, writeTail: seed };
      this.envQueues.set(environmentId, queue);
    }

    const cleanupWhenIdle = (expectedTail: Promise<void>): void => {
      void expectedTail.finally(() => {
        if (
          this.envQueues.get(environmentId) === queue &&
          queue.tail === expectedTail
        ) {
          this.envQueues.delete(environmentId);
        }
      });
    };

    if (mode === "read") {
      const result = queue.writeTail.then(work, work);
      const settled = result.then(
        () => undefined,
        () => undefined,
      );
      const combinedTail = Promise.all([
        queue.tail.catch(() => undefined),
        settled,
      ]).then(() => undefined);
      queue.tail = combinedTail;
      cleanupWhenIdle(combinedTail);
      return result;
    }

    const result = queue.tail.then(work, work);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    queue.tail = settled;
    queue.writeTail = settled;
    cleanupWhenIdle(settled);
    return result;
  }

  private threadLaneKeyFor(command: HostDaemonCommand): string | null {
    if (
      THREAD_EXECUTION_LANE_COMMANDS.has(command.type) &&
      "environmentId" in command &&
      "threadId" in command
    ) {
      return `${command.environmentId}\0thread:${command.threadId}`;
    }
    return null;
  }

  private buildDispatchOptions(): CommandDispatchOptions {
    return {
      fetchProjectAttachment: this.options.fetchProjectAttachment,
      fetchSkillTree: this.options.fetchSkillTree,
      fetchPluginHostArtifact: this.options.fetchPluginHostArtifact,
      runtimeManager: this.options.runtimeManager,
      isThreadStopPending: (threadId) =>
        this.activeInterruptingStops.has(threadId),
      desktopBrowserBroker: this.options.desktopBrowserBroker,
      dataDir: this.options.dataDir,
      eventSink: this.options.eventSink,
      listModels: this.options.listModels,
      providerHealth: this.options.providerHealth,
      providerUsage: this.options.providerUsage,
      providerInstallationStatus: this.options.providerInstallationStatus,
      providerInstallationRun: this.options.providerInstallationRun,
      refreshShellEnv: this.options.refreshShellEnv,
      emitEnvironmentHookProgress: this.options.emitEnvironmentHookProgress,
      resolveInteractiveRequest: this.options.resolveInteractiveRequest,
      ensureConnectTunnelIdentity: this.options.ensureConnectTunnelIdentity,
      terminals: this.options.terminals,
      threadStorageRootPath: this.options.threadStorageRootPath,
      logger: this.options.logger,
    };
  }

  private recordRpcTelemetry(
    commandType: HostDaemonRpcCommand["type"],
    durationMs: number,
    ok: boolean,
    errorCode?: string,
  ): void {
    if (ok && durationMs < SLOW_RPC_LOG_THRESHOLD_MS) {
      return;
    }
    this.options.logger.debug?.(
      {
        commandType,
        ...(errorCode ? { errorCode } : {}),
        handlerMs: roundDurationMs(durationMs),
        ok,
      },
      "Online host RPC",
    );
  }
}
