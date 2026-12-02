import {
  access,
  mkdir,
  readdir,
  readFile,
  rename,
  rmdir,
  stat,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DevInstanceConfig } from "@cloudroom/config/runtime";

export type LegacyDevDataMigrationSkippedReason =
  | "legacy-data-not-found"
  | "legacy-data-empty"
  | "legacy-dev-process-running"
  | "target-exists";

export interface LegacyDevDataMigrationResult {
  migratedEntries: string[];
  skippedReason?: LegacyDevDataMigrationSkippedReason;
}

const LEGACY_FOLDER = ".gui-cloudroom-dev";
const LEGACY_PIDS = ["host-daemon.pid", "server.pid"] as const;
const MOVABLE_FILES = new Set([
  "attachments",
  "auth-secret",
  "auth.json",
  "bb.db",
  "bb.db-shm",
  "bb.db-wal",
  "cloudroom.db",
  "cloudroom.db-shm",
  "cloudroom.db-wal",
  "host-id",
  "logs",
  "replays",
  "thread-storage",
]);

const codeOf = (e: unknown): string | undefined =>
  e instanceof Error && "code" in e
    ? String((e as NodeJS.ErrnoException).code)
    : undefined;

export async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch (e) {
    if (codeOf(e) === "ENOENT") return false;
    throw e;
  }
}

async function dirEmpty(p: string): Promise<boolean> {
  try {
    return (await readdir(p)).length === 0;
  } catch (e) {
    if (codeOf(e) === "ENOENT") return true;
    throw e;
  }
}

async function pidAlive(pidFile: string): Promise<boolean> {
  let raw: string;
  try {
    raw = await readFile(pidFile, "utf8");
  } catch (e) {
    if (codeOf(e) === "ENOENT") return false;
    throw e;
  }
  const pid = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    const code = codeOf(e);
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw e;
  }
}

export async function migrateLegacyDevData(opts: {
  config: DevInstanceConfig;
  dependencies?: { rename(src: string, dst: string): Promise<void> };
  output?: { write(text: string): void };
}): Promise<LegacyDevDataMigrationResult> {
  const move = opts.dependencies?.rename ?? rename;
  const targetDir = opts.config.dataDir;
  const legacyDir = dirname(targetDir);

  const targetPresent = await pathExists(targetDir);
  if (targetPresent && !(await dirEmpty(targetDir))) {
    return { migratedEntries: [], skippedReason: "target-exists" };
  }

  if (
    !(await pathExists(legacyDir)) ||
    !(await stat(legacyDir)).isDirectory()
  ) {
    return { migratedEntries: [], skippedReason: "legacy-data-not-found" };
  }

  const candidates = (await readdir(legacyDir, { withFileTypes: true }))
    .map((e) => e.name)
    .filter(
      (name) =>
        MOVABLE_FILES.has(name) || /^(?:bb|cloudroom)\.db\./u.test(name),
    )
    .sort((a, b) => a.localeCompare(b));

  if (candidates.length === 0) {
    return { migratedEntries: [], skippedReason: "legacy-data-empty" };
  }

  for (const pidFile of LEGACY_PIDS) {
    if (await pidAlive(join(legacyDir, "dev-supervisors", pidFile))) {
      return {
        migratedEntries: [],
        skippedReason: "legacy-dev-process-running",
      };
    }
  }

  await mkdir(targetDir, { recursive: true });
  const moved: string[] = [];
  try {
    for (const entry of candidates) {
      await move(join(legacyDir, entry), join(targetDir, entry));
      moved.push(entry);
    }
  } catch (err) {
    for (const entry of [...moved].reverse()) {
      const dst = join(targetDir, entry);
      const src = join(legacyDir, entry);
      if ((await pathExists(dst)) && !(await pathExists(src))) {
        await rename(dst, src);
      }
    }
    if (
      !targetPresent &&
      (await pathExists(targetDir)) &&
      (await dirEmpty(targetDir))
    ) {
      await rmdir(targetDir);
    }
    throw err;
  }

  const summary = candidates
    .map((entry) => `${LEGACY_FOLDER}/${entry}`)
    .join(", ");
  opts.output?.write(
    `[dev] Migrated legacy dev data into ${targetDir}: ${summary}\n`,
  );
  return { migratedEntries: candidates };
}
