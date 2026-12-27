import { startEventLoopDelaySampler } from "@cloudroom/process-utils";
import type { HostDaemonLogger } from "./logger.js";

export interface EventLoopStallMonitorOptions {
  readonly logger: Pick<HostDaemonLogger, "warn">;
  readonly now?: () => number;
}

export interface EventLoopStallMonitorHandle {
  stop(): void;
}

export function startEventLoopStallMonitor(
  config: EventLoopStallMonitorOptions,
): EventLoopStallMonitorHandle {
  const { logger, now } = config;
  return startEventLoopDelaySampler({
    now,
    onSample(sample) {
      if (sample.stall === null) {
        return;
      }
      logger.warn(sample.stall, "Host daemon event loop stalled");
    },
  });
}
