import { constants } from "node:fs";
import { access, open, readFile, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type ProviderHealthResult,
  type ProviderInstallationCommand,
  type ProviderInstallationRunResult,
  type ProviderInstallationStatus,
  experimental_commandOutput as commandOutput,
  experimental_compareVersions as compareVersions,
  experimental_execPortableFile as execPortableFile,
  experimental_formatCommand as formatCommand,
  experimental_installationRunUnavailable as installationRunUnavailable,
  experimental_installationVerification as installationVerification,
  experimental_npmGlobalInstallCommand as npmGlobalInstallCommand,
  experimental_npmGlobalInstallSource as npmGlobalInstallSource,
  experimental_npmLatestVersion as npmLatestVersion,
  experimental_probeNpmGlobalPackage as probeNpmGlobalPackage,
  experimental_resolveExecutablePath as resolveExecutablePath,
  experimental_versionFrom as versionFrom,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import { piAgentDir } from "./catalog.js";
import { resolvePiLaunch } from "./rpc-child.js";

export const PI_MINIMUM_SUPPORTED_VERSION = "0.84.0";
export const PI_NPM_PACKAGE = "@earendil-works/pi-coding-agent";
const PI_SELF_UPDATE_MINIMUM_VERSION = "0.84.0";
const PI_LATEST_VERSION_URL = "https://pi.dev/api/latest-version";
const LATEST_VERSION_TIMEOUT_MS = 5_000;
const VERSION_PROBE_TIMEOUT_MS = 15_000;
const INSTALL_GATE_TTL_MS = 30_000;

type PiVersionProbe =
  | { version: string; failure: null }
  | { version: null; failure: string };

function bunCommand(): string {
  return process.platform === "win32" ? "bun.exe" : "bun";
}

function bunGlobalInstallCommand(
  npmPackage: string,
): ProviderInstallationCommand {
  const command = bunCommand();
  const args = ["add", "-g", `${npmPackage}@latest`];
  return { command, args, displayCommand: formatCommand(command, args) };
}

function firstOutputLine(output: string | null): string | null {
  return (
    output
      ?.split(/\r?\n/u)
      .map((line) => line.trim())
      .find(Boolean) ?? null
  );
}

function pathIsInside(child: string, parent: string): boolean {
  const relativePath = path.relative(path.resolve(parent), path.resolve(child));
  return (
    relativePath === "" ||
    (!relativePath.startsWith("..") && !path.isAbsolute(relativePath))
  );
}

function expandHomePath(value: string): string {
  const home = os.homedir();
  if (value.startsWith("$HOME/")) return path.join(home, value.slice(6));
  if (value.startsWith("${HOME}/")) return path.join(home, value.slice(8));
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

async function shellExecTarget(executablePath: string): Promise<string | null> {
  const handle = await open(executablePath, "r").catch(() => null);
  if (handle === null) return null;
  try {
    const buffer = Buffer.alloc(8_192);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const source = buffer.subarray(0, bytesRead).toString("utf8");
    if (!source.startsWith("#!")) return null;
    for (const line of source.split(/\r?\n/u)) {
      const match = line.match(/^\s*exec\s+(?:"([^"]+)"|'([^']+)'|(\S+))/u);
      const target = match?.[1] ?? match?.[2] ?? match?.[3];
      if (target !== undefined) return expandHomePath(target);
    }
    return null;
  } finally {
    await handle.close();
  }
}

async function isBunManagedPi(executablePath: string | null): Promise<boolean> {
  if (executablePath === null) return false;
  const bunBin = firstOutputLine(
    await commandOutput(bunCommand(), ["pm", "bin", "-g"]),
  );
  if (bunBin === null) return false;
  if (pathIsInside(executablePath, bunBin)) return true;
  const bunPi = path.join(
    bunBin,
    process.platform === "win32" ? "pi.exe" : "pi",
  );
  const [resolvedExecutable, resolvedBunPi] = await Promise.all([
    realpath(executablePath).catch(() => null),
    realpath(bunPi).catch(() => null),
  ]);
  if (
    resolvedExecutable !== null &&
    (pathIsInside(resolvedExecutable, bunBin) ||
      resolvedExecutable === resolvedBunPi)
  ) {
    return true;
  }
  const delegatedTarget = await shellExecTarget(executablePath);
  if (delegatedTarget === null) return false;
  if (path.resolve(delegatedTarget) === path.resolve(bunPi)) return true;
  const resolvedDelegatedTarget = await realpath(delegatedTarget).catch(
    () => null,
  );
  return (
    resolvedDelegatedTarget !== null &&
    resolvedDelegatedTarget === resolvedBunPi
  );
}

/** Bun's or npm's global install, and whether it owns the copy Cloudroom runs. */
async function piGlobalInstall(
  status: Pick<
    ProviderInstallationStatus,
    "executablePath" | "installSource" | "npmGlobalPackageVersion"
  >,
): Promise<{ command: ProviderInstallationCommand; ownsPi: boolean }> {
  if (await isBunManagedPi(status.executablePath)) {
    return { command: bunGlobalInstallCommand(PI_NPM_PACKAGE), ownsPi: true };
  }
  return {
    command: npmGlobalInstallCommand(PI_NPM_PACKAGE),
    // Pi's own installer can link into npm's bin folder (~/.local/bin), so npm must also list it.
    ownsPi:
      status.installSource === "npmGlobal" &&
      status.npmGlobalPackageVersion !== null,
  };
}

/**
 * `pi update` updates the copy Cloudroom runs, however it was installed: Pi's
 * own installer, npm (its own prefix), pnpm, or Bun. A global `npm install`
 * can update a different copy (#121). Older Pi may prompt, so it keeps the
 * global install.
 */
function piSelfUpdates(currentVersion: string | null): boolean {
  return (
    currentVersion !== null &&
    compareVersions(currentVersion, PI_SELF_UPDATE_MINIMUM_VERSION) >= 0
  );
}

/**
 * False when `pi update` would refuse the copy Cloudroom runs: Pi can't write
 * its own folder, as with Omarchy's pacman install in /usr/lib (#4537). Pi runs
 * a configured update command instead, wherever it lives.
 */
async function piCanUpdateItself(executablePath: string): Promise<boolean> {
  if (process.env.PI_SELF_UPDATE_COMMAND?.trim()) return true;
  const configured = await readFile(
    path.join(piAgentDir(process.env), "settings.json"),
    "utf8",
  )
    .then(
      (raw) =>
        z
          .object({ selfUpdateCommand: z.array(z.string()).min(1) })
          .safeParse(JSON.parse(raw.replace(/^\uFEFF/u, ""))).success,
    )
    .catch(() => false);
  if (configured) return true;
  // A wrapper script (Omarchy's /usr/bin/pi) execs the real Pi.
  const target = await realpath(
    (await shellExecTarget(executablePath)) ?? executablePath,
  ).catch(() => null);
  // Only Pi's own file shows where Pi lives. A shim (mise, asdf, `env`), a
  // second wrapper, or no file keeps offering `pi update`, as before.
  if (
    target === null ||
    (await shellExecTarget(target)) !== null ||
    !(
      ["pi", "pi.exe"].includes(path.basename(target).toLowerCase()) ||
      target.split(/[/\\]/u).includes("pi-coding-agent")
    )
  ) {
    return true;
  }
  return access(path.dirname(target), constants.W_OK).then(
    () => true,
    () => false,
  );
}

/** The version `pi update` installs: pi.dev's, else npm's. */
async function piLatestVersion(): Promise<string | null> {
  try {
    const response = await fetch(PI_LATEST_VERSION_URL, {
      signal: AbortSignal.timeout(LATEST_VERSION_TIMEOUT_MS),
    });
    if (response.ok) {
      const latest = versionFrom(
        z.object({ version: z.string() }).parse(await response.json()).version,
      );
      if (latest !== null) return latest;
    }
  } catch {
    // Offline, blocked, or a changed reply: ask npm instead.
  }
  return npmLatestVersion(PI_NPM_PACKAGE);
}

function piSelfUpdateCommand(
  executablePath: string | null,
): ProviderInstallationCommand {
  const launch = resolvePiLaunch(process.env);
  return {
    command: executablePath ?? launch.command,
    args: [...launch.args, "update"],
    displayCommand: formatCommand("pi", ["update"]),
  };
}

export async function probePiVersion(): Promise<PiVersionProbe> {
  const launch = resolvePiLaunch(process.env);
  const display = formatCommand(launch.command, [...launch.args, "--version"]);
  let stdout: string;
  try {
    ({ stdout } = await execPortableFile(
      launch.command,
      [...launch.args, "--version"],
      {
        timeoutMs: VERSION_PROBE_TIMEOUT_MS,
        ...(launch.envOverrides
          ? { env: { ...process.env, ...launch.envOverrides } }
          : {}),
      },
    ));
  } catch (error) {
    return {
      version: null,
      failure: `\`${display}\` ${describePiVersionProbeFailure(error)}`,
    };
  }
  const version = versionFrom(stdout);
  return version === null
    ? { version: null, failure: `\`${display}\` printed no version` }
    : { version, failure: null };
}

export function describePiVersionProbeFailure(error: unknown): string {
  const failed =
    error !== null && typeof error === "object"
      ? (error as { code?: unknown; killed?: unknown; signal?: unknown })
      : null;
  if (failed?.killed === true) {
    return `timed out after ${VERSION_PROBE_TIMEOUT_MS / 1000} s`;
  }
  if (typeof failed?.signal === "string") {
    return `was stopped by ${failed.signal} before it answered`;
  }
  if (failed?.code !== undefined && failed.code !== null) {
    return `exited with ${String(failed.code)}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export async function getPiProviderInstallationStatus(): Promise<ProviderInstallationStatus> {
  const launch = resolvePiLaunch(process.env);
  const [resolvedExecutable, probe, latestVersion, npmGlobal] =
    await Promise.all([
      launch.bundled
        ? Promise.resolve(launch.args[0] ?? launch.command)
        : resolveExecutablePath(launch.command),
      probePiVersion(),
      launch.bundled ? Promise.resolve(null) : piLatestVersion(),
      launch.bundled
        ? Promise.resolve({ npmBin: null, npmGlobalPackageVersion: null })
        : probeNpmGlobalPackage(PI_NPM_PACKAGE),
    ]);
  const currentVersion = probe.version;
  const installed = launch.bundled
    ? currentVersion !== null
    : resolvedExecutable !== null || currentVersion !== null;
  const installSource = launch.bundled
    ? "external"
    : npmGlobalInstallSource({
        installed,
        executablePath: resolvedExecutable,
        npmBin: npmGlobal.npmBin,
      });
  const needsUpdate =
    !launch.bundled &&
    installed &&
    currentVersion !== null &&
    latestVersion !== null &&
    compareVersions(latestVersion, currentVersion) > 0;
  const versionUnsupported =
    installed &&
    currentVersion !== null &&
    compareVersions(currentVersion, PI_MINIMUM_SUPPORTED_VERSION) < 0;
  const actionKind = launch.bundled
    ? null
    : !installed
      ? "install"
      : needsUpdate || versionUnsupported
        ? "update"
        : null;
  // A system package's Pi is the user's to update, like Claude's (#4537).
  const updateRefused =
    actionKind === "update" &&
    piSelfUpdates(currentVersion) &&
    launch.args.length === 0 &&
    resolvedExecutable !== null &&
    !(await piCanUpdateItself(resolvedExecutable));
  const installAction: ProviderInstallationStatus["installAction"] =
    actionKind === null || updateRefused
      ? null
      : {
          kind: actionKind,
          label: actionKind === "install" ? "Install" : "Update",
          command: (actionKind === "update" && piSelfUpdates(currentVersion)
            ? piSelfUpdateCommand(resolvedExecutable)
            : (
                await piGlobalInstall({
                  executablePath: resolvedExecutable,
                  installSource,
                  npmGlobalPackageVersion: npmGlobal.npmGlobalPackageVersion,
                })
              ).command
          ).displayCommand,
        };

  return {
    executableName: "pi",
    executablePath: resolvedExecutable,
    installed,
    installSource,
    currentVersion,
    latestVersion,
    minimumSupportedVersion: PI_MINIMUM_SUPPORTED_VERSION,
    npmPackageName: PI_NPM_PACKAGE,
    npmGlobalPackageVersion: npmGlobal.npmGlobalPackageVersion,
    installAction,
    needsUpdate,
    versionUnsupported,
  };
}

export async function getPiProviderInstallationRun(
  action: "install" | "update",
): Promise<ProviderInstallationRunResult> {
  const status = await getPiProviderInstallationStatus();
  if (status.installAction?.kind !== action) {
    return installationRunUnavailable("Pi", action, status);
  }
  const verification = installationVerification(status, action);
  const globalInstall = await piGlobalInstall(status);
  if (action === "install" || !piSelfUpdates(status.currentVersion)) {
    return { available: true, command: globalInstall.command, verification };
  }
  return {
    available: true,
    command: piSelfUpdateCommand(status.executablePath),
    verification,
    // Only a global install that owns this copy can repair a failed `pi update`
    // (e.g. Bun on Windows, which Pi won't update). Others would add a second Pi.
    ...(globalInstall.ownsPi ? { fallback: globalInstall.command } : {}),
  };
}

// Cloudroom.exe as Node leaves stdin on `nul`, so Pi would start in print
// mode and exit 0 at once. Read the console instead, then run Pi's cli.js.
// No `"`, `%`, or `|`: cmd.exe and PowerShell's `--%` pass it as-is.
const WINDOWS_CONSOLE_STDIN = String.raw`const tty=require('tty');if(!tty.isatty(0))try{const s=new tty.ReadStream(require('fs').openSync('\\\\.\\CONIN$','r+'));Object.defineProperty(process,'stdin',{configurable:true,get(){return s}})}catch{}import(require('url').pathToFileURL(process.argv[1]).href)`;

/**
 * What the Log in terminal runs. With no `pi` on PATH Cloudroom runs its
 * bundled CLI, so run that one, as Node, the way the bridge does.
 */
function piLoginCommand(launch: ReturnType<typeof resolvePiLaunch>, args: string[] = []): string {
  if (!launch.bundled) return formatCommand("pi", args);
  const env = Object.entries(launch.envOverrides ?? {});
  if (process.platform === "win32") {
    // Windows terminals run PowerShell, which doesn't wait for a GUI-subsystem
    // exe like Cloudroom.exe; cmd.exe does (#757). `--%` passes cmd's quotes as-is.
    const argv = [
      launch.command,
      ...(env.length > 0 ? ["-e", WINDOWS_CONSOLE_STDIN] : []),
      ...launch.args,
      ...args,
    ];
    return [
      ...env.map(
        ([name, value]) => `$env:${name}='${value.replaceAll("'", "''")}';`,
      ),
      `cmd.exe /d /s /c --% "${argv.map((part) => `"${part}"`).join(" ")}"`,
    ].join(" ");
  }
  // `env` sets the variable and runs a quoted path in any shell (Nushell, fish, csh).
  return [
    "/usr/bin/env",
    ...env.map(([name, value]) => `${name}=${formatCommand(value, [])}`),
    formatCommand(launch.command, [...launch.args, ...args]),
  ].join(" ");
}

export function piHealthResult(
  status:
    | "ready"
    | "not_installed"
    | "unauthenticated"
    | "unsupported_version"
    | "unknown",
  args: {
    installedVersion?: string | null;
    modelCount?: number;
    providerId?: string;
    localOnly?: boolean;
    statusMessage?: string | null;
  } = {},
): ProviderHealthResult {
  const launch = resolvePiLaunch(process.env);
  // Keep the plain command for older clients and Pi's full /login menu.
  const directLogin = args.providerId === "pi" && (status === "unauthenticated" || args.localOnly) &&
    args.installedVersion && compareVersions(args.installedVersion, "1.8.0") >= 0;
  const login = (label: string, ...args: string[]) => ({
    label, command: piLoginCommand(launch, ["auth", "login", ...args]),
  });
  return {
    supported: true,
    health: {
      status,
      statusMessage: args.statusMessage ?? null,
      accountEmail: null,
      planLabel: null,
      installedVersion: args.installedVersion ?? null,
      ...(args.localOnly && { localOnly: true }),
      ...(args.modelCount !== undefined ? { modelCount: args.modelCount } : {}),
      minimumSupportedVersion: PI_MINIMUM_SUPPORTED_VERSION,
      canInstall: true,
      canUpdate: status !== "not_installed",
      loginCommand: status === "not_installed" ? null : piLoginCommand(launch),
      ...(directLogin && {
        loginOptions: [
          login("ChatGPT", "openai-codex"),
          login("Claude", "anthropic"),
          login("GitHub Copilot", "github-copilot"),
          login("OpenRouter", "openrouter"),
          login("OpenAI API key", "openai", "--api-key"),
          login("Anthropic API key", "anthropic", "--api-key"),
          login("Google Gemini API key", "google", "--api-key"),
        ],
      }),
    },
  };
}

export type PiInstallGate =
  | { ok: true; installedVersion: string }
  | {
      ok: false;
      status: "not_installed" | "unsupported_version" | "unknown";
      statusMessage: string | null;
      result: ProviderHealthResult;
      /** Launching pi failed with ENOENT, not just its `which` lookup. */
      launchMissing?: boolean;
    };

const INSTALL_GUIDANCE = `Install ${PI_NPM_PACKAGE} ${PI_MINIMUM_SUPPORTED_VERSION} or newer: ${npmGlobalInstallCommand(PI_NPM_PACKAGE).displayCommand}`;

async function probePiInstallGate(): Promise<PiInstallGate> {
  const launch = resolvePiLaunch(process.env);
  if (!launch.bundled && (await resolveExecutablePath(launch.command)) === null) {
    return {
      ok: false,
      status: "not_installed",
      statusMessage: null,
      result: piHealthResult("not_installed"),
      // A relative command resolves from the thread's directory, not this one.
      launchMissing:
        (path.isAbsolute(launch.command) || !/[\\/]/u.test(launch.command)) &&
        (await execPortableFile(launch.command, [...launch.args, "--version"], {
          timeoutMs: VERSION_PROBE_TIMEOUT_MS,
        }).then(
          () => false,
          (error: { code?: unknown } | null) => error?.code === "ENOENT",
        )),
    };
  }
  const probe = await probePiVersion();
  if (probe.version === null) {
    const statusMessage = `Could not determine the pi version: ${probe.failure}. ${INSTALL_GUIDANCE}`;
    return {
      ok: false,
      status: "unknown",
      statusMessage,
      result: piHealthResult("unknown", { statusMessage }),
    };
  }
  const installedVersion = probe.version;
  if (compareVersions(installedVersion, PI_MINIMUM_SUPPORTED_VERSION) < 0) {
    const statusMessage = `Pi ${installedVersion} is older than the supported minimum ${PI_MINIMUM_SUPPORTED_VERSION}. ${INSTALL_GUIDANCE}`;
    return {
      ok: false,
      status: "unsupported_version",
      statusMessage,
      result: piHealthResult("unsupported_version", {
        installedVersion,
        statusMessage,
      }),
    };
  }
  return { ok: true, installedVersion };
}

const installGateMemo = new Map<
  string,
  { expiresAt: number; gate: Promise<PiInstallGate> }
>();

export function getPiInstallGate(): Promise<PiInstallGate> {
  const launch = resolvePiLaunch(process.env);
  const key = JSON.stringify([launch.command, launch.args]);
  const now = Date.now();
  const cached = installGateMemo.get(key);
  if (cached !== undefined && cached.expiresAt > now) {
    return cached.gate;
  }
  const gate = probePiInstallGate();
  installGateMemo.set(key, { expiresAt: now + INSTALL_GATE_TTL_MS, gate });
  gate.catch(() => {
    if (installGateMemo.get(key)?.gate === gate) installGateMemo.delete(key);
  });
  return gate;
}

export function resetPiInstallGateForTests(): void {
  installGateMemo.clear();
}
