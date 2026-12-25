import type { ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import {
  experimental_killPortableProcess as killPortableProcess,
  experimental_readBoundedLines as readBoundedLines,
  experimental_recordProviderChildIo as recordProviderChildIo,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  NO_REQUEST_TIMEOUT,
  PiRpcChildExitedError,
  PiRpcRequestTimeoutError,
  SIGKILL_ESCALATION_MS,
  attachChannelTap,
  parseJsonObjectLine,
  spawnPiSubprocess,
  type ChannelTap,
  type PiRpcChildExitInfo,
  type PiRpcResponse,
  type SpawnPiRpcChildArgs,
} from "./rpc-child-io.js";

export {
  PI_BRIDGE_ARGS_ENV,
  PI_BRIDGE_COMMAND_ENV,
  PI_BUNDLED_CLI_ENV,
  buildPiChildEnv,
  formatPiStartupTimeoutError,
  piReadinessTimeoutMs,
  resolveManagedWindowsPi,
  resolvePiLaunch,
} from "./pi-launch.js";
export {
  NO_REQUEST_TIMEOUT,
  PI_CHANNEL_RECORDING_KEY,
  PiRpcChildExitedError,
  PiRpcRequestTimeoutError,
  SIGKILL_ESCALATION_MS,
  type PiRpcChildExitInfo,
  type PiRpcResponse,
  type SpawnPiRpcChildArgs,
} from "./rpc-child-io.js";

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const STDERR_WINDOW_BYTES = 4_096;
const GRACEFUL_EOF_WAIT_MS = 4_000;

interface PendingRpcEntry {
  readonly finish: (response: PiRpcResponse) => void;
  readonly fail: (error: Error) => void;
  readonly deadline: ReturnType<typeof setTimeout> | null;
}

class RpcRequestLedger {
  private readonly pending = new Map<string, PendingRpcEntry>();
  private counter = 0;

  issue(
    command: Record<string, unknown>,
    timeoutMs: number,
  ): { id: string; promise: Promise<PiRpcResponse> } {
    // Recorded conformance replay expects the `bb-<n>` request ID sequence.
    const id = `bb-${++this.counter}`;
    const promise = new Promise<PiRpcResponse>((finish, fail) => {
      const deadline =
        timeoutMs === NO_REQUEST_TIMEOUT
          ? null
          : setTimeout(() => {
              this.pending.delete(id);
              fail(
                new PiRpcRequestTimeoutError(
                  String(command["type"]),
                  timeoutMs,
                ),
              );
            }, timeoutMs);
      deadline?.unref?.();
      this.pending.set(id, { finish, fail, deadline });
    });
    return { id, promise };
  }

  complete(id: string, response: PiRpcResponse): boolean {
    const entry = this.pending.get(id);
    if (!entry) return false;
    this.pending.delete(id);
    if (entry.deadline !== null) clearTimeout(entry.deadline);
    entry.finish(response);
    return true;
  }

  rejectAll(error: Error): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const entry of entries) {
      if (entry.deadline !== null) clearTimeout(entry.deadline);
      entry.fail(error);
    }
  }
}

type ShutdownStage = "running" | "draining_eof" | "terminating" | "exited";

/**
 * Tracks shutdown escalation for a child process without resetting an already
 * armed SIGKILL deadline when termination is requested more than once.
 */
class ProcessShutdownController {
  private stage: ShutdownStage = "running";
  private eofTimer: ReturnType<typeof setTimeout> | null = null;
  private forceKillTimer: ReturnType<typeof setTimeout> | null = null;

  requestGraceful(closeInputs: () => void, escalateToKill: () => void): void {
    if (this.stage === "exited" || this.stage === "terminating") return;
    closeInputs();
    if (this.stage === "draining_eof") return;
    this.stage = "draining_eof";
    this.eofTimer = setTimeout(() => {
      this.eofTimer = null;
      if (this.stage === "draining_eof") escalateToKill();
    }, GRACEFUL_EOF_WAIT_MS);
    this.eofTimer.unref?.();
  }

  requestTerminate(
    closeInputs: () => void,
    sendSignal: (signal: "SIGTERM" | "SIGKILL") => void,
  ): void {
    if (this.stage === "exited") return;
    if (this.eofTimer !== null) {
      clearTimeout(this.eofTimer);
      this.eofTimer = null;
    }
    closeInputs();

    const firstTermination = this.stage !== "terminating";
    this.stage = "terminating";
    if (firstTermination && this.forceKillTimer === null) {
      this.forceKillTimer = setTimeout(() => {
        this.forceKillTimer = null;
        if (this.stage !== "exited") sendSignal("SIGKILL");
      }, SIGKILL_ESCALATION_MS);
      this.forceKillTimer.unref?.();
    }
    sendSignal("SIGTERM");
  }

  markExited(): void {
    this.stage = "exited";
    if (this.eofTimer !== null) {
      clearTimeout(this.eofTimer);
      this.eofTimer = null;
    }
    if (this.forceKillTimer !== null) {
      clearTimeout(this.forceKillTimer);
      this.forceKillTimer = null;
    }
  }
}

class PacedLineQueue {
  private readonly buffer: string[] = [];
  private active = false;

  constructor(private readonly consume: (line: string) => void) {}

  push(line: string): void {
    this.buffer.push(line);
    if (this.active) return;
    this.active = true;
    this.step();
  }

  private step(): void {
    const next = this.buffer.shift();
    if (next === undefined) {
      this.active = false;
      return;
    }
    try {
      this.consume(next);
    } finally {
      setImmediate(() => this.step());
    }
  }
}

export class PiRpcChild {
  readonly child: ChildProcess;
  private readonly ledger = new RpcRequestLedger();
  private readonly shutdown = new ProcessShutdownController();
  private readonly stdoutPacer: PacedLineQueue;
  private readonly channelTap: ChannelTap | null;
  private readonly channelOut: Writable | null;
  private readonly exitSettled: Promise<PiRpcChildExitInfo>;

  private stderrTail = "";
  private exitInfo: PiRpcChildExitInfo | null = null;

  constructor(private readonly config: SpawnPiRpcChildArgs) {
    let notifyExit!: (info: PiRpcChildExitInfo) => void;
    this.exitSettled = new Promise<PiRpcChildExitInfo>((resolve) => {
      notifyExit = resolve;
    });

    this.stdoutPacer = new PacedLineQueue((line) => this.routeStdoutLine(line));
    this.child = spawnPiSubprocess(config);
    recordProviderChildIo(this.child, { threadId: config.recordThreadId });
    this.channelTap = attachChannelTap(config.recordThreadId);

    this.channelOut = (this.child.stdio[4] as Writable | null) ?? null;
    this.child.stdin?.on("error", () => undefined);
    this.channelOut?.on("error", () => undefined);

    this.wireStreams();
    this.wireProcessLifecycle(notifyExit);
  }

  get exited(): boolean {
    return this.exitInfo !== null;
  }

  get recentStderr(): string {
    return this.stderrTail.trim();
  }

  waitForExit(): Promise<PiRpcChildExitInfo> {
    return this.exitSettled;
  }

  request(
    command: Record<string, unknown>,
    timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  ): Promise<PiRpcResponse> {
    if (this.exitInfo !== null) {
      return Promise.reject(new PiRpcChildExitedError(this.exitInfo));
    }
    const { id, promise } = this.ledger.issue(command, timeoutMs);
    this.writeToStdin(`${JSON.stringify({ ...command, id })}\n`);
    return promise;
  }

  async requestOk(
    command: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    const reply = await this.request(command, timeoutMs);
    if (!reply.success) {
      throw new Error(reply.error ?? `pi rejected ${String(command["type"])}`);
    }
    return reply.data;
  }

  sendChannel(message: Record<string, unknown>): void {
    const stream = this.channelOut;
    if (!stream || stream.destroyed || stream.writableEnded) return;
    this.channelTap?.recordOutbound(message);
    stream.write(`${JSON.stringify(message)}\n`);
  }

  respondToExtensionUi(
    id: string | number,
    fields: Record<string, unknown>,
  ): void {
    this.writeToStdin(
      `${JSON.stringify({ type: "extension_ui_response", id, ...fields })}\n`,
    );
  }

  closeGracefully(): void {
    this.shutdown.requestGraceful(
      () => this.endWritableStreams(),
      () => this.kill(),
    );
  }

  kill(): void {
    this.shutdown.requestTerminate(
      () => this.endWritableStreams(),
      (sig) => killPortableProcess(this.child, sig),
    );
  }

  private wireStreams(): void {
    const { stdout, stderr } = this.child;
    if (stdout) {
      readBoundedLines({
        input: stdout,
        onLine: (line) => this.stdoutPacer.push(line),
        onOverflow: (bytes) => {
          process.stderr.write(
            `pi bridge: dropped a ${bytes}-byte stdout line\n`,
          );
        },
      });
    }

    if (stderr) {
      stderr.on("data", (chunk: Buffer | string) => {
        const text = typeof chunk === "string" ? chunk : chunk.toString();
        this.stderrTail = (this.stderrTail + text).slice(-STDERR_WINDOW_BYTES);
        process.stderr.write(`pi[${String(this.child.pid ?? "?")}]: ${text}`);
      });
    }

    const channelIn = this.child.stdio[3] as Readable | null | undefined;
    if (channelIn) {
      readBoundedLines({
        input: channelIn,
        onLine: (line) => {
          const parsed = parseJsonObjectLine(line);
          if (!parsed) return;
          this.channelTap?.recordInbound(parsed);
          this.config.onChannelMessage(parsed);
        },
        onOverflow: (bytes) => {
          process.stderr.write(
            `pi bridge: dropped a ${bytes}-byte channel line\n`,
          );
        },
      });
    }
  }

  private wireProcessLifecycle(
    notifyExit: (info: PiRpcChildExitInfo) => void,
  ): void {
    const finalize = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.exitInfo !== null) return;
      this.shutdown.markExited();
      const info: PiRpcChildExitInfo = {
        code,
        signal,
        stderrTail: this.stderrTail,
      };
      this.exitInfo = info;
      notifyExit(info);
      this.ledger.rejectAll(new PiRpcChildExitedError(info));
      this.config.onExit(info);
    };

    this.child.on("error", (err) => {
      this.stderrTail += err.message;
    });
    this.child.on("exit", finalize);
    this.child.on("close", finalize);
  }

  private endWritableStreams(): void {
    for (const stream of [this.child.stdin, this.channelOut]) {
      try {
        stream?.end();
      } catch {
        // Stream already closed.
      }
    }
  }

  private writeToStdin(payload: string): void {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed) return;
    stdin.write(payload);
  }

  private routeStdoutLine(line: string): void {
    const frame = parseJsonObjectLine(line);
    if (!frame) return;

    const frameType = frame["type"];
    if (frameType === "response") {
      if (typeof frame["id"] === "string") {
        this.ledger.complete(frame["id"], frame as unknown as PiRpcResponse);
      }
      return;
    }

    if (frameType === "extension_ui_request") {
      if (this.config.onExtensionUiRequest) {
        this.config.onExtensionUiRequest(frame);
      } else {
        this.respondToExtensionUi(frame["id"] as string | number, {
          cancelled: true,
        });
      }
      return;
    }

    if (typeof frameType === "string") {
      this.config.onEvent(frame);
    }
  }
}
