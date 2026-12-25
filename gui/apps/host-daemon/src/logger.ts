import type { Logger } from "@cloudroom/logger";

export type HostDaemonLogger = Pick<
  Logger,
  "error" | "warn" | "info" | "debug"
>;
