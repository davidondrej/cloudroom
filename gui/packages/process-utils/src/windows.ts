/// <reference path="./cross-spawn.d.ts" />
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, extname, isAbsolute, join, posix, resolve, sep, win32 } from "node:path";
import { promisify } from "node:util";
import parseCrossSpawnCommand from "cross-spawn/lib/parse.js";

// Windows process helpers, hand-ported from get-bb/bb#4610, #5429 and #5997
// (MIT). Every helper is a no-op or plain lookup off Windows.

const DEFAULT_WINDOWS_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const PROGRAM_SEARCH_GUARD = "NoDefaultCurrentDirectoryInExePath";

export function installWindowsProgramSearchGuard(): void {
  if (process.platform === "win32") process.env[PROGRAM_SEARCH_GUARD] = "1";
}

/** The file extensions Windows runs a bare command name with (PATHEXT). */
export function windowsExecutableExtensions(env: NodeJS.ProcessEnv): string[] {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATHEXT");
  return (env[key ?? "PATHEXT"] ?? DEFAULT_WINDOWS_PATHEXT)
    .split(";")
    .map((extension) => extension.trim().toLowerCase())
    .filter((extension) => extension.length > 0);
}

/** The Cursor CLI's login file on Linux and Windows; macOS keeps it in the Keychain. */
export function cursorAuthFile(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string | null {
  if (platform === "win32") {
    return win32.join(env.APPDATA || win32.join(home, "AppData", "Roaming"), "Cursor", "auth.json");
  }
  if (platform === "linux") {
    return posix.join(env.XDG_CONFIG_HOME || posix.join(home, ".config"), "cursor", "auth.json");
  }
  return null;
}

/** Decrypts a base64 Windows DPAPI blob for the current user as the Cursor CLI does: Windows PowerShell's ProtectedData,
 *  no entropy. The blob goes in on stdin, never on the command line, and the text comes back as base64. */
async function unprotectForCurrentUser(blob: string): Promise<string> {
  const pending = promisify(execFile)(
    win32.join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    ),
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; Add-Type -AssemblyName System.Security; [Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)))",
    ],
    { timeout: 15_000, windowsHide: true },
  );
  pending.child.stdin?.on("error", () => {}).end(blob);
  return Buffer.from((await pending).stdout, "base64").toString("utf8");
}

/** The Cursor CLI's saved login on Linux and Windows (auth.json), or null. Newer CLIs keep it in the OS secret store and
 *  leave only a `storedIn` marker in auth.json. On a Linux desktop that is the Secret Service (#3304): one item is read
 *  with `secret-tool search` without --unlock, like the CLI's own check, so a locked keyring shows no prompt; several
 *  matches read as none. On Windows it is the DPAPI-encrypted auth.dpapi beside auth.json (#3498). */
export async function readCursorAuth(
  file = cursorAuthFile(),
  platform = process.platform,
  unprotect = unprotectForCurrentUser,
): Promise<Record<string, unknown> | null> {
  const parse = (text: string | undefined) => {
    try { const value: unknown = JSON.parse(text ?? ""); return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; } catch { return null; }
  };
  const saved = file ? parse(await readFile(file, "utf8").catch(() => undefined)) : null;
  if (
    !file ||
    saved?.storedIn !== "os-secret-store" ||
    !Object.keys(saved).every((key) => key === "storedIn" || key === "dpopKey")
  )
    return saved;
  if (platform === "win32") {
    const sealed = parse(
      await readFile(join(dirname(file), "auth.dpapi"), "utf8").catch(
        () => undefined,
      ),
    );
    return sealed?.version === 1 &&
      typeof sealed.dpapi === "string" &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(sealed.dpapi)
      ? parse(await unprotect(sealed.dpapi).catch(() => undefined))
      : null;
  }
  if (platform !== "linux") return saved;
  const out = await promisify(execFile)("secret-tool", ["search", "--all", "service", "cursor-credentials", "account", "cursor-user"], { timeout: 10_000 }).then(result => result.stdout, () => "");
  const secrets = [...out.matchAll(/^secret = (.*)$/gm)];
  return out.match(/^\[/gm)?.length === 1 && secrets.length === 1 ? parse(secrets[0]![1]) : null;
}

/** Hermes Agent's data folder: HERMES_HOME, else %LOCALAPPDATA%\hermes on Windows (falling back to ~/.hermes when only that exists), else ~/.hermes. */
export function hermesHome(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  exists: (path: string) => boolean = existsSync,
): string {
  const configured = env.HERMES_HOME?.trim();
  if (configured) return configured;
  if (platform === "win32") {
    const native = win32.join(env.LOCALAPPDATA?.trim() || win32.join(home, "AppData", "Local"), "hermes");
    const legacy = win32.join(home, ".hermes");
    return !exists(native) && exists(legacy) ? legacy : native;
  }
  return posix.join(home, ".hermes");
}

/** A Windows app's environment as `NAME=value` entries: the user's variables come from the system there, not a login shell. */
export function userEnvironmentEntries(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env).map(([name, value]) => `${name}=${value ?? ""}`);
}

/**
 * Leaves one `PATH` key. Windows inherits `Path`, Cloudroom writes `PATH`, and
 * a child sees only one of them, so ours wins and the inherited copy goes.
 */
export function normalizeWindowsEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  if (platform !== "win32") return env;
  const pathKeys = Object.keys(env).filter(
    (key) => key.toUpperCase() === "PATH",
  );
  const value = env.PATH ?? env[pathKeys.sort()[0] ?? "PATH"];
  const normalized: NodeJS.ProcessEnv = {};
  for (const [key, entry] of Object.entries(env)) {
    const name = key.toUpperCase();
    if (name !== "PATH" && name !== PROGRAM_SEARCH_GUARD.toUpperCase()) {
      normalized[key] = entry;
    }
  }
  if (value !== undefined) normalized.PATH = value;
  normalized[PROGRAM_SEARCH_GUARD] = "1";
  return normalized;
}

function isRunnableFile(candidate: string): boolean {
  try {
    if (process.platform !== "win32") accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function windowsSearchExtensions(env: NodeJS.ProcessEnv): string[] {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATHEXT");
  const raw = (env[key ?? "PATHEXT"] ?? DEFAULT_WINDOWS_PATHEXT)
    .split(";")
    .map((extension) => extension.trim())
    .filter((extension) => extension.length > 0);
  if (sep !== "/") return raw.map((extension) => extension.toLowerCase());
  const out: string[] = [];
  for (const extension of raw) {
    const lower = extension.toLowerCase();
    if (!out.includes(lower)) out.push(lower);
    if (extension !== lower && !out.includes(extension)) out.push(extension);
  }
  return out;
}

function isFullyQualifiedWindowsDir(directory: string): boolean {
  // A POSIX host only fakes win32 in tests; there an absolute path is fully qualified.
  return sep === "/"
    ? isAbsolute(directory)
    : /^([A-Za-z]:[\\/]|[\\/]{2}[^\\/])/u.test(directory);
}

/**
 * Finds the file a command name runs, like the shell would. On Windows it
 * applies PATHEXT, so `codex` finds `codex.cmd` and skips npm's extensionless
 * POSIX shim, which Windows can't run.
 */
export function resolvePortableCommand(
  command: string,
  options: { cwd?: string; env: NodeJS.ProcessEnv },
): string | undefined {
  if (!command) return undefined;
  const env = normalizeWindowsEnv(options.env);
  const windows = process.platform === "win32";
  const extensions = !windows
    ? [""]
    : extname(command)
      ? ["", ...windowsSearchExtensions(env)]
      : windowsSearchExtensions(env);
  const hasDirectory =
    command.includes("/") || (windows && command.includes("\\"));
  const directories = hasDirectory
    ? [""]
    : (env.PATH ?? "")
        .split(windows ? ";" : delimiter)
        .map((directory) => directory.replace(/^"(.*)"$/u, "$1"))
        .filter((directory) =>
          windows ? isFullyQualifiedWindowsDir(directory) : isAbsolute(directory),
        );
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = hasDirectory
        ? resolve(options.cwd ?? process.cwd(), `${command}${extension}`)
        : join(directory, `${command}${extension}`);
      if (isRunnableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

const NPM_SHIM_HEAD =
  "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n";
const NPM_NODE_SHIM_PROG =
  '\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n';
const NPM_NODE_SHIM_END = ")\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ";

/** The file a portable spawn of `command` starts on Windows: PATH only for bare names, never `cwd`. */
export function resolveWindowsCommandFile(request: {
  command: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): string | undefined {
  if (process.platform !== "win32") return undefined;
  const env = normalizeWindowsEnv(request.env ?? process.env);
  const inheritedPath =
    env.PATH === undefined ? normalizeWindowsEnv(process.env).PATH : undefined;
  const searchEnv =
    inheritedPath === undefined ? env : { ...env, PATH: inheritedPath };
  return resolvePortableCommand(request.command, {
    cwd: request.cwd,
    env: searchEnv,
  });
}

export function resolveWindowsShim(request: {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}): { command: string; args: string[] } {
  const unchanged = { command: request.command, args: request.args };
  if (process.platform !== "win32") return unchanged;
  const shim = resolveWindowsCommandFile(request);
  if (shim === undefined || !/\.cmd$/iu.test(shim)) return unchanged;
  let source = "";
  try {
    source = readFileSync(shim, "utf8");
  } catch {}
  const target = /"%dp0%\\([^"\r\n]+\.(?:exe|[cm]?js))"(?: {3}| )%\*\r\n$/u.exec(
    source,
  )?.[1];
  if (target === undefined) return unchanged;
  const file = join(dirname(shim), ...target.split("\\"));
  if (/\.exe$/iu.test(target)) {
    return source === `${NPM_SHIM_HEAD}"%dp0%\\${target}"   %*\r\n`
      ? { command: file, args: request.args }
      : unchanged;
  }
  // cmd-shim 9 moved the PATHEXT change after endLocal. Match both templates exactly.
  const start = NPM_SHIM_HEAD + NPM_NODE_SHIM_PROG;
  const run = `"%_prog%"  "%dp0%\\${target}" %*\r\n`;
  if (
    source !== `${start}  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n${NPM_NODE_SHIM_END}${run}` &&
    source !== `${start}${NPM_NODE_SHIM_END}set PATHEXT=%PATHEXT:;.JS;=;% & ${run}`
  ) {
    return unchanged;
  }
  // Never a bare `node`: Windows looks in the working folder (often a project) before PATH. With no node.exe
  // beside the shim or on PATH, the missing sibling path fails with ENOENT, as a bare `node` would.
  const localNode = join(dirname(shim), "node.exe");
  return {
    command: existsSync(localNode) ? localNode : (nodeOnPath(request.env ?? process.env) ?? localNode),
    args: [file, ...request.args],
  };
}

/** The app's own Python, for skill scripts and browser-harness: Windows' `python3` is often the Store alias (#2358). Only on Windows, and only if the file is there. */
export function bundledWindowsPython(
  cliDirectory: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const python = resolve(
    cliDirectory,
    "../../server/dist/assets/python/python.exe",
  );
  return platform === "win32" && existsSync(python) ? python : undefined;
}

/**
 * `node.exe` from PATH's fully qualified folders only (`C:\…` or `\\server\share`), never the working folder,
 * a drive-relative `C:dir` or a rooted `\dir` (both resolve against the working folder's drive). An env without
 * PATH uses the parent's, as Windows does.
 */
export function nodeOnPath(env: NodeJS.ProcessEnv): string | undefined {
  return (normalizeWindowsEnv(env).PATH ?? normalizeWindowsEnv(process.env).PATH ?? "")
    .split(";")
    .map((directory) => directory.replace(/^"(.*)"$/u, "$1"))
    .filter(isFullyQualifiedWindowsDir)
    .map((directory) => join(directory, "node.exe"))
    .find(isRunnableFile);
}

/**
 * The command line node-pty should start. On Windows a `.cmd` or `.bat` runs
 * through `cmd.exe`, quoted the way cross-spawn quotes it (including `%`),
 * because node-pty passes arguments through unescaped. Ported from
 * get-bb/bb#5997 (MIT).
 */
export function preparePortablePtyCommand(request: {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}): { command: string; args: string[] | string } {
  if (process.platform !== "win32" || !/\.(cmd|bat)$/iu.test(request.command)) {
    return { command: request.command, args: request.args };
  }
  const parsed = parseCrossSpawnCommand(request.command, request.args, {
    cwd: request.cwd,
    env: request.env,
  });
  return {
    command: parsed.command,
    args: parsed.options.windowsVerbatimArguments
      ? parsed.args.join(" ")
      : parsed.args,
  };
}
