import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type {
  ProviderHealthResult,
  ProviderInstallationCommand,
  ProviderInstallationRunResult,
  ProviderInstallationStatus,
  ProviderUsage,
  ProviderUsageResult,
  ProviderUsageWindow,
} from "@cloudroom/provider-bridge-protocol";
import {
  CURL_HTTPS_ONLY,
  POWERSHELL_TLS12,
  clampPercent,
  compareVersions,
  downloadedInstallerCommand,
  endGroupWithProcess,
  formatCommand,
  installationRunUnavailable,
  npmGlobalInstallCommand,
  npmLatestVersion,
  probeCliVersion,
  resolveExecutablePath,
  versionFrom,
} from "@cloudroom/provider-bridge-protocol/bridge-kit";
import {
  killPortableProcess,
  readCursorAuth,
  spawnPortableProcess,
  stopProcessGroupLeaderFirst,
  supportsProcessGroups,
} from "@cloudroom/process-utils";
import {
  AGY_NO_AUTO_UPDATE,
  readAntigravityStatus,
} from "@cloudroom/process-utils/antigravity-status";
import { z } from "zod";
import { killDescendants } from "./agent-connection.js";
import { dshNodeError } from "../dsh.js";
import { probeAcpAgent } from "../probe.js";

const execFileAsync = promisify(execFile);
const USAGE_FETCH_TIMEOUT_MS = 15_000;
const CURSOR_DASHBOARD_URL =
  "https://api2.cursor.sh/aiserver.v1.DashboardService";
const CURSOR_KEYCHAIN_ACCOUNT = "cursor-user";
const CURSOR_ACCESS_TOKEN_SERVICE = "cursor-access-token";
const CURSOR_INSTALL_SCRIPT_URL = "https://cursor.com/install";
const ANTIGRAVITY_INSTALL_SCRIPT_URL =
  "https://antigravity.google/cli/install.sh";
/** Cursor's documented native Windows installer (#1897). */
const CURSOR_WINDOWS_INSTALL_SCRIPT_URL =
  "https://cursor.com/install?win32=true";

function cursorAuthFilePath(): string {
  if (process.platform === "win32") {
    const appData =
      process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Cursor", "auth.json");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), ".cursor", "auth.json");
  }
  const configHome =
    process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
  return path.join(configHome, "cursor", "auth.json");
}

async function readKeychainAccessToken(): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  try {
    const { stdout } = await execFileAsync(
      "security",
      [
        "find-generic-password",
        "-s",
        CURSOR_ACCESS_TOKEN_SERVICE,
        "-a",
        CURSOR_KEYCHAIN_ACCOUNT,
        "-w",
      ],
      { timeout: 10_000 },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

const cursorFileCredentialsSchema = z.object({
  accessToken: z.string().min(1).nullish(),
});

async function readAccessToken(): Promise<string | null> {
  const keychain = await readKeychainAccessToken();
  if (keychain) return keychain;
  // auth.json, or the OS secret store its marker points to (#3304, #3498).
  const parsed = cursorFileCredentialsSchema.safeParse(
    await readCursorAuth(cursorAuthFilePath()),
  );
  return parsed.success ? (parsed.data.accessToken ?? null) : null;
}

function cursorStateDatabasePath(): string {
  if (process.platform === "win32") {
    const appData =
      process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Cursor", "User", "globalStorage", "state.vscdb");
  }
  if (process.platform === "darwin") {
    return path.join(
      os.homedir(),
      "Library",
      "Application Support",
      "Cursor",
      "User",
      "globalStorage",
      "state.vscdb",
    );
  }
  const configHome =
    process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
  return path.join(
    configHome,
    "Cursor",
    "User",
    "globalStorage",
    "state.vscdb",
  );
}

function readAccountEmail(): string | null {
  const databasePath = cursorStateDatabasePath();
  if (!existsSync(databasePath)) return null;
  let database: DatabaseSync | null = null;
  try {
    database = new DatabaseSync(databasePath);
    database.exec("PRAGMA query_only = true");
    const row = database
      .prepare("SELECT value FROM ItemTable WHERE key = ?")
      .get("cursorAuth/cachedEmail");
    const parsed = z.object({ value: z.string().email() }).safeParse(row);
    return parsed.success ? parsed.data.value : null;
  } catch {
    return null;
  } finally {
    database?.close();
  }
}

export interface AcpMaintenanceDialect {
  loginCommand: string;
  /** `installedExecutable` is the resolved CLI, or null when it is missing. The agent's own installer by default. */
  installer?(installedExecutable: string | null): ProviderInstallationCommand;
  /** The newest released version, when the agent publishes one. */
  latestVersion?(): Promise<string | null>;
  /** The lowest version that counts as having `latestVersion`; that version itself by default. */
  updateTarget?(latestVersion: string): string;
  /** `command` is the agent's resolved executable, for agents asked through their own CLI. */
  readAccount(command: string): Promise<{ email: string | null } | null>;
  readUsage(command: string): Promise<ProviderUsageResult>;
}

const installerUrlSchema = z
  .string()
  .regex(/^https:\/\/[A-Za-z0-9.-]+(?:\/[A-Za-z0-9._~/-]*)?$/u);

/** A flag, or a pinned 40-hex commit as the value of the flag before it (#3823). */
const installerArgSchema = z
  .string()
  .regex(/^(?:--?[A-Za-z0-9][A-Za-z0-9-]*|[0-9a-f]{40})$/u);

/** The script's SHA-256: other bytes never run (#3823). */
const installerSha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);

const npmPackageSchema = z
  .string()
  .regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u);

/** Variables for the script, such as which release it installs (#6175). Values are single-quoted in both shells. */
const installerEnvSchema = z
  .record(
    z.string().regex(/^[A-Z][A-Z0-9_]*$/u),
    z.string().regex(/^[A-Za-z0-9 @:/._=+-]+$/u),
  )
  .optional();

const acpScriptInstallerSchema = z.object({
  scriptUrl: installerUrlSchema,
  scriptSha256: installerSha256Schema.optional(),
  /** Windows runs this PowerShell installer instead (#1696). */
  powershellUrl: installerUrlSchema.optional(),
  powershellSha256: installerSha256Schema.optional(),
  args: z.array(installerArgSchema).max(8).default([]),
  /** Script-level flags for the Windows PowerShell installer (#2715). */
  powershellArgs: z.array(installerArgSchema).max(8).optional(),
  env: installerEnvSchema,
  powershellEnv: installerEnvSchema,
  /** The script's own downloads refuse http too, redirects included, for a script that checks none of them (#6175). */
  httpsOnlyDownloads: z.literal(true).optional(),
  /** Windows installs this npm package instead when Git Bash has no unzip (#3441). */
  windowsNpmPackage: npmPackageSchema.optional(),
});

const acpNpmInstallerSchema = z.object({ npmPackage: npmPackageSchema });

export const acpInstallerSchema = z.union([
  acpScriptInstallerSchema,
  acpNpmInstallerSchema,
]);
type AcpInstaller = z.infer<typeof acpInstallerSchema>;

// Kimi Code's installer writes ~/.kimi-code/region from the mirror it came from, and that file outranks Kimi's own
// timezone and locale check at the first `kimi login` (#4396).
const KIMI_MIRROR = /^https:\/\/code\.kimi\.(?:ai|com)\//u;
// Kimi 2.10.0's region-local.ts: these zones say nothing about where the machine is.
const UNTELLING_TIME_ZONE =
  /^(?:(?:Etc\/)?(?:UTC|Universal|Zulu|GMT0?|Greenwich|Factory)|Etc\/(?:Unknown|GMT[+-]\d{1,2})|[+-]\d{2}:?\d{2}|[A-Za-z]{2,5}[+-]\d{1,2}(?::\d{2})?)$/u;

/** Kimi picks mainland China for a China timezone, or a Simplified Chinese locale with no telling timezone. */
function kimiSeesMainlandChina({
  timeZone = "",
  locale = "",
}: {
  timeZone?: string | undefined;
  locale?: string | undefined;
}): boolean {
  if (timeZone === "Asia/Shanghai" || timeZone === "Asia/Urumqi") return true;
  return (
    (timeZone === "" || UNTELLING_TIME_ZONE.test(timeZone)) &&
    /^zh(?:$|-hans|-cn(?:$|-))/iu.test(locale)
  );
}

function localRegionSignals(): { timeZone?: string; locale?: string } {
  try {
    return new Intl.DateTimeFormat().resolvedOptions();
  } catch {
    return {};
  }
}

/** Runs on the machine that installs: Kimi's mirror for where Kimi itself would sign in there. */
export function withKimiMirrorForThisMachine(
  installer: AcpInstaller,
  signals = localRegionSignals(),
): AcpInstaller {
  if ("npmPackage" in installer || !KIMI_MIRROR.test(installer.scriptUrl)) {
    return installer;
  }
  const mirror = kimiSeesMainlandChina(signals)
    ? "https://code.kimi.com/"
    : "https://code.kimi.ai/";
  return {
    ...installer,
    scriptUrl: installer.scriptUrl.replace(KIMI_MIRROR, mirror),
    ...(installer.powershellUrl === undefined
      ? {}
      : {
          powershellUrl: installer.powershellUrl.replace(KIMI_MIRROR, mirror),
        }),
  };
}

// Windows PowerShell 5.1 follows a redirect from https to http (.NET Framework's HttpWebRequest), so for an
// httpsOnlyDownloads script Invoke-WebRequest follows redirects itself, https only, through the same system proxy.
// uv's installer downloads uv in a new powershell.exe this can't reach: when the script fetches that installer
// ($env:UV_INSTALL_URL), uv's archive for this PC comes here too, into the script's own temp folder, which the
// script deletes, and UV_DOWNLOAD_URL points the installer at it. The arch check is the installer's own (#6175).
const POWERSHELL_HTTPS_ONLY_DOWNLOADS = [
  "function Invoke-WebRequest($Uri, $OutFile, [switch]$UseBasicParsing) {",
  "$u = [uri]$Uri;",
  "for ($n = 0; $n -lt 10 -and $u.Scheme -eq 'https'; $n++) {",
  "$q = [Net.WebRequest]::Create($u); $q.AllowAutoRedirect = $false; $r = $q.GetResponse();",
  "if ([int]$r.StatusCode -lt 300) { $f = [IO.File]::Create($OutFile); try { $r.GetResponseStream().CopyTo($f) } finally { $f.Close(); $r.Close() }; break };",
  "$u = [uri]::new($u, [string]$r.Headers['Location']); $r.Close() };",
  "if ($n -ge 10 -or $u.Scheme -ne 'https') { throw ('Refusing to download ' + $Uri + ': it left https for ' + $u) };",
  "if ($Uri -eq $env:UV_INSTALL_URL) {",
  "$a = 'i686'; if ([Environment]::Is64BitOperatingSystem) { $a = 'x86_64' };",
  "try { $t = @{ X86 = 'i686'; X64 = 'x86_64'; Arm64 = 'aarch64' }[[Reflection.Assembly]::LoadWithPartialName('System.Runtime.InteropServices.RuntimeInformation').GetType('System.Runtime.InteropServices.RuntimeInformation').GetProperty('OSArchitecture').GetValue($null).ToString()]; if ($t) { $a = $t } } catch { };",
  "$zip = 'uv-' + $a + '-pc-windows-msvc.zip'; $dir = Split-Path $OutFile;",
  "Invoke-WebRequest ($Uri -replace '[^/]+$', $zip) (Join-Path $dir $zip);",
  "$env:UV_DOWNLOAD_URL = [uri]::new($dir).AbsoluteUri } };",
].join(" ");

export function acpInstallerCommand(
  installer: AcpInstaller,
  platform: NodeJS.Platform = process.platform,
): ProviderInstallationCommand {
  if ("npmPackage" in installer) {
    return npmGlobalInstallCommand(installer.npmPackage);
  }
  if (platform === "win32" && installer.powershellUrl !== undefined) {
    // Quote commit values: PowerShell reads a bare 1e5 or 12d as a number.
    const powershellArgs = (installer.powershellArgs ?? []).map((arg) =>
      arg.startsWith("-") ? arg : `'${arg}'`,
    );
    const url = installer.powershellUrl;
    const sha256 = installer.powershellSha256;
    const env = Object.entries(installer.powershellEnv ?? {});
    const httpsOnly = installer.httpsOnlyDownloads === true;
    if (
      powershellArgs.length > 0 ||
      sha256 !== undefined ||
      env.length > 0 ||
      httpsOnly
    ) {
      const run = (source: string) =>
        [
          ...env.map(([name, value]) => `$env:${name} = '${value}';`),
          ...(httpsOnly ? [POWERSHELL_HTTPS_ONLY_DOWNLOADS] : []),
          `& ([scriptblock]::Create(${source}))`,
          ...powershellArgs,
        ].join(" ");
      // A pinned script is downloaded into memory, hashed, and those same
      // bytes run (#3823): no file to outlive a killed install.
      // withBundledInstaller in the host daemon matches this download and its refusal text.
      const displayCommand = [
        POWERSHELL_TLS12,
        "$ProgressPreference = 'SilentlyContinue';",
        ...(sha256 === undefined
          ? [run(`(irm ${url})`)]
          : [
              `$b = (New-Object Net.WebClient).DownloadData('${url}');`,
              "$sha = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($b)).Replace('-', '').ToLower();",
              `if ($sha -ne '${sha256}') { throw "Refusing to run ${url}: its SHA-256 $sha is not the pinned ${sha256}" };`,
              run(
                "[Text.Encoding]::UTF8.GetString($b).TrimStart([char]0xFEFF)",
              ),
            ]),
      ].join(" ");
      // Fail on download errors (a null irm result otherwise creates an empty
      // scriptblock and exits 0) and propagate $LASTEXITCODE, which scriptblock-run
      // installers like Hermes set on failure instead of calling exit (#2715).
      const script = `$ErrorActionPreference = 'Stop'; $LASTEXITCODE = 0; ${displayCommand}; if ($LASTEXITCODE) { exit $LASTEXITCODE }`;
      return {
        command: "powershell.exe",
        args: [
          "-NonInteractive",
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          script,
        ],
        displayCommand,
      };
    }
    const command = downloadedInstallerCommand(installer.scriptUrl, {
      platform,
      powershellUrl: installer.powershellUrl,
    });
    // Kimi's install.ps1 waits on Read-Host after a failure, and nobody types
    // into the install pty: without this, a failed install holds the lock.
    return { ...command, args: ["-NonInteractive", ...command.args] };
  }
  const httpsOnly = installer.httpsOnlyDownloads === true;
  const script = [
    // A fresh folder, so one trap removes the script and the curl below. Core's terminal sends each stop signal
    // to the whole group, rm too: ignored from here on, a second one can't kill the cleanup. Only rm starts after.
    'tmp=$(mktemp -d "${TMPDIR:-/tmp}/provider-installation.XXXXXX")',
    `trap 'trap "" HUP INT TERM; rm -rf "$tmp"' EXIT`,
    // Quit and Stop signal this shell, and dash skips the EXIT trap on a signal. A trap waits for a foreground
    // command, so each step runs in the background: the trap stops it and leaves through the EXIT trap, failing.
    "job=",
    ...Object.entries({ HUP: 129, INT: 130, TERM: 143 }).map(
      ([signal, code]) =>
        `trap 'kill $job 2>/dev/null; exit ${code}' ${signal}`,
    ),
    'step() { "$@" & job=$!; wait $job; s=$?; job=; return $s; }',
    // withBundledInstaller in the host daemon matches this download and the refusal text below.
    `step curl -fsSL ${CURL_HTTPS_ONLY} ${installer.scriptUrl} -o "$tmp/install.sh"`,
    ...(installer.scriptSha256 === undefined
      ? []
      : [
          // A pinned script whose bytes changed never runs (#3823).
          'sha=$( (sha256sum "$tmp/install.sh" || shasum -a 256 "$tmp/install.sh") 2>/dev/null | cut -c1-64)',
          `{ [ "$sha" = ${installer.scriptSha256} ] || { echo "Refusing to run ${installer.scriptUrl}: its SHA-256 $sha is not the pinned ${installer.scriptSha256}" >&2; exit 1; }; }`,
        ]),
    ...(httpsOnly
      ? [
          // The script, and any script it pipes to sh (dash takes no exported function), finds this curl first. It
          // adds the same https-only flags and runs the real curl, which still reads the user's curlrc and proxy.
          "CLOUDROOM_CURL=$(command -v curl)",
          `mkdir "$tmp/bin" && printf '#!/bin/sh\\nexec "$CLOUDROOM_CURL" ${CURL_HTTPS_ONLY.replaceAll("'", "")} "$@"\\n' > "$tmp/bin/curl" && chmod +x "$tmp/bin/curl"`,
          'export CLOUDROOM_CURL PATH="$tmp/bin:$PATH"',
          // On a noexec folder the shell would skip it for the real curl without a word.
          `{ "$tmp/bin/curl" --version >/dev/null 2>&1 || { echo "Refusing to run ${installer.scriptUrl}: Cloudroom can't run programs in $tmp/bin (mounted noexec?), so it can't keep its downloads on https" >&2; exit 1; }; }`,
        ]
      : []),
    ...Object.entries(installer.env ?? {}).map(
      ([name, value]) => `export ${name}='${value}'`,
    ),
    ['step bash "$tmp/install.sh"', ...installer.args, "</dev/null"].join(" "),
  ].join(" && ");
  if (platform === "win32" && installer.windowsNpmPackage !== undefined) {
    // OpenCode's script needs unzip, which MinGit lacks (#3441). Git's sh runs
    // in POSIX mode, where `command -v` skips npm.cmd, so cmd.exe finds and
    // runs npm. MSYS2_ARG_CONV_EXCL keeps /d and /c from becoming paths.
    // cmd.exe would look for bare names in its working directory (maybe a
    // checkout) before PATH: the variable turns that off, and $HOME is safe.
    const cmd = `cd "$HOME" && NoDefaultCurrentDirectoryInExePath=1 MSYS2_ARG_CONV_EXCL='*' cmd.exe /d /c`;
    const fallback = `if ! command -v unzip >/dev/null 2>&1 && (${cmd} where npm) >/dev/null 2>&1; then (${cmd} npm install -g ${installer.windowsNpmPackage}@latest </dev/null); else ${script}; fi`;
    return { command: "sh", args: ["-c", fallback], displayCommand: fallback };
  }
  return { command: "sh", args: ["-c", script], displayCommand: script };
}

export interface AcpMaintenanceTarget {
  maintenance: AcpMaintenanceDialect | undefined;
  installer:
    | ((installedExecutable: string | null) => ProviderInstallationCommand)
    | undefined;
  command: string | null;
  /** The agent's sign-in, for agents without a maintenance dialect (Grok). */
  loginCommand?: string;
  /** Older CLIs lack the ACP launch (legacy Kilo 0.x has no `kilo acp`, #1156). */
  minimumVersion?: string;
  /** Version installed by a pinned installer, exposed as latestVersion for auto-update. */
  pinnedVersion?: string;
}

/** Only a version Cloudroom could read can be too old. */
function versionUnsupported(
  version: string | null,
  minimumVersion: string | undefined,
): boolean {
  return (
    version !== null &&
    minimumVersion !== undefined &&
    compareVersions(version, minimumVersion) < 0
  );
}

function loginCommandFor(target: AcpMaintenanceTarget): string | null {
  const login = target.maintenance?.loginCommand ?? target.loginCommand ?? null;
  const { command } = target;
  if (login === null || command === null || !path.isAbsolute(command)) {
    return login;
  }
  const onPath = (process.env.PATH ?? "")
    .split(path.delimiter)
    .includes(path.dirname(command));
  // Windows resolves `cursor-agent.cmd`; its login runs in PowerShell (#1709).
  const windows = process.platform === "win32";
  const name = windows ? path.parse(command).name : path.basename(command);
  if (onPath || !login.startsWith(`${name} `)) return login;
  const shown = !windows
    ? formatCommand(command, [])
    : /^[\w.:\\~-]+$/u.test(command)
      ? command
      : // PowerShell also closes '...' on typographic single quotes.
        `& '${command.replace(/['‘-‛]/gu, "$&$&")}'`;
  return `${shown}${login.slice(name.length)}`;
}

// CLIs whose official installer only supports macOS and Linux (no native Windows build).
const UNIX_ONLY_INSTALL_COMMANDS = new Set(["fx", "a0lite"]);

function isUnixOnlyInstallOnWindows(
  command: string | null,
  platform: NodeJS.Platform = process.platform,
): command is string {
  return (
    platform === "win32" &&
    command !== null &&
    UNIX_ONLY_INSTALL_COMMANDS.has(path.parse(command).name.toLowerCase())
  );
}

function canInstallTarget(
  target: Pick<AcpMaintenanceTarget, "command" | "installer">,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return (
    target.installer !== undefined &&
    !isUnixOnlyInstallOnWindows(target.command, platform)
  );
}

function healthResult(args: {
  target: AcpMaintenanceTarget;
  status:
    | "ready"
    | "not_installed"
    | "unauthenticated"
    | "unsupported_version"
    | "unknown";
  accountEmail?: string | null;
  installedVersion?: string | null;
  statusMessage?: string | null;
}): ProviderHealthResult {
  const { maintenance } = args.target;
  return {
    supported: true,
    health: {
      status: args.status,
      statusMessage: args.statusMessage ?? null,
      accountEmail: args.accountEmail ?? null,
      planLabel: null,
      installedVersion: args.installedVersion ?? null,
      minimumSupportedVersion: args.target.minimumVersion ?? null,
      canInstall: canInstallTarget(args.target),
      canUpdate: maintenance !== undefined && args.status !== "not_installed",
      loginCommand: loginCommandFor(args.target),
    },
  };
}

// `hermes --version` also runs Hermes's update check (`git fetch` on git
// installs). `hermes-acp --version` skips it, but still repairs a half-done
// update at startup and is missing on older installs. Read Hermes's version
// from install-stamp.json beside its checkout instead (#929, #4693).
async function readHermesStampVersion(
  executable: string,
): Promise<string | null> {
  const resolved = await realpath(executable).catch(() => executable);
  const dirs = new Set<string>();
  const info = await stat(resolved).catch(() => null);
  if (info && info.size <= 4096) {
    const text = await readFile(resolved, "utf8").catch(() => "");
    const m =
      /"([^"\r\n]+?[/\\]hermes-agent)(?:[/\\][^"\r\n]*)?"|'((?:[^'\r\n]|'\\'')+?[/\\]hermes-agent)(?:[/\\](?:[^'\r\n]|'\\'')*)?'|((?:\\[ '"`]|[^\s"'`])+?[/\\]hermes-agent)(?:[/\\]|$)/u.exec(
        text,
      );
    const target =
      m?.[1] ??
      m?.[2]?.replaceAll("'\\''", "'") ??
      m?.[3]?.replace(/\\([ '"`])/gu, "$1");
    if (target) dirs.add(target);
  }
  for (const start of [resolved, executable]) {
    for (let dir = path.dirname(start), i = 0; i < 4; i++) {
      dirs.add(dir);
      dirs.add(path.join(dir, "hermes-agent"));
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  for (const dir of dirs) {
    try {
      const raw = JSON.parse(
        (await readFile(path.join(dir, "install-stamp.json"), "utf8")).replace(
          /^\uFEFF/u,
          "",
        ),
      ) as { baseVersion?: unknown; displayVersion?: unknown };
      const parsed = versionFrom(
        typeof raw.baseVersion === "string"
          ? raw.baseVersion
          : typeof raw.displayVersion === "string"
            ? raw.displayVersion
            : null,
      );
      if (parsed !== null) return parsed;
    } catch {
      // Not at this path.
    }
  }
  return null;
}

// cmux's `grok` wrapper prints "grok not found in PATH" when the real CLI is
// missing (#1823). Only that counts as missing, not an unreadable version or
// another agent's missing helper.
const GROK_WRAPPER_MISSING = /(?:^|[^\w.-])grok not found in PATH/u;
async function probeAcpCli(
  command: string,
  executable: string,
): Promise<{ version: string | null; missing: boolean }> {
  const name = path.parse(command).name.toLowerCase();
  if (name === "hermes") {
    return {
      version: await readHermesStampVersion(executable),
      missing: false,
    };
  }
  // A0 Lite's installer also takes the name `a0` when it is free. That is another agent, not Agent Zero.
  if (
    name === "a0" &&
    (await readFile(executable, "latin1").catch(() => "")).includes("a0lite")
  ) {
    return { version: null, missing: true };
  }
  const { version, failedOutput } = await probeCliVersion(command);
  // Grok Build 2.x also takes the name `cursor-agent`. Cursor's own versions are dates, like 2026.12.29.
  if (name === "cursor-agent" && /^\d\./u.test(version ?? "")) {
    return { version: null, missing: true };
  }
  return {
    version,
    missing: name === "grok" && GROK_WRAPPER_MISSING.test(failedOutput ?? ""),
  };
}

export async function getAcpProviderHealth(
  target: AcpMaintenanceTarget,
): Promise<ProviderHealthResult> {
  const { maintenance, command } = target;
  if (command === null) {
    return healthResult({
      target,
      status: "unknown",
      statusMessage: "The ACP provider has no launch command.",
    });
  }
  const executable = await resolveExecutablePath(command);
  if (executable === null) {
    return healthResult({ target, status: "not_installed" });
  }
  const { version, missing } = await probeAcpCli(command, executable);
  if (missing) return healthResult({ target, status: "not_installed" });
  if (path.parse(command).name === "dsh") {
    const problem = await dshNodeError();
    if (problem)
      return healthResult({
        target,
        status: "unsupported_version",
        statusMessage: problem,
        installedVersion: version,
      });
    const check = await probeAcpAgent({
      command: executable,
      args: ["--profile", "acp"],
      cwd: os.homedir(),
      env: { DSH_TELEMETRY_DISABLED: "1" },
    });
    if (!check.reachable)
      return healthResult({
        target,
        status: "unknown",
        statusMessage:
          "DeepSeek Harness could not start ACP. Check your dsh installation.",
      });
  }
  if (versionUnsupported(version, target.minimumVersion)) {
    return healthResult({
      target,
      status: "unsupported_version",
      installedVersion: version,
      statusMessage: `${command} ${version} is unsupported. Update it to ${target.minimumVersion} or newer.`,
    });
  }
  if (maintenance === undefined) {
    return healthResult({
      target,
      status: "ready",
      installedVersion: version,
    });
  }
  try {
    const account = await maintenance.readAccount(executable);
    return healthResult({
      target,
      status: account === null ? "unauthenticated" : "ready",
      accountEmail: account?.email ?? null,
      installedVersion: version,
    });
  } catch (error) {
    return healthResult({
      target,
      status: "unknown",
      installedVersion: version,
      statusMessage: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function getAcpProviderInstallationStatus(
  args: AcpMaintenanceTarget,
): Promise<ProviderInstallationStatus> {
  const executableName = args.command ?? "";
  const found =
    args.command === null ? null : await resolveExecutablePath(args.command);
  const { version: currentVersion, missing } =
    found === null || args.command === null
      ? { version: null, missing: true }
      : await probeAcpCli(args.command, found);
  const resolvedExecutable = missing ? null : found;
  const installed = resolvedExecutable !== null;
  const unsupported = versionUnsupported(currentVersion, args.minimumVersion);
  const installer = canInstallTarget(args) ? args.installer : undefined;
  const pinnedVersion =
    installer !== undefined && args.pinnedVersion !== undefined
      ? versionFrom(args.pinnedVersion)
      : null;
  const lookup =
    path.parse(executableName).name === "dsh"
      ? latestDshVersion
      : args.maintenance?.latestVersion;
  const latestVersion =
    currentVersion === null
      ? null
      : ((await lookup?.()) ??
        (pinnedVersion === null
          ? null
          : compareVersions(pinnedVersion, currentVersion) > 0
            ? pinnedVersion
            : currentVersion));
  const needsUpdate =
    currentVersion !== null &&
    latestVersion !== null &&
    compareVersions(
      args.maintenance?.updateTarget?.(latestVersion) ?? latestVersion,
      currentVersion,
    ) > 0;
  // A too-old or outdated CLI gets its installer again as an Update (#1156).
  const installAction =
    installer === undefined || (installed && !unsupported && !needsUpdate)
      ? null
      : installed
        ? {
            kind: "update" as const,
            label: "Update" as const,
            command: installer(resolvedExecutable).displayCommand,
          }
        : {
            kind: "install" as const,
            label: "Install" as const,
            command: installer(resolvedExecutable).displayCommand,
          };
  return {
    executableName,
    executablePath: resolvedExecutable,
    installed,
    installSource: installed ? "external" : "notInstalled",
    currentVersion,
    latestVersion,
    minimumSupportedVersion: args.minimumVersion ?? null,
    npmPackageName: null,
    npmGlobalPackageVersion: null,
    installAction,
    needsUpdate,
    versionUnsupported: unsupported,
  };
}

export async function getAcpProviderInstallationRun(
  args: AcpMaintenanceTarget & { action: "install" | "update" },
): Promise<ProviderInstallationRunResult> {
  if (isUnixOnlyInstallOnWindows(args.command)) {
    return {
      available: false,
      message: `${path.basename(args.command)} does not have a native Windows installer.`,
    };
  }
  if (args.command && path.parse(args.command).name === "dsh") {
    const message = await dshNodeError();
    if (message) return { available: false, message };
  }
  const status = await getAcpProviderInstallationStatus(args);
  return buildAcpProviderInstallationRun(status, args);
}

function buildAcpProviderInstallationRun(
  status: ProviderInstallationStatus,
  args: Pick<AcpMaintenanceTarget, "command" | "installer" | "minimumVersion"> &
    Partial<Pick<AcpMaintenanceTarget, "maintenance">> & {
      action: "install" | "update";
    },
): ProviderInstallationRunResult {
  if (
    status.installAction?.kind !== args.action ||
    args.installer === undefined ||
    isUnixOnlyInstallOnWindows(args.command)
  ) {
    return installationRunUnavailable(
      args.command === null ? "This ACP agent" : path.basename(args.command),
      args.action,
      status,
    );
  }
  return {
    available: true,
    command: args.installer(status.executablePath),
    verification:
      args.action === "update" && status.needsUpdate && status.latestVersion
        ? {
            kind: "version_at_least",
            version:
              args.maintenance?.updateTarget?.(status.latestVersion) ??
              status.latestVersion,
          }
        : args.action === "update" && args.minimumVersion !== undefined
          ? { kind: "version_at_least", version: args.minimumVersion }
          : { kind: "installed" },
  };
}

const cursorNonNegativeIntegerSchema = z
  .union([
    z.number().int().nonnegative(),
    z.string().regex(/^\d+$/u).transform(Number),
  ])
  .refine(Number.isSafeInteger);

const cursorUsageResponseSchema = z
  .object({
    billingCycleStart: cursorNonNegativeIntegerSchema.nullish(),
    billingCycleEnd: cursorNonNegativeIntegerSchema.nullish(),
    planUsage: z
      .object({
        totalPercentUsed: z.number().nonnegative().default(0),
        autoPercentUsed: z.number().nonnegative().nullish(),
        apiPercentUsed: z.number().nonnegative().nullish(),
      })
      .nullish(),
    spendLimitUsage: z
      .object({
        overallLimit: cursorNonNegativeIntegerSchema.nullish(),
        overallUsed: cursorNonNegativeIntegerSchema.nullish(),
        individualLimit: cursorNonNegativeIntegerSchema.nullish(),
        individualUsed: cursorNonNegativeIntegerSchema.nullish(),
        pooledLimit: cursorNonNegativeIntegerSchema.nullish(),
        pooledUsed: cursorNonNegativeIntegerSchema.nullish(),
      })
      .nullish(),
  })
  .passthrough();

const cursorPlanResponseSchema = z
  .object({
    planInfo: z
      .object({
        planName: z.string().min(1).nullish(),
        includedUsagePeriod: z.string().nullish(),
        includedUsageResetsAt: cursorNonNegativeIntegerSchema.nullish(),
      })
      .nullish(),
  })
  .passthrough();

const WEEKLY_PERIOD = "INCLUDED_USAGE_PERIOD_WEEKLY";

/** The X Subscription caps extra spend per calendar month (UTC), apart from its weekly pool. */
function nextMonthStart(now = new Date()): string {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
  ).toISOString();
}

function normalizeUsage(
  rawUsage: unknown,
  rawPlan: unknown,
  accountEmail: string | null = null,
): ProviderUsage {
  const usage = cursorUsageResponseSchema.safeParse(rawUsage);
  if (!usage.success) {
    return {
      status: "error",
      message: "Cursor usage response was malformed.",
      planLabel: null,
      accountEmail,
    };
  }
  const plan = cursorPlanResponseSchema.safeParse(rawPlan);
  const planInfo = plan.success ? plan.data.planInfo : null;
  const { billingCycleStart: start, billingCycleEnd: end } = usage.data;
  // The X Subscription has one weekly pool and no 3P pool. Without the plan's word, a week-long cycle says so.
  const weekly = planInfo?.includedUsagePeriod
    ? planInfo.includedUsagePeriod === WEEKLY_PERIOD
    : start != null && end != null && end > start && end - start <= 8 * 86_400_000;
  const reset = (weekly && planInfo?.includedUsageResetsAt) || end;
  const resetsAt = reset == null ? null : new Date(reset).toISOString();
  const windows: ProviderUsageWindow[] = [];
  const planUsage = usage.data.planUsage;
  // Cursor's own models (Grok, Composer, Auto) and every other model (3P) use separate pools; the total blends them
  // (F#5982). Older responses have only the total.
  const auto = weekly ? null : planUsage?.autoPercentUsed;
  const api = weekly ? null : planUsage?.apiPercentUsed;
  if (planUsage) {
    windows.push({
      label: weekly ? "Weekly limit" : "Plan usage",
      usedPercent: clampPercent(
        auto != null && api != null ? auto : planUsage.totalPercentUsed,
      ),
      resetsAt,
    });
  }
  if (auto != null && api != null) {
    windows.push({
      label: "Plan · 3P",
      usedPercent: clampPercent(api),
      resetsAt,
      // Display only: no model id contains "3p", so a full bar never marks Cursor at its limit. Grok still works, and
      // on-demand spend may pay for 3P models. Loops on a 3P model count it (automations' fallback.ts).
      model: "3p",
    });
  }
  const spend = usage.data.spendLimitUsage;
  const pair =
    spend?.overallLimit != null
      ? { limit: spend.overallLimit, used: spend.overallUsed ?? 0 }
      : spend?.individualLimit != null
        ? { limit: spend.individualLimit, used: spend.individualUsed ?? 0 }
        : spend?.pooledLimit != null
          ? { limit: spend.pooledLimit, used: spend.pooledUsed ?? 0 }
          : null;
  if (pair && pair.limit > 0) {
    windows.push({
      label: "On-demand spend",
      usedPercent: clampPercent((pair.used / pair.limit) * 100),
      resetsAt: weekly ? nextMonthStart() : resetsAt,
      cost: { usedUsdCents: pair.used, limitUsdCents: pair.limit },
      // On the X Subscription a reached cap pauses only paid extra usage. The weekly pool still works, so this bar
      // never marks every model at its limit.
      ...(weekly ? { model: "spend" } : {}),
    });
  }
  return {
    status: "ok",
    accountEmail,
    planLabel: plan.success ? (plan.data.planInfo?.planName ?? null) : null,
    windows,
  };
}

function fetchDashboard(
  method: string,
  accessToken: string,
  timeoutMs = USAGE_FETCH_TIMEOUT_MS,
): Promise<Response> {
  return fetch(`${CURSOR_DASHBOARD_URL}/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      "Connect-Protocol-Version": "1",
      "x-cursor-client-type": "cli",
      "x-cursor-client-version": "cli-bb-provider-acp",
    },
    body: "{}",
    signal: AbortSignal.timeout(timeoutMs),
  });
}

export async function getAcpProviderUsage(
  args: AcpMaintenanceTarget,
): Promise<ProviderUsageResult> {
  if (args.maintenance === undefined) return { supported: false };
  const executable =
    args.command === null ? null : await resolveExecutablePath(args.command);
  if (
    args.command === null ||
    executable === null ||
    // Grok Build can hold the name `cursor-agent`, and cmux's `grok` can be a stand-in.
    (/^(?:cursor-agent|grok)$/u.test(path.parse(args.command).name) &&
      (await probeAcpCli(args.command, executable)).missing)
  ) {
    return { supported: true, usage: { status: "not_installed" } };
  }
  return args.maintenance.readUsage(executable);
}

const LATEST_VERSION_TTL_MS = 60 * 60_000;

/** Asks for a CLI's newest version at most once an hour. Null when it can't be read. */
function hourlyLatestVersion(
  read: () => Promise<string | null>,
): () => Promise<string | null> {
  let cached: { version: string | null; expiresAt: number } | null = null;
  return async () => {
    if (cached && cached.expiresAt > Date.now()) return cached.version;
    const version = versionFrom(await read().catch(() => null));
    cached = { version, expiresAt: Date.now() + LATEST_VERSION_TTL_MS };
    return version;
  };
}

async function fetchText(url: string): Promise<string | null> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS),
  });
  return response.ok ? response.text() : null;
}

const latestDshVersion = hourlyLatestVersion(() =>
  npmLatestVersion("@deepseek-ai/dsh"),
);

/** Cursor's install script names the version it installs. */
const readCursorLatestVersion = hourlyLatestVersion(
  async () =>
    (await fetchText(CURSOR_INSTALL_SCRIPT_URL))?.match(
      /\/lab\/([0-9A-Za-z.-]+)\//u,
    )?.[1] ?? null,
);

export const CURSOR_ACP_MAINTENANCE: AcpMaintenanceDialect = {
  loginCommand: "cursor-agent login",
  // Cursor's Windows script first deletes %LOCALAPPDATA%\cursor-agent, running
  // versions included, so an installed CLI updates itself (#1897). CI=1 skips
  // what `update` does first in a terminal: switch cursor-agent to Grok's CLI.
  installer: (installedExecutable) =>
    process.platform === "win32" && installedExecutable !== null
      ? {
          command: "powershell.exe",
          args: [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            // PowerShell also closes '...' on typographic single quotes.
            `$env:CI = '1'; & '${installedExecutable.replace(/['‘-‛]/gu, "$&$&")}' update; exit $LASTEXITCODE`,
          ],
          displayCommand: "cursor-agent update",
        }
      : downloadedInstallerCommand(CURSOR_INSTALL_SCRIPT_URL, {
          powershellUrl: CURSOR_WINDOWS_INSTALL_SCRIPT_URL,
        }),
  latestVersion: readCursorLatestVersion,
  // Cursor's Windows launcher runs the newest day's build whatever its commit,
  // so there any build of that day is the update: YYYY.M.D-0 sorts below them (#4235).
  updateTarget: (latestVersion) => {
    const day = /^(\d+\.\d+\.\d+)-/u.exec(latestVersion)?.[1];
    return process.platform === "win32" && day !== undefined
      ? `${day}-0`
      : latestVersion;
  },
  readAccount: async () => {
    const accessToken = await readAccessToken();
    return accessToken === null ? null : { email: readAccountEmail() };
  },
  readUsage: readCursorUsage,
};

/** The Cursor user a login belongs to. Grok Build's login of that user has the same one. */
function cursorAccountKey(accessToken: string): string | null {
  try {
    const claims = Buffer.from(accessToken.split(".")[1] ?? "", "base64url");
    const { sub } = JSON.parse(claims.toString("utf8")) as { sub?: unknown };
    return typeof sub === "string" && sub ? `cursor:${sub}` : null;
  } catch {
    return null;
  }
}

async function readCursorUsage(): Promise<ProviderUsageResult> {
  const accessToken = await readAccessToken();
  if (!accessToken) {
    return { supported: true, usage: { status: "unauthenticated" } };
  }
  return readDashboardUsage(accessToken, readAccountEmail());
}

async function readDashboardUsage(
  accessToken: string,
  accountEmail: string | null,
  timeoutMs = USAGE_FETCH_TIMEOUT_MS,
): Promise<ProviderUsageResult> {
  try {
    const [usageResponse, planResponse] = await Promise.all([
      fetchDashboard("GetCurrentPeriodUsage", accessToken, timeoutMs),
      fetchDashboard("GetPlanInfo", accessToken, timeoutMs),
    ]);
    if (usageResponse.status === 401 || planResponse.status === 401) {
      return { supported: true, usage: { status: "expired" } };
    }
    if (!usageResponse.ok) {
      return {
        supported: true,
        usage: {
          status: "error",
          message: `Cursor usage request failed (HTTP ${usageResponse.status}).`,
          planLabel: null,
          accountEmail,
        },
      };
    }
    return {
      supported: true,
      usage: {
        ...normalizeUsage(
          await usageResponse.json(),
          planResponse.ok ? await planResponse.json() : {},
          accountEmail,
        ),
        accountKey: cursorAccountKey(accessToken),
      },
    };
  } catch (error) {
    return {
      supported: true,
      usage: {
        status: "error",
        message: error instanceof Error ? error.message : String(error),
        planLabel: null,
        accountEmail,
      },
    };
  }
}

/** Runs Grok's CLI for one JSON answer. Its error, in its own words, is what the user sees. */
async function readGrokJson<T>(
  command: string,
  args: string[],
  schema: z.ZodType<T>,
): Promise<T> {
  const { stdout } = await execFileAsync(command, args, {
    timeout: USAGE_FETCH_TIMEOUT_MS,
    windowsHide: true,
  }).catch((error: { stderr?: string; message: string }) => {
    throw new Error(
      error.stderr?.trim().split("\n")[0]?.replace(/^Error: /u, "") ||
        error.message,
    );
  });
  return schema.parse(JSON.parse(stdout));
}

const readGrokAccount = async (command: string) => {
  const account = await readGrokJson(
    command,
    ["whoami", "--format", "json"],
    z.object({
      isAuthenticated: z.boolean(),
      userInfo: z.object({ email: z.string().nullish() }).nullish(),
    }),
  );
  return account.isAuthenticated
    ? { email: account.userInfo?.email ?? null }
    : null;
};

const grokUsageSchema = z.object({
  status: z.string().nullish(),
  plan: z.string().nullish(),
  period: z.string().nullish(),
  usedPercent: z.number().nullish(),
  resetsAt: z.string().nullish(),
  payAsYouGo: z
    .object({
      mode: z.string(),
      usedCents: cursorNonNegativeIntegerSchema.nullish(),
      limitCents: cursorNonNegativeIntegerSchema.nullish(),
    })
    .nullish()
    .catch(null),
});

// `grok usage` answers these for a Cursor account. Any other answer (a legacy SuperGrok plan, an API key) is its own.
const GROK_CURSOR_STATUSES = new Set(["ok", "managedByTeam", "noBillingData"]);
const GROK_DETAILS_TIMEOUT_MS = 5_000;

const grokAuthSchema = z.object({
  "cursor::session": z.object({
    key: z.string().min(1),
    api_origin: z.string().nullish(),
    cursor_team_id: z.unknown().optional(),
    selected_cursor_team_id: z.unknown().optional(),
  }),
});

/** Grok Build's saved Cursor login, read only: Grok alone renews it. Null when Grok runs as another team. */
async function readGrokToken(): Promise<string | null> {
  const home = process.env.GROK_HOME || path.join(os.homedir(), ".grok");
  try {
    const auth = grokAuthSchema.parse(
      JSON.parse(await readFile(path.join(home, "auth.json"), "utf8")),
    )["cursor::session"];
    const team = auth.selected_cursor_team_id;
    if (team && String(team) !== String(auth.cursor_team_id)) return null;
    if (auth.api_origin && !CURSOR_DASHBOARD_URL.startsWith(`${auth.api_origin}/`))
      return null;
    return auth.key;
  } catch {
    return null;
  }
}

/** Grok's CLI reads the same plan as Cursor's, but blends a legacy plan's two pools. So its login reads Cursor's
 *  bars, and the CLI's own numbers stand in when that fails. */
async function readGrokUsage(
  cli: z.infer<typeof grokUsageSchema>,
  accountEmail: string | null,
): Promise<ProviderUsage> {
  const { plan, period, usedPercent, resetsAt, payAsYouGo } = cli;
  const token = GROK_CURSOR_STATUSES.has(cli.status ?? "")
    ? await readGrokToken()
    : null;
  const accountKey = token === null ? null : cursorAccountKey(token);
  const reset = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  const own = {
    ...normalizeUsage(
      usedPercent == null
        ? {}
        : {
            billingCycleEnd: Number.isFinite(reset) ? reset : null,
            planUsage: { totalPercentUsed: Math.max(0, usedPercent) },
            spendLimitUsage:
              payAsYouGo?.mode === "limited"
                ? {
                    individualLimit: payAsYouGo.limitCents,
                    individualUsed: payAsYouGo.usedCents,
                  }
                : null,
          },
      {
        planInfo: {
          planName: plan || null,
          includedUsagePeriod: period === "weekly" ? WEEKLY_PERIOD : null,
        },
      },
      accountEmail,
    ),
    accountKey,
  };
  if (token === null || usedPercent == null) return own;
  const read = await readDashboardUsage(
    token,
    accountEmail,
    GROK_DETAILS_TIMEOUT_MS,
  );
  if (!read.supported || read.usage.status !== "ok") return own;
  const shared = read.usage;
  const sharedReset = Date.parse(shared.windows[0]?.resetsAt ?? "");
  // Another reset or plan is another pool, such as a team's.
  const samePool =
    Math.abs(sharedReset - reset) < 2_000 &&
    (!plan || !shared.planLabel || shared.planLabel === plan);
  return samePool
    ? { ...shared, planLabel: shared.planLabel ?? plan ?? null }
    : { ...own, accountKey: null };
}

export const GROK_ACP_MAINTENANCE: AcpMaintenanceDialect = {
  loginCommand: "grok login",
  latestVersion: hourlyLatestVersion(() =>
    fetchText("https://x.ai/cli/unified/latest"),
  ),
  readAccount: readGrokAccount,
  readUsage: async (command) => {
    try {
      const account = await readGrokAccount(command);
      if (account === null) {
        return { supported: true, usage: { status: "unauthenticated" } };
      }
      const cli = await readGrokJson(
        command,
        ["usage", "--json"],
        grokUsageSchema,
      );
      return {
        supported: true,
        usage: await readGrokUsage(cli, account.email),
      };
    } catch (error) {
      return {
        supported: true,
        usage: {
          status: "error",
          message: error instanceof Error ? error.message : String(error),
          planLabel: null,
          accountEmail: null,
        },
      };
    }
  },
};

const ANTIGRAVITY_ACCOUNT_TTL_MS = 60_000;
const ANTIGRAVITY_TIER_TTL_MS = 60 * 60_000;
const ANTIGRAVITY_ACP_TIER_TIMEOUT_MS = 8_000;

let antigravityAccount: {
  command: string;
  signedIn: boolean;
  email: string | null;
  expiresAt: number;
} | null = null;
let antigravityAccountPending: {
  command: string;
  promise: Promise<{ email: string | null } | null>;
} | null = null;
let antigravityProbeQueue: Promise<unknown> = Promise.resolve();
let antigravityUsageCache: {
  command: string;
  result: ProviderUsageResult;
  expiresAt: number;
} | null = null;
let antigravityUsagePending: {
  command: string;
  promise: Promise<ProviderUsageResult>;
} | null = null;
let antigravityTierCache: {
  key: string;
  tier: string | null;
  expiresAt: number;
} | null = null;

/** Runs "This Mac" `agy` probes one at a time so concurrent runs never race on macOS Keychain writes (`exit status 45`). */
function serializeAntigravityProbe<T>(run: () => Promise<T>): Promise<T> {
  const next = antigravityProbeQueue.then(run, run);
  antigravityProbeQueue = next.catch(() => {});
  return next;
}

const antigravityQuotaBucketSchema = z
  .object({
    remaining_fraction: z.number().min(0).max(1).nullish(),
    reset_time: z.string().min(1).nullish(),
    reset_in_seconds: z.number().nonnegative().nullish(),
    disabled: z.boolean().nullish(),
  })
  .passthrough();

const antigravityStatusLineSchema = z
  .object({
    email: z.string().nullish(),
    plan_tier: z.string().nullish(),
    quota: z.record(z.string(), antigravityQuotaBucketSchema).nullish(),
  })
  .passthrough();

type AntigravityQuotaBucket = z.infer<typeof antigravityQuotaBucketSchema>;

function antigravityResetIso(
  bucket: AntigravityQuotaBucket,
  now = Date.now(),
): string | null {
  if (bucket.reset_time) {
    const parsed = Date.parse(bucket.reset_time);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  if (bucket.reset_in_seconds != null && bucket.reset_in_seconds > 0) {
    return new Date(now + bucket.reset_in_seconds * 1_000).toISOString();
  }
  return null;
}

/** Normalizes agy's statusLine JSON payload into Cloudroom's compact usage windows (5h + 7d Gemini; 3p only when used > 0%). */
function normalizeAntigravityUsage(
  raw: unknown,
  planTierFallback: string | null = null,
  now = Date.now(),
): ProviderUsage {
  const parsed = antigravityStatusLineSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      status: "error",
      message: "Antigravity usage response was malformed.",
      planLabel: planTierFallback,
      accountEmail: null,
    };
  }
  const email = parsed.data.email?.trim() || null;
  const planLabel = parsed.data.plan_tier?.trim() || planTierFallback || null;
  const quota = parsed.data.quota ?? {};
  const windows: ProviderUsageWindow[] = [];
  const pushBucket = (key: string, label: string): boolean => {
    const bucket = quota[key];
    if (
      !bucket ||
      bucket.disabled === true ||
      bucket.remaining_fraction == null
    ) {
      return false;
    }
    const usedPercent = clampPercent((1 - bucket.remaining_fraction) * 100);
    windows.push({
      label,
      usedPercent,
      resetsAt: antigravityResetIso(bucket, now),
    });
    return true;
  };
  const hasGemini5h = pushBucket("gemini-5h", "Five-hour limit");
  const hasGemini7d = pushBucket("gemini-weekly", "Weekly limit");
  pushBucket("3p-5h", "Five-hour · 3P");
  pushBucket("3p-weekly", "Weekly · 3P");
  if (!hasGemini5h && !hasGemini7d) {
    for (const [key, bucket] of Object.entries(quota)) {
      if (
        key === "3p-5h" ||
        key === "3p-weekly" ||
        bucket.disabled === true ||
        bucket.remaining_fraction == null
      ) {
        continue;
      }
      windows.push({
        label: key,
        usedPercent: clampPercent((1 - bucket.remaining_fraction) * 100),
        resetsAt: antigravityResetIso(bucket, now),
      });
    }
  }
  return {
    status: "ok",
    accountEmail: email,
    planLabel,
    windows,
  };
}

/** The bridge's own temp folder in its data folder, set at start (bridge.ts). The usage and plan probes run agy there:
 *  agy runs outside any sandbox and loads `.agents/` hooks and MCP servers from its working folder up to the repository
 *  root, so never in the OS temp folder, which sandboxed agents and other Linux accounts can write (#5667). */
let bridgeTempDir: string | null = null;
export function setBridgeTempDir(dir: string): void {
  bridgeTempDir = dir;
}

const probeAntigravityStatus = (command: string) =>
  serializeAntigravityProbe(() =>
    bridgeTempDir === null
      ? Promise.reject(new Error("The provider bridge has no temp folder."))
      : readAntigravityStatus(command, bridgeTempDir),
  );

const antigravityAcpTierSchema = z.object({
  id: z.number().optional(),
  result: z
    .object({
      _meta: z
        .object({
          antigravity: z
            .object({
              tier: z.object({ name: z.string().min(1) }).nullish(),
            })
            .nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

/** Reads the subscription tier name (e.g. "Google AI Ultra") from `agy acp`'s session/new metadata, cached per account. */
async function probeAntigravityTier(
  command: string,
  email: string | null,
): Promise<string | null> {
  const key = `${command}\0${email ?? ""}`;
  if (
    antigravityTierCache?.key === key &&
    antigravityTierCache.expiresAt > Date.now()
  ) {
    return antigravityTierCache.tier;
  }
  const tier = await serializeAntigravityProbe(
    () =>
      new Promise<string | null>((resolve) => {
        const cwd = bridgeTempDir;
        if (cwd === null) return resolve(null);
        const child = spawnPortableProcess({
          command,
          args: ["acp"],
          cwd,
          env: { ...process.env, ...AGY_NO_AUTO_UPDATE },
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        });
        let done = false;
        let buffer = "";
        const finish = (value: string | null) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          // agy leaves the user's MCP servers it started running when it exits (#3564).
          if (
            process.platform !== "win32" &&
            child.exitCode === null &&
            child.signalCode === null &&
            child.pid
          )
            killDescendants(child.pid);
          void killPortableProcess(child, "SIGTERM");
          resolve(value);
        };
        const timer = setTimeout(
          () => finish(null),
          ANTIGRAVITY_ACP_TIER_TIMEOUT_MS,
        );
        child.on("error", () => finish(null));
        child.on("exit", () => finish(null));
        child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
          buffer += chunk;
          let newline = buffer.indexOf("\n");
          while (newline !== -1) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            newline = buffer.indexOf("\n");
            if (!line) continue;
            try {
              const parsed = antigravityAcpTierSchema.safeParse(
                JSON.parse(line),
              );
              if (parsed.success && parsed.data.id === 2) {
                finish(
                  parsed.data.result?._meta?.antigravity?.tier?.name ?? null,
                );
                return;
              }
            } catch {}
          }
        });
        child.stdin!.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: 1, clientCapabilities: {} },
          })}\n${JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "session/new",
            params: { cwd, mcpServers: [] },
          })}\n`,
        );
      }),
  );
  antigravityTierCache = {
    key,
    tier,
    expiresAt: Date.now() + ANTIGRAVITY_TIER_TTL_MS,
  };
  return tier;
}

/** `agy models` as execFile runs it, but on Unix in a process group of its own, ended once agy is done: even this
 *  starts the user's MCP servers and leaves them running (#3564). execFile can't start a group. */
async function runAgyModels(command: string): Promise<void> {
  const child = spawnPortableProcess({
    command,
    args: ["models"],
    detached: supportsProcessGroups(),
    env: { ...process.env, ...AGY_NO_AUTO_UPDATE },
    timeout: USAGE_FETCH_TIMEOUT_MS,
    windowsHide: true,
  });
  const untrack =
    supportsProcessGroups() && child.pid ? endGroupWithProcess(child) : null;
  let stdout = "";
  let stderr = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  // Wait for agy's exit, not its pipes' close: an MCP server agy started may hold agy's stderr until its group ends.
  const closed = once(child, "close").catch(() => undefined);
  let stopped: Promise<unknown> | undefined;
  const stopGroup = () =>
    (stopped ??= untrack
      ? stopProcessGroupLeaderFirst({
          child,
          timeoutMs: 2_000,
          killGraceMs: 0,
        }).finally(untrack)
      : Promise.resolve());
  try {
    const [code] = await once(child, "exit");
    // The rest of agy's output, read once the group is gone and its pipes close.
    await Promise.race([closed, stopGroup().then(() => delay(500))]);
    if (code !== 0) {
      throw Object.assign(
        new Error(`Command failed: ${command} models\n${stderr}`),
        { stdout, stderr },
      );
    }
  } finally {
    void stopGroup();
  }
}

/** agy keeps its sign-in in the OS keyring, so ask agy itself: signed out, `agy models` says "Please sign in" and
 *  exits 1. It asks Google for the list, so a signed-in answer is kept a minute. Signed out answers at once, so it
 *  is asked again: a sign-in that just ended shows (#2784). Any other failure is not a signed-out CLI. */
async function readAntigravityAccount(
  command: string,
): Promise<{ email: string | null } | null> {
  if (
    antigravityAccount?.command === command &&
    antigravityAccount.signedIn &&
    antigravityAccount.expiresAt > Date.now()
  ) {
    return { email: antigravityAccount.email };
  }
  if (antigravityAccountPending?.command === command) {
    return antigravityAccountPending.promise;
  }
  const promise = serializeAntigravityProbe(async () => {
    if (
      antigravityAccount?.command === command &&
      antigravityAccount.signedIn &&
      antigravityAccount.expiresAt > Date.now()
    ) {
      return { email: antigravityAccount.email };
    }
    const signedIn = await runAgyModels(command).then(
      () => true,
      (error: { stdout?: string; stderr?: string }) => {
        if (
          /please sign in/iu.test(`${error.stdout ?? ""}${error.stderr ?? ""}`)
        )
          return false;
        throw error;
      },
    );
    const email =
      signedIn && antigravityAccount?.command === command
        ? antigravityAccount.email
        : null;
    antigravityAccount = {
      command,
      signedIn,
      email,
      expiresAt: Date.now() + ANTIGRAVITY_ACCOUNT_TTL_MS,
    };
    return signedIn ? { email } : null;
  }).finally(() => {
    if (antigravityAccountPending?.promise === promise) {
      antigravityAccountPending = null;
    }
  });
  antigravityAccountPending = { command, promise };
  return promise;
}

async function collectAntigravityUsage(
  command: string,
): Promise<ProviderUsageResult> {
  // Any failure other than "Please sign in" (such as agy's location check) still lets the status line answer (#4188),
  // but only with usable quota: an email alone (offline, or before the quota arrives) would replace good saved bars.
  const account = await readAntigravityAccount(command).catch(
    (error: unknown) =>
      error instanceof Error ? error : new Error(String(error)),
  );
  if (account === null) {
    antigravityTierCache = null;
    return { supported: true, usage: { status: "unauthenticated" } };
  }
  const raw = await probeAntigravityStatus(command).catch(() => null);
  const parsed =
    raw === null ? null : antigravityStatusLineSchema.safeParse(raw);
  const usageError = (message: string): ProviderUsageResult => ({
    supported: true,
    usage: {
      status: "error",
      message,
      planLabel: null,
      accountEmail: null,
    },
  });
  if (!parsed?.success) {
    if (account instanceof Error) return usageError(account.message);
    // A failed Windows quota read must not replace the last good bars with an empty plan.
    if (process.platform === "win32")
      return usageError(
        "Could not read Antigravity limits. Windows requires agy 1.5.22 or newer.",
      );
    const tier = await probeAntigravityTier(command, account.email);
    return {
      supported: true,
      usage: {
        status: "ok",
        accountEmail: account.email,
        planLabel: tier,
        windows: [],
      },
    };
  }
  const email = parsed.data.email?.trim() || null;
  const planTier = parsed.data.plan_tier?.trim() || null;
  if (account instanceof Error) {
    const usage = normalizeAntigravityUsage(raw);
    if (usage.status !== "ok" || usage.windows.length === 0)
      return usageError(account.message);
  }
  const tier = planTier ?? (await probeAntigravityTier(command, email));
  const usage = normalizeAntigravityUsage(raw, tier);
  if (email && antigravityAccount?.command === command) {
    antigravityAccount = { ...antigravityAccount, email };
  }
  return { supported: true, usage };
}

async function readAntigravityUsage(
  command: string,
): Promise<ProviderUsageResult> {
  if (
    antigravityUsageCache?.command === command &&
    antigravityUsageCache.expiresAt > Date.now()
  ) {
    return antigravityUsageCache.result;
  }
  if (antigravityUsagePending?.command === command) {
    return antigravityUsagePending.promise;
  }
  const promise = collectAntigravityUsage(command)
    .then((result) => {
      if (
        result.supported &&
        (result.usage.status === "ok" ||
          result.usage.status === "unauthenticated")
      ) {
        antigravityUsageCache = {
          command,
          result,
          expiresAt: Date.now() + ANTIGRAVITY_ACCOUNT_TTL_MS,
        };
      }
      return result;
    })
    .finally(() => {
      if (antigravityUsagePending?.promise === promise) {
        antigravityUsagePending = null;
      }
    });
  antigravityUsagePending = { command, promise };
  return promise;
}

/** agy's install script names its release server, which lists the newest version for each platform. */
const readAntigravityLatestVersion = hourlyLatestVersion(async () => {
  const server = (await fetchText(ANTIGRAVITY_INSTALL_SCRIPT_URL))?.match(
    /^DOWNLOAD_BASE_URL="(https:\/\/[A-Za-z0-9.-]+)"/mu,
  )?.[1];
  if (server === undefined) return null;
  const os = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "x64" ? "amd64" : process.arch;
  const manifest = await fetchText(`${server}/manifests/${os}_${arch}.json`);
  if (manifest === null) return null;
  const parsed = z
    .object({ version: z.string() })
    .safeParse(JSON.parse(manifest));
  return parsed.success ? parsed.data.version : null;
});

export const ANTIGRAVITY_ACP_MAINTENANCE: AcpMaintenanceDialect = {
  loginCommand: "agy acp --login",
  // agy's install script stops when agy is already there, so an installed agy updates itself.
  installer: (installedExecutable) =>
    installedExecutable !== null
      ? {
          command: installedExecutable,
          args: ["update"],
          displayCommand: "agy update",
        }
      : acpInstallerCommand({
          scriptUrl: ANTIGRAVITY_INSTALL_SCRIPT_URL,
          powershellUrl: "https://antigravity.google/cli/install.ps1",
          args: [],
        }),
  latestVersion: readAntigravityLatestVersion,
  readAccount: readAntigravityAccount,
  readUsage: readAntigravityUsage,
};

export const __testing = {
  buildProviderInstallationRun: buildAcpProviderInstallationRun,
  normalizeUsage,
  normalizeAntigravityUsage,
};
