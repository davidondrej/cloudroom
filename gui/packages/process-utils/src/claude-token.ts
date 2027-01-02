import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureDataTempDir } from "./plugin-process-paths.js";

const TOKEN = /(sk-ant-oat[A-Za-z0-9_-]{20,})[^A-Za-z0-9_-]/;
const MAX_CURSOR_COORDINATE = 1_000;

export const NO_TERMINAL = "Claude sign-in needs the `script` command, which this computer doesn't have. Install it (on Fedora: `sudo dnf install util-linux-script`) and try again, or use an API key.";

export interface SpawnInTerminalOptions {
  platform?: NodeJS.Platform;
  scriptPath?: string;
  pythonPath?: string;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Starts `command` in a terminal, which Claude's sign-in needs; `stdout` carries the screen, and `stdin` stays open so
 * `script` never sees EOF early and callers can feed a pasted sign-in code if needed.
 * macOS `/usr/bin/script` rejects Node's Unix socket stdin (`Operation not supported on socket`), so non-Linux Unix
 * pipes `stdin` through `cat` (giving `script` a real FIFO pipe) and ends `cat` with `kill 0` on exit.
 * Linux `script` and Python's `pty` module accept the socket directly via `exec`, adding no wrapper shells.
 */
export function spawnInTerminal(
  command: string,
  env: NodeJS.ProcessEnv,
  options: SpawnInTerminalOptions = {},
) {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return null;
  const scriptPath = options.scriptPath ?? "/usr/bin/script";
  const pythonPath = options.pythonPath ?? "/usr/bin/python3";
  const tty =
    platform !== "linux"
      ? existsSync(scriptPath)
        ? `${shellQuote(scriptPath)} -q /dev/null /bin/sh -c ${shellQuote(command)}`
        : null
      : existsSync(scriptPath)
        ? `${shellQuote(scriptPath)} -q -c ${shellQuote(command)} /dev/null`
        : existsSync(pythonPath)
          ? `${shellQuote(pythonPath)} -c 'import pty,sys; pty.spawn(sys.argv[1:])' /bin/sh -c ${shellQuote(command)}`
          : null;
  if (tty === null) return null;
  const shellCommand =
    platform !== "linux"
      ? `${existsSync("/bin/cat") ? "/bin/cat" : "cat"} | { ${tty}; kill 0; }`
      : `exec ${tty}`;
  const child = spawn("/bin/sh", ["-c", shellCommand], {
    env: { ...env, SHELL: "/bin/sh" },
    stdio: ["pipe", "pipe", "ignore"],
    detached: true,
  });
  child.stdin?.on("error", () => {});
  return child;
}

/** Rebuilds the terminal screen from raw `script` output, applying cursor moves and line clears. `conpty`: Windows'
 *  ConPTY also repaints with absolute cursor moves. */
export function screenText(output: string, conpty = false): string {
  const rows: string[][] = [];
  let row = 0, col = 0;
  for (const [, params = "", command, char] of output.matchAll(/\x1b\[([0-9;?<>=]*)([A-Za-z@`])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()*+]?[^\[\]]|([^])/gu)) {
    const n = Math.min(Number(params) || 1, MAX_CURSOR_COORDINATE);
    if (command === "G") col = n - 1;
    else if (command === "C") col = Math.max(col, Math.min(col + n, MAX_CURSOR_COORDINATE));
    else if (command === "D") col = Math.max(0, col - n);
    else if (command === "A") row = Math.max(0, row - n);
    else if (command === "B") row = Math.max(row, Math.min(row + n, MAX_CURSOR_COORDINATE));
    else if (conpty && command === "H") [row, col] = [0, 1].map(index => Math.min(Number(params.split(";")[index]) || 1, MAX_CURSOR_COORDINATE) - 1) as [number, number];
    else if (command === "K") rows[row] = params === "2" ? [] : (rows[row] ?? []).slice(0, col);
    else if (char === "\r") col = 0;
    else if (char === "\n") row++;
    else if (char && char >= " ") (rows[row] ??= [])[col++] = char;
  }
  return Array.from(rows, line => Array.from(line ?? [], cell => cell ?? " ").join("")).join("\n");
}

/**
 * The one-year token in `claude setup-token` output, or undefined.
 * Claude Code (2.1.220 and later) skips characters already on screen, so the token is only whole on the rebuilt screen.
 */
export const readClaudeToken = (output: string, conpty = false): string | undefined =>
  (screenText(output, conpty).match(TOKEN) ?? output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").match(TOKEN))?.[1];

export type ClaudeExitCode = "cli_outdated" | "cli_broken" | "cli_exited_early";
export interface ClaudeExitDiagnosis {
  code: ClaudeExitCode;
  message: string;
  /** Scrubbed last error line from Claude Code's output (capped at 200 chars), or null when none. */
  detail: string | null;
}

const SIGN_IN_FALLBACK = "Claude sign-in did not finish. Try again.";
const OUTDATED_CLI =
  /unknown (?:command|option)\b.*(?:['"`]?auth['"`]?|--claudeai)|unrecognized (?:subcommand|option)\b.*(?:auth|--claudeai)/i;
const BROKEN_CLI =
  /env:\s*node:\s*No such file|bad interpreter|ENOEXEC|Exec format error|cannot execute binary|command not found|\d+: \S+: not found|No such file or directory|SyntaxError|ReferenceError|TypeError|Cannot find module|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|dyld\[|Library not loaded|Killed:\s*9|Segmentation fault/i;

function scrubDetailLine(line: string): string {
  const scrubbed = line
    .replace(/\b(Bearer|Basic)\s+\S+/gi, "$1 ***")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "sk-***")
    .replace(/\b(?:ey[A-Za-z0-9_-]{10,}\.){2}[A-Za-z0-9_-]+/g, "jwt-***")
    .replace(/(https?:\/\/[^\s?#]+)[?#]\S*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return scrubbed.length > 200 ? `${scrubbed.slice(0, 199)}…` : scrubbed;
}

function extractOutputLines(output: string, conpty = false): string[] {
  return screenText(output, conpty)
    .split("\n")
    .map((line) => line.replace(/[✢✳✶✻✽·]/g, "").trim())
    .filter((line) => line.length > 0 && !/^[\s─━═╭╮╰╯│┃┌┐└┘├┤┬┴┼-]+$/.test(line));
}

/**
 * Scrubbed tail of Claude Code's output (up to 3 non-empty lines, capped at 300 chars) for timeout diagnostics,
 * or null when Claude printed nothing useful.
 */
export function summarizeClaudeOutput(output: string, conpty = false): string | null {
  const lines = extractOutputLines(output, conpty)
    .slice(-3)
    .map(scrubDetailLine)
    .filter(Boolean);
  if (lines.length === 0) return null;
  const joined = lines.join(" | ");
  return joined.length > 300 ? `${joined.slice(0, 299)}…` : joined;
}

/**
 * Classifies an unexpected exit of `claude auth login` or `claude setup-token` from its terminal output alone
 * (macOS/Linux `spawnInTerminal` ends the shell with SIGTERM via `kill 0`, so exit codes aren't reliable).
 */
export function diagnoseClaudeExit(output: string, conpty = false): ClaudeExitDiagnosis {
  const lines = extractOutputLines(output, conpty);
  // Skip stack frames and Node's `Node.js vX.Y.Z` footer so the detail is the real error line.
  const nonFrame = [...lines].reverse().find((line) => !/^at\s+\S|^Node\.js v\d/.test(line));
  const rawDetail = nonFrame ?? lines.at(-1) ?? null;
  const detail = rawDetail ? scrubDetailLine(rawDetail) || null : null;
  const joined = lines.join("\n");

  if (OUTDATED_CLI.test(joined)) {
    return {
      code: "cli_outdated",
      message: "Your Claude Code CLI is outdated. Run claude update (or reinstall Claude Code), then try again.",
      detail,
    };
  }
  if (BROKEN_CLI.test(joined)) {
    const clean = detail?.replace(/\.+$/, "");
    return {
      code: "cli_broken",
      message: clean
        ? `Claude Code failed to start: ${clean}. Reinstall Claude Code, then try again.`
        : "Claude Code failed to start. Reinstall Claude Code, then try again.",
      detail,
    };
  }
  return {
    code: "cli_exited_early",
    message: detail ? `Claude sign-in failed: ${detail}` : SIGN_IN_FALLBACK,
    detail,
  };
}

/**
 * Claude's sign-in opener (`BROWSER`), which saves the link to `open.url` beside it, in a fresh folder in the data
 * folder (`ensureDataTempDir`). Claude runs it outside any sandbox, so it never goes in the OS temp folder.
 */
export function createBrowserOpener(dataDir: string, windows = process.platform === "win32"): { dir: string; browser: string } {
  const dir = mkdtempSync(join(ensureDataTempDir(dataDir), "cloudroom-claude-"));
  const browser = join(dir, windows ? "open.cmd" : "open");
  writeFileSync(browser, windows
    ? '@echo off\r\nsetlocal EnableDelayedExpansion\r\n>"%~dp0open.url" echo(!cmdcmdline!\r\n'
    : "#!/bin/sh\nprintf '%s' \"$1\" > \"$0.url\"\n", { mode: 0o700 });
  return { dir, browser };
}

export function readOpenedUrl(dir: string): string | null {
  try { return openerUrl(readFileSync(join(dir, "open.url"), "utf8")); } catch { return null; }
}

export const openerUrl = (saved: string): string | null => saved.replace(/\^/g, "").match(/https:\/\/[^\s"\\]+/)?.[0] ?? null;

/** How long the Windows installer may keep downloading. A dead connection fails within a few minutes on its own. */
const WINDOWS_DOWNLOAD_MINUTES = 30;
const WINDOWS_INSTALLER_URL = "https://claude.ai/install.ps1";
const WINDOWS_ERROR_PREFIX = "Cloudroom install error: ";

/**
 * Runs Anthropic's install.ps1 as is, with six fixes around it:
 * - The real error is printed on one line (`windowsInstallError`). PowerShell's own report ends in `+ FullyQualifiedErrorId : …`.
 * - Its one big download (over 300 MB) goes through Windows' own curl, which resumes after a drop and on the next try.
 *   curl skips the Windows proxy settings, so PowerShell downloads when curl can't connect at all.
 * - An install still running from before an app restart finishes first, so two never write the same file.
 * - Its own modules load first. Started from PowerShell 7, it found 7's instead and lost Get-FileHash after the download.
 * - A web page (Claude isn't offered in every country) is never run as a script.
 * - TLS 1.2 is on, and curl downloads over https only, redirects too (#6175). A redirect curl refused (exit 1) fails the
 *   install instead of falling back: Windows PowerShell 5.1 would follow it to http.
 * No double quotes in here: this is one `-Command` argument. Company PCs can limit PowerShell to Constrained Language,
 * which blocks .NET calls: only the UTF-8 output, TLS 1.2 and the lock use them, and all three are skipped there.
 */
const WINDOWS_INSTALL = `
$env:PSModulePath = (Join-Path $PSHOME 'Modules') + ';' + $env:PSModulePath
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
$lock = $null
$locked = $false
try {
  $lock = New-Object Threading.Mutex($false, 'Local\\CloudroomClaudeInstall') -ErrorAction Stop
  try { $locked = $lock.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $locked = $true }
  if (-not $locked) {
    try { $null = $lock.WaitOne() } catch [System.Threading.AbandonedMutexException] { }
    $locked = $true
    if (Test-Path (Join-Path $env:USERPROFILE '.local\\bin\\claude.exe')) {
      try { $lock.ReleaseMutex() } catch { }
      exit 0
    }
  }
} catch { }
function Get-DownloadedBytes($File) { if (Test-Path -PathType Leaf $File) { (Get-Item $File).Length } else { 0 } }
function Invoke-WebRequest($Uri, $OutFile, $ErrorAction) {
  $curl = Join-Path $env:SystemRoot 'System32\\curl.exe'
  Get-ChildItem (Split-Path $OutFile) -Filter 'claude-*.exe' | Where-Object { $_.FullName -ne $OutFile } | Remove-Item -Force -ErrorAction SilentlyContinue
  $end = (Get-Date).AddMinutes(${WINDOWS_DOWNLOAD_MINUTES})
  $stuck = 0
  while (Test-Path $curl) {
    $left = [int]($end - (Get-Date)).TotalSeconds
    if ($left -lt 1) { throw 'the download took longer than ${WINDOWS_DOWNLOAD_MINUTES} minutes' }
    & $curl -sIL --proto '=https' --proto-redir '=https' --connect-timeout 20 --max-time 30 $Uri | Where-Object { $_ -match '^content-length' } | Out-Host
    $before = Get-DownloadedBytes $OutFile
    & $curl -fsSL --proto '=https' --proto-redir '=https' -C - --connect-timeout 20 --speed-limit 1024 --speed-time 45 --max-time $left -o $OutFile $Uri
    $code = $LASTEXITCODE
    if ($code -eq 0) { return }
    if ($code -eq 1) { throw 'the download left https, so curl refused it (curl 1)' }
    if ($code -eq 23) {
      Remove-Item -Force $OutFile -ErrorAction SilentlyContinue
      throw 'the file could not be saved (curl 23)'
    }
    $after = Get-DownloadedBytes $OutFile
    if ($after -eq 0) { break }
    if ($after -gt $before) { $stuck = 0 } else { $stuck++ }
    if ($code -eq 22) { Remove-Item -Force $OutFile }
    if ($stuck -ge 3) { throw ('the connection keeps dropping (curl ' + $code + ')') }
    Start-Sleep -Seconds 3
  }
  Microsoft.PowerShell.Utility\\Invoke-WebRequest -Uri $Uri -OutFile $OutFile -UseBasicParsing -ErrorAction Stop
}
try {
  $installer = Invoke-RestMethod ${WINDOWS_INSTALLER_URL}
  if ($installer -isnot [string] -or $installer.TrimStart().StartsWith('<')) { throw 'got a web page instead of the installer' }
  Invoke-Expression $installer
} catch {
  $reason = ($_.Exception.Message -replace '\\s+', ' ').Trim()
  if ($reason -match 'Checksum') { Remove-Item (Join-Path $env:USERPROFILE '.claude\\downloads\\claude-*.exe') -Force -ErrorAction SilentlyContinue }
  Write-Output ('${WINDOWS_ERROR_PREFIX}' + $reason)
  exit 1
} finally {
  if ($locked -and $lock) { try { $lock.ReleaseMutex() } catch { } }
}
`.trim();

/** Why the Windows installer failed, from its output, or null when it never said. `claude install` prints its own reason after a ✘. */
export function windowsInstallError(output: string): string | null {
  const reason = output.split(WINDOWS_ERROR_PREFIX)[1]?.split(/\r?\n/)[0]?.trim();
  if (!reason) return null;
  const detail = /^Installation failed/.test(reason) ? output.match(/Couldn't install Claude Code\s+(\S[^\r\n]*)/)?.[1] : undefined;
  return detail ? `${reason}: ${detail}` : reason;
}

/** The size of the download in bytes, from the installer's output so far, or null before it is known. */
export const windowsInstallSize = (output: string): number | null => Number([...output.matchAll(/^content-length:\s*(\d+)/gim)].at(-1)?.[1]) || null;

/** Anthropic's official Claude Code installer for this OS. It needs no terminal and puts `claude` in ~/.local/bin. */
export function claudeInstallerCommand(platform: NodeJS.Platform = process.platform): { command: string; args: string[]; display: string; timeoutMs: number } {
  if (platform === "win32") {
    const display = `irm ${WINDOWS_INSTALLER_URL} | iex`;
    return {
      command: `${process.env.SystemRoot ?? "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_INSTALL],
      display,
      timeoutMs: (WINDOWS_DOWNLOAD_MINUTES + 5) * 60_000,
    };
  }
  const display = "curl -fsSL --proto '=https' --proto-redir '=https' https://claude.ai/install.sh | bash";
  return { command: "/bin/bash", args: ["-c", display], display, timeoutMs: 10 * 60_000 };
}
