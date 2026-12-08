import os from "node:os";
import path from "node:path";
import type { HostPlatform } from "@cloudroom/host-daemon-contract";

export function resolveHostPlatform(
  nodePlatform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): HostPlatform {
  if (nodePlatform === "darwin") return "darwin";
  if (nodePlatform === "linux") {
    const isWsl = env.WSL_DISTRO_NAME != null || env.WSL_INTEROP != null;
    return isWsl ? "wsl" : "linux";
  }
  if (nodePlatform === "win32") return "win32";
  return "unknown";
}

/** This account's home from the OS user database, ignoring `$HOME`. */
export function accountHomeDirectory(): string | undefined {
  try {
    const home = os.userInfo().homedir;
    return path.isAbsolute(home) ? home : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A root systemd service starts with no HOME, so installers wrote to `/.cargo`
 * (#1984) and providers missed `~/.config` (#3834). Fill it from passwd.
 */
export function fillAccountHome(
  env: NodeJS.ProcessEnv,
  nodePlatform: NodeJS.Platform = process.platform,
): void {
  if (nodePlatform === "win32" || path.isAbsolute(env.HOME ?? "")) return;
  const home = accountHomeDirectory();
  if (home !== undefined) env.HOME = home;
}
