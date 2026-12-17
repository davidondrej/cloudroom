import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { PassThrough, Writable, type Readable } from "node:stream";
import {
  experimental_isProviderBridgeRecording,
  experimental_killPortableProcess,
  experimental_readBoundedLines,
  experimental_recordProviderChildIo,
  experimental_resolveWindowsCommandFile,
  experimental_spawnPortableProcess,
  sanitizeInheritedChildProcessEnv,
  withoutBridgeRuntimeEnv,
} from "@cloudroom/plugin-sdk/provider-bridge";

export const PI_BRIDGE_COMMAND_ENV = "ROOM_PI_BRIDGE_COMMAND";
export const PI_BRIDGE_ARGS_ENV = "ROOM_PI_BRIDGE_ARGS";
export const PI_BUNDLED_CLI_ENV = "ROOM_BUNDLED_PI_CLI";

export const PI_CHANNEL_RECORDING_KEY = "bbChannel";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
/** Must stay below agent-runtime's 120 s thread creation/resume timeout so this actionable error reaches the user (#183). */
const DEFAULT_READINESS_TIMEOUT_MS = 100_000;
export const NO_REQUEST_TIMEOUT = 0;

/** Startup budget shared across initial `get_state` and extension readiness (#183). */
export function piReadinessTimeoutMs(): number {
  const configured = Number(process.env.ROOM_PI_BRIDGE_READINESS_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_READINESS_TIMEOUT_MS;
}

export function formatPiStartupTimeoutError(
  timeoutMs: number,
  stderrTail: string,
): Error {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  const base = `Pi took more than ${seconds} s to start. A slow Pi extension or package is the likely cause; run with PI_TIMING=1 to see which.`;
  const detail = stderrTail
    .replace(/\u001b\[[\d;]*m/gu, "")
    .trim()
    .slice(-500);
  return new Error(detail ? `${base}\n${detail}` : base);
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
const STDERR_TAIL_BYTES = 4_096;
const SIGTERM_GRACE_MS = 4_000;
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

export class PiRpcChildExitedError extends Error {
  constructor(info: PiRpcChildExitInfo) {
    super(
      `pi exited (code ${info.code ?? "null"}, signal ${info.signal ?? "null"})${
        info.stderrTail ? `: ${info.stderrTail.trim()}` : ""
      }`,
    );
    this.name = "PiRpcChildExitedError";
  }
}

interface PendingRequest {
  resolve: (response: PiRpcResponse) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

function hasExecutableOnPath(
  command: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const rawPath = env.PATH ?? env.Path ?? "";
  if (!rawPath) return false;
  const exts =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
          .map((e) => e.toLowerCase())
      : [""];
  for (const dir of rawPath.split(path.delimiter)) {
    const cleaned = dir.trim().replace(/^"(.*)"$/u, "$1");
    if (!cleaned) continue;
    for (const ext of exts) {
      const candidate = path.join(cleaned, `${command}${ext}`);
      try {
        if (statSync(candidate).isFile()) return true;
      } catch {}
    }
  }
  return false;
}

export function resolvePiLaunch(env: NodeJS.ProcessEnv): {
  command: string;
  args: string[];
  bundled?: boolean;
  envOverrides?: Record<string, string>;
} {
  const command = env[PI_BRIDGE_COMMAND_ENV];
  if (!command) {
    const bundledCli = env[PI_BUNDLED_CLI_ENV]?.trim();
    if (
      bundledCli &&
      !hasExecutableOnPath("pi", env) &&
      existsSync(bundledCli)
    ) {
      const needsElectronNode =
        Boolean(process.versions.electron) || env.ELECTRON_RUN_AS_NODE === "1";
      return {
        command: process.execPath,
        args: [bundledCli],
        bundled: true,
        ...(needsElectronNode
          ? { envOverrides: { ELECTRON_RUN_AS_NODE: "1" } }
          : {}),
      };
    }
    return { command: "pi", args: [] };
  }
  const rawArgs = env[PI_BRIDGE_ARGS_ENV];
  if (!rawArgs) {
    return { command, args: [] };
  }
  const parsed: unknown = JSON.parse(rawArgs);
  if (
    !Array.isArray(parsed) ||
    !parsed.every((entry): entry is string => typeof entry === "string")
  ) {
    throw new Error(`${PI_BRIDGE_ARGS_ENV} must be a JSON array of strings`);
  }
  return { command, args: parsed };
}

const MANAGED_PI_CMD_LINE = '"%node%" "%~dp0pi-launcher.js" %*';
const PI_NODE_LINE =
  'IF EXIST "%LOCALAPPDATA%\\pi-node\\current\\node.exe" SET "node=%LOCALAPPDATA%\\pi-node\\current\\node.exe"';

function readText(file: string): string {
  return readFileSync(file, "utf8").replace(/^\uFEFF/u, "");
}

/**
 * Pi's own Windows installer makes `pi.cmd` run `pi-launcher.js`, which
 * restarts the CLI with `stdio: "inherit"`. cmd.exe and that launcher both drop
 * fds 3 and 4, which the bridge extension needs, so start the CLI the launcher
 * would start. Anything unexpected returns null and keeps today's launch.
 */
export function resolveManagedWindowsPi(
  cwd: string,
  env: NodeJS.ProcessEnv,
): { command: string; args: string[]; env: NodeJS.ProcessEnv } | null {
  try {
    const shim = experimental_resolveWindowsCommandFile({
      command: "pi",
      cwd,
      env,
    });
    if (!shim || path.basename(shim).toLowerCase() !== "pi.cmd") return null;
    const cmd = readText(shim);
    if (!cmd.split(/\r?\n/u).includes(MANAGED_PI_CMD_LINE)) return null;
    const root = path.join(path.dirname(path.dirname(shim)), "install");
    const marker = JSON.parse(
      readText(path.join(root, "managed-install.json")),
    );
    if (
      marker?.kind !== "pi-managed-install" ||
      marker.layout !== "releases-v1"
    )
      return null;
    const version = readText(path.join(root, "current-version")).trim();
    if (!/^[0-9A-Za-z._+-]+$/u.test(version) || /^\.+$/u.test(version))
      return null;
    const pkg = path.join(
      root,
      "releases",
      version,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
    );
    const bin: unknown = JSON.parse(readText(path.join(pkg, "package.json")))
      .bin?.pi;
    if (typeof bin !== "string") return null;
    const cli = path.resolve(pkg, bin);
    const inside = path.relative(pkg, cli);
    if (
      inside.startsWith("..") ||
      path.isAbsolute(inside) ||
      !statSync(cli).isFile()
    )
      return null;
    const piNode = path.join(
      env.LOCALAPPDATA ?? "",
      "pi-node",
      "current",
      "node.exe",
    );
    const node =
      env.LOCALAPPDATA && cmd.includes(PI_NODE_LINE) && existsSync(piNode)
        ? piNode
        : experimental_resolveWindowsCommandFile({ command: "node", cwd, env });
    if (!node || !/\.exe$/iu.test(node)) return null;
    return {
      command: node,
      args: [cli],
      env: { ...env, PI_MANAGED_INSTALL_ROOT: root },
    };
  } catch {
    return null;
  }
}

export function buildPiChildEnv(
  overrides: Record<string, string>,
): NodeJS.ProcessEnv {
  return {
    ...withoutBridgeRuntimeEnv(
      sanitizeInheritedChildProcessEnv({ env: process.env }),
    ),
    ...overrides,
  };
}

export class PiRpcChild {
  readonly child: ChildProcess;
  private readonly pending = new Map<string, PendingRequest>();
  private nextRequestId = 0;
  private stderrTail = "";
  private exitInfo: PiRpcChildExitInfo | null = null;
  private readonly settledExit: Promise<PiRpcChildExitInfo>;
  private readonly channelWriter: Writable | null;
  private readonly channelRecorder: ChannelRecorder | null;
  private killEscalation: ReturnType<typeof setTimeout> | null = null;
  private readonly stdoutLines: string[] = [];
  private stdoutDraining = false;

  constructor(private readonly args: SpawnPiRpcChildArgs) {
    let resolveSettledExit: (info: PiRpcChildExitInfo) => void = () =>
      undefined;
    this.settledExit = new Promise((resolve) => {
      resolveSettledExit = resolve;
    });
    const launch = resolvePiLaunch(process.env);
    const launchEnv = launch.envOverrides
      ? { ...args.env, ...launch.envOverrides }
      : args.env;
    const managed =
      process.platform === "win32" &&
      !process.env[PI_BRIDGE_COMMAND_ENV] &&
      !launch.bundled
        ? resolveManagedWindowsPi(args.cwd, launchEnv)
        : null;
    this.child =
      process.platform === "win32"
        ? experimental_spawnPortableProcess({
            command: managed?.command ?? launch.command,
            args: [...(managed?.args ?? launch.args), ...args.args],
            cwd: args.cwd,
            env: managed?.env ?? launchEnv,
            stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
            windowsHide: true,
          })
        : spawn(launch.command, [...launch.args, ...args.args], {
            cwd: args.cwd,
            env: launchEnv,
            stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
          });
    experimental_recordProviderChildIo(this.child, {
      threadId: args.recordThreadId,
    });
    this.channelRecorder = createChannelRecorder(args.recordThreadId);
    const stdout = this.child.stdout;
    const stderr = this.child.stderr;
    const channelIn = this.child.stdio[3] as Readable | null | undefined;
    this.channelWriter = (this.child.stdio[4] as Writable | null) ?? null;
    this.child.stdin?.on("error", () => undefined);
    this.channelWriter?.on("error", () => undefined);
    if (stdout) {
      experimental_readBoundedLines({
        input: stdout,
        onLine: (line) => this.queueStdoutLine(line),
        onOverflow: (bytes) => {
          process.stderr.write(
            `pi bridge: dropped a ${bytes}-byte stdout line\n`,
          );
        },
      });
    }
    if (stderr) {
      stderr.on("data", (chunk: Buffer | string) => {
        const text = chunk.toString();
        this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_BYTES);
        process.stderr.write(`pi[${String(this.child.pid ?? "?")}]: ${text}`);
      });
    }
    if (channelIn) {
      experimental_readBoundedLines({
        input: channelIn,
        onLine: (line) => this.handleChannelLine(line),
        onOverflow: (bytes) => {
          process.stderr.write(
            `pi bridge: dropped a ${bytes}-byte channel line\n`,
          );
        },
      });
    }
    const settleExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.exitInfo !== null) {
        return;
      }
      if (this.killEscalation !== null) {
        clearTimeout(this.killEscalation);
        this.killEscalation = null;
      }
      const info: PiRpcChildExitInfo = {
        code,
        signal,
        stderrTail: this.stderrTail,
      };
      this.exitInfo = info;
      resolveSettledExit(info);
      for (const [, pending] of this.pending) {
        if (pending.timer !== null) clearTimeout(pending.timer);
        pending.reject(new PiRpcChildExitedError(info));
      }
      this.pending.clear();
      args.onExit(info);
    };
    this.child.on("error", (error) => {
      this.stderrTail = `${this.stderrTail}${error.message}`;
    });
    this.child.on("exit", settleExit);
    this.child.on("close", (code, signal) => settleExit(code, signal));
  }

  get exited(): boolean {
    return this.exitInfo !== null;
  }

  get recentStderr(): string {
    return this.stderrTail.trim();
  }

  waitForExit(): Promise<PiRpcChildExitInfo> {
    return this.settledExit;
  }

  request(
    command: Record<string, unknown>,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<PiRpcResponse> {
    if (this.exitInfo !== null) {
      return Promise.reject(new PiRpcChildExitedError(this.exitInfo));
    }
    this.nextRequestId += 1;
    const id = `bb-${this.nextRequestId}`;
    return new Promise<PiRpcResponse>((resolve, reject) => {
      const timer =
        timeoutMs === NO_REQUEST_TIMEOUT
          ? null
          : setTimeout(() => {
              this.pending.delete(id);
              reject(
                new PiRpcRequestTimeoutError(String(command.type), timeoutMs),
              );
            }, timeoutMs);
      timer?.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.writeStdin(`${JSON.stringify({ ...command, id })}\n`);
    });
  }

  async requestOk(
    command: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    const response = await this.request(command, timeoutMs);
    if (!response.success) {
      throw new Error(response.error ?? `pi rejected ${String(command.type)}`);
    }
    return response.data;
  }

  sendChannel(message: Record<string, unknown>): void {
    const writer = this.channelWriter;
    if (!writer || writer.destroyed || writer.writableEnded) {
      return;
    }
    this.channelRecorder?.toChild(message);
    writer.write(`${JSON.stringify(message)}\n`);
  }

  closeGracefully(): void {
    if (this.exitInfo !== null) {
      return;
    }
    this.endWriters();
    const timer = setTimeout(() => {
      if (this.exitInfo === null) {
        this.kill();
      }
    }, SIGTERM_GRACE_MS);
    timer.unref?.();
  }

  kill(): void {
    if (this.exitInfo !== null) {
      return;
    }
    this.endWriters();
    if (this.killEscalation === null) {
      this.killEscalation = setTimeout(() => {
        this.killEscalation = null;
        if (this.exitInfo === null) {
          experimental_killPortableProcess(this.child, "SIGKILL");
        }
      }, SIGKILL_ESCALATION_MS);
      this.killEscalation.unref?.();
    }
    experimental_killPortableProcess(this.child, "SIGTERM");
  }

  respondToExtensionUi(
    id: string | number,
    fields: Record<string, unknown>,
  ): void {
    this.writeStdin(
      `${JSON.stringify({ type: "extension_ui_response", id, ...fields })}\n`,
    );
  }

  private endWriters(): void {
    try {
      this.child.stdin?.end();
    } catch {}
    try {
      this.channelWriter?.end();
    } catch {}
  }

  private writeStdin(line: string): void {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed) {
      return;
    }
    stdin.write(line);
  }

  private queueStdoutLine(line: string): void {
    this.stdoutLines.push(line);
    if (!this.stdoutDraining) {
      this.stdoutDraining = true;
      this.drainStdoutLine();
    }
  }

  private drainStdoutLine(): void {
    const line = this.stdoutLines.shift();
    if (line === undefined) {
      this.stdoutDraining = false;
      return;
    }
    try {
      this.handleStdoutLine(line);
    } finally {
      setImmediate(() => this.drainStdoutLine());
    }
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null) {
      return;
    }
    const message = parsed as Record<string, unknown>;
    if (message.type === "response") {
      const id = typeof message.id === "string" ? message.id : undefined;
      const pending = id === undefined ? undefined : this.pending.get(id);
      if (pending && id !== undefined) {
        this.pending.delete(id);
        if (pending.timer !== null) clearTimeout(pending.timer);
        pending.resolve(message as unknown as PiRpcResponse);
      }
      return;
    }
    if (message.type === "extension_ui_request") {
      if (this.args.onExtensionUiRequest) {
        this.args.onExtensionUiRequest(message);
      } else {
        this.writeStdin(
          `${JSON.stringify({
            type: "extension_ui_response",
            id: message.id,
            cancelled: true,
          })}\n`,
        );
      }
      return;
    }
    if (typeof message.type === "string") {
      this.args.onEvent(message);
    }
  }

  private handleChannelLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null) {
        this.channelRecorder?.fromChild(parsed);
        this.args.onChannelMessage(parsed as Record<string, unknown>);
      }
    } catch {}
  }
}

interface ChannelRecorder {
  fromChild(message: unknown): void;
  toChild(message: unknown): void;
}

function createChannelRecorder(
  threadId: string | null,
): ChannelRecorder | null {
  if (!experimental_isProviderBridgeRecording()) {
    return null;
  }
  const fromChild = new PassThrough();
  const toChild = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  experimental_recordProviderChildIo(
    { stdin: toChild, stdout: fromChild },
    { threadId },
  );
  const wrap = (message: unknown): string =>
    `${JSON.stringify({ [PI_CHANNEL_RECORDING_KEY]: message })}\n`;
  return {
    fromChild: (message) => {
      fromChild.push(wrap(message));
    },
    toChild: (message) => {
      toChild.write(wrap(message));
    },
  };
}
