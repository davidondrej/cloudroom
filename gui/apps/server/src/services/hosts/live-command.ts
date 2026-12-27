import type { getThread } from "@cloudroom/db";
import type {
  HostDaemonCommand,
  HostDaemonCommandResult,
  HostDaemonSettledCommandType,
} from "@cloudroom/host-daemon-contract";
import type {
  CommandResultSideEffectsDeps,
  HostDaemonCommandExecutionRecord,
} from "../../internal/command-result-side-effects.js";
import { handleLiveCommandResultSideEffects } from "../../internal/command-results.js";
import { HostOnlineRpcCancelledError } from "../../ws/hub.js";
import {
  attachContributedEnvIfNeeded,
  buildLiveHostCommandFailureReport,
  buildLiveHostCommandSuccessReport,
  createLiveHostCommandExecution,
  enforceThreadDispatchGuards,
  expectedLiveHostCommandErrorLogFields,
  runLiveHostCommandSettlement,
} from "./live-command-settlement.js";
import {
  callHostOnlineRpcForWork,
  isHostOnlineRpcCancelledError,
  isHostUnavailableApiError,
} from "./online-rpc.js";
import { beginEnvironmentAttachPreparation } from "./online-rpc-policy.js";

export {
  buildLiveHostCommandFailureReport,
  buildLiveHostCommandSuccessReport,
  countThreadStartsSent,
  createLiveHostCommandExecution,
  expectedLiveHostCommandErrorLogFields,
  runLiveHostCommandSettlement,
} from "./live-command-settlement.js";

export const LIVE_DAEMON_COMMAND_TIMEOUT_MS = 24 * 60 * 60 * 1_000;

type SettledCmdType = HostDaemonSettledCommandType;
type CommandByType<K extends SettledCmdType> = Extract<
  HostDaemonCommand,
  { type: K }
>;

interface DispatchArgs<K extends SettledCmdType> {
  command: CommandByType<K>;
  execution?: HostDaemonCommandExecutionRecord;
  hostId: string;
  onSent?: () => void;
  preserveOnHostUnavailable?: boolean;
  signal?: AbortSignal;
  thread?: ReturnType<typeof getThread>;
  timeoutMs: number;
}

interface CommandFailureEvent<K extends SettledCmdType> {
  command: CommandByType<K>;
  error: Error;
  execution: HostDaemonCommandExecutionRecord;
  hostId: string;
}

interface BackgroundDispatchArgs<
  K extends SettledCmdType,
> extends DispatchArgs<K> {
  onError?: (event: CommandFailureEvent<K>) => void;
  onSettled?: (error: Error | null) => void | Promise<void>;
}

function normalizeThrownError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function logFieldsForFailure<K extends SettledCmdType>(
  ev: CommandFailureEvent<K>,
): Record<string, unknown> {
  return {
    commandType: ev.command.type,
    executionId: ev.execution.id,
    hostId: ev.hostId,
    ...("environmentId" in ev.command
      ? { environmentId: ev.command.environmentId }
      : {}),
    ...("threadId" in ev.command ? { threadId: ev.command.threadId } : {}),
  };
}

class LiveHostCommandRunner<K extends SettledCmdType> {
  private readonly exec: HostDaemonCommandExecutionRecord;

  constructor(
    private readonly deps: CommandResultSideEffectsDeps,
    private readonly params: DispatchArgs<K>,
  ) {
    this.exec =
      params.execution ?? createLiveHostCommandExecution(params.hostId);
  }

  private preparePayload(): CommandByType<K> | Promise<CommandByType<K>> {
    const cmd: HostDaemonCommand = this.params.command;
    if (cmd.type !== "environment.attach") {
      return this.params.command;
    }
    if (cmd.setupScriptTimeoutMs === null) {
      return { ...this.params.command, contributedEnv: [] } as CommandByType<K>;
    }
    return attachContributedEnvIfNeeded(
      this.deps,
      this.params.hostId,
      this.params.command,
    );
  }

  private async settleFailure(cause: Error): Promise<void> {
    const report = buildLiveHostCommandFailureReport({
      command: this.params.command,
      completedAt: Date.now(),
      error: cause,
      execution: this.exec,
    });
    try {
      await runLiveHostCommandSettlement(this.deps, (txDeps) =>
        handleLiveCommandResultSideEffects(txDeps, {
          command: this.params.command,
          execution: this.exec,
          report,
        }),
      );
    } catch (settlementErr) {
      this.deps.logger.error(
        {
          commandType: this.params.command.type,
          err: settlementErr,
          originalError: cause,
        },
        "Live command failure settlement failed",
      );
    }
  }

  async run(): Promise<HostDaemonCommandResult<K>> {
    if (this.params.signal?.aborted) {
      throw new HostOnlineRpcCancelledError();
    }

    enforceThreadDispatchGuards(
      this.deps,
      this.params.hostId,
      this.params.command,
      this.params.thread,
    );

    let successCommitted = false;
    const genericCmd: HostDaemonCommand = this.params.command;
    let releaseAttachPrep: (() => void) | null =
      genericCmd.type === "environment.attach"
        ? beginEnvironmentAttachPreparation(
            this.deps.db,
            genericCmd.environmentId,
          )
        : null;
    const releaseAttachGate = (): void => {
      const release = releaseAttachPrep;
      releaseAttachPrep = null;
      release?.();
    };
    const onSent = releaseAttachPrep
      ? (): void => {
          releaseAttachGate();
          this.params.onSent?.();
        }
      : this.params.onSent;

    try {
      const prepared = this.preparePayload();
      const payload = prepared instanceof Promise ? await prepared : prepared;
      const result = await callHostOnlineRpcForWork(this.deps, {
        command: payload,
        hostId: this.params.hostId,
        timeoutMs: this.params.timeoutMs,
        ...(onSent ? { onSent } : {}),
        ...(this.params.signal ? { signal: this.params.signal } : {}),
      });
      releaseAttachGate();

      const report = buildLiveHostCommandSuccessReport({
        command: this.params.command,
        completedAt: Date.now(),
        execution: this.exec,
        result,
      });

      // Keep settlement inside the recovery guard: if the DB commit rolls back,
      // failure settlement transitions provisioning to error instead of stranding
      // it, while post-commit errors never overwrite already-committed success.
      await runLiveHostCommandSettlement(
        this.deps,
        (txDeps) =>
          handleLiveCommandResultSideEffects(txDeps, {
            command: this.params.command,
            execution: this.exec,
            report,
          }),
        () => {
          successCommitted = true;
        },
      );
      return result;
    } catch (caught) {
      const err = normalizeThrownError(caught);
      const keepUnsettled =
        isHostOnlineRpcCancelledError(err) ||
        (this.params.preserveOnHostUnavailable === true &&
          isHostUnavailableApiError(err));
      if (!successCommitted && !keepUnsettled) {
        await this.settleFailure(err);
      }
      throw err;
    } finally {
      releaseAttachGate();
    }
  }
}

export function runLiveHostCommand<K extends SettledCmdType>(
  deps: CommandResultSideEffectsDeps,
  args: DispatchArgs<K>,
): Promise<HostDaemonCommandResult<K>> {
  return new LiveHostCommandRunner(deps, args).run();
}

export function startLiveHostCommand<K extends SettledCmdType>(
  deps: CommandResultSideEffectsDeps,
  args: BackgroundDispatchArgs<K>,
): void {
  const exec = args.execution ?? createLiveHostCommandExecution(args.hostId);
  let settledErr: Error | null = null;

  void runLiveHostCommand(deps, { ...args, execution: exec })
    .catch((caught: unknown) => {
      settledErr = normalizeThrownError(caught);
      const failureEvent: CommandFailureEvent<K> = {
        command: args.command,
        error: settledErr,
        execution: exec,
        hostId: args.hostId,
      };
      const expected = expectedLiveHostCommandErrorLogFields(settledErr);
      if (expected !== null) {
        deps.logger.debug(
          { ...logFieldsForFailure(failureEvent), ...expected },
          "Expected live host command failure",
        );
      } else {
        args.onError?.(failureEvent);
      }
    })
    .finally(async () => {
      if (!args.onSettled) {
        return;
      }
      try {
        await args.onSettled(settledErr);
      } catch (cbErr) {
        deps.logger.error(
          { commandType: args.command.type, err: cbErr },
          "Live command settled callback failed",
        );
      }
    });
}
