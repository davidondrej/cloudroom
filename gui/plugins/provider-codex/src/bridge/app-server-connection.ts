import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { get } from "node:http";
import { createInterface, type Interface } from "node:readline";
import {
  experimental_killPortableProcess,
  experimental_recordProviderChildIo,
  experimental_spawnPortableProcess,
  isRecord,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { z } from "zod";

const MAX_STDERR_LINES = 40;
const EXIT_TO_CLOSE_GRACE_MS = 1_000;
const SIGKILL_AFTER_SIGTERM_MS = 4_000;
const POOL_CONNECT_TIMEOUT_MS = 10_000;

const BROKEN_PIPE_CODES = new Set(
  process.platform === "win32"
    ? ["EPIPE", "ERR_STREAM_DESTROYED", "EOF"]
    : ["EPIPE", "ERR_STREAM_DESTROYED"],
);

export interface CodexAppServerRequestResponder {
  result(value: unknown): void;
  error(code: number, message: string): void;
}

export interface CodexAppServerExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;
  spawnFailed: boolean;
}

export interface CodexAppServerConnection {
  request<TResult>(args: {
    method: string;
    params?: unknown;
    resultSchema: z.ZodType<TResult>;
    timeoutMs?: number;
  }): Promise<TResult>;
  kill(): Promise<void>;
  readonly exited: boolean;
  /** Shares its app-server with other chats. */
  readonly pooled: boolean;
}

export class CodexAppServerExitedError extends Error {
  readonly spawnFailed: boolean;
  readonly spawnErrorCode: string | null;

  constructor(
    message: string,
    options?: { spawnFailed?: boolean; spawnErrorCode?: string | null },
  ) {
    super(message);
    this.name = "CodexAppServerExitedError";
    this.spawnFailed = options?.spawnFailed ?? false;
    this.spawnErrorCode = options?.spawnErrorCode ?? null;
  }
}

interface ConnectionOptions {
  /** A shared app-server to use instead of starting one. */
  pooledChild?: ChildProcess | null;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  recordThreadId: string | null;
  onNotification(method: string, params: unknown): void;
  onRequest(
    method: string,
    params: unknown,
    responder: CodexAppServerRequestResponder,
  ): void;
  onExit(info: CodexAppServerExitInfo): void;
}

interface InFlightRpc {
  readonly settleValue: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout | null;
}

// Track every running child until exit so bridge shutdown waits for SIGKILL fallback (#607).
const activeAppServers = new Set<() => Promise<void>>();

export function killAllCodexAppServers(): Promise<void> {
  const kills = Array.from(activeAppServers, (stop) => stop());
  return Promise.all(kills).then(() => undefined);
}

function decodeJsonObjectLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function hasRpcId(value: unknown): value is string | number {
  return typeof value === "string" || typeof value === "number";
}

function isBrokenPipeError(error: Error): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return typeof code === "string" && BROKEN_PIPE_CODES.has(code);
}

class AppServerProcessConnection implements CodexAppServerConnection {
  readonly pooled: boolean;
  private readonly child: ChildProcess;
  private readonly callbacks: ConnectionOptions;
  private readonly inFlight = new Map<number, InFlightRpc>();
  private readonly stderrBuffer: string[] = [];
  private readonly exitDone: Promise<void>;
  private readonly stopRef: () => Promise<void>;
  private markExited!: () => void;

  private seq = 1;
  private closed = false;
  private spawnErrored = false;
  private spawnErrorCode: string | null = null;
  private stopping = false;
  private observedExit: {
    code: number | null;
    signal: NodeJS.Signals | null;
  } | null = null;
  private stdinFault: CodexAppServerExitedError | null = null;
  private closeTimer: NodeJS.Timeout | null = null;
  private stdoutReader: Interface | null = null;

  constructor(options: ConnectionOptions) {
    this.callbacks = options;
    this.exitDone = new Promise<void>((resolve) => {
      this.markExited = resolve;
    });
    this.stopRef = () => this.kill();

    this.pooled = Boolean(options.pooledChild);
    this.child =
      options.pooledChild ??
      (process.platform === "win32"
        ? experimental_spawnPortableProcess({
            command: options.command,
            args: options.args,
            cwd: options.cwd,
            env: options.env,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          })
        : spawn(options.command, options.args, {
            cwd: options.cwd,
            env: options.env,
            stdio: ["pipe", "pipe", "pipe"],
          }));

    experimental_recordProviderChildIo(this.child, {
      threadId: options.recordThreadId,
    });
    activeAppServers.add(this.stopRef);
    this.attachStreams();
    this.attachLifecycle();
  }

  get exited(): boolean {
    return this.closed || this.stdinFault !== null;
  }

  request<TResult>(args: {
    method: string;
    params?: unknown;
    resultSchema: z.ZodType<TResult>;
    timeoutMs?: number;
  }): Promise<TResult> {
    if (this.closed) {
      const stderrTail = this.stderrBuffer.join("\n");
      return Promise.reject(
        new CodexAppServerExitedError(
          `codex app-server is not running${stderrTail ? `: ${stderrTail}` : ""}`,
          {
            spawnFailed: this.spawnErrored,
            spawnErrorCode: this.spawnErrorCode,
          },
        ),
      );
    }
    if (this.stdinFault !== null) {
      return Promise.reject(this.stdinFault);
    }

    const requestId = this.seq;
    this.seq += 1;

    return new Promise<TResult>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      if (args.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.inFlight.delete(requestId);
          reject(
            new Error(
              `codex app-server did not answer ${args.method} within ${args.timeoutMs}ms`,
            ),
          );
        }, args.timeoutMs);
        timer.unref?.();
      }

      this.inFlight.set(requestId, {
        timer,
        reject,
        settleValue: (raw) => {
          const parsed = args.resultSchema.safeParse(raw);
          if (parsed.success) {
            resolve(parsed.data);
          } else {
            reject(
              new Error(
                `codex app-server returned an unexpected ${args.method} result: ${parsed.error.message}`,
              ),
            );
          }
        },
      });

      this.sendJson({
        jsonrpc: "2.0",
        id: requestId,
        method: args.method,
        params: args.params,
      });
    });
  }

  kill(): Promise<void> {
    if (this.closed || this.stopping) return this.exitDone;
    this.stopping = true;
    if (this.pooled) this.child.kill();

    const killTimer = setTimeout(() => {
      if (!this.closed) {
        experimental_killPortableProcess(this.child, "SIGKILL");
      }
    }, SIGKILL_AFTER_SIGTERM_MS);
    killTimer.unref?.();

    experimental_killPortableProcess(this.child, "SIGTERM");
    return this.exitDone;
  }

  private attachStreams(): void {
    if (this.child.stdout) {
      this.stdoutReader = createInterface({
        input: this.child.stdout,
        terminal: false,
      });
      this.stdoutReader.on("line", (line) => this.handleStdoutLine(line));
      // A socket error reaches stdin's handler too, and its close follows.
      if (this.pooled) this.stdoutReader.on("error", () => undefined);
    }

    if (this.child.stderr) {
      const stderrReader = createInterface({
        input: this.child.stderr,
        terminal: false,
      });
      stderrReader.on("line", (line) => this.recordStderr(line));
    }

    this.child.stdin?.on("error", (err) => {
      if (!this.pooled && !isBrokenPipeError(err)) throw err;
      this.failStdin(err);
    });
  }

  private attachLifecycle(): void {
    this.child.on("error", (err) => {
      this.spawnErrored = true;
      const code = (err as NodeJS.ErrnoException).code;
      this.spawnErrorCode = typeof code === "string" ? code : null;
      this.recordStderr(err.message);
      this.finishExit({ code: null, signal: null });
    });

    this.child.on("exit", (code, signal) => {
      this.observedExit = { code: code ?? null, signal: signal ?? null };
      this.closeTimer = setTimeout(() => {
        this.finishExit(this.observedExit ?? { code: null, signal: null });
      }, EXIT_TO_CLOSE_GRACE_MS);
      this.closeTimer.unref?.();
    });

    this.child.on("close", (code, signal) => {
      if (this.pooled)
        this.recordStderr("pooled codex app-server disconnected");
      this.finishExit(
        this.observedExit ?? { code: code ?? null, signal: signal ?? null },
      );
    });
  }

  private recordStderr(line: string): void {
    this.stderrBuffer.push(line);
    if (this.stderrBuffer.length > MAX_STDERR_LINES) {
      this.stderrBuffer.shift();
    }
  }

  private failStdin(error: Error): void {
    if (this.closed || this.observedExit !== null || this.stdinFault !== null)
      return;
    const code = (error as NodeJS.ErrnoException).code;
    const tag = typeof code === "string" ? ` (${code})` : "";
    const detail = `stdin failed${tag}: ${error.message}`;
    this.stdinFault = new CodexAppServerExitedError(
      `codex app-server ${detail}`,
    );
    this.recordStderr(detail);
    this.stopping = true;
    experimental_killPortableProcess(this.child, "SIGKILL");
  }

  private sendJson(payload: object): void {
    if (this.stdinFault !== null) return;
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      if (this.observedExit === null) {
        this.failStdin(new Error("stdin is not writable"));
      }
      return;
    }
    stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private handleStdoutLine(line: string): void {
    if (this.closed) return;
    const msg = decodeJsonObjectLine(line);
    if (!msg) return;

    const id = msg.id;
    const method = msg.method;

    if (hasRpcId(id) && method === undefined) {
      this.handleRpcResponse(id, msg);
      return;
    }

    if (typeof method !== "string") return;

    if (hasRpcId(id)) {
      this.dispatchInboundRequest(id, method, msg.params);
      return;
    }

    this.callbacks.onNotification(method, msg.params);
  }

  private handleRpcResponse(
    id: string | number,
    msg: Record<string, unknown>,
  ): void {
    const key = typeof id === "number" ? id : Number(id);
    const entry = this.inFlight.get(key);
    if (!entry) return;
    this.inFlight.delete(key);
    if (entry.timer !== null) clearTimeout(entry.timer);

    if ("error" in msg && msg.error !== undefined && msg.error !== null) {
      const errObj = isRecord(msg.error) ? msg.error : null;
      const errMsg =
        errObj !== null
          ? typeof errObj.message === "string"
            ? errObj.message
            : `codex app-server returned error code ${String(errObj.code ?? "unknown")}`
          : String(msg.error);
      entry.reject(new Error(errMsg));
      return;
    }

    entry.settleValue(msg.result);
  }

  private dispatchInboundRequest(
    id: string | number,
    method: string,
    params: unknown,
  ): void {
    let answered = false;
    const responder: CodexAppServerRequestResponder = {
      result: (value) => {
        if (answered || this.closed) return;
        answered = true;
        this.sendJson({ jsonrpc: "2.0", id, result: value ?? null });
      },
      error: (code, message) => {
        if (answered || this.closed) return;
        answered = true;
        this.sendJson({ jsonrpc: "2.0", id, error: { code, message } });
      },
    };
    this.callbacks.onRequest(method, params, responder);
  }

  private finishExit(status: {
    code: number | null;
    signal: NodeJS.Signals | null;
  }): void {
    if (this.closed) return;
    this.closed = true;

    if (this.closeTimer !== null) {
      clearTimeout(this.closeTimer);
      this.closeTimer = null;
    }

    activeAppServers.delete(this.stopRef);
    this.stdoutReader?.close();
    this.child.stdout?.destroy();
    this.child.stderr?.destroy();

    const stderrTail = this.stderrBuffer.join("\n");
    const exitError = new CodexAppServerExitedError(
      `codex app-server exited (code ${status.code ?? "null"}, signal ${status.signal ?? "null"})${
        stderrTail ? `: ${stderrTail}` : ""
      }`,
      {
        spawnFailed: this.spawnErrored,
        spawnErrorCode: this.spawnErrorCode,
      },
    );

    for (const pending of this.inFlight.values()) {
      if (pending.timer !== null) clearTimeout(pending.timer);
      pending.reject(exitError);
    }
    this.inFlight.clear();

    try {
      this.callbacks.onExit({
        code: status.code,
        signal: status.signal,
        stderrTail,
        spawnFailed: this.spawnErrored,
      });
    } finally {
      this.markExited();
    }
  }
}

export function createCodexAppServerConnection(
  options: ConnectionOptions,
): CodexAppServerConnection {
  return new AppServerProcessConnection(options);
}

/**
 * Joins the host's shared app-server for this key (see codex-app-server-pool.ts), or null to start an own one. The socket
 * carries the same JSON lines as a child's stdio, so it is passed on in the shape of a child process.
 */
export function connectPooledAppServer(
  url: string,
  token: string,
): Promise<ChildProcess | null> {
  return new Promise((resolve) => {
    get(url, {
      agent: false,
      headers: {
        authorization: `Bearer ${token}`,
        connection: "Upgrade",
        upgrade: "codex",
      },
      signal: AbortSignal.timeout(POOL_CONNECT_TIMEOUT_MS),
    })
      .on("error", () => resolve(null))
      .on("response", (refusal) => {
        refusal.resume();
        resolve(null);
      })
      .on("upgrade", (_response, socket, head) => {
        if (head.length > 0) socket.unshift(head);
        const child = Object.assign(new EventEmitter(), {
          stdin: socket,
          stdout: socket,
          stderr: null,
          kill: () => socket.destroy(),
        });
        socket.on("close", () => child.emit("close", null, null));
        resolve(child as unknown as ChildProcess);
      });
  });
}
