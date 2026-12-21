import path from "node:path";
import {
  experimental_compareVersions as compareVersions,
  experimental_execPortableFile as execPortableFile,
  experimental_formatCommand as formatCommand,
  experimental_installationRunUnavailable as installationRunUnavailable,
  experimental_installationVerification as installationVerification,
  experimental_npmGlobalInstallCommand as npmGlobalInstallCommand,
  experimental_npmGlobalInstallSource as npmGlobalInstallSource,
  experimental_probeNpmGlobalPackage as probeNpmGlobalPackage,
  experimental_resolveExecutablePath as resolveExecutablePath,
  experimental_versionFrom as versionFrom,
  type ProviderHealthResult,
  type ProviderInstallationCommand,
  type ProviderInstallationRunResult,
  type ProviderInstallationStatus,
} from "@cloudroom/plugin-sdk/provider-bridge";
import {
  DIRECT_LOGIN_MIN_VERSION,
  PI_MINIMUM_SUPPORTED_VERSION,
  PI_NPM_PACKAGE,
  SELF_UPDATE_MIN_VERSION,
  canBinarySelfUpdate,
  fetchLatestPiVersion,
  formatLoginCommand,
  resolveGlobalInstaller,
} from "./install-probe.js";
import { resolvePiLaunch } from "./rpc-child.js";

export {
  PI_MINIMUM_SUPPORTED_VERSION,
  PI_NPM_PACKAGE,
} from "./install-probe.js";

const VERSION_PROBE_TIMEOUT_MS = 15_000;
const INSTALL_GATE_TTL_MS = 30_000;

const INSTALL_GUIDANCE_TEXT = `Install ${PI_NPM_PACKAGE} ${PI_MINIMUM_SUPPORTED_VERSION} or newer: ${npmGlobalInstallCommand(PI_NPM_PACKAGE).displayCommand}`;

const DIRECT_LOGIN_OPTIONS: ReadonlyArray<
  readonly [label: string, ...args: string[]]
> = [
  ["ChatGPT", "openai-codex"],
  ["Claude", "anthropic"],
  ["GitHub Copilot", "github-copilot"],
  ["OpenRouter", "openrouter"],
  ["OpenAI API key", "openai", "--api-key"],
  ["Anthropic API key", "anthropic", "--api-key"],
  ["Google Gemini API key", "google", "--api-key"],
];

type VersionProbeResult =
  | { version: string; failure: null }
  | { version: null; failure: string };

export type PiInstallGate =
  | { ok: true; installedVersion: string }
  | {
      ok: false;
      status: "not_installed" | "unsupported_version" | "unknown";
      statusMessage: string | null;
      result: ProviderHealthResult;
      launchMissing?: boolean;
    };

function supportsSelfUpdate(version: string | null): boolean {
  return (
    version !== null && compareVersions(version, SELF_UPDATE_MIN_VERSION) >= 0
  );
}

function makeSelfUpdateCommand(
  executablePath: string | null,
): ProviderInstallationCommand {
  const launch = resolvePiLaunch(process.env);
  return {
    command: executablePath ?? launch.command,
    args: [...launch.args, "update"],
    displayCommand: formatCommand("pi", ["update"]),
  };
}

export function describePiVersionProbeFailure(error: unknown): string {
  const details =
    typeof error === "object" && error !== null
      ? (error as { code?: unknown; killed?: unknown; signal?: unknown })
      : null;
  if (details?.killed === true) {
    return `timed out after ${VERSION_PROBE_TIMEOUT_MS / 1_000} s`;
  }
  if (typeof details?.signal === "string") {
    return `was stopped by ${details.signal} before it answered`;
  }
  if (details?.code !== undefined && details.code !== null) {
    return `exited with ${String(details.code)}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export async function probePiVersion(): Promise<VersionProbeResult> {
  const launch = resolvePiLaunch(process.env);
  const args = [...launch.args, "--version"];
  const display = formatCommand(launch.command, args);
  try {
    const { stdout } = await execPortableFile(launch.command, args, {
      timeoutMs: VERSION_PROBE_TIMEOUT_MS,
      ...(launch.envOverrides
        ? { env: { ...process.env, ...launch.envOverrides } }
        : {}),
    });
    const parsed = versionFrom(stdout);
    return parsed === null
      ? { version: null, failure: `\`${display}\` printed no version` }
      : { version: parsed, failure: null };
  } catch (error) {
    return {
      version: null,
      failure: `\`${display}\` ${describePiVersionProbeFailure(error)}`,
    };
  }
}

export async function getPiProviderInstallationStatus(): Promise<ProviderInstallationStatus> {
  const launch = resolvePiLaunch(process.env);
  const [executablePath, probe, latestVersion, npmInfo] = await Promise.all([
    launch.bundled
      ? Promise.resolve(launch.args[0] ?? launch.command)
      : resolveExecutablePath(launch.command),
    probePiVersion(),
    launch.bundled ? Promise.resolve(null) : fetchLatestPiVersion(),
    launch.bundled
      ? Promise.resolve({ npmBin: null, npmGlobalPackageVersion: null })
      : probeNpmGlobalPackage(PI_NPM_PACKAGE),
  ]);

  const currentVersion = probe.version;
  const installed = launch.bundled
    ? currentVersion !== null
    : executablePath !== null || currentVersion !== null;
  const installSource = launch.bundled
    ? "external"
    : npmGlobalInstallSource({
        installed,
        executablePath,
        npmBin: npmInfo.npmBin,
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

  const actionKind: "install" | "update" | null = launch.bundled
    ? null
    : !installed
      ? "install"
      : needsUpdate || versionUnsupported
        ? "update"
        : null;

  const blockedBySystemPackage =
    actionKind === "update" &&
    supportsSelfUpdate(currentVersion) &&
    launch.args.length === 0 &&
    executablePath !== null &&
    !(await canBinarySelfUpdate(executablePath));

  let installAction: ProviderInstallationStatus["installAction"] = null;
  if (actionKind !== null && !blockedBySystemPackage) {
    const cmd =
      actionKind === "update" && supportsSelfUpdate(currentVersion)
        ? makeSelfUpdateCommand(executablePath)
        : (
            await resolveGlobalInstaller({
              executablePath,
              installSource,
              npmGlobalPackageVersion: npmInfo.npmGlobalPackageVersion,
            })
          ).command;
    installAction = {
      kind: actionKind,
      label: actionKind === "install" ? "Install" : "Update",
      command: cmd.displayCommand,
    };
  }

  return {
    executableName: "pi",
    executablePath,
    installed,
    installSource,
    currentVersion,
    latestVersion,
    minimumSupportedVersion: PI_MINIMUM_SUPPORTED_VERSION,
    npmPackageName: PI_NPM_PACKAGE,
    npmGlobalPackageVersion: npmInfo.npmGlobalPackageVersion,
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
  const globalPkg = await resolveGlobalInstaller(status);
  if (action === "install" || !supportsSelfUpdate(status.currentVersion)) {
    return { available: true, command: globalPkg.command, verification };
  }
  return {
    available: true,
    command: makeSelfUpdateCommand(status.executablePath),
    verification,
    ...(globalPkg.ownsBinary ? { fallback: globalPkg.command } : {}),
  };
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
  const includeDirectLogin =
    args.providerId === "pi" &&
    (status === "unauthenticated" || args.localOnly === true) &&
    typeof args.installedVersion === "string" &&
    compareVersions(args.installedVersion, DIRECT_LOGIN_MIN_VERSION) >= 0;

  return {
    supported: true,
    health: {
      status,
      statusMessage: args.statusMessage ?? null,
      accountEmail: null,
      planLabel: null,
      installedVersion: args.installedVersion ?? null,
      ...(args.localOnly ? { localOnly: true } : {}),
      ...(args.modelCount !== undefined ? { modelCount: args.modelCount } : {}),
      minimumSupportedVersion: PI_MINIMUM_SUPPORTED_VERSION,
      canInstall: true,
      canUpdate: status !== "not_installed",
      loginCommand:
        status === "not_installed" ? null : formatLoginCommand(launch),
      ...(includeDirectLogin
        ? {
            loginOptions: DIRECT_LOGIN_OPTIONS.map(([label, ...loginArgs]) => ({
              label,
              command: formatLoginCommand(launch, [
                "auth",
                "login",
                ...loginArgs,
              ]),
            })),
          }
        : {}),
    },
  };
}

async function computeInstallGate(): Promise<PiInstallGate> {
  const launch = resolvePiLaunch(process.env);
  if (
    !launch.bundled &&
    (await resolveExecutablePath(launch.command)) === null
  ) {
    const checkEnoent =
      path.isAbsolute(launch.command) || !/[\\/]/u.test(launch.command);
    const launchMissing = checkEnoent
      ? await execPortableFile(launch.command, [...launch.args, "--version"], {
          timeoutMs: VERSION_PROBE_TIMEOUT_MS,
        }).then(
          () => false,
          (err: { code?: unknown } | null) => err?.code === "ENOENT",
        )
      : false;
    return {
      ok: false,
      status: "not_installed",
      statusMessage: null,
      result: piHealthResult("not_installed"),
      launchMissing,
    };
  }

  const probe = await probePiVersion();
  if (probe.version === null) {
    const statusMessage = `Could not determine the pi version: ${probe.failure}. ${INSTALL_GUIDANCE_TEXT}`;
    return {
      ok: false,
      status: "unknown",
      statusMessage,
      result: piHealthResult("unknown", { statusMessage }),
    };
  }

  if (compareVersions(probe.version, PI_MINIMUM_SUPPORTED_VERSION) < 0) {
    const statusMessage = `Pi ${probe.version} is older than the supported minimum ${PI_MINIMUM_SUPPORTED_VERSION}. ${INSTALL_GUIDANCE_TEXT}`;
    return {
      ok: false,
      status: "unsupported_version",
      statusMessage,
      result: piHealthResult("unsupported_version", {
        installedVersion: probe.version,
        statusMessage,
      }),
    };
  }

  return { ok: true, installedVersion: probe.version };
}

const installGateCache = new Map<
  string,
  { expiresAt: number; promise: Promise<PiInstallGate> }
>();

export function getPiInstallGate(): Promise<PiInstallGate> {
  const launch = resolvePiLaunch(process.env);
  const key = JSON.stringify([launch.command, launch.args]);
  const now = Date.now();
  const cached = installGateCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.promise;
  }

  const promise = computeInstallGate();
  installGateCache.set(key, { expiresAt: now + INSTALL_GATE_TTL_MS, promise });
  promise.catch(() => {
    if (installGateCache.get(key)?.promise === promise) {
      installGateCache.delete(key);
    }
  });
  return promise;
}

export function resetPiInstallGateForTests(): void {
  installGateCache.clear();
}
