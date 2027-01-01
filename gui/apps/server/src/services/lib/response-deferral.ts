import type { ServerLogger, ServerRuntimeConfig } from "../../types.js";
import { runtimeErrorLogFields } from "./error-log-fields.js";

interface DeferredWorkArgs {
  config: Pick<ServerRuntimeConfig, "isDevelopment">;
  context?: Record<string, boolean | number | string | null | undefined>;
  delayMs?: number;
  logger: Pick<ServerLogger, "warn">;
  name: string;
  work: () => Promise<void>;
}

async function runDeferredWork(args: DeferredWorkArgs): Promise<void> {
  try {
    await args.work();
  } catch (error) {
    args.logger.warn(
      {
        ...args.context,
        ...runtimeErrorLogFields(args.config, error),
      },
      `${args.name} failed`,
    );
  }
}

export function deferAfterResponse(args: DeferredWorkArgs): void {
  const run = () => void runDeferredWork(args);
  if (args.delayMs === undefined) setImmediate(run);
  else setTimeout(run, args.delayMs).unref();
}
