import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { posix } from "node:path";

const MACOS_LOGIN_SHELL = "/bin/zsh";
const TELEMETRY_OPT_OUT_VARS = [
  "DO_NOT_TRACK",
  "CLOUDROOM_TELEMETRY",
  "ROOM_TELEMETRY",
] as const;
// Login profiles can print a banner (MOTD) before the values and logout scripts can print after them (#4611).
const SHELL_PATH_START_MARKER = "__CLOUDROOM_SHELL_PATH_START__";
const SHELL_PATH_END_MARKER = "__CLOUDROOM_SHELL_PATH_END__";
const SHELL_PATH_COMMAND = `printf "${SHELL_PATH_START_MARKER}\\0%s\\0%s\\0%s\\0%s\\0${SHELL_PATH_END_MARKER}" "$PATH" "$DO_NOT_TRACK" "$CLOUDROOM_TELEMETRY" "$ROOM_TELEMETRY"`;
const SHELL_PATH_TIMEOUT_MS = 4_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const EXIT_DRAIN_MS = 250;

export interface DesktopShellPathLogger {
  warn(message: string): void;
}

export interface SpawnLoginShellPathArgs {
  command: string;
  args: string[];
  timeoutMs: number;
}

export interface ShellPathSpawnResult {
  error?: Error;
  signal: NodeJS.Signals | null;
  status: number | null;
  stderr: string;
  stdout: string;
}

export type SpawnLoginShellPath = (
  args: SpawnLoginShellPathArgs,
) => ShellPathSpawnResult | Promise<ShellPathSpawnResult>;

type EnsurePackagedUserShellPathResult =
  | ShellPathSkippedResult
  | ShellPathUpdatedResult
  | ShellPathUnchangedResult;

interface EnsurePackagedUserShellPathArgs {
  env: NodeJS.ProcessEnv;
  isPackaged: boolean;
  logger: DesktopShellPathLogger;
  platform: NodeJS.Platform;
  spawnLoginShellPath?: SpawnLoginShellPath;
  timeoutMs?: number;
}

interface ShellPathSkippedResult {
  kind: "skipped";
  reason: "not-packaged" | "unsupported-platform";
}

interface ShellPathUnchangedResult {
  kind: "unchanged";
  reason:
    | "empty-output"
    | "missing-marker"
    | "non-zero-status"
    | "shell-error"
    | "signal";
}

interface ShellPathUpdatedResult {
  kind: "updated";
  path: string;
}

function defaultSpawnLoginShellPath(
  args: SpawnLoginShellPathArgs,
): Promise<ShellPathSpawnResult> {
  return new Promise((resolve) => {
    const child = spawn(args.command, args.args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let bytes = 0;
    let done = false;
    let drain: ReturnType<typeof setTimeout> | undefined;

    // A background job the shell started can inherit the pipes and keep them open, so this never waits for them to
    // close: it ends at exit (after a short drain), at the timeout, or past the output cap.
    const finish = (
      result: Pick<ShellPathSpawnResult, "error" | "signal" | "status">,
    ) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(drain);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({
        ...result,
        stderr: Buffer.concat(stderr).toString("utf8"),
        stdout: Buffer.concat(stdout).toString("utf8"),
      });
    };
    const fail = (code: string) => {
      finish({
        error: Object.assign(new Error(`spawn ${args.command} ${code}`), {
          code,
        }),
        signal: null,
        status: null,
      });
    };
    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.length;
      // Cut-off output would become a broken PATH, so too much output fails the lookup, as spawnSync's maxBuffer did.
      if (bytes > MAX_OUTPUT_BYTES) fail("ENOBUFS");
      else into.push(chunk);
    };

    const timer = setTimeout(() => fail("ETIMEDOUT"), args.timeoutMs);
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", (error) => finish({ error, signal: null, status: null }));
    child.on("exit", (status, signal) => {
      drain = setTimeout(() => finish({ signal, status }), EXIT_DRAIN_MS);
    });
    child.on("close", (status, signal) => finish({ signal, status }));
  });
}

function warnShellPathFallback(
  args: EnsurePackagedUserShellPathArgs,
  message: string,
): void {
  args.logger.warn(
    `Could not load the user shell PATH for the packaged desktop app: ${message}. Continuing with the inherited PATH.`,
  );
}

// Linux AppImage (#3010): AppRun prepends its mount ($APPDIR, $APPDIR/usr/sbin, $APPDIR/usr/lib, ...) to these, and an
// update relaunch inherits the old app's env. Once that mount is dead, the PATH search stops at it, so Git, node and
// even the next AppRun's `/usr/bin/env bash` fail ("Transport endpoint is not connected").
const APPIMAGE_PATH_VARS = [
  "PATH",
  "LD_LIBRARY_PATH",
  "XDG_DATA_DIRS",
  "GSETTINGS_SCHEMA_DIR",
  "CLOUDROOM_SHELL_PATH",
] as const;

const inRoots = (entry: string, roots: string[]) =>
  roots.some((root) => entry === root || entry.startsWith(`${root}/`));

function dropAppImageRoots(env: NodeJS.ProcessEnv, roots: string[]): void {
  if (roots.length === 0) return;
  for (const name of APPIMAGE_PATH_VARS) {
    const value = env[name];
    if (!value) continue;
    const kept = value.split(":").filter((entry) => !inRoots(entry, roots));
    if (kept.some(Boolean)) env[name] = kept.join(":");
    else delete env[name];
  }
}

// This app's mount, as AppRun wrote it and resolved (a symlinked tmp dir).
function ownAppImageRoots(env: NodeJS.ProcessEnv): string[] {
  const appDir = env.APPDIR?.replace(/\/+$/u, "");
  if (!appDir) return [];
  try {
    return [...new Set([appDir, realpathSync(appDir)])];
  } catch {
    return [appDir];
  }
}

/**
 * Startup, AppImage runs only: drop earlier AppRun roots (`X` then `X/usr/sbin` on PATH) that are this app's earlier
 * mounts (same folder and `.mount_<name>` prefix), and keep this app's own.
 */
export function dropStaleAppImageMountPaths(env: NodeJS.ProcessEnv): void {
  const own = ownAppImageRoots(env);
  if (!env.APPIMAGE || own.length === 0) return;
  const path = (env.PATH ?? "").split(":");
  const roots = path.filter(
    (entry, index) =>
      path[index + 1] === `${entry}/usr/sbin` &&
      !own.includes(entry) &&
      // The runtime names mounts `.mount_` + the image name's first 6 characters + 6 random ones.
      own.some((root) => {
        const prefix = posix.basename(root).slice(0, -6);
        return (
          prefix.startsWith(".mount_") &&
          posix.dirname(entry) === posix.dirname(root) &&
          posix.basename(entry).startsWith(prefix)
        );
      }),
  );
  dropAppImageRoots(env, roots);
}

/** Update handoff: the next app and the updater's own commands must not inherit this app's mount. */
export function dropOwnAppImageMountPaths(env: NodeJS.ProcessEnv): void {
  if (env.APPIMAGE) dropAppImageRoots(env, ownAppImageRoots(env));
}

// The PATH saved for Cloud agents' commands (the helper keeps it in its service and config) outlives every AppImage
// folder on it, another app's too: once that app exits, anyone can make the same folder in /tmp and put a `git` there
// (#5638). So it keeps none of them, nor this app's own, and each entry once, in its first place.
function savedShellPath(path: string, env: NodeJS.ProcessEnv): string {
  const own = ownAppImageRoots(env);
  return [...new Set(path.split(":"))]
    .filter(
      (entry) =>
        !inRoots(entry, own) &&
        !entry
          .split("/")
          .some((part) => /^(?:\.mount_|appimage_extracted_)/u.test(part)),
    )
    .join(":");
}

export async function ensurePackagedUserShellPath(
  args: EnsurePackagedUserShellPathArgs,
): Promise<EnsurePackagedUserShellPathResult> {
  if (args.platform !== "darwin" && args.platform !== "linux") {
    return { kind: "skipped", reason: "unsupported-platform" };
  }
  if (!args.isPackaged) {
    return { kind: "skipped", reason: "not-packaged" };
  }

  const spawnLoginShellPath =
    args.spawnLoginShellPath ?? defaultSpawnLoginShellPath;
  const result = await spawnLoginShellPath({
    args: ["-ilc", SHELL_PATH_COMMAND],
    command:
      args.platform === "darwin"
        ? MACOS_LOGIN_SHELL
        : (args.env.SHELL ?? "/bin/bash"),
    timeoutMs: args.timeoutMs ?? SHELL_PATH_TIMEOUT_MS,
  });

  if (result.error !== undefined) {
    warnShellPathFallback(args, result.error.message);
    return { kind: "unchanged", reason: "shell-error" };
  }

  if (result.signal !== null) {
    warnShellPathFallback(args, `shell exited from signal ${result.signal}`);
    return { kind: "unchanged", reason: "signal" };
  }

  if (result.status !== 0) {
    const stderr = result.stderr.trim();
    warnShellPathFallback(
      args,
      stderr.length > 0
        ? `shell exited with status ${result.status}: ${stderr}`
        : `shell exited with status ${result.status}`,
    );
    return { kind: "unchanged", reason: "non-zero-status" };
  }

  const start = result.stdout.indexOf(`${SHELL_PATH_START_MARKER}\0`);
  const end = result.stdout.indexOf(`\0${SHELL_PATH_END_MARKER}`, start);
  if (start < 0 || end < 0) {
    warnShellPathFallback(args, "shell output had no PATH markers");
    return { kind: "unchanged", reason: "missing-marker" };
  }
  const [rawPath = "", ...optOutValues] = result.stdout
    .slice(start + SHELL_PATH_START_MARKER.length + 1, end)
    .split("\0");
  const shellPath = rawPath.trim();
  if (shellPath.length === 0) {
    warnShellPathFallback(args, "shell returned an empty PATH");
    return { kind: "unchanged", reason: "empty-output" };
  }

  args.env.PATH = shellPath;
  // Left empty, the helper keeps its last good one, as after a failed lookup.
  args.env.CLOUDROOM_SHELL_PATH = savedShellPath(shellPath, args.env);
  for (const [index, name] of TELEMETRY_OPT_OUT_VARS.entries()) {
    const value = optOutValues[index]?.trim();
    if (args.env[name] === undefined && value) {
      args.env[name] = value;
    }
  }
  return { kind: "updated", path: shellPath };
}
