import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const ROTATION_THRESHOLD_BYTES = 5 * 1024 * 1024;
const ACTIVE_LOG_FILENAME = "plugin.log";
const ARCHIVED_LOG_FILENAME = "plugin.log.1";

type PluginLogLevel = "debug" | "info" | "warn" | "error";

function resolveLogDir(dataDir: string, pluginId: string): string {
  return join(dataDir, "plugins", pluginId, "logs");
}

function rotateIfOversized(dir: string, activePath: string): void {
  try {
    if (statSync(activePath).size > ROTATION_THRESHOLD_BYTES) {
      renameSync(activePath, join(dir, ARCHIVED_LOG_FILENAME));
    }
  } catch {
    // Active log does not exist yet or cannot be rotated; keep appending.
  }
}

export function appendPluginLogLine(
  dataDir: string,
  pluginId: string,
  level: PluginLogLevel,
  message: string,
): void {
  try {
    const dir = resolveLogDir(dataDir, pluginId);
    mkdirSync(dir, { recursive: true });
    const activePath = join(dir, ACTIVE_LOG_FILENAME);
    rotateIfOversized(dir, activePath);
    const entry = JSON.stringify({ ts: Date.now(), level, message });
    appendFileSync(activePath, `${entry}\n`, "utf8");
  } catch {
    // Logging must never break plugin execution.
  }
}

export async function readPluginLogTail(
  dataDir: string,
  pluginId: string,
  tail: number,
): Promise<string[]> {
  if (tail <= 0) return [];
  const dir = resolveLogDir(dataDir, pluginId);
  const collected: string[] = [];
  for (const filename of [ARCHIVED_LOG_FILENAME, ACTIVE_LOG_FILENAME]) {
    let raw: string;
    try {
      raw = await readFile(join(dir, filename), "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      if (line.length > 0) collected.push(line);
    }
  }
  return collected.slice(-tail);
}
