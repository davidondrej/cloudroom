import type {
  HostDaemonCommand,
  HostDaemonOnlineRpcRequestMessage,
  HostDaemonOnlineRpcResponseMessage,
  HostDaemonOnlineRpcResultForCommand,
  HostDaemonOnlineRpcCommand,
  HostDaemonCommandResultForCommand,
  HostDaemonRpcCommand,
  HostDaemonRpcResultForCommand,
  HostDaemonCommandEnvironmentLane,
} from "@cloudroom/host-daemon-contract";
import { performance } from "node:perf_hooks";
import {
  hostDaemonEnvironmentLaneForCommand,
  hostDaemonOnlineRpcResponseMessageSchema,
  isHostDaemonCommand,
  parseHostDaemonCommandResultForCommand,
  parseHostDaemonOnlineRpcResultForCommand,
  shouldFlushEventsBeforeReportingCommandResult,
} from "@cloudroom/host-daemon-contract";
import {
  dispatchCommand,
  dispatchOnlineRpcCommand,
  getErrorCode,
  type CommandDispatchOptions,
} from "./command-dispatch.js";
import { isExpectedOnlineRpcFailureError } from "./command-dispatch-support.js";
import { roundDurationMs } from "@cloudroom/process-utils";
import type { HostDaemonLogger } from "./logger.js";
import { RuntimeManager } from "./runtime-manager.js";
import type { PluginHostManager } from "./plugin-host-manager.js";
import { runInSerialLane } from "./serial-lane.js";

type CommandRouterLogger = Pick<HostDaemonLogger, "debug" | "warn">;

type EnvironmentLaneMode = HostDaemonCommandEnvironmentLane;

interface ReadWriteLaneState {
  tail: Promise<void>;
  writeTail: Promise<void>;
}

interface ReadWriteLaneArgs<T> {
  key: string;
  lanes: Map<string, ReadWriteLaneState>;
  mode: EnvironmentLaneMode;
  work: () => Promise<T>;
}

interface ReadWriteLaneIdleArgs {
  key: string;
  lanes: Map<string, ReadWriteLaneState>;
  state: ReadWriteLaneState;
  tail: Promise<void>;
}

type CommandRouterTask = Promise<HostDaemonCommandResultForCommand>;

export interface CommandRouterOptions {
  emitEnvironmentHookProgress?: CommandDispatchOptions["emitEnvironmentHookProgress"];
  desktopBrowserBroker?: CommandDispatchOptions["desktopBrowserBroker"];
  dataDir: CommandDispatchOptions["dataDir"];
  fetchProjectAttachment: CommandDispatchOptions["fetchProjectAttachment"];
  /** The current session's signal, aborted when that session closes. */
  getSessionSignal?: () => AbortSignal;
  fetchSkillTree?: CommandDispatchOptions["fetchSkillTree"];
  fetchPluginHostArtifact?: CommandDispatchOptions["fetchPluginHostArtifact"];
  runtimeManager: RuntimeManager;
  eventSink: CommandDispatchOptions["eventSink"];
  listModels: CommandDispatchOptions["listModels"];
  providerHealth: CommandDispatchOptions["providerHealth"];
  providerUsage: CommandDispatchOptions["providerUsage"];
  providerInstallationStatus: CommandDispatchOptions["providerInstallationStatus"];
  providerInstallationRun: CommandDispatchOptions["providerInstallationRun"];
  refreshShellEnv: CommandDispatchOptions["refreshShellEnv"];
  resolveInteractiveRequest?: CommandDispatchOptions["resolveInteractiveRequest"];
  pluginHostManager?: PluginHostManager;
  ensureConnectTunnelIdentity?: CommandDispatchOptions["ensureConnectTunnelIdentity"];
  threadStorageRootPath: string;
  logger: CommandRouterLogger;
}

const HOST_COMMAND_LIFECYCLE_LOG_THRESHOLD_MS = 1_000;

function elapsedMs(startedAtMs: number): number {
  return performance.now() - startedAtMs;
}

export class CommandRouter {
  private readonly logger;
  private readonly environmentLanes = new Map<string, ReadWriteLaneState>();
  private readonly threadUnarchiveBarriers = new Map<string, Promise<void>>();
  private readonly threadLaneTails = new Map<string, Promise<void>>();
  private readonly threadTurnLaneTails = new Map<string, Promise<void>>();
  /** Interrupting stops received and not finished yet, per thread. */
  private readonly pendingThreadStops = new Map<string, number>();
  /** Stops, archives and deletes received so far, per thread (#3282). */
  private readonly threadEnds = new Map<string, number>();
  /** Attaches received and not finished, per environment. A cancel skips the
   *  lane an attach may still wait in, so it aborts them on arrival (#2171). */
  private readonly receivedAttaches = new Map<string, Set<AbortController>>();

  constructor(private readonly options: CommandRouterOptions) {
    this.logger = options.logger;
  }

  async handleOnlineRpcRequest(
    message: HostDaemonOnlineRpcRequestMessage,
  ): Promise<HostDaemonOnlineRpcResponseMessage> {
    const handlerStartedAtMs = performance.now();
    try {
      const result = await this.executeHostRpcCommand(
        message.command,
        this.options.getSessionSignal?.(),
      );
      this.logOnlineRpc({
        commandType: message.command.type,
        handlerMs: elapsedMs(handlerStartedAtMs),
        ok: true,
      });
      return hostDaemonOnlineRpcResponseMessageSchema.parse({
        type: "host-rpc.response",
        requestId: message.requestId,
        commandType: message.command.type,
        ok: true,
        result,
      });
    } catch (error) {
      const errorCode = getErrorCode(error);
      if (!isExpectedOnlineRpcFailureError(error)) {
        this.logger.warn(
          {
            type: message.command.type,
            err: error,
          },
          "online host RPC failed",
        );
      }
      this.logOnlineRpc({
        commandType: message.command.type,
        errorCode,
        handlerMs: elapsedMs(handlerStartedAtMs),
        ok: false,
      });
      return {
        type: "host-rpc.response",
        requestId: message.requestId,
        commandType: message.command.type,
        ok: false,
        errorCode,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private executeHostRpcCommand(
    command: HostDaemonRpcCommand,
    sessionSignal?: AbortSignal,
  ): Promise<HostDaemonRpcResultForCommand> {
    if (isHostDaemonCommand(command)) {
      return this.executeLiveDaemonCommand(command, sessionSignal);
    }
    return this.executeOnlineRpcCommand(command);
  }

  private executeOnlineRpcCommand(
    command: HostDaemonOnlineRpcCommand,
  ): Promise<HostDaemonOnlineRpcResultForCommand> {
    if (command.type === "plugin.host.call") {
      if (!this.options.pluginHostManager) {
        return Promise.reject(new Error("host plugin runtime is unavailable"));
      }
      return this.options.pluginHostManager.call(command);
    }
    if (command.type === "plugin.host.cancel") {
      if (!this.options.pluginHostManager) {
        return Promise.reject(new Error("host plugin runtime is unavailable"));
      }
      const result = this.options.pluginHostManager.cancel(command);
      return Promise.resolve(result);
    }
    if (command.type === "plugin.host.dispose") {
      if (!this.options.pluginHostManager) {
        return Promise.reject(new Error("host plugin runtime is unavailable"));
      }
      return this.options.pluginHostManager.dispose(command);
    }
    const environmentLaneMode = hostDaemonEnvironmentLaneForCommand(command);
    const result =
      environmentLaneMode && "environmentId" in command
        ? this.runInEnvironmentLane(
            command.environmentId,
            environmentLaneMode,
            () =>
              dispatchOnlineRpcCommand(command, this.createDispatchOptions()),
          )
        : dispatchOnlineRpcCommand(command, this.createDispatchOptions());
    return result.then((value) =>
      parseHostDaemonOnlineRpcResultForCommand(command, value),
    );
  }

  private executeLiveDaemonCommand(
    command: HostDaemonCommand,
    sessionSignal?: AbortSignal,
  ): Promise<HostDaemonCommandResultForCommand> {
    const interruptingStop =
      command.type === "thread.stop" &&
      (command.intent === "interrupt" || command.immediate === true);
    const ends = "threadId" in command ? command.threadId : "";
    if (
      ["thread.stop", "thread.archive", "thread.storage.delete"].includes(
        command.type,
      )
    ) {
      this.threadEnds.set(ends, (this.threadEnds.get(ends) ?? 0) + 1);
    }
    const endsAtReceipt = this.threadEnds.get(ends) ?? 0;
    if (
      command.type === "thread.archive" ||
      command.type === "thread.storage.delete" ||
      interruptingStop
    ) {
      // Stop and Archive queue behind the thread's running command. Tell its
      // bridge now, so a resume still retrying gives up instead (#104).
      for (const entry of this.options.runtimeManager.listThreadOwnerEntries(
        command.threadId,
      )) {
        if (
          command.type === "thread.storage.delete" &&
          entry.runtime.getProviderSession(command.threadId)?.providerId !==
            "pi"
        )
          continue;
        entry.runtime.notifyThreadStopRequested?.(
          command.threadId,
          interruptingStop,
        );
      }
    }
    if (command.type === "environment.attach.cancel") {
      for (const attach of this.receivedAttaches.get(command.environmentId) ??
        []) {
        attach.abort();
      }
    }
    const attach =
      command.type === "environment.attach"
        ? this.receiveAttach(command.environmentId)
        : null;
    const environmentLaneMode = hostDaemonEnvironmentLaneForCommand(command);
    const threadLaneKey = this.resolveThreadLaneKey(command);
    const task = this.runAfterThreadUnarchiveBarrier(command, () =>
      this.runInThreadTurnLane(command, () =>
        this.runInExecutionLanes(
          command,
          environmentLaneMode,
          threadLaneKey,
          () =>
            this.executeLiveDaemonCommandBody(command, {
              ...(attach ? { attachCancelSignal: attach.signal } : {}),
              ...(sessionSignal ? { sessionSignal } : {}),
              isThreadEnded: () =>
                (this.threadEnds.get(ends) ?? 0) !== endsAtReceipt,
            }),
        ),
      ),
    );
    if (attach !== null) void task.then(attach.release, attach.release);
    this.registerThreadUnarchiveBarrier(command, task);
    if (interruptingStop) {
      const { threadId } = command;
      const pending = this.pendingThreadStops;
      pending.set(threadId, (pending.get(threadId) ?? 0) + 1);
      const settle = (): void => {
        const left = (pending.get(threadId) ?? 1) - 1;
        if (left > 0) pending.set(threadId, left);
        else pending.delete(threadId);
      };
      void task.then(settle, settle);
    }
    return task;
  }

  private receiveAttach(environmentId: string) {
    const attaches = this.receivedAttaches.get(environmentId) ?? new Set();
    this.receivedAttaches.set(environmentId, attaches);
    const controller = new AbortController();
    attaches.add(controller);
    const release = (): void => {
      attaches.delete(controller);
      if (
        attaches.size === 0 &&
        this.receivedAttaches.get(environmentId) === attaches
      ) {
        this.receivedAttaches.delete(environmentId);
      }
    };
    return { signal: controller.signal, release };
  }

  private async executeLiveDaemonCommandBody(
    command: HostDaemonCommand,
    signals: Pick<
      CommandDispatchOptions,
      "attachCancelSignal" | "isThreadEnded" | "sessionSignal"
    >,
  ): Promise<HostDaemonCommandResultForCommand> {
    const result = await dispatchCommand(command, {
      ...this.createDispatchOptions(),
      ...signals,
    });
    if (shouldFlushEventsBeforeReportingCommandResult(command)) {
      await this.options.eventSink.flush();
    }
    return parseHostDaemonCommandResultForCommand(command, result);
  }

  private runInEnvironmentLane<T>(
    environmentId: string,
    mode: EnvironmentLaneMode,
    work: () => Promise<T>,
  ): Promise<T> {
    return this.runInReadWriteLane({
      key: environmentId,
      lanes: this.environmentLanes,
      mode,
      work,
    });
  }

  private runInExecutionLanes<T>(
    command: HostDaemonCommand,
    environmentLaneMode: EnvironmentLaneMode | null,
    threadLaneKey: string | null,
    work: () => Promise<T>,
  ): Promise<T> {
    const threadWork =
      threadLaneKey === null
        ? work
        : () => runInSerialLane(this.threadLaneTails, threadLaneKey, work);
    if (!environmentLaneMode) {
      return threadWork();
    }
    if (!("environmentId" in command) || !command.environmentId) {
      throw new Error(`Command ${command.type} is missing environmentId`);
    }
    return this.runInEnvironmentLane(
      command.environmentId,
      environmentLaneMode,
      threadWork,
    );
  }

  private runInThreadTurnLane<T>(
    command: HostDaemonCommand,
    work: () => Promise<T>,
  ): Promise<T> {
    // Every command that can start or resume the thread's agent waits for its
    // process cleanup, in any environment, so cleanup never ends new work (#607).
    switch (command.type) {
      case "thread.start":
      case "turn.submit":
      case "thread.goal.set":
      case "thread.goal.clear":
      case "thread.rewind.prepare":
      case "thread.processes.stop":
        return runInSerialLane(
          this.threadTurnLaneTails,
          command.threadId,
          work,
        );
      default:
        return work();
    }
  }

  private createDispatchOptions(): CommandDispatchOptions {
    return {
      fetchProjectAttachment: this.options.fetchProjectAttachment,
      fetchSkillTree: this.options.fetchSkillTree,
      fetchPluginHostArtifact: this.options.fetchPluginHostArtifact,
      runtimeManager: this.options.runtimeManager,
      isThreadStopPending: (threadId) => this.pendingThreadStops.has(threadId),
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
      threadStorageRootPath: this.options.threadStorageRootPath,
      logger: this.options.logger,
    };
  }

  private logOnlineRpc(args: {
    commandType: HostDaemonRpcCommand["type"];
    errorCode?: string;
    handlerMs: number;
    ok: boolean;
  }): void {
    const shouldLog =
      args.handlerMs >= HOST_COMMAND_LIFECYCLE_LOG_THRESHOLD_MS || !args.ok;
    if (!shouldLog) {
      return;
    }

    this.logger.debug?.(
      {
        commandType: args.commandType,
        ...(args.errorCode ? { errorCode: args.errorCode } : {}),
        handlerMs: roundDurationMs(args.handlerMs),
        ok: args.ok,
      },
      "Online host RPC",
    );
  }

  private getOrCreateReadWriteLane(
    key: string,
    lanes: Map<string, ReadWriteLaneState>,
  ): ReadWriteLaneState {
    const existing = lanes.get(key);
    if (existing) {
      return existing;
    }
    const resolved = Promise.resolve();
    const state: ReadWriteLaneState = {
      tail: resolved,
      writeTail: resolved,
    };
    lanes.set(key, state);
    return state;
  }

  private async runAfterThreadUnarchiveBarrier<T>(
    command: HostDaemonCommand,
    work: () => Promise<T>,
  ): Promise<T> {
    if (command.type === "turn.submit" || command.type === "thread.start") {
      const barrier = this.threadUnarchiveBarriers.get(command.threadId);
      if (barrier) {
        await barrier;
      }
    }
    return work();
  }

  private registerThreadUnarchiveBarrier(
    command: HostDaemonCommand,
    task: CommandRouterTask,
  ): void {
    if (command.type !== "thread.unarchive") {
      return;
    }
    const { threadId } = command;
    const barrier = task.then(
      () => undefined,
      () => undefined,
    );
    this.threadUnarchiveBarriers.set(threadId, barrier);
    void barrier.then(() => {
      if (this.threadUnarchiveBarriers.get(threadId) === barrier) {
        this.threadUnarchiveBarriers.delete(threadId);
      }
    });
  }

  private runInReadWriteLane<T>({
    key,
    lanes,
    mode,
    work,
  }: ReadWriteLaneArgs<T>): Promise<T> {
    const state = this.getOrCreateReadWriteLane(key, lanes);
    if (mode === "read") {
      const previousWrite = state.writeTail;
      const next = previousWrite.catch(() => undefined).then(work);
      const done = next.then(
        () => undefined,
        () => undefined,
      );
      const previousTail = state.tail;
      const tail = Promise.all([
        previousTail.catch(() => undefined),
        done,
      ]).then(() => undefined);
      state.tail = tail;
      this.deleteReadWriteLaneWhenIdle({ key, lanes, state, tail });
      return next;
    }

    const next = state.tail.catch(() => undefined).then(work);
    const done = next.then(
      () => undefined,
      () => undefined,
    );
    state.tail = done;
    state.writeTail = done;
    this.deleteReadWriteLaneWhenIdle({ key, lanes, state, tail: done });
    return next;
  }

  private deleteReadWriteLaneWhenIdle({
    key,
    lanes,
    state,
    tail,
  }: ReadWriteLaneIdleArgs): void {
    void tail.then(() => {
      if (lanes.get(key) === state && state.tail === tail) {
        lanes.delete(key);
      }
    });
  }

  private resolveThreadLaneKey(command: HostDaemonCommand): string | null {
    switch (command.type) {
      case "thread.start":
      case "turn.submit":
      case "thread.archive":
      case "interactive.resolve":
      case "thread.stop":
      case "thread.storage.delete":
      case "thread.plan.cancel":
      case "thread.goal.clear":
      case "thread.goal.set":
        return `${command.environmentId}\0thread:${command.threadId}`;
      default:
        return null;
    }
  }
}
