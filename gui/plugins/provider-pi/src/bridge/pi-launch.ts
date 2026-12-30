import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  experimental_resolveWindowsCommandFile as resolveWindowsCommandFile,
  sanitizeInheritedChildProcessEnv,
  withoutBridgeRuntimeEnv,
} from "@cloudroom/plugin-sdk/provider-bridge";

export const PI_BRIDGE_COMMAND_ENV = "ROOM_PI_BRIDGE_COMMAND";
export const PI_BRIDGE_ARGS_ENV = "ROOM_PI_BRIDGE_ARGS";
export const PI_BUNDLED_CLI_ENV = "ROOM_BUNDLED_PI_CLI";

/** Stay under agent-runtime's 120s creation/resume timeout so users get this error (#183). */
const DEFAULT_STARTUP_BUDGET_MS = 100_000;

const ANSI_SGR_PATTERN = /\u001b\[[\d;]*m/gu;
// The second form is what older managed installs were reported to write.
const WINDOWS_MANAGED_LAUNCH_LINES = [
  '"%node%" "%~dp0pi-launcher.js" %*',
  'node "%~dp0pi-launcher.js" %*',
];
const WINDOWS_MANAGED_NODE_CHECK =
  'IF EXIST "%LOCALAPPDATA%\\pi-node\\current\\node.exe" SET "node=%LOCALAPPDATA%\\pi-node\\current\\node.exe"';
const SAFE_RELEASE_VERSION = /^[0-9A-Za-z._+-]+$/u;
const DOTS_ONLY = /^\.+$/u;

export interface PiLaunchSpec {
  command: string;
  args: string[];
  bundled?: boolean;
  envOverrides?: Record<string, string>;
}

export interface ManagedWindowsLaunch {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export function piReadinessTimeoutMs(): number {
  const configured = Number(process.env.ROOM_PI_BRIDGE_READINESS_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_STARTUP_BUDGET_MS;
}

export function formatPiStartupTimeoutError(
  timeoutMs: number,
  stderrTail: string,
): Error {
  const secs = Math.max(1, Math.round(timeoutMs / 1_000));
  const summary = `Pi took more than ${secs} s to start. A slow Pi extension or package is the likely cause; run with PI_TIMING=1 to see which.`;
  const cleanedTail = stderrTail
    .replace(ANSI_SGR_PATTERN, "")
    .trim()
    .slice(-500);
  return new Error(cleanedTail ? `${summary}\n${cleanedTail}` : summary);
}

export function buildPiChildEnv(
  overrides: Record<string, string>,
): NodeJS.ProcessEnv {
  const env = withoutBridgeRuntimeEnv(
    sanitizeInheritedChildProcessEnv({ env: process.env }),
  );
  // A parent Pi session's tools file is not ours; sessions pass their own (#5718).
  delete env.PI_BB_TOOLS_FILE;
  return { ...env, ...overrides };
}

function commandExistsOnPath(command: string, env: NodeJS.ProcessEnv): boolean {
  const pathValue = env.PATH ?? env.Path ?? "";
  if (!pathValue) return false;

  const suffixes =
    process.platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter(Boolean)
          .map((ext) => ext.toLowerCase())
      : [""];

  for (const rawDir of pathValue.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/u, "$1");
    if (!dir) continue;
    for (const suffix of suffixes) {
      const candidate = path.join(dir, `${command}${suffix}`);
      try {
        if (statSync(candidate).isFile()) return true;
      } catch {
        // Entry missing or unreadable; continue scanning PATH.
      }
    }
  }
  return false;
}

function parseOverrideArgs(raw: string | undefined): string[] {
  if (!raw) return [];
  const decoded: unknown = JSON.parse(raw);
  if (
    !Array.isArray(decoded) ||
    !decoded.every((entry): entry is string => typeof entry === "string")
  ) {
    throw new Error(`${PI_BRIDGE_ARGS_ENV} must be a JSON array of strings`);
  }
  return decoded;
}

export function resolvePiLaunch(env: NodeJS.ProcessEnv): PiLaunchSpec {
  const overrideCommand = env[PI_BRIDGE_COMMAND_ENV];
  if (overrideCommand) {
    return {
      command: overrideCommand,
      args: parseOverrideArgs(env[PI_BRIDGE_ARGS_ENV]),
    };
  }

  const bundledEntry = env[PI_BUNDLED_CLI_ENV]?.trim();
  if (
    bundledEntry &&
    !commandExistsOnPath("pi", env) &&
    existsSync(bundledEntry)
  ) {
    const runAsElectronNode =
      Boolean(process.versions.electron) || env.ELECTRON_RUN_AS_NODE === "1";
    return {
      command: process.execPath,
      args: [bundledEntry],
      bundled: true,
      ...(runAsElectronNode
        ? { envOverrides: { ELECTRON_RUN_AS_NODE: "1" } }
        : {}),
    };
  }

  return { command: "pi", args: [] };
}

function readUtf8NoBom(filePath: string): string {
  return readFileSync(filePath, "utf8").replace(/^\uFEFF/u, "");
}

function isContainedFile(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return (
    !rel.startsWith("..") &&
    !path.isAbsolute(rel) &&
    statSync(targetPath).isFile()
  );
}

/**
 * Unwraps Pi's managed Windows `pi.cmd` + `pi-launcher.js` shim so fd 3 and fd 4
 * stay open on the real Node process instead of being dropped by cmd.exe / inherit.
 */
export function resolveManagedWindowsPi(
  _cwd: string,
  env: NodeJS.ProcessEnv,
): ManagedWindowsLaunch | null {
  try {
    // Never search the project cwd for `pi` or `node`; resolve from PATH only.
    const cmdShim = resolveWindowsCommandFile({ command: "pi", env });
    if (!cmdShim || path.basename(cmdShim).toLowerCase() !== "pi.cmd") {
      return null;
    }

    const shimText = readUtf8NoBom(cmdShim);
    const shimLines = shimText.split(/\r?\n/u);
    if (!WINDOWS_MANAGED_LAUNCH_LINES.some((line) => shimLines.includes(line))) {
      return null;
    }

    const installRoot = path.join(
      path.dirname(path.dirname(cmdShim)),
      "install",
    );
    const metadata = JSON.parse(
      readUtf8NoBom(path.join(installRoot, "managed-install.json")),
    ) as { kind?: unknown; layout?: unknown };
    if (
      metadata?.kind !== "pi-managed-install" ||
      metadata.layout !== "releases-v1"
    ) {
      return null;
    }

    const releaseVersion = readUtf8NoBom(
      path.join(installRoot, "current-version"),
    ).trim();
    if (
      !SAFE_RELEASE_VERSION.test(releaseVersion) ||
      DOTS_ONLY.test(releaseVersion)
    ) {
      return null;
    }

    const packageDir = path.join(
      installRoot,
      "releases",
      releaseVersion,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
    );
    const pkgJson = JSON.parse(
      readUtf8NoBom(path.join(packageDir, "package.json")),
    ) as { bin?: { pi?: unknown } };
    if (typeof pkgJson.bin?.pi !== "string") {
      return null;
    }

    const cliScript = path.resolve(packageDir, pkgJson.bin.pi);
    if (!isContainedFile(packageDir, cliScript)) {
      return null;
    }

    const bundledNode = path.join(
      env.LOCALAPPDATA ?? "",
      "pi-node",
      "current",
      "node.exe",
    );
    const nodeBinary =
      env.LOCALAPPDATA &&
      path.isAbsolute(env.LOCALAPPDATA) &&
      shimText.includes(WINDOWS_MANAGED_NODE_CHECK) &&
      existsSync(bundledNode)
        ? bundledNode
        : resolveWindowsCommandFile({ command: "node", env });
    if (!nodeBinary || !/\.exe$/iu.test(nodeBinary)) {
      return null;
    }

    return {
      command: nodeBinary,
      args: [cliScript],
      env: { ...env, PI_MANAGED_INSTALL_ROOT: installRoot },
    };
  } catch {
    return null;
  }
}
