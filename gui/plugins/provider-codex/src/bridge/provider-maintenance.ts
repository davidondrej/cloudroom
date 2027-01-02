import { existsSync, realpathSync, statSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import {
  experimental_commandOutput as commandOutput,
  experimental_compareVersions as compareVersions,
  experimental_CURL_HTTPS_ONLY as CURL_HTTPS_ONLY,
  experimental_findCliExecutable as findCliExecutable,
  experimental_formatCommand as formatCommand,
  experimental_installationRunUnavailable as installationRunUnavailable,
  experimental_installationVerification as installationVerification,
  experimental_npmCommand as npmCommand,
  experimental_npmGlobalInstallCommand as npmGlobalInstallCommand,
  experimental_npmGlobalInstallSource as npmGlobalInstallSource,
  experimental_npmLatestVersion as npmLatestVersion,
  experimental_POWERSHELL_TLS12 as POWERSHELL_TLS12,
  experimental_probeCliVersion as probeCliVersion,
  experimental_probeNpmGlobalPackage as probeNpmGlobalPackage,
  experimental_versionFrom as versionFrom,
  isRecord,
  type ProviderHealthResult,
  type ProviderInstallationCommand,
  type ProviderInstallationRunResult,
  type ProviderInstallationStatus,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { fetchWithProxyFallback } from "./proxy-fallback.js";
import {
  getCodexProviderUsage,
  loadCodexCredentials,
  normalizeCodexUsagePayload,
} from "./provider-usage.js";

export { getCodexProviderUsage };

const MIN_CODEX_VERSION = "0.136.0";
const MIN_CODEX_REWIND_VERSION = "0.143.0";
const CODEX_PACKAGE_NAME = "@openai/codex";

// https only and TLS 1.2, so nothing on the path can swap the script (#6175).
const POSIX_INSTALL_SCRIPT = `curl -fsSL ${CURL_HTTPS_ONLY} https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh`;

// Windows has no sh and often no Node (#475); preserve user Path registry type around install.ps1.
const WINDOWS_INSTALL_DISPLAY = `${POWERSHELL_TLS12} $ProgressPreference = 'SilentlyContinue'; $env:CODEX_NON_INTERACTIVE='1'; irm https://chatgpt.com/codex/install.ps1 | iex`;

const WINDOWS_SAFE_INSTALL_SCRIPT = [
  "$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
  "$p = $k.GetValue('Path', $null, 'DoNotExpandEnvironmentNames')",
  "$t = if ($null -eq $p) { 'ExpandString' } else { $k.GetValueKind('Path') }",
  `& (Join-Path $PSHOME 'powershell.exe') -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command '${WINDOWS_INSTALL_DISPLAY.replaceAll("'", "''")}'`,
  "$c = $LASTEXITCODE",
  "$b = Join-Path $env:LOCALAPPDATA 'Programs\\OpenAI\\Codex\\bin'",
  "$e = if ($t -eq 'ExpandString') { [char]37 + 'LOCALAPPDATA' + [char]37 + '\\Programs\\OpenAI\\Codex\\bin' } else { $b }",
  "if ((Test-Path (Join-Path $b 'codex.exe')) -and ([Environment]::ExpandEnvironmentVariables([string]$p).Split(';') -notcontains $b)) { $p = (@($p, $e) | Where-Object { $_ }) -join ';' }",
  "if ($null -eq $p) { $k.DeleteValue('Path', $false) } else { $k.SetValue('Path', $p, $t) }",
  "[Environment]::SetEnvironmentVariable('CLOUDROOM_PATH_REFRESH', $null, 'User')",
  "exit $c",
].join("; ");

// Match npm launcher failures when the native Codex binary is missing or unrunnable (#907).
const BROKEN_LAUNCHER_RE =
  /Missing optional dependency @openai\/codex|execve failed with error code ENOENT|\bspawn \S+ ENOENT\b/u;

export function codexBrokenInstallHint(output: string): string | null {
  if (!BROKEN_LAUNCHER_RE.test(output)) return null;
  const embedded = /Reinstall Codex: ([^\n]+)/u.exec(output)?.[1]?.trim();
  const command =
    embedded || npmGlobalInstallCommand(CODEX_PACKAGE_NAME).displayCommand;
  return `Reinstall Codex: ${command}`;
}

/**
 * Codex runs commands through a helper program next to it, which a bare `codex` download lacks. Launchers (npm, mise,
 * a user's script) are small or not named codex, and keep the real one elsewhere, so they never count.
 */
export function codexLacksHelper(executable: string): boolean {
  try {
    const real = realpathSync(executable);
    if (!/^codex/iu.test(basename(real)) || statSync(real).size < 20_000_000)
      return false;
    const helper = `codex-code-mode-host${process.platform === "win32" ? ".exe" : ""}`;
    const dir = dirname(real);
    return ![
      dirname(executable),
      dir,
      join(dir, "codex-resources"),
      join(dir, "..", "codex-resources"),
    ].some((folder) => existsSync(join(folder, helper)));
  } catch {
    return false;
  }
}

function officialFallbackInstaller(): ProviderInstallationCommand {
  if (process.platform === "win32") {
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        WINDOWS_SAFE_INSTALL_SCRIPT,
      ],
      displayCommand: WINDOWS_INSTALL_DISPLAY,
    };
  }
  return {
    command: "sh",
    args: ["-c", POSIX_INSTALL_SCRIPT],
    displayCommand: POSIX_INSTALL_SCRIPT,
  };
}

function minimumVersionFor(requirement?: "thread_rewind"): string {
  return requirement === "thread_rewind"
    ? MIN_CODEX_REWIND_VERSION
    : MIN_CODEX_VERSION;
}

function buildUpdateCommand(
  executable: string,
  npmPrefix: string | null = null,
): { command: string; args: string[]; displayCommand: string } {
  if (npmPrefix !== null) {
    const npm = npmCommand();
    const args = [
      "install",
      "-g",
      "--prefix",
      npmPrefix,
      `${CODEX_PACKAGE_NAME}@latest`,
    ];
    return { command: npm, args, displayCommand: formatCommand(npm, args) };
  }
  const args = ["update"];
  return {
    command: executable,
    args,
    displayCommand: formatCommand("codex", args),
  };
}

async function fetchJsonVersion(
  url: string,
  field: "version" | "tag_name",
): Promise<string | null> {
  try {
    const signal = AbortSignal.timeout(5_000);
    const res = await fetchWithProxyFallback((init) =>
      fetch(url, { ...init, signal }),
    );
    if (!res.ok) return null;
    const body: unknown = await res.json();
    if (!isRecord(body) || typeof body[field] !== "string") return null;
    return versionFrom(body[field]);
  } catch {
    return null;
  }
}

async function resolveLatestCodexVersion(
  executable: string | null,
): Promise<string | null> {
  const realPath =
    executable !== null
      ? (await realpath(executable).catch(() => executable)).replaceAll(
          "\\",
          "/",
        )
      : "";

  if (realPath.includes("/Caskroom/codex/")) {
    return fetchJsonVersion(
      "https://formulae.brew.sh/api/cask/codex.json",
      "version",
    );
  }

  if (!/\/packages\/standalone\/(?:current|releases)\//iu.test(realPath)) {
    return npmLatestVersion(CODEX_PACKAGE_NAME);
  }

  const useOpenAiChannel =
    process.env.CODEX_INSTALLER_USE_RELEASES_OPENAI_COM?.trim() || "true";
  if (/^(?:1|true|yes)$/iu.test(useOpenAiChannel)) {
    const latest = await fetchJsonVersion(
      "https://releases.openai.com/codex/channels/latest",
      "tag_name",
    );
    if (latest !== null) return latest;
  }

  return fetchJsonVersion(
    "https://api.github.com/repos/openai/codex/releases/latest",
    "tag_name",
  );
}

async function detectNpmPrefix(
  executable: string | null,
): Promise<string | null> {
  if (executable === null) return null;
  const resolved = await realpath(executable).catch(() => executable);
  const marker = `${sep}lib${sep}node_modules${sep}@openai${sep}codex${sep}`;
  const idx = resolved.indexOf(marker);
  return idx > 0 ? resolved.slice(0, idx) : null;
}

export async function getCodexProviderInstallationStatus(
  requirement?: "thread_rewind",
): Promise<ProviderInstallationStatus> {
  const minimumSupportedVersion = minimumVersionFor(requirement);
  // Always invoke findCliExecutable's path, avoiding Codex.app's embedded binary on macOS (#96).
  const executablePath = findCliExecutable("codex");

  const [versionText, latestVersion, npmGlobal] = await Promise.all([
    executablePath === null
      ? null
      : commandOutput(executablePath, ["--version"]),
    resolveLatestCodexVersion(executablePath),
    probeNpmGlobalPackage(CODEX_PACKAGE_NAME),
  ]);

  let isBrokenInstall = false;
  if (executablePath !== null && versionText === null) {
    const probe = await probeCliVersion(executablePath);
    isBrokenInstall = codexBrokenInstallHint(probe.failedOutput ?? "") !== null;
  }

  const installed = executablePath !== null && !isBrokenInstall;
  const currentVersion = versionFrom(versionText);
  const needsUpdate =
    installed &&
    ((currentVersion !== null &&
      latestVersion !== null &&
      compareVersions(latestVersion, currentVersion) > 0) ||
      codexLacksHelper(executablePath));
  const versionUnsupported =
    installed &&
    (currentVersion === null
      ? requirement === "thread_rewind"
      : compareVersions(currentVersion, minimumSupportedVersion) < 0);

  const actionKind: "install" | "update" | null = !installed
    ? "install"
    : needsUpdate || versionUnsupported
      ? "update"
      : null;

  return {
    executableName: "codex",
    executablePath,
    installed,
    installSource: npmGlobalInstallSource({
      installed,
      executablePath,
      npmBin: npmGlobal.npmBin,
    }),
    currentVersion,
    latestVersion,
    minimumSupportedVersion,
    npmPackageName: CODEX_PACKAGE_NAME,
    npmGlobalPackageVersion: npmGlobal.npmGlobalPackageVersion,
    installAction:
      actionKind === null
        ? null
        : {
            kind: actionKind,
            label: actionKind === "install" ? "Install" : "Update",
            command:
              actionKind === "install"
                ? npmGlobalInstallCommand(CODEX_PACKAGE_NAME).displayCommand
                : buildUpdateCommand("codex").displayCommand,
          },
    needsUpdate,
    versionUnsupported,
  };
}

function buildInstallationRun(
  status: ProviderInstallationStatus,
  action: "install" | "update",
  npmPrefix: string | null = null,
): ProviderInstallationRunResult {
  if (status.installAction?.kind !== action) {
    return installationRunUnavailable("Codex", action, status);
  }

  let command: ProviderInstallationCommand;
  if (action === "update" && status.executablePath !== null) {
    command = buildUpdateCommand(status.executablePath, npmPrefix);
  } else if (action === "install" && npmPrefix !== null) {
    command = buildUpdateCommand("codex", npmPrefix);
  } else {
    command = npmGlobalInstallCommand(CODEX_PACKAGE_NAME);
  }

  return {
    available: true,
    command,
    // A Codex that only lacks its helper may already be the newest version.
    verification:
      status.executablePath !== null && codexLacksHelper(status.executablePath)
        ? { kind: "installed" }
        : installationVerification(status, action),
    fallback: officialFallbackInstaller(),
  };
}

export async function getCodexProviderInstallationRun(
  action: "install" | "update",
): Promise<ProviderInstallationRunResult> {
  const status = await getCodexProviderInstallationStatus();
  const prefix = await detectNpmPrefix(status.executablePath);
  return buildInstallationRun(status, action, prefix);
}

// Quote explicit CLI path on POSIX to avoid picking up Codex.app's copy (#96).
function formatLoginCommand(): string | null {
  const cliPath = findCliExecutable("codex");
  if (cliPath === null) return null;
  return process.platform === "win32"
    ? "codex login"
    : formatCommand(cliPath, ["login"]);
}

function buildHealthResponse(
  status:
    | "ready"
    | "not_installed"
    | "unauthenticated"
    | "expired"
    | "unsupported_version"
    | "unknown",
  detail: {
    accountEmail?: string | null;
    installedVersion?: string | null;
    statusMessage?: string | null;
  } = {},
): ProviderHealthResult {
  return {
    supported: true,
    health: {
      status,
      statusMessage: detail.statusMessage ?? null,
      accountEmail: detail.accountEmail ?? null,
      planLabel: null,
      installedVersion: detail.installedVersion ?? null,
      minimumSupportedVersion: MIN_CODEX_VERSION,
      canInstall: true,
      canUpdate: status !== "not_installed",
      loginCommand: formatLoginCommand(),
    },
  };
}

export async function getCodexProviderHealth(): Promise<ProviderHealthResult> {
  const executable = findCliExecutable("codex");
  if (executable === null) {
    return buildHealthResponse("not_installed");
  }

  const probe = await probeCliVersion(executable);
  const broken = codexBrokenInstallHint(probe.failedOutput ?? "");
  if (broken !== null) {
    return buildHealthResponse("unknown", {
      statusMessage: `\`${executable} --version\` failed: this Codex install is broken. ${broken}`,
    });
  }

  if (
    probe.version !== null &&
    compareVersions(probe.version, MIN_CODEX_VERSION) < 0
  ) {
    return buildHealthResponse("unsupported_version", {
      installedVersion: probe.version,
    });
  }

  try {
    const creds = await loadCodexCredentials();
    if (creds === null) {
      return buildHealthResponse("unauthenticated", {
        installedVersion: probe.version,
      });
    }
    if (creds.type === "chatgpt" && creds.expired) {
      return buildHealthResponse("expired", {
        accountEmail: creds.accountEmail,
        installedVersion: probe.version,
      });
    }
    return buildHealthResponse("ready", {
      accountEmail: creds.type === "chatgpt" ? creds.accountEmail : null,
      installedVersion: probe.version,
    });
  } catch (err) {
    return buildHealthResponse("unknown", {
      installedVersion: probe.version,
      statusMessage: err instanceof Error ? err.message : String(err),
    });
  }
}

export const __testing = {
  buildProviderInstallationRun: buildInstallationRun,
  minimumSupportedVersionForRequirement: minimumVersionFor,
  normalizeUsage: normalizeCodexUsagePayload,
};
