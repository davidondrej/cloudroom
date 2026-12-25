export const DEFAULT_RECONNECT_BASE_DELAY_MS = 1_000;
export const DEFAULT_MAX_RECONNECT_DELAY_MS = 10_000;
const DEFAULT_STABLE_CONNECTION_MS = 10_000;
/** Spreads immediate reconnects after a relay restart so clients do not stampede together. */
const FIRST_REDIAL_JITTER_MS = 250;

export interface ReconnectBackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  stableConnectionMs?: number;
}

export class ReconnectBackoff {
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly stableConnectionMs: number;
  /** Exponent for the next failure delay: starts at 1 (2x base) and resets to 0 (1x base) after a stable session drops. */
  private nextShift = 1;

  constructor(options: ReconnectBackoffOptions = {}) {
    this.baseDelayMs = options.baseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    this.stableConnectionMs =
      options.stableConnectionMs ?? DEFAULT_STABLE_CONNECTION_MS;
  }

  reset(): void {
    this.nextShift = 1;
  }

  nextDelayAfterClose(stableMs: number): number {
    if (stableMs > this.stableConnectionMs) {
      this.nextShift = 0;
      const jitterWindow = Math.min(FIRST_REDIAL_JITTER_MS, this.baseDelayMs);
      return Math.floor(Math.random() * jitterWindow);
    }
    const delay = Math.min(
      this.baseDelayMs * 2 ** this.nextShift,
      this.maxDelayMs,
    );
    if (delay < this.maxDelayMs) {
      this.nextShift += 1;
    }
    return delay;
  }
}
