import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const PI_BRIDGE_SESSION_DIR_ENV = "ROOM_PI_BRIDGE_SESSION_DIR";
const LEGACY_SESSION_DIR_ENV = "BB_PI_BRIDGE_SESSION_DIR";
const DEFAULT_DIR_SEGMENTS = [".gui-cloudroom", "pi-bridge-sessions"] as const;
const LEGACY_DIR_SEGMENTS = [".bb", "pi-bridge-sessions"] as const;

function readConfiguredSessionDir(env: NodeJS.ProcessEnv): string | null {
  const primary = env[PI_BRIDGE_SESSION_DIR_ENV]?.trim();
  if (primary) return primary;
  const legacy = env[LEGACY_SESSION_DIR_ENV]?.trim();
  return legacy || null;
}

function encodeThreadFileName(threadId: string): string {
  const safeStem = threadId.replace(/[^A-Za-z0-9._-]/g, "_");
  return `${safeStem}.jsonl`;
}

export function resolvePiBridgeSessionDir(args: {
  env: NodeJS.ProcessEnv;
}): string {
  const override = readConfiguredSessionDir(args.env);
  return override
    ? resolve(override)
    : join(homedir(), ...DEFAULT_DIR_SEGMENTS);
}

export function resolvePiSessionFilePath(args: {
  env: NodeJS.ProcessEnv;
  threadId: string;
}): string {
  const fileName = encodeThreadFileName(args.threadId);
  const override = readConfiguredSessionDir(args.env);
  const primaryPath = join(
    override ? resolve(override) : join(homedir(), ...DEFAULT_DIR_SEGMENTS),
    fileName,
  );
  if (override || existsSync(primaryPath)) {
    return primaryPath;
  }
  const legacyPath = join(homedir(), ...LEGACY_DIR_SEGMENTS, fileName);
  return existsSync(legacyPath) ? legacyPath : primaryPath;
}
