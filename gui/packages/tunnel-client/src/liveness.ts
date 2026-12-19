/** Protocol v2: clients ping every 4 s and reconnect after 10 s of silence (relay drops at 12 s). */
export const HEARTBEAT_INTERVAL_MS = 4_000;
export const HEARTBEAT_DEADLINE_MS = 10_000;

interface TunnelLivenessHooks {
  sendPing: () => void;
  onMiss: () => void;
}

export class TunnelLiveness {
  private lastHeardAt = Date.now();
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly hooks: TunnelLivenessHooks) {}

  start(): void {
    this.stop();
    this.lastHeardAt = Date.now();
    this.timer = setInterval(() => this.check(), HEARTBEAT_INTERVAL_MS);
  }

  noteHeard(): void {
    this.lastHeardAt = Date.now();
  }

  stop(): void {
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private check(): void {
    if (Date.now() - this.lastHeardAt > HEARTBEAT_DEADLINE_MS) {
      this.stop();
      this.hooks.onMiss();
      return;
    }
    this.hooks.sendPing();
  }
}
