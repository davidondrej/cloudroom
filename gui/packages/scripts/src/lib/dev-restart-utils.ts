import { join } from "node:path";
import { resolveCurrentDevInstanceConfig } from "@cloudroom/config/runtime";
import { repoRoot } from "./script-entry.js";

const TURBO_BUILD_BASE = [
  "exec",
  "turbo",
  "run",
  "build",
  "--no-daemon",
  "--no-update-notifier",
  "--ui",
  "stream",
  "--output-logs",
  "errors-only",
] as const;

export function createTurboBuildCommand(filters: string[]): {
  command: string;
  args: string[];
} {
  return {
    command: "pnpm",
    args: [...TURBO_BUILD_BASE, ...filters.flatMap((f) => ["--filter", f])],
  };
}

export const resolveDevDataDir = (): string =>
  resolveCurrentDevInstanceConfig(repoRoot).dataDir;

export const resolveDevHostDaemonPort = (): number =>
  resolveCurrentDevInstanceConfig(repoRoot).ports.hostDaemonPort;

export const resolveSupervisorPidPath = (service: string): string =>
  join(resolveDevDataDir(), "dev-supervisors", `${service}.pid`);
