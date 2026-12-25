import { normalizeCaughtError } from "./error-utils.js";
import type { HostDaemonLogger } from "./logger.js";

type HostDaemonIdentity = {
  readonly hostId: string;
  readonly hostName: string;
  readonly instanceId: string;
};

type SignalEmitter = {
  on(event: NodeJS.Signals, listener: () => void): void;
  off(event: NodeJS.Signals, listener: () => void): void;
};

type CreateDaemonOptions = {
  readonly exitProcess?: (code: number) => void;
  readonly flushEvents?: () => Promise<void>;
  readonly identity: HostDaemonIdentity;
  readonly logger: HostDaemonLogger;
  readonly onStart?: () => Promise<void>;
  readonly releaseLock: () => Promise<void>;
  readonly shutdownExitGraceMs?: number;
  readonly shutdownRuntimes?: () => Promise<void>;
  readonly signalSource?: SignalEmitter;
};

export interface HostDaemon {
  readonly identity: HostDaemonIdentity;
  start(): Promise<void>;
  shutdown(reason: string, exitCode: 0 | 1): Promise<void>;
  waitUntilStopped(): Promise<void>;
}

const SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"];
const FALLBACK_EXIT_GRACE_MS = 15_000;

class HostDaemonController implements HostDaemon {
  readonly identity: HostDaemonIdentity;

  private readonly signalEmitter: SignalEmitter;
  private readonly handlers: Array<{
    readonly signal: NodeJS.Signals;
    readonly listener: () => void;
  }> = [];
  private readonly stoppedBarrier: Promise<void>;
  private resolveStopped!: () => void;

  private phase: "idle" | "running" | "stopping" | "stopped" = "idle";
  private suppressCleanExit = false;
  private teardownTask: Promise<void> | null = null;
  private teardownFailure: Error | null = null;
  private forceExitTimer: ReturnType<typeof setTimeout> | null = null;
  private exitPlan: { reason: string; code: 0 | 1 } | null = null;

  constructor(private readonly cfg: CreateDaemonOptions) {
    this.identity = cfg.identity;
    this.signalEmitter = cfg.signalSource ?? process;
    this.stoppedBarrier = new Promise<void>((resolve) => {
      this.resolveStopped = resolve;
    });
  }

  async start(): Promise<void> {
    if (this.phase !== "idle") return;
    this.installSignalHandlers();

    try {
      await this.cfg.onStart?.();
      if (this.teardownTask !== null) return;
      this.phase = "running";
      this.cfg.logger.info({ identity: this.identity }, "Host daemon started");
    } catch (caught) {
      if (this.teardownTask !== null) {
        await this.shutdown("startup-interrupted", 0).catch(() => undefined);
        return;
      }
      this.suppressCleanExit = true;
      await this.shutdown("startup-failed", 1).catch(() => undefined);
      throw caught;
    }
  }

  shutdown(reason: string, exitCode: 0 | 1): Promise<void> {
    if (this.exitPlan === null || exitCode > this.exitPlan.code) {
      this.exitPlan = { reason, code: exitCode };
    }
    if (this.teardownTask !== null) return this.teardownTask;

    this.phase = "stopping";
    this.armForceExitWatchdog();
    this.teardownTask = this.runTeardown(reason);
    return this.teardownTask;
  }

  async waitUntilStopped(): Promise<void> {
    await this.stoppedBarrier;
    if (this.teardownFailure !== null) {
      throw this.teardownFailure;
    }
  }

  private installSignalHandlers(): void {
    for (const signal of SIGNALS) {
      const listener = (): void => {
        void this.shutdown(signal, 0).catch((err) => {
          this.cfg.logger.error(
            { err, signal },
            "Signal-triggered host daemon shutdown failed",
          );
        });
      };
      this.handlers.push({ signal, listener });
      this.signalEmitter.on(signal, listener);
    }
  }

  private removeSignalHandlers(): void {
    for (const entry of this.handlers) {
      this.signalEmitter.off(entry.signal, entry.listener);
    }
    this.handlers.length = 0;
  }

  private armForceExitWatchdog(): void {
    const exitProcess = this.cfg.exitProcess;
    if (!exitProcess) return;
    const graceMs = this.cfg.shutdownExitGraceMs ?? FALLBACK_EXIT_GRACE_MS;
    this.forceExitTimer = setTimeout(() => {
      this.forceExitTimer = null;
      this.cfg.logger.error(
        {
          reason: this.exitPlan?.reason ?? null,
          graceMs,
          activeResources: process.getActiveResourcesInfo(),
        },
        "Host daemon shutdown did not end the process; forcing exit so the service manager can restart it.",
      );
      exitProcess(this.exitPlan?.code ?? 0);
    }, graceMs);
    this.forceExitTimer.unref?.();
  }

  private async runTeardown(reason: string): Promise<void> {
    this.removeSignalHandlers();
    this.cfg.logger.info(
      { mode: "shutdown", reason },
      "Shutting down host daemon",
    );

    const steps: ReadonlyArray<[string, (() => Promise<void>) | undefined]> = [
      ["flushEvents", this.cfg.flushEvents],
      ["shutdownRuntimes", this.cfg.shutdownRuntimes],
      ["releaseLock", this.cfg.releaseLock],
    ];

    let firstFailure: Error | null = null;
    for (const [step, fn] of steps) {
      if (!fn) continue;
      try {
        await fn();
      } catch (caught) {
        const err = normalizeCaughtError(caught);
        firstFailure ??= err;
        this.cfg.logger.error({ err, step }, "Shutdown step failed");
      }
    }

    this.phase = "stopped";
    if (firstFailure !== null) {
      this.teardownFailure = firstFailure;
      this.resolveStopped();
      throw firstFailure;
    }

    this.resolveStopped();
    if (!this.suppressCleanExit && this.cfg.exitProcess) {
      if (this.forceExitTimer !== null) {
        clearTimeout(this.forceExitTimer);
        this.forceExitTimer = null;
      }
      this.cfg.exitProcess(this.exitPlan?.code ?? 0);
    }
  }
}

export function createDaemon(options: CreateDaemonOptions): HostDaemon {
  return new HostDaemonController(options);
}
