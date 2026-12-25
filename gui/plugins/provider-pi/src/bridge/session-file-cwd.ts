import { randomUUID } from "node:crypto";
import {
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { resolvePiSessionFilePath } from "./session-paths.js";

function areSameRealDirectory(a: string, b: string): boolean {
  try {
    return realpathSync.native(a) === realpathSync.native(b);
  } catch {
    return false;
  }
}

export function readPersistedSessionCwd(
  providerThreadId: string,
): string | null {
  const filePath = resolvePiSessionFilePath({
    env: process.env,
    threadId: providerThreadId,
  });
  let headerLine: string;
  try {
    headerLine = readFileSync(filePath, "utf8").split("\n", 1)[0] ?? "";
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(headerLine) as { type?: unknown; cwd?: unknown };
    return parsed.type === "session" && typeof parsed.cwd === "string"
      ? parsed.cwd
      : null;
  } catch {
    return null;
  }
}

export function findMissingResumedCwd(providerThreadId: string): string | null {
  const saved = readPersistedSessionCwd(providerThreadId);
  return saved !== null && !existsSync(saved) ? saved : null;
}

export function findUsablePersistedCwd(
  providerThreadId: string,
): string | null {
  const saved = readPersistedSessionCwd(providerThreadId);
  return saved !== null && existsSync(saved) ? saved : null;
}

/**
 * Updates the JSONL session header's `cwd` after a thread moved directories so
 * Pi runs tools in the new location instead of failing or editing the old one (#1811, #2072).
 */
export function repointPersistedSessionCwd(
  providerThreadId: string,
  nextCwd: string,
): void {
  const currentCwd = readPersistedSessionCwd(providerThreadId);
  if (
    currentCwd === null ||
    !existsSync(nextCwd) ||
    areSameRealDirectory(currentCwd, nextCwd)
  ) {
    return;
  }

  const sessionFile = resolvePiSessionFilePath({
    env: process.env,
    threadId: providerThreadId,
  });
  const contents = readFileSync(sessionFile, "utf8");
  const newlineIndex = contents.indexOf("\n");
  const headerObj = JSON.parse(
    newlineIndex === -1 ? contents : contents.slice(0, newlineIndex),
  ) as Record<string, unknown>;
  const remainder = newlineIndex === -1 ? "" : contents.slice(newlineIndex);

  const stagingPath = `${sessionFile}.${randomUUID()}.tmp`;
  try {
    const preservedMode = statSync(sessionFile).mode & 0o777;
    writeFileSync(
      stagingPath,
      JSON.stringify({ ...headerObj, cwd: nextCwd }) + remainder,
      { flag: "wx", mode: preservedMode },
    );
    renameSync(stagingPath, sessionFile);
  } catch (error) {
    rmSync(stagingPath, { force: true });
    throw error;
  }
}
