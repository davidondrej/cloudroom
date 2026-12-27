import { constants } from "node:fs";
import { access, open, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  experimental_commandOutput as commandOutput,
  experimental_formatCommand as formatCommand,
  experimental_npmGlobalInstallCommand as npmGlobalInstallCommand,
  experimental_npmLatestVersion as npmLatestVersion,
  experimental_versionFrom as versionFrom,
  type ProviderInstallationCommand,
  type ProviderInstallationStatus,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import { piAgentDir } from "./catalog.js";
import type { PiLaunchSpec } from "./pi-launch.js";

export const PI_MINIMUM_SUPPORTED_VERSION = "0.84.0";
export const PI_NPM_PACKAGE = "@earendil-works/pi-coding-agent";
export const SELF_UPDATE_MIN_VERSION = "0.84.0";
export const DIRECT_LOGIN_MIN_VERSION = "1.8.0";

const LATEST_RELEASE_URL = "https://pi.dev/api/latest-version";
const LATEST_FETCH_TIMEOUT_MS = 5_000;

// Cloudroom.exe as Node leaves stdin on NUL on Windows; open CONIN$ first (#757).
const WINDOWS_CONIN_BOOTSTRAP = String.raw`const tty=require('tty');if(!tty.isatty(0))try{const s=new tty.ReadStream(require('fs').openSync('\\\\.\\CONIN$','r+'));Object.defineProperty(process,'stdin',{configurable:true,get(){return s}})}catch{}import(require('url').pathToFileURL(process.argv[1]).href)`;

const selfUpdateSettingsSchema = z.object({
  selfUpdateCommand: z.array(z.string()).min(1),
});

const releaseApiSchema = z.object({ version: z.string() });

function bunBinaryName(): string {
  return process.platform === "win32" ? "bun.exe" : "bun";
}

function makeBunGlobalCommand(pkg: string): ProviderInstallationCommand {
  const command = bunBinaryName();
  const args = ["add", "-g", `${pkg}@latest`];
  return { command, args, displayCommand: formatCommand(command, args) };
}

function firstNonBlankLine(text: string | null): string | null {
  if (!text) return null;
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function isSubpath(childPath: string, rootDir: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(childPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function expandShellHome(rawPath: string): string {
  const homeDir = os.homedir();
  if (rawPath.startsWith("$HOME/")) return path.join(homeDir, rawPath.slice(6));
  if (rawPath.startsWith("${HOME}/")) {
    return path.join(homeDir, rawPath.slice(8));
  }
  if (rawPath.startsWith("~/")) return path.join(homeDir, rawPath.slice(2));
  return rawPath;
}

export async function inspectShellExecTarget(
  filePath: string,
): Promise<string | null> {
  const handle = await open(filePath, "r").catch(() => null);
  if (!handle) return null;
  try {
    const chunk = Buffer.alloc(8_192);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, 0);
    const head = chunk.subarray(0, bytesRead).toString("utf8");
    if (!head.startsWith("#!")) return null;
    for (const line of head.split(/\r?\n/u)) {
      const hit = /^\s*exec\s+(?:"([^"]+)"|'([^']+)'|(\S+))/u.exec(line);
      const target = hit?.[1] ?? hit?.[2] ?? hit?.[3];
      if (target !== undefined) return expandShellHome(target);
    }
    return null;
  } finally {
    await handle.close();
  }
}

async function isInstalledViaBun(
  executablePath: string | null,
): Promise<boolean> {
  if (!executablePath) return false;
  const bunBin = firstNonBlankLine(
    await commandOutput(bunBinaryName(), ["pm", "bin", "-g"]),
  );
  if (!bunBin) return false;
  if (isSubpath(executablePath, bunBin)) return true;

  const bunPiBin = path.join(
    bunBin,
    process.platform === "win32" ? "pi.exe" : "pi",
  );
  const [resolvedExec, resolvedBunPi] = await Promise.all([
    realpath(executablePath).catch(() => null),
    realpath(bunPiBin).catch(() => null),
  ]);
  if (
    resolvedExec !== null &&
    (isSubpath(resolvedExec, bunBin) || resolvedExec === resolvedBunPi)
  ) {
    return true;
  }

  const delegated = await inspectShellExecTarget(executablePath);
  if (!delegated) return false;
  if (path.resolve(delegated) === path.resolve(bunPiBin)) return true;
  const resolvedDelegated = await realpath(delegated).catch(() => null);
  return resolvedDelegated !== null && resolvedDelegated === resolvedBunPi;
}

export async function resolveGlobalInstaller(
  status: Pick<
    ProviderInstallationStatus,
    "executablePath" | "installSource" | "npmGlobalPackageVersion"
  >,
): Promise<{ command: ProviderInstallationCommand; ownsBinary: boolean }> {
  if (await isInstalledViaBun(status.executablePath)) {
    return { command: makeBunGlobalCommand(PI_NPM_PACKAGE), ownsBinary: true };
  }
  return {
    command: npmGlobalInstallCommand(PI_NPM_PACKAGE),
    ownsBinary:
      status.installSource === "npmGlobal" &&
      status.npmGlobalPackageVersion !== null,
  };
}

/**
 * Checks if Pi's install directory is writable (false for read-only system
 * installs like pacman's /usr/lib unless a custom update command is set, #4537).
 */
export async function canBinarySelfUpdate(
  executablePath: string,
): Promise<boolean> {
  if (process.env.PI_SELF_UPDATE_COMMAND?.trim()) return true;

  const settingsFile = path.join(piAgentDir(process.env), "settings.json");
  const configuredInSettings = await readFile(settingsFile, "utf8")
    .then(
      (raw) =>
        selfUpdateSettingsSchema.safeParse(
          JSON.parse(raw.replace(/^\uFEFF/u, "")),
        ).success,
    )
    .catch(() => false);
  if (configuredInSettings) return true;

  const unwrapped = await inspectShellExecTarget(executablePath);
  const target = await realpath(unwrapped ?? executablePath).catch(() => null);
  if (target === null) return true;

  const nested = await inspectShellExecTarget(target);
  const base = path.basename(target).toLowerCase();
  const isPiFile =
    base === "pi" ||
    base === "pi.exe" ||
    target.split(/[/\\]/u).includes("pi-coding-agent");
  if (nested !== null || !isPiFile) return true;

  return access(path.dirname(target), constants.W_OK).then(
    () => true,
    () => false,
  );
}

export async function fetchLatestPiVersion(): Promise<string | null> {
  try {
    const res = await fetch(LATEST_RELEASE_URL, {
      signal: AbortSignal.timeout(LATEST_FETCH_TIMEOUT_MS),
    });
    if (res.ok) {
      const parsed = releaseApiSchema.safeParse(await res.json());
      const ver = parsed.success ? versionFrom(parsed.data.version) : null;
      if (ver !== null) return ver;
    }
  } catch {
    // Fall back to npm when pi.dev is unreachable.
  }
  return npmLatestVersion(PI_NPM_PACKAGE);
}

export function formatLoginCommand(
  launch: PiLaunchSpec,
  extraArgs: readonly string[] = [],
): string {
  if (!launch.bundled) {
    return formatCommand("pi", [...extraArgs]);
  }
  const envEntries = Object.entries(launch.envOverrides ?? {});
  if (process.platform === "win32") {
    const tokens = [
      launch.command,
      ...(envEntries.length > 0 ? ["-e", WINDOWS_CONIN_BOOTSTRAP] : []),
      ...launch.args,
      ...extraArgs,
    ];
    const prefix = envEntries.map(
      ([k, v]) => `$env:${k}='${v.replaceAll("'", "''")}';`,
    );
    return [
      ...prefix,
      `cmd.exe /d /s /c --% "${tokens.map((t) => `"${t}"`).join(" ")}"`,
    ].join(" ");
  }

  return [
    "/usr/bin/env",
    ...envEntries.map(([k, v]) => `${k}=${formatCommand(v, [])}`),
    formatCommand(launch.command, [...launch.args, ...extraArgs]),
  ].join(" ");
}
