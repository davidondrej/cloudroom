import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const PI_BRIDGE_SESSION_DIR_ENV = "ROOM_PI_BRIDGE_SESSION_DIR";
const LEGACY_PI_BRIDGE_SESSION_DIR_ENV = "BB_PI_BRIDGE_SESSION_DIR";

interface ResolvePiBridgeSessionDirArgs {
  env: NodeJS.ProcessEnv;
}

interface ResolvePiSessionFilePathArgs extends ResolvePiBridgeSessionDirArgs {
  threadId: string;
}

export function resolvePiBridgeSessionDir(
  args: ResolvePiBridgeSessionDirArgs,
): string {
  const configuredSessionDir =
    args.env[PI_BRIDGE_SESSION_DIR_ENV]?.trim() ||
    args.env[LEGACY_PI_BRIDGE_SESSION_DIR_ENV]?.trim();
  if (configuredSessionDir) {
    return resolve(configuredSessionDir);
  }

  return join(homedir(), ".gui-cloudroom", "pi-bridge-sessions");
}

export function resolvePiSessionFilePath(
  args: ResolvePiSessionFilePathArgs,
): string {
  const fileName = `${sanitizeSessionKey(args.threadId)}.jsonl`;
  const primary = join(resolvePiBridgeSessionDir({ env: args.env }), fileName);
  if (
    !args.env[PI_BRIDGE_SESSION_DIR_ENV]?.trim() &&
    !args.env[LEGACY_PI_BRIDGE_SESSION_DIR_ENV]?.trim() &&
    !existsSync(primary)
  ) {
    const legacy = join(homedir(), ".bb", "pi-bridge-sessions", fileName);
    if (existsSync(legacy)) {
      return legacy;
    }
  }
  return primary;
}

function sanitizeSessionKey(threadId: string): string {
  return threadId.replace(/[^A-Za-z0-9._-]/g, "_");
}
