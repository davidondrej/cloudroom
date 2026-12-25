import type { HeaderPair } from "@cloudroom/tunnel-contract";
import type { TunnelClientLogger } from "./logger.js";

const SLOW_ORIGIN_MS = 5_000;
const INITIAL_THREAD_LOAD_PATH =
  /^\/api\/v1\/threads\/[^/]+\/(?:timeline|conversation-outline)(?:\?|$)/u;

function roundMs(durationMs: number): number {
  return Math.round(durationMs * 10) / 10;
}

function isInitialThreadLoad(path: string): boolean {
  if (!INITIAL_THREAD_LOAD_PATH.test(path)) return false;
  try {
    return !new URL(path, "http://room.local").searchParams.has(
      "afterSequence",
    );
  } catch {
    return false;
  }
}

export function formatRequestLabel(method: string, path: string): string {
  return `${method} ${path.split("?")[0]}`;
}

export class OriginDiagnostics {
  private readonly label: string;
  private readonly trackThreadLoad: boolean;
  private readonly startedAt = performance.now();
  private readonly slowTimer: ReturnType<typeof setTimeout>;
  private ttfbMs = 0;

  constructor(
    method: string,
    private readonly path: string,
    private readonly log: TunnelClientLogger,
  ) {
    this.label = formatRequestLabel(method, path);
    this.trackThreadLoad = isInitialThreadLoad(path);
    this.slowTimer = setTimeout(() => {
      this.log.warn(
        `slow answer from this Mac: ${this.label} has none after ${SLOW_ORIGIN_MS / 1000} s`,
      );
    }, SLOW_ORIGIN_MS);
  }

  onHeaders(responseHeaders: HeaderPair[]): void {
    clearTimeout(this.slowTimer);
    this.ttfbMs = performance.now() - this.startedAt;
    if (this.ttfbMs >= SLOW_ORIGIN_MS) {
      this.log.warn(
        `slow answer from this Mac: ${this.label} took ${roundMs(this.ttfbMs)} ms`,
      );
    }
    if (this.trackThreadLoad) {
      responseHeaders.push([
        "server-timing",
        `bb_connect_origin;dur=${roundMs(this.ttfbMs)}`,
      ]);
    }
  }

  onComplete(
    statusCode: number,
    responseBytes: number,
    contentEncoding: string | undefined,
  ): void {
    if (!this.trackThreadLoad) return;
    const totalMs = performance.now() - this.startedAt;
    this.log.info?.(
      [
        "bb connect thread load",
        `path=${this.path}`,
        `status=${statusCode}`,
        `originTtfbMs=${roundMs(this.ttfbMs)}`,
        `originBodyMs=${roundMs(totalMs - this.ttfbMs)}`,
        `totalMs=${roundMs(totalMs)}`,
        `responseBytes=${responseBytes}`,
        `contentEncoding=${contentEncoding ?? "identity"}`,
      ].join(" "),
    );
  }

  onFailure(error: unknown): void {
    clearTimeout(this.slowTimer);
    this.log.warn(
      `no answer from this Mac: ${this.label} failed (${String(error)})`,
    );
  }

  dispose(): void {
    clearTimeout(this.slowTimer);
  }
}
