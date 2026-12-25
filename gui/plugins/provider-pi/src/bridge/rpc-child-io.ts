import { spawn, type ChildProcess } from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import {
  experimental_isProviderBridgeRecording as isBridgeRecording,
  experimental_recordProviderChildIo as recordProviderChildIo,
  experimental_spawnPortableProcess as spawnPortableProcess,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  PI_BRIDGE_COMMAND_ENV,
  resolveManagedWindowsPi,
  resolvePiLaunch,
} from "./pi-launch.js";

export const PI_CHANNEL_RECORDING_KEY = "bbChannel";
export const NO_REQUEST_TIMEOUT = 0;
export const SIGKILL_ESCALATION_MS = 4_000;

export interface PiRpcChildExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;
}

export interface PiRpcResponse {
  id?: string;
  type: "response";
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface SpawnPiRpcChildArgs {
  cwd: string;
  env: NodeJS.ProcessEnv;
  args: readonly string[];
  onEvent: (event: Record<string, unknown>) => void;
  onChannelMessage: (message: Record<string, unknown>) => void;
  onExit: (info: PiRpcChildExitInfo) => void;
  recordThreadId: string | null;
  onExtensionUiRequest?: (request: Record<string, unknown>) => void;
}

export class PiRpcRequestTimeoutError extends Error {
  constructor(
    readonly commandType: string,
    readonly timeoutMs: number,
  ) {
    super(`pi did not answer ${commandType} in time`);
    this.name = "PiRpcRequestTimeoutError";
  }
}

export class PiRpcChildExitedError extends Error {
  constructor(info: PiRpcChildExitInfo) {
    const detail = info.stderrTail ? `: ${info.stderrTail.trim()}` : "";
    super(
      `pi exited (code ${info.code ?? "null"}, signal ${info.signal ?? "null"})${detail}`,
    );
    this.name = "PiRpcChildExitedError";
  }
}

export interface ChannelTap {
  recordInbound(message: unknown): void;
  recordOutbound(message: unknown): void;
}

export function attachChannelTap(threadId: string | null): ChannelTap | null {
  if (!isBridgeRecording()) return null;
  const inbound = new PassThrough();
  const outbound = new Writable({
    write(_chunk, _enc, done) {
      done();
    },
  });
  recordProviderChildIo({ stdin: outbound, stdout: inbound }, { threadId });
  const encode = (message: unknown): string =>
    `${JSON.stringify({ [PI_CHANNEL_RECORDING_KEY]: message })}\n`;
  return {
    recordInbound: (message) => {
      inbound.push(encode(message));
    },
    recordOutbound: (message) => {
      outbound.write(encode(message));
    },
  };
}

export function spawnPiSubprocess(args: SpawnPiRpcChildArgs): ChildProcess {
  const launch = resolvePiLaunch(process.env);
  const childEnv = launch.envOverrides
    ? { ...args.env, ...launch.envOverrides }
    : args.env;
  const stdio = ["pipe", "pipe", "pipe", "pipe", "pipe"] as const;

  if (process.platform === "win32") {
    const managed =
      !process.env[PI_BRIDGE_COMMAND_ENV] && !launch.bundled
        ? resolveManagedWindowsPi(args.cwd, childEnv)
        : null;
    return spawnPortableProcess({
      command: managed?.command ?? launch.command,
      args: [...(managed?.args ?? launch.args), ...args.args],
      cwd: args.cwd,
      env: managed?.env ?? childEnv,
      stdio: [...stdio],
      windowsHide: true,
    });
  }

  return spawn(launch.command, [...launch.args, ...args.args], {
    cwd: args.cwd,
    env: childEnv,
    stdio: [...stdio],
  });
}

export function parseJsonObjectLine(
  rawLine: string,
): Record<string, unknown> | null {
  const trimmed = rawLine.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
