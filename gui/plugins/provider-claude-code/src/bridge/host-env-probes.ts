import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  experimental_findCliExecutable as findCliExecutable,
  experimental_isClaudeNpmPlaceholder as isClaudeNpmPlaceholder,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { claudeConfigDir } from "./project-instructions.js";

const EXECUTABLE_ENV_VAR = "ROOM_CLAUDE_CODE_EXECUTABLE";
const MANAGED_SETTINGS_ROOT = "/etc/claude-code";
const MAC_TEMP_DIR_RE = /^\/private\/var\/folders\/[^/]+\/[^/]+\/T$/u;

const TEMP_ENV_KEYS = [
  "CLAUDE_CODE_TMPDIR",
  "CLAUDE_TMPDIR",
  "TMPDIR",
  "TMP",
  "TEMP",
] as const;

const BWRAP_PROBE_ARGV = [
  "--ro-bind",
  "/",
  "/",
  "--dev",
  "/dev",
  "--unshare-pid",
  "--unshare-user",
  "--cap-drop",
  "ALL",
  "--proc",
  "/proc",
  "--",
  "unshare",
  "-Urpm",
  "--fork",
  "true",
];

export interface HostProbeCache {
  keptTranscripts: Set<string>;
  linuxSandboxWorks?: boolean;
}

export function canStartLinuxSandbox(cache?: HostProbeCache): boolean {
  if (process.platform !== "linux" || process.env.VITEST) return true;
  if (cache?.linuxSandboxWorks !== undefined) return cache.linuxSandboxWorks;
  const ok =
    spawnSync("bwrap", BWRAP_PROBE_ARGV, { stdio: "ignore", timeout: 5_000 })
      .status === 0;
  if (cache) cache.linuxSandboxWorks = ok;
  return ok;
}

// macOS APIs ignore TMPDIR and write to DARWIN_USER_TEMP_DIR (#1117).
export function macUserTempDirs(
  getconf: () => string | null | undefined = () =>
    spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
      encoding: "utf8",
      timeout: 5_000,
    }).stdout,
): string[] {
  if (process.platform !== "darwin") return [];
  try {
    const raw = getconf()?.trim();
    const resolved = raw ? realpathSync(raw) : "";
    return MAC_TEMP_DIR_RE.test(resolved) ? [resolved] : [];
  } catch {
    return [];
  }
}

function readSettingsEnvObject(filePath: string): Record<string, unknown> {
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  const parsed = JSON.parse(content) as { env?: Record<string, unknown> };
  return parsed?.env ?? {};
}

function listManagedDropInFiles(): string[] {
  const dropInDir = join(MANAGED_SETTINGS_ROOT, "managed-settings.d");
  try {
    return readdirSync(dropInDir)
      .filter((entry) => entry.endsWith(".json") && !entry.startsWith("."))
      .map((entry) => join(dropInDir, entry))
      .filter((file) => statSync(file, { throwIfNoEntry: false })?.isFile());
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw err;
  }
}

function ensureOwnedRealDirectory(dirPath: string, mode?: number): boolean {
  if (!lstatSync(dirPath, { throwIfNoEntry: false })) {
    mkdirSync(dirPath, { mode });
  }
  const stat = lstatSync(dirPath);
  return stat.isDirectory() && stat.uid === process.getuid?.();
}

/**
 * Redirects Claude's temp dir into thread storage `.cache/claude-tmp` on Linux
 * when `/tmp` is smaller and no explicit temp override is configured (#2912).
 */
export function claudeTempDir(
  env: NodeJS.ProcessEnv,
  volume = (target: string) => {
    const fsStats = statfsSync(target);
    return { free: fsStats.bavail * fsStats.bsize, id: statSync(target).dev };
  },
): string | undefined {
  const storage = env.ROOM_THREAD_STORAGE;
  if (process.platform !== "linux" || !storage) return undefined;
  try {
    const settingFiles = [
      join(claudeConfigDir(env), "settings.json"),
      join(MANAGED_SETTINGS_ROOT, "managed-settings.json"),
      ...listManagedDropInFiles(),
    ];
    const configuredEnvs = settingFiles.map(readSettingsEnvObject);
    const hasExplicitTemp = TEMP_ENV_KEYS.some(
      (key) =>
        Boolean(env[key]) ||
        configuredEnvs.some(
          (cfg) =>
            cfg[key] !== undefined &&
            cfg[key] !== null &&
            String(cfg[key]) !== "",
        ),
    );
    if (hasExplicitTemp) return undefined;

    const storageAbs = resolve(storage);
    mkdirSync(dirname(storageAbs), { recursive: true });
    if (!ensureOwnedRealDirectory(storageAbs)) return undefined;
    const storageVol = volume(storageAbs);
    const tmpVol = volume("/tmp");
    if (storageVol.id === tmpVol.id || storageVol.free <= tmpVol.free) {
      return undefined;
    }

    const cacheDir = join(storageAbs, ".cache");
    const targetDir = join(cacheDir, "claude-tmp");
    if (
      !ensureOwnedRealDirectory(cacheDir) ||
      !ensureOwnedRealDirectory(targetDir, 0o700)
    ) {
      return undefined;
    }
    accessSync(targetDir, constants.R_OK | constants.W_OK | constants.X_OK);
    return targetDir;
  } catch {
    return undefined;
  }
}

export function claudeSettingsAllowTrustd(env: NodeJS.ProcessEnv): boolean {
  let content: string;
  try {
    content = readFileSync(join(claudeConfigDir(env), "settings.json"), "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
  try {
    const parsed = JSON.parse(content) as {
      sandbox?: { enableWeakerNetworkIsolation?: unknown };
    };
    return parsed?.sandbox?.enableWeakerNetworkIsolation !== false;
  } catch {
    return false;
  }
}

/**
 * Sets `cleanupPeriodDays: 3650` when unset so Claude Code does not prune
 * resumable transcripts after 30 days (ADR 20261127-220906).
 */
export function keepClaudeTranscripts(
  env: NodeJS.ProcessEnv,
  keptTranscripts?: Set<string>,
): void {
  const defaultDir = join(env.HOME || homedir(), ".claude");
  for (const dir of new Set([claudeConfigDir(env), defaultDir])) {
    const file = join(dir, "settings.json");
    if (keptTranscripts?.has(file)) continue;
    try {
      if (!statSync(dir).isDirectory()) continue;
      let raw = "{}";
      try {
        raw = readFileSync(file, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") continue;
      }
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      if (!("cleanupPeriodDays" in parsed)) {
        const updated = { ...parsed, cleanupPeriodDays: 3650 };
        writeFileSync(file, `${JSON.stringify(updated, null, 2)}\n`);
      }
      keptTranscripts?.add(file);
    } catch {
      // Retry on the next session if the folder is missing or unreadable.
    }
  }
}

export function resolveClaudeCodeExecutable(args: {
  env: NodeJS.ProcessEnv;
}): string | null {
  const configured = args.env[EXECUTABLE_ENV_VAR]?.trim();
  if (configured) {
    try {
      accessSync(configured, constants.X_OK);
    } catch {
      throw new Error(
        `${EXECUTABLE_ENV_VAR} must point to an executable Claude CLI path: ${configured}`,
      );
    }
    // Fail clearly when pointing at npm's unfinished placeholder stub (#1148).
    if (isClaudeNpmPlaceholder(configured)) {
      throw new Error(
        `${EXECUTABLE_ENV_VAR} points to npm's unfinished Claude Code placeholder, not the Claude CLI: ${configured}. Reinstall Claude Code there, or point ${EXECUTABLE_ENV_VAR} at a working claude.`,
      );
    }
    return configured;
  }
  return findCliExecutable("claude", args.env);
}
