import { randomUUID } from "node:crypto";
import { getEnvironment, getThread } from "@cloudroom/db";
import type {
  HostDaemonCommand,
  HostDaemonCommandResult,
  HostDaemonSettledCommandType,
} from "@cloudroom/host-daemon-contract";
import { ApiError } from "../../errors.js";
import {
  buildCommandResultSettlementDeps,
  type CommandResultSettlementDeps,
  type CommandResultSideEffectsDeps,
  type CommandResultSideEffectsResult,
  type HostDaemonCommandExecutionRecord,
  type HostDaemonCommandForType,
  type LiveHostCommandFailureResultReportForType,
  type LiveHostCommandSuccessResultReportForType,
} from "../../internal/command-result-side-effects.js";
import { requireNativeThread } from "../cloudroom/commands.js";
import {
  command as savedCloudCommand,
  teleportProgress,
} from "../cloudroom/store.js";
import { NotificationBuffer } from "../lib/notification-buffer.js";
import { resolveHostEnvironment } from "./host-environment.js";

type SettledCmdType = HostDaemonSettledCommandType;

const BENIGN_ERROR_CODES: ReadonlySet<string> = new Set([
  "provision_cancelled",
]);

const THREAD_WORK_START_COMMANDS: ReadonlySet<string> = new Set([
  "thread.goal.clear",
  "thread.goal.set",
  "thread.rewind.prepare",
  "thread.start",
  "turn.submit",
]);

const threadStartDispatchCounts = new Map<string, number>();

/**
 * Starts and resumes sent to a thread's host so far. A stop or archive's
 * process cleanup is dropped once newer work was sent, so it never ends that
 * work's jobs (#607).
 */
export function countThreadStartsSent(threadId: string): number {
  return threadStartDispatchCounts.get(threadId) ?? 0;
}

export function createLiveHostCommandExecution(
  hostId: string,
): HostDaemonCommandExecutionRecord {
  return { createdAt: Date.now(), hostId, id: `rpc_${randomUUID()}` };
}

export function expectedLiveHostCommandErrorLogFields(err: Error): {
  errorStatus: number;
  errorCode: string;
  errorMessage: string;
} | null {
  if (!(err instanceof ApiError) || !BENIGN_ERROR_CODES.has(err.body.code)) {
    return null;
  }
  return {
    errorStatus: err.status,
    errorCode: err.body.code,
    errorMessage: err.body.message,
  };
}

export function buildLiveHostCommandFailureReport<
  K extends SettledCmdType,
>(input: {
  command: HostDaemonCommandForType<K>;
  completedAt: number;
  error: Error;
  execution: HostDaemonCommandExecutionRecord;
}): LiveHostCommandFailureResultReportForType<K> {
  return {
    ok: false,
    type: input.command.type,
    executionId: input.execution.id,
    completedAt: input.completedAt,
    errorCode:
      input.error instanceof ApiError
        ? input.error.body.code
        : "live_command_failed",
    errorMessage: input.error.message,
  };
}

export function buildLiveHostCommandSuccessReport<
  K extends SettledCmdType,
>(input: {
  command: HostDaemonCommandForType<K>;
  completedAt: number;
  execution: HostDaemonCommandExecutionRecord;
  result: HostDaemonCommandResult<K>;
}): LiveHostCommandSuccessResultReportForType<K> {
  return {
    ok: true,
    type: input.command.type,
    executionId: input.execution.id,
    completedAt: input.completedAt,
    result: input.result,
  };
}

export async function runLiveHostCommandSettlement(
  deps: CommandResultSideEffectsDeps,
  applyInTx: (
    txDeps: CommandResultSettlementDeps,
  ) => CommandResultSideEffectsResult,
  afterCommit?: () => void,
): Promise<void> {
  const bufferedHub = new NotificationBuffer();
  const sideEffects = deps.db.transaction(
    (tx) =>
      applyInTx(
        buildCommandResultSettlementDeps({
          db: tx,
          deps,
          hub: bufferedHub,
        }),
      ),
    { behavior: "immediate" },
  );
  afterCommit?.();
  bufferedHub.flushInto(deps.hub);

  for (const followUp of sideEffects.postCommitActions) {
    await followUp.run(deps);
  }
}

function matchesActiveTeleportRead(
  deps: CommandResultSideEffectsDeps,
  hostId: string,
  threadId: string,
  cmd: HostDaemonCommand,
): boolean {
  if (cmd.type !== "thread.teleport" || cmd.action !== "read") {
    return false;
  }
  const state = teleportProgress(deps.db, threadId);
  if (
    !state ||
    state.phase === "complete" ||
    state.phase === "cancelled" ||
    state.id !== cmd.transferId ||
    state.owner !== threadId
  ) {
    return false;
  }
  const saved = savedCloudCommand(deps.db, state.id);
  if (saved?.command !== "teleport") {
    return false;
  }
  const meta = JSON.parse(saved.input) as Record<string, unknown> | null;
  return (
    meta !== null &&
    meta.hostId === hostId &&
    meta.environmentId === cmd.environmentId &&
    meta.workspacePath === cmd.workspaceContext.workspacePath
  );
}

export function enforceThreadDispatchGuards(
  deps: CommandResultSideEffectsDeps,
  hostId: string,
  cmd: HostDaemonCommand,
  cachedThread: ReturnType<typeof getThread> | undefined,
): void {
  if (!("threadId" in cmd) || typeof cmd.threadId !== "string") {
    return;
  }
  const { threadId } = cmd;
  if (THREAD_WORK_START_COMMANDS.has(cmd.type)) {
    threadStartDispatchCounts.set(
      threadId,
      countThreadStartsSent(threadId) + 1,
    );
  }
  const row = cachedThread ?? getThread(deps.db, threadId);
  if (row !== null && !matchesActiveTeleportRead(deps, hostId, row.id, cmd)) {
    requireNativeThread(row);
  }
}

export async function attachContributedEnvIfNeeded<K extends SettledCmdType>(
  deps: CommandResultSideEffectsDeps,
  hostId: string,
  cmd: Extract<HostDaemonCommand, { type: K }>,
): Promise<Extract<HostDaemonCommand, { type: K }>> {
  const wide: HostDaemonCommand = cmd;
  if (wide.type !== "environment.attach") {
    return cmd;
  }
  if (wide.setupScriptTimeoutMs === null) {
    return { ...cmd, contributedEnv: [] };
  }
  const env = getEnvironment(deps.db, wide.environmentId);
  const contributedEnv = await resolveHostEnvironment(deps, {
    hostId,
    projectId: env?.projectId ?? null,
  });
  return { ...cmd, contributedEnv };
}
