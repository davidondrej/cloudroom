import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  PluginClaudeSetupTokenRun,
  PluginTurnFailedEvent,
} from "@cloudroom/plugin-sdk";
import { z } from "zod";
import {
  execPortableFile,
  findCliExecutable,
  killPortableProcess,
  spawnPortableProcess,
} from "@cloudroom/process-utils";
import {
  createBrowserOpener,
  diagnoseClaudeExit,
  NO_TERMINAL,
  readClaudeToken,
  readOpenedUrl,
  spawnInTerminal,
  summarizeClaudeOutput,
  type ClaudeExitCode,
} from "@cloudroom/process-utils/claude-token";
import type { UsageWindow } from "./contract.js";
import { readLogin } from "./profile.js";
import { readReset, SignInAgainError } from "./tokens.js";

const YEAR_MS = 365 * 24 * 60 * 60_000;
const windows = process.platform === "win32";
const USAGE_THROTTLE_MIN_MS = 15_000;
const USAGE_THROTTLE_BASE_MS = 5 * 60_000;
const USAGE_THROTTLE_MAX_MS = 90 * 60_000;
const FALLBACK_CLAUDE_VERSION = "2.1.280";

// The same lookup as Harness detection, so every install it finds (~/.npm-global/bin, #1686) works here too.
export const claudeBinary = () => findCliExecutable("claude");

const cliVersionCacheSchema = z.object({
  command: z.string().min(1),
  mtimeMs: z.number().finite(),
  version: z.string().min(1),
});
const usageThrottleSchema = z.object({
  tokenHash: z.string().min(1),
  until: z.number().finite(),
  streak: z.number().int().positive(),
});
type UsageThrottleState = z.infer<typeof usageThrottleSchema>;

export class ClaudeThrottledError extends Error {}

let cachedClaudeUserAgent: {
  binary: string;
  mtimeMs: number | undefined;
  value: string;
} | null = null;

function uidSuffix(): string {
  const uid = process.getuid?.();
  return uid === undefined ? "" : `-${uid}`;
}

function cliVersionCachePath(): string {
  return path.join(os.tmpdir(), `cloudroom-claude-cli-version${uidSuffix()}.json`);
}

function throttleFilePath(tokenHash: string): string {
  return path.join(
    os.tmpdir(),
    `cloudroom-claude-usage-throttle${uidSuffix()}-${tokenHash.slice(0, 16)}.json`,
  );
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function formatClaudeUserAgent(version: string | null): string {
  return `claude-cli/${version ?? FALLBACK_CLAUDE_VERSION} (external, cli)`;
}

async function readUsageThrottle(tokenHash: string): Promise<UsageThrottleState | null> {
  try {
    const raw = await fs.readFile(throttleFilePath(tokenHash), "utf8");
    const parsed = usageThrottleSchema.safeParse(JSON.parse(raw));
    if (parsed.success && parsed.data.tokenHash === tokenHash) return parsed.data;
  } catch {}
  return null;
}

async function writeUsageThrottle(next: UsageThrottleState): Promise<void> {
  const target = throttleFilePath(next.tokenHash);
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(next), { mode: 0o600 });
    await fs.rename(tmp, target);
  } catch {
    await fs.unlink(tmp).catch(() => {});
  }
}

async function clearUsageThrottle(tokenHash: string): Promise<void> {
  await fs.unlink(throttleFilePath(tokenHash)).catch(() => {});
}

async function claudeUserAgent(): Promise<string> {
  const binary = claudeBinary();
  if (!binary) return formatClaudeUserAgent(null);
  const mtimeMs = (await fs.stat(binary).catch(() => null))?.mtimeMs;
  if (
    cachedClaudeUserAgent?.binary === binary &&
    cachedClaudeUserAgent.mtimeMs === mtimeMs
  ) {
    return cachedClaudeUserAgent.value;
  }
  if (mtimeMs !== undefined) {
    try {
      const raw = await fs.readFile(cliVersionCachePath(), "utf8");
      const parsed = cliVersionCacheSchema.safeParse(JSON.parse(raw));
      if (
        parsed.success &&
        parsed.data.command === binary &&
        parsed.data.mtimeMs === mtimeMs
      ) {
        const value = formatClaudeUserAgent(parsed.data.version);
        cachedClaudeUserAgent = { binary, mtimeMs, value };
        return value;
      }
    } catch {}
  }
  const version = await execClaude(binary, ["--version"])
    .then(({ stdout }) => /\b(\d+\.\d+\.\d+)\b/.exec(stdout)?.[1] ?? null)
    .catch(() => null);
  const value = formatClaudeUserAgent(version);
  if (version) {
    cachedClaudeUserAgent = { binary, mtimeMs, value };
    if (mtimeMs !== undefined) {
      await fs
        .writeFile(
          cliVersionCachePath(),
          JSON.stringify({ command: binary, mtimeMs, version }),
          { mode: 0o600 },
        )
        .catch(() => {});
    }
  }
  return value;
}

function parseRetryAfterMs(header: string | null | undefined, now = Date.now()): number | null {
  const value = header?.trim();
  if (!value) return null;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1_000 : Date.parse(value) - now;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.min(USAGE_THROTTLE_MAX_MS, Math.max(USAGE_THROTTLE_MIN_MS, ms));
}

// A stray token or API key would win over the account's own login. No profile means the Mac's own login.
export function profileEnv(profile?: string): NodeJS.ProcessEnv {
  if (profile !== undefined && !path.isAbsolute(profile))
    throw new Error("Claude profile folder must be absolute.");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(profile ? { CLAUDE_CONFIG_DIR: profile } : {}),
  };
  for (const key of [
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_SUBSCRIPTION_TYPE",
    "CLAUDE_SECURESTORAGE_CONFIG_DIR",
    "CLAUDECODE",
  ])
    delete env[key];
  return env;
}

function withoutClaudeCode(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  delete env.CLAUDECODE;
  return env;
}

export class ClaudeSignInError extends Error {
  constructor(
    message: string,
    readonly telemetryCode: ClaudeExitCode,
    readonly openedUrl: boolean,
    readonly detail: string | null = null,
  ) {
    super(message);
  }
}

const URL_TIMEOUT_MS = 15_000;
const URL_POLL_MS = 250;
const NO_SIGN_IN_PAGE = "Claude did not open its sign-in page.";

interface Run {
  url: string | null;
  result: string | null;
  error: string | null;
  code: ClaudeExitCode | null;
  detail: string | null;
  checkUrl?: () => void;
  stop: () => void;
}

interface LoginSession {
  run: Run;
  stopped: boolean;
}

// Safe single-token email for `claude auth login --email`: skips whitespace, control chars, and leading dashes.
const loginEmail = (email?: string | null) => {
  const trimmed = email?.trim();
  return trimmed && /^[^\s\x00-\x1f-][^\s\x00-\x1f]*@[^\s\x00-\x1f]+$/.test(trimmed)
    ? trimmed
    : undefined;
};

function windowsLogin(
  binary: string,
  profile: string,
  dataDir: string,
  options: {
    email?: string;
    urlTimeoutMs: number;
    onWarn: (message: string) => void;
    onSettled?: (run: Run) => void;
  },
): Run {
  const { dir, browser } = createBrowserOpener(dataDir);
  const urlFile = path.join(dir, "open.url");
  const child = spawnPortableProcess({
    command: binary,
    args: ["auth", "login", "--claudeai", ...(options.email ? ["--email", options.email] : [])],
    cwd: os.homedir(),
    env: { ...profileEnv(profile), BROWSER: browser },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const run: Run = { url: null, result: null, error: null, code: null, detail: null, stop: () => {} };
  let done = false;
  let output = "";
  const finish = (
    error: string | null,
    code: ClaudeExitCode | null = null,
    detail: string | null = null,
  ) => {
    if (run.result === null && run.error === null && error !== null) {
      run.error = error;
      run.code = code;
      run.detail = detail;
    }
    if (done) return;
    done = true;
    clearTimeout(timer);
    clearTimeout(urlTimer);
    clearInterval(poll);
    void killPortableProcess(child, "SIGKILL").finally(() =>
      rmSync(dir, { recursive: true, force: true }),
    );
    options.onSettled?.(run);
  };
  run.stop = () => finish("Claude sign-in was cancelled.");
  const timer = setTimeout(
    () => finish("Claude sign-in timed out. Try again."),
    10 * 60_000,
  );
  const checkUrl = () => {
    if (run.url !== null) return true;
    const found = readOpenedUrl(dir);
    if (!found) return false;
    run.url = found;
    clearTimeout(urlTimer);
    clearInterval(poll);
    return true;
  };
  run.checkUrl = () => {
    if (!done) checkUrl();
  };
  const poll = setInterval(checkUrl, URL_POLL_MS);
  const urlTimer = setTimeout(() => {
    if (done || checkUrl() || run.result !== null || run.error !== null) return;
    const opener = existsSync(urlFile) ? "unparsed" : "missing";
    const summary = summarizeClaudeOutput(output);
    options.onWarn(
      `Claude sign-in did not open a URL within ${Math.round(options.urlTimeoutMs / 1000)}s (platform=${process.platform}, mode=login, opener=${opener}): ${summary ?? "<no output>"}`,
    );
    finish(NO_SIGN_IN_PAGE);
  }, options.urlTimeoutMs);
  const append = (chunk: Buffer) => {
    output = (output + chunk.toString()).slice(-65536);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  child.on("error", () => finish("Could not start Claude Code."));
  child.on("close", (exitCode) => {
    if (!done) checkUrl();
    if (exitCode === 0 || output.includes("Login successful"))
      run.result ??= profile;
    if (run.result === null && run.error === null) {
      const diagnosis = diagnoseClaudeExit(output);
      finish(diagnosis.message, diagnosis.code, diagnosis.detail);
      return;
    }
    finish(null);
  });
  return run;
}

export class ClaudeLogin {
  private readonly runs = new Map<string, LoginSession>();

  /** `dataDir` holds the sign-in opener: Claude runs it outside any sandbox, so it never goes in the OS temp folder. */
  constructor(
    private readonly dataDir: string,
    private readonly setupToken: () =>
      | PluginClaudeSetupTokenRun
      | undefined = () => undefined,
    private readonly onWarn: (message: string) => void = () => {},
    private readonly urlTimeoutMs: number = URL_TIMEOUT_MS,
  ) {}

  private windowsToken(): Run {
    const token = this.setupToken();
    if (!token) throw new Error("Update Cloudroom, then try again.");
    let timedOut: string | null = null;
    let done = false;
    const clearTimers = () => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(urlTimer);
    };
    const poll = setInterval(() => {
      if (token.url || token.token || token.error) clearTimers();
    }, URL_POLL_MS);
    const urlTimer = setTimeout(() => {
      if (done || token.url || token.token || token.error) {
        clearTimers();
        return;
      }
      timedOut = NO_SIGN_IN_PAGE;
      clearTimers();
      this.onWarn(
        `Claude sign-in did not open a URL within ${Math.round(this.urlTimeoutMs / 1000)}s (platform=${process.platform}, mode=token)`,
      );
      token.stop();
    }, this.urlTimeoutMs);
    return {
      get url() {
        return token.url;
      },
      get result() {
        return token.token;
      },
      get error() {
        return timedOut ?? token.error;
      },
      code: null,
      detail: null,
      stop: () => {
        clearTimers();
        token.stop();
      },
    };
  }

  private launch(
    binary: string,
    profile: string | undefined,
    email: string | undefined,
    onSettled?: (run: Run) => void,
  ): Run {
    if (windows) {
      return profile
        ? windowsLogin(binary, profile, this.dataDir, {
            email,
            urlTimeoutMs: this.urlTimeoutMs,
            onWarn: this.onWarn,
            onSettled,
          })
        : this.windowsToken();
    }
    const { dir, browser } = createBrowserOpener(this.dataDir);
    const urlFile = `${browser}.url`;
    const command = profile
      ? email
        ? 'stty cols 1000; exec "$CLAUDE_BIN" auth login --claudeai --email "$CLAUDE_LOGIN_EMAIL"'
        : 'stty cols 1000; exec "$CLAUDE_BIN" auth login --claudeai'
      : 'stty cols 1000; exec "$CLAUDE_BIN" setup-token';
    const child = spawnInTerminal(command, {
      ...(profile ? profileEnv(profile) : withoutClaudeCode(process.env)),
      ...(email ? { CLAUDE_LOGIN_EMAIL: email } : {}),
      CLAUDE_BIN: binary,
      BROWSER: browser,
    });
    if (!child) {
      rmSync(dir, { recursive: true, force: true });
      throw new Error(NO_TERMINAL);
    }
    const run: Run = { url: null, result: null, error: null, code: null, detail: null, stop: () => {} };
    let done = false;
    let output = "";
    let signedIn = false;
    const finish = (
      error: string | null,
      code: ClaudeExitCode | null = null,
      detail: string | null = null,
    ) => {
      if (run.result === null && run.error === null && error !== null) {
        run.error = error;
        run.code = code;
        run.detail = detail;
      }
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(urlTimer);
      clearInterval(poll);
      child.stdin?.destroy();
      if (child.pid && child.pid > 0) {
        try {
          process.kill(-child.pid);
        } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
      onSettled?.(run);
    };
    run.stop = () => finish("Claude sign-in was cancelled.");
    const timer = setTimeout(
      () => finish("Claude sign-in timed out. Try again."),
      10 * 60_000,
    );
    const checkUrl = () => {
      if (run.url !== null) return true;
      try {
        const found = readFileSync(urlFile, "utf8").trim() || null;
        if (!found) return false;
        run.url = found;
        clearTimeout(urlTimer);
        clearInterval(poll);
        return true;
      } catch {
        return false;
      }
    };
    run.checkUrl = () => {
      if (!done) checkUrl();
    };
    const poll = setInterval(checkUrl, URL_POLL_MS);
    const urlTimer = setTimeout(() => {
      if (done || checkUrl() || run.result !== null || run.error !== null) return;
      const opener = existsSync(urlFile) ? "unparsed" : "missing";
      const summary = summarizeClaudeOutput(output);
      this.onWarn(
        `Claude sign-in did not open a URL within ${Math.round(this.urlTimeoutMs / 1000)}s (platform=${process.platform}, mode=${profile ? "login" : "token"}, opener=${opener}): ${summary ?? "<no output>"}`,
      );
      finish(NO_SIGN_IN_PAGE);
    }, this.urlTimeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (done) return;
      output = (output + chunk.toString()).slice(-65536);
      if (profile) {
        signedIn ||= output.includes("Login successful");
        return;
      }
      const token = readClaudeToken(output);
      if (token && run.result === null) {
        run.result = token;
        finish(null);
      }
    });
    child.on("error", () => finish("Could not start Claude Code."));
    child.on("close", () => {
      if (done) return;
      checkUrl();
      if (profile && signedIn) run.result ??= profile;
      if (run.result === null && run.error === null) {
        const diagnosis = diagnoseClaudeExit(output);
        finish(diagnosis.message, diagnosis.code, diagnosis.detail);
        return;
      }
      finish(null);
    });
    return run;
  }

  /** Starts Claude sign-in without waiting for its browser link; `poll()` delivers the link once Claude opens it. */
  start(
    profile?: string,
    email?: string | null,
  ): { sessionId: string; authorizeUrl: string | null } {
    const binary = claudeBinary();
    if (!binary)
      throw new Error("Install Claude Code on this computer, then try again.");
    const hint = profile ? loginEmail(email) : undefined;
    const sessionId = randomUUID();
    const logEarlyExit = (run: Run) => {
      if (!run.url && run.code && run.detail)
        this.onWarn(`Claude sign-in exited before opening a URL (${run.code}): ${run.detail}`);
    };
    const session: LoginSession = {
      run: undefined as unknown as Run,
      stopped: false,
    };
    const onFirstSettled = (run: Run) => {
      if (session.stopped || session.run !== run) return;
      // Older or changed Claude CLIs that reject `--email` exit before printing a URL: fall back cleanly.
      if (hint && !run.url && run.code && run.result === null) {
        try {
          session.run = this.launch(binary, profile, undefined, logEarlyExit);
          return;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          session.run = { url: null, result: null, error: message, code: null, detail: null, stop: () => {} };
          return;
        }
      }
      logEarlyExit(run);
    };
    session.run = this.launch(binary, profile, hint, hint ? onFirstSettled : logEarlyExit);
    this.runs.set(sessionId, session);
    return { sessionId, authorizeUrl: session.run.url };
  }

  poll(sessionId: string): { result: string | null; url: string | null } {
    const session = this.runs.get(sessionId);
    if (!session) throw new Error("This sign-in expired. Start again.");
    const { run } = session;
    run.checkUrl?.();
    if (run.result) {
      this.runs.delete(sessionId);
      return { result: run.result, url: run.url };
    }
    if (run.error) {
      this.runs.delete(sessionId);
      throw run.code
        ? new ClaudeSignInError(run.error, run.code, Boolean(run.url), run.detail)
        : new Error(run.error);
    }
    return { result: null, url: run.url };
  }

  stop(sessionId: string): void {
    const session = this.runs.get(sessionId);
    if (!session) return;
    session.stopped = true;
    this.runs.delete(sessionId);
    session.run.stop();
  }

  stopAll(): void {
    for (const sessionId of [...this.runs.keys()]) this.stop(sessionId);
  }
}

export const claudeSecret = (token: string) => ({
  accessToken: token,
  refreshToken: "",
  expiresAt: Date.now() + YEAR_MS,
});

export type ClaudeUsage = {
  // Present only when the account endpoint returned a complete list of scoped limits.
  reportedModels?: string[];
  allowedWindows?: string[];
  includedPercent?: number | null;
  windows: UsageWindow[];
  credits: { detail: string | null } | null;
  // Cached bars and headers on a failed request cannot confirm that a limit lifted.
  unconfirmed?: true;
  // The full login is one Claude Code can't use or renew: Local threads on it fail until Sign in again (#1979).
  loginEnded?: true;
};

export function claudeWindowKey(window: UsageWindow): string | undefined {
  if (window.model) return `seven_day_${window.model}`;
  if (window.label === "Five-hour limit") return "five_hour";
  if (window.label === "Weekly limit") return "seven_day";
  return undefined;
}

/** Converts a live `rate_limit_event` snapshot from a real Claude turn into `ClaudeUsage` (no API ping). */
export function rateLimitsToClaudeUsage(
  rateLimits: NonNullable<PluginTurnFailedEvent["rateLimits"]>,
): ClaudeUsage | null {
  if (rateLimits.providerId !== "claude-code") return null;
  const windows: UsageWindow[] = [];
  const allowedWindows: string[] = [];
  let includedPercent: number | undefined;
  const addWindow = (label: string, usedPercent: number, resetsAt: number | null, model?: string) => {
    if (windows.some((window) => window.label === label)) return;
    windows.push({
      label,
      usedPercent: Math.min(100, Math.max(0, usedPercent)),
      resetsAt,
      ...(model ? { model } : {}),
    });
  };
  for (const win of rateLimits.windows) {
    if (
      win.providerKey &&
      (win.status === "allowed" || win.status === "warning") &&
      !allowedWindows.includes(win.providerKey)
    ) {
      allowedWindows.push(win.providerKey);
    }
    if (win.usedPercent === undefined) continue;
    if (win.providerKey === "five_hour") {
      addWindow("Five-hour limit", win.usedPercent, win.resetsAtMs);
    } else if (win.providerKey === "seven_day") {
      addWindow("Weekly limit", win.usedPercent, win.resetsAtMs);
    } else if (win.providerKey === "seven_day_overage_included") {
      includedPercent = win.usedPercent;
    } else if (win.model) {
      const label =
        win.label ?? `Weekly · ${win.model.charAt(0).toUpperCase()}${win.model.slice(1)}`;
      addWindow(label, win.usedPercent, win.resetsAtMs, win.model);
    }
  }
  const overageAllowed =
    rateLimits.overageStatus === "allowed" ||
    rateLimits.overageStatus === "warning";
  if (overageAllowed && !allowedWindows.includes("overage")) {
    allowedWindows.push("overage");
  }
  if (windows.length === 0 && allowedWindows.length === 0 && includedPercent === undefined) {
    return null;
  }
  const rejected = rateLimits.status === "blocked";
  const credits =
    rateLimits.isUsingOverage === true ||
    (overageAllowed &&
      (rejected || windows.some((window) => window.usedPercent >= 100)));
  return {
    windows,
    credits: credits ? { detail: null } : null,
    allowedWindows,
    ...(includedPercent !== undefined ? { includedPercent } : {}),
    ...(rejected || credits ? { unconfirmed: true as const } : {}),
  };
}

/** Merges live turn windows into saved account windows without wiping per-model bars or letting older frames overwrite newer ones. */
export function mergeClaudeTurnWindows(
  previous: readonly UsageWindow[],
  incoming: readonly UsageWindow[],
  observedAtMs: number,
  now = Date.now(),
): UsageWindow[] {
  const byLabel = new Map<string, UsageWindow>();
  for (const window of previous) {
    if (window.resetsAt !== null && window.resetsAt <= now) continue;
    byLabel.set(window.label, window);
  }
  for (const next of incoming) {
    if (next.resetsAt !== null && next.resetsAt <= now) continue;
    const prev = byLabel.get(next.label);
    if (prev) {
      // Ignore a frame from an earlier reset window or an older parallel turn.
      if (
        prev.resetsAt !== null &&
        next.resetsAt !== null &&
        prev.resetsAt - next.resetsAt > 1_000
      ) {
        continue;
      }
      const sameWindow =
        prev.resetsAt === null ||
        next.resetsAt === null ||
        Math.abs(prev.resetsAt - next.resetsAt) <= 1_000;
      if (sameWindow && observedAtMs < (prev.checkedAt ?? 0)) {
        continue;
      }
    }
    byLabel.set(next.label, { ...next, checkedAt: observedAtMs });
  }
  return [...byLabel.values()];
}

const usageWindowSchema = z
  .object({ utilization: z.number().nullable(), resets_at: z.string().nullish() })
  .nullish();
const usageSchema = z.object({
  five_hour: usageWindowSchema,
  seven_day: usageWindowSchema,
  seven_day_overage_included: usageWindowSchema,
  limits: z
    .array(
      z
        .object({
          kind: z.string(),
          scope: z
            .object({
              model: z.object({ display_name: z.string().nullish() }).nullish(),
              surface: z.null().optional(),
            })
            .nullish(),
          percent: z.number().nullish(),
          resets_at: z.string().nullish(),
        })
        .nullable()
        .catch(null),
    )
    .nullish()
    .catch(undefined),
  extra_usage: z
    .object({
      is_enabled: z.boolean().nullish(),
      monthly_limit: z.number().nullish(),
      used_credits: z.number().nullish(),
      currency: z.string().length(3).nullish(),
    })
    .nullish()
    .catch(null),
});

const loginSchema = z.object({
  claudeAiOauth: z.object({
    accessToken: z.string(),
    expiresAt: z.number().nullish(),
    refreshToken: z.string().nullish().catch(null),
    refreshTokenExpiresAt: z.number().nullish().catch(null),
    scopes: z.array(z.string()).nullish().catch(null),
  }),
});

// A profile's full login, as Claude Code saved it (`readLogin`). Null when it can't be read, lacks the `user:profile`
// scope these reads need (a long-lived setup token, #4667), or its access token has expired and Claude Code renews it
// on the account's next turn (#1206). False when Claude Code can't use or renew it: its tokens saved as "", or both
// expired. Claude Code 2.1.318's own rule, as in provider-claude-code's loginState.
async function profileToken(profile?: string): Promise<string | null | false> {
  const login = loginSchema.safeParse(await readLogin(profile)).data?.claudeAiOauth;
  if (!login) return null;
  if (!login.accessToken || login.refreshToken === "") return false;
  const now = Date.now();
  if (login.expiresAt == null || now < login.expiresAt)
    return login.scopes && !login.scopes.includes("user:profile")
      ? null
      : login.accessToken;
  return login.refreshToken &&
    (login.refreshTokenExpiresAt == null || now < login.refreshTokenExpiresAt)
    ? null
    : false;
}

// A full login reads Claude's usage page data: no reply is used, and each model's weekly limit (Fable) shows too.
// Null when the login can't be read, is being renewed, or is rejected; Claude Code renews it on the account's next
// turn. No bars and `loginEnded` when Claude Code can't renew it. A short error (429, 5xx, a timeout) throws.
export async function profileUsage(profile?: string): Promise<ClaudeUsage | null> {
  const token = await profileToken(profile);
  if (token === false) return { windows: [], credits: null, loginEnded: true };
  if (!token) return null;
  const tokenHash = hashToken(token);
  const throttled = await readUsageThrottle(tokenHash);
  if (throttled && Date.now() < throttled.until) {
    throw new ClaudeThrottledError("Claude usage failed (HTTP 429).");
  }
  const response = await fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      "anthropic-beta": "oauth-2025-04-20",
      "user-agent": await claudeUserAgent(),
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) return null;
    if (response.status === 429) {
      const now = Date.now();
      const streak = (throttled?.streak ?? 0) + 1;
      const retryAfterMs =
        parseRetryAfterMs(response.headers?.get?.("retry-after"), now) ??
        Math.min(USAGE_THROTTLE_BASE_MS * 2 ** (streak - 1), USAGE_THROTTLE_MAX_MS);
      await writeUsageThrottle({ tokenHash, until: now + retryAfterMs, streak });
      throw new ClaudeThrottledError("Claude usage failed (HTTP 429).");
    }
    throw new Error(`Claude usage failed (HTTP ${response.status}).`);
  }
  if (throttled !== null) {
    await clearUsageThrottle(tokenHash);
  }
  const usage = usageSchema.parse(await response.json());
  const hasWindows = "five_hour" in usage || "seven_day" in usage || Array.isArray(usage.limits);
  if (!hasWindows && !usage.extra_usage && !usage.seven_day_overage_included)
    throw new Error("Claude returned no recognized usage fields.");
  const windows: UsageWindow[] = [];
  const add = (
    label: string,
    used: number | null | undefined,
    resets: string | null | undefined,
    model?: string,
  ) => {
    if (used == null || windows.some((window) => window.label === label)) return;
    windows.push({
      label,
      usedPercent: Math.min(100, Math.max(0, used)),
      resetsAt: readReset(resets),
      ...(model ? { model } : {}),
    });
  };
  // Claude leaves unused base windows out of its account response.
  for (const [label, value] of [
    ["Five-hour limit", usage.five_hour],
    ["Weekly limit", usage.seven_day],
  ] as const) {
    const unused =
      hasWindows && (value == null || (value.utilization === null && value.resets_at == null));
    add(label, unused ? 0 : value?.utilization, value?.resets_at);
  }
  let reportedModels: string[] | undefined = Array.isArray(usage.limits) ? [] : undefined;
  for (const limit of usage.limits ?? []) {
    const model = limit?.scope?.model?.display_name?.trim().toLowerCase();
    if (!limit || (limit.kind === "weekly_scoped" && !model)) reportedModels = undefined;
    if (limit?.kind !== "weekly_scoped" || !model) continue;
    reportedModels?.push(model);
    // The usage box shows "Weekly · Fable" as "7d fable".
    add(
      `Weekly · ${model.charAt(0).toUpperCase()}${model.slice(1)}`,
      limit.percent,
      limit.resets_at,
      model,
    );
  }
  const extra = usage.extra_usage;
  const result = {
    windows,
    reportedModels,
    includedPercent: usage.seven_day_overage_included?.utilization,
    allowedWindows:
      extra?.is_enabled === true &&
      extra.used_credits != null &&
      extra.monthly_limit != null &&
      extra.used_credits < extra.monthly_limit
        ? ["overage"]
        : [],
  };
  const limited = [
    usage.five_hour?.utilization,
    usage.seven_day?.utilization,
    ...(usage.limits ?? []).map((limit) => limit?.percent),
  ].some((used) => used != null && used >= 100);
  if (!extra?.is_enabled || !limited) return { ...result, credits: null };
  const money = (cents: number) =>
    extra.currency
      ? new Intl.NumberFormat("en-US", {
          style: "currency",
          currency: extra.currency,
        }).format(cents / 100)
      : (cents / 100).toFixed(2);
  return {
    ...result,
    credits: {
      detail:
        extra.used_credits == null
          ? null
          : extra.monthly_limit == null
            ? `${money(extra.used_credits)} spent`
            : `${money(extra.used_credits)} / ${money(extra.monthly_limit)}`,
    },
  };
}

const livePlanSchema = z.object({
  organization: z.object({
    uuid: z.string().nullish(),
    organization_type: z.string().nullish(),
    rate_limit_tier: z.string().nullish(),
  }),
});

// A full login's live plan, read as Claude Code reads it, without a reply. `claude auth status` keeps the plan the
// login signed in with, even after a plan change (#2534). Null when the login can't be read, Claude refuses the read,
// or it names a plan Claude Code doesn't know. A network error throws.
export async function profilePlan(
  profile?: string,
): Promise<{ plan: string; tier: string; org: string | null } | null> {
  const token = await profileToken(profile);
  if (!token) return null;
  const response = await fetch("https://api.anthropic.com/api/oauth/profile", {
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      "anthropic-beta": "oauth-2025-04-20",
      "user-agent": await claudeUserAgent(),
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  const { organization } = livePlanSchema.parse(await response.json());
  const plan = organization.organization_type?.match(
    /^claude_(max|pro|team|enterprise)$/,
  )?.[1];
  if (!plan) return null;
  // Claude Code's `planTier`: `max_5x` or `max_20x` names Max and Ultra apart.
  const max = organization.rate_limit_tier?.match(
    /^default_claude_(max_(?:5|20)x)$/,
  )?.[1];
  const tier =
    plan === "max" ? (max ?? "max_other") : plan === "pro" ? "pro" : "other";
  return { plan, tier, org: organization.uuid ?? null };
}

// Full logins (`profile`) read /api/oauth/usage (including per-model limits like Fable).
// Setup-token-only logins (no `profile`) and expired full logins never send fake /v1/messages pings:
// their bars update passively from real turns (`rate_limit_event`) and keep saved bars in between.
export async function claudeUsage(
  profile?: string,
  previous?: ClaudeUsage,
): Promise<ClaudeUsage | null> {
  if (!profile) return null;
  try {
    return await profileUsage(profile);
  } catch (error) {
    if (previous) {
      return {
        windows: previous.windows,
        credits: previous.credits,
        unconfirmed: true as const,
      };
    }
    if (error instanceof ClaudeThrottledError) throw error;
    return null;
  }
}

export type MacClaude = { email: string; org: string | null };

let macAccountCache: {
  file: string;
  ino: number;
  mtimeMs: number;
  size: number;
  value: MacClaude | null;
} | null = null;

/** The Mac's own Claude login: null when signed out, undefined when Claude is mid-write and the file can't be read. */
export async function localClaudeAccount(): Promise<
  MacClaude | null | undefined
> {
  const file = path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), ".claude.json");
  let stat: { ino: number; mtimeMs: number; size: number };
  try {
    stat = await fs.stat(file);
  } catch {
    macAccountCache = null;
    return null;
  }
  if (
    macAccountCache &&
    macAccountCache.file === file &&
    macAccountCache.ino === stat.ino &&
    macAccountCache.mtimeMs === stat.mtimeMs &&
    macAccountCache.size === stat.size
  )
    return macAccountCache.value;
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    macAccountCache = null;
    return null;
  }
  try {
    const login = z
      .object({
        oauthAccount: z.object({
          emailAddress: z.string(),
          organizationUuid: z.string().nullish(),
        }),
      })
      .safeParse(JSON.parse(text));
    const value = login.success
      ? {
          email: login.data.oauthAccount.emailAddress,
          org: login.data.oauthAccount.organizationUuid ?? null,
        }
      : null;
    macAccountCache = {
      file,
      ino: stat.ino,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      value,
    };
    return value;
  } catch {
    return undefined;
  }
}

const execClaude = (binary: string, args: string[], profile?: string) =>
  windows
    ? execPortableFile(binary, args, {
        env: profileEnv(profile),
        timeoutMs: 30_000,
      })
    : promisify(execFile)(binary, args, {
        env: profileEnv(profile),
        timeout: 30_000,
      });

export async function profileAccount(profile?: string) {
  const binary = claudeBinary();
  if (!binary) throw new Error("Install Claude Code on this computer, then try again.");
  const { stdout } = await execClaude(
    binary,
    ["auth", "status", "--json"],
    profile,
  );
  const status = z
    .object({
      loggedIn: z.literal(true),
      email: z.string().nullish(),
      orgId: z.string().nullish(),
      subscriptionType: z.string().nullish(),
      planTier: z.string().nullish(),
    })
    .parse(JSON.parse(stdout));
  return {
    email: status.email ?? null,
    orgId: status.orgId ?? null,
    plan: status.subscriptionType ?? null,
    tier: status.planTier ?? null,
  };
}

// Anthropic renamed Max 5x to Max and Max 20x to Ultra on 2026-10-30. Claude Code still calls both "max";
// only its plan tier (`max_5x`, `max_20x`) tells them apart.
export function claudePlanName(plan: string | null, tier?: string | null) {
  if (tier === "max_20x") return "Ultra";
  if (tier === "max_5x") return "Max";
  return plan && plan.charAt(0).toUpperCase() + plan.slice(1);
}

export async function signOut(profile: string): Promise<void> {
  const binary = claudeBinary();
  if (binary)
    await execClaude(binary, ["auth", "logout"], profile).catch(() => {});
}

// Every Anthropic reply names the token's organization. Listing models uses no usage.
export async function tokenOrganization(token: string): Promise<string | null> {
  const response = await fetch("https://api.anthropic.com/v1/models?limit=1", {
    headers: {
      authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "anthropic-version": "2023-06-01",
    },
    signal: AbortSignal.timeout(15_000),
  });
  await response.body?.cancel();
  if (response.status === 401)
    throw new SignInAgainError("Claude rejected this login. Sign in again.");
  return response.headers.get("anthropic-organization-id");
}
