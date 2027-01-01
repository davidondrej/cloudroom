import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { dirname, join, win32 } from "node:path";
import { promisify } from "node:util";

const BUNDLED_CLI_TARGET = /\/node_modules\/(?:room-runtime|bb-app)\/host-daemon\/dist\/[^/]+$/;
const SHIM_MARKER = "#!/bin/sh\n# Managed by Cloudroom";
const CMD_SHIM_MARKER = "@echo off\r\nrem Managed by Cloudroom";
const SHIM_NOTE =
  ", which rewrites it on launch. Delete this line to keep your own edits.";
// Agent sandboxes often hide FUSE (#1091), so run the bundled CLI Cloudroom
// puts in ROOM_CLI before mounting the AppImage (the CLI's own re-exec rule).
const SHIM_HEAD = `${SHIM_MARKER}${SHIM_NOTE}
[ "$ROOM_CLI_REEXEC" != 1 ] && [ -f "$ROOM_CLI" ] && [ -x "$ROOM_CLI" ] && ROOM_CLI_REEXEC=1 exec "$ROOM_CLI" "$@"
ELECTRON_RUN_AS_NODE=1 exec `;
const SHIM_TAIL = ` --input-type=module --eval 'if (process.argv.at(-1) === "--no-sandbox") process.argv.pop(); process.argv[1] = process.env.APPDIR + "/resources/app.asar.unpacked/node_modules/room-runtime/host-daemon/dist/room-cli"; await import(process.getBuiltinModule("node:url").pathToFileURL(process.argv[1]).href);' -- room-cli "$@" --no-sandbox\n`;

export type RoomCliShimResult =
  | {
      kind: "created" | "repaired" | "unchanged" | "added-to-path";
      shimPath: string;
    }
  | {
      kind: "skipped";
      reason: "missing-cli" | "translocated" | "user-owned";
      shimPath: string;
    };

interface EnsureRoomCliShimArgs {
  appImagePath?: string;
  cliPath: string;
  dataDir?: string;
  homeDir: string;
}

interface EnsureWindowsRoomCliShimsArgs {
  cliPath: string;
  homeDir: string;
  /** The app's PATH. Without the shims' folder, it's added to the user Path. */
  path: string | undefined;
  addToUserPath?: () => Promise<string>;
}

interface EnsureShimArgs {
  cliPath: string;
  executable: boolean;
  marker: string;
  script: string | null;
  shimPath: string;
}

// As Codex's install does (provider-maintenance.ts): the raw Path keeps its kind and every entry, only the shims'
// folder is added, and the change is broadcast so new terminals see it. No double quotes: PowerShell misreads them.
const ADD_SHIM_DIR_TO_USER_PATH = [
  "$ErrorActionPreference = 'Stop'",
  "$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
  "$p = [string]$k.GetValue('Path', $null, 'DoNotExpandEnvironmentNames')",
  "$t = if ($p) { $k.GetValueKind('Path') } else { 'ExpandString' }",
  "$b = Join-Path $env:USERPROFILE '.local\\bin'",
  "if (@([Environment]::ExpandEnvironmentVariables($p).Split(';') | ForEach-Object { $_.Trim().TrimEnd('\\') }) -contains $b) { exit 0 }",
  "$e = if ($t -eq 'ExpandString') { [char]37 + 'USERPROFILE' + [char]37 + '\\.local\\bin' } else { $b }",
  "$k.SetValue('Path', ((@($p.TrimEnd(';'), $e) | Where-Object { $_ }) -join ';'), $t)",
  "[Environment]::SetEnvironmentVariable('CLOUDROOM_PATH_REFRESH', $null, 'User')",
  "'added'",
].join("; ");

export function resolveBundledRoomCliPath(appPath: string): string {
  return join(
    `${appPath}.unpacked`,
    "node_modules",
    "room-runtime",
    "host-daemon",
    "dist",
    "room-cli",
  );
}

export function appImageRoomCliShim(appImagePath: string): string {
  return `${SHIM_HEAD}'${appImagePath.replaceAll("'", "'\\''")}'${SHIM_TAIL}`;
}

/** Windows (#4391): room-cli.cmd for cmd.exe and PowerShell, room-cli for Git Bash, each running the bundled launcher. */
export function windowsRoomCliShims(
  shimDir: string,
  cliPath: string,
): { cmd: string; sh: string } {
  // cmd.exe reads a .cmd in the console's code page, so a non-ASCII user folder is reached through %~dp0.
  const target = win32
    .relative(shimDir, `${cliPath}.cmd`)
    .replaceAll("%", "%%");
  return {
    cmd: `${CMD_SHIM_MARKER}${SHIM_NOTE}\r\n"${win32.isAbsolute(target) ? "" : "%~dp0"}${target}" %*\r\n`,
    sh: `${SHIM_MARKER}${SHIM_NOTE}\nexec '${cliPath.replaceAll("\\", "/").replaceAll("'", "'\\''")}' "$@"\n`,
  };
}

function hasWindowsPathEntry(pathValue: string | undefined, dir: string) {
  const key = (entry: string) =>
    win32.normalize(entry.trim()).replace(/\\+$/u, "").toLowerCase();
  return (pathValue ?? "")
    .split(";")
    .some((entry) => entry.trim() !== "" && key(entry) === key(dir));
}

async function addShimDirToUserPath(): Promise<string> {
  const powershell = win32.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const { stdout } = await promisify(execFile)(
    powershell,
    ["-NoProfile", "-NonInteractive", "-Command", ADD_SHIM_DIR_TO_USER_PATH],
    { timeout: 30_000, windowsHide: true },
  );
  return stdout;
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error
    ? String(error.code)
    : undefined;
}

async function readShimTarget(
  shimPath: string,
): Promise<string | null | "not-a-link"> {
  try {
    return await fs.readlink(shimPath);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    if (errorCode(error) === "EINVAL") return "not-a-link";
    throw error;
  }
}

export async function ensureRoomCliShim(
  args: EnsureRoomCliShimArgs,
): Promise<RoomCliShimResult> {
  const shimPath = join(args.homeDir, ".local", "bin", "room-cli");
  if (args.cliPath.includes("/AppTranslocation/")) {
    return { kind: "skipped", reason: "translocated", shimPath };
  }
  try {
    await fs.access(args.cliPath, fs.constants.X_OK);
  } catch {
    return { kind: "skipped", reason: "missing-cli", shimPath };
  }
  const shim = {
    cliPath: args.cliPath,
    executable: true,
    marker: SHIM_MARKER,
    script: args.appImagePath ? appImageRoomCliShim(args.appImagePath) : null,
  };
  // Both Mac helpers put the app's bin on PATH even when the login shell omits ~/.local/bin.
  const helperPath = args.dataDir && join(args.dataDir, "bin", "room-cli");
  const [local] = await Promise.all([
    ensureShim({ ...shim, shimPath }),
    helperPath &&
      helperPath !== shimPath &&
      ensureShim({ ...shim, shimPath: helperPath }),
  ]);
  return local;
}

export async function ensureWindowsRoomCliShims(
  args: EnsureWindowsRoomCliShimsArgs,
): Promise<RoomCliShimResult[]> {
  const shimDir = join(args.homeDir, ".local", "bin");
  const cmdPath = join(shimDir, "room-cli.cmd");
  const shPath = join(shimDir, "room-cli");
  try {
    await Promise.all([
      fs.access(args.cliPath),
      fs.access(`${args.cliPath}.cmd`),
    ]);
  } catch {
    return [cmdPath, shPath].map((shimPath): RoomCliShimResult => ({
      kind: "skipped",
      reason: "missing-cli",
      shimPath,
    }));
  }
  const scripts = windowsRoomCliShims(shimDir, args.cliPath);
  const shim = { cliPath: args.cliPath, executable: false };
  const results = [
    await ensureShim({
      ...shim,
      marker: CMD_SHIM_MARKER,
      script: scripts.cmd,
      shimPath: cmdPath,
    }),
    await ensureShim({
      ...shim,
      marker: SHIM_MARKER,
      script: scripts.sh,
      shimPath: shPath,
    }),
  ];
  if (
    results.some((result) => result.kind !== "skipped") &&
    !hasWindowsPathEntry(args.path, shimDir)
  ) {
    const output = await (args.addToUserPath ?? addShimDirToUserPath)();
    if (output.includes("added")) {
      results.push({ kind: "added-to-path", shimPath: shimDir });
    }
  }
  return results;
}

async function ensureShim(args: EnsureShimArgs): Promise<RoomCliShimResult> {
  const { script, shimPath } = args;
  const current = await readShimTarget(shimPath);
  if (current === "not-a-link") {
    const stat = await fs.lstat(shimPath);
    const text =
      stat.isFile() && stat.size < 4096
        ? await fs.readFile(shimPath, "utf8")
        : "";
    if (!text.startsWith(args.marker)) {
      return { kind: "skipped", reason: "user-owned", shimPath };
    }
    // Windows has no execute bit.
    if (text === script && (!args.executable || (stat.mode & 0o100) !== 0)) {
      return { kind: "unchanged", shimPath };
    }
  } else if (!script && current === args.cliPath) {
    return { kind: "unchanged", shimPath };
  } else if (current !== null && !BUNDLED_CLI_TARGET.test(current)) {
    return { kind: "skipped", reason: "user-owned", shimPath };
  }

  await fs.mkdir(dirname(shimPath), { recursive: true });
  const tempPath = `${shimPath}.${process.pid}.tmp`;
  try {
    if (current === null && !script) {
      await fs.symlink(args.cliPath, shimPath);
      return { kind: "created", shimPath };
    }
    await fs.rm(tempPath, { force: true });
    if (script) {
      const file = await fs.open(tempPath, "wx", 0o755);
      await file
        .writeFile(script)
        .then(() => file.sync())
        .finally(() => file.close());
    } else {
      await fs.symlink(args.cliPath, tempPath);
    }
    if (current === null) await fs.link(tempPath, shimPath);
    else await fs.rename(tempPath, shimPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true });
    if (errorCode(error) === "EEXIST") return ensureShim(args);
    throw error;
  }
  await fs.rm(tempPath, { force: true });
  return { kind: current === null ? "created" : "repaired", shimPath };
}
