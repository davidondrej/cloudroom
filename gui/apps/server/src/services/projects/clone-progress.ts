import { stripTextGitUrlCredentials } from "@cloudroom/domain";
import type { PluginEnvironmentProviderProgress } from "@cloudroom/plugin-sdk/environment-provider";

const CLONE_PROGRESS_INTERVAL_MS = 1_000;

class CloneProgressThrottle {
  private queuedLine: string | null = null;
  private lastDeliveredLine: string | null = null;
  private nextAllowedAt = Number.NEGATIVE_INFINITY;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(private readonly sink: PluginEnvironmentProviderProgress) {}

  readonly push = (rawText: string): void => {
    if (this.closed) {
      return;
    }
    // Older daemons send git's lines as is, tokens included (#2190).
    this.queuedLine = stripTextGitUrlCredentials(rawText);

    const remainingMs = this.nextAllowedAt - Date.now();
    if (remainingMs <= 0) {
      this.emitQueued();
      return;
    }
    if (this.flushTimer === null) {
      this.flushTimer = setTimeout(() => {
        this.emitQueued();
      }, remainingMs);
      this.flushTimer.unref();
    }
  };

  readonly close = (): void => {
    this.closed = true;
    this.emitQueued();
  };

  private emitQueued(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const candidate = this.queuedLine;
    this.queuedLine = null;
    if (candidate === null || candidate === this.lastDeliveredLine) {
      return;
    }
    this.lastDeliveredLine = candidate;
    this.nextAllowedAt = Date.now() + CLONE_PROGRESS_INTERVAL_MS;
    this.sink.log(candidate);
  }
}

export function createCloneProgressReporter(
  target: PluginEnvironmentProviderProgress,
): {
  report: PluginEnvironmentProviderProgress;
  dispose: () => void;
} {
  const throttle = new CloneProgressThrottle(target);
  return {
    report: {
      log: throttle.push,
      step: throttle.push,
    },
    dispose: throttle.close,
  };
}
