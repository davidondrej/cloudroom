import { type ChildProcess, execFile, spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  compare as semverCompare,
  valid as semverValid,
} from "@cloudroom/domain/semver";
import {
  execPortableFile,
  killProcessGroup,
  windowsExecutableExtensions,
} from "@cloudroom/process-utils";
import { z } from "zod";
import type {
  ProviderInstallationCommand,
  ProviderInstallationSource,
  ProviderInstallationStatus,
  ProviderInstallationVerification,
} from "../provider-maintenance.js";

export { findCliExecutable } from "@cloudroom/process-utils";

const execFileAsync = promisify(execFile);

const VERSION_PROBE_MS = 5_000;
const COMMAND_PROBE_MS = 15_000;
const KILL_ESCALATION_MS = 1_000;
const OUTPUT_BYTE_LIMIT = 1024 * 1024;
const UNQUOTED_SHELL_WORD = /^[A-Za-z0-9_./:@+-]+$/u;
const SEMVER_SUBSTRING_RE = /\bv?(\d+\.\d+\.\d+[0-9A-Za-z.+-]*)/u;
const LEADING_ZERO_TRIPLET_RE = /^(\d+)\.0*(\d+)\.0*(\d+)/u;

const npmGlobalListSchema = z.object({
  dependencies: z
    .record(z.string(), z.object({ version: z.string().min(1) }))
    .default({}),
});

export function selectResolvedExecutable(args: {
  candidates: readonly string[];
  platform: NodeJS.Platform;
  pathExt: string | undefined;
}): string | null {
  const trimmed: string[] = [];
  for (const raw of args.candidates) {
    const clean = raw.trim();
    if (clean) trimmed.push(clean);
  }
  if (args.platform !== "win32") return trimmed[0] ?? null;

  const validExts = new Set(
    windowsExecutableExtensions({ PATHEXT: args.pathExt }),
  );
  return (
    trimmed.find((candidate) =>
      validExts.has(path.win32.extname(candidate).toLowerCase()),
    ) ?? null
  );
}

export async function resolveExecutablePath(
  command: string,
): Promise<string | null> {
  if (path.isAbsolute(command)) {
    return access(command, fsConstants.X_OK).then(
      () => command,
      () => null,
    );
  }

  try {
    const tool = process.platform === "win32" ? "where" : "which";
    const { stdout } = await execFileAsync(tool, [command], {
      timeout: VERSION_PROBE_MS,
      windowsHide: true,
    });
    return selectResolvedExecutable({
      candidates: stdout.split(/\r?\n/u),
      platform: process.platform,
      pathExt: process.env.PATHEXT,
    });
  } catch {
    return null;
  }
}

// Detached Unix probes run in their own process group, so stopping the bridge's
// process group misses them; track every live probe group and SIGKILL it when
// this process exits or receives a termination signal.
class ProcessGroupRegistry {
  readonly #groups = new Set<ChildProcess>();
  #armed = false;

  track(child: ChildProcess): () => void {
    this.#armOnce();
    this.#groups.add(child);
    return () => {
      this.#groups.delete(child);
    };
  }

  #terminateAll = (): void => {
    for (const child of this.#groups) {
      killProcessGroup({ child, signal: "SIGKILL" });
    }
  };

  #armOnce(): void {
    if (this.#armed) return;
    this.#armed = true;
    process.once("exit", this.#terminateAll);
    for (const sig of ["SIGTERM", "SIGINT"] as const) {
      const onSignal = (): void => {
        this.#terminateAll();
        // Preserve default termination when no other listener is handling the signal.
        if (process.listenerCount(sig) === 1) {
          process.removeListener(sig, onSignal);
          process.kill(process.pid, sig);
        }
      };
      process.prependListener(sig, onSignal);
    }
  }
}

const activeProbeGroups = new ProcessGroupRegistry();

/** Tracks a detached Unix child process group so it is terminated if this process exits first. */
export function endGroupWithProcess(child: ChildProcess): () => void {
  return activeProbeGroups.track(child);
}

function attachOutputToError(err: unknown, output: string): Error {
  const target = err instanceof Error ? err : new Error(String(err));
  return Object.assign(target, { output });
}

async function execWindowsProbe(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  // Node's execFile cannot execute npm `.cmd` shims directly on Windows;
  // execPortableFile also handles killing the entire spawned process tree.
  try {
    const res = await execPortableFile(command, args, { timeoutMs });
    return `${res.stdout}\n${res.stderr}`;
  } catch (caught) {
    // Preserve stdout+stderr on non-zero exit (matching Unix) so broken installs
    // still surface their diagnostic text (#1232).
    if (caught && typeof caught === "object") {
      const stdout = Reflect.get(caught, "stdout");
      const stderr = Reflect.get(caught, "stderr");
      if (typeof stdout === "string" && typeof stderr === "string") {
        throw attachOutputToError(caught, `${stdout}\n${stderr}`);
      }
    }
    throw caught;
  }
}

/**
 * Runs a bounded Unix CLI probe inside its own detached process group.
 * Plain `execFile` timeouts only terminate the direct child and can orphan
 * descendants such as an update's `git fetch`.
 */
function execUnixProbe(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const untrack = activeProbeGroups.track(child);

    const stdoutParts: string[] = [];
    const stderrParts: string[] = [];
    let bytesCollected = 0;
    let settled = false;
    let escalatingTimeout = false;

    const abortNow = (reason: string): void => {
      if (settled) return;
      settled = true;
      // Reject immediately without waiting for EOF: a grandchild in its own
      // session may keep stdout/stderr file descriptors open indefinitely.
      child.stdout.destroy();
      child.stderr.destroy();
      rejectPromise(new Error(`${command} ${reason}`));
    };

    const timer = setTimeout(() => {
      escalatingTimeout = true;
      killProcessGroup({ child, signal: "SIGTERM" });
      // Keep the group tracked until SIGKILL escalation completes, even if the
      // direct child exits first, because descendants may ignore SIGTERM.
      setTimeout(() => {
        killProcessGroup({ child, signal: "SIGKILL" });
        untrack();
      }, KILL_ESCALATION_MS);
      abortNow(`timed out after ${timeoutMs} ms`);
    }, timeoutMs);

    const appendStream = (bucket: string[], text: string): void => {
      bucket.push(text);
      bytesCollected += Buffer.byteLength(text);
      if (bytesCollected > OUTPUT_BYTE_LIMIT) {
        clearTimeout(timer);
        killProcessGroup({ child, signal: "SIGKILL" });
        abortNow("printed too much output");
      }
    };

    child.stdout
      .setEncoding("utf8")
      .on("data", (chunk: string) => appendStream(stdoutParts, chunk));
    child.stderr
      .setEncoding("utf8")
      .on("data", (chunk: string) => appendStream(stderrParts, chunk));

    child.once("error", (err) => {
      clearTimeout(timer);
      if (!escalatingTimeout) untrack();
      if (!settled) {
        settled = true;
        rejectPromise(err);
      }
    });

    child.once("close", (exitCode) => {
      // Leave timed-out groups tracked until the SIGKILL timer fires.
      if (!escalatingTimeout) untrack();
      clearTimeout(timer);
      if (settled) return;
      settled = true;

      const combined = `${stdoutParts.join("")}\n${stderrParts.join("")}`;
      if (exitCode === 0) {
        resolvePromise(combined);
      } else {
        rejectPromise(
          attachOutputToError(
            new Error(`${command} exited with code ${String(exitCode)}`),
            combined,
          ),
        );
      }
    });
  });
}

function runBoundedProbe(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  return process.platform === "win32"
    ? execWindowsProbe(command, args, timeoutMs)
    : execUnixProbe(command, args, timeoutMs);
}

export async function commandOutput(
  command: string,
  args: readonly string[],
): Promise<string | null> {
  try {
    return (await runBoundedProbe(command, args, COMMAND_PROBE_MS)).trim();
  } catch {
    return null;
  }
}

export function versionFrom(value: string | null): string | null {
  if (!value) return null;
  const hit = SEMVER_SUBSTRING_RE.exec(value);
  if (!hit?.[1]) return null;
  // Date-style releases (e.g. Cursor's 2026.11.05) carry leading zeros that
  // semver rejects unless normalized away first.
  const candidate = hit[1].replace(LEADING_ZERO_TRIPLET_RE, "$1.$2.$3");
  return semverValid(candidate) ? candidate : null;
}

/** Runs `command --version` and returns combined output on non-zero exit (null on timeout). */
export async function probeCliVersion(
  command: string,
): Promise<{ version: string | null; failedOutput: string | null }> {
  try {
    const out = await runBoundedProbe(command, ["--version"], VERSION_PROBE_MS);
    return { version: versionFrom(out), failedOutput: null };
  } catch (caught) {
    const output =
      caught && typeof caught === "object"
        ? Reflect.get(caught, "output")
        : undefined;
    return {
      version: null,
      failedOutput: typeof output === "string" ? output : null,
    };
  }
}

export async function readCliVersion(command: string): Promise<string | null> {
  return (await probeCliVersion(command)).version;
}

export function compareVersions(left: string, right: string): number {
  return semverCompare(left, right);
}

export function npmCommand(): string {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}

function quoteShellArg(arg: string): string {
  return UNQUOTED_SHELL_WORD.test(arg)
    ? arg
    : `'${arg.replace(/'/gu, "'\\''")}'`;
}

export function formatCommand(
  command: string,
  args: readonly string[],
): string {
  return [command, ...args].map(quoteShellArg).join(" ");
}

/** curl flags for an installer download: https only, redirects too, so nothing on the path can swap the script (#6175). */
export const CURL_HTTPS_ONLY = "--proto '=https' --proto-redir '=https'";

/**
 * Turns TLS 1.2 on for this PowerShell session: older Windows PowerShell leaves it off (#6175). Constrained Language
 * (company PCs) blocks it, and the install goes on as before.
 */
export const POWERSHELL_TLS12 =
  "try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { };";

export function npmGlobalInstallCommand(
  npmPackage: string,
): ProviderInstallationCommand {
  const command = npmCommand();
  const args = ["install", "-g", `${npmPackage}@latest`];
  return { command, args, displayCommand: formatCommand(command, args) };
}

export async function npmLatestVersion(
  npmPackage: string,
): Promise<string | null> {
  return versionFrom(
    await commandOutput(npmCommand(), ["view", npmPackage, "version"]),
  );
}

export interface NpmGlobalPackageProbe {
  npmBin: string | null;
  npmGlobalPackageVersion: string | null;
}

function readNpmListVersion(
  rawJson: string | null,
  pkgName: string,
): string | null {
  if (!rawJson) return null;
  try {
    const check = npmGlobalListSchema.safeParse(JSON.parse(rawJson));
    return check.success
      ? (check.data.dependencies[pkgName]?.version ?? null)
      : null;
  } catch {
    return null;
  }
}

export async function probeNpmGlobalPackage(
  npmPackage: string,
): Promise<NpmGlobalPackageProbe> {
  const cli = npmCommand();
  const [prefixOutput, listOutput] = await Promise.all([
    commandOutput(cli, ["prefix", "-g"]),
    commandOutput(cli, ["list", "-g", npmPackage, "--depth=0", "--json"]),
  ]);
  const prefixLine =
    prefixOutput
      ?.split(/\r?\n/u)
      .map((line) => line.trim())
      .find(Boolean) ?? null;

  return {
    npmBin:
      prefixLine === null
        ? null
        : process.platform === "win32"
          ? prefixLine
          : path.join(prefixLine, "bin"),
    npmGlobalPackageVersion: readNpmListVersion(listOutput, npmPackage),
  };
}

export function npmGlobalInstallSource(args: {
  installed: boolean;
  executablePath: string | null;
  npmBin: string | null;
}): ProviderInstallationSource {
  if (!args.installed) return "notInstalled";
  if (args.executablePath === null || args.npmBin === null) return "external";
  const rel = path.relative(
    path.resolve(args.npmBin),
    path.resolve(args.executablePath),
  );
  const insideNpmBin =
    rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  return insideNpmBin ? "npmGlobal" : "external";
}

export function installationVerification(
  status: Pick<ProviderInstallationStatus, "currentVersion" | "latestVersion">,
  action: "install" | "update",
): ProviderInstallationVerification {
  if (action === "install") return { kind: "installed" };
  return status.latestVersion !== null
    ? { kind: "version_at_least", version: status.latestVersion }
    : {
        kind: "version_changed",
        previousVersion: status.currentVersion ?? "unknown",
      };
}

/** Rejects an install or update action no longer offered by the host, explaining current state. */
export function installationRunUnavailable(
  name: string,
  action: "install" | "update",
  status: Pick<
    ProviderInstallationStatus,
    "installed" | "currentVersion" | "installAction"
  >,
): { available: false; message: string } {
  const installedSummary = !status.installed
    ? `${name} is not installed`
    : status.currentVersion === null
      ? `${name} is installed (version unknown)`
      : `${name} ${status.currentVersion} is installed`;

  const nextHint =
    status.installAction !== null && status.installAction.kind !== action
      ? `Run ${status.installAction.kind} instead.`
      : "Cloudroom has no install or update to run.";

  return {
    available: false,
    message: `${name} ${action} is not available on this host: ${installedSummary}. ${nextHint}`,
  };
}

export function downloadedInstallerCommand(
  url: string,
  options: { platform?: NodeJS.Platform; powershellUrl?: string } = {},
): ProviderInstallationCommand {
  const osPlatform = options.platform ?? process.platform;
  if (osPlatform === "win32" && options.powershellUrl !== undefined) {
    // Progress bars flood the install pty and slow the download into a timeout (#6194).
    const commandText = `${POWERSHELL_TLS12} $ProgressPreference = 'SilentlyContinue'; irm ${options.powershellUrl} | iex`;
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        commandText,
      ],
      displayCommand: commandText,
    };
  }

  const shellCommand = [
    'tmp=$(mktemp "${TMPDIR:-/tmp}/provider-installation.XXXXXX")',
    "trap 'rm -f \"$tmp\"' EXIT",
    `curl -fsSL ${CURL_HTTPS_ONLY} ${url} -o "$tmp"`,
    'bash "$tmp"',
  ].join(" && ");
  return {
    command: "sh",
    args: ["-c", shellCommand],
    displayCommand: shellCommand,
  };
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}
