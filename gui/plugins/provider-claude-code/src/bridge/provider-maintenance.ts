import {
  type ChildProcessWithoutNullStreams,
  execFile,
  spawn,
} from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  type ProviderHealthResult,
  type ProviderInstallationCommand,
  type ProviderInstallationRunResult,
  type ProviderInstallationStatus,
  type ProviderUsage,
  type ProviderUsageResult,
  type ProviderUsageWindow,
  experimental_clampPercent as clampPercent,
  experimental_commandOutput as commandOutput,
  experimental_compareVersions as compareVersions,
  experimental_downloadedInstallerCommand as downloadedInstallerCommand,
  experimental_findCliExecutable as findCliExecutable,
  experimental_formatCommand as formatCommand,
  experimental_installationRunUnavailable as installationRunUnavailable,
  experimental_installationVerification as installationVerification,
  experimental_isClaudeNpmPlaceholder as isClaudeNpmPlaceholder,
  experimental_npmCommand as npmCommand,
  experimental_npmGlobalInstallSource as npmGlobalInstallSource,
  experimental_probeNpmGlobalPackage as probeNpmGlobalPackage,
  experimental_readCliVersion as readCliVersion,
  experimental_resolveExecutablePath as resolveExecutablePath,
  experimental_spawnPortableProcess as spawnPortableProcess,
  experimental_versionFrom as versionFrom,
} from "@cloudroom/plugin-sdk/provider-bridge";
import { z } from "zod";
import { fetchWithProxyFallback } from "./proxy-fallback.js";

const execFileAsync = promisify(execFile);
const USAGE_FETCH_TIMEOUT_MS = 15_000;
const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";
// `security` exits 44 when the Keychain has no such item.
const KEYCHAIN_ITEM_NOT_FOUND = 44;
const CLAUDE_NPM_PACKAGE = "@anthropic-ai/claude-code";
const CLAUDE_INSTALL_SCRIPT_URL = "https://claude.ai/install.sh";
const CLAUDE_POWERSHELL_INSTALL_SCRIPT_URL = "https://claude.ai/install.ps1";
const CLAUDE_NATIVE_RELEASES_URL =
  "https://downloads.claude.ai/claude-code-releases";
const CLAUDE_MINIMUM_SUPPORTED_VERSION = "2.1.280";
const CLAUDE_RENEWS_MESSAGE =
  "Claude renews its sign-in on its next reply. Usage shows after that.";
const CLAUDE_THROTTLED_MESSAGE =
  "Anthropic temporarily throttled this usage check. This does not mean your Claude limit is exhausted. Try again later.";
// Fixed words: provider-usage's server.ts matches them exactly to show this advice (#4667).
const CLAUDE_NO_USAGE_SCOPE_MESSAGE =
  "This Claude login is a long-lived token that can't read usage. Sign in to Claude Code again (claude auth login) to see it.";
const USAGE_THROTTLE_MIN_MS = 15_000;
const USAGE_THROTTLE_BASE_MS = 5 * 60_000;
const USAGE_THROTTLE_MAX_MS = 90 * 60_000;

const usageThrottleSchema = z.object({
  tokenHash: z.string().min(1),
  until: z.number().finite(),
  streak: z.number().int().positive(),
});
type UsageThrottleState = z.infer<typeof usageThrottleSchema>;

const cliVersionCacheSchema = z.object({
  command: z.string().min(1),
  mtimeMs: z.number().finite(),
  version: z.string().min(1),
});

let cachedUserAgent: {
  command: string;
  mtimeMs: number | undefined;
  value: string;
} | null = null;

function uidSuffix(): string {
  const uid = process.getuid?.();
  return uid === undefined ? "" : `-${uid}`;
}

function throttleFilePath(tokenHash: string): string {
  return path.join(
    os.tmpdir(),
    `cloudroom-claude-usage-throttle${uidSuffix()}-${tokenHash.slice(0, 16)}.json`,
  );
}

function cliVersionCachePath(): string {
  return path.join(
    os.tmpdir(),
    `cloudroom-claude-cli-version${uidSuffix()}.json`,
  );
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

async function readUsageThrottle(
  tokenHash: string,
): Promise<UsageThrottleState | null> {
  try {
    const raw = await fs.readFile(throttleFilePath(tokenHash), "utf8");
    const parsed = usageThrottleSchema.safeParse(JSON.parse(raw));
    if (parsed.success && parsed.data.tokenHash === tokenHash) {
      return parsed.data;
    }
  } catch {}
  return null;
}

async function writeUsageThrottle(next: UsageThrottleState): Promise<void> {
  const target = throttleFilePath(next.tokenHash);
  const payload = JSON.stringify(next);
  try {
    if (typeof fs.rename === "function") {
      const tmp = `${target}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile?.(tmp, payload, { mode: 0o600 });
        await fs.rename(tmp, target);
      } catch {
        await fs.unlink?.(tmp).catch(() => {});
      }
    } else {
      await fs.writeFile?.(target, payload, { mode: 0o600 });
    }
  } catch {}
}

async function clearUsageThrottle(tokenHash: string): Promise<void> {
  try {
    await fs.unlink?.(throttleFilePath(tokenHash));
  } catch {}
}

function formatClaudeUserAgent(version: string | null): string {
  return `claude-cli/${version ?? CLAUDE_MINIMUM_SUPPORTED_VERSION} (external, cli)`;
}

async function claudeUserAgent(command: string): Promise<string> {
  const mtimeMs = (await fs.stat?.(command).catch(() => null))?.mtimeMs;
  if (
    cachedUserAgent?.command === command &&
    cachedUserAgent.mtimeMs === mtimeMs
  ) {
    return cachedUserAgent.value;
  }
  if (mtimeMs !== undefined) {
    try {
      const raw = await fs.readFile(cliVersionCachePath(), "utf8");
      const parsed = cliVersionCacheSchema.safeParse(JSON.parse(raw));
      if (
        parsed.success &&
        parsed.data.command === command &&
        parsed.data.mtimeMs === mtimeMs
      ) {
        const value = formatClaudeUserAgent(parsed.data.version);
        cachedUserAgent = { command, mtimeMs, value };
        return value;
      }
    } catch {}
  }
  const version = await readCliVersion(command).catch(() => null);
  const value = formatClaudeUserAgent(version);
  if (version !== null) {
    cachedUserAgent = { command, mtimeMs, value };
    if (mtimeMs !== undefined) {
      await fs
        .writeFile?.(
          cliVersionCachePath(),
          JSON.stringify({ command, mtimeMs, version }),
          { mode: 0o600 },
        )
        .catch(() => {});
    }
  }
  return value;
}

function parseRetryAfterMs(
  header: string | null | undefined,
  now = Date.now(),
): number | null {
  const value = header?.trim();
  if (!value) return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds)
    ? seconds * 1_000
    : Date.parse(value) - now;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.min(USAGE_THROTTLE_MAX_MS, Math.max(USAGE_THROTTLE_MIN_MS, ms));
}
// bin/claude.exe is Claude Code's own 500-byte placeholder until its
// postinstall (install.cjs) puts the native binary there. npm 12 skips install
// scripts it wasn't told to allow, so `npm install -g` can leave it (#1074).
const CLAUDE_PLACEHOLDER = path.join(CLAUDE_NPM_PACKAGE, "bin", "claude.exe");
const CLAUDE_PLACEHOLDER_MAX_BYTES = 4096;
// The repair plus the probes after it (15 s) fit the bridge's 30 s request.
const CLAUDE_REPAIR_TIMEOUT_MS = 10_000;

const claudeCredentialsSchema = z.object({
  claudeAiOauth: z.object({
    accessToken: z.string().min(1),
    /** When the short-lived access token ends, not the login. */
    expiresAt: z.number().nullish(),
    // A malformed value must not hide a working login, so it reads as missing.
    refreshToken: z.string().nullish().catch(null),
    refreshTokenExpiresAt: z.number().nullish().catch(null),
    subscriptionType: z.string().nullish(),
    rateLimitTier: z.string().nullish(),
    scopes: z.array(z.string()).nullish().catch(null),
  }),
});
type ClaudeCredentials = z.infer<
  typeof claudeCredentialsSchema
>["claudeAiOauth"];
const endedLoginSchema = z.object({
  claudeAiOauth: z.object({ accessToken: z.literal("") }),
});

const claudeAccountSchema = z.object({
  oauthAccount: z
    .object({
      emailAddress: z.string().email().nullish(),
      accountUuid: z.string().uuid().nullish(),
    })
    .nullish(),
});

export function claudeExecutable(): string {
  return (
    process.env.ROOM_CLAUDE_CODE_EXECUTABLE?.trim() ||
    findCliExecutable("claude") ||
    "claude"
  );
}

/** Starts the Claude CLI. On Windows an npm install puts `claude.cmd` on PATH, which plain `spawn` can't start (EINVAL). */
export function spawnClaude(
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
): ChildProcessWithoutNullStreams {
  return process.platform === "win32"
    ? (spawnPortableProcess({
        command: claudeExecutable(),
        args,
        ...options,
        stdio: "pipe",
        windowsHide: true,
      }) as ChildProcessWithoutNullStreams)
    : spawn(claudeExecutable(), args, { ...options, stdio: "pipe" });
}

// npm's unfinished stub isn't Claude Code: report it missing, so the
// installer offers a working copy (#1148).
async function resolveClaudePath(command: string): Promise<string | null> {
  const resolved = await resolveExecutablePath(command);
  return resolved !== null && isClaudeNpmPlaceholder(resolved)
    ? null
    : resolved;
}

function claudeInstallerCommand(): ProviderInstallationCommand {
  return downloadedInstallerCommand(CLAUDE_INSTALL_SCRIPT_URL, {
    powershellUrl: CLAUDE_POWERSHELL_INSTALL_SCRIPT_URL,
  });
}

// `auth login` signs in without opening a session, so the home folder the
// terminal starts in never shows Claude's folder-trust prompt (#2270). Older or
// unknown versions may lack it and would read it as a prompt, so keep `/login`.
// Sign in with the path we found: Windows' native installer leaves claude.exe
// off PATH, and a Mac's PATH can put an older copy first. The Windows sign-in
// terminal runs PowerShell: `&` runs a quoted path, and a `'` inside single
// quotes is doubled (C:\Users\O'Brien).
function claudeLoginCommand(command: string, version: string | null): string {
  const login =
    version !== null &&
    compareVersions(version, CLAUDE_MINIMUM_SUPPORTED_VERSION) >= 0
      ? "auth login"
      : "/login";
  if (process.platform === "win32") {
    return path.win32.isAbsolute(command)
      ? `& '${command.replaceAll("'", "''")}' ${login}`
      : `claude ${login}`;
  }
  return formatCommand(path.isAbsolute(command) ? command : "claude", [
    ...login.split(" "),
  ]);
}

function claudeDistTags(value: string | null): {
  latest: string;
  stable: string | null;
} | null {
  if (value === null) return null;
  try {
    const parsed = z
      .object({
        latest: z.string().min(1),
        stable: z.string().min(1).optional(),
      })
      .safeParse(JSON.parse(value));
    if (!parsed.success) return null;
    const latest = versionFrom(parsed.data.latest);
    if (latest === null) return null;
    return {
      latest,
      stable:
        parsed.data.stable === undefined
          ? latest
          : versionFrom(parsed.data.stable),
    };
  } catch {
    return null;
  }
}

async function nativeChannelVersion(channel: "latest" | "stable") {
  try {
    const response = await fetchWithProxyFallback((init) =>
      fetch(`${CLAUDE_NATIVE_RELEASES_URL}/${channel}`, {
        ...init,
        signal: AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS),
      }),
    );
    return response.ok ? versionFrom(await response.text()) : null;
  } catch {
    return null;
  }
}

async function claudeNativeTags(): Promise<{
  latest: string;
  stable: string | null;
} | null> {
  const [latest, stable] = await Promise.all([
    nativeChannelVersion("latest"),
    nativeChannelVersion("stable"),
  ]);
  return latest === null ? null : { latest, stable };
}

// Package managers whose installs Cloudroom leaves to the user (#54).
const CLAUDE_MANUAL_MANAGERS = [
  "homebrew",
  "winget",
  "apt",
  "dnf",
  "apk",
  "pacman",
];

function claudeDoctor(
  value: string | null,
  executablePath: string | null,
  platform: NodeJS.Platform = process.platform,
): {
  installMethod: "native" | "npm-global" | "package-manager" | "unknown" | null;
  running: string | null;
  updateChannel: "latest" | "stable" | null;
  updatesDisabled: boolean;
} {
  const running =
    value === null ? null : /^Running:\s+([^\s(]+)/mu.exec(value)?.[1];
  // Claude Code 2.1.329 prints `Running: package-manager` and names the
  // manager on its own `Package manager: winget` line (#1898).
  const manager =
    running === "package-manager"
      ? /^Package manager:\s+(\S+)/mu.exec(value ?? "")?.[1]
      : running === "unknown"
        ? undefined
        : running;
  const channel =
    value === null
      ? null
      : /^Auto-update channel:\s+(latest|stable)\s*$/mu.exec(value)?.[1];
  // Claude Code's own winget check, for when doctor names no manager.
  const winget =
    platform === "win32" &&
    /[/\\]Microsoft[/\\]WinGet[/\\](?:Packages|Links)[/\\]/iu.test(
      executablePath ?? "",
    );
  return {
    installMethod:
      running === "native" || running === "npm-global"
        ? running
        : manager !== null && manager !== undefined
          ? // 2.1.329 names APT and DNF installs `deb` and `rpm`.
            [...CLAUDE_MANUAL_MANAGERS, "deb", "rpm"].includes(manager)
            ? "package-manager"
            : "unknown"
          : winget
            ? "package-manager"
            : running !== null && running !== undefined
              ? "unknown"
              : null,
    running: running ?? null,
    updateChannel:
      channel === "latest" || channel === "stable" ? channel : null,
    // `DISABLE_UPDATES=1` (Omarchy's pacman wrapper exports it) makes `claude
    // update` exit 0 with "Updates are disabled by your administrator" (#4537).
    // `DISABLE_AUTOUPDATER` only stops background updates, so it doesn't count.
    updatesDisabled: /^Auto-updates:.*\bDISABLE_UPDATES\b/mu.test(value ?? ""),
  };
}

// Homebrew installs can't run `claude update`, so upgrade the cask that owns the real file.
async function homebrewUpgradeCommand(
  executablePath: string | null,
  platform: NodeJS.Platform,
): Promise<ProviderInstallationCommand | null> {
  if (executablePath === null || platform === "win32") return null;
  const realPath = await fs.realpath(executablePath).catch(() => null);
  const match =
    realPath === null
      ? null
      : /^(.*)\/(Caskroom|Cellar)\/([^/]+)\//u.exec(realPath);
  if (match === null) return null;
  const [, prefix = "", kind, name = ""] = match;
  const brew = path.join(prefix, "bin", "brew");
  if (!(await fs.access(brew).then(() => true, () => false))) return null;
  const args =
    kind === "Caskroom" ? ["upgrade", "--cask", name] : ["upgrade", name];
  return { command: brew, args, displayCommand: formatCommand("brew", args) };
}

/** The update Cloudroom can run; null when only the user's package manager can. */
async function claudeUpdatePlan(
  command: string,
  doctorOutput: string | null,
  executablePath: string | null,
  platform: NodeJS.Platform = process.platform,
) {
  const doctor = claudeDoctor(doctorOutput, executablePath, platform);
  const homebrew = await homebrewUpgradeCommand(executablePath, platform);
  // Claude's own updater handles native, npm, and unknown installs. Other
  // package managers (winget, apt, dnf, apk, pacman) need the user, often with
  // sudo, as do installs whose `claude update` is turned off.
  const update =
    homebrew ??
    (doctor.installMethod === "package-manager" || doctor.updatesDisabled
      ? null
      : {
          command,
          args: ["update"],
          displayCommand: formatCommand(command, ["update"]),
        });
  // A too-old version blocks thread start exactly as before #1898: unless
  // doctor's `Running:` line named one of these managers and brew wasn't found.
  const blocksTooOld =
    homebrew !== null || !CLAUDE_MANUAL_MANAGERS.includes(doctor.running ?? "");
  return { doctor, homebrew, update, blocksTooOld };
}

/** The npm package folder while `command` is still the placeholder, else null. */
async function claudePlaceholder(command: string): Promise<string | null> {
  if (!path.isAbsolute(command)) return null;
  const real = await fs.realpath(command).catch(() => null);
  if (real === null || !real.endsWith(CLAUDE_PLACEHOLDER)) return null;
  const size = (await fs.stat(real).catch(() => null))?.size ?? 0;
  return size < CLAUDE_PLACEHOLDER_MAX_BYTES
    ? path.dirname(path.dirname(real))
    : null;
}

/** Runs the package's postinstall, as npm would have. True if still a placeholder. */
async function repairClaudePlaceholder(command: string): Promise<boolean> {
  const packageDir = await claudePlaceholder(command);
  if (packageDir === null) return false;
  // The bridge's own Node: Cloudroom's Electron when packaged.
  await execFileAsync(process.execPath, ["install.cjs"], {
    cwd: packageDir,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    timeout: CLAUDE_REPAIR_TIMEOUT_MS,
    // Every installation check runs this while the placeholder stays (#3070).
    windowsHide: true,
  }).catch(() => {});
  return (await claudePlaceholder(command)) !== null;
}

async function claudeInstallation(): Promise<{
  status: ProviderInstallationStatus;
  update: ProviderInstallationCommand | null;
}> {
  const command = claudeExecutable();
  const placeholder = await repairClaudePlaceholder(command);
  const [
    resolvedExecutable,
    versionOutput,
    tagsOutput,
    npmGlobal,
    doctorOutput,
    nativeTags,
  ] = await Promise.all([
    resolveClaudePath(command),
    commandOutput(command, ["--version"]),
    commandOutput(npmCommand(), [
      "view",
      CLAUDE_NPM_PACKAGE,
      "dist-tags",
      "--json",
    ]),
    probeNpmGlobalPackage(CLAUDE_NPM_PACKAGE),
    commandOutput(command, ["doctor"]),
    claudeNativeTags(),
  ]);
  const installed =
    !placeholder && (resolvedExecutable !== null || versionOutput !== null);
  const currentVersion = versionFrom(versionOutput);
  const { doctor, homebrew, update, blocksTooOld } = await claudeUpdatePlan(
    command,
    doctorOutput,
    resolvedExecutable,
  );
  // A cask follows its own channel: claude-code is stable, claude-code@latest is latest.
  const updateChannel =
    homebrew === null
      ? doctor.updateChannel
      : homebrew.args.at(-1)?.endsWith("@latest")
        ? "latest"
        : "stable";
  const tags =
    homebrew === null && doctor.installMethod === "native"
      ? nativeTags
      : claudeDistTags(tagsOutput);
  const latestVersion =
    updateChannel === null || tags === null ? null : tags[updateChannel];
  const definitelyNeedsUnknownChannelUpdate =
    installed &&
    currentVersion !== null &&
    tags?.stable !== null &&
    tags?.stable !== undefined &&
    compareVersions(tags.latest, currentVersion) > 0 &&
    compareVersions(tags.stable, currentVersion) > 0;
  const needsUpdate =
    installed && currentVersion !== null && latestVersion !== null
      ? compareVersions(latestVersion, currentVersion) > 0
      : definitelyNeedsUnknownChannelUpdate;
  const versionUnsupported =
    blocksTooOld &&
    currentVersion !== null &&
    compareVersions(currentVersion, CLAUDE_MINIMUM_SUPPORTED_VERSION) < 0 &&
    (latestVersion === null
      ? updateChannel !== "stable"
      : compareVersions(latestVersion, CLAUDE_MINIMUM_SUPPORTED_VERSION) >= 0);
  const actionKind = !installed
    ? "install"
    : (needsUpdate || versionUnsupported) && update !== null
      ? "update"
      : null;
  return {
    update,
    status: {
      executableName: command,
      executablePath: resolvedExecutable,
      installed,
      installSource: npmGlobalInstallSource({
        installed,
        executablePath: resolvedExecutable,
        npmBin: npmGlobal.npmBin,
      }),
      currentVersion,
      latestVersion,
      minimumSupportedVersion: CLAUDE_MINIMUM_SUPPORTED_VERSION,
      npmPackageName: CLAUDE_NPM_PACKAGE,
      npmGlobalPackageVersion: npmGlobal.npmGlobalPackageVersion,
      installAction:
        actionKind === null
          ? null
          : {
              kind: actionKind,
              label: actionKind === "install" ? "Install" : "Update",
              command:
                actionKind === "install"
                  ? claudeInstallerCommand().displayCommand
                  : (update?.displayCommand ?? ""),
            },
      needsUpdate,
      versionUnsupported,
    },
  };
}

export async function getClaudeProviderInstallationStatus(): Promise<ProviderInstallationStatus> {
  return (await claudeInstallation()).status;
}

export async function getClaudeProviderInstallationRun(
  action: "install" | "update",
): Promise<ProviderInstallationRunResult> {
  const { status, update } = await claudeInstallation();
  return buildClaudeProviderInstallationRun(status, action, update);
}

function buildClaudeProviderInstallationRun(
  status: ProviderInstallationStatus,
  action: "install" | "update",
  update: ProviderInstallationCommand | null = null,
): ProviderInstallationRunResult {
  const command = action === "install" ? claudeInstallerCommand() : update;
  if (status.installAction?.kind !== action || command === null) {
    return installationRunUnavailable("Claude Code", action, status);
  }
  return {
    available: true,
    command,
    verification: installationVerification(status, action),
  };
}

async function readKeychainCredentials(): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  const argumentSets = [
    [
      "find-generic-password",
      "-s",
      CLAUDE_KEYCHAIN_SERVICE,
      "-a",
      os.userInfo().username,
      "-w",
    ],
    ["find-generic-password", "-s", CLAUDE_KEYCHAIN_SERVICE, "-w"],
  ];
  for (const args of argumentSets) {
    try {
      const { stdout } = await execFileAsync("security", args, {
        timeout: 10_000,
      });
      if (stdout.trim()) return stdout.trim();
    } catch (error) {
      // Any other failure (locked, refused, timed out) may have shown a macOS popup, and the next lookup would show another.
      if ((error as { code?: unknown }).code !== KEYCHAIN_ITEM_NOT_FOUND) {
        return null;
      }
    }
  }
  return null;
}

/** The saved login, null when Claude Code ended it, or undefined when `raw` holds no Claude login. */
function parseCredentials(raw: string): ClaudeCredentials | null | undefined {
  const trimmed = raw.trim();
  const candidates = [trimmed];
  if (/^(?:[0-9a-f]{2})+$/iu.test(trimmed)) {
    candidates.push(Buffer.from(trimmed, "hex").toString("utf8"));
  }
  for (const candidate of candidates) {
    try {
      const value: unknown = JSON.parse(candidate);
      const parsed = claudeCredentialsSchema.safeParse(value);
      // A login Claude Code can't renew keeps its tokens as "" (2.1.318).
      if (parsed.success)
        return parsed.data.claudeAiOauth.refreshToken === ""
          ? null
          : parsed.data.claudeAiOauth;
      if (endedLoginSchema.safeParse(value).success) return null;
    } catch {}
  }
  return undefined;
}

async function readCredentials(): Promise<ClaudeCredentials | null> {
  const keychainCredentials = await readKeychainCredentials();
  // Claude Code reads its Keychain item first, so a login it ended there must not come back from an old file.
  const saved =
    keychainCredentials === null
      ? undefined
      : parseCredentials(keychainCredentials);
  if (saved !== undefined) return saved;
  try {
    return (
      parseCredentials(
        await fs.readFile(
          path.join(os.homedir(), ".claude", ".credentials.json"),
          "utf8",
        ),
      ) ?? null
    );
  } catch {
    return null;
  }
}

async function readAccount() {
  try {
    const parsed = claudeAccountSchema.safeParse(
      JSON.parse(
        await fs.readFile(path.join(os.homedir(), ".claude.json"), "utf8"),
      ),
    );
    return parsed.success ? (parsed.data.oauthAccount ?? null) : null;
  } catch {
    return null;
  }
}

async function readAccountEmail(): Promise<string | null> {
  return (await readAccount())?.emailAddress ?? null;
}

// Anthropic renamed Max 5x to Max and Max 20x to Ultra on 2026-10-30.
function planLabel(credentials: ClaudeCredentials): string | null {
  if (credentials.rateLimitTier?.endsWith("max_20x")) return "Ultra";
  if (credentials.rateLimitTier?.endsWith("max_5x")) return "Max";
  const subscription = credentials.subscriptionType;
  return subscription
    ? subscription.charAt(0).toUpperCase() + subscription.slice(1)
    : null;
}

/** Claude Code renews an expired access token itself while the refresh token lasts. Older versions store no end for it. */
function canRenew(credentials: ClaudeCredentials, now = Date.now()): boolean {
  return (
    Boolean(credentials.refreshToken) &&
    (credentials.refreshTokenExpiresAt == null ||
      now < credentials.refreshTokenExpiresAt)
  );
}

/**
 * Claude Code's own sign-in check (2.1.318): a login is expired only when Claude Code can't renew it. Claude Code
 * renews 5 minutes early, but the access token works until `expiresAt`. Cloudroom never renews or writes Claude's tokens.
 */
function loginState(
  credentials: ClaudeCredentials,
  now = Date.now(),
): "valid" | "renewable" | "expired" {
  if (credentials.expiresAt == null || now < credentials.expiresAt)
    return "valid";
  return canRenew(credentials, now) ? "renewable" : "expired";
}

function healthResult(
  command: string,
  status: "ready" | "not_installed" | "unauthenticated" | "expired" | "unknown",
  args: {
    accountEmail?: string | null;
    planLabel?: string | null;
    installedVersion?: string | null;
    statusMessage?: string | null;
  } = {},
): ProviderHealthResult {
  return {
    supported: true,
    health: {
      status,
      statusMessage: args.statusMessage ?? null,
      accountEmail: args.accountEmail ?? null,
      planLabel: args.planLabel ?? null,
      installedVersion: args.installedVersion ?? null,
      minimumSupportedVersion: null,
      canInstall: true,
      canUpdate: status !== "not_installed",
      loginCommand: claudeLoginCommand(command, args.installedVersion ?? null),
    },
  };
}

export async function getClaudeProviderHealth(): Promise<ProviderHealthResult> {
  const command = claudeExecutable();
  if ((await resolveClaudePath(command)) === null) {
    return healthResult(command, "not_installed");
  }
  const version = await readCliVersion(command);
  try {
    const [credentials, email] = await Promise.all([
      readCredentials(),
      readAccountEmail(),
    ]);
    if (!credentials) {
      return healthResult(command, "unauthenticated", {
        installedVersion: version,
      });
    }
    const known = {
      accountEmail: email,
      planLabel: planLabel(credentials),
      installedVersion: version,
    };
    return loginState(credentials) === "expired"
      ? healthResult(command, "expired", known)
      : healthResult(command, "ready", known);
  } catch (error) {
    return healthResult(command, "unknown", {
      installedVersion: version,
      statusMessage: error instanceof Error ? error.message : String(error),
    });
  }
}

const claudeUsageWindowSchema = z.object({
  utilization: z.number().nullish(),
  resets_at: z.string().nullish(),
});

const claudeScopedUsageLimitSchema = z
  .object({
    kind: z.string(),
    scope: z
      .object({
        model: z
          .object({ display_name: z.string().trim().min(1).nullish() })
          .nullish(),
        surface: z.null().optional(),
      })
      .nullish(),
    percent: z.number().nullish(),
    resets_at: z.string().nullish(),
  })
  .passthrough();

const claudeUsageResponseSchema = z
  .object({
    five_hour: claudeUsageWindowSchema.nullish(),
    seven_day: claudeUsageWindowSchema.nullish(),
    limits: z
      .array(claudeScopedUsageLimitSchema.nullable().catch(null))
      .nullish()
      .catch([]),
    extra_usage: z
      .object({
        is_enabled: z.boolean().nullish(),
        monthly_limit: z.number().nullish(),
        used_credits: z.number().nullish(),
        currency: z.string().length(3).nullish(),
      })
      .nullish()
      .catch(null),
  })
  .passthrough();

function usageCredits(
  usage: z.infer<typeof claudeUsageResponseSchema>,
): { detail: string | null } | null {
  const extra = usage.extra_usage;
  const limited = [
    usage.five_hour?.utilization,
    usage.seven_day?.utilization,
    ...(usage.limits ?? []).map((limit) => limit?.percent),
  ].some((used) => used != null && used >= 100);
  if (!extra?.is_enabled || !limited) return null;
  const money = (cents: number) =>
    extra.currency
      ? new Intl.NumberFormat("en-US", {
          style: "currency",
          currency: extra.currency,
        }).format(cents / 100)
      : (cents / 100).toFixed(2);
  if (extra.used_credits == null) return { detail: null };
  return {
    detail:
      extra.monthly_limit == null
        ? `${money(extra.used_credits)} spent`
        : `${money(extra.used_credits)} / ${money(extra.monthly_limit)}`,
  };
}

function resetIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function usageWindow(
  value: z.infer<typeof claudeUsageWindowSchema> | null | undefined,
  label: string,
  kind: "five-hour" | "weekly",
): ProviderUsageWindow | null {
  if (!value || value.utilization == null) return null;
  return {
    label,
    kind,
    usedPercent: clampPercent(value.utilization),
    resetsAt: resetIso(value.resets_at),
  };
}

function scopedWindows(
  limits:
    | (z.infer<typeof claudeScopedUsageLimitSchema> | null)[]
    | null
    | undefined,
): ProviderUsageWindow[] {
  const windows: ProviderUsageWindow[] = [];
  const seen = new Set<string>();
  for (const limit of limits ?? []) {
    const label = limit?.scope?.model?.display_name;
    if (
      limit == null ||
      limit.kind !== "weekly_scoped" ||
      label == null ||
      limit.percent == null ||
      seen.has(label.toLowerCase())
    ) {
      continue;
    }
    seen.add(label.toLowerCase());
    windows.push({
      kind: "weekly",
      model: label.toLowerCase(),
      label,
      usedPercent: clampPercent(limit.percent),
      resetsAt: resetIso(limit.resets_at),
    });
  }
  return windows;
}

function normalizeUsage(
  raw: unknown,
  credentials: ClaudeCredentials,
  email: string | null,
): ProviderUsage {
  const parsed = claudeUsageResponseSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      status: "error",
      message: "Claude usage response was malformed.",
      planLabel: planLabel(credentials),
      accountEmail: email,
    };
  }
  const windows = [
    usageWindow(parsed.data.five_hour, "Current session", "five-hour"),
    usageWindow(parsed.data.seven_day, "Weekly limit", "weekly"),
    ...scopedWindows(parsed.data.limits),
  ].filter((window): window is ProviderUsageWindow => window !== null);
  return {
    status: "ok",
    accountEmail: email,
    planLabel: planLabel(credentials),
    credits: usageCredits(parsed.data),
    plan: credentials.subscriptionType
      ? {
          id: credentials.subscriptionType.toLowerCase(),
          multiplier:
            Number(credentials.rateLimitTier?.match(/max_(\d+)x/u)?.[1]) ||
            null,
        }
      : null,
    windows,
  };
}

export async function getClaudeProviderUsage(): Promise<ProviderUsageResult> {
  const command = claudeExecutable();
  const resolvedCommand = await resolveClaudePath(command);
  if (resolvedCommand === null) {
    return { supported: true, usage: { status: "not_installed" } };
  }
  const [credentials, account] = await Promise.all([
    readCredentials(),
    readAccount(),
  ]);
  const email = account?.emailAddress ?? null;
  if (!credentials) {
    return { supported: true, usage: { status: "unauthenticated" } };
  }
  const expired: ProviderUsageResult = {
    supported: true,
    usage: { status: "expired" },
  };
  const login = loginState(credentials);
  if (login === "expired") return expired;
  const known = { planLabel: planLabel(credentials), accountEmail: email };
  // Until Claude Code renews it, the saved access token gets 401.
  const renewing: ProviderUsageResult = {
    supported: true,
    usage: { status: "error", message: CLAUDE_RENEWS_MESSAGE, ...known },
  };
  if (login === "renewable") return renewing;
  // /api/oauth/usage needs `user:profile`, which long-lived setup tokens lack. No saved scopes reads usage as before.
  if (credentials.scopes && !credentials.scopes.includes("user:profile"))
    return {
      supported: true,
      usage: {
        status: "error",
        message: CLAUDE_NO_USAGE_SCOPE_MESSAGE,
        ...known,
      },
    };
  const throttled: ProviderUsageResult = {
    supported: true,
    usage: { status: "error", message: CLAUDE_THROTTLED_MESSAGE, ...known },
  };
  const tokenHash = hashToken(credentials.accessToken);
  const currentThrottle = await readUsageThrottle(tokenHash);
  if (currentThrottle !== null && Date.now() < currentThrottle.until) {
    return throttled;
  }
  try {
    const userAgent = await claudeUserAgent(resolvedCommand);
    const response = await fetchWithProxyFallback((init) =>
      fetch(CLAUDE_USAGE_URL, {
        ...init,
        headers: {
          Authorization: `Bearer ${credentials.accessToken}`,
          Accept: "application/json",
          "Content-Type": "application/json",
          "anthropic-beta": "oauth-2025-04-20",
          "User-Agent": userAgent,
        },
        signal: AbortSignal.timeout(USAGE_FETCH_TIMEOUT_MS),
      }),
    );
    // Claude Code answers a 401 by renewing, so only a login it can't renew is expired.
    if (response.status === 401)
      return canRenew(credentials) ? renewing : expired;
    if (response.status === 429) {
      const streak = (currentThrottle?.streak ?? 0) + 1;
      const retryAfterMs =
        parseRetryAfterMs(response.headers?.get?.("retry-after")) ??
        Math.min(
          USAGE_THROTTLE_BASE_MS * 2 ** (streak - 1),
          USAGE_THROTTLE_MAX_MS,
        );
      await writeUsageThrottle({
        tokenHash,
        until: Date.now() + retryAfterMs,
        streak,
      });
      return throttled;
    }
    if (!response.ok) {
      return {
        supported: true,
        usage: {
          status: "error",
          message: `Claude usage request failed (HTTP ${response.status}).`,
          ...known,
        },
      };
    }
    if (currentThrottle !== null) {
      await clearUsageThrottle(tokenHash);
    }
    return {
      supported: true,
      usage: {
        ...normalizeUsage(await response.json(), credentials, email),
        accountKey: account?.accountUuid
          ? `anthropic:account:${account.accountUuid}`
          : null,
      },
    };
  } catch (error) {
    return {
      supported: true,
      usage: {
        status: "error",
        message: error instanceof Error ? error.message : String(error),
        ...known,
      },
    };
  }
}

export const __testing = {
  buildProviderInstallationRun: buildClaudeProviderInstallationRun,
  claudeInstallation,
  claudeUpdatePlan,
  normalizeUsage,
  resetUsageThrottle: (_clearDisk = true) => {
    cachedUserAgent = null;
  },
};
