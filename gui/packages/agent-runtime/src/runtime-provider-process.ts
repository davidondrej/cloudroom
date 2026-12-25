import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { isAbsolute, join, resolve, win32 } from "node:path";
import {
  createPluginProcessTempDir,
  isPathWithinDirectory,
  nodeOnPath,
  normalizeWindowsEnv,
  sanitizeInheritedChildProcessEnv,
  killProcessGroup,
  spawnPortablePipedProcess,
  stopProcessGroupLeaderFirst,
  supportsProcessGroups,
  type ProcessStopResult,
  withoutSecureTransportCurl,
} from "@cloudroom/process-utils";
import type { BridgeProtocolAdapter } from "./bridge-protocol-adapter.js";
import type { CreateBridgeAdapterOptions } from "./provider-adapter.js";
import { createProviderForId } from "./provider-registry.js";
import {
  ignoredJsonRpcResultSchema,
  PROVIDER_BRIDGE_RECORD_DIR_ENV,
  readBoundedLines,
  type PendingJsonRpcRequest,
  sendJsonRpcRequest,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import type { RuntimeProviderIdentityState } from "./runtime-thread-identity.js";
import type {
  AgentRuntimeBridgeLaunch,
  AgentRuntimeOptions,
  AgentRuntimeProcessExitThreadState,
  AgentRuntimeSkillRoot,
} from "./types.js";

export interface RuntimeProviderProcess {
  adapter: BridgeProtocolAdapter;
  child: ChildProcess;
  expectedShutdownExpectations: number;
  exitFinalized: Promise<void>;
  identity: RuntimeProviderIdentityState;
  interactiveRequestScope: string;
  pending: Map<string | number, PendingJsonRpcRequest>;
  processKey: string;
  providerId: string;
  stderrLineTail: Buffer;
  stderrTail: Buffer;
  tempDir: string;
}

interface RuntimeProviderProcessLineArgs {
  line: string;
  providerProcess: RuntimeProviderProcess;
}

interface RuntimeProviderProcessManagerArgs {
  additionalWorkspaceWriteRoots: readonly string[];
  createAdapter?: (
    providerId: string,
    options: CreateBridgeAdapterOptions,
  ) => BridgeProtocolAdapter;
  bridgeBundleDir: string | undefined;
  bridgeNodeEnv?: Record<string, string>;
  bridgeNodeExecutablePath?: string;
  captureThreadExitState: (
    threadId: string,
  ) => AgentRuntimeProcessExitThreadState;
  createProviderIdentityState: (
    providerId: string,
  ) => RuntimeProviderIdentityState;
  env: Record<string, string> | undefined;
  getNextRequestId: () => number;
  handleStdoutLine: (args: RuntimeProviderProcessLineArgs) => void;
  onProcessExit: AgentRuntimeOptions["onProcessExit"];
  onProviderThreadDetached: (threadId: string) => void;
  onStderr: AgentRuntimeOptions["onStderr"];
  onWarning: AgentRuntimeOptions["onWarning"];
  skillRoots: readonly AgentRuntimeSkillRoot[];
  workspacePath: string;
}

interface EnsureRuntimeProviderArgs {
  bridgeLaunch: AgentRuntimeBridgeLaunch;
  processKey: string;
  providerId: string;
}

interface RequireRuntimeProviderProcessArgs {
  processKey: string;
  providerId: string;
}

interface ShutdownRuntimeProviderArgs {
  processKey: string;
  providerId: string;
  timeoutMs?: number;
}

interface CleanupFailedStartupArgs {
  processKey: string;
  providerId: string;
  providerProcess: RuntimeProviderProcess;
  startupError: Error;
}

interface TerminateProviderProcessArgs {
  providerProcess: RuntimeProviderProcess;
  timeoutMs?: number;
}

interface SpawnProviderArgs {
  adapter: BridgeProtocolAdapter;
  tempDir: string;
  processKey: string;
  providerId: string;
}

interface ProviderProcessExitStatus {
  code: number | null;
  signal: string | null;
}

interface ProviderProcessExitedErrorArgs {
  providerId: string;
  status: ProviderProcessExitStatus;
  stderrTail: Buffer;
}

const PROVIDER_STDERR_TAIL_MAX_BYTES = 4_000;
const PROVIDER_PROCESS_CLOSE_GRACE_MS = 1_000;

class ProviderProcessExitedError extends Error {
  constructor(args: ProviderProcessExitedErrorArgs) {
    const stderr = formatProviderStderr(args.stderrTail);
    super(
      `Provider "${args.providerId}" exited unexpectedly (${formatProviderProcessExitStatus(args.status)})` +
        (stderr ? `\nstderr: ${stderr}` : ""),
    );
    this.name = "ProviderProcessExitedError";
  }
}

export class RuntimeProviderProcessManager {
  private readonly args: RuntimeProviderProcessManagerArgs;
  private readonly processes = new Map<string, RuntimeProviderProcess>();
  private readonly providerStarting = new Map<string, Promise<void>>();
  private readonly providerRetiring = new Map<string, Promise<void>>();
  private readonly currentProcessKeyByProviderId = new Map<string, string>();
  private shuttingDown = false;
  /** Each provider's own newer skill catalog; the runtime's start roots otherwise. */
  private readonly providerSkillRoots = new Map<
    string,
    readonly AgentRuntimeSkillRoot[]
  >();
  private skillRootsResend: Promise<void> = Promise.resolve();

  constructor(args: RuntimeProviderProcessManagerArgs) {
    this.args = args;
  }

  /**
   * A provider's newer skill catalog for a busy runtime (#4264): only that
   * provider's bridges get it, running ones now and later ones at start, one
   * re-send at a time so the newest wins. Rejects when a bridge did not take it.
   */
  configureSkillRoots(args: {
    providerId: string;
    roots: readonly AgentRuntimeSkillRoot[];
  }): Promise<void> {
    this.providerSkillRoots.set(args.providerId, args.roots);
    const resend = this.skillRootsResend.then(() =>
      this.resendSkillRoots(args.providerId),
    );
    this.skillRootsResend = resend.catch(() => undefined);
    return resend;
  }

  private skillRootsFor(providerId: string): readonly AgentRuntimeSkillRoot[] {
    return this.providerSkillRoots.get(providerId) ?? this.args.skillRoots;
  }

  private async resendSkillRoots(providerId: string): Promise<void> {
    const failures: string[] = [];
    for (const providerProcess of [...this.processes.values()]) {
      if (providerProcess.providerId !== providerId) continue;
      // A bridge still starting may have read the older roots: send after it is up.
      await this.providerStarting
        .get(providerProcess.processKey)
        ?.catch(() => undefined);
      if (
        this.shuttingDown ||
        this.processes.get(providerProcess.processKey) !== providerProcess ||
        this.providerRetiring.has(providerProcess.processKey) ||
        hasChildProcessExited(providerProcess.child)
      ) {
        continue;
      }
      try {
        await this.sendSkillRoots(providerProcess);
      } catch (error) {
        failures.push(
          `${providerProcess.providerId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (failures.length > 0) {
      throw new Error(`Skill catalog not re-sent to ${failures.join("; ")}`);
    }
  }

  private async sendSkillRoots(
    providerProcess: RuntimeProviderProcess,
  ): Promise<void> {
    const plan = providerProcess.adapter.buildCommandPlan({
      type: "skills/configure",
      skillRoots: this.skillRootsFor(providerProcess.providerId),
    });
    if (plan.kind !== "request") return;
    await sendJsonRpcRequest({
      child: providerProcess.child,
      message: plan,
      pending: providerProcess.pending,
      getNextId: this.args.getNextRequestId,
      resultSchema: ignoredJsonRpcResultSchema,
    });
  }

  async ensureProvider(args: EnsureRuntimeProviderArgs): Promise<void> {
    if (this.shuttingDown) return;
    const retirement = this.providerRetiring.get(args.processKey);
    if (retirement !== undefined) {
      await retirement;
      if (this.shuttingDown) return;
    }

    const existing = this.providerStarting.get(args.processKey);
    if (existing) {
      await existing;
      return;
    }

    const existingProcess = this.processes.get(args.processKey);
    if (existingProcess !== undefined) {
      if (!hasChildProcessExited(existingProcess.child)) return;
      await existingProcess.exitFinalized;
      if (this.shuttingDown) return;

      const concurrentStart = this.providerStarting.get(args.processKey);
      if (concurrentStart !== undefined) {
        await concurrentStart;
        return;
      }
      if (this.processes.has(args.processKey)) return;
    }

    const startPromise = (async () => {
      // The bridge cleans its temp folder up on SIGTERM, but on Windows
      // SIGTERM is TerminateProcess and no cleanup runs there. So the runtime
      // makes the folder, and on Windows removes it once a stop confirms the
      // bridge and all its children are gone (#1578).
      const tempDir = await createPluginProcessTempDir({
        prefix: "bb-provider-bridge",
        dataDir: args.bridgeLaunch.dataDir,
      });
      if (this.shuttingDown) return removeTempDir(tempDir);
      let providerProcess: RuntimeProviderProcess;
      try {
        const adapter = this.getAdapter(
          args.providerId,
          args.bridgeLaunch,
          tempDir,
        );
        providerProcess = this.spawnProvider({
          adapter,
          processKey: args.processKey,
          providerId: args.providerId,
          tempDir,
        });
      } catch (error) {
        await removeTempDir(tempDir);
        throw error;
      }
      const { adapter } = providerProcess;

      try {
        if (hasChildProcessExited(providerProcess.child)) {
          const stderr = formatProviderStderr(
            providerProcess.stderrTail,
          )?.slice(0, 500);
          throw new Error(
            `Provider "${args.providerId}" exited during startup with ${formatChildProcessExitStatus(providerProcess.child)}` +
              (stderr ? `\nstderr: ${stderr}` : ""),
          );
        }

        for (const request of adapter.buildPostInitializeRequests()) {
          try {
            const result = await sendJsonRpcRequest({
              child: providerProcess.child,
              message: request.plan,
              pending: providerProcess.pending,
              getNextId: this.args.getNextRequestId,
              resultSchema: ignoredJsonRpcResultSchema,
            });
            request.onResult(result);
          } catch (error) {
            if (this.shuttingDown) return;
            if (request.required) throw error;
          }
        }

        if (this.skillRootsFor(args.providerId).length > 0) {
          await this.sendSkillRoots(providerProcess);
        }
      } catch (startupError) {
        if (this.shuttingDown) return;
        await this.cleanupFailedStartup({
          processKey: args.processKey,
          providerId: args.providerId,
          providerProcess,
          startupError:
            startupError instanceof Error
              ? startupError
              : new Error(String(startupError)),
        });
        throw startupError;
      }
    })();

    this.providerStarting.set(args.processKey, startPromise);
    try {
      await startPromise;
    } finally {
      if (this.providerStarting.get(args.processKey) === startPromise) {
        this.providerStarting.delete(args.processKey);
      }
    }
    await this.retireStaleBridgeProcesses(args);
  }

  private async retireStaleBridgeProcesses(
    args: EnsureRuntimeProviderArgs,
  ): Promise<void> {
    this.currentProcessKeyByProviderId.set(args.providerId, args.processKey);
    const staleKeys = [...this.processes.entries()]
      .filter(
        ([processKey, providerProcess]) =>
          processKey !== args.processKey &&
          providerProcess.providerId === args.providerId &&
          providerProcess.identity.threadIds.size === 0,
      )
      .map(([processKey]) => processKey);

    for (const processKey of staleKeys) {
      await this.shutdownProvider({ processKey, providerId: args.providerId });
    }
  }

  requireProviderProcess(
    args: RequireRuntimeProviderProcessArgs,
  ): RuntimeProviderProcess {
    const providerProcess = this.processes.get(args.processKey);
    if (!providerProcess) {
      throw new Error(`Provider "${args.providerId}" is not running`);
    }
    if (hasChildProcessExited(providerProcess.child)) {
      throw new Error(
        `Provider "${args.providerId}" has exited (${formatChildProcessExitStatus(providerProcess.child)})`,
      );
    }
    return providerProcess;
  }

  listRunningProviders(): string[] {
    return [
      ...new Set(
        [...this.processes.values()]
          .filter((proc) => !hasChildProcessExited(proc.child))
          .map((proc) => proc.providerId),
      ),
    ];
  }

  async shutdownIdleMaintenanceProviders(): Promise<void> {
    if (this.shuttingDown) return;
    const idle = [...this.processes.entries()]
      .filter(
        ([, providerProcess]) =>
          providerProcess.identity.threadIds.size === 0 &&
          !hasChildProcessExited(providerProcess.child),
      )
      .map(([processKey, providerProcess]) => ({
        processKey,
        providerId: providerProcess.providerId,
      }));
    await Promise.all(idle.map((args) => this.shutdownProvider(args)));
  }

  async shutdownProvider(args: ShutdownRuntimeProviderArgs): Promise<void> {
    const existingRetirement = this.providerRetiring.get(args.processKey);
    if (existingRetirement !== undefined) return existingRetirement;

    const providerProcess = this.processes.get(args.processKey);
    if (!providerProcess) {
      return;
    }

    if (hasChildProcessExited(providerProcess.child)) {
      await providerProcess.exitFinalized;
      return;
    }

    providerProcess.expectedShutdownExpectations += 1;
    const retirement = this.terminateProviderProcess({
      providerProcess,
      timeoutMs: args.timeoutMs,
    }).then(async () => {
      if (hasChildProcessExited(providerProcess.child)) {
        await providerProcess.exitFinalized;
      }
    });
    this.providerRetiring.set(args.processKey, retirement);
    await retirement.finally(() => {
      if (this.providerRetiring.get(args.processKey) === retirement) {
        this.providerRetiring.delete(args.processKey);
      }
    });
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const shutdownPromises: Promise<void>[] = [];

    for (const [processKey, providerProcess] of this.processes) {
      if (!hasChildProcessExited(providerProcess.child)) {
        shutdownPromises.push(
          stopProcessGroupLeaderFirst({
            child: providerProcess.child,
            timeoutMs: 5000,
            killGraceMs: 0,
          }).then((result) => this.afterStop(providerProcess, result)),
        );
      }
      for (const [, pending] of providerProcess.pending) {
        pending.reject(new Error("Runtime shutting down"));
      }
      providerProcess.pending.clear();

      for (const threadId of providerProcess.identity.threadIds) {
        this.args.onProviderThreadDetached(threadId);
      }
      this.processes.delete(processKey);
    }

    await Promise.all(shutdownPromises);
  }

  private getAdapter(
    providerId: string,
    bridgeLaunch: AgentRuntimeBridgeLaunch,
    bridgeTempDir: string,
  ): BridgeProtocolAdapter {
    const adapterOptions = {
      additionalWorkspaceWriteRoots: this.args.additionalWorkspaceWriteRoots,
      bridgeLaunch,
      bridgeBundleDir: this.args.bridgeBundleDir,
      bridgeTempDir,
      ...(this.args.bridgeNodeEnv !== undefined
        ? { bridgeNodeEnv: this.args.bridgeNodeEnv }
        : {}),
      ...(this.args.bridgeNodeExecutablePath !== undefined
        ? { bridgeNodeExecutablePath: this.args.bridgeNodeExecutablePath }
        : {}),
    };

    return (this.args.createAdapter ?? createProviderForId)(
      providerId,
      adapterOptions,
    );
  }

  // Smart App Control or an IT policy can stop Windows from starting
  // Cloudroom.exe; Node throws spawn EPERM or UNKNOWN right away. Run the
  // bridge on Node.js instead, like room-cli does (#1583, #2787).
  private spawnBridge(
    providerId: string,
    request: Parameters<typeof spawnPortablePipedProcess>[0],
  ): ReturnType<typeof spawnPortablePipedProcess> {
    try {
      return spawnPortablePipedProcess(request);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        process.platform !== "win32" ||
        (code !== "EPERM" && code !== "UNKNOWN")
      ) {
        throw error;
      }
      const blocked = `Windows blocked ${win32.basename(request.command)} from starting provider "${providerId}" (spawn ${code}). Smart App Control or an IT policy can do this`;
      // Only node.exe in a fully qualified PATH folder outside the workspace,
      // started as is: never a .cmd shim or project file that could run code.
      const env = normalizeWindowsEnv(request.env ?? process.env);
      const real = (path: string) => {
        try {
          return realpathSync.native(path);
        } catch {
          return resolve(path);
        }
      };
      const workspace = real(request.cwd ?? process.cwd());
      const node = nodeOnPath({
        ...env,
        PATH: (env.PATH ?? process.env.PATH ?? "")
          .split(";")
          .filter(
            (dir) =>
              !isPathWithinDirectory(
                workspace,
                real(dir.replace(/^"(.*)"$/u, "$1")),
              ),
          )
          .join(";"),
      });
      // The same checks again on the file a link points to.
      let file: string | undefined;
      try {
        file = node === undefined ? undefined : realpathSync.native(node);
      } catch {}
      let failure = `${blocked}, and no usable node.exe was found on PATH to try instead.`;
      const blockedToo = (nodeError: unknown) =>
        `${blocked}, and Windows blocked node.exe too (spawn ${(nodeError as NodeJS.ErrnoException).code}).`;
      if (
        file !== undefined &&
        isAbsolute(file) &&
        /(^|[\\/])node\.exe$/iu.test(file) &&
        !isPathWithinDirectory(workspace, file)
      ) {
        this.args.onWarning?.(`${blocked}. Trying Node.js instead.`);
        try {
          const child = spawn(file, request.args, {
            cwd: request.cwd,
            detached: request.detached,
            env,
            shell: false,
            stdio: "pipe",
            windowsHide: true,
          });
          // EACCES, ENOENT and the like arrive as an event, not a throw.
          child.once("error", (nodeError: NodeJS.ErrnoException) => {
            if (nodeError.syscall?.startsWith("spawn")) {
              this.args.onWarning?.(blockedToo(nodeError));
            }
          });
          return child;
        } catch (nodeError) {
          failure = blockedToo(nodeError);
        }
      }
      this.args.onWarning?.(failure);
      throw new Error(failure, { cause: error });
    }
  }

  private spawnProvider(args: SpawnProviderArgs): RuntimeProviderProcess {
    if (workspaceDirectoryMissingSync(this.args.workspacePath)) {
      throw missingWorkspaceFolderError(this.args.workspacePath);
    }
    const processConfig = args.adapter.process;
    // After the login shell's env (this.args.env), which carries the app's CURL_SSL_BACKEND too.
    const env: NodeJS.ProcessEnv = withoutSecureTransportCurl({
      ...sanitizeInheritedChildProcessEnv({ env: process.env }),
      ...this.args.env,
      ...processConfig.env,
    });
    const recordRoot = env[PROVIDER_BRIDGE_RECORD_DIR_ENV];
    if (recordRoot !== undefined && recordRoot !== "") {
      env[PROVIDER_BRIDGE_RECORD_DIR_ENV] = join(recordRoot, args.providerId);
    }

    const child = this.spawnBridge(args.providerId, {
      command: processConfig.command,
      args: processConfig.args,
      cwd: this.args.workspacePath,
      detached: supportsProcessGroups(),
      env,
    });
    let finalizeExit: () => void = () => undefined;
    const exitFinalized = new Promise<void>((resolve) => {
      finalizeExit = resolve;
    });

    const providerProcess: RuntimeProviderProcess = {
      child,
      adapter: args.adapter,
      expectedShutdownExpectations: 0,
      exitFinalized,
      interactiveRequestScope: randomUUID(),
      identity: this.args.createProviderIdentityState(args.providerId),
      pending: new Map(),
      processKey: args.processKey,
      providerId: args.providerId,
      stderrLineTail: Buffer.alloc(0),
      stderrTail: Buffer.alloc(0),
      tempDir: args.tempDir,
    };

    readBoundedLines({
      input: child.stdout,
      onLine: (line) => {
        if (
          this.shuttingDown ||
          !this.isCurrentProviderProcess({ providerProcess })
        ) {
          return;
        }
        this.args.handleStdoutLine({
          line,
          providerProcess,
        });
      },
      onOverflow: (bytes) => {
        this.args.onStderr?.(
          `Discarded an oversized JSON-RPC line (${bytes} bytes) from provider "${args.providerId}".`,
        );
      },
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (
        this.shuttingDown ||
        !this.isCurrentProviderProcess({ providerProcess })
      ) {
        return;
      }
      consumeProviderStderrChunk({
        chunk,
        onLine: this.args.onStderr,
        providerProcess,
      });
    });
    child.stderr.on("end", () => {
      if (
        this.shuttingDown ||
        !this.isCurrentProviderProcess({ providerProcess }) ||
        providerProcess.stderrLineTail.length === 0
      ) {
        return;
      }
      this.args.onStderr?.(decodeStderrLine(providerProcess.stderrLineTail));
      providerProcess.stderrLineTail = Buffer.alloc(0);
    });

    child.on("error", (err) => {
      this.handleProviderProcessError({
        err,
        providerId: args.providerId,
        providerProcess,
      });
    });
    let exitStatus: ProviderProcessExitStatus | null = null;
    let closeGraceTimer: NodeJS.Timeout | null = null;
    let exitHandled = false;
    const handleExit = (status: ProviderProcessExitStatus): void => {
      if (exitHandled) return;
      exitHandled = true;
      if (closeGraceTimer !== null) {
        clearTimeout(closeGraceTimer);
      }
      try {
        this.handleProviderProcessExit({
          code: status.code,
          providerId: args.providerId,
          providerProcess,
          signal: status.signal,
        });
      } finally {
        finalizeExit();
      }
    };

    child.on("exit", (code, signal) => {
      const status = {
        code: code ?? null,
        signal: signal ?? null,
      };
      exitStatus = status;
      closeGraceTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        handleExit(status);
      }, PROVIDER_PROCESS_CLOSE_GRACE_MS);
      closeGraceTimer.unref();
    });
    child.on("close", (code, signal) => {
      handleExit(
        exitStatus ?? {
          code: code ?? null,
          signal: signal ?? null,
        },
      );
    });

    this.processes.set(args.processKey, providerProcess);
    return providerProcess;
  }

  private async cleanupFailedStartup(
    args: CleanupFailedStartupArgs,
  ): Promise<void> {
    if (this.processes.get(args.processKey) !== args.providerProcess) {
      return;
    }

    this.processes.delete(args.processKey);
    args.providerProcess.expectedShutdownExpectations += 1;
    for (const [, pending] of args.providerProcess.pending) {
      pending.reject(args.startupError);
    }
    args.providerProcess.pending.clear();

    await this.terminateProviderProcess({
      providerProcess: args.providerProcess,
    });
  }

  private async terminateProviderProcess(
    args: TerminateProviderProcessArgs,
  ): Promise<void> {
    if (hasChildProcessExited(args.providerProcess.child)) {
      return;
    }

    await this.afterStop(
      args.providerProcess,
      await stopProcessGroupLeaderFirst({
        child: args.providerProcess.child,
        timeoutMs: args.timeoutMs ?? 5000,
        killGraceMs: 1000,
      }),
    );
  }

  // A child that outlived the bridge may still run files from its temp folder
  // (Codex's Command Guard), so it goes only once taskkill /T ended the tree
  // and the bridge exited. A bridge that died on its own keeps it, as before
  // #1578. Not on POSIX: the bridge's own cleanup runs there, and a confirmed
  // stop does not cover a child in its own process group.
  private async afterStop(
    providerProcess: RuntimeProviderProcess,
    result: ProcessStopResult,
  ): Promise<void> {
    this.reportUnconfirmedStop(result);
    if (
      process.platform === "win32" &&
      result.treeTermination === "confirmed"
    ) {
      await removeTempDir(providerProcess.tempDir);
    }
  }

  // Windows can't always confirm a process tree ended (taskkill failed, or
  // the root didn't exit). Say so instead of reporting a clean stop.
  private reportUnconfirmedStop(result: ProcessStopResult): void {
    if (
      process.platform === "win32" &&
      result.treeTermination !== "confirmed"
    ) {
      this.args.onStderr?.(
        "Provider process stop could not be confirmed; some of its processes may still be running",
      );
    }
  }

  private handleProviderProcessError(args: ProviderProcessErrorArgs): void {
    if (this.shuttingDown) return;
    if (!this.isCurrentProviderProcess(args)) return;
    const expected = consumeExpectedProviderProcessShutdown(
      args.providerProcess,
    );
    this.processes.delete(args.providerProcess.processKey);
    const isMissingWorkspace =
      (args.err as NodeJS.ErrnoException).code === "ENOENT" &&
      workspaceDirectoryMissingSync(this.args.workspacePath);
    const message = args.err.message;
    for (const [, pending] of args.providerProcess.pending) {
      pending.reject(
        isMissingWorkspace
          ? missingWorkspaceFolderError(this.args.workspacePath)
          : new Error(`Provider "${args.providerId}" failed to start: ${message}`),
      );
    }
    args.providerProcess.pending.clear();

    this.args.onProcessExit?.({
      providerId: args.providerId,
      threads: [...args.providerProcess.identity.threadIds].map((threadId) =>
        this.args.captureThreadExitState(threadId),
      ),
      code: null,
      expected,
      signal: null,
      stderr: null,
    });
  }

  private handleProviderProcessExit(args: ProviderProcessExitArgs): void {
    if (this.shuttingDown) return;
    if (!this.isCurrentProviderProcess(args)) return;
    const expected = consumeExpectedProviderProcessShutdown(
      args.providerProcess,
    );
    this.processes.delete(args.providerProcess.processKey);
    if (!expected) {
      killProcessGroup({
        child: args.providerProcess.child,
        signal: "SIGTERM",
      });
    }
    const threadIds = [...args.providerProcess.identity.threadIds];
    const threads = threadIds.map((threadId) =>
      this.args.captureThreadExitState(threadId),
    );
    for (const threadId of threadIds) {
      this.args.onProviderThreadDetached(threadId);
    }
    for (const [, pending] of args.providerProcess.pending) {
      pending.reject(
        new ProviderProcessExitedError({
          providerId: args.providerId,
          status: { code: args.code, signal: args.signal },
          stderrTail: args.providerProcess.stderrTail,
        }),
      );
    }
    args.providerProcess.pending.clear();

    this.args.onProcessExit?.({
      providerId: args.providerId,
      pid: args.providerProcess.child.pid,
      threads,
      code: args.code,
      expected,
      signal: args.signal,
      stderr: formatProviderStderr(args.providerProcess.stderrTail),
    });
  }

  private isCurrentProviderProcess(
    args: Pick<ProviderProcessExitArgs, "providerProcess">,
  ): boolean {
    return (
      this.processes.get(args.providerProcess.processKey) ===
      args.providerProcess
    );
  }
}

function removeTempDir(tempDir: string): Promise<void> {
  return rm(tempDir, { recursive: true, force: true, maxRetries: 3 }).catch(
    () => undefined,
  );
}

export function hasChildProcessExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function getChildProcessExitStatus(
  child: ChildProcess,
): ProviderProcessExitStatus {
  return { code: child.exitCode, signal: child.signalCode };
}

function formatChildProcessExitStatus(child: ChildProcess): string {
  return formatProviderProcessExitStatus(getChildProcessExitStatus(child));
}

function formatProviderProcessExitStatus(
  status: ProviderProcessExitStatus,
): string {
  if (status.code !== null) {
    return `code ${status.code}`;
  }
  if (status.signal !== null) {
    return `signal ${status.signal}`;
  }
  return "unknown status";
}

function formatProviderStderr(stderrTail: Buffer): string | null {
  const stderr = stderrTail.toString("utf8").trim();
  if (stderr.length === 0) {
    return null;
  }
  return stderr;
}

function appendBoundedStderrBytes(current: Buffer, chunk: Buffer): Buffer {
  if (chunk.length >= PROVIDER_STDERR_TAIL_MAX_BYTES) {
    return Buffer.from(
      chunk.subarray(chunk.length - PROVIDER_STDERR_TAIL_MAX_BYTES),
    );
  }
  const currentBytesToKeep = Math.min(
    current.length,
    PROVIDER_STDERR_TAIL_MAX_BYTES - chunk.length,
  );
  return Buffer.concat([
    current.subarray(current.length - currentBytesToKeep),
    chunk,
  ]);
}

function decodeStderrLine(line: Buffer): string {
  const end = line.at(-1) === 0x0d ? line.length - 1 : line.length;
  return line.toString("utf8", 0, end);
}

function consumeProviderStderrChunk(args: {
  chunk: Buffer;
  onLine: AgentRuntimeOptions["onStderr"];
  providerProcess: RuntimeProviderProcess;
}): void {
  args.providerProcess.stderrTail = appendBoundedStderrBytes(
    args.providerProcess.stderrTail,
    args.chunk,
  );

  let offset = 0;
  let newline = args.chunk.indexOf(0x0a, offset);
  while (newline !== -1) {
    args.providerProcess.stderrLineTail = appendBoundedStderrBytes(
      args.providerProcess.stderrLineTail,
      args.chunk.subarray(offset, newline),
    );
    args.onLine?.(decodeStderrLine(args.providerProcess.stderrLineTail));
    args.providerProcess.stderrLineTail = Buffer.alloc(0);
    offset = newline + 1;
    newline = args.chunk.indexOf(0x0a, offset);
  }

  if (offset < args.chunk.length) {
    args.providerProcess.stderrLineTail = appendBoundedStderrBytes(
      args.providerProcess.stderrLineTail,
      args.chunk.subarray(offset),
    );
  }
}

function workspaceDirectoryMissingSync(workspacePath: string): boolean {
  try {
    return !statSync(workspacePath).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

function missingWorkspaceFolderError(
  workspacePath: string,
): Error & { code: "path_not_found" } {
  const error = new Error(
    `This thread's folder no longer exists: ${workspacePath}. Recreate the folder, or continue in another folder with \`room-cli thread fork\`.`,
  ) as Error & { code: "path_not_found" };
  error.code = "path_not_found";
  return error;
}

function consumeExpectedProviderProcessShutdown(
  providerProcess: RuntimeProviderProcess,
): boolean {
  const expected = providerProcess.expectedShutdownExpectations > 0;
  providerProcess.expectedShutdownExpectations = 0;
  return expected;
}

interface ProviderProcessErrorArgs {
  err: Error;
  providerId: string;
  providerProcess: RuntimeProviderProcess;
}

interface ProviderProcessExitArgs {
  code: number | null;
  providerId: string;
  providerProcess: RuntimeProviderProcess;
  signal: string | null;
}
