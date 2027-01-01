import { COMPUTER } from "@cloudroom/domain";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, readdirSync, readFileSync, rmSync, statfsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { execPortableFile, findCliExecutable } from "@cloudroom/process-utils";
import { claudeInstallerCommand, createBrowserOpener, NO_TERMINAL, readClaudeToken, screenText, spawnInTerminal, windowsInstallError, windowsInstallSize } from "@cloudroom/process-utils/claude-token";
import type { HostDaemonOnlineRpcResult } from "@cloudroom/host-daemon-contract";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { callHostOnlineRpc } from "../hosts/online-rpc.js";
import { resolvePrimaryHostId } from "../hosts/primary-host.js";
import { cliPlace, reportAgentConnect, reportCliInstall, scrub } from "./setup-telemetry.js";

export const isClaudeApiKey = (value: string) => /^sk-ant-(?!oat|ort|admin)[A-Za-z0-9_-]{1,1017}$/.test(value);
/** The Claude Code that Local threads run: PATH first, then common install folders. */
export const claudeBinary = () => findCliExecutable("claude") ?? undefined;
const failed = (message: string) => new ApiError(409, "claude_token_failed", message);
const windows = process.platform === "win32";
const here = windows ? "this PC" : `this ${COMPUTER}`;

const INSTALL = claudeInstallerCommand();
/** Windows: how much of Claude Code is downloaded, in MB. install.ps1 saves it in ~/.claude/downloads. */
let installSize: number | null = null;
function installDownload(): { done_mb: number; total_mb: number } | null {
  if (!windows || installSize === null || installSize < 1e6) return null;
  const folder = join(homedir(), ".claude", "downloads");
  let done = 0;
  try { for (const file of readdirSync(folder)) if (/^claude-.*\.exe$/.test(file)) done = Math.max(done, statSync(join(folder, file)).size); } catch { /* not started, or just installed */ }
  const total_mb = Math.round(installSize / 1e6);
  return done > 0 && total_mb > 0 ? { done_mb: Math.round(Math.min(done, installSize) / 1e6), total_mb } : null;
}

/** What a failed Windows install tells the user: why in plain English, and what to do next. Telemetry keeps the raw reason. */
export function windowsInstallMessage(reason: string | null, freeBytes: number | null): string {
  // The download is over 300 MB, and installing copies it.
  if (freeBytes !== null && freeBytes < 1e9) return "Claude Code needs about 1 GB of free disk space. Free some up and try again, or use another agent for now.";
  if (reason && /web page instead|unexpected content/.test(reason)) return "Anthropic's download page isn't available on your network or in your country. Use another agent for now.";
  if (reason && /keeps dropping|took longer/.test(reason)) return "The Claude Code download didn't finish. Try again to pick up where it stopped, or use another agent for now.";
  return `Claude Code could not be installed${reason ? `: ${reason.replace(/\.+$/, "")}` : ""}. Try again, or use another agent for now.`;
}
function freeDiskBytes(): number | null {
  try { const disk = statfsSync(homedir()); return disk.bavail * disk.bsize; } catch { return null; }
}

let installing: Promise<string> | null = null;
/** Installs Claude Code with Anthropic's official installer, which needs no terminal and puts it in ~/.local/bin. One install at a time. */
function installClaude(deps: AppDeps): Promise<string> {
  const started = Date.now();
  installing ??= new Promise<string>((resolve, reject) => {
    const child = execFile(INSTALL.command, INSTALL.args, { timeout: INSTALL.timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      const binary = claudeBinary();
      const limit = error?.killed ? `the download took longer than ${INSTALL.timeoutMs / 60_000} minutes` : null;
      // PowerShell's own report starts with the error and ends in noise. `error.message` would repeat the whole script.
      const reason = (windows
        ? windowsInstallError(stdout) ?? limit ?? (stderr.trim().split("\n")[0]?.trim() || (error ? `the installer stopped early (${error.code ?? error.signal})` : null))
        : stderr.trim().split("\n").at(-1) || limit || error?.message) || null;
      reportCliInstall("claude", "claude_connect", binary ? "ok" : "failed", Date.now() - started, binary ? null : reason);
      if (binary) {
        const hostId = resolvePrimaryHostId(deps);
        if (hostId) deps.hub.notifyHost(hostId, ["provider-cli-status-changed"]);
        return resolve(binary);
      }
      reject(failed(windows
        ? windowsInstallMessage(reason, freeDiskBytes())
        : `Claude Code could not be installed${reason ? `: ${reason}` : ""}. Run \`${INSTALL.display}\` in Terminal, then try again.`));
    });
    let output = "";
    if (windows) child.stdout?.on("data", (chunk) => {
      output = (output + String(chunk)).slice(-4096);
      const lastNewline = output.lastIndexOf("\n");
      if (lastNewline !== -1) installSize = windowsInstallSize(output.slice(0, lastNewline)) ?? installSize;
    });
  }).finally(() => { installing = null; installSize = null; });
  return installing;
}

/** The Claude Code that the Claude desktop app keeps for itself: its newest fully downloaded version. */
export function desktopClaude(): string | undefined {
  if (process.platform !== "darwin") return undefined;
  const root = join(homedir(), "Library/Application Support/Claude/claude-code");
  let versions: string[];
  try { versions = readdirSync(root); } catch { return undefined; }
  for (const version of versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
    const binary = join(root, version, "claude.app/Contents/MacOS/claude");
    try {
      if (!existsSync(join(root, version, ".verified"))) continue;
      accessSync(binary, constants.X_OK);
      return binary;
    } catch { /* incomplete version */ }
  }
  return undefined;
}

/** `claude auth status` on this Mac, or null when Claude Code is missing or the check fails. */
export function claudeAuthStatus(
  extraEnv?: Record<string, string>,
): Promise<{ loggedIn?: unknown; subscriptionType?: unknown; planTier?: unknown } | null> {
  const binary = claudeBinary();
  if (!binary) return Promise.resolve(null);
  let env: NodeJS.ProcessEnv | undefined;
  if (extraEnv && Object.keys(extraEnv).length > 0) {
    env = { ...process.env };
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value === "") delete env[key];
      else env[key] = value;
    }
  }
  // Signed out exits 1 with valid JSON.
  return execPortableFile(binary, ["auth", "status", "--json"], {
    timeoutMs: 10_000,
    maxBuffer: 1024 * 1024,
    ...(env ? { env } : {}),
  })
    .then(({ stdout }) => stdout, (error: { stdout?: string }) => error.stdout ?? "")
    .then((stdout) => { try { return JSON.parse(stdout) ?? null; } catch { return null; } });
}

/** The Mac's Claude plan, such as `max`. The VM needs it to offer plan-only models like Opus 1M. */
export async function claudePlan(): Promise<string | undefined> {
  const status = await claudeAuthStatus();
  const plan = status?.loggedIn === true ? status.subscriptionType : undefined;
  return typeof plan === "string" && /^[a-z_]{1,32}$/.test(plan) ? plan : undefined;
}

/** Whether Claude Code on this Mac has its own login; null when that can't be checked. */
export async function macClaudeSignedIn(): Promise<boolean | null> {
  const status = await claudeAuthStatus();
  return typeof status?.loggedIn === "boolean" ? status.loggedIn : null;
}

const isSignInUrl = (value: string) => {
  try {
    const url = new URL(value);
    return ["https://claude.ai", "https://claude.com", "https://platform.claude.com"].includes(url.origin) && ["/oauth/authorize", "/cai/oauth/authorize"].includes(url.pathname);
  } catch { return false; }
};


const SETUP_TOKEN_TIMEOUT_MS = 5 * 60_000;
const PRE_LINK_TIMEOUT_MS = 45_000;
const INSTALL_STALE_MS = 20_000;
const FINISHED_ERROR_TTL_MS = 2 * 60_000;
const NO_LINK_ERROR = "Claude Code did not produce a sign-in link within 45 seconds. Try again, or use an API key.";

/** For telemetry: `linkMs` is when Claude printed its sign-in link (null: it never did), `seenAt` the last time a screen
 *  read this sign-in's status, so a timeout tells "the user left" from "the user watched it hang". */
interface TokenRun { id: string; url: string | null; error: string | null; done: boolean; saving: boolean; finishedAt: number | null; stop: () => void; submitCode: (code: string) => Promise<void>; started: number; linkMs: number | null; seenAt: number | null }
let tokenRun: TokenRun | null = null;
const newRun = (id: string, stop: () => void, submitCode: (code: string) => Promise<void>): TokenRun => ({ id, url: null, error: null, done: false, saving: false, finishedAt: null, stop, submitCode, started: Date.now(), linkMs: null, seenAt: null });

/** Keeps Claude's sign-in link once it is a real one, and when it first appeared. */
function sawLink(run: TokenRun, url: string | null | undefined, onFirstLink?: () => void): boolean {
  if (!url || !isSignInUrl(url)) return false;
  const first = run.url === null;
  run.url = url;
  run.linkMs ??= Date.now() - run.started;
  if (first) onFirstLink?.();
  return true;
}

/**
 * Runs `claude setup-token` on this Mac for a one-year token (ADR 0121), using the Claude desktop app's copy when no CLI is installed.
 * `BROWSER` hands us Claude's sign-in link, so the app opens it itself. The token goes straight to `save`; it never reaches the UI.
 */
function runSetupToken(id: string, save: (token: string) => Promise<unknown>, deps: AppDeps): TokenRun {
  const binary = claudeBinary() ?? desktopClaude();
  if (!binary) throw new ApiError(409, "claude_missing", `Claude Code isn't installed on ${here}.`);
  if (windows) return runWindowsSetupToken(deps, id, binary, save);
  const { dir, browser } = browserOpener(deps);
  // A wide terminal keeps the token on one line. Unset CLAUDECODE so launching from a Claude session never fails.
  const env: NodeJS.ProcessEnv = { ...process.env, CLAUDE_BIN: binary, BROWSER: browser };
  delete env.CLAUDECODE;
  const child = spawnInTerminal(`stty cols 1000; exec "$CLAUDE_BIN" setup-token`, env);
  if (!child) {
    rmSync(dir, { recursive: true, force: true });
    reportAgentConnect("claude", "failed", { code: "missing_terminal", cliPlace: cliPlace(binary) });
    throw failed(NO_TERMINAL);
  }
  const stopChild = () => {
    child.stdin?.destroy();
    if (child.pid && child.pid > 0) {
      try { process.kill(-child.pid); } catch { /* already gone */ }
    }
  };
  let output = "";
  let pasted = false;
  const run = newRun(id, () => { if (!run.saving) finish("Claude sign-in was cancelled."); }, async (code) => {
    if (run.done || run.saving || !child.stdin?.writable) throw failed("Sign-in expired. Start again.");
    pasted = true;
    child.stdin.write(`${code}\r`);
  });
  const finish = (error: string | null) => {
    if (run.done) return;
    Object.assign(run, { done: true, error, finishedAt: Date.now() });
    // Omit screen output after a code paste so PTY-echoed codes never enter telemetry.
    try { reportSetupToken(error, pasted ? "" : output, binary, run); } catch { /* telemetry never blocks sign-in */ }
    clearTimeout(timer);
    clearTimeout(linkTimer);
    clearInterval(poll);
    stopChild();
    rmSync(dir, { recursive: true, force: true });
  };
  const timer = setTimeout(() => finish("Claude sign-in timed out. Try again."), SETUP_TOKEN_TIMEOUT_MS);
  const linkTimer = setTimeout(() => { if (!run.url) finish(NO_LINK_ERROR); }, PRE_LINK_TIMEOUT_MS);
  const poll = setInterval(() => {
    const url = (() => { try { return readFileSync(`${browser}.url`, "utf8").trim(); } catch { return ""; } })();
    if (sawLink(run, url, () => clearTimeout(linkTimer))) clearInterval(poll);
  }, 250);
  child.stdout.on("data", (chunk: Buffer) => {
    if (run.done) return;
    output = (output + chunk.toString()).slice(-65536);
    const token = readClaudeToken(output);
    if (!token || run.saving) return;
    run.saving = true;
    clearTimeout(timer);
    clearTimeout(linkTimer);
    clearInterval(poll);
    stopChild();
    save(token).then(() => finish(null), (error: unknown) => finish(error instanceof Error ? error.message : String(error)));
  });
  child.on("error", () => { if (!run.saving) finish("Could not start Claude Code on this computer."); });
  child.on("close", () => { if (!run.saving && !run.done) finish("Claude sign-in did not finish. Try again."); });
  return run;
}

type SetupTokenStep = (action: "start" | "read" | "input" | "cancel", input?: string) => Promise<HostDaemonOnlineRpcResult<"claude.setup_token">>;

/** Windows has no `script`, so setup-token runs in a private pseudo-terminal in this PC's host daemon. Its output never
 *  becomes a terminal session; the daemon hands back only Claude's link and, once approved, the token. */
function runWindowsSetupToken(deps: AppDeps, id: string, binary: string, save: (token: string) => Promise<unknown>, report = true): TokenRun {
  const hostId = resolvePrimaryHostId(deps);
  if (!hostId) throw failed("This PC's local host is not ready yet. Try again in a moment.");
  return runDaemonSetupToken(id, binary, save, (action, input) => callHostOnlineRpc(deps, {
    hostId,
    timeoutMs: 15_000,
    command: {
      type: "claude.setup_token",
      action,
      runId: id,
      ...(action === "start" ? { binary } : {}),
      ...(action === "input" && input ? { input } : {}),
    },
  }), report);
}

/** Polls the daemon's setup-token run. A failed call (the daemon disconnected) ends the sign-in at once. */
export function runDaemonSetupToken(id: string, binary: string, save: (token: string) => Promise<unknown>, step: SetupTokenStep, report = true): TokenRun {
  let pasted = false;
  const run = newRun(id, () => { if (!run.saving) finish("Claude sign-in was cancelled."); }, async (code) => {
    if (run.done || run.saving) throw failed("Sign-in expired. Start again.");
    pasted = true;
    const result = await step("input", code);
    if (result.state !== "running" && !result.token) throw failed("Sign-in expired. Start again.");
  });
  let screen: string[] = [];
  let next: NodeJS.Timeout | undefined;
  const finish = (error: string | null) => {
    if (run.done) return;
    Object.assign(run, { done: true, error, finishedAt: Date.now() });
    if (report) try { reportSetupToken(error, pasted ? "" : screen.join("\n"), binary, run); } catch { /* telemetry never blocks sign-in */ }
    clearTimeout(timer);
    clearTimeout(linkTimer);
    clearTimeout(next);
    void step("cancel").catch(() => {});
  };
  const timer = setTimeout(() => finish("Claude sign-in timed out. Try again."), SETUP_TOKEN_TIMEOUT_MS);
  const linkTimer = setTimeout(() => { if (!run.url) finish(NO_LINK_ERROR); }, PRE_LINK_TIMEOUT_MS);
  const check = (action: "start" | "read") => void step(action).then((result) => {
    if (run.done || run.saving) return;
    screen = result.screen;
    sawLink(run, result.url, () => clearTimeout(linkTimer));
    if (result.token) {
      run.saving = true;
      clearTimeout(timer);
      clearTimeout(linkTimer);
      clearTimeout(next);
      void step("cancel").catch(() => {});
      save(result.token).then(() => finish(null), (error: unknown) => finish(error instanceof Error ? error.message : String(error)));
      return;
    }
    if (result.state !== "running") return finish("Claude sign-in did not finish. Try again.");
    next = setTimeout(() => check("read"), 500);
  }, () => finish(action === "start" ? "Could not start Claude Code on this computer." : "Cloudroom lost this PC's host during Claude sign-in. Try again."));
  check("start");
  return run;
}

export function startWindowsSetupToken(deps: AppDeps) {
  const binary = claudeBinary();
  if (!binary) throw failed(`Claude Code isn't installed on ${here}.`);
  let token: string | null = null;
  const run = runWindowsSetupToken(deps, randomUUID(), binary, async (value) => { token = value; }, false);
  return {
    get url() { return run.url; },
    get token() { return token; },
    get error() { return run.error; },
    stop: () => run.stop(),
  };
}

const SETUP_TOKEN_CODES: Record<string, string> = {
  "Claude sign-in was cancelled.": "cancelled",
  "Claude sign-in timed out. Try again.": "timed_out",
  [NO_LINK_ERROR]: "no_link_timeout",
  "Claude sign-in did not finish. Try again.": "exited_without_token",
  "Could not start Claude Code on this computer.": "could_not_start",
  "Cloudroom lost this PC's host during Claude sign-in. Try again.": "host_lost",
};
/** Telemetry for one sign-in, with Claude Code's last lines on screen: the only clue to why it quit early. */
function reportSetupToken(error: string | null, output: string, binary: string, run: TokenRun) {
  const code = error === null ? null : SETUP_TOKEN_CODES[error] ?? "save_failed";
  const lines = screenText(output).split("\n").map(line => line.replace(/[✢✳✶✻✽·]/g, "").trim()).filter(Boolean);
  reportAgentConnect("claude", code === "cancelled" ? "cancelled" : error === null ? "ok" : "failed", {
    code,
    message: error === null ? null : code === "save_failed" ? error : scrub(lines.slice(-3).join(" | ")),
    ms: Date.now() - run.started,
    linkMs: run.linkMs,
    uiSeenAgoS: run.seenAt === null ? null : Math.round((Date.now() - run.seenAt) / 1000),
    cliVersion: lines.join(" ").match(/Code ?v(\d+\.\d+\.\d+)/)?.[1] ?? null,
    cliPlace: cliPlace(binary),
  });
}

/** Claude runs the sign-in opener outside any sandbox, so it goes in the data folder, never the OS temp folder. */
function browserOpener(deps: AppDeps) {
  try {
    return createBrowserOpener(deps.config.dataDir);
  } catch (error) {
    throw failed(`Claude sign-in could not start: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Starts Claude sign-in (or joins the running one) and waits briefly for its sign-in link. */
async function startClaudeToken(id: string, save: (token: string) => Promise<unknown>, deps: AppDeps): Promise<void> {
  if (!tokenRun || tokenRun.done) tokenRun = runSetupToken(id, save, deps);
  const run = tokenRun;
  for (let waited = 0; !run.url && !run.done && waited < 15_000; waited += 250) await new Promise(resolve => setTimeout(resolve, 250));
}

export const ACCOUNT_CHANGED = "The Cloudroom account changed during Claude sign-in. Sign in again.";

interface InstallWait { id: string; since: number; seenAt: number; error: string | null }
let installWait: InstallWait | null = null;

/**
 * Starts Claude sign-in. Connecting Claude means the user wants Claude Code in Cloudroom, so a missing CLI is installed
 * first, and the status shows it (ADR 20261111-123959). With the Claude desktop app's copy, sign-in goes ahead and the install runs in the background.
 * With no Claude Code at all, this returns at once: the status shows the install, and sign-in starts once it's done.
 */
export async function connectClaude(id: string, save: (token: string) => Promise<unknown>, deps: AppDeps): Promise<void> {
  if (installWait?.error) installWait = null;
  if (claudeBinary()) {
    installWait = null;
    return startClaudeToken(id, save, deps);
  }
  if (installWait) {
    installWait.seenAt = Date.now();
    return;
  }
  const install = installClaude(deps);
  if (desktopClaude()) {
    void install.catch((error: unknown) => deps.logger.warn({ error }, "Claude Code could not be installed in the background"));
    return startClaudeToken(id, save, deps);
  }
  const now = Date.now();
  const wait: InstallWait = { id, since: now, seenAt: now, error: null };
  installWait = wait;
  void install.then(() => {
    if (installWait !== wait) return;
    // No screen is still watching after a slow install: skip starting an orphaned setup-token run (#3061).
    if (Date.now() - wait.seenAt > INSTALL_STALE_MS) {
      installWait = null;
      return;
    }
    if (!tokenRun || tokenRun.done) tokenRun = runSetupToken(id, save, deps);
    installWait = null;
  }).catch((error: unknown) => {
    if (installWait === wait) wait.error = error instanceof Error ? error.message : String(error);
  });
}

/** True when a local `claude setup-token` run is waiting for approval or a pasted code. */
export function hasActiveClaudeTokenRun(): boolean {
  return Boolean(tokenRun && !tokenRun.done);
}

/** True when a local setup-token run or its pre-sign-in install is active. */
export function hasLocalClaudeToken(): boolean {
  return Boolean((tokenRun && !tokenRun.done) || (installWait && !installWait.error));
}

/** Feeds a pasted one-time code into the running `claude setup-token` prompt and waits briefly for it to finish. */
export async function submitClaudeTokenCode(code: string): Promise<void> {
  const clean = code.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!clean || clean.startsWith("sk-ant-")) {
    throw failed("Paste the one-time code from this sign-in, not a token or API key.");
  }
  const run = tokenRun;
  if (!run || run.done) throw failed("Sign-in expired. Start again.");
  await run.submitCode(clean);
  for (let waited = 0; !run.done && waited < 4_000; waited += 200) {
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Stops the running sign-in, or the sign-in waiting for its install; false when none matched or a token is already saving.
 *  When `requestId` is given, only a run or install with that ID is stopped so a delayed cancel never kills a newer attempt. */
export function cancelClaudeToken(requestId?: string): boolean {
  const run = tokenRun && (!requestId || tokenRun.id === requestId) ? tokenRun : null;
  const wait = installWait && (!requestId || installWait.id === requestId) ? installWait : null;
  if (!run && !wait) return false;
  if (run?.saving) return false;
  if (run) {
    tokenRun = null;
    run.stop();
  }
  if (wait) installWait = null;
  return true;
}

/** Shows an install or a running sign-in as `waiting`, with the sign-in link once there is one. A failed install stays until the user
 *  retries, cancels, or connects another way (such as an API key); a failed sign-in stays readable briefly so concurrent pollers don't erase it. */
export function withClaudeTokenRun<T extends { state: string; message: string | null; login_id: string | null; verification_url: string | null }>(status: T): T {
  const wait = installWait;
  if (wait && !wait.error) {
    wait.seenAt = Date.now();
    return { ...status, state: "waiting", message: null, login_id: wait.id, verification_url: null, installing_since: wait.since, install_download: installDownload() };
  }
  if (wait) {
    if (status.state !== "connected") return { ...status, state: "error", message: wait.error };
    installWait = null;
  }
  const run = tokenRun;
  if (!run) return status;
  if (!run.done) {
    run.seenAt = Date.now();
    return { ...status, state: "waiting", message: null, login_id: run.id, verification_url: run.url };
  }
  if (!run.error || status.state === "connected" || (run.finishedAt !== null && Date.now() - run.finishedAt > FINISHED_ERROR_TTL_MS)) {
    tokenRun = null;
    return status;
  }
  return { ...status, state: "error", message: run.error };
}
