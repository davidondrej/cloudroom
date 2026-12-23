import { performance } from "node:perf_hooks";
import type {
  HostDaemonCommand,
  HostDaemonCommandResult,
  HostDaemonSettledCommandType,
} from "@cloudroom/host-daemon-contract";
import { roundDurationMs } from "@cloudroom/process-utils";
import { ApiError } from "../../errors.js";
import type { LoggedWorkSessionDeps } from "../../types.js";
import { callHostOnlineRpcForWork } from "./online-rpc.js";

const SLOW_WAIT_MS = 1_000;

type SettledCmd = HostDaemonSettledCommandType;

const API_ERROR_OUTCOMES: Readonly<Record<string, string>> = {
  command_result_type_mismatch: "result_type_mismatch",
  command_timeout: "timeout",
};

function classifyWaitError(caught: unknown): Record<string, unknown> {
  if (caught instanceof ApiError) {
    const outcome = Object.hasOwn(API_ERROR_OUTCOMES, caught.body.code)
      ? API_ERROR_OUTCOMES[caught.body.code]!
      : caught.status === 502
        ? "provider_error"
        : "api_error";
    return {
      completed: false,
      errorCode: caught.body.code,
      outcome,
      status: caught.status,
    };
  }
  return {
    completed: false,
    outcome: "unknown_error",
    ...(caught instanceof Error ? { errorName: caught.name } : {}),
  };
}

export async function runLiveCommandAndWait<K extends SettledCmd>(
  sessionDeps: LoggedWorkSessionDeps,
  req: {
    command: Extract<HostDaemonCommand, { type: K }>;
    hostId: string;
    timeoutMs: number;
  },
): Promise<HostDaemonCommandResult<K>> {
  const started = performance.now();
  const logIfSlow = (fields: Record<string, unknown>) => {
    const duration = performance.now() - started;
    if (duration < SLOW_WAIT_MS) {
      return;
    }
    sessionDeps.logger.debug(
      {
        commandType: req.command.type,
        durationMs: roundDurationMs(duration),
        hostId: req.hostId,
        ...fields,
      },
      "Slow live host command wait",
    );
  };

  try {
    const reply = await callHostOnlineRpcForWork(sessionDeps, req);
    logIfSlow({ completed: true, outcome: "success" });
    return reply;
  } catch (caught) {
    logIfSlow(classifyWaitError(caught));
    throw caught;
  }
}
