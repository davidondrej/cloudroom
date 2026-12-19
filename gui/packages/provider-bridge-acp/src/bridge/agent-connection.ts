// Synchronous `ps` snapshot must run before `child.kill()` reparents descendants to PID 1.
// oxlint-disable-next-line no-restricted-imports
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import {
  experimental_recordProviderChildIo,
  isClosedPipeError,
  spawnPortableProcess,
  terminateWindowsProcessTrees,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import type { z } from "zod";
import { ACP_PROTOCOL_VERSION, acpInitializeResultSchema } from "../wire.js";

const MAX_STDERR_LINES = 40;
const SIGKILL_GRACE_MS = 4_000;
const PS_TIMEOUT_MS = 2_000;

export interface AcpAgentRequestResponder {
  result(value: unknown): void;
  error(code: number, message: string): void;
}

export interface AcpAgentExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;
}

interface AgentConnectionConfig {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  recordThreadId: string | null;
  onNotification(method: string, params: unknown): void;
  onRequest(
    method: string,
    params: unknown,
    responder: AcpAgentRequestResponder,
  ): void;
  onExit(info: AcpAgentExitInfo): void;
}

interface OutboundRequestSpec<TResult> {
  method: string;
  params: unknown;
  resultSchema: z.ZodType<TResult>;
}

export interface AcpAgentConnection {
  request<TResult>(args: OutboundRequestSpec<TResult>): Promise<TResult>;
  notify(method: string, params: unknown): void;
  kill(options?: { tree?: boolean; descendants?: boolean }): Promise<void>;
  readonly exited: boolean;
  readonly pid?: number | undefined;
}

export class AcpAgentExitedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AcpAgentExitedError";
  }
}

export class AcpAgentResponseError extends Error {
  readonly code: number | undefined;
  readonly data: unknown;

  constructor(message: string, code: number | undefined, data?: unknown) {
    super(message);
    this.name = "AcpAgentResponseError";
    this.code = code;
    this.data = data;
  }
}

interface RawAgentError {
  code?: number;
  message?: string;
  data?: unknown;
}

interface RawWireMessage {
  id?: string | number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: RawAgentError;
}

interface InflightRpc {
  resolve(payload: unknown): void;
  reject(err: Error): void;
}

function describeErrorData(data: unknown): string | undefined {
  if (data === null || data === undefined) {
    return undefined;
  }
  if (typeof data === "string") {
    return data.trim().length > 0 ? data : undefined;
  }
  if (typeof data === "object" && "details" in data) {
    const details = (data as { details?: unknown }).details;
    if (typeof details === "string" && details.trim().length > 0) {
      return details;
    }
  }
  try {
    return JSON.stringify(data);
  } catch {
    return undefined;
  }
}

export function formatAgentError(error: RawAgentError): string {
  const headline =
    error.message ?? `ACP agent returned error code ${error.code ?? "unknown"}`;
  const extra = describeErrorData(error.data);
  return extra !== undefined ? `${headline}: ${extra}` : headline;
}

export function agentErrorHttpStatus(data: unknown): number | undefined {
  if (typeof data !== "object" || data === null) {
    return undefined;
  }
  const obj = data as Record<string, unknown>;
  const code = obj["http_status"] ?? obj["httpStatus"] ?? obj["status"];
  return typeof code === "number" && code >= 100 && code < 600
    ? code
    : undefined;
}

function decodeLine(raw: string): RawWireMessage | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
    ) {
      return parsed as RawWireMessage;
    }
  } catch {
    // Ignore non-JSON chatter from agent stdout.
  }
  return null;
}

function spawnAgentProcess(config: AgentConnectionConfig): ChildProcess {
  if (process.platform === "win32") {
    return spawnPortableProcess({
      command: config.command,
      args: config.args,
      cwd: config.cwd,
      env: config.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
  }
  return spawn(config.command, config.args, {
    cwd: config.cwd,
    env: config.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

export function killDescendants(pid: number): void {
  let psOut: string;
  try {
    // oxlint-disable-next-line bb/no-blocking-child-process-call
    psOut = execFileSync("ps", ["-A", "-o", "pid=,ppid="], {
      encoding: "utf8",
      timeout: PS_TIMEOUT_MS,
    });
  } catch {
    return;
  }
  const byParent = new Map<number, number[]>();
  for (const line of psOut.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) {
      continue;
    }
    const childPid = Number(parts[0]);
    const parentPid = Number(parts[1]);
    if (!Number.isFinite(childPid) || !Number.isFinite(parentPid)) {
      continue;
    }
    if (childPid <= 0 || parentPid <= 0) {
      continue;
    }
    const list = byParent.get(parentPid);
    if (list) {
      list.push(childPid);
    } else {
      byParent.set(parentPid, [childPid]);
    }
  }
  const visited = new Set<number>([pid]);
  const frontier: number[] = [pid];
  while (frontier.length > 0) {
    const current = frontier.pop()!;
    const kids = byParent.get(current);
    if (!kids) {
      continue;
    }
    for (const kid of kids) {
      if (visited.has(kid)) {
        continue;
      }
      visited.add(kid);
      frontier.push(kid);
      try {
        process.kill(kid, "SIGKILL");
      } catch {
        // Process already exited.
      }
    }
  }
}

export function createAcpAgentConnection(
  options: AgentConnectionConfig,
): AcpAgentConnection {
  const proc = spawnAgentProcess(options);
  experimental_recordProviderChildIo(proc, {
    threadId: options.recordThreadId,
  });

  const inflight = new Map<number, InflightRpc>();
  const stderrRing: string[] = [];
  let seq = 1;
  let closed = false;
  let shuttingDown = false;

  const exitSettled = new Promise<void>((resolve) => {
    proc.once("exit", () => resolve());
    proc.once("error", () => resolve());
  });

  function failAllInflight(err: Error): void {
    for (const entry of inflight.values()) {
      entry.reject(err);
    }
    inflight.clear();
  }

  function handleBrokenStdin(err: Error): void {
    if (closed) {
      return;
    }
    closed = true;
    const errno =
      "code" in err && typeof err.code === "string" ? ` (${err.code})` : "";
    const reason = `stdin closed${errno}: ${err.message}`;
    failAllInflight(
      new AcpAgentExitedError(`ACP agent "${options.command}" ${reason}`),
    );
    proc.kill("SIGKILL");
    const stderrTail = [...stderrRing, reason].join("\n");
    options.onExit({ code: null, signal: null, stderrTail });
  }

  function sendFrame(payload: object): void {
    if (shuttingDown) {
      return;
    }
    const stdin = proc.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      handleBrokenStdin(new Error("stdin is not writable"));
      return;
    }
    stdin.write(`${JSON.stringify(payload)}\n`);
  }

  proc.stdin?.on("error", (err) => {
    if (!isClosedPipeError(err)) {
      throw err;
    }
    if (shuttingDown) {
      proc.kill("SIGKILL");
      return;
    }
    handleBrokenStdin(err);
  });

  if (proc.stdout) {
    const reader = createInterface({ input: proc.stdout, terminal: false });
    reader.on("line", (rawLine) => {
      if (shuttingDown) {
        return;
      }
      const msg = decodeLine(rawLine);
      if (!msg) {
        return;
      }
      const hasId = typeof msg.id === "string" || typeof msg.id === "number";
      if (hasId && msg.method === undefined) {
        const key = typeof msg.id === "number" ? msg.id : Number(msg.id);
        const pending = inflight.get(key);
        if (!pending) {
          return;
        }
        inflight.delete(key);
        if (msg.error) {
          pending.reject(
            new AcpAgentResponseError(
              formatAgentError(msg.error),
              msg.error.code,
              msg.error.data,
            ),
          );
        } else {
          pending.resolve(msg.result);
        }
        return;
      }
      if (typeof msg.method !== "string") {
        return;
      }
      if (hasId) {
        const reqId = msg.id!;
        let answered = false;
        options.onRequest(msg.method, msg.params, {
          result(val) {
            if (answered) {
              return;
            }
            answered = true;
            sendFrame({ jsonrpc: "2.0", id: reqId, result: val ?? null });
          },
          error(code, message) {
            if (answered) {
              return;
            }
            answered = true;
            sendFrame({ jsonrpc: "2.0", id: reqId, error: { code, message } });
          },
        });
        return;
      }
      options.onNotification(msg.method, msg.params);
    });
  }

  if (proc.stderr) {
    const errReader = createInterface({ input: proc.stderr, terminal: false });
    errReader.on("line", (line) => {
      stderrRing.push(line);
      if (stderrRing.length > MAX_STDERR_LINES) {
        stderrRing.shift();
      }
    });
  }

  proc.on("error", (err) => {
    if (closed) {
      return;
    }
    closed = true;
    failAllInflight(
      new AcpAgentExitedError(
        `Failed to launch ACP agent "${options.command}": ${err.message}`,
        { cause: err },
      ),
    );
    options.onExit({ code: null, signal: null, stderrTail: err.message });
  });

  proc.on("exit", (code, signal) => {
    if (closed) {
      return;
    }
    closed = true;
    const stderrTail = stderrRing.join("\n");
    const suffix = stderrTail ? `: ${stderrTail}` : "";
    failAllInflight(
      new AcpAgentExitedError(
        `ACP agent "${options.command}" exited (code ${code ?? "null"}, signal ${signal ?? "null"})${suffix}`,
      ),
    );
    options.onExit({ code, signal, stderrTail });
  });

  return {
    pid: proc.pid,
    get exited() {
      return shuttingDown || closed;
    },

    request({ method, params, resultSchema }) {
      if (shuttingDown || closed) {
        return Promise.reject(
          new AcpAgentExitedError(
            `ACP agent "${options.command}" is not running`,
          ),
        );
      }
      const id = seq++;
      return new Promise((resolve, reject) => {
        inflight.set(id, {
          resolve(rawValue) {
            const parsed = resultSchema.safeParse(rawValue);
            if (parsed.success) {
              resolve(parsed.data);
            } else {
              reject(
                new Error(
                  `ACP agent returned an unexpected ${method} result: ${parsed.error.message}`,
                ),
              );
            }
          },
          reject,
        });
        sendFrame({ jsonrpc: "2.0", id, method, params });
      });
    },

    notify(method, params) {
      if (shuttingDown || closed) {
        return;
      }
      sendFrame({ jsonrpc: "2.0", method, params });
    },

    kill(killOpts) {
      if (shuttingDown || closed) {
        return exitSettled;
      }
      shuttingDown = true;
      failAllInflight(
        new AcpAgentExitedError(
          `ACP agent "${options.command}" is not running`,
        ),
      );
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGKILL");
        }
      }, SIGKILL_GRACE_MS);
      killTimer.unref();
      void exitSettled.then(() => clearTimeout(killTimer));

      if (killOpts?.descendants && process.platform !== "win32" && proc.pid) {
        killDescendants(proc.pid);
      }
      if (killOpts?.tree && process.platform === "win32" && proc.pid) {
        void terminateWindowsProcessTrees([proc.pid]);
      } else {
        proc.kill("SIGTERM");
      }
      return exitSettled;
    },
  };
}

export function requestAcpInitialize(
  connection: AcpAgentConnection,
  opts: { parameterizedModelPicker: boolean; fsAccess: boolean },
) {
  const capabilities = {
    fs: { readTextFile: opts.fsAccess, writeTextFile: opts.fsAccess },
    terminal: false,
    ...(opts.parameterizedModelPicker
      ? { _meta: { parameterizedModelPicker: true } }
      : {}),
  };
  return connection.request({
    method: "initialize",
    params: {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientInfo: { name: "bb", version: "1.0.0" },
      clientCapabilities: capabilities,
    },
    resultSchema: acpInitializeResultSchema,
  });
}
