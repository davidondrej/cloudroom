import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, chmod, constants, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import type { HostDaemonContributedEnvEntry } from "@cloudroom/host-daemon-contract";
import type { CloudroomUncensoredStatus as UncensoredStatus } from "@cloudroom/sdk";
import { cursorAuthFile, execPortableFile, findCliExecutable, hermesHome, killPortableProcess, readCursorAuth, spawnPortableProcess, tarCommand, userEnvironmentEntries } from "@cloudroom/process-utils";
import { stripLocalHermesConfigYaml } from "@cloudroom/process-utils/local-models";
import { stripCloudroomKimiToml, stripCloudroomYamlProvider } from "@cloudroom/process-utils/cloudroom-inference";
import { rawThreadIdSchema, reasoningLevelSchema, COMPUTER, type ThreadCreateOrigin } from "@cloudroom/domain";
import { z } from "zod";
import { threadCreditMinutesSchema } from "./thread-credits.js";
import type { ServerLogger, WorkSessionDeps } from "../../types.js";
import { readPrimaryHostIdFromDataDir, requirePrimaryHostId } from "../hosts/primary-host.js";
import { resolveBuiltinSkillsRootPath, resolveSharedBuiltinSkillsRootPath } from "../skills/builtin-skills-copy.js";
import { hasSupportedFrontmatterDelimiter, parseFrontmatter } from "../skills/injected-skills.js";
import { reportProviderCliInstallResult, runProviderCliInstall } from "../system/provider-installations.js";
import { macClaudeSignedIn } from "./claude-token.js";
import { CloudroomConnectionError, CloudroomError, type SessionRecord } from "./client.js";
import type { KeySource } from "./protocol.js";
import { macHarnessVersions } from "./harness-versions.js";
import { cancelMcpSignIns, isRemoteMcp, mcpSignInKey, needsMcpSignIn, type McpSignIn, type RemoteMcpServer } from "./mcp-login.js";

export const SANDBOX_PREFIX = "sandbox:";
export const sandboxThread = (coreUrl: string) => coreUrl.startsWith(SANDBOX_PREFIX) ? coreUrl.slice(SANDBOX_PREFIX.length) : null;
export class SandboxAsleep extends Error {}
/** Core could not be reached or could not start, so a command never ran (#4442): a failed connection, a wake's local
 *  backoff or the website's codeless 5xx for a failed start, all codeless with no status or a 5xx. Never a refusal
 *  (signed out, a 4xx, archived, credits, plan limits, Cloud paused: all with a status or a code), nor busy. */
export const coreDown = (error: unknown) => error instanceof CloudroomError && !(error instanceof SandboxBusyError) && !error.code && (error.status === null || error.status >= 500);

/** Only a failed fetch or an interrupted reply. Busy servers and local retry waits also use
 *  CloudroomConnectionError, but neither proves that the connection failed. */
class SandboxTransportError extends CloudroomConnectionError {
  constructor(message: string, cause: unknown, readonly phase: "request" | "response", readonly timedOut: boolean) {
    super(message, cause);
  }
}

/** Only an initial claim failure guarantees the wake never started work. */
export class SandboxBusyError extends CloudroomConnectionError {
  constructor(message: string, readonly beforeClaim: boolean) { super(message); }
}

/** VM commands can explain the last wake failure without turning it into a cached refusal. */
export class SandboxWakeBackoff extends CloudroomConnectionError {
  constructor(retry: string, readonly lastFailure?: string) {
    super(`The cloud sandbox could not start. ${retry}`);
  }
}

/** Show only stable, public text. A cached wait keeps the previous notice. A new refusal
 *  (for example a credit limit) replaces it with the normal step and its own status card. */
export function wakeNotice(error: unknown): string | undefined {
  if (error instanceof SandboxWakeBackoff) return undefined;
  if (cloudPausedError(error)) return "Cloud is paused. Retrying automatically.";
  if (error instanceof SandboxTransportError) return error.timedOut
    ? "Cloudroom took too long to respond. Retrying automatically."
    : "Could not connect to Cloudroom. Retrying automatically.";
  if (error instanceof SandboxBusyError) return "The sandbox is busy. Retrying automatically.";
  if (error instanceof CloudroomError && error.status === null && !error.code) return "Cloudroom is unavailable. Retrying automatically.";
  return "";
}

const reachSchema = z.object({ keys: z.array(z.string()).nullable(), environment: z.string().nullable(), allow_mac: z.boolean(), mac_jobs: z.boolean().optional(), unlockable: z.boolean().optional(), guest: z.boolean().optional() });
class TransferCreditRefusal extends CloudroomError {
  constructor(accountMessage: string, status: number, readonly transferMessage: string) {
    super(accountMessage, status, USAGE_LIMIT);
  }
}

const viewSchema = z.object({
  thread: z.string(), state: z.enum(["new", "awake", "asleep", "archived", "deleted", "failed"]), generation: z.number(),
  issue: z.string().nullable(), origin: z.string().url().optional(), token: z.string().optional(),
  reach: reachSchema.optional().catch(undefined),
  startup: z.object({ source: z.enum(["spare", "image", "template", "backup", "resume", "restart", "reuse"]), duration_ms: z.number().nonnegative() }).optional().catch(undefined),
  /** The sandbox runs on the user's own VPS (ADR 0319). */
  vps: z.boolean().optional(),
});
type View = z.infer<typeof viewSchema>;
// Threads the website started (ADR 0239, 0267): `source` is the automation's own Cloud thread or the thread that
// launched it, and `harness`/`model`/`reasoning` the thread's own agent (ADR 0250).
const runSchema = z.object({ thread: rawThreadIdSchema, project: z.string(), title: z.string().nullable(), session: z.string().regex(/^cr_[A-Za-z0-9_-]{1,80}$/), source: z.string(),
  harness: z.string().nullable().optional().catch(null), model: z.string().nullable().optional().catch(null), reasoning: reasoningLevelSchema.nullable().optional().catch(null),
  // The website's parent link (ADR 20261104-015709); missing from websites before 20261107-093805.
  parent: z.string().nullable().optional().catch(undefined) });
export type AutomationRun = z.infer<typeof runSchema>;
/** A Cloud thread of the account as every computer follows it (#237, web `threadChanges`). */
const threadChangeSchema = z.object({
  thread: rawThreadIdSchema, session: z.string().regex(/^cr_[A-Za-z0-9_-]{1,80}$/), project: z.string(), project_name: z.string().nullable(),
  repository: z.string().nullable(), title: z.string().nullable(), state: z.enum(["open", "archived", "deleted", "local"]), sandbox: z.string().nullable(),
  harness: z.string().nullable(), model: z.string().nullable(), reasoning: z.string().nullable(), parent: z.string().nullable(),
  parent_state: z.enum(["open", "closed"]).nullable(), loop: z.boolean(), experiment: z.boolean().optional(), hidden: z.boolean().optional(), director: z.boolean().optional(), pinned_at: z.string().nullable().optional().default(null), created_at: z.string(), woke_at: z.string().nullable(), updated_at: z.string(),
});
export type ThreadChange = z.infer<typeof threadChangeSchema>;
const threadPageSchema = z.object({ threads: z.array(threadChangeSchema), next: z.string(), more: z.boolean(), recheck_ms: z.number().int().positive().default(3_600_000), recheck_offline_ms: z.number().int().positive().default(600_000) });
export type ThreadPage = z.infer<typeof threadPageSchema>;
const awakeSchema = z.object({
  sandboxes: z.array(z.object({ thread: z.string(), origin: z.string().url(), token: z.string() })),
  runs: z.array(runSchema).catch([]).default([]),
  recheck_ms: z.number().int().min(1_000).max(3_600_000).catch(60_000),
});
export type SandboxAccount = { website: string; userId: string; token: string };
export type AccountRequest = { account: SandboxAccount; signal: AbortSignal };
type AccountKey = Pick<SandboxAccount, "website" | "userId">;
const sameAccount = (a: AccountKey | null | undefined, b: AccountKey) => a?.userId === b.userId && a.website === b.website;
const ACCOUNT_CHANGED = "The Cloudroom account changed. Try again.";
/** Throws when a reset aborted `signal`; a caller's own timeout is left to fail as before. */
const cancelled = (signal: AbortSignal) => { if (signal.reason instanceof CloudroomError) throw signal.reason; };
/** Throws once a reset cancelled `only`, or `account`, just read, is not `only`'s. Call it after the last await before a write. */
const check = (only: AccountRequest, account: SandboxAccount | null) => {
  cancelled(only.signal);
  if (!sameAccount(account, only.account)) throw new CloudroomError(ACCOUNT_CHANGED);
};
export type SandboxConnection = { url: string; token: string };
export type SandboxTrigger = "app_launch" | "app_activity" | "composer" | "thread_typing" | "thread_view" | "restore_retry" | "teleport_local";
/** Why a sleeping thread wakes before any work is sent: the user opened it or started typing (ADR 0176), a background
 *  restore retry (`restore_retry`), or work leaving Cloud (`teleport_local`). */
export type SandboxWakeTrigger = Extract<SandboxTrigger, "thread_typing" | "thread_view" | "restore_retry" | "teleport_local">;
type FirstWake = { target?: "vps" | "cloud"; launch?: ThreadCreateOrigin; launcher?: string; harness?: string; environment_id?: string | null };
/** Logins the website keeps for every sandbox of an account (ADR 0145). */
export type SandboxLogin = "claude" | "codex" | "pi" | "github" | "cursor" | "opencode" | "mcp" | "hermes" | "devin" | "kimi" | "antigravity" | "openclaw" | "agent-zero" | "omp" | "a0lite";
/** GitHub projects also name their repository and cloud folder, so the website can build a template. */
export type SandboxProject = { id: string; repository: string | null; folder: string };
const RECHECK_MS = 60_000;
/** A website 5xx usually means Cloud is down (status null, so callers answer 503). These routes keep it: the website
 *  answered, say a Snippets storage error, and only a dropped connection is a 503 (#3791). */
const KEEPS_5XX = new Set(["gitlab", "snippets", "connectors"]);
const MODE_RECHECK_MS = 5 * 60_000;
const WARM_RECHECK_MS = 5 * 60_000;
const CLOUD_LOGINS_RECHECK_MS = 15 * 60_000;
const AUTOMATIONS_LIST_CACHE_MS = 15 * 60_000;
const AUTOMATIONS_SETTINGS_CACHE_MS = 10 * 60_000;
const DEEPAPI_RECHECK_MS = 30 * 60_000;
const recheckMsSchema = z.number().int().min(30_000).max(3_600_000).optional().catch(undefined);
const renewalPlanSchema = z.enum(["pro", "super", "ultra", "business", "subscription"]);
const AUTOMATION_MUTATIONS = new Set(["create", "update", "delete", "run", "archived", "hook", "unhook", "env"]);
const DEEPAPI_FOLDER = () => join(homedir(), ".deepapi");
const DEEPAPI_MARK = "# Added by Cloudroom.";
const DEEPAPI_CMD_MARK = ":: Added by Cloudroom.";
/** The files DeepAPI's own installer writes, `env` for bash and zsh and `env.ps1` for PowerShell, marked with the
 *  Cloudroom account the key belongs to. */
function deepapiFiles(userId: string): Record<string, (key: string) => string> {
  const mark = `${DEEPAPI_MARK} Account ${userId}. Settings → General → DeepAPI turns it off.`;
  return {
    env: key => `${mark}\nexport DEEPAPI_API_BASE_URL="https://deepapi.co"\nexport DEEPAPI_API_KEY="${key}"\nexport PATH="$HOME/.deepapi:$PATH"\n`,
    ...(process.platform === "win32" ? { "env.ps1": (key: string) => `${mark}\r\n$env:DEEPAPI_API_BASE_URL = 'https://deepapi.co'\r\n$env:DEEPAPI_API_KEY = '${key}'\r\n$env:Path = "$HOME\\.deepapi;$env:Path"\r\n` } : {}),
  };
}

/** Installs or removes the bundled `deepapi` CLI next to `~/.deepapi/env`. Never overwrites a user's own CLI. */
async function syncDeepapiCli(enabled: boolean): Promise<void> {
  const folder = DEEPAPI_FOLDER();
  const win = process.platform === "win32";
  const targets = win
    ? [{ name: "deepapi.ps1", mark: DEEPAPI_MARK, mode: 0o600 }, { name: "deepapi.cmd", mark: DEEPAPI_CMD_MARK, mode: 0o600 }]
    : [{ name: "deepapi", mark: DEEPAPI_MARK, mode: 0o700 }];
  if (!enabled) {
    await Promise.all(targets.map(({ name, mark }) => readFile(join(folder, name), "utf8")
      .then(text => text.includes(mark) ? rm(join(folder, name), { force: true }) : undefined, () => undefined)));
    return;
  }
  const binDir = (() => {
    try { return join(resolveSharedBuiltinSkillsRootPath(resolveBuiltinSkillsRootPath()), "deepapi", "bin"); }
    catch { return null; }
  })();
  if (!binDir) return;
  const payloads: Record<string, string | null> = win
    ? {
        "deepapi.ps1": await readFile(join(binDir, "deepapi.ps1"), "utf8").then(s => `${s.trimEnd()}\r\n${DEEPAPI_MARK}\r\n`, () => null),
        "deepapi.cmd": `@echo off\r\n${DEEPAPI_CMD_MARK}\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0deepapi.ps1" %*\r\n`,
      }
    : {
        deepapi: await readFile(join(binDir, "deepapi"), "utf8").then(s => `${s.trimEnd()}\n${DEEPAPI_MARK}\n`, () => null),
      };
  await mkdir(folder, { recursive: true, mode: 0o700 });
  for (const { name, mark, mode } of targets) {
    const content = payloads[name];
    if (!content) continue;
    const file = join(folder, name);
    const existing = await readFile(file, "utf8").catch(() => null);
    if (existing === content) {
      if (!win) await chmod(file, mode).catch(() => undefined);
      continue;
    }
    if (existing !== null && !existing.includes(mark)) continue;
    if (existing !== null) await rm(file, { force: true });
    await writeFile(file, content, { mode, flag: "wx" }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    if (!win) await chmod(file, mode).catch(() => undefined);
  }
}
// After "Run now": check the awake list every 2 s for 90 s, so the run's new thread shows within seconds.
const SOON_MS = 2_000, SOON_FOR_MS = 90_000;
const insideLoginLock = new AsyncLocalStorage<true>();
const PRELOAD_BATCH = 10, PRELOADS_PER_HOUR = 30, PRELOAD_AGAIN_MS = 3_600_000;
const placeOf = (thread: string, project: SandboxProject) => ({ thread, project: project.id, ...(project.repository ? { repository: project.repository, folder: project.folder } : {}) });
export type CloudQueue = { position: number; total: number; regionBlocked: boolean };
/** Metal low-capacity reservation (ADR 20261124-103714): non-null only when this account's tier is currently paused. */
export type CloudCapacity = "paid" | "priority";
/** The account's Cloud Credits in the rolling 30 days (ADR 0307), for the sidebar card; null credits while metering is stale. */
/** Plan credits used this credit period, when they refill (ADR 20261108-142517; null from older websites), and credits
 *  left in live packs (ADR 0317): 0 from older websites. */
export type PlanUsage = { plan: string; credits: number | null; creditsLimit: number; resetsAt: string | null; extraCredits: number; extraCreditsTotal: number; callEligible?: boolean;
  /** Free's new Cloud threads left this month and in the rolling hour, null when uncapped or from older websites (scans fit in them, #2645). */
  threadsLeft?: number | null; threadsHourLeft?: number | null };
/** A thread family burning credits fast, shown under its top thread in the sidebar (docs/scopes/credit-burn.md): credits
 *  in the last hour, and how many subagents used most of them (0: the thread itself did). */
export type CreditBurn = { credits: number; subagents: number; programs?: string[] };
const burningSchema = z.array(z.object({ thread: z.string(), credits: z.number(), hot: z.boolean(), subagents: z.number(), burst: z.boolean().optional(), programs: z.array(z.string()).optional() })).catch([]);
const creditRefundNoticeSchema = z.object({
  id: z.string().min(1),
  thread_id: z.string().min(1),
  kind: z.enum(["gpu_preempt", "sandbox_wake", "sandbox_frozen", "sandbox_crashed", "sandbox_locked"]),
  reason: z.string().min(1),
  credits: z.number().int().positive(),
  detail: z.string(),
  at: z.string().min(1),
});
export type CreditRefundNotice = z.infer<typeof creditRefundNoticeSchema>;
const creditRefundsSchema = z.array(creditRefundNoticeSchema).catch([]);
/** The website's `secrets` answer for a thread's sandbox (web/app/api/desktop/sandboxes/route.ts). */
const secretsAnswerSchema = z.object({ secrets: z.array(z.string()).nullable(), keys: z.array(z.string()).nullable().optional(), allow_mac: z.boolean().optional(), mac_jobs: z.boolean().optional(), found: z.boolean().optional(), environment: z.string().nullable().optional(), unlockable: z.boolean().optional(), guest: z.boolean().optional() });
type SecretsAnswer = z.infer<typeof secretsAnswerSchema>;
/** What the sandbox a thread runs in may reach (`sandboxReach`). `macJobs`: its own Mac access or the user's thread-only
 *  grant (#4236); it and `unlockable` come from websites that say. `guest`: a teammate may steer it (web/lib/org-guests.ts),
 *  from websites since #5871, only when set. */
export type SandboxReach = { keys: string[] | null; environment: string | null; allowMac: boolean; macJobs?: boolean; unlockable?: boolean; guest?: boolean };
/** How long a confirmed answer's Mac access stands after it was asked: a teammate typing in a thread takes it away
 *  mid-wake, and the website waits as long before it delivers their message (`MAC_KEEP_MS` in
 *  web/lib/thread-metadata.ts). As the Mac helpers' `SCOPE_KEEP`; change them together. */
const REACH_KEEP_MS = 5_000;
/** When a question was sent, by the wall clock, which goes on while the Mac sleeps, and `performance.now()`, which never
 *  goes back. */
type Asked = { at: number; tick: number };
const askedNow = (): Asked => ({ at: Date.now(), tick: performance.now() });
/** A wake's or lookup's view: its reach holds keys and the environment, never Mac access past `lasting`. */
const SEEN: Asked = { at: 0, tick: -Infinity };
const standing = ({ at, tick }: Asked) => Date.now() - at >= 0 && Date.now() - at < REACH_KEEP_MS && performance.now() - tick < REACH_KEEP_MS;
/** All attempts and backoffs share one budget inside the 17 s `threadRequest` deadline (#4153). */
const SECRETS_TIMEOUT_MS = 15_000;
const SECRETS_RETRY_MS = [250, 500] as const;
const CONFIRMED_REACH_LIMIT = 500;
const transientSecretsError = (error: unknown, signal: AbortSignal): boolean =>
  !signal.aborted && (
    error instanceof CloudroomConnectionError
    || (error instanceof CloudroomError && (error.status === null || error.status === 408 || error.status === 429 || error.status >= 500))
  );
/** A transfer can stop waiting without cancelling another caller's preload or wake. */
function waitForTransfer<T>(pending: Promise<T>, signal: AbortSignal, onCancel?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => { onCancel?.(); reject(signal.reason); };
    signal.addEventListener("abort", stop, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    if (signal.aborted) stop();
  });
}
export function waitWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
/** The switch in Settings → General → DeepAPI (ADR 20261115-235507), and its daily cap in percent of the plan. */
export type DeepapiState = { enabled: boolean; capPercent?: number };
const USAGE_LIMIT = "cloud_usage_limit";
const AGENT_LIMIT = "cloud_agent_limit";
/** A plan's new Cloud threads per hour or per 24 hours are used up (website ADR 20261124-183700): it frees up by itself. */
const THREAD_LIMIT = "cloud_thread_limit";
/** A plan's concurrent Cloud threads cap is reached (ADR 20261124-103714): running threads keep working. */
const CONCURRENT_LIMIT = "cloud_concurrent_limit";
/** Metal pool is near capacity and reserving slots for higher plans (ADR 20261124-103714). */
const CAPACITY_LIMIT = "cloud_capacity_reserved";
/** Free's shared daily budget is spent: like the limits above, the website refused before starting the sandbox. */
export const BUDGET_LIMIT = "cloud_budget_limit";
/** A VPS container was deleted on the user's server with no saved copy: stop retrying every 5 minutes. */
export const VPS_MISSING = "vps_missing";
const CLOUD_QUEUE = "cloud_queue";
/** An outage holds the thread, and it has an older copy it can continue from instead (ADR 20261113-202742). */
const OUTAGE_CHOICE = "sandbox_outage";
export const CLOUD_REGION = "cloud_region";
/** A wake the website holds until the sandbox's server can take it (web/lib/sandboxes.ts): restarting, restoring,
 *  repairing, full, or an outage. The thread shows the website's words as a notice, never an error, and tries again each minute. */
/** The website's database can't answer: an outage, or planned work like a Postgres upgrade (web/lib/model.ts). */
const CLOUD_PAUSED = "cloud_paused";
export const cloudPausedError = (error: unknown) => error instanceof CloudroomError && error.code === CLOUD_PAUSED;
export type CloudRestoreProgress = { state: "queued" | "running"; doneMb: number; totalMb: number; pct: number; queuePos?: number };
const parseRestoreProgress = (raw: unknown): CloudRestoreProgress | null => {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.state !== "queued" && r.state !== "running") return null;
  const n = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  const doneMb = n(r.done_mb), totalMb = n(r.total_mb), pct = n(r.pct), queuePos = n(r.queue_pos);
  if (doneMb === null || totalMb === null || pct === null) return null;
  return { state: r.state, doneMb, totalMb, pct: Math.min(100, Math.round(pct)), ...(queuePos !== null ? { queuePos } : {}) };
};

const WAIT_CODES = new Set(["sandbox_restarting", "sandbox_restoring", "sandbox_repairing", "sandbox_full", OUTAGE_CHOICE, CLOUD_PAUSED]);
const TRANSIENT_WAITS = new Set(["sandbox_restarting", "sandbox_repairing", "sandbox_full"]);
/** The website no longer has this sign-in's token: it was signed out there, or the password was reset. */
export const SIGNED_OUT = "desktop_signed_out";
export const startRefused = (error: unknown): error is CloudroomError & { code: string } => error instanceof CloudroomError && [USAGE_LIMIT, AGENT_LIMIT, THREAD_LIMIT, CONCURRENT_LIMIT, CAPACITY_LIMIT, CLOUD_QUEUE, CLOUD_REGION].includes(error.code ?? "");
// The Mac's skills and global instructions that sandboxes receive, one way (docs/scopes/sandboxes.md).
const SKILL_ROOTS = [".agents/skills", ".claude/skills", ".codex/skills", ".pi/agent/skills", ".cloudroom/skills"];
// Claude Code keeps Team/Enterprise org skills in `synced/<account>/<skill>` and loads them only through its claude.ai
// account sync, which Cloud sandboxes lack. Cloud gets them as plain `.claude/skills/<skill>` (#4053).
const SYNCED_SKILLS = ".claude/skills/synced";
const INSTRUCTION_FILES = [".claude/CLAUDE.md", ".codex/AGENTS.md", ".pi/agent/AGENTS.md", ".config/opencode/AGENTS.md"];
const uploadsSchema = z.object({ userId: z.string(), logins: z.record(z.string(), z.string()) });
const CONFIG_LIMIT = 45 * 1024 * 1024;
const CONFIG_TAR_LIMIT = 4 * CONFIG_LIMIT;
const CONFIG_TAR_BUDGET = CONFIG_TAR_LIMIT - 1024 * 1024;
const CONFIG_TAR_TIMEOUT_MS = 60_000;
// Mac-built dependency and cache folders: useless on Linux, and tens of thousands of files that made tar time out (#214).
const CONFIG_SKIP_DIRS = new Set([".venv", "venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".next", ".turbo"]);
const configSkipped = (name: string, isDir: boolean) => [".git", "node_modules", ".DS_Store"].includes(name) || (isDir && CONFIG_SKIP_DIRS.has(name));
const codexAuthPath = () => join(process.env.CODEX_HOME || join(homedir(), ".codex"), "auth.json");
export const hasMacCodexLogin = () => access(codexAuthPath()).then(() => true, () => false);
/** Zero-process check for a local `gh` login on github.com; returns the handle when present in hosts.yml, never tokens. */
export async function macGithubLogin(): Promise<{ found: boolean; user: string | null }> {
  if (!findCliExecutable("gh")) return { found: false, user: null };
  if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) return { found: true, user: null };
  const text = await readFile(ghHostsPath(), "utf8").catch(() => "");
  return text ? parseGhHostsLogin(text) : { found: false, user: null };
}
/** A fingerprint of this Mac's Codex login file, or null without one: it changes whenever Codex renews or signs in. */
export const macCodexDigest = () => readFile(codexAuthPath()).then(file => createHash("sha256").update(file).digest("hex"), () => null);
/** Codex rewrites the file when it renews the same account. Only the account ID identifies its model list. */
export async function macCodexCatalogLogin() {
  const path = codexAuthPath();
  const { mtimeMs } = await stat(path);
  const auth = JSON.parse(await readFile(path, "utf8")) as { tokens?: { account_id?: string } };
  return { mtimeMs, accountId: auth.tokens?.account_id };
}
/** What `codex logout` does, for a Mac without the Codex CLI. */
export const removeMacCodexLogin = () => rm(codexAuthPath(), { force: true });

/** The account's cloud Claude login while this Mac's Claude Code is signed out (ADR 0175). */
let cloudClaude: Record<string, string> | null = null;
/** Variables that sign in Local Claude threads with it. The Mac's Keychain and terminal `claude` stay untouched. */
export const cloudClaudeEnvironment = (): HostDaemonContributedEnvEntry[] => Object.entries(cloudClaude ?? {})
  .map(([name, value]) => ({ name, value, source: { core: "machine-environment" }, reason: "Cloud Claude login" }));
// Same variables as Core's (core/src/runtime/claude.rs): Claude prefers an API key over a token, so pass only one.
function claudeVariables(value: string): Record<string, string> | null {
  const { token, plan, apiKey } = JSON.parse(value) as Record<string, unknown>;
  if (typeof apiKey === "string" && apiKey) return { ANTHROPIC_API_KEY: apiKey };
  if (typeof token !== "string" || !token) return null;
  return { CLAUDE_CODE_OAUTH_TOKEN: token, ...(typeof plan === "string" && plan ? { CLAUDE_CODE_SUBSCRIPTION_TYPE: plan } : {}) };
}

type CodexLoginStopReason = "timed_out" | "cancelled";
export type CodexLoginErrorCode = "timed_out" | "cancelled" | "login_failed";

/** Why `codex login` failed: timeout, browser cancel, `forced_login_method = "api"`, or Codex's own last line. */
export function codexLoginFailure(output: string, stopReason: CodexLoginStopReason | null = null): string {
  if (stopReason === "timed_out") {
    return "Codex sign-in timed out waiting for your browser. Click Connect to try again, or copy the link into another browser.";
  }
  const clean = output.replace(/\x1b\[[0-9;]*m/g, "");
  if (clean.includes("ChatGPT login is disabled")) {
    const config = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "config.toml");
    return `Codex on this ${COMPUTER} only allows API-key login, but Cloudroom needs ChatGPT sign-in. Remove \`forced_login_method = "api"\` from ${config}, then click Connect again. If the file is locked, run \`chflags nouchg ${config}\` first.`;
  }
  if (clean.includes("Login cancelled")) {
    return "Codex sign-in was cancelled in your browser. Click Connect to try again.";
  }
  const last = clean.trim().split("\n").at(-1)?.trim().slice(0, 300);
  return last ? `Codex sign-in failed: ${last}` : "Codex sign-in did not finish. Click Connect to try again.";
}
/** Why `codex login` exited 0 but left no auth.json: config.toml keeps the login in the Keychain (#114). Only the
 *  top-level key counts, as in Codex. Never reads the Keychain itself: that pops up a macOS password prompt. */
async function codexKeychainHint(): Promise<string | null> {
  if (await hasMacCodexLogin()) return null;
  const config = join(dirname(codexAuthPath()), "config.toml");
  const topLevel = (await readFile(config, "utf8").catch(() => "")).split(/^\s*\[/m)[0] ?? "";
  if (!/^\s*(["']?)cli_auth_credentials_store\1\s*=\s*(["'])(keyring|auto)\2/m.test(topLevel)) return null;
  return `Codex keeps its login in the ${process.platform === "darwin" ? "Keychain" : "system keyring"}, where Cloudroom can't read it. Set \`cli_auth_credentials_store = "file"\` in ${config}, then click Connect again.`;
}

const MAC_CODEX_LOGIN_TIMEOUT_MS = 10 * 60_000;
const MAC_CODEX_INSTALL_STALE_MS = 20_000;
const MAC_CODEX_FINISHED_TTL_MS = 2 * 60_000;

/** `installingSince` is set while a missing Codex installs before sign-in, in ms since 1970. */
type MacCodexLogin = {
  child: ChildProcess | null;
  url: string | null;
  error: string | null;
  errorCode: CodexLoginErrorCode | null;
  done: boolean;
  installingSince: number | null;
  startedAt: number;
  lastSeenAt: number;
  finishedAt: number | null;
  stopReason: CodexLoginStopReason | null;
  cloudCopied: boolean;
  /** The upload of this login to Cloud while it runs, so other status checks wait for it. */
  cloudCopy: Promise<void> | null;
  reported: boolean;
  /** Cloud Connect started or joined this sign-in. */
  cloud: boolean;
  /** `error` is the Keychain hint (#114). */
  keychain: boolean;
};
let macCodexLoginRun: MacCodexLogin | null = null;
// Most Windows PCs have no Node, so npm would fail there (#475).
const codexInstallHint = () => process.platform === "win32" ? "Install it in PowerShell with `irm https://chatgpt.com/codex/install.ps1 | iex`" : "Install it with `npm i -g @openai/codex`";
const codexMissing = () => `Codex is not installed on this ${COMPUTER}.${process.platform === "darwin" ? " Cloudroom never runs the copy inside Codex.app or ChatGPT.app." : ""} ${codexInstallHint()}, then click Connect again.`;

let codexInstall: Promise<void> | null = null;
/** Installs Codex on this Mac with the provider's own installer, the one Local threads use. A sign-in started after a
 *  cancel joins the install still running, instead of queueing a second one that fails once Codex is there. */
function installMacCodex(deps: WorkSessionDeps): Promise<void> {
  codexInstall ??= runMacCodexInstall(deps).finally(() => { codexInstall = null; });
  return codexInstall;
}

async function runMacCodexInstall(deps: WorkSessionDeps): Promise<void> {
  const started = Date.now();
  const events = await runProviderCliInstall(deps, { hostId: requirePrimaryHostId(deps), provider: "codex", actionKind: "install" });
  const summary = reportProviderCliInstallResult({
    provider: "codex",
    trigger: events.filter(event => event.type === "started").length > 1 ? "repair" : "codex_connect",
    action: "install",
    startedAt: started,
    events,
  });
  if (!summary.ok) throw new Error(summary.message ?? "The installer failed");
}

/** Runs `codex login` on this Mac. Codex opens the default browser and saves the login itself; one run at a time, 10 minutes at most.
 *  No Codex found means not installed: a bare `codex` could reach the one inside Codex.app through PATH (#96). A missing Codex is
 *  installed first, and the run reports the install while it lasts, never a silent wait (ADR 20261111-123959). */
export function startMacCodexLogin(deps: WorkSessionDeps): MacCodexLogin {
  if (macCodexLoginRun && !macCodexLoginRun.done) {
    macCodexLoginRun.lastSeenAt = Date.now();
    return macCodexLoginRun;
  }
  const now = Date.now();
  const run: MacCodexLogin = {
    child: null, url: null, error: null, errorCode: null, done: false, installingSince: null,
    startedAt: now, lastSeenAt: now, finishedAt: null, stopReason: null, cloudCopied: false, cloudCopy: null, reported: false, cloud: false, keychain: false,
  };
  macCodexLoginRun = run;
  const codex = findCliExecutable("codex");
  if (codex) {
    runCodexLogin(run, codex, deps);
    return run;
  }
  run.installingSince = now;
  installMacCodex(deps).then(() => {
    run.installingSince = null;
    // Cancelled while installing: the install stays, the sign-in doesn't start.
    if (macCodexLoginRun !== run || run.stopReason !== null) return;
    // No screen is still watching after a slow install: skip opening a stray browser tab.
    if (Date.now() - run.lastSeenAt > MAC_CODEX_INSTALL_STALE_MS) {
      Object.assign(run, { stopReason: "cancelled" as const, done: true, finishedAt: Date.now() });
      return;
    }
    const installed = findCliExecutable("codex");
    if (installed) runCodexLogin(run, installed, deps);
    else Object.assign(run, { done: true, finishedAt: Date.now(), errorCode: "login_failed" as const, error: codexMissing() });
  }, (error: unknown) => {
    if (macCodexLoginRun !== run || run.stopReason !== null) return;
    const reason = (error instanceof Error ? error.message : String(error)).trim().replace(/[^.!?]$/, "$&.");
    Object.assign(run, { installingSince: null, done: true, finishedAt: Date.now(), errorCode: "login_failed" as const, error: `Codex could not be installed on this ${COMPUTER}: ${reason} Try again.` });
  });
  return run;
}

function runCodexLogin(run: MacCodexLogin, codex: string, deps: WorkSessionDeps): void {
  // Own the timeout so Windows `taskkill` (exit code 1) records a timeout instead of dumping Codex's last stdout line.
  const child = spawnPortableProcess({ command: codex, args: ["login"], stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  run.child = child;
  const timer = setTimeout(() => {
    if (run.done || run.stopReason !== null) return;
    run.stopReason = "timed_out";
    void killPortableProcess(child, "SIGTERM");
  }, MAC_CODEX_LOGIN_TIMEOUT_MS);
  timer.unref?.();
  let output = "";
  const read = (chunk: Buffer) => {
    if (run.done || run.stopReason !== null) return;
    output += chunk.toString();
    const match = output.replace(/\x1b\[[0-9;]*m/g, "").match(/https:\/\/auth\.openai\.com\/\S+(?=\s)/);
    if (match) run.url = match[0];
  };
  child.stdout?.on("data", read);
  child.stderr?.on("data", read);
  child.on("error", (error: NodeJS.ErrnoException) => {
    clearTimeout(timer);
    if (run.stopReason === "cancelled") { run.done = true; run.finishedAt = Date.now(); return; }
    run.done = true;
    run.finishedAt = Date.now();
    run.errorCode = "login_failed";
    run.error = error.code === "ENOENT" ? codexMissing() : `Codex sign-in could not start: ${error.message}`;
  });
  child.on("exit", async code => {
    clearTimeout(timer);
    // Codex exits 0 with its login in the Keychain too, leaving no auth.json (#114). Checked before the run reads as done,
    // so no status check takes it as signed in.
    const open = () => code === 0 && run.stopReason === null && !run.done;
    const hint = open() ? await codexKeychainHint() : null;
    if (hint && open()) Object.assign(run, { errorCode: "login_failed" as const, error: hint, keychain: true });
    run.done = true;
    run.finishedAt = Date.now();
    if (run.stopReason === "cancelled") return;
    if (run.stopReason === "timed_out" || code !== 0) {
      const timedOut = run.stopReason === "timed_out";
      run.errorCode ??= timedOut ? "timed_out" : output.includes("Login cancelled") ? "cancelled" : "login_failed";
      run.error ??= codexLoginFailure(code === null && !timedOut ? "" : output, run.stopReason);
      return;
    }
    const localHostId = deps.config?.dataDir
      ? readPrimaryHostIdFromDataDir({ dataDir: deps.config.dataDir })
      : null;
    if (localHostId) {
      deps.lifecycleDedupers?.providerModelCatalogs.markProviderStale(localHostId, "codex");
      deps.hub?.notifyHost(localHostId, ["provider-model-catalog-changed"]);
    }
  });
}
/** The current `codex login` run; finished runs stay readable briefly so concurrent pollers don't miss the result. */
export function macCodexLogin(): MacCodexLogin | null {
  const run = macCodexLoginRun;
  if (!run) return null;
  if (!run.done) {
    run.lastSeenAt = Date.now();
    return run;
  }
  if (run.stopReason === "cancelled" || (run.finishedAt !== null && Date.now() - run.finishedAt > MAC_CODEX_FINISHED_TTL_MS)) {
    macCodexLoginRun = null;
    return null;
  }
  return run;
}
export function cancelMacCodexLogin(): void {
  const run = macCodexLoginRun;
  if (!run) return;
  run.stopReason = "cancelled";
  run.done = true;
  run.finishedAt = Date.now();
  macCodexLoginRun = null;
  if (run.child) void killPortableProcess(run.child, "SIGTERM");
}

/** Whether OpenAI just accepted this Mac's Codex login, which Codex renews on the way. Any doubt (no Codex, offline, too
 *  slow) is a no: an unproven login could replace a better one in Cloud. An API key has nothing to renew. */
export async function macCodexLoginWorks(): Promise<boolean> {
  try {
    const login = JSON.parse(await readFile(codexAuthPath(), "utf8")) as { OPENAI_API_KEY?: unknown; tokens?: { access_token?: unknown } };
    if (!login.tokens?.access_token) return Boolean(login.OPENAI_API_KEY);
  } catch { return false; }
  // Never a bare `codex` PATH lookup (#96).
  const codex = findCliExecutable("codex");
  if (!codex) return false;
  return new Promise(resolve => {
    const child = spawnPortableProcess({ command: codex, args: ["app-server"], stdio: ["pipe", "pipe", "ignore"], timeout: 20_000, windowsHide: true });
    let settled = false;
    const end = (works: boolean) => { if (settled) return; settled = true; resolve(works); killPortableProcess(child, "SIGTERM"); };
    const send = (message: object) => child.stdin?.write(`${JSON.stringify(message)}\n`);
    child.stdin?.on("error", () => end(false));
    child.on("error", () => end(false));
    child.on("exit", () => end(false));
    let buffer = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buffer += chunk.toString();
      for (let at; (at = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(at + 1)) {
        let message: { id?: unknown; result?: { account?: { type?: unknown } | null; rateLimits?: unknown } };
        try { message = JSON.parse(buffer.slice(0, at)); } catch { continue; }
        if (message.id === 1) {
          send({ method: "initialized" });
          // Codex renews the token itself and saves it; a rejected renewal reports no account.
          send({ id: 2, method: "account/read", params: { refreshToken: true } });
        }
        if (message.id === 2) {
          const type = message.result?.account?.type;
          if (type === "chatgpt") send({ id: 3, method: "account/rateLimits/read", params: {} });
          else end(type === "apiKey");
        }
        if (message.id === 3) end(Boolean(message.result?.rateLimits));
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "cloudroom", version: "1" } } });
  });
}

function contentDigest(tar: Buffer): string {
  const hash = createHash("sha256");
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0;) {
    const end = at + 512 + Math.ceil(Number.parseInt(tar.toString("latin1", at + 124, at + 136).replace(/\0/g, "").trim() || "0", 8) / 512) * 512;
    hash.update(tar.subarray(at, at + 136)).update(tar.subarray(at + 156, end));
    at = end;
  }
  return hash.digest("hex");
}

/** OpenCode's data folders on this computer. Respects explicit XDG_DATA_HOME without falling through to ~/.local/share. */
function opencodeDataDirs(): string[] {
  const xdg = process.env.XDG_DATA_HOME?.trim();
  if (xdg) return [join(xdg, "opencode")];
  const dirs: string[] = [];
  const add = (dir: string) => { if (!dirs.includes(dir)) dirs.push(dir); };
  if (process.platform === "win32" && process.env.LOCALAPPDATA?.trim()) add(join(process.env.LOCALAPPDATA.trim(), "opencode"));
  add(join(homedir(), ".local", "share", "opencode"));
  return dirs;
}

/** OpenCode 1 keeps its logins in auth.json. OpenCode 2 keeps them in its database and exports them as a JSON array,
 *  kept byte for byte so a sandbox's unchanged export matches it (ADR 0172). */
export async function macOpencodeLogin(): Promise<string | null> {
  const binary = findCliExecutable("opencode");
  const version = (await macHarnessVersions()).opencode;
  const exportV2 = async () =>
    binary
      ? (await execPortableFile(binary, ["auth", "export", "--standalone"], { timeoutMs: 20_000, maxBuffer: 1024 * 1024 }).catch(() => null))?.stdout ?? null
      : null;
  let value: string | null = null;
  if (binary && version && !version.startsWith("1.")) {
    value = await exportV2();
  } else {
    for (const dir of opencodeDataDirs()) {
      value = await readFile(join(dir, "auth.json"), "utf8").catch(() => null);
      if (value) break;
    }
    // If version detection timed out or missed OpenCode 2, still try exporting when no v1 auth.json exists.
    if (!value && binary && !version) value = await exportV2();
  }
  try { const parsed: unknown = value && JSON.parse(value); return parsed && (!Array.isArray(parsed) || parsed.length) ? value : null; } catch { return null; }
}

/** Parses JSON or JSONC (line/block comments and trailing commas) without altering string literals. */
function parseJsonc(text: string): unknown {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let stripped = "";
  let inString = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]!;
    if (inString) {
      stripped += ch;
      if (ch === "\\" && i + 1 < src.length) { stripped += src[++i]!; }
      else if (ch === "\"") { inString = false; }
      continue;
    }
    if (ch === "\"") { inString = true; stripped += ch; continue; }
    if (ch === "/" && src[i + 1] === "/") {
      while (i + 1 < src.length && src[i + 1] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i += 1;
      i += 1;
      continue;
    }
    stripped += ch;
  }
  let clean = "";
  inString = false;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i]!;
    if (inString) {
      clean += ch;
      if (ch === "\\" && i + 1 < stripped.length) { clean += stripped[++i]!; }
      else if (ch === "\"") { inString = false; }
      continue;
    }
    if (ch === "\"") { inString = true; clean += ch; continue; }
    if (ch === ",") {
      let j = i + 1;
      while (j < stripped.length && /\s/.test(stripped[j]!)) j += 1;
      if (stripped[j] === "}" || stripped[j] === "]") continue;
    }
    clean += ch;
  }
  return JSON.parse(clean);
}

async function opencodeConfigPaths(): Promise<string[]> {
  const paths: string[] = [];
  const addDir = (dir: string) => {
    for (const file of [join(dir, "opencode.json"), join(dir, "opencode.jsonc")]) {
      if (!paths.includes(file)) paths.push(file);
    }
  };
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  let base = join(xdg || join(homedir(), ".config"), "opencode");
  if (!xdg && process.platform === "win32") {
    // Pick the first existing Windows config directory rather than merging unrelated profiles.
    const candidates = [
      base,
      ...(process.env.APPDATA?.trim() ? [join(process.env.APPDATA.trim(), "opencode")] : []),
      ...(process.env.LOCALAPPDATA?.trim() ? [join(process.env.LOCALAPPDATA.trim(), "opencode")] : []),
    ];
    for (const dir of candidates) {
      const hasConfig = await Promise.all([join(dir, "opencode.json"), join(dir, "opencode.jsonc")].map(file => access(file).then(() => true, () => false)));
      if (hasConfig.some(Boolean)) { base = dir; break; }
    }
  }
  addDir(base);
  // Match OpenCode's own precedence: base config -> OPENCODE_CONFIG -> OPENCODE_CONFIG_DIR.
  const customFile = process.env.OPENCODE_CONFIG?.trim();
  if (customFile && !paths.includes(customFile)) paths.push(customFile);
  const customDir = process.env.OPENCODE_CONFIG_DIR?.trim();
  if (customDir && customDir !== base) addDir(customDir);
  return paths;
}

const OPENCODE_LOCAL_PROVIDERS = new Set(["ollama", "lmstudio", "lm-studio", "llamacpp", "llama.cpp", "mlx", "localai", "local"]);

/** True when a URL targets loopback, Docker host, .local, or an RFC1918/link-local LAN address unreachable from Cloud. */
function isLocalOrLanUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("{") || trimmed.startsWith("$")) return false;
  try {
    const host = new URL(trimmed.includes("://") ? trimmed : `http://${trimmed}`).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return (
      host === "localhost" ||
      host === "0.0.0.0" ||
      host === "::1" ||
      host === "::" ||
      host === "host.docker.internal" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.startsWith("127.") ||
      host.startsWith("10.") ||
      host.startsWith("192.168.") ||
      host.startsWith("169.254.") ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      /^(fc|fd|fe[89ab])[0-9a-f]{2}:/i.test(host)
    );
  } catch {
    return false;
  }
}

function opencodeEntryUrls(obj: Record<string, unknown>): string[] {
  const options = record(obj.options);
  const apiObj = record(obj.api);
  return [options.baseURL, options.baseUrl, options.url, obj.api, apiObj.url, apiObj.baseURL, apiObj.baseUrl, obj.baseURL, obj.baseUrl, obj.url]
    .filter((v): v is string => typeof v === "string" && v.trim() !== "");
}

function opencodeProviderUrls(entry: Record<string, unknown>): string[] {
  const urls = opencodeEntryUrls(entry);
  for (const model of Object.values(record(entry.models))) {
    urls.push(...opencodeEntryUrls(record(model)));
  }
  return urls;
}

function isLocalOpencodeProvider(name: string, entry: unknown): boolean {
  const obj = record(entry);
  const urls = opencodeProviderUrls(obj);
  if (urls.some(isLocalOrLanUrl)) return true;
  if (urls.length === 0 && OPENCODE_LOCAL_PROVIDERS.has(name.trim().toLowerCase())) return true;
  return false;
}

function stripLocalOpencodeProviders(entries: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entries).filter(([name, entry]) => !isLocalOpencodeProvider(name, entry)));
}

function mergeProviderEntries(target: Record<string, unknown>, incoming: Record<string, unknown>): void {
  for (const [name, entry] of Object.entries(incoming)) {
    const existing = target[name];
    target[name] =
      existing && typeof existing === "object" && !Array.isArray(existing) && entry && typeof entry === "object" && !Array.isArray(entry)
        ? { ...(existing as Record<string, unknown>), ...(entry as Record<string, unknown>) }
        : entry;
  }
}

/** What Cloud gets for OpenCode: its login, plus the cloud-reachable custom providers in its global opencode.json(c)
 *  (feedback #547). Reads both `provider` (v1) and `providers` (v2). Localhost/LAN providers stay on this computer. */
export async function macOpencodeCloudLogin(): Promise<string | null> {
  const [auth, texts] = await Promise.all([
    macOpencodeLogin(),
    opencodeConfigPaths().then(paths => Promise.all(paths.map(file => readFile(file, "utf8").catch(() => null)))),
  ]);
  const provider: Record<string, unknown> = {};
  const providers: Record<string, unknown> = {};
  for (const text of texts) {
    if (!text) continue;
    let parsed: unknown;
    try { parsed = parseJsonc(text); } catch { continue; }
    const obj = record(parsed);
    mergeProviderEntries(provider, record(obj.provider));
    mergeProviderEntries(providers, record(obj.providers));
  }
  const cloudProvider = stripLocalOpencodeProviders(provider);
  const cloudProviders = stripLocalOpencodeProviders(providers);
  const picked: Record<string, Record<string, unknown>> = {};
  if (Object.keys(cloudProvider).length) picked.provider = cloudProvider;
  if (Object.keys(cloudProviders).length) picked.providers = cloudProviders;
  if (!Object.keys(picked).length) return auth;
  const config = JSON.stringify(picked);
  return JSON.stringify(auth ? { auth, config } : { config });
}

/** Hermes seeds config.yaml and .env from long commented templates. Comments and blank lines stay on this computer;
 *  text inside YAML block scalars (`key: |`) is kept as is. */
function withoutComments(text: string): string {
  let block = -1;
  const kept = text.split("\n").filter(line => {
    const indent = line.length - line.trimStart().length;
    if (block >= 0 && (!line.trim() || indent > block)) return true;
    block = /(:|^\s*-)\s*[|>][-+0-9]*\s*(#.*)?$/.test(line) ? indent : -1;
    return line.trim() !== "" && !line.trimStart().startsWith("#");
  });
  return kept.length ? `${kept.join("\n")}\n` : "";
}

/** A provider key Hermes keeps in config.yaml instead of auth.json or .env. Core accepts it too (core/src/runtime/hermes.rs). */
export const HERMES_CONFIG_KEY = /^[ \t]*api_key[ \t]*:[ \t]*["']?[^\s"'#]/m;

/** This computer's Hermes login, API keys, and providers, or null when Hermes has none here. */
async function macHermesLogin(): Promise<string | null> {
  const home = hermesHome();
  const read = (file: string) => readFile(join(home, file), "utf8").catch(() => "");
  const [auth, env, config] = await Promise.all([
    read("auth.json"),
    read(".env").then(withoutComments),
    read("config.yaml").then((raw) => withoutComments(stripCloudroomYamlProvider(stripLocalHermesConfigYaml(raw)))),
  ]);
  const login = Object.fromEntries(Object.entries({ auth, env, config }).filter(([, value]) => value.trim()));
  return auth.trim() || env.trim() || HERMES_CONFIG_KEY.test(config) ? JSON.stringify(login) : null;
}

/** This computer's Kimi Code login: config.toml (providers, models, API keys) and every OAuth token in credentials/, one
 *  per region, or null when Kimi is signed out here. Kimi keeps them as plain files, never in the Keychain. Token names
 *  follow KIMI_TOKEN in web/lib/sandbox-logins.ts; the mcp/ folder stays here. */
export async function macKimiLogin(): Promise<string | null> {
  const home = process.env.KIMI_CODE_HOME || join(homedir(), ".kimi-code");
  const read = (path: string) => readFile(join(home, path), "utf8").catch(() => "");
  const names = (await readdir(join(home, "credentials")).catch(() => [] as string[])).sort().filter(name => /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\.json$/.test(name));
  const tokens = await Promise.all(names.map(async name => [name, await read(join("credentials", name))] as const));
  const credentials = Object.fromEntries(tokens.filter(([, text]) => text.trim()));
  const config = stripCloudroomKimiToml(await read("config.toml"));
  if (!config.trim() || (!Object.keys(credentials).length && !/^\s*api_key\s*=\s*\S/m.test(config))) return null;
  return JSON.stringify({ config, credentials });
}

/** A server only this computer or its network reaches: localhost, Docker's host name, or a private address. */
const localAgentZero = (host: string) => /^(https?:\/\/)?([^@/]*@)?(localhost|[^/:]*\.localhost|[^/:]*\.local|host\.docker\.internal|127\.|0\.0\.0\.0|\[::1?\]|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/i.test(host);

/** This computer's `a0` login for Cloud (ADR 20261116-153548): the Agent Zero server in ~/.agent-zero/.env, else the
 *  only remote one `a0` has a session for, with that session's cookies. A named local server travels too, so Cloud
 *  stops using an older one and Core explains why it can't reach it. The rest of `a0`'s settings stays here. */
export async function macAgentZeroLogin(): Promise<string | null> {
  const home = join(homedir(), ".agent-zero");
  const [env, saved] = await Promise.all([readFile(join(home, ".env"), "utf8").catch(() => ""), readFile(join(home, "session_cookies.json"), "utf8").catch(() => "")]);
  let sessions: Record<string, unknown> = {};
  try { const hosts = (JSON.parse(saved) as { hosts?: unknown }).hosts; if (hosts && typeof hosts === "object" && !Array.isArray(hosts)) sessions = hosts as Record<string, unknown>; } catch { /* no sessions */ }
  const named = [...env.matchAll(/^\s*(?:export\s+)?AGENT_ZERO_HOST\s*=\s*["']?([^"'\s#]+)/gm)].at(-1)?.[1]?.replace(/\/+$/, "");
  const remote = Object.keys(sessions).filter(host => !localAgentZero(host));
  const host = named ?? (remote.length === 1 ? remote[0] : undefined);
  if (!host) return null;
  const cookies = Array.isArray(sessions[host]) ? sessions[host] : undefined;
  return JSON.stringify({ host, ...(cookies ? { cookies } : {}) });
}

/** This computer's A0 Lite settings and API keys, or null before a provider was chosen. The refresh token of a ChatGPT
 *  sign-in stays here: used in Cloud, it would sign this computer out. */
export async function macA0liteLogin(): Promise<string | null> {
  const home = join(process.env.A0LITE_HOME || join(homedir(), ".a0lite"), "config", ".a0lite");
  const [config, env] = await Promise.all(["config.json", ".env"].map(name => readFile(join(home, name), "utf8").catch(() => "")));
  return config?.trim() ? JSON.stringify({ config, env: env?.replace(/(CODEX_REFRESH_TOKEN=).*/g, "$1none") }) : null;
}

/** This computer's Devin CLI login file, or null when Devin is signed out here. */
export async function macDevinLogin(): Promise<string | null> {
  const path = join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "devin", "credentials.toml");
  const credentials = await readFile(path, "utf8").catch(() => "");
  return credentials.trim() ? JSON.stringify({ credentials }) : null;
}

/** Claude plans stay on this Mac: Anthropic allows them only in Claude Code, not in OpenClaw (ADR 0265). API keys travel.
 *  Plan sign-ins, plan tokens (`sk-ant-oat…`, `CLAUDE_CODE_OAUTH_TOKEN`), and `claude-cli` models are all dropped. */
const claudePlan = (profile: unknown) => {
  const { provider, type, mode } = (profile ?? {}) as Record<string, unknown>;
  return (typeof provider === "string" && /^(anthropic|claude)/.test(provider) && (type ?? mode) !== "api_key") || JSON.stringify(profile ?? null).includes("sk-ant-oat");
};
const claudePlanEntry = (name: string, value: unknown) => /^claude-cli(\/|$)/.test(name) || (/CLAUDE|ANTHROPIC/i.test(name) && /OAUTH|SESSION|SETUP_TOKEN/i.test(name))
  || (typeof value === "string" && (/sk-ant-oat/.test(value) || value.startsWith("claude-cli/")));
function withoutClaudePlans(value: unknown): unknown {
  if (Array.isArray(value)) return value.filter(item => !claudePlanEntry("", item)).map(withoutClaudePlans);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([name, item]) => !claudePlanEntry(name, item) && !claudePlan(item)).map(([name, item]) => [name, withoutClaudePlans(item)]));
}
const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const jsonObject = (text: string): Record<string, unknown> => { try { return record(JSON.parse(text)); } catch { return {}; } };

const OMP_PROFILE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
function ompHome(): string {
  const profile = process.env.OMP_PROFILE !== undefined ? process.env.OMP_PROFILE.trim() : process.env.PI_PROFILE?.trim();
  if (profile && profile !== "default" && OMP_PROFILE_PATTERN.test(profile)) {
    return join(homedir(), ".omp", "profiles", profile, "agent");
  }
  const configured = process.env.PI_CODING_AGENT_DIR?.trim();
  if (!configured) return join(homedir(), ".omp", "agent");
  return configured === "~" ? homedir() : configured.startsWith("~/") || configured.startsWith("~\\") ? join(homedir(), configured.slice(2)) : configured;
}

/** This computer's omp credentials (`omp auth export`) and config/models files for Cloud, or null when unset.
 *  `agent.db` is encrypted under the OS vault on macOS/Windows, so export decrypts it here and Cloud imports it. */
export async function macOmpLogin(): Promise<string | null> {
  const binary = findCliExecutable("omp");
  if (!binary) return null;
  const home = ompHome();
  const readAny = async (...names: string[]) => {
    for (const name of names) {
      const text = await readFile(join(home, name), "utf8").catch(() => "");
      if (text.trim()) return text;
    }
    return "";
  };
  const [exportRun, hasDb, config, models] = await Promise.all([
    execPortableFile(binary, ["auth", "export"], { timeoutMs: 20_000, maxBuffer: 1024 * 1024 })
      .then((r) => ({ ok: true as const, stdout: r.stdout }), (error: unknown) => ({ ok: false as const, error })),
    access(join(home, "agent.db")).then(() => true, () => false),
    readAny("config.yml", "config.yaml"),
    readAny("models.yml", "models.yaml"),
  ]);
  const parsed = exportRun.ok ? jsonObject(exportRun.stdout) : {};
  const valid = exportRun.ok && parsed.version === 1 && Array.isArray(parsed.credentials);
  if (!valid) {
    if (!hasDb && !models) return null;
    const reason = !exportRun.ok && exportRun.error instanceof Error ? exportRun.error.message : "unexpected output";
    throw new Error(`omp auth export failed (${reason})`);
  }
  const auth = (parsed.credentials as unknown[]).length > 0 ? exportRun.stdout : "";
  const cleanedModels = stripCloudroomYamlProvider(models).trim();
  if (!auth && !cleanedModels) return null;
  return JSON.stringify({ ...(auth ? { auth } : {}), ...(config ? { config } : {}), ...(cleanedModels ? { models: `${cleanedModels}\n` } : {}) });
}

/** This computer's OpenClaw sign-ins and API keys, and its model settings, or null when OpenClaw has none here.
 *  OpenClaw keeps logins in SQLite, read with macOS's own sqlite3. Memory and persona files stay here, like Hermes'. */
export async function macOpenclawLogin(): Promise<string | null> {
  const home = process.env.OPENCLAW_STATE_DIR || join(homedir(), ".openclaw");
  const query = (file: string, sql: string) => promisify(execFile)("/usr/bin/sqlite3", ["-readonly", join(home, file), sql], { timeout: 10_000 })
    .then(result => record(jsonObject(result.stdout).profiles), () => ({}));
  const [shared, agent, configText, envText] = await Promise.all([
    query("state/openclaw.sqlite", "SELECT value_json FROM config_machine_state WHERE state_key = 'authProfiles.store'"),
    query("agents/main/agent/openclaw-agent.sqlite", "SELECT store_json FROM auth_profile_store WHERE store_key = 'primary'"),
    readFile(process.env.OPENCLAW_CONFIG_PATH || join(home, "openclaw.json"), "utf8").catch(() => "{}"),
    readFile(join(home, ".env"), "utf8").then(withoutComments, () => ""),
  ]);
  const profiles = Object.fromEntries(Object.entries({ ...shared, ...agent }).filter(([, profile]) => !claudePlan(profile)));
  const env = envText.split("\n").filter(line => !claudePlanEntry(line.split("=")[0].replace(/^\s*export\s+/, "").trim(), line.slice(line.indexOf("=") + 1))).join("\n");
  const mac = jsonObject(configText);
  const defaults = record(record(mac.agents).defaults);
  // Only the model, provider, and key settings travel: the Gateway, chat apps, and paths belong to this Mac.
  const config = record(withoutClaudePlans(Object.fromEntries(Object.entries({
    agents: { defaults: { model: defaults.model } },
    models: mac.models,
    auth: mac.auth,
    env: mac.env,
  }).filter(([, value]) => value !== undefined))));
  const sent = record(record(config.agents).defaults);
  if (typeof sent.model === "object" && !record(sent.model).primary) delete sent.model;
  if (!Object.keys(profiles).length && !env.trim() && config.env === undefined && config.models === undefined) return null;
  return JSON.stringify({ profiles, config, ...(env.trim() ? { env } : {}) });
}

/** This computer's Cursor CLI login in the file shape the CLI keeps on Linux, or null when Cursor is signed out here.
 *  On macOS the CLI stores it in the Keychain through /usr/bin/security, so reading it the same way shows no macOS prompt.
 *  On a Linux desktop newer CLIs keep it in the Secret Service, which `readCursorAuth` reads without a prompt (#3304). */
export async function macCursorLogin(): Promise<string | null> {
  const login = (accessToken: unknown, refreshToken: unknown) =>
    typeof accessToken === "string" && accessToken && typeof refreshToken === "string" && refreshToken ? JSON.stringify({ accessToken, refreshToken }, null, 2) : null;
  if (cursorAuthFile()) {
    const saved = await readCursorAuth();
    return login(saved?.accessToken, saved?.refreshToken);
  }
  if (process.platform !== "darwin") return null;
  const read = (service: string) => promisify(execFile)("/usr/bin/security", ["find-generic-password", "-a", "cursor-user", "-s", service, "-w"], { timeout: 10_000 })
    .then(result => result.stdout.trim(), () => "");
  const [accessToken, refreshToken] = await Promise.all([read("cursor-access-token"), read("cursor-refresh-token")]);
  return login(accessToken, refreshToken);
}

/** Whether Cursor rejects this API key, checked with this computer's Cursor CLI. A missing CLI or no answer accepts it.
 *  The memory store keeps the key's tokens out of the Keychain, where Cursor would save them over this Mac's own login. */
export async function cursorKeyRejected(apiKey: string): Promise<boolean> {
  const binary = findCliExecutable("cursor-agent");
  if (!binary) return false;
  try {
    await execPortableFile(binary, ["--disable-auto-update", "--list-models"], { timeoutMs: 30_000, maxBuffer: 1024 * 1024, env: { ...process.env, CURSOR_API_KEY: apiKey, AGENT_CLI_CREDENTIAL_STORE: "memory" } });
    return false;
  } catch (error) {
    const { stdout = "", stderr = "" } = error as { stdout?: string; stderr?: string };
    return /API key is invalid/i.test(`${stdout}${stderr}`);
  }
}

/** "" on any failure, including spawn errors execFile throws instead of rejecting (an Intel binary without Rosetta). */
const output = async (command: string, args: string[]) => {
  try { return (await promisify(execFile)(command, args, { timeout: 10_000, windowsHide: true })).stdout.trim(); } catch { return ""; }
};
/** `reposUrl` comes with a login that reaches only the repos its owner picked: GitHub's page for changing them.
 *  `missingWorkflowScope`: a classic `gh` login that can't push GitHub Actions workflow changes (#623). */
export const githubAccountSchema = z.object({ login: z.string(), name: z.string().nullable(), avatarUrl: z.string().nullable(), reposUrl: z.string().startsWith("https://github.com/").optional(), missingWorkflowScope: z.boolean().optional() });
export type GithubAccount = z.infer<typeof githubAccountSchema>;
/** This Mac's GitHub CLI token, or "" when `gh` is missing or signed out. */
export const macGithubToken = () => output("gh", ["auth", "token", "--hostname", "github.com"]);
/** Active `github.com` username from `gh`'s local `hosts.yml`, without touching the network. */
export function parseGhHostsUser(yaml: string): string | null {
  let inGithub = false;
  let hostIndent = -1;
  for (const raw of yaml.split(/\r?\n/)) {
    const line = raw.replace(/(?:^|\s)#.*$/, "");
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (indent === 0) {
      inGithub = /^["']?github\.com["']?:\s*$/.test(trimmed);
      hostIndent = -1;
      continue;
    }
    if (!inGithub) continue;
    if (hostIndent === -1) hostIndent = indent;
    if (indent !== hostIndent) continue;
    const match = trimmed.match(/^user:\s*["']?([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)["']?\s*$/);
    if (match) return match[1]!;
  }
  return null;
}
/** Offline parse of `gh`'s `hosts.yml` for a `github.com` login (handle or `oauth_token`, bounded to `github.com`). */
export function parseGhHostsLogin(yaml: string): { found: boolean; user: string | null } {
  const user = parseGhHostsUser(yaml);
  if (user) return { found: true, user };
  let inGithub = false;
  let hostIndent = -1;
  for (const raw of yaml.split(/\r?\n/)) {
    const line = raw.replace(/(?:^|\s)#.*$/, "");
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (indent === 0) {
      inGithub = /^["']?github\.com["']?:\s*$/.test(trimmed);
      hostIndent = -1;
      continue;
    }
    if (!inGithub) continue;
    if (hostIndent === -1) hostIndent = indent;
    if (indent !== hostIndent) continue;
    if (/^oauth_token:\s*\S/.test(trimmed)) return { found: true, user: null };
  }
  return { found: false, user: null };
}
export function ghHostsPath(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (env.GH_CONFIG_DIR) return join(env.GH_CONFIG_DIR, "hosts.yml");
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "gh", "hosts.yml");
  if (platform === "win32") return join(env.APPDATA || join(homedir(), "AppData", "Roaming"), "GitHub CLI", "hosts.yml");
  return join(homedir(), ".config", "gh", "hosts.yml");
}
/** Local `gh` account on this computer (offline check, never uploads the token), or null when `gh` has no token. */
export async function macGithubAccount(): Promise<{ login: string | null } | null> {
  if (!await macGithubToken()) return null;
  // Env-var tokens override hosts.yml in `gh`, so don't guess the handle from hosts.yml when one is set.
  if (process.env.GH_TOKEN || process.env.GITHUB_TOKEN) return { login: null };
  const yaml = await readFile(ghHostsPath(), "utf8").catch(() => "");
  return { login: parseGhHostsUser(yaml) };
}
/** The GitHub login sandboxes receive. Agents commit with this computer's Git name, and with the GitHub account's
 *  private email, never this computer's: the website uses that one only to remove it from older sandboxes. */
export async function sandboxGithubLogin(token: string): Promise<string> {
  const [name, email] = await Promise.all([output("git", ["config", "--global", "user.name"]), output("git", ["config", "--global", "user.email"])]);
  return JSON.stringify({ token, ...(name ? { name } : {}), ...(email ? { email } : {}) });
}

export const skillsSourceSchema = z.object({ id: z.string(), name: z.string() });
export type SkillsSource = z.infer<typeof skillsSourceSchema>;
const configUploadReplySchema = z.union([
  z.object({ skipped: z.literal(true), owner: skillsSourceSchema }),
  z.object({ url: z.string().url(), owner: skillsSourceSchema.optional() }),
]);
const commitSigningSchema = z.object({ enabled: z.boolean(), publicKey: z.string().optional() });
const cloudEnvironmentSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  githubAccountId: z.string().nullable(),
  matchOrgs: z.array(z.string()).default([]),
  matchRepos: z.array(z.string()).default([]),
  inheritSkills: z.boolean().default(true),
  skills: z.array(z.string()).default([]),
  updatedAt: z.string(),
});
const cloudGithubAccountSummarySchema = z.object({
  id: z.string(),
  login: z.string(),
  name: z.string().nullable(),
  avatarUrl: z.string().nullable(),
  reposUrl: z.string().startsWith("https://github.com/").optional(),
  missingWorkflowScope: z.boolean().optional(),
  isDefault: z.boolean().optional(),
});
const environmentSchema = z.object({
  variables: z.array(z.object({ name: z.string(), hint: z.string() })), setup: z.string(),
  repos: z.array(z.string()).default([]), mcp: z.array(z.string()).default([]), available: z.array(z.string()).optional(), pushed: z.record(z.string(), z.number()).optional(), ids: z.record(z.string(), z.number()).optional(), login: z.string().optional(),
  loops: z.record(z.string(), z.number()).optional(),
  repoSync: z.array(z.object({ repo: z.string(), branch: z.string(), every: z.number(), on: z.boolean() })).default([]),
  branches: z.array(z.string()).optional(),
  commitEmail: z.string().default(""),
  commitSigning: commitSigningSchema.optional(),
  skillsSource: skillsSourceSchema.optional(),
  envId: z.string().nullable().optional(),
  envName: z.string().optional(),
  githubAccountId: z.string().nullable().optional(),
  matchOrgs: z.array(z.string()).optional(),
  matchRepos: z.array(z.string()).optional(),
  inheritSkills: z.boolean().optional(),
  skills: z.array(z.string()).optional(),
  environments: z.array(cloudEnvironmentSummarySchema).optional(),
  githubAccounts: z.array(cloudGithubAccountSummarySchema).optional(),
});
export type CloudEnvironment = z.infer<typeof environmentSchema>;
const envIdField = z.string().nullable().optional();
export const cloudEnvironmentRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("get"), envId: envIdField }),
  // `thread`: the website saves into that thread's own environment and has the key in its sandbox before it answers.
  z.object({ action: z.literal("set"), envId: envIdField, variables: z.record(z.string(), z.string()), thread: z.string().optional() }),
  z.object({ action: z.literal("remove"), envId: envIdField, name: z.string().min(1) }),
  z.object({ action: z.literal("setup"), envId: envIdField, setup: z.string() }),
  z.object({ action: z.literal("commitEmail"), envId: envIdField, email: z.string().max(1000) }),
  z.object({ action: z.literal("commitSigning"), envId: envIdField, mode: z.enum(["enable", "disable", "rotate"]) }),
  z.object({ action: z.literal("addRepo"), envId: envIdField, repo: z.string().min(1) }),
  z.object({ action: z.literal("removeRepo"), envId: envIdField, repo: z.string().min(1) }),
  z.object({ action: z.literal("githubRepos"), envId: envIdField }),
  // RepoSync (docs/scopes/repo-sync.md): one repo's row, and the branches its picker offers.
  z.object({ action: z.literal("repoSync"), envId: envIdField, repo: z.string().min(1), on: z.boolean().optional(), branch: z.string().min(1).optional(), every: z.number().optional(), remove: z.boolean().optional() }),
  z.object({ action: z.literal("githubBranches"), envId: envIdField, repo: z.string().min(1) }),
  // Multiple named Cloud environments (ADR 20261201-163000).
  z.object({ action: z.literal("createEnv"), name: z.string().min(1).max(80), githubAccountId: z.string().nullable().optional(), matchOrgs: z.array(z.string()).optional(), matchRepos: z.array(z.string()).optional(), inheritSkills: z.boolean().optional(), skills: z.array(z.string()).optional() }),
  z.object({ action: z.literal("updateEnv"), envId: z.string().min(1), name: z.string().min(1).max(80).optional(), githubAccountId: z.string().nullable().optional(), matchOrgs: z.array(z.string()).optional(), matchRepos: z.array(z.string()).optional(), inheritSkills: z.boolean().optional(), skills: z.array(z.string()).optional() }),
  z.object({ action: z.literal("deleteEnv"), envId: z.string().min(1) }),
  z.object({ action: z.literal("removeGithubAccount"), envId: envIdField, accountId: z.string().min(1) }),
]);
/** One MCP server in Claude Code's format, as the website stores it for sandboxes. */
export type McpServer = { type: "stdio"; command: string; args: string[]; env: Record<string, string> } | { type: "http" | "sse"; url: string; headers: Record<string, string> };
type McpChange = { action: "mcp"; envId?: string | null; servers: Record<string, McpServer>; remove: string[] };
export type CloudEnvironmentRequest = z.infer<typeof cloudEnvironmentRequestSchema>;

let cachedMacVars: { values: Record<string, string>; at: number } | null = null;
let readingMacVars: Promise<Record<string, string> | null> | null = null;

/** Reads API keys, tokens, and secrets exported in this computer's login shell (ADR 0130).
 *  Returns `null` when the shell fails, times out, or omits the marker so fail-closed callers can skip instead of
 *  publishing unscrubbed text. Successful reads may be reused for up to `maxAgeMs`. */
export async function readMacVariables(options?: { maxAgeMs?: number }): Promise<Record<string, string> | null> {
  const maxAgeMs = options?.maxAgeMs ?? 0;
  if (maxAgeMs > 0 && cachedMacVars && Date.now() - cachedMacVars.at < maxAgeMs) return cachedMacVars.values;
  if (process.platform === "win32") {
    try {
      const values = secretVariables(userEnvironmentEntries());
      cachedMacVars = { values, at: Date.now() };
      return values;
    } catch {
      return null;
    }
  }
  return readingMacVars ??= (async () => {
    const marker = "__CLOUDROOM_ENV__";
    const run = promisify(execFile)(process.env.SHELL || "/bin/zsh", ["-ilc", `printf '${marker}\\0'; env -0`], { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 });
    run.child.stdin?.end();
    const output = await run.then((result) => result.stdout, () => null);
    if (output === null) return null;
    const at = output.indexOf(`${marker}\0`);
    if (at < 0) return null;
    const values = secretVariables(output.slice(at + marker.length + 1).split("\0"));
    cachedMacVars = { values, at: Date.now() };
    return values;
  })().finally(() => { readingMacVars = null; });
}

/** API keys, tokens, and secrets exported in this Mac's login shell (say, ~/.zshrc): what local agents get (ADR 0130). */
export async function macVariables(): Promise<Record<string, string>> {
  return (await readMacVariables()) ?? {};
}

function secretVariables(entries: string[]): Record<string, string> {
  return Object.fromEntries(entries.flatMap(entry => {
    const at = entry.indexOf("="), name = entry.slice(0, at), value = entry.slice(at + 1);
    const wanted = at > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && /KEY|TOKEN|SECRET/i.test(name) && !/^(BB|ROOM|CLOUDROOM|ELECTRON)_/.test(name);
    return wanted && value && !/[\r\n]/.test(value) ? [[name, value]] : [];
  }));
}

export type MacSkill = { name: string; description: string; paths: string[] };
/** This Mac's skills: folders with a SKILL.md in a harness skill root, then Claude Code's org skills. One name may sit
 *  in several roots. A personal skill beats an org skill of the same name, and the first account folder beats later ones. */
export async function macSkills(): Promise<MacSkill[]> {
  const home = homedir();
  const found = new Map<string, MacSkill>();
  const scan = async (root: string, org: boolean) => {
    for (const name of await readdir(join(home, root)).catch(() => [])) {
      const file = join(home, root, name, "SKILL.md");
      if (
        name.startsWith(".") ||
        `${root}/${name}` === SYNCED_SKILLS ||
        (org && found.has(name)) ||
        !(await stat(file).then(
          (info) => info.isFile(),
          () => false,
        ))
      )
        continue;
      const skill = found.get(name) ?? {
        name,
        paths: [],
        description: await readFile(file, "utf8")
          .then((text) =>
            hasSupportedFrontmatterDelimiter(text)
              ? String(parseFrontmatter(text).description ?? "")
                  .replace(/\s+/g, " ")
                  .trim()
              : "",
          )
          .catch(() => ""),
      };
      skill.paths.push(`${root}/${name}`);
      found.set(name, skill);
    }
  };
  for (const root of SKILL_ROOTS) await scan(root, false);
  for (const account of (
    await readdir(join(home, SYNCED_SKILLS)).catch(() => [])
  ).sort()) {
    if (!account.startsWith("."))
      await scan(`${SYNCED_SKILLS}/${account}`, true);
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

type ConfigPathFiles = { files: string[]; stamps: number[]; bytes: number; skipped: number; leftOut: string[] };

class ConfigTarError extends CloudroomError {
  constructor(message: string, readonly transient: boolean) { super(message); }
}

/** Ustar holds up to 100 UTF-8 bytes in `name`, or `prefix/name` with prefix <= 155 and name <= 100. */
function ustarSplit(relPath: string): [prefix: string, name: string] | null {
  const bytes = Buffer.byteLength(relPath, "utf8");
  if (bytes <= 100) return ["", relPath];
  if (bytes > 256) return null;
  for (
    let i = relPath.indexOf("/");
    i !== -1;
    i = relPath.indexOf("/", i + 1)
  ) {
    const prefix = Buffer.byteLength(relPath.slice(0, i), "utf8");
    if (prefix > 155) return null;
    const name = Buffer.byteLength(relPath.slice(i + 1), "utf8");
    if (name > 0 && name <= 100)
      return [relPath.slice(0, i), relPath.slice(i + 1)];
  }
  return null;
}
const fitsUstarPath = (relPath: string) => ustarSplit(relPath) !== null;

/** Renames org skills in a ustar archive from `.claude/skills/synced/<account>/<skill>` to `.claude/skills/<skill>`,
 *  hard link targets included. Only org skills reach the archive under `synced` (macSkills). */
function flattenSyncedSkills(tar: Buffer): Buffer {
  const read = (at: number, length: number) => {
    const field = tar.subarray(at, at + length),
      end = field.indexOf(0);
    return field.subarray(0, end < 0 ? length : end).toString("utf8");
  };
  const write = (at: number, length: number, value: string) => {
    tar.fill(0, at, at + length);
    tar.write(value, at, length, "utf8");
  };
  const moved = (path: string) => {
    const parts = path.split("/");
    return parts.length > 4 && parts.slice(0, 3).join("/") === SYNCED_SKILLS
      ? [".claude/skills", ...parts.slice(4)].join("/")
      : null;
  };
  for (
    let at = 0;
    at + 512 <= tar.length && tar[at] !== 0;
    at += 512 + Math.ceil(parseInt(read(at + 124, 12), 8) / 512) * 512
  ) {
    const prefix = read(at + 345, 155),
      name = moved(prefix ? `${prefix}/${read(at, 100)}` : read(at, 100));
    const split = name === null ? null : ustarSplit(name),
      link = moved(read(at + 157, 100));
    if (!split && !link) continue;
    if (split) {
      write(at, 100, split[1]);
      write(at + 345, 155, split[0]);
    }
    if (link) write(at + 157, 100, link);
    tar.fill(0x20, at + 148, at + 156);
    let sum = 0;
    for (let i = at; i < at + 512; i += 1) sum += tar[i]!;
    write(at + 148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
  }
  return tar;
}

async function configFiles(home: string, paths: string[]): Promise<ConfigPathFiles> {
  const files: string[] = [];
  const stamps: number[] = [];
  let bytes = 0;
  let skipped = 0;
  const leftOut: string[] = [];
  for (const path of paths) {
    const root = await realpath(join(home, path)).catch(() => null);
    if (!root) { skipped += 1; continue; }
    const ancestors = new Set<string>();
    const visit = async (entry: string): Promise<void> => {
      const full = join(home, entry);
      const target = await realpath(full).catch(() => null);
      if (!target || (target !== root && !target.startsWith(root + sep)) || ancestors.has(target)) return;
      const info = await stat(full).catch(() => null);
      if (!info) { skipped += 1; return; }
      if (!info.isFile() && !info.isDirectory()) return;
      // A link such as `env -> .venv` resolves into a skipped folder, so it stays out like the folder; Settings names both (#214).
      const real = relative(root, target).split(sep);
      if (entry !== path && (configSkipped(basename(entry), info.isDirectory()) || real.some((part, i) => configSkipped(part, i < real.length - 1 || info.isDirectory())))) {
        leftOut.push(basename(entry));
        return;
      }
      const tarPath = entry.split(sep).join("/");
      if (info.isFile()) {
        if (!fitsUstarPath(tarPath) || !await access(full, constants.R_OK).then(() => true, () => false)) { skipped += 1; return; }
        files.push(tarPath);
        stamps.push(info.size, info.mtimeMs, info.ctimeMs);
        bytes += 512 + Math.ceil(info.size / 512) * 512;
        return;
      }
      const names = await readdir(full).catch(() => null);
      if (!names) { skipped += 1; return; }
      if (fitsUstarPath(tarPath)) {
        files.push(tarPath);
        bytes += 512;
      }
      ancestors.add(target);
      for (const name of names) {
        if (![".git", ".DS_Store"].includes(name)) await visit(join(entry, name));
      }
      ancestors.delete(target);
    };
    await visit(path);
  }
  return { files, stamps, bytes, skipped, leftOut };
}

type ExecFileError = Error & {
  code?: number | string | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  stderr?: Buffer | string;
};

function formatConfigTarError(error: unknown, fileCount: number, elapsedMs: number): ConfigTarError {
  if (!(error instanceof Error)) return new ConfigTarError(`Packing skills failed: ${String(error)}`, false);
  const err = error as ExecFileError;
  if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return new ConfigTarError(`Your skills are too large to pack (tar output exceeded ${Math.round(CONFIG_TAR_LIMIT / 1024 / 1024)} MB across ${fileCount} files).`, false);
  }
  const stderr = (Buffer.isBuffer(err.stderr) ? err.stderr.toString("utf8") : typeof err.stderr === "string" ? err.stderr : "").trim();
  const detail = stderr ? stderr.split(/\r?\n/).filter(Boolean).slice(-3).join(" | ").slice(0, 300) : "";
  if (err.killed && err.signal) {
    const timedOut = elapsedMs >= CONFIG_TAR_TIMEOUT_MS - 1_000;
    const why = timedOut
      ? `Packing skills timed out after ${Math.round(CONFIG_TAR_TIMEOUT_MS / 1000)} s (${err.signal}, ${fileCount} files)`
      : `Packing skills was killed (${err.signal}, ${fileCount} files)`;
    // A timeout repeats every minute, so after one retry it falls back to instructions only instead of blocking them (#214).
    return new ConfigTarError(detail ? `${why}: ${detail}` : `${why}.`, !timedOut);
  }
  if (err.signal) {
    const why = `Packing skills stopped on ${err.signal} (${fileCount} files)`;
    return new ConfigTarError(detail ? `${why}: ${detail}` : `${why}.`, true);
  }
  if (typeof err.code === "number") {
    return new ConfigTarError(`Packing skills failed (tar exit ${err.code}, ${fileCount} files)${detail ? `: ${detail}` : " with no stderr."}`, false);
  }
  if (typeof err.code === "string") {
    return new ConfigTarError(`Packing skills failed (${err.code}): ${detail || err.message}`, true);
  }
  return new ConfigTarError(`Packing skills failed: ${detail || err.message}`, false);
}

async function packConfigTar(home: string, files: string[]): Promise<Buffer> {
  if (!files.length) return Buffer.alloc(1024);
  const startedAt = Date.now();
  const run = promisify(execFile)(
    tarCommand(),
    ["-c", "-h", "-f", "-", ...(process.platform === "linux" ? ["--hard-dereference"] : []), "--no-recursion", "--format", "ustar", "-C", home, "--null", "-T", "-"],
    { encoding: "buffer", maxBuffer: CONFIG_TAR_LIMIT, timeout: CONFIG_TAR_TIMEOUT_MS, windowsHide: true, env: { ...process.env, COPYFILE_DISABLE: "1" } },
  );
  run.child.stdin?.on("error", () => {}).end(files.join("\0") + "\0");
  try {
    return flattenSyncedSkills((await run).stdout);
  } catch (error) {
    throw formatConfigTarError(error, files.length, Date.now() - startedAt);
  }
}

function summarizeConfigIssue(input: { fallbackReason: string | null; oversized: string[]; unreadable: string[]; copiedAny: boolean }): string | null {
  if (input.fallbackReason) return `${input.fallbackReason.replace(/\.$/, "")}. Only global instructions were copied.`;
  const listNames = (names: string[]) => {
    const unique = [...new Set(names)];
    return unique.length <= 5 ? unique.join(", ") : `${unique.slice(0, 5).join(", ")} and ${unique.length - 5} more`;
  };
  const parts: string[] = [];
  if (input.oversized.length) parts.push(`skipped oversized skills (${Math.round(CONFIG_LIMIT / 1024 / 1024)} MB limit): ${listNames(input.oversized)}`);
  if (input.unreadable.length) parts.push(`skipped unreadable or long-path files in: ${listNames(input.unreadable)}`);
  if (!parts.length) return null;
  return input.copiedAny ? `${parts.join("; ")}. Other files were copied.` : `${parts.join("; ")}.`;
}

export type MacMcpServer = { name: string; server: McpServer | null };
const texts = (value: unknown) => Object.fromEntries(Object.entries(value && typeof value === "object" ? value : {}).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
const list = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
// Paths that exist only on this Mac, and servers running on it.
/** Windows paths and %VARIABLES% (digits and parentheses too, like %ProgramFiles(x86)%) that exist only on this PC. */
export const WINDOWS_LOCAL_PATH = /(^|[\s=:'"])([A-Za-z]:[\\/]|\\\\|~[\\/]|%[A-Za-z_][A-Za-z0-9_()]*%)/;
const MAC_PATH = process.platform === "win32"
  ? WINDOWS_LOCAL_PATH
  : /(^|[\s=:'"])(~\/|\/Users\/|\/Volumes\/|\/Applications\/|\/Library\/|\/opt\/homebrew\/|\/private\/)/;
const LOCAL_URL = /^https?:\/\/(localhost|127\.|0\.0\.0\.0|\[::1\])/i;
/** Programs only macOS has, such as Xcode's `xcrun mcpbridge` (#1244). */
const MAC_PROGRAM = /^(xcrun|xcodebuild|osascript)$/i;
const portable = (server: McpServer) => server.type === "stdio"
  ? !server.command.includes("/") && !MAC_PROGRAM.test(server.command) && !(process.platform === "win32" && (server.command.includes("\\") || MAC_PATH.test(server.command))) && ![...server.args, ...Object.values(server.env)].some(text => MAC_PATH.test(text))
  : !LOCAL_URL.test(server.url);
/** On Windows, Claude Code runs npx through `cmd /c` and Codex may name `npx.cmd`. Sandboxes run the command itself. */
function windowsCommand(server: McpServer): McpServer {
  if (process.platform !== "win32" || server.type !== "stdio") return server;
  const wrapped = /^cmd(\.exe)?$/i.test(server.command) && /^\/c$/i.test(server.args[0] ?? "") && server.args[1];
  const [command, args] = wrapped ? [server.args[1]!, server.args.slice(2)] : [server.command, server.args];
  return { ...server, command: command.replace(/\.(cmd|exe|bat)$/i, ""), args };
}
/** Claude Code's user-scope MCP servers; `${VAR}` stays as typed and is filled in the sandbox from the API keys. */
function claudeServer(value: Record<string, unknown>): McpServer | null {
  const type = value.type ?? (value.command ? "stdio" : undefined);
  if (type === "stdio" && typeof value.command === "string") return { type, command: value.command, args: list(value.args), env: texts(value.env) };
  if ((type === "http" || type === "sse") && typeof value.url === "string") return { type, url: value.url, headers: texts(value.headers) };
  return null;
}
/** A server from `codex mcp list --json`. Variables Codex reads from the environment become `${VAR}`. */
function codexServer(transport: Record<string, unknown>): McpServer | null {
  const fromEnvironment = (names: string[]) => Object.fromEntries(names.map(name => [name, `\${${name}}`]));
  if (transport.type === "stdio" && typeof transport.command === "string" && !transport.cwd) {
    const forwarded = Array.isArray(transport.env_vars) ? transport.env_vars.map(item => typeof item === "string" ? item : (item as { name?: unknown })?.name).filter((name): name is string => typeof name === "string") : [];
    return { type: "stdio", command: transport.command, args: list(transport.args), env: { ...fromEnvironment(forwarded), ...texts(transport.env) } };
  }
  if (transport.type === "streamable_http" && typeof transport.url === "string") {
    const headers = { ...texts(transport.http_headers), ...Object.fromEntries(Object.entries(texts(transport.env_http_headers)).map(([header, name]) => [header, `\${${name}}`])) };
    if (typeof transport.bearer_token_env_var === "string") headers.Authorization = `Bearer \${${transport.bearer_token_env_var}}`;
    return { type: "http", url: transport.url, headers };
  }
  return null;
}
/** This Mac's MCP servers from Claude Code (user scope) and Codex; Claude's wins on a name clash. `server` is null when
 *  it only works on this Mac. An older Codex without `mcp list --json` just adds none. */
export async function macMcpServers(): Promise<MacMcpServer[]> {
  const found = new Map<string, McpServer | null>();
  const add = (name: string, server: McpServer | null) => {
    server = server && windowsCommand(server);
    if (/^[A-Za-z0-9_-]{1,64}$/.test(name) && name !== "cloudroom" && !found.has(name)) found.set(name, server && portable(server) ? server : null);
  };
  const claudeFile = join(process.env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");
  const claude = await readFile(claudeFile, "utf8").catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return "{}"; throw error; });
  const servers: unknown = (JSON.parse(claude) as { mcpServers?: unknown }).mcpServers;
  for (const [name, value] of Object.entries(servers && typeof servers === "object" ? servers : {})) add(name, value && typeof value === "object" ? claudeServer(value as Record<string, unknown>) : null);
  const codex = findCliExecutable("codex");
  if (codex) {
    const listed = await execPortableFile(codex, ["mcp", "list", "--json"], { timeoutMs: 15_000, maxBuffer: 4 * 1024 * 1024 })
      .then(({ stdout }) => z.array(z.object({ name: z.string(), enabled: z.boolean().default(true), transport: z.record(z.string(), z.unknown()) })).parse(JSON.parse(stdout)), () => []);
    for (const { name, enabled, transport } of listed) if (enabled) add(name, codexServer(transport));
  }
  return [...found].map(([name, server]) => ({ name, server })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Asks the website to delete this sign-in's token. Best effort: signing out never waits for the network. */
export function revokeDesktopToken(account: SandboxAccount): void {
  void fetch(`${account.website}/api/desktop/sign-out`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Basic ${Buffer.from(`${account.userId}:${account.token}`).toString("base64")}` },
  }).then(response => response.body?.cancel(), () => {});
}

const AGENT_GRANT_RENEW_MS = 86_400_000, AGENT_GRANT_RETRY_MS = 5_000, AGENT_GRANT_RETRY_MAX_MS = 300_000;
const UNCENSORED_DENIED_MS = 600_000;
const uncensoredGrantSchema = z.object({
  token: z.string().min(1), expiresAt: z.number(), baseUrl: z.string().min(1),
  models: z.array(z.object({ id: z.string().min(1) }).catchall(z.json())).min(1),
  parameterCounts: z.record(z.string(), z.string()).catch({}),
  modelInfo: z.record(z.string(), z.json()).catch({}),
});
type UncensoredCache = {
  key: string;
  until: number;
  delay: number;
  value?: UncensoredStatus;
  grant?: z.infer<typeof uncensoredGrantSchema>;
  pending?: Promise<UncensoredStatus>;
  error?: unknown;
};

/** Each cloud thread's own sandbox, managed by the website (docs/scopes/sandboxes.md). Lookups never wake it. */
export class SandboxDirectory {
  private readonly views = new Map<string, View & { at?: number }>();
  /** A new thread's first-wake hints: its VPS-or-Cloud pick (ADR 0319), how it was started (`launch`: app, cli,
   *  sdk or plugin), and the agent thread whose `room-cli` call started it (`launcher`), which the website saves on
   *  the start's events. */
  private readonly firstWake = new Map<string, FirstWake>();
  /** The API keys a new child or fork gets (ADR 0342), from its saved first message, so an app restart never loses them.
   *  Sent with each wake; the website reads it only when it registers the thread. */
  keySource: (thread: string) => KeySource = () => undefined;
  /** Whether the account has a VPS connected, from its last status check: VPS accounts' prompts explain VPS threads. */
  vpsConnected = false;
  private readonly wakes = new Map<string, { exit: boolean; signal: AbortSignal; shared?: { controller: AbortController; users: number }; from: KeySource; done: Promise<View> }>();
  private readonly transferWaits = new Set<{ thread: string; sandbox: string; controller: AbortController }>();
  private readonly wakeStarts = new Map<string, number>();
  private readonly wakeHarnesses = new Map<string, Awaited<ReturnType<typeof macHarnessVersions>>>();
  // After a failed wake, wait before asking again. Network and server errors retry every 2 s three times first;
  // then 5 s, doubling to 5 minutes (1 minute for a new start losing its connection).
  private readonly backoff = new Map<string, {
    until: number; delay: number; tries: number; refusal: CloudroomError | null; lastFailure?: string;
    notice?: string; connectionFailedAt?: number; scheduledRetryAt?: number;
  }>();
  private readonly restoreProgress = new Map<string, CloudRestoreProgress>();
  private readonly restoreRetries = new Map<string, { timer?: ReturnType<typeof setTimeout>; until: number }>();
  private timers = new AbortController();
  private readonly preloads = new Map<string, Promise<void>>();
  private readonly preloaded = new Map<string, number>();
  private readonly preloadQueue: { thread: string; project: SandboxProject }[] = [];
  private preloadWorkers = 0;
  private preloadOn = false;
  private uploaded = new Map<string, string>();
  /** Gets the threads automations started, from each awake check; the app shows the ones it doesn't have yet. */
  onRuns: (runs: AutomationRun[]) => void = () => {};
  /** Runs when an awake check discovers a newly-awake remote sandbox (Loop, subagent, phone), so the helper attaches now. */
  onRemoteAwake: () => void = () => {};
  /** Gets the token the website refused as signed out, so the app signs out too and asks to sign in again. */
  onSignedOut: (token: string) => void = () => {};
  /** Gets recent automatic credit refunds from each usage poll; the host records each unseen refund once in its thread. */
  onRefunds: (refunds: CreditRefundNotice[]) => void = () => {};
  /** `woke` runs after each wake, so the Mac helper lists the new sandbox now instead of at its next minute check. */
  constructor(
    readonly account: () => Promise<SandboxAccount | null>,
    private readonly woke: (thread: string) => void = () => {},
    private readonly copiedFile = "",
    private readonly computer: () => Promise<SkillsSource | null> = async () => null,
    private readonly logger?: ServerLogger,
  ) {}

  /** This computer's stable identity for single-owner Cloud skills sync, or null when unavailable. */
  computerIdentity(): Promise<SkillsSource | null> { return this.computer().catch(() => null); }

  /** Aborted by each reset (#1940): requests sent before an account switch or sign-out never fill the next one's state. */
  private session = new AbortController();
  /** Confirmed website `secrets` answers kept per live sandbox `(origin, token)`. A sandbox's keys and Cloud environment
   *  never change without a fresh wake and token. Its Mac access can: `recheckReach`, and it holds `REACH_KEEP_MS` from
   *  `asked`, as in the Mac helpers (core/src/helper/jobs.rs `limited`). Unconfirmed answers and failures are never kept. */
  private reachEpoch = 0;
  private readonly confirmedReach = new Map<string, { key: string; value: SecretsAnswer; asked: Asked; recheck?: true }>();
  private readonly secretsInFlight = new Map<
    string,
    {
      key: string | null;
      epoch: number;
      controller: AbortController;
      promise: Promise<{ value: SecretsAnswer; asked: Asked }>;
    }
  >();
  /** A sandbox whose Mac access never goes mid-wake, so its confirmed answer holds while its Core token does, through
   *  website outages (#4153): the Director's, since no teammate types in it or above it. Set by the runtime. */
  lasting: (thread: string) => boolean = () => false;
  /** Binds login work to the account signed in now, or nowhere once `signal` is aborted (#1940). */
  private async bind(signal = this.session.signal, status: number | null = null): Promise<AccountRequest> {
    const account = await this.account();
    if (!account) throw new CloudroomError("Sign in to Cloudroom to use cloud sandboxes.", status);
    cancelled(signal);
    return { account, signal };
  }

  /** `only` sends the request solely for that account, so a login started under one account never reaches another. */
  private async call(
    body: Record<string, unknown>,
    path = "sandboxes",
    only?: AccountRequest,
    deadline?: number,
    abort?: AbortSignal,
    extraHeaders?: Record<string, string>,
  ): Promise<unknown> {
    // A reset cancels it, unless the caller bound it to an account itself. Either way, a late reply changes no state.
    const session = this.session.signal, baseCancel = only?.signal ?? session;
    const cancel = abort ? AbortSignal.any([baseCancel, abort]) : baseCancel;
    const account = await this.account();
    if (!account) throw new CloudroomError("Sign in to Cloudroom to use cloud sandboxes.", 401, SIGNED_OUT);
    // Checked and sent with the same read, so an A → B → A switch can't send A's request as B.
    if (only) check(only, account);
    cancelled(cancel);
    const remaining =
      deadline === undefined ? undefined : deadline - Date.now();
    if (remaining !== undefined && remaining <= 0)
      throw new CloudroomConnectionError("The sandbox reach check timed out.");
    const timeout = AbortSignal.timeout(
      remaining ?? (path === "antigravity" ? 305_000 : 120_000),
    );
    let response: Response;
    try {
      response = await fetch(`${account.website}/api/desktop/${path}`, {
        method: "POST", redirect: "error", signal: AbortSignal.any([cancel, timeout]),
        headers: { "Content-Type": "application/json", Authorization: `Basic ${Buffer.from(`${account.userId}:${account.token}`).toString("base64")}`, ...extraHeaders },
        body: JSON.stringify(body),
      });
    } catch (error) {
      cancelled(cancel);
      throw new SandboxTransportError(`Cloudroom could not reach the website to manage this thread's sandbox: ${error instanceof Error ? error.message : String(error)}`, error, "request", timeout.aborted);
    }
    let value: { error?: unknown; code?: unknown; restore?: unknown; transferMessage?: unknown };
    try {
      value = await response.json() as { error?: unknown; code?: unknown; restore?: unknown; transferMessage?: unknown };
    } catch (error) {
      cancelled(cancel);
      // A 200 body cut off mid-stream or timed out is a network failure, not an empty JSON object (#2059, #4153).
      if (response.ok && (timeout.aborted || !(error instanceof SyntaxError))) {
        throw new SandboxTransportError(`Cloudroom lost the website's response while reading it: ${error instanceof Error ? error.message : String(error)}`, error, "response", timeout.aborted);
      }
      value = {};
    }
    // A reply that comes after a reset is dropped, or answers only its bound caller, before it changes anything (#1940).
    cancelled(cancel);
    const stale = session.aborted;
    if (!response.ok) {
      const message = typeof value.error === "string" ? value.error : `The website returned HTTP ${response.status}.`;
      const code = typeof value.code === "string" ? value.code : null;
      if (path !== "gitlab" && response.status === 409) {
        // Older websites report busy without a code. Keep the 409 but never retry from text alone.
        if (path === "sandboxes" && body.action === "wake" &&
            (code === "sandbox_claim_busy" || code === "sandbox_busy" || (!code && /busy/i.test(message)))) {
          throw new SandboxBusyError(message, code === "sandbox_claim_busy");
        }
        if (/busy/i.test(message)) throw new CloudroomConnectionError(message);
      }
      if (stale) throw new CloudroomError(message, response.status >= 500 && !KEEPS_5XX.has(path) ? null : response.status, code);
      if (code === "sandbox_restoring" && typeof body.thread === "string") {
        const progress = parseRestoreProgress(value.restore);
        if (progress) this.restoreProgress.set(body.thread, progress);
        else this.restoreProgress.delete(body.thread);
      }
      if (code === USAGE_LIMIT) { this.limit = { on: true, at: Date.now() }; this.modeEvery = RECHECK_MS; }
      // Refused for the cloud queue, region, or reserved capacity: ask again soon, so the composer shows the right card.
      if (code === CLOUD_QUEUE || code === CLOUD_REGION || code === CAPACITY_LIMIT) this.mode = null;
      if (code === SIGNED_OUT) this.onSignedOut(account.token);
      // A 4xx (say, "This account is not enabled") means the database answered: Cloud is back, whatever the answer.
      if (code === CLOUD_PAUSED) this.pausedAnswers += 1;
      else if (response.status < 500) this.cloudAnswered(path);
      if (code === USAGE_LIMIT && body.trigger === "teleport_local" && typeof value.transferMessage === "string")
        throw new TransferCreditRefusal(message, response.status, value.transferMessage);
      throw new CloudroomError(message, response.status >= 500 && !KEEPS_5XX.has(path) ? null : response.status, code);
    }
    if (!stale && path === "sandboxes" && (body.action === "usage" || body.action === "usage_view")) {
      const extra = (value as { extra_credits?: unknown } | null)?.extra_credits;
      if (typeof extra === "number") {
        // A top-up can change eligibility. Only the website can distinguish bought credits from gifts.
        if (extra > this.lastExtraCredits && this.uncensoredGrant?.value?.eligible === false) this.uncensoredGrant.until = 0;
        this.lastExtraCredits = extra;
      }
    }
    if (!stale) this.cloudAnswered(path);
    return value;
  }

  /** Every `sandboxes` action reads the database, so its answer ends a pause. Other routes can answer while it's down
   *  (search, project suggestions, Wrapped), so they never do: the banner would flicker. */
  private cloudAnswered(path: string): void {
    if (path !== "sandboxes") return;
    this.pausedAnswers = 0;
    // Threads that waited for the paused Cloud wake at once, not after their backoff: the wait was the database's.
    for (const [thread, waiting] of this.backoff) if (cloudPausedError(waiting.refusal)) this.backoff.delete(thread);
  }

  private pausedAnswers = 0;
  /** The website said its database can't answer, twice in a row with no real answer between: one failed
   *  query is a blip, not a pause. The minute mode check keeps asking, so this clears within a minute of Cloud's return. */
  cloudPaused(): boolean { return this.pausedAnswers >= 2; }

  private limit: { on: boolean; at: number } | null = null;
  private modeEvery = MODE_RECHECK_MS;
  private checkingLimit = false;
  usageLimited(): boolean {
    const every = this.pausedAnswers ? RECHECK_MS : this.modeEvery;
    if (!this.checkingLimit && (!this.limit || Date.now() - this.limit.at > every)) {
      this.checkingLimit = true;
      void this.checkMode().catch(() => { this.limit = { on: this.limit?.on ?? false, at: Date.now() }; }).finally(() => { this.checkingLimit = false; });
    }
    return this.limit?.on ?? false;
  }

  /** Reports today as active, with finished days' active minutes. True when the website saved the minutes. */
  async active(minutes: Record<string, number>): Promise<boolean> {
    const value = await this.call(Object.keys(minutes).length ? { minutes } : {}, "active");
    return z.object({ minutes: z.boolean().optional() }).parse(value).minutes !== false;
  }

  async requestMoreUsage() {
    return z.object({ sent: z.boolean() }).parse(await this.call({}, "usage-request"));
  }

  /** The member's 40% lifetime affiliate link and earnings summary from Dub Partners. */
  async referrals(action: "get" | "create") {
    const value = await this.call({ action }, "referrals");
    return z.object({
      available: z.boolean().default(true),
      joined: z.boolean(),
      link: z.string().nullable(),
      monthlyCents: z.number().default(0),
      totalEarnedCents: z.number().default(0),
      pendingCents: z.number().default(0),
      payingCount: z.number().default(0),
      signupsCount: z.number().default(0),
      recent: z.array(z.object({
        id: z.string(),
        kind: z.enum(["sale", "lead"]),
        earningsCents: z.number(),
        status: z.string(),
        createdAt: z.string(),
      })).default([]),
    }).parse(value);
  }

  /** The friend invite offer (docs/scopes/invites.md): what its ticket shows, or null when it isn't for this account now. */
  async inviteTicket() {
    const { ticket } = z.object({ ticket: z.object({ credits: z.number().int().positive(), friend_credits: z.number().int().positive() }).nullable() }).parse(await this.call({ action: "ticket" }, "invites"));
    return ticket && { credits: ticket.credits, friendCredits: ticket.friend_credits };
  }

  /** This account's own invite link, made the first time it asks. */
  async inviteLink() {
    return z.object({ url: z.string().url() }).parse(await this.call({ action: "link" }, "invites")).url;
  }

  /** Settings → Account standing bar & Leaderboard tab. */
  leaderboard(range: "day" | "week" | "month"): Promise<unknown> {
    return this.call({ action: "get", range }, "leaderboard");
  }

  /** Toggles whether this account's verified GitHub handle appears publicly on the Leaderboard. */
  setLeaderboardVisibility(isPublic: boolean): Promise<unknown> {
    return this.call({ action: "visibility", public: isPublic }, "leaderboard");
  }
  popups(body: Record<string, unknown>, headers?: Record<string, string>): Promise<unknown> {
    return this.call(body, "popups", undefined, undefined, undefined, headers);
  }

  /** Monthly Wrapped: this account's "Top N%" by agents started in a finished month, or null (docs/scopes/wrapped.md). */
  async wrappedTop(month: string): Promise<number | null> {
    return z.object({ top: z.number().nullable() }).parse(await this.call({ month }, "wrapped")).top;
  }

  /** Monthly Wrapped: uploads the 2:1 X-card PNG and returns its public share URL (docs/scopes/wrapped.md). */
  async wrappedShare(input: { month: string; image: string; slide?: number | undefined; ref?: string | null }): Promise<string> {
    return z.object({ url: z.string().url() }).parse(await this.call({ action: "share", ...input }, "wrapped")).url;
  }

  /** Whether the website ranks this account in the bottom 30% by skills run per agent (docs/scopes/skill-suggestions.md). */
  async skillBottom(): Promise<boolean> {
    return z.object({ bottom: z.boolean() }).parse(await this.call({}, "skill-rank")).bottom;
  }

  /** Live voice (web/lib/live-voice.ts): pays for the talking so far and gets the next connection's token. Null means no live words. */
  async voiceToken(use: { seconds: number; done: boolean; problem?: string }): Promise<{ token: string | null }> {
    if (!(await this.account())) return { token: null };
    return z.object({ token: z.string().nullable() }).parse(await this.call(use, "voice-token"));
  }

  /** Whether Jev judges a regex-flagged completed reply to be a safety/policy refusal (ADR 20261216-203801). */
  async isSoftRefusal(check: { userMessage: string; agentReply: string }, signal?: AbortSignal): Promise<boolean> {
    const account = await this.account();
    if (!account) return false;
    const value = await this.call(check, "refusal-check", signal ? { account, signal } : undefined);
    return z.object({ refused: z.boolean() }).parse(value).refused;
  }

  /** Whether the website judges a generated thread title too vague to keep, at the user's sensitivity (2–5). */
  async titleTooVague(check: { title: string; firstMessage: string; agentReply: string; sensitivity: number }): Promise<boolean> {
    const value = await this.call({ ...check, sensitivity: String(check.sensitivity) }, "thread-title");
    return z.object({ rename: z.boolean() }).parse(value).rename;
  }

  /** The project a new thread's prompt is for, when Jev is at least `confidence`% sure (1–99), or null (docs/scopes/jev-project-selection.md). */
  async projectSuggestion(check: { prompt: string; confidence: number; projects: { id: string; name: string; summary: string }[] }): Promise<string | null> {
    const value = await this.call(check, "project-suggest");
    return z.object({ projectId: z.string().nullable() }).parse(value).projectId;
  }

  /** Jev's ranking of Cmd+K search results: finalists' probabilities, and every id best first. Null probabilities on Free (docs/scopes/search.md). */
  async searchRank(check: { query: string; items: { id: string; title: string; text: string }[] }, signal: AbortSignal): Promise<{ probabilities: Record<string, number> | null; ranked: string[] }> {
    const account = await this.account();
    const value = await this.call(check, "search-rank", account ? { account, signal } : undefined);
    return z.object({ probabilities: z.record(z.string(), z.number()).nullable(), ranked: z.array(z.string()).default([]) }).parse(value);
  }

  /** Onboarding failures and the install ID link, saved with this account (ADR 0201). */
  setupEvent(event: string, context: Record<string, unknown>): Promise<unknown> {
    return this.call({ event, context }, "setup-events");
  }

  /** Backup voice transcription on the website, or null when signed out. */
  async transcribe(file: File): Promise<string | null> {
    const account = await this.account();
    if (!account) return null;
    const auth = `Basic ${Buffer.from(`${account.userId}:${account.token}`).toString("base64")}`;
    const url = `${account.website}/api/desktop/transcribe`;
    if (file.size <= 4 * 1024 * 1024) {
      const body = new FormData();
      body.set("file", file, file.name);
      return await this.readTranscriptionResponse(
        await fetch(url, {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(110_000),
          headers: { Authorization: auth },
          body,
        }),
      );
    }
    const uploadRes = await fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { Authorization: auth, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "upload", bytes: file.size }),
    });
    const upload = await uploadRes.json().catch(() => ({})) as { key?: unknown; url?: unknown; error?: unknown; code?: unknown };
    if (!uploadRes.ok || typeof upload.key !== "string" || typeof upload.url !== "string") {
      throw new CloudroomError(
        typeof upload.error === "string" ? upload.error : `The website returned HTTP ${uploadRes.status}.`,
        uploadRes.status,
        typeof upload.code === "string" ? upload.code : null,
      );
    }
    const putRes = await fetch(upload.url, {
      method: "PUT", redirect: "error", signal: AbortSignal.timeout(60_000),
      headers: { "Content-Length": String(file.size) },
      body: Buffer.from(await file.arrayBuffer()),
    });
    if (!putRes.ok) throw new CloudroomError(`Backup audio upload failed (HTTP ${putRes.status}).`, putRes.status, "r2_upload_failed");
    return await this.readTranscriptionResponse(
      await fetch(url, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(110_000),
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "transcribe",
          key: upload.key,
          filename: file.name || "recording.webm",
          mimeType: file.type || "audio/webm",
        }),
      }),
    );
  }

  private async readTranscriptionResponse(response: Response): Promise<string> {
    const value = await response.json().catch(() => ({})) as { text?: unknown; error?: unknown; code?: unknown };
    if (!response.ok || typeof value.text !== "string") {
      throw new CloudroomError(
        typeof value.error === "string" ? value.error : `The website returned HTTP ${response.status}.`,
        response.status,
        typeof value.code === "string" ? value.code : null,
      );
    }
    return value.text;
  }

  /** Thread share links on the website (docs/scopes/thread-share-links.md): save, stop, or open one. */
  async shares(body: Record<string, unknown>): Promise<unknown> {
    return this.call(body, "shares");
  }

  /** Setup bundle share links (`room-cli setup share`): save, get, or stop one. */
  async setupShare(body: Record<string, unknown>): Promise<unknown> {
    return this.call(body, "setup-share");
  }

  /** `known`: the view is the website's answer, so it says whether the thread runs on the VPS. */
  private remember(view: View, known = true, reachEpoch = this.reachEpoch): View {
    this.views.set(view.thread, { ...view, at: Date.now() });
    if (view.state !== "awake" || !view.origin || !view.token) {
      this.confirmedReach.delete(view.thread);
      this.cancelSecretsLookup(view.thread);
    } else {
      const key = `${view.origin}\0${view.token}`;
      const lookup = this.secretsInFlight.get(view.thread);
      if (lookup && lookup.key !== key) this.cancelSecretsLookup(view.thread);
      if (known && view.reach && reachEpoch === this.reachEpoch) {
        // An older website's wake view lacks `mac_jobs` and `unlockable`: parent checks then fail closed (#5045).
        const { keys, environment, ...rest } = view.reach;
        this.saveConfirmedReach(view.thread, key, { secrets: environment ? [] : keys, keys, ...rest, found: true, environment }, SEEN);
      } else if (this.confirmedReach.get(view.thread)?.key !== key) {
        this.confirmedReach.delete(view.thread);
      }
    }
    if (known) {
      this.placed.set(view.thread, view.vps === true);
      this.forgotten.delete(view.thread);
      this.recheckedAt.delete(view.thread);
    }
    return view;
  }

  private awake = new Map<string, { origin: string; token: string }>();
  private recheckedAt = new Map<string, number>();
  private forgetSeq = 0;
  private readonly forgotten = new Map<string, number>();
  awakeSandboxes(): { thread: string; url: string; token: string }[] {
    const awake = new Map([...this.awake].map(([thread, { origin, token }]) => [thread, { thread, url: origin, token }]));
    for (const view of this.views.values()) {
      if (view.state === "awake" && view.origin && view.token && Date.now() - (this.wakeStarts.get(view.thread) ?? 0) < 120_000) awake.set(view.thread, { thread: view.thread, url: view.origin, token: view.token });
    }
    return [...awake.values()];
  }
  /** Counts awake-list checks, failed ones too, so a thread found asleep is checked again after each one and a
   *  failed check shows on it as before. */
  awakeChecks = 0;
  private awakeSeeded = false;
  private awakeNext = 0;
  private awakeGen = 0;
  private soonUntil = 0;
  private awakeEvery = 60_000;
  private awakeIssue: CloudroomError | null = null;
  private awakeCheck: Promise<void> | null = null;
  private awakeForced = false;
  /** The account's awake sandboxes: one website call per app, at most every `recheck_ms`, however many threads it has.
   *  A failed check is retried within 10 s and keeps `awakeIssue`, so threads it can't place aren't taken for asleep. */
  private async awakeList(fresh = false): Promise<Map<string, { origin: string; token: string }>> {
    if (!fresh && Date.now() < this.awakeNext) return this.awake;
    if (fresh && this.awakeCheck) this.awakeForced = true;
    if (!this.awakeCheck) {
      const checkedSeq = this.forgetSeq;
      const checked = [...this.forgotten.keys()];
      const startedAt = Date.now();
      const gen = this.awakeGen;
      this.awakeForced = fresh;
      const check: Promise<void> = this.call({ action: "awake" }).then(value => awakeSchema.parse(value)).then(listed => {
        if (this.awakeCheck !== check) return;
        const prev = this.awake;
        const seeded = this.awakeSeeded;
        const before = prev.size;
        const now = Date.now();
        // One its server holds back is listed at its old address, where nobody answers: its wake comes first.
        this.awake = new Map(listed.sandboxes.filter(({ thread }) => !(this.held(thread) && this.coolingDown(thread))).map(({ thread, origin, token }) => [thread, { origin, token }]));
        this.awakeSeeded = true;
        for (const [thread, view] of this.views) {
          const live = this.awake.get(thread);
          if (view.state === "awake" && (!live || live.origin !== view.origin || live.token !== view.token) && !this.wakes.has(thread) && !this.preloads.has(thread) && (view.at ?? 0) < startedAt) this.views.delete(thread);
        }
        for (const [thread, saved] of this.confirmedReach) {
          if (saved.key !== this.liveCoreKey(thread)) this.confirmedReach.delete(thread);
        }
        for (const [thread, lookup] of this.secretsInFlight) {
          if (lookup.key && lookup.key !== this.liveCoreKey(thread))
            this.cancelSecretsLookup(thread);
        }
        if (this.awakeForced) this.recheckedAt = new Map(listed.sandboxes.map(({ thread }) => [thread, now]));
        else for (const thread of this.recheckedAt.keys()) if (!this.awake.has(thread)) this.recheckedAt.delete(thread);
        for (const [thread, seq] of this.forgotten) if (seq <= checkedSeq) this.forgotten.delete(thread);
        if (this.refused && (this.awake.has(this.refused.thread) || (this.refused.code === CONCURRENT_LIMIT && this.awake.size < before))) this.refused = null;
        if (this.awake.size < before) for (const [thread, waiting] of this.backoff) if (waiting.refusal?.code === CONCURRENT_LIMIT) this.backoff.delete(thread);
        // The first valid list after a connection outage can bring one pending new start forward.
        // Leave the retry marker and count intact. Only the normal delivery queue can send it.
        if (this.awakeIssue instanceof SandboxTransportError) {
          for (const [thread, waiting] of this.backoff) {
            if (waiting.connectionFailedAt === undefined || waiting.connectionFailedAt >= startedAt || waiting.until <= now) continue;
            if (!this.firstWake.has(thread) || this.wakes.has(thread) || this.restoreRetries.has(thread) || this.restoreProgress.has(thread)) continue;
            waiting.scheduledRetryAt = waiting.until;
            waiting.until = now;
            break;
          }
        }
        this.awakeChecks++;
        const remoteAwake = seeded && listed.sandboxes.some(({ thread }) => !prev.has(thread) && now - (this.wakeStarts.get(thread) ?? 0) >= 120_000);
        if (listed.runs.length) this.onRuns(listed.runs);
        this.awakeEvery = listed.recheck_ms;
        this.awakeIssue = null;
        const next = now + (now < this.soonUntil ? SOON_MS : listed.recheck_ms);
        const unreflectedLocal = this.awakeSandboxes().some(({ thread }) => !this.awake.has(thread));
        this.awakeNext = this.awakeGen !== gen ? 0 : unreflectedLocal ? Math.min(next, now + 60_000) : next;
        if (remoteAwake) this.onRemoteAwake();
      }, (error: unknown) => {
        if (this.awakeCheck !== check) return;
        const now = Date.now();
        for (const thread of checked) this.recheckedAt.set(thread, now);
        for (const thread of this.forgotten.keys()) this.recheckedAt.set(thread, now);
        this.awakeIssue = error instanceof CloudroomError ? error : new CloudroomError("The website's list of awake cloud sandboxes was unreadable.");
        this.awakeNext = this.awakeGen !== gen ? 0 : now + Math.min(this.awakeEvery, 10_000);
      }).finally(() => { if (this.awakeCheck === check) { this.awakeCheck = null; this.awakeForced = false; } });
      this.awakeCheck = check;
    }
    await this.awakeCheck;
    return this.awake;
  }

  /** One authoritative, read-only snapshot for an archive. Old addresses in views may already be asleep.
   *  Retries once on a transient network error (e.g. a dead keep-alive socket or DNS blip right after sleep wake). */
  async awakeForArchive(signal: AbortSignal) {
    const only = await this.bind(AbortSignal.any([signal, this.session.signal]));
    let raw: unknown;
    try { raw = await this.call({ action: "awake" }, "sandboxes", only); }
    catch (error) {
      const transient = error instanceof CloudroomConnectionError || (error instanceof CloudroomError && error.status === null && error.code !== CLOUD_PAUSED);
      if (!transient || only.signal.aborted) throw error;
      await waitWithAbort(250, only.signal);
      raw = await this.call({ action: "awake" }, "sandboxes", only);
    }
    const listed = awakeSchema.parse(raw);
    return {
      accountId: only.account.userId,
      signal: only.signal,
      connections: new Map(listed.sandboxes.map(({ thread, origin, token }) => [thread, { url: origin, token }])),
    };
  }

  /** Finds threads the website started (Loop runs, top-level launches) even when no known thread sleeps, so none
   *  stays hidden (ADR 0267). At most one website call per `recheck_ms`; none while signed out. */
  async discover(): Promise<void> {
    if (Date.now() < this.awakeNext || this.awakeCheck) return;
    if (!await this.account()) { this.awakeNext = Date.now() + this.awakeEvery; return; }
    await this.awakeList();
  }

  /** A remote wake arrived via Connect sync (phone, another Mac, loop): refresh awake soon and nudge the Mac helper. */
  noteRemoteAwake(threads: Iterable<string>): void {
    const now = Date.now();
    for (const thread of threads) {
      if (this.awake.has(thread) || (this.views.get(thread)?.state === "awake" && now - (this.wakeStarts.get(thread) ?? 0) < 120_000)) continue;
      this.awakeGen++;
      this.awakeNext = 0;
      this.onRemoteAwake();
      return;
    }
  }

  /** Pulls `awakeNext` in so locally woken threads refresh into `this.awake` before the 120 s window in `awakeSandboxes()` expires. */
  private markLocalWake(thread: string): void {
    this.awakeNext = Math.min(this.awakeNext, Date.now() + 60_000);
    this.woke(thread);
  }

  /** The thread's Core, or null while it sleeps. `wake` starts it; only callers with work to send pass true. `parent`,
   *  the thread that started it, goes with the wake: the website saves it when it registers the thread, so the parent
   *  lists and reaches its child before the child's Core runs, not only once its label is saved (#317). */
  async connection(thread: string, project: SandboxProject, wake: boolean, trigger?: SandboxWakeTrigger, fresh = false, parent?: string, transferThread = thread): Promise<SandboxConnection | null> {
    const session = this.session.signal;
    if (trigger !== "teleport_local") return this.connect(session, thread, project, wake, trigger, fresh, parent);
    // A detached child can still run in its original parent’s sandbox.
    const wait = { thread: transferThread, sandbox: thread, controller: new AbortController() };
    this.transferWaits.add(wait);
    try {
      const signal = AbortSignal.any([session, this.timers.signal, wait.controller.signal]);
      return await this.connect(signal, thread, project, wake, trigger, fresh, parent);
    } finally {
      this.transferWaits.delete(wait);
    }
  }

  cancelTransferWake(thread: string, wholeSandbox = false): void {
    for (const wait of this.transferWaits) {
      if (wait.thread === thread || (wholeSandbox && wait.sandbox === thread)) wait.controller.abort(new CloudroomError("The thread changed during transfer.", 409, "transfer_changed"));
    }
  }

  private async connect(session: AbortSignal, thread: string, project: SandboxProject, wake: boolean, trigger: SandboxWakeTrigger | undefined, fresh: boolean, parent?: string, retry?: { from: KeySource; claimRetried: boolean }): Promise<SandboxConnection | null> {
    const exit = trigger === "teleport_local";
    cancelled(session);
    const preloading = wake ? this.preloads.get(thread) : undefined;
    if (preloading) {
      this.wakeStarts.set(thread, Date.now());
      await (exit ? waitForTransfer(preloading, session) : preloading);
      cancelled(session);
    }
    let view = this.views.get(thread);
    const place = placeOf(thread, project);
    if (!wake && view?.state !== "awake") {
      // A locally forgotten sandbox (e.g. after a transient 502) must recheck with the website before being treated as asleep,
      // rate-limited to at most once per 10 s after a recent awake confirmation so a 502 storm can't hammer /sandboxes.
      const forgotten = this.forgotten.has(thread);
      if (forgotten && !fresh && Date.now() - (this.recheckedAt.get(thread) ?? 0) < 10_000) {
        throw new CloudroomConnectionError("Waiting to recheck the cloud sandbox.");
      }
      const found = (await this.awakeList(fresh || forgotten)).get(thread);
      if (found) view = this.remember({ thread, state: "awake", generation: view?.generation ?? 0, issue: null, ...found }, false);
      else if (this.awakeIssue) throw this.awakeIssue;
    }
    if (view?.state === "awake" && view.origin && view.token) return { url: view.origin, token: view.token };
    if (!wake) return null;
    // Work leaving Cloud is a click: it asks again at once and keeps its trigger, so the website can let it out.
    const waiting = this.backoff.get(thread);
    if (waiting && !exit && Date.now() < waiting.until) {
      // Pending work must notice restored credits even when no UI is polling its status.
      if (waiting.refusal?.code === USAGE_LIMIT) this.usageLimited();
      const { refusal } = waiting, retry = `Retrying in ${Math.ceil((waiting.until - Date.now()) / 1000)} seconds.`;
      if (!refusal) throw new SandboxWakeBackoff(retry, waiting.lastFailure);
      throw !refusal.code && refusal.retryable ? new CloudroomError(`${refusal.message} ${retry}`, refusal.status) : refusal;
    }
    const prior = this.wakes.get(thread);
    const active = prior?.signal.aborted ? undefined : prior;
    // The first command is immutable. An absent key source is a result too.
    const from = active ? active.from : retry ? retry.from : this.keySource(thread);
    // Only the last caller leaving may cancel a shared transfer wake.
    const shared = active ? active.shared : exit ? { controller: new AbortController(), users: 0 } : undefined;
    if (shared) shared.users++;
    let pending = active?.done;
    if (!pending) {
      const wakeSignal = shared
        ? AbortSignal.any([this.session.signal, this.timers.signal, shared.controller.signal])
        : session;
      let fresh = false, epoch = this.reachEpoch;
      const startedAt = Date.now();
      this.wakeStarts.set(thread, startedAt);
      // The Mac's harness versions: the sandbox upgrades to them before its agent starts (ADR 0133).
      pending = macHarnessVersions().then(harnesses => {
        cancelled(wakeSignal);
        this.wakeHarnesses.set(thread, harnesses);
        const hints = this.firstWake.get(thread);
        fresh = hints !== undefined;
        epoch = this.reachEpoch;
        return this.call({ action: "wake", ...place, ...hints, ...from, ...(parent ? { parent } : {}), harnesses, ...(trigger === "restore_retry" ? { trigger } : this.backoff.has(thread) && !exit ? { trigger: "retry" } : trigger ? { trigger } : {}) }, "sandboxes", undefined, undefined, exit ? wakeSignal : undefined);
      }).then(value => {
        cancelled(wakeSignal);
        return this.remember(viewSchema.parse(value), true, epoch);
      }).then(view => {
        this.firstWake.delete(thread);
        // A new thread used one of Free's threads this month: count it now, not at the next usage check (#2645).
        const usage = this.usage?.value, less = (left?: number | null) => typeof left === "number" ? Math.max(0, left - 1) : left;
        if (fresh && this.usage && usage) this.usage = { ...this.usage, value: { ...usage, threadsLeft: less(usage.threadsLeft), threadsHourLeft: less(usage.threadsHourLeft) } };
        this.markLocalWake(view.thread);
        if (!exit || this.backoff.get(thread)?.refusal?.code !== USAGE_LIMIT) this.backoff.delete(thread);
        this.restoreProgress.delete(thread);
        this.clearRestoreRetry(thread);
        this.capped.delete(thread);
        if (this.refused?.thread === thread) this.refused = null;
        // A VPS thread starts without Cloud Credits, so its wake says nothing about the account's (#4424).
        if (!exit && !view.vps && this.limit?.on) this.limit = { on: false, at: Date.now() };
        return view;
      }, error => {
        cancelled(wakeSignal);
        if (error instanceof CloudroomError && error.code === AGENT_LIMIT) this.capped.add(thread);
        if (startRefused(error)) this.refused = { thread, code: error.code, message: error.message, at: Date.now() };
        const previous = this.backoff.get(thread);
        // A lost reply can leave the original wake holding the lock. A refused early
        // claim did no work, so it must not push the scheduled retry further away.
        const keep = error instanceof SandboxBusyError && error.beforeClaim && !exit && previous === waiting &&
          previous?.scheduledRetryAt !== undefined && startedAt < previous.scheduledRetryAt ? previous : undefined;
        const tries = keep?.tries ?? (previous?.tries ?? 0) + 1;
        // A 4xx answer (say, usage limit) won't fix itself in 2 s, so it backs off at once.
        const quick = tries <= 3 && error instanceof CloudroomError && error.status === null;
        // A thread moving to Cloud continues there in about a minute: keep checking.
        const moving = error instanceof CloudroomError && error.code === "sandbox_moving";
        // Restores already wait ~45 s server-side before returning 409/429 (or do a one-shot transition on try 1), so
        // retry after 2.5 s instead of sitting idle up to 15 s. Keep exponential backoff if fast responses repeat.
        const restoring = error instanceof CloudroomError && error.code === "sandbox_restoring";
        if (!restoring && !(error instanceof CloudroomConnectionError)) this.clearRestoreRetry(thread);
        const fastRestoring = restoring && (tries === 1 || Date.now() - startedAt >= 5_000);
        // A server back from a restart takes it within a minute, not up to 5.
        const wait = error instanceof CloudroomError && WAIT_CODES.has(error.code ?? "");
        // Idle accounts can go ten minutes between checks. Bound the wait even if none saw the outage.
        const transport = error instanceof SandboxTransportError ? error : undefined;
        const newStart = transport && fresh && !exit && !this.restoreRetries.has(thread) && !this.restoreProgress.has(thread);
        const maxDelay = restoring ? 15_000 : wait || newStart ? 60_000 : 300_000;
        const delay = keep?.delay ?? (quick ? 2_000 : fastRestoring ? 2_500 : moving ? 5_000 : Math.min(Math.max(previous?.delay ?? 0, 2_500) * 2, maxDelay));
        // Out of Cloud Credits or missing VPS container with no backup: wait indefinitely instead of retrying every 5 minutes.
        const held = error instanceof CloudroomError && (error.code === USAGE_LIMIT || error.code === VPS_MISSING);
        // Free's monthly thread cap lifts only at its reset, an upgrade, or bought credits (liftFreeCap): wait for those,
        // not every 5 minutes for weeks (David, 2026-11-26).
        const capped = error instanceof CloudroomError && error.code === AGENT_LIMIT ? this.freeCapResetAt() : null;
        const refusal = error instanceof CloudroomError && (error.status !== null || wait || error.code === VPS_MISSING) ? error : null;
        const lastFailure = !refusal && error instanceof CloudroomError ? error.message.slice(0, 500) : undefined;
        const now = Date.now(), until = held ? Infinity : capped ?? keep?.scheduledRetryAt ?? now + delay;
        // Only an uninterrupted series of connection failures qualifies for an early retry.
        const connectionFailedAt = newStart && (!previous || previous.connectionFailedAt !== undefined) ? now : undefined;
        this.backoff.set(thread, { until, delay, tries, refusal, lastFailure, connectionFailedAt, notice: wakeNotice(error) || undefined });
        // One local record per failed attempt, never per delivery tick. Keep raw replies and URLs out.
        if (fresh || transport) this.logger?.warn({
          threadId: thread, attempt: tries, durationMs: now - startedAt, retryInMs: held ? null : Math.max(0, until - now),
          phase: transport?.phase ?? "wake", networkCode: transport?.networkCode,
          reason: transport?.timedOut ? "timeout" : transport ? "connection" : error instanceof SandboxBusyError ? "busy"
            : error instanceof CloudroomError ? error.status === null ? "unavailable" : "refused" : "unexpected",
          status: error instanceof CloudroomError ? error.status : null,
        }, "Cloud sandbox wake failed");
        throw error;
      }).finally(() => {
        if (this.wakes.get(thread)?.done === pending) this.wakes.delete(thread);
      });
      this.wakes.set(thread, { exit, signal: wakeSignal, shared, from, done: pending });
    }
    let woken: View;
    try {
      woken = await (exit ? waitForTransfer(pending, session, () => {
        if (shared && --shared.users === 0) shared.controller.abort(session.reason);
      }) : pending);
    } catch (error) {
      cancelled(session);
      // The transfer may have joined a thread-view wake. Give it one fresh attempt
      // after a stop releases the lock, with a new request deadline and the same account.
      if (exit && !retry?.claimRetried && error instanceof SandboxBusyError && error.beforeClaim) {
        await waitWithAbort(5_000, session);
        cancelled(session);
        return this.connect(session, thread, project, wake, trigger, fresh, parent, { from, claimRetried: true });
      }
      // An exit can get a pass after an ordinary refusal. A refused exit already checked account credits.
      if (exit && active && !active.exit && error instanceof CloudroomError && error.code === USAGE_LIMIT)
        return this.connect(session, thread, project, wake, trigger, fresh, parent, { from, claimRetried: retry?.claimRetried ?? false });
      if (exit && error instanceof TransferCreditRefusal)
        throw new CloudroomError(error.transferMessage, error.status, error.code);
      throw error;
    }
    cancelled(session);
    if (!woken.origin || !woken.token) throw new CloudroomError(woken.issue ?? "The sandbox did not start.");
    return { url: woken.origin, token: woken.token };
  }

  private mode: { on: boolean; at: number } | null = null;
  private modeRequest = 0;
  private modeApplied = 0;
  private renewal: z.infer<typeof renewalPlanSchema> | null = null;
  failedRenewal() { return this.renewal; }
  private grace: string | null = null;
  /** The plan whose renewal failed stays on until then. Null once the account is on Free. */
  graceUntil() { return this.grace; }
  /** Whether the account's new cloud threads get sandboxes. Unknown (website unreachable) keeps the last answer. */
  async forNewThreads(): Promise<boolean> {
    const every = this.pausedAnswers ? RECHECK_MS : this.modeEvery;
    if (this.mode && Date.now() - this.mode.at < every) return this.mode.on;
    try { return await this.checkMode(); }
    catch { return this.mode?.on ?? true; }
  }

  private async checkMode(): Promise<boolean> {
    const request = ++this.modeRequest;
    const value = z.object({
      sandboxes: z.boolean(), limited: z.boolean().default(false),
      queue: z.object({ position: z.number(), total: z.number() }).nullable().default(null), region_blocked: z.boolean().default(false),
      capacity: z.enum(["paid", "priority"]).nullable().default(null),
      plan: z.string().nullable().default(null), preload: z.boolean().default(false),
      failed_renewal: renewalPlanSchema.or(z.literal("unknown")).nullable().catch(null), grace_until: z.string().nullable().catch(null).default(null),
      recheck_ms: recheckMsSchema,
    }).parse(await this.call({ action: "mode" }));
    // A check started before the customer returned from billing must not undo the newer answer.
    if (request < this.modeApplied) return this.mode?.on ?? value.sandboxes;
    this.modeApplied = request;
    const planChanged = Boolean(this.plan && value.plan !== this.plan), usageChanged = Boolean((this.limit?.on && !value.limited) || planChanged);
    this.plan = value.plan;
    this.grace = value.grace_until;
    this.renewal = value.plan !== "free" && !this.grace ? null : value.failed_renewal === "unknown" ? this.renewal : value.failed_renewal;
    this.modeEvery = value.recheck_ms ?? (value.limited || value.queue || value.capacity || value.region_blocked ? RECHECK_MS : MODE_RECHECK_MS);
    // An upgrade lifts a new-thread or concurrent cap at once; capacity clearing lifts reserved-slot waits.
    const cleared = (code?: string | null) => (code === USAGE_LIMIT && !value.limited) || (code === THREAD_LIMIT && planChanged) || (code === CONCURRENT_LIMIT && planChanged) || (code === CAPACITY_LIMIT && (!value.capacity || planChanged)) || (code === CLOUD_QUEUE && !value.queue) || (code === CLOUD_REGION && !value.region_blocked);
    if (cleared(this.refused?.code)) this.refused = null;
    for (const [thread, waiting] of this.backoff) if (cleared(waiting.refusal?.code)) this.backoff.delete(thread);
    if (value.plan && value.plan !== "free") this.liftFreeCap();
    this.preloadOn = value.preload;
    this.mode = { on: value.sandboxes, at: Date.now() };
    this.limit = { on: value.limited, at: Date.now() };
    this.queue = value.queue || value.region_blocked ? { position: value.queue?.position ?? 0, total: value.queue?.total ?? 0, regionBlocked: value.region_blocked } : null;
    this.capacity = value.capacity;
    // Limit cleared or plan changed (bought credits or upgraded): refresh credits now instead of waiting up to 10 minutes.
    if (usageChanged && this.usage) { this.usage = { ...this.usage, next: 0 }; this.planUsage(true); }
    return value.sandboxes;
  }

  /** Whether Cloudroom Agent may answer a failed first message: our off switch, asked right then. Business accounts and
   *  empty credits get no, and so does an app that is signed out or can't reach the website in time. */
  async firstMessageFallback(): Promise<boolean> {
    const mode = await this.call({ action: "mode" }, undefined, undefined, Date.now() + 5_000).catch(() => null);
    return z.object({ first_message_fallback: z.literal(true) }).safeParse(mode).success;
  }

  private queue: CloudQueue | null = null;
  /** The account's place in the cloud queue, or a blocked region: new Cloud threads wait (docs/scopes/public-launch.md).
   *  Null when it may start them. Refreshed with forNewThreads(). */
  cloudQueue(): CloudQueue | null { return this.queue; }
  /** When the website last answered the mode check behind cloudQueue(); null before its first answer (#3208). */
  cloudQueueAt(): number | null { return this.mode?.at ?? null; }
  private capacity: CloudCapacity | null = null;
  /** Non-null when Metal capacity is temporarily reserved for higher plans and this account's tier waits. */
  cloudCapacity(): CloudCapacity | null { return this.capacity; }

  async preload(threads: { thread: string; project: SandboxProject }[], beforeWake: () => Promise<void>): Promise<void> {
    if (!this.mode) await this.forNewThreads();
    if (this.usageLimited() || !this.preloadOn) return;
    const now = Date.now();
    for (const [thread, at] of this.preloaded) if (now - at >= PRELOAD_AGAIN_MS) this.preloaded.delete(thread);
    const room = Math.min(PRELOAD_BATCH - this.preloadQueue.length - this.preloads.size, PRELOADS_PER_HOUR - this.preloaded.size);
    const due = threads.filter(({ thread }) => !this.preloaded.has(thread) && !this.preloads.has(thread) && !this.wakes.has(thread) && !this.isAwake(thread) && !this.coolingDown(thread)).slice(0, Math.max(0, room));
    if (!due.length) return;
    for (const { thread } of due) this.preloaded.set(thread, now);
    this.preloadQueue.push(...due);
    await beforeWake().catch(() => {});
    const workers: Promise<void>[] = [];
    for (let started = this.preloadWorkers; started < 2; started++) workers.push(this.preloadNext());
    await Promise.all(workers);
  }

  private async preloadNext(): Promise<void> {
    this.preloadWorkers++;
    try {
      for (let item = this.preloadQueue.shift(); item; item = this.preloadQueue.shift()) await this.preloadOne(item.thread, item.project);
    } finally { this.preloadWorkers--; }
  }

  private preloadOne(thread: string, project: SandboxProject): Promise<void> {
    this.wakeStarts.set(thread, Date.now());
    let epoch = this.reachEpoch;
    const run = macHarnessVersions().then(harnesses => {
      this.wakeHarnesses.set(thread, harnesses);
      epoch = this.reachEpoch;
      return this.call({ action: "wake", ...placeOf(thread, project), harnesses, trigger: "sidebar_preload" });
    }).then(value => this.markLocalWake(this.remember(viewSchema.parse(value), true, epoch).thread)).catch(() => {}).finally(() => this.preloads.delete(thread));
    this.preloads.set(thread, run);
    return run;
  }

  private readonly capped = new Set<string>();
  /** Whether this new thread was refused for its plan's launch cap; cleared when it starts. */
  agentLimited(thread: string): boolean { return this.capped.has(thread); }
  private refused: { thread: string; code: string; message: string; at: number } | null = null;
  async startRefusal(target?: "vps" | "cloud"): Promise<string | null> {
    if (this.refused) await this.forNewThreads();
    const refused = this.refused, day = (at: number) => new Date(at).toISOString().slice(0, 10);
    const message = refused && Date.now() - refused.at < 360_000 && day(refused.at) === day(Date.now()) ? refused.message : null;
    if (message && refused?.code === THREAD_LIMIT) {
      // threadCap sends the reset only as "Dec 31, 21:27 UTC". The cache already expires at UTC midnight.
      const reset = /\b([A-Z][a-z]{2} \d{1,2}), (\d{2}):(\d{2}) UTC\b/u.exec(message);
      const date = new Date(refused.at);
      if (reset && reset[1] === date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" }) &&
          Date.now() >= date.setUTCHours(Number(reset[2]), Number(reset[3]), 0, 0)) return null;
    }
    // These limits guard Cloud's own servers only: a thread the account's own idle VPS takes never meets them (ADR 0319, #4424).
    if (!message || target === "cloud") return message;
    const vps = await this.vps({ action: "status" }).catch(() => null) as { connected?: boolean; useForCloud?: boolean; health?: unknown; busy?: unknown } | null;
    return vps?.connected && (target === "vps" || vps.useForCloud) && vps.health != null && vps.busy == null ? null : message;
  }
  /** The only keys a thread's sandbox may take from this computer: null for every key, a Cloud loop's pick (ADR 0342),
   *  none for a named Cloud environment (ADR 20261201-163000), and undefined when the website has no sandbox row for the
   *  thread. `confirmed`, for checks that allow on null: undefined too unless the website says it found the row, as the
   *  Mac helper requires (core/src/helper/jobs.rs `limited`). */
  async loopSecrets(thread: string, confirmed = false): Promise<string[] | null | undefined> {
    const { secrets, found } = await this.secretsAnswer(thread, false, false);
    return found === false || (confirmed && found !== true) ? undefined : secrets;
  }
  /** A thread's sandbox's key list (as `loopSecrets` confirms it) and its Cloud environment (null: Default, ADR
   *  20261201-163000), from the same answer: undefined unless the website says it found the row and names its
   *  environment, which an older website doesn't. A named environment's `secrets` is always empty, so `keys`, its row's
   *  real list, decides its Thread access when the website sends it. `macJobs`: whether the Mac helper runs its jobs, with
   *  the user's thread-only grant (#4236), which only the parent check reads (`reachHolds`). `mac`: false when the caller
   *  reads only the keys and the environment, which hold for the wake, so it never asks again for Mac access. */
  async sandboxReach(thread: string, fresh = false, mac = true): Promise<SandboxReach | undefined> {
    const { secrets, keys, allow_mac, mac_jobs, found, environment, unlockable, guest } = await this.secretsAnswer(thread, fresh, mac);
    const resolvedKeys = keys === undefined ? secrets : keys;
    return found === true && environment !== undefined ? { keys: resolvedKeys, environment, allowMac: environment ? false : (allow_mac ?? resolvedKeys === null), ...(mac_jobs !== undefined ? { macJobs: !environment && mac_jobs } : {}), ...(unlockable !== undefined ? { unlockable } : {}), ...(guest ? { guest } : {}) } : undefined;
  }
  /** Thread status polls locally. Wait for the wake or stream to confirm the environment before showing MCP prompts. */
  knownEnvironment(thread: string): string | null | undefined {
    const saved = this.confirmedReach.get(thread);
    return saved && saved.key === this.liveCoreKey(thread) ? saved.value.environment : undefined;
  }
  /** The account's Cloud threads changed: a teammate typing in one takes its Mac access away mid-wake (web/lib/org-guests.ts).
   *  The next question about each sandbox asks the website again. */
  recheckReach(): void {
    this.reachEpoch++;
    for (const saved of this.confirmedReach.values()) saved.recheck = true;
  }
  /** Drops cached reach for a sandbox after its permissions changed (locally or from another device). */
  invalidateReach(thread: string): void {
    this.reachEpoch++;
    this.confirmedReach.delete(thread);
    this.cancelSecretsLookup(thread);
  }
  /** Grants thread-only Mac access on one restricted Default-environment sandbox row after the user clicks Allow. */
  async allowMac(thread: string): Promise<void> {
    await this.call({ action: "allow_mac", thread });
    this.invalidateReach(thread);
  }
  /** Upgrades one restricted Default-environment Cloud loop sandbox row to full Cloud thread access. */
  async unlockAccess(thread: string): Promise<void> {
    await this.call({ action: "unlock_access", thread });
    this.invalidateReach(thread);
  }
  private liveCoreKey(thread: string): string | null {
    const view = this.views.get(thread);
    if (view?.state === "awake" && view.origin && view.token) return `${view.origin}\0${view.token}`;
    const awake = this.awake.get(thread);
    return awake ? `${awake.origin}\0${awake.token}` : null;
  }
  private saveConfirmedReach(thread: string, key: string, value: SecretsAnswer, asked: Asked): void {
    if (value.found !== true || value.environment === undefined) return;
    if (this.confirmedReach.size >= CONFIRMED_REACH_LIMIT && !this.confirmedReach.has(thread)) {
      for (const [savedThread, saved] of this.confirmedReach) {
        if (saved.key !== this.liveCoreKey(savedThread)) this.confirmedReach.delete(savedThread);
      }
      if (this.confirmedReach.size >= CONFIRMED_REACH_LIMIT) {
        const oldest = this.confirmedReach.keys().next().value;
        if (oldest !== undefined) this.confirmedReach.delete(oldest);
      }
    }
    this.confirmedReach.set(thread, { key, value, asked });
  }
  private cancelSecretsLookup(
    thread: string,
    reason = "The thread's sandbox changed. Try again.",
  ): void {
    const lookup = this.secretsInFlight.get(thread);
    if (!lookup) return;
    this.secretsInFlight.delete(thread);
    lookup.controller.abort(new CloudroomError(reason));
  }
  /** The website's `secrets` answer for a thread's sandbox. `v: 2`: this app keeps a sandbox without Mac access to its
   *  own tree too (`accessRefusal`), so it gets the real lists, never the empty ones older apps get for such a sandbox.
   *  A website before `v: 2` refuses it with a 400, and then answers the plain request with the real lists. Confirmed
   *  answers are kept per live `(origin, token)`, concurrent lookups share one request, and transient network/5xx/429/408
   *  failures retry twice within the shared deadline (#2059, #4153). `mac`: the caller acts on its Mac access, so unless
   *  the sandbox is `lasting`, only an answer asked within `REACH_KEEP_MS` counts, also a shared or late one. */
  private async secretsAnswer(thread: string, fresh = false, mac = true): Promise<SecretsAnswer> {
    if (fresh) this.invalidateReach(thread);
    const timed = mac && !this.lasting(thread);
    const liveKey = this.liveCoreKey(thread);
    if (liveKey) {
      const cached = this.confirmedReach.get(thread);
      if (cached && cached.key === liveKey && !cached.recheck && (!timed || standing(cached.asked))) return cached.value;
    }
    let running = this.secretsInFlight.get(thread);
    if (!running || running.key !== liveKey || running.epoch !== this.reachEpoch) {
      if (running?.key !== liveKey) this.cancelSecretsLookup(thread);
      const startEpoch = this.reachEpoch;
      const controller = new AbortController();
      const cancel = AbortSignal.any([this.session.signal, controller.signal]);
      const deadline = Date.now() + SECRETS_TIMEOUT_MS;
      const promise = (async () => {
        const ask = (v2: boolean) =>
          this.call(
            { action: "secrets", thread, ...(v2 ? { v: 2 } : {}) },
            "sandboxes",
            undefined,
            deadline,
            cancel,
          );
        let v2 = true;
        for (let attempt = 0; ; attempt++) {
          try {
            const epoch = this.reachEpoch;
            const asked = askedNow();
            const raw = await ask(v2).catch((error: unknown) => {
              if (v2 && error instanceof CloudroomError && error.status === 400) {
                v2 = false;
                return ask(false);
              }
              throw error;
            });
            cancelled(cancel);
            const value = secretsAnswerSchema.parse(raw);
            if (liveKey && this.liveCoreKey(thread) === liveKey && epoch === this.reachEpoch) {
              this.saveConfirmedReach(thread, liveKey, value, asked);
            }
            return { value, asked };
          } catch (error) {
            const delay = SECRETS_RETRY_MS[attempt];
            if (
              delay === undefined ||
              Date.now() + delay >= deadline ||
              !transientSecretsError(error, cancel)
            )
              throw error;
            await waitWithAbort(delay, cancel);
          }
        }
      })().finally(() => {
        if (this.secretsInFlight.get(thread)?.controller === controller)
          this.secretsInFlight.delete(thread);
      });
      running = { key: liveKey, epoch: startEpoch, controller, promise };
      this.secretsInFlight.set(thread, running);
    }
    const { value, asked } = await running.promise;
    if (timed && !standing(asked)) throw new CloudroomConnectionError("Cloudroom couldn't confirm this sandbox's Mac access in time. Try again.");
    return value;
  }
  /** Whether this run last saw the sandbox awake, without asking the website. */
  isAwake(thread: string): boolean { return this.views.get(thread)?.state === "awake" || this.awake.has(thread); }
  /** Whether a wake or preload request for this sandbox is currently in flight. */
  isWaking(thread: string): boolean { return !this.isAwake(thread) && (this.wakes.has(thread) || this.preloads.has(thread)); }
  hasAwakeIssue(): boolean { return this.awakeIssue !== null; }
  isForgotten(thread: string): boolean { return this.forgotten.has(thread); }

  private plan: string | null = null;
  currentPlan(): string | null { return this.plan; }
  private usage: { value: PlanUsage | null; next: number; lockedModels?: string[] } | null = null;
  private usageRefresh: Promise<void> | null = null;
  private lastForcedUsageAt = 0;
  /** When Free's monthly thread cap resets: with its credits (ADR 20261124-160120). An hour from now when not known yet. */
  private freeCapResetAt(): number {
    const reset = Date.parse(this.usage?.value?.resetsAt ?? "");
    return Number.isFinite(reset) && reset > Date.now() ? reset : Date.now() + 3_600_000;
  }
  /** Free's Cloud is used up, so the new-thread screen warns before a send: its credits, or its monthly thread cap, which
   *  this app learns from a refused start. `resetsAt`: when both come back. Null for paid plans and while Cloud is open. */
  cloudLimit(): { kind: "credits" | "threads"; resetsAt: string | null } | null {
    if (this.plan !== "free") return null;
    const resetsAt = this.usage?.value?.resetsAt ?? null;
    if (this.limit?.on) return { kind: "credits", resetsAt };
    return this.capped.size > 0 && !(Date.parse(resetsAt ?? "") <= Date.now()) ? { kind: "threads", resetsAt } : null;
  }
  /** Forgets Free's monthly thread cap (`cloud_agent_limit`, ADR 20261124-160120): refusals, waits, and capped threads. */
  private liftFreeCap(): void {
    if (this.refused?.code === AGENT_LIMIT) this.refused = null;
    for (const [thread, waiting] of this.backoff) if (waiting.refusal?.code === AGENT_LIMIT) this.backoff.delete(thread);
    this.capped.clear();
  }
  private fetchUsage(): Promise<void> {
    if (this.usageRefresh) return this.usageRefresh;
    this.usageRefresh = this.call({ action: "usage" }).then((value) => {
      // A website without credits (say, rolled back) shows no card rather than old units.
      const parsed = z.object({ plan: z.string(), credits: z.number().nullable(), credits_limit: z.number(), resets_at: z.string().nullable().catch(null),
        extra_credits: z.number().catch(0), extra_credits_total: z.number().catch(0), call_eligible: z.boolean().optional(), threads_left: z.number().nullable().catch(null), threads_hour_left: z.number().nullable().catch(null), locked_models: z.array(z.string()).catch([]) }).safeParse(value);
      const recheck = z.object({ recheck_seconds: z.number().default(600) }).parse(value).recheck_seconds;
      // The website returns awake families above its low mark, and marks the hot ones. A line, once shown, stays
      // until its family drops below that mark, so it never blinks on and off. Older websites send none; `null` means
      // the website couldn't read it, so the lines stay as they are.
      const sent = (value as { burning?: unknown } | null)?.burning;
      if (sent !== null) {
        const rows = burningSchema.parse(sent ?? []);
        this.burning = new Map(rows.filter((row) => row.hot || this.burning.has(row.thread)).map((row) => [row.thread, { credits: row.credits, subagents: row.subagents }]));
        this.coachBurning = new Map(rows.filter((row) => row.hot || row.burst).map((row) => [row.thread, { credits: row.credits, subagents: row.subagents, ...(row.programs?.length ? { programs: row.programs } : {}) }]));
      }
      const rawRefunds = (value as { refunds?: unknown } | null)?.refunds;
      if (Array.isArray(rawRefunds) && rawRefunds.length > 0) {
        const parsedRefunds = creditRefundsSchema.safeParse(rawRefunds);
        if (parsedRefunds.success && parsedRefunds.data.length > 0) {
          try { this.onRefunds(parsedRefunds.data); }
          catch (error) { console.warn("Failed to record credit refunds:", error instanceof Error ? error.message : String(error)); }
        }
      }
      // Bought or gifted credits lift Free's monthly thread cap on the website, so the app stops waiting on it too.
      if (parsed.success && parsed.data.plan === "free" && parsed.data.extra_credits > 0) this.liftFreeCap();
      this.usage = {
        value: parsed.success ? { plan: parsed.data.plan, credits: parsed.data.credits, creditsLimit: parsed.data.credits_limit, resetsAt: parsed.data.resets_at,
          extraCredits: parsed.data.extra_credits, extraCreditsTotal: parsed.data.extra_credits_total, callEligible: parsed.data.call_eligible ?? parsed.data.plan !== "free",
          threadsLeft: parsed.data.threads_left, threadsHourLeft: parsed.data.threads_hour_left } : null,
        lockedModels: parsed.data?.locked_models ?? [],
        next: Date.now() + Math.max(recheck, 60) * 1000,
      };
    }, () => { this.usage = { ...this.usage, value: this.usage?.value ?? null, next: Date.now() + RECHECK_MS }; }).finally(() => { this.usageRefresh = null; });
    return this.usageRefresh;
  }
  /** Refreshes plan, limit state, and Cloud Credits right away when returning from /billing, at most once per 15 s. */
  async refreshUsageNow(): Promise<void> {
    const now = Date.now();
    if (now - this.lastForcedUsageAt < 15_000) return;
    this.lastForcedUsageAt = now;
    await this.checkMode().catch(() => {});
    if (!this.plan) return;
    if (this.usage) this.usage = { ...this.usage, next: 0 };
    await this.fetchUsage();
  }
  /** The built-in agent's models this account can't use, as the website says (docs/scopes/cloudroom-agent.md). Accounts in the
   *  cloud queue or a blocked region have no usage card, so they ask once per run, and again after paying. */
  lockedModels(): string[] {
    if (this.plan !== "free") return [];
    if (this.queue && !this.usage?.value && !this.usageRefresh && Date.now() >= (this.usage?.next ?? 0)) void this.fetchUsage();
    return this.usage?.lockedModels ?? [];
  }
  /** The account's usage; null while billing is off, in the cloud queue, or before the website answers. Its plan is
   *  refreshed with forNewThreads(); the usage itself as often as the website says, unless `refresh` is false. */
  planUsage(refresh = true): PlanUsage | null {
    if (!this.plan || this.queue) return null;
    if (refresh && !this.usageRefresh && Date.now() >= (this.usage?.next ?? 0)) void this.fetchUsage();
    // A plan change shows nothing until the next check, never the old plan's card.
    return this.usage?.value?.plan === this.plan ? this.usage.value : null;
  }

  private burning = new Map<string, CreditBurn>();
  private coachBurning = new Map<string, CreditBurn>();
  /** Thread families burning credits fast, by top thread; refreshed with planUsage(), empty when it shows nothing. */
  creditBurn(): Record<string, CreditBurn> {
    return this.planUsage(false) ? Object.fromEntries(this.burning) : {};
  }
  /** Hot or burst-burning family for Burn Coach prompt injection, from the same cached usage poll. */
  burnCoach(threadId: string): CreditBurn | null {
    return this.planUsage(false) ? this.coachBurning.get(threadId) ?? null : null;
  }

  /** When the account's credits were used, hour by hour (Settings → Analytics). Asked only while that page is open. */
  async usageWave(): Promise<unknown> {
    return z.object({ wave: z.unknown() }).parse(await this.call({ action: "usage_wave" })).wave ?? null;
  }

  /** `room-cli usage [--days | --threads | THREAD_ID]` on this computer: the website's answer, as Cloud threads get it. */
  async usageView(view?: string): Promise<unknown> {
    return this.call({ action: "usage_view", ...(view ? { view } : {}) });
  }

  /** One Cloud thread's billed credits and its sandbox's CPU per minute, for the purpose card. Asked when it opens. */
  async threadCredits(thread: string) {
    return threadCreditMinutesSchema.parse(await this.call({ action: "thread_credits", thread }));
  }

  /** What the account's cloud offers, read by the website from a running spare or sandbox. Null until one runs. */
  async capabilities(): Promise<unknown> {
    return z.object({ capabilities: z.unknown() }).parse(await this.call({ action: "capabilities" })).capabilities ?? null;
  }

  wokeSince(thread: string, at: number): boolean { return (this.wakeStarts.get(thread) ?? 0) >= at; }

  startupSince(thread: string, at: number) {
    const startup = this.views.get(thread)?.startup;
    const versions = this.wakeHarnesses.get(thread);
    if (!this.wokeSince(thread, at)) return { startup_source: "reuse" as const, sandbox_start_ms: 0, versions };
    return { startup_source: startup?.source ?? null, sandbox_start_ms: startup?.duration_ms ?? null, versions };
  }

  private warmed: { project: string; at: number } | null = null;
  private warmEvery = WARM_RECHECK_MS;
  /** Asks the website to keep hot spare sandboxes ready for the next cloud threads, in any project. The project lets it
   *  build that project's template. Paced by server `recheck_ms` (default 5m) per project. `moved`: its repo just changed
   *  on this computer, so the website moves its template and loops there too, which it otherwise does only at a person's Cloud start (#2548). */
  async warm(project: SandboxProject, trigger: SandboxTrigger = "composer", moved = false): Promise<void> {
    if (!moved && this.warmed?.project === project.id && Date.now() - this.warmed.at < this.warmEvery) return;
    this.warmed = { project: project.id, at: Date.now() };
    const answer = await this.call({ action: "warm", project: project.id, trigger, ...(project.repository ? { repository: project.repository, folder: project.folder } : {}), ...(moved ? { moved: true } : {}), harnesses: await macHarnessVersions() });
    const next = recheckMsSchema.parse((answer as { recheck_ms?: unknown } | null)?.recheck_ms);
    if (next !== undefined) this.warmEvery = next;
  }

  /** Forgets what was learned under the last account: sandbox tokens, uploaded logins and config, and its settings. */
  reset(): void {
    this.session.abort(new CloudroomError(ACCOUNT_CHANGED));
    this.session = new AbortController();
    cancelMcpSignIns();
    this.signIns = null;
    this.agentGrant = null;
    this.uncensoredGrant = null;
    this.lastExtraCredits = 0;
    this.mcpNames.clear();
    this.mcpAt = 0;
    this.mcpDigest = null;
    this.deepapiNext = 0;
    this.deepapi = null;
    this.deepapiKey = null;
    this.views.clear();
    this.reachEpoch++;
    this.confirmedReach.clear();
    this.burning.clear();
    this.coachBurning.clear();
    this.awake = new Map();
    this.awakeSeeded = false;
    this.recheckedAt.clear();
    this.forgotten.clear();
    this.awakeNext = 0;
    this.awakeGen++;
    this.awakeIssue = null;
    this.awakeCheck = null;
    this.awakeForced = false;
    this.backoff.clear();
    this.restoreProgress.clear();
    this.clearTimers();
    this.pausedAnswers = 0;
    this.uploaded.clear();
    this.modeApplied = ++this.modeRequest;
    this.mode = null;
    this.renewal = null;
    this.modeEvery = MODE_RECHECK_MS;
    this.limit = null;
    this.plan = null;
    this.capacity = null;
    this.preloadOn = false;
    this.preloaded.clear();
    this.preloadQueue.length = 0;
    this.usage = null;
    this.capped.clear();
    this.refused = null;
    this.warmed = null;
    this.warmEvery = WARM_RECHECK_MS;
    this.invalidateAutomations();
    this.copiedAt = 0;
    this.activeCopy = null;
    this.pulledAt = 0;
    cloudClaude = null;
    this.configAt = 0;
    this.configRetry = null;
    this.configDigest = this.configStamp = "";
    this.configIssue = null;
    this.configLeftOut = [];
    this.configOwner = null;
    // The next sign-in asks again whether the website lists threads, instead of keeping an old "no" for an hour.
    this.threadsSupport = null;
    this.threadsFailed = 0;
  }

  /** Woken again and again, yet nobody answers: the next try waits a minute. */
  rest(thread: string): void { this.backoff.set(thread, { until: Date.now() + 60_000, delay: 60_000, tries: 1, refusal: null }); }
  /** A broken stream or failed request may mean the sandbox went to sleep; look it up again next time. */
  forget(thread: string): void {
    this.views.delete(thread);
    this.awake.delete(thread);
    this.confirmedReach.delete(thread);
    this.cancelSecretsLookup(thread);
    this.forgotten.set(thread, ++this.forgetSeq);
  }
  /** Clears retry cooldowns (and missing-VPS holds) on user Retry without bypassing account limits, queue, or restore holds. */
  retryNow(thread: string): void {
    this.recheckedAt.delete(thread);
    if (this.awakeIssue) this.awakeNext = 0;
    const refusal = this.backoff.get(thread)?.refusal;
    if (refusal === null || refusal?.code === VPS_MISSING || refusal?.code === "sandbox_archived") this.backoff.delete(thread);
  }
  private drop(thread: string): void {
    this.cancelTransferWake(thread, true);
    this.views.delete(thread);
    this.awake.delete(thread);
    this.confirmedReach.delete(thread);
    this.cancelSecretsLookup(thread);
    this.forgotten.delete(thread);
    this.recheckedAt.delete(thread);
    this.clearRestoreRetry(thread);
  }
  /** What the website says the thread's sandbox is doing. Never wakes it; the answer isn't kept. */
  async state(thread: string): Promise<View["state"]> { return viewSchema.parse(await this.call({ action: "lookup", thread })).state; }

  /** Whether each thread runs on the user's own VPS (ADR 0319), from the website's last answer about it. */
  private placed = new Map<string, boolean>();
  private readonly lookedUp = new Set<string>();
  onVps(thread: string): boolean {
    const known = this.placed.get(thread);
    if (known !== undefined || !thread || !this.vpsConnected || this.lookedUp.has(thread)) return known === true;
    // Found only through the awake list (say, after the app restarted), which doesn't say: a lookup, once.
    this.lookedUp.add(thread);
    const epoch = this.reachEpoch;
    void this.call({ action: "lookup", thread }).then(value => this.remember(viewSchema.parse(value), true, epoch), () => {});
    return false;
  }
  /** Whether the website's last answer put this thread in Cloud, not on the VPS. Never asks: unknown is false. */
  knownInCloud(thread: string): boolean { return this.placed.get(thread) === false; }
  /** A VPS thread's move to Cloud: under way, or failed (the copy didn't finish, so it stayed on the VPS). */
  private moves = new Map<string, "moving" | "failed">();
  moveState(thread: string): "moving" | "failed" | null { return this.moves.get(thread) ?? null; }
  /** True while an outage holds the thread and the user may continue from its older copy instead. */
  copyChoice(thread: string): boolean { return this.backoff.get(thread)?.refusal?.code === OUTAGE_CHOICE && !this.isAwake(thread); }
  /** The user's pick during an outage: the website restores the thread from its copy on the backup at its next wake,
   *  which goes right away. Newer work in the old sandbox is lost. */
  async continueFromCopy(thread: string): Promise<void> {
    await this.call({ action: "from_copy", thread });
    this.backoff.delete(thread);
    this.restoreProgress.delete(thread);
    this.clearRestoreRetry(thread);
  }
  /** The user's "Clear caches & builds" on a sandbox whose Core can't come up (#4442): the website clears its disk
   *  before setup, then wakes it as usual. `cleared` false: its Core answered and nothing ran. `freed` null: the clear
   *  went, but its reply was lost. */
  async clearDisk(thread: string): Promise<{ cleared: boolean; freed: number | null }> {
    const harnesses = await macHarnessVersions(), epoch = this.reachEpoch;
    const value = await this.call({ action: "clear_disk", thread, harnesses });
    const { cleared, freed_bytes: freed } = z.object({ cleared: z.boolean(), freed_bytes: z.number().nullable() }).parse(value);
    this.remember(viewSchema.parse(value), true, epoch);
    this.backoff.delete(thread);
    this.restoreProgress.delete(thread);
    this.clearRestoreRetry(thread);
    this.markLocalWake(thread);
    return { cleared, freed };
  }
  /** Moves a VPS thread to Cloud: the website copies it off the VPS, and its next wake starts it in Cloud. Looks it up
   *  every 5 s (a lookup never wakes) until it lands in Cloud or the copy fails, for up to 35 minutes. */
  async move(thread: string): Promise<void> {
    const moveEpoch = this.reachEpoch;
    const view = this.remember(viewSchema.parse(await this.call({ action: "move", thread })), true, moveEpoch);
    this.awake.delete(thread);
    this.backoff.delete(thread);
    this.restoreProgress.delete(thread);
    this.clearRestoreRetry(thread);
    if (!view.vps) { this.moves.delete(thread); return; }
    this.moves.set(thread, "moving");
    const until = Date.now() + 35 * 60_000;
    const check = () => {
      const epoch = this.reachEpoch;
      void this.call({ action: "lookup", thread }).then(value => viewSchema.parse(value), () => null).then(found => {
        if (found) this.remember(found, true, epoch);
        // Copying keeps the row awake on the VPS. Anything else there means the copy failed and it went to sleep.
        if (found && !found.vps) this.moves.delete(thread);
        else if (found && found.state !== "awake") this.moves.set(thread, "failed");
        else if (Date.now() < until) setTimeout(check, 5_000).unref();
        else this.moves.delete(thread);
      });
    };
    setTimeout(check, 5_000).unref();
  }
  startTimers(): void {
    if (this.timers.signal.aborted) this.timers = new AbortController();
  }
  stopTimers(): void {
    this.timers.abort(new CloudroomError("Cloudroom stopped."));
    this.clearTimers();
  }
  private clearTimers(): void {
    for (const thread of this.secretsInFlight.keys())
      this.cancelSecretsLookup(thread, "Cloudroom stopped.");
    for (const r of this.restoreRetries.values()) if (r.timer) clearTimeout(r.timer);
    this.restoreRetries.clear();
  }
  private clearRestoreRetry(thread: string): void {
    const r = this.restoreRetries.get(thread);
    if (r?.timer) clearTimeout(r.timer);
    this.restoreRetries.delete(thread);
  }
  /** Schedules one bounded background wake retry after `sandbox_restoring` (5 m cap) so switching tabs still finishes waking. */
  continueRestore(thread: string, retry: () => void): void {
    const waiting = this.backoff.get(thread);
    if (this.timers.signal.aborted || this.session.signal.aborted || this.isAwake(thread) || waiting?.refusal?.code !== "sandbox_restoring") return;
    const now = Date.now(), existing = this.restoreRetries.get(thread);
    if (existing?.timer) return;
    const until = existing?.until ?? now + 5 * 60_000;
    if (now >= until) { this.restoreRetries.delete(thread); return; }
    const session = this.session.signal, timers = this.timers.signal;
    const delay = Math.min(Math.max(waiting.until - now, 250) + 100, Math.max(250, until - now));
    const slot: { timer?: ReturnType<typeof setTimeout>; until: number } = { until };
    slot.timer = setTimeout(() => {
      slot.timer = undefined;
      if (session.aborted || timers.aborted || this.isAwake(thread) || this.wakes.has(thread)) return;
      if (this.backoff.get(thread)?.refusal?.code === "sandbox_restoring") retry();
    }, delay);
    slot.timer.unref();
    this.restoreRetries.set(thread, slot);
  }
  coolingDown(thread: string | null): boolean { return Boolean(thread && (this.backoff.get(thread)?.until ?? 0) > Date.now()); }
  private pruneStaleWait(thread: string): void {
    const waiting = this.backoff.get(thread), code = waiting?.refusal?.code ?? "";
    if (waiting && (code === "sandbox_restoring" || TRANSIENT_WAITS.has(code)) && !this.wakes.has(thread) && Date.now() > waiting.until + 90_000) {
      this.backoff.delete(thread);
      this.restoreProgress.delete(thread);
      this.clearRestoreRetry(thread);
    }
  }
  /** Whether the sandbox's server holds its wake back (restarting, restoring, full): a wait, not a failure. */
  held(thread: string): boolean { return !this.isAwake(thread) && WAIT_CODES.has(this.backoff.get(thread)?.refusal?.code ?? ""); }
  reconnectReason(thread: string): string | undefined { return this.backoff.get(thread)?.notice; }
  /** The website's words for a wake that waits on its server ("The server running this thread is restarting…") or that
   *  it refused (credits, a plan cap, the queue, the region), until a wake gets through or the sandbox is seen awake. */
  waitNotice(thread: string): string | null {
    this.pruneStaleWait(thread);
    const refusal = this.backoff.get(thread)?.refusal;
    if (!refusal || this.isAwake(thread)) return null;
    if (this.wakes.has(thread) && TRANSIENT_WAITS.has(refusal.code ?? "")) return null;
    // A refused start shows its reason, never "Reconnecting…" (F#6505); unlike WAIT_CODES it keeps its own retry.
    return WAIT_CODES.has(refusal.code ?? "") || startRefused(refusal) || refusal.code === BUDGET_LIMIT || refusal.code === VPS_MISSING ? refusal.message : null;
  }
  /** Live restore progress while `sandbox_restoring` is active (falls back to 0% for generic restore waits). */
  restoreState(thread: string): CloudRestoreProgress | null {
    this.pruneStaleWait(thread);
    const refusal = this.backoff.get(thread)?.refusal;
    if (refusal?.code !== "sandbox_restoring" || this.isAwake(thread)) return null;
    return this.restoreProgress.get(thread) ?? (/^Restoring this thread/i.test(refusal.message) ? { state: "running", doneMb: 0, totalMb: 0, pct: 0 } : null);
  }
  /** Whether a Cloud start is held by a plan limit, credits, queue, or region block (not a silent failure). */
  isStartRefused(thread: string): boolean {
    const refusal = this.backoff.get(thread)?.refusal;
    return Boolean(refusal && (startRefused(refusal) || refusal.code === BUDGET_LIMIT) && !this.isAwake(thread));
  }

  /** Saves a thread's title, project name, harness, model, Core session ID, and the thread that started it on the
   *  website (ADR 0182, 0239, 0256). A `v: 2` label (#237) changes only the fields it sends, and its session only fills
   *  an empty one; the whole label is for websites before that. */
  async label(thread: string, label: { title?: string | null; project_name?: string | null; project?: string; session?: string; harness?: string; model?: string | null; reasoning?: string; parent?: string | null; moved?: true; pinned_at?: string | null; hidden?: boolean; v?: 2 }): Promise<boolean> {
    return z.object({ saved: z.boolean() }).catch({ saved: false }).parse(await this.call({ action: "label", thread, ...label })).saved;
  }
  /** Starts the thread that takes over from `thread` (ADR 20270101-193103). Asking again with the same ID continues the same
   *  start, so this waits up to 5 minutes for a big repo, a slow boot, or an old thread that is still being restored. */
  async fresh(thread: string, input: Record<string, unknown>): Promise<{ id: string; started: boolean }> {
    for (const until = Date.now() + 300_000; ; await waitWithAbort(2_000, this.session.signal)) {
      try {
        const fresh = z.object({ id: z.string(), started: z.boolean() }).parse(await this.call({ action: "fresh", thread, ...input }));
        if (fresh.started || Date.now() > until) return fresh;
      } catch (error) {
        const busy = error instanceof CloudroomConnectionError && !(error instanceof SandboxTransportError);
        const waits = busy || (error instanceof CloudroomError && (error.code === "sandbox_restoring" || TRANSIENT_WAITS.has(error.code ?? "")));
        if (!waits || Date.now() > until) throw error;
      }
    }
  }
  /** The account's Cloud threads changed since `since` (#237), `null` for all of them, 500 a page. */
  async threads(since: string | null, options?: { pinnedOnly?: boolean; openOnly?: boolean }): Promise<ThreadPage> {
    this.recheckReach(); // Its signal may have been missed.
    const page = threadPageSchema.parse(await this.call({
      action: "threads",
      ...(since ? { since } : {}),
      ...(options?.pinnedOnly ? { pinned_only: true } : {}),
      ...(options?.openOnly ? { open_only: true } : {}),
    }));
    this.threadsSupport = { ok: true, at: Date.now() };
    this.threadsFailed = 0;
    return page;
  }
  private threadsSupport: { ok: boolean; at: number } | null = null;
  /** Whether the website lists the account's Cloud threads (#237): then it takes `v: 2` labels and the other new calls.
   *  Asked once, and again hourly while it doesn't. */
  /** Whether the website lists threads (#237): asked once, then again hourly while it doesn't. Callers share a question
   *  in flight. `null`: it didn't answer (a blip), remembered for a minute; never read as an older website. `fresh` asks
   *  again within that minute: the list has its own retries (cloud-sync.ts). */
  async followsThreads(fresh = false): Promise<boolean | null> {
    const known = this.threadsSupport;
    if (known && (known.ok || Date.now() - known.at < 3_600_000)) return known.ok;
    if (!fresh && Date.now() - this.threadsFailed < 60_000) return null;
    return this.threadsAsking ??= this.threads(`${new Date().toISOString()}~`).then(() => true, (error: unknown) => {
      // Only a website before #237 says no: it refuses the unknown `since` with a 400. Anything else is a blip asked again
      // in a minute (#1655): no answer, a timeout, a busy website, an unreadable body, a proxy's page, a sign-in that ended.
      if (!(error instanceof CloudroomError && error.status === 400)) {
        this.threadsFailed = Date.now();
        return null;
      }
      this.threadsSupport = { ok: false, at: Date.now() };
      return false;
    }).finally(() => { this.threadsAsking = null; });
  }
  private threadsAsking: Promise<boolean | null> | null = null;
  private threadsFailed = 0;
  /** A page of a Cloud thread's saved records, as Core streams them (#237). Never wakes the thread. */
  async records(thread: string, session: string, after: number): Promise<{ records: SessionRecord[]; more: boolean }> {
    return z.object({ records: z.array(z.unknown()), more: z.boolean() }).parse(await this.call({ action: "records", thread, session, after, limit: 1000 })) as { records: SessionRecord[]; more: boolean };
  }
  /** Teleport to Local closed `session`: the website stops sending this thread's Cloud subagents' reports there. Their next
   *  report or tell here asks about a teammate's mark again (`CloudChildren.steeredHome`), even if this move's signal is lost.
   *  Sent only under `account`'s sign-in: another account's answer would drop the move unsent. */
  async markLocal(thread: string, session: string, account: string): Promise<boolean> {
    this.recheckReach();
    const only = await this.bind();
    if (only.account.userId !== account) throw new CloudroomError(ACCOUNT_CHANGED);
    return z.object({ saved: z.boolean() }).catch({ saved: false }).parse(await this.call({ action: "local", thread, session }, "sandboxes", only)).saved;
  }
  async archive(thread: string): Promise<void> { this.drop(thread); await this.call({ action: "archive", thread }); }
  async refreshCodex(thread: string): Promise<void> { await this.call({ action: "codex", thread }); }
  async refreshGithub(thread: string): Promise<void> { await this.call({ action: "github", thread }); }
  /** A short-lived download link for an experiment's code, so its sandbox never gets a GitHub login. */
  async codeLink(thread: string, repository: string, branch?: string): Promise<string> { return z.object({ url: z.string().url() }).parse(await this.call({ action: "code", thread, repository, branch })).url; }
  /** An unarchive right after an archive finds the sandbox busy until the archive ends (up to ~60 s), so keep trying. */
  async restore(thread: string, session?: string): Promise<void> {
    this.drop(thread);
    this.backoff.delete(thread);
    this.restoreProgress.delete(thread);
    for (let tries = 1; ; tries++) {
      // `session`: the one the user restored, so its loops the archive paused run again (#237; older websites ignore it).
      try { return void await this.call({ action: "restore", thread, ...(session ? { session } : {}) }); }
      catch (error) { if (!(error instanceof CloudroomConnectionError) || tries >= 30) throw error; }
      await new Promise(resolve => setTimeout(resolve, 3_000));
    }
  }
  async remove(thread: string): Promise<void> {
    this.drop(thread);
    const reply = await this.call({ action: "remove", thread }) as { thread?: unknown; state?: unknown };
    if (reply.thread !== thread || reply.state !== "deleted") {
      throw new CloudroomConnectionError("The website returned an unexpected sandbox removal reply.");
    }
  }

  /** The account signed in now, bound before reading a login for `saveLogin`, so a switch during the read fails instead of saving to the next account (#1940). */
  bindLogin(): Promise<AccountRequest> { return this.bind(); }

  /** Saves a login for every sandbox of this account (ADR 0145), skipping values already uploaded. */
  /** A `background` save (not one the user just asked for) is dropped while the login is disconnected (ADR 0327).
   *  `chosen` marks a GitHub login the user just connected by hand: only that may replace a picked-repos login (#2084).
   *  Answers whether the website now holds the value. */
  saveLogin(
    name: SandboxLogin,
    value: string,
    only?: AccountRequest,
    background = false,
    chosen = false,
    extra?: { accountMode?: "add"; envId?: string | null; thread?: string },
  ): Promise<boolean> {
    const signal = this.session.signal;
    return this.withLogins(async () => {
      if (background && (await this.skipLogins()).has(name)) return false;
      await this.putLogin(name, value, only ?? await this.bind(signal), chosen, extra);
      return true;
    });
  }

  private async putLogin(
    name: SandboxLogin,
    value: string,
    only: AccountRequest,
    chosen = false,
    extra?: { accountMode?: "add"; envId?: string | null; thread?: string },
  ): Promise<void> {
    const digest = createHash("sha256").update(value).digest("hex");
    // Explicit user actions (`chosen` or adding another GitHub account) always upload.
    if (!chosen && !extra?.accountMode && !extra?.thread && this.uploaded.get(name) === digest) return;
    const session = this.session.signal;
    const body: Record<string, unknown> = { name, value };
    if (chosen) body.chosen = true;
    if (extra?.accountMode) body.accountMode = extra.accountMode;
    if (extra?.envId) body.envId = extra.envId;
    if (extra?.thread) body.thread = extra.thread;
    await this.call(body, "logins", only);
    // A caller-bound save outlives a reset, but its digest never fills the next account's cache.
    if (!session.aborted && !extra?.accountMode) this.uploaded.set(name, digest);
    if (!session.aborted) this.invalidateAutomations();
  }

  /** This computer's Hermes login, saved and written into one thread's awake sandbox: other sandboxes get a Hermes login
   *  at wake only. Nothing is sent while the user keeps Hermes's login out of Cloud. */
  async copyMacHermes(thread: string): Promise<void> {
    const value = await macHermesLogin();
    if (value) await this.saveLogin("hermes", value, undefined, true, false, { thread });
  }

  /** This computer's OpenCode login and cloud-reachable providers, saved and written into one thread's awake sandbox.
   *  Binds the signed-in account before reading local credentials so an account switch never uploads to the next account. */
  async copyMacOpencode(thread: string): Promise<void> {
    const signal = this.session.signal;
    const only = await this.bind(signal);
    const value = await macOpencodeCloudLogin();
    if (value && !signal.aborted) await this.saveLogin("opencode", value, only, true, false, { thread });
  }

  /** The account's Codex accounts, which only the website renews (codex-accounts.ts). Sent to `account` or nowhere. */
  codexAccounts(body: Record<string, unknown>, account: SandboxAccount): Promise<unknown> {
    return this.call(body, "codex-accounts", { account, signal: AbortSignal.timeout(120_000) });
  }

  /** The account's Cloud environment, shared with the website: variables (names only), repos, and the setup script. */
  async environment(request: CloudEnvironmentRequest | McpChange, only?: AccountRequest): Promise<CloudEnvironment> {
    const session = this.session.signal;
    const bound = only ?? await this.bind(session, 401);
    const environment = environmentSchema.parse(await this.call(request, "environment", bound));
    if (!session.aborted && sameAccount(await this.account().catch(() => null), bound.account) && !session.aborted) {
      // Create returns the new environment, delete returns Default. Cache the one we received.
      if (request.action === "deleteEnv") this.mcpNames.delete(request.envId);
      const envId = environment.envId ?? null;
      if (envId || !("envId" in request && request.envId) || request.action === "deleteEnv") {
        this.mcpNames.set(envId, { website: bound.account.website, userId: bound.account.userId, names: environment.mcp });
      }
      if (environment.skillsSource) this.configOwner = environment.skillsSource;
    }
    return environment;
  }

  async autoDelete(body: { action: "get" | "deleted" } | { action: "set"; days: number | null }): Promise<unknown> {
    return this.call(body, "auto-delete");
  }

  /** Settings > Cloud > Thread access (ADR 0286), saved and enforced on the website. */
  /** `environments`: this app reaches only a Cloud thread's own Cloud environment for it (`CloudChildren.outsideRefusal`),
   *  so the website gives it the real level, even for an account with a named environment (ADR 20261201-163000). */
  async threadAccess(body: { action: "get" } | { action: "set" | "lower"; level: string }): Promise<unknown> {
    return this.call(body.action === "get" ? { ...body, environments: true } : body, "thread-access");
  }

  /** The user's own VPS (ADR 0319): status with live health, a pairing code, the two switches, or disconnect. */
  async vps(body: { action: "status" | "code" | "disconnect" } | { action: "settings"; useForCloud?: boolean; fallback?: boolean }): Promise<unknown> {
    const value = await this.call(body, "vps");
    if (body.action === "disconnect") this.vpsConnected = false;
    else if (typeof (value as { connected?: unknown }).connected === "boolean") this.vpsConnected = (value as { connected: boolean }).connected;
    return value;
  }

  /** Remembers a new Cloud thread's first-wake hints until its first wake sends them. */
  firstWakeHints(thread: string, hints: FirstWake): void {
    this.firstWake.set(thread, hints);
  }

  private automationsGen = 0;
  private automationsList: { at: number; value: unknown } | null = null;
  private automationsListInFlight: Promise<unknown> | null = null;
  private automationsSettings: { at: number; value: unknown } | null = null;
  private automationsSettingsInFlight: Promise<unknown> | null = null;

  /** Drops the shared cached Cloud loops list and settings (account reset, login fix, or loop mutation). */
  invalidateAutomations(): void {
    this.automationsGen++;
    this.automationsList = null;
    this.automationsListInFlight = null;
    this.automationsSettings = null;
    this.automationsSettingsInFlight = null;
  }

  /** Cloud automations live on the website, which runs them while this Mac is off (ADR 0212). */
  async automations(body: Record<string, unknown>, options?: { cached?: boolean }): Promise<unknown> {
    const isList = body.action === "list" && Object.keys(body).length === 1;
    const isSettingsRead = body.action === "settings" && Object.keys(body).length === 1;
    const isSettingsWrite = body.action === "settings" && Object.keys(body).length > 1;
    if (isList && options?.cached) {
      if (this.automationsList && Date.now() - this.automationsList.at < AUTOMATIONS_LIST_CACHE_MS) return this.automationsList.value;
      if (this.automationsListInFlight) return this.automationsListInFlight;
    }
    if (isSettingsRead && options?.cached) {
      if (this.automationsSettings && Date.now() - this.automationsSettings.at < AUTOMATIONS_SETTINGS_CACHE_MS) return this.automationsSettings.value;
      if (this.automationsSettingsInFlight) return this.automationsSettingsInFlight;
    }
    const mutates = AUTOMATION_MUTATIONS.has(String(body.action));
    if (mutates || isSettingsWrite) this.invalidateAutomations();
    const gen = this.automationsGen;
    const run = this.call(body, "automations");
    if (isList) this.automationsListInFlight ??= run;
    if (isSettingsRead) this.automationsSettingsInFlight ??= run;
    try {
      const value = await run;
      if (isList && this.automationsGen === gen) this.automationsList = { at: Date.now(), value };
      if ((isSettingsRead || isSettingsWrite) && this.automationsGen === gen) this.automationsSettings = { at: Date.now(), value };
      // The website starts the run at once, so its thread shows within seconds, not at the next check.
      if (body.action === "run") { this.soonUntil = Date.now() + SOON_FOR_MS; this.awakeNext = 0; }
      return value;
    } finally {
      // Also after an error: a Resume that failed again changed the loop before it answered.
      if (mutates) this.invalidateAutomations();
      if (this.automationsListInFlight === run) this.automationsListInFlight = null;
      if (this.automationsSettingsInFlight === run) this.automationsSettingsInFlight = null;
    }
  }

  /** Lazy project catalog sync for Mac-off PWA listing and instant Cloud thread starts. */
  async projects(body: Record<string, unknown>): Promise<unknown> {
    return this.call(body, "projects");
  }

  /** Snippets use local account identity and the existing membership cache before contacting hosting. */
  async snippets(body: Record<string, unknown>): Promise<unknown> {
    if (body.action === "identity") return (await this.account())?.userId ?? null;
    if (body.action === "team" && (await this.orgMember()) === false) return { org: null, items: [] };
    const bound = await this.bind();
    return this.call(body, "snippets", { ...bound, signal: AbortSignal.any([bound.signal, AbortSignal.timeout(8_000)]) });
  }

  /** Organizations live on the website (docs/scopes/organizations.md); the Organization plugin's requests pass through. */
  async org(body: Record<string, unknown>): Promise<unknown> {
    return this.call(body, "org");
  }

  /** A member's answer to the team's setup script. Only routes.ts `team-script`, behind the user's click, calls this. */
  async teamScript(body: Record<string, unknown>): Promise<unknown> {
    return this.call(body, "org-script");
  }

  /** Sharing, copying and removing a team API key. Only routes.ts `team-key`, behind the user's click, calls this. */
  async teamKey(body: Record<string, unknown>): Promise<unknown> {
    return this.call(body, "org-key");
  }

  /** Connectors gateway & OAuth live on the website (docs/scopes/connectors.md). Tokens stay server-side. */
  async connectors(body: Record<string, unknown>, timeoutMs = 30_000, signal?: AbortSignal): Promise<unknown> {
    const bound = await this.bind();
    const signals = [bound.signal, AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])];
    return this.call(body, "connectors", { ...bound, signal: AbortSignal.any(signals) });
  }

  /** Published plugins live on the website (docs/scopes/plugins.md); `room-cli plugin publish` and `unpublish` pass through. */
  async plugins(body: Record<string, unknown>): Promise<unknown> {
    return this.call(body, "plugins");
  }

  /** Shared projects live on the website (docs/scopes/shared-projects.md); the Shared projects plugin's requests pass through. */
  async projectShares(body: Record<string, unknown>): Promise<unknown> {
    return this.call(body, "project-shares");
  }

  /** What the Director learned lives on the website (docs/scopes/director.md#learning); the Director plugin's requests pass through. */
  async director(body: Record<string, unknown>): Promise<unknown> {
    // Short, like Snippets: a slow website never holds up a ping or the settings.
    const bound = await this.bind();
    return this.call(body, "director", { ...bound, signal: AbortSignal.any([bound.signal, AbortSignal.timeout(8_000)]) });
  }

  /** Both the claim and decision belong to the same signed-in account. */
  async consentSession(id: string) {
    const only = await this.bind();
    const deadline = Date.now() + 60_000;
    return {
      signal: only.signal,
      send: (approve?: boolean) => this.call({ action: "deepapi-consent", id, approve }, "logins", only, deadline),
    };
  }

  /** GPU sessions live on the website (docs/scopes/gpus.md): `room-cli gpu` steps, and the cards and answers of GpuApprovals. */
  async gpu(body: Record<string, unknown>): Promise<unknown> {
    return this.call(body, "gpu");
  }

  /** Whether a slow command in a Cloud thread is a job a GPU really speeds up, and what to offer (gpu-offer.ts). */
  async gpuOffer(check: { thread: string; command: string; said: string; earlier?: { command: string; ms: number }; early?: boolean }): Promise<unknown> {
    return this.call(check, "gpu-offer");
  }

  /** Whether a finished Cloud thread did a job worth repeating on a schedule (loop-offer.ts). */
  async loopOffer(job: { title: string; messages: string[]; reply: string }): Promise<unknown> {
    return this.call(job, "loop-offer");
  }

  /** Elastic Machines V1 approval cards and decisions (ADR 20261215-164307). */
  async sandboxResize(body: Record<string, unknown>): Promise<unknown> {
    return this.call(body, "sandbox-resize");
  }

  /** Hosting and storage live on the website: `room-cli deploy` and `room-cli storage`. */
  async hosting(body: Record<string, unknown>, product: "hosting" | "storage" = "hosting"): Promise<unknown> {
    return this.call(body, product);
  }

  /** `room-cli decide` (docs/scopes/decide.md): the website answers questions about a batch of files. */
  async decide(body: Record<string, unknown>): Promise<unknown> {
    return this.call(body, "decide");
  }

  /** A Local thread's notification for the account's phones (ADR 20261119-190200), from the push-notifications plugin. */
  async push(body: Record<string, unknown>): Promise<unknown> {
    return this.call(body, "push");
  }

  private agentGrant: { key: string; value: unknown; until: number; delay: number; error: unknown } | null = null;
  /** Cloudroom Agent (docs/scopes/cloudroom-agent.md): a token that can only buy inference, tied to this sign-in. Its
   *  plugin asks every few seconds, so an account change is seen at once. The website is asked once a day per sign-in,
   *  and after a failure with growing waits. */
  async inference(): Promise<unknown> {
    const account = await this.account();
    if (!account) {
      this.agentGrant = null;
      throw new CloudroomError("Sign in to use Cloudroom.", 401);
    }
    const key = `${account.website} ${account.userId} ${account.token}`, now = Date.now();
    const saved = this.agentGrant?.key === key ? this.agentGrant : null;
    if (saved && now < saved.until) {
      if (saved.value) return saved.value;
      throw saved.error;
    }
    try {
      const value = await this.call({}, "inference", { account, signal: this.session.signal });
      this.agentGrant = { key, value, until: now + AGENT_GRANT_RENEW_MS, delay: 0, error: null };
      return value;
    } catch (error) {
      const refused = error instanceof CloudroomError && (error.status === 401 || error.status === 403);
      const old = saved?.value as { expiresAt?: number } | null | undefined;
      const value = !refused && old?.expiresAt && old.expiresAt > now ? old : null;
      const delay = Math.min(saved?.delay ? saved.delay * 2 : AGENT_GRANT_RETRY_MS, AGENT_GRANT_RETRY_MAX_MS);
      this.agentGrant = { key, value, until: now + delay, delay, error };
      if (value) return value;
      throw error;
    }
  }

  private lastExtraCredits = 0;
  private uncensoredGrant: UncensoredCache | null = null;

  /** Cache per sign-in for a day, or 10 minutes while waiting for eligibility or confirmation (#4164). */
  async uncensored(action: "status" | "accept" | "refresh" = "status"): Promise<UncensoredStatus> {
    const signal = this.session.signal;
    const account = await this.account();
    cancelled(signal);
    if (!account) {
      this.uncensoredGrant = null;
      throw new CloudroomError("Sign in to Cloudroom to use Uncensored.", 401);
    }
    const key = `${account.website} ${account.userId} ${account.token}`, now = Date.now();
    const saved = this.uncensoredGrant?.key === key ? this.uncensoredGrant : null;
    if (action === "status" && saved) {
      if (saved.pending) return saved.pending;
      if (now < saved.until) {
        if (saved.value) return saved.value;
        throw saved.error;
      }
    }

    // Share a cold read across sends. A refresh or confirmation supersedes it.
    const entry: UncensoredCache = { key, until: 0, delay: 0 };
    this.uncensoredGrant = entry;
    entry.pending = (async () => {
      try {
        const body = action === "status" ? {} : { action };
        const value = await this.call(body, "uncensored", { account, signal }) as UncensoredStatus;
        cancelled(signal);
        entry.value = value;
        entry.until = value?.token && value.expiresAt ? Math.min(value.expiresAt, now + AGENT_GRANT_RENEW_MS) : now + UNCENSORED_DENIED_MS;
        return value;
      } catch (error) {
        cancelled(signal);
        const refused = error instanceof CloudroomError && (error.status === 401 || error.status === 403);
        if (!refused && saved?.value?.expiresAt && saved.value.expiresAt > Date.now()) entry.value = saved.value;
        entry.delay = Math.min(saved?.delay ? saved.delay * 2 : AGENT_GRANT_RETRY_MS, AGENT_GRANT_RETRY_MAX_MS);
        entry.until = Math.min(entry.value?.expiresAt ?? Infinity, Date.now() + entry.delay);
        entry.error = error;
        if (action === "status" && entry.value) return entry.value;
        throw error;
      } finally {
        delete entry.pending;
      }
    })();
    return entry.pending;
  }

  async uncensoredForTurn() {
    const status = await this.uncensored();
    const entry = this.uncensoredGrant;
    if (!entry || entry.value !== status) throw new CloudroomError(ACCOUNT_CHANGED);
    if (status?.eligible !== true) throw new CloudroomError("Uncensored requires a paid Cloudroom plan or at least $10 in bought Cloud Credits.", 403);
    if (status.accepted !== true) throw new CloudroomError("Confirm the one-time Uncensored notice in the harness picker before sending a message.", 403);
    const grant = entry.grant ?? uncensoredGrantSchema.safeParse(status).data;
    if (!grant || grant.expiresAt <= Date.now()) throw new CloudroomError("Uncensored sent no valid token. Sign in again and retry.");
    entry.grant = grant;
    return grant;
  }

  /** Check object identity before serialization. A sign-in change during a host wait replaces the cache. */
  assertUncensoredGrant(grant: unknown): void {
    const current = this.uncensoredGrant?.grant;
    if (current && current === grant && current.expiresAt > Date.now()) return;
    void this.uncensored().catch(() => {});
    throw new CloudroomError(ACCOUNT_CHANGED);
  }

  private member: { userId: string; value: boolean; at: number } | null = null;
  /** Whether the account is in an organization (ADR 0277): false when signed out, null when the website can't say.
   *  Asks the website at once for a newly signed-in account, then every 15 minutes for members and every hour for
   *  everyone else. */
  async orgMember(): Promise<boolean | null> {
    const account = await this.account();
    if (!account) { this.member = null; return false; }
    const known = this.member?.userId === account.userId ? this.member : null;
    if (known && Date.now() - known.at < (known.value ? 15 : 60) * 60_000) return known.value;
    try {
      const value = z.object({ member: z.boolean() }).parse(await this.call({ action: "member" }, "org")).member;
      this.member = { userId: account.userId, value, at: Date.now() };
      return value;
    } catch { return known?.value ?? null; }
  }

  /** MCP servers in the cloud, as of the last Cloud environment answer. */
  private readonly mcpNames = new Map<string | null, AccountKey & { names: string[] }>();
  private mcpAt = 0;
  private mcpDigest: { website: string; userId: string; digest: string } | null = null;
  private cachedMcpNames(account: SandboxAccount, envId: string | null = null): string[] | null {
    const cached = this.mcpNames.get(envId);
    return cached && sameAccount(cached, account) ? cached.names : null;
  }
  /** Adds MCP servers from this Mac to the Cloud environment, or removes them. */
  async setMacMcp(names: string[], cloud: boolean, envId?: string | null): Promise<CloudEnvironment> {
    const target = envId ? { envId } : {};
    if (!cloud) return this.environment({ action: "mcp", ...target, servers: {}, remove: names });
    const only = await this.bind(this.session.signal, 401);
    const servers = Object.fromEntries((await macMcpServers()).flatMap(({ name, server }) => server && names.includes(name) ? [[name, server]] : []));
    cancelled(only.signal);
    if (!Object.keys(servers).length) throw new CloudroomError(`Those MCP servers only work on this ${COMPUTER}.`, 400);
    return this.environment({ action: "mcp", ...target, servers, remove: [] }, only);
  }
  /** Copies edits to this Mac's MCP servers, such as a new key, to the ones already in the cloud. At most once a minute;
   *  never removes one, so a server missing for a moment stays in the cloud. */
  async refreshMacMcp(): Promise<void> {
    if (Date.now() - this.mcpAt < RECHECK_MS) return;
    const session = this.session.signal;
    this.mcpAt = Date.now();
    const only = await this.bind(session, 401);
    const names = this.cachedMcpNames(only.account) ?? (await this.environment({ action: "get" }, only)).mcp;
    if (!names.length) return;
    const servers = Object.fromEntries((await macMcpServers()).flatMap(({ name, server }) => server && names.includes(name) ? [[name, server]] : []));
    cancelled(only.signal);
    const digest = createHash("sha256").update(JSON.stringify(servers)).digest("hex");
    if ((this.mcpDigest && sameAccount(this.mcpDigest, only.account) && this.mcpDigest.digest === digest) || !Object.keys(servers).length) return;
    await this.environment({ action: "mcp", servers, remove: [] }, only);
    if (!session.aborted && sameAccount(await this.account().catch(() => null), only.account) && !session.aborted) {
      this.mcpDigest = { website: only.account.website, userId: only.account.userId, digest };
    }
  }

  /** The account's cloud MCP sign-ins: Claude Code's `mcpOAuth` records. Read from the website at most every 5 minutes. */
  private signIns: { website: string; userId: string; at: number; value: Promise<Record<string, unknown>> } | null = null;
  private cloudMcpSignIns(fresh = false, only?: AccountRequest): Promise<Record<string, unknown>> {
    const match = this.signIns && (!only || sameAccount(this.signIns, only.account));
    if (fresh || !match || Date.now() - this.signIns!.at > 5 * 60_000) {
      const session = this.session.signal;
      const value = this.cloudLogin("mcp", only).then(text => {
        const saved = (text ? JSON.parse(text) : null) as { mcpOAuth?: unknown } | null;
        return saved?.mcpOAuth && typeof saved.mcpOAuth === "object" && !Array.isArray(saved.mcpOAuth) ? saved.mcpOAuth as Record<string, unknown> : {};
      });
      if (fresh || !only) return value;
      const entry = { website: only.account.website, userId: only.account.userId, at: Date.now(), value };
      value.catch(() => { if (this.signIns === entry) this.signIns = null; });
      if (!session.aborted) this.signIns = entry;
      return value;
    }
    return this.signIns!.value;
  }
  /** Cloud OAuth servers with a saved sign-in or a known need to sign in. */
  async mcpSignIns(servers: MacMcpServer[], envId: string | null = null): Promise<Record<string, "needed" | "done">> {
    const only = await this.bind(this.session.signal, 401);
    if (!servers.some(({ server }) => isRemoteMcp(server))) return {};
    let inCloud = this.cachedMcpNames(only.account, envId);
    if (!inCloud) {
      const environment = await this.environment({ action: "get", envId }, only);
      if ((environment.envId ?? null) !== envId) return {};
      inCloud = environment.mcp;
    }
    const remote = servers.flatMap(({ name, server }) => inCloud.includes(name) && isRemoteMcp(server) ? [{ name, server }] : []);
    if (!remote.length) return {};
    const saved = Object.values(await this.cloudMcpSignIns(false, only)) as Partial<McpSignIn>[];
    const states = await Promise.all(remote.map(async ({ name, server }) => {
      // Servers with their own key can still have an old OAuth record under the same name.
      if (Object.keys(server.headers).length) return null;
      const records = saved.filter(signIn => signIn?.serverName === name);
      if (!records.length) return await needsMcpSignIn(server) ? "needed" as const : null;
      const usable = records.some(({ accessToken, refreshToken, expiresAt }) =>
        refreshToken || (accessToken && (expiresAt == null || expiresAt > Date.now())));
      return usable ? "done" as const : "needed" as const;
    }));
    return Object.fromEntries(remote.flatMap(({ name }, i) => states[i] ? [[name, states[i]]] : []));
  }
  /** Adds a new MCP sign-in to the account's others, replacing that server's old one. Awake sandboxes get it at once. */
  async saveMcpSignIn(name: string, server: RemoteMcpServer, signIn: McpSignIn, account: SandboxAccount): Promise<void> {
    const only = { account, signal: AbortSignal.timeout(120_000) };
    for (let tries = 1; ; tries++) {
      const others = Object.entries(await this.cloudMcpSignIns(true, only)).filter(([, saved]) => (saved as Partial<McpSignIn> | null)?.serverName !== name);
      try {
        await this.saveLogin("mcp", JSON.stringify({ mcpOAuth: { ...Object.fromEntries(others), [mcpSignInKey(name, server)]: signIn } }), only);
        return;
      } catch (error) {
        // Usually a sandbox saved its refreshed sign-ins first.
        if (tries >= 3) throw error;
      } finally { this.signIns = null; }
    }
  }

  /** Which logins the website holds for this account's sandboxes. */
  async logins(only?: AccountRequest): Promise<Record<SandboxLogin, boolean>> {
    // Missing names mean an older website that cannot hold that login yet.
    return z.object({ claude: z.boolean(), codex: z.boolean(), pi: z.boolean(), github: z.boolean(), cursor: z.boolean().default(false), opencode: z.boolean().default(false), mcp: z.boolean().default(false), hermes: z.boolean().default(false), devin: z.boolean().default(false), kimi: z.boolean().default(false), antigravity: z.boolean().default(false), openclaw: z.boolean().default(false), "agent-zero": z.boolean().default(false), omp: z.boolean().default(false), a0lite: z.boolean().default(false) }).parse(await this.call({ action: "status" }, "logins", only));
  }

  /** Who the account's GitHub login belongs to, or null when GitHub or an older website can't tell. */
  async gitlabConnection(action: "status" | "start" | "cancel" | "disconnect") {
    const state = z.object({ available:z.boolean(), login:z.string().nullable(), expired:z.boolean(), waiting:z.boolean(), url:z.string().optional() }).parse(await this.call({action},"gitlab"));
    if (state.url) {
      const account = await this.account(), url = new URL(state.url);
      if (!account || url.origin !== new URL(account.website).origin || url.pathname !== "/api/gitlab/authorize") throw new Error("Unexpected GitLab connection URL.");
    }
    return state;
  }
  async gitlabBranches(repo: string) {
    return z.object({ defaultBranch:z.string().nullable(), branches:z.array(z.string()) }).parse(await this.call({action:"branches", repo},"gitlab"));
  }
  async gitlabCheck(repo: string) {
    return z.object({ accessible:z.boolean() }).parse(await this.call({action:"check",repo},"gitlab"));
  }
  async githubAccount(): Promise<GithubAccount | null> {
    return z.object({ account: githubAccountSchema.nullable() }).parse(await this.call({ action: "github" }, "logins")).account;
  }

  /** Forgets one of the account's logins for every sandbox. */
  async antigravityLogin(input: Record<string, unknown>) {
    const only = await this.bind();
    if (input.action === "disconnect") {
      await this.call({action:"remove", name:"antigravity"}, "logins", only);
      return {connected:false, catalog:null};
    }
    return z.object({ restart: z.boolean().optional(), refreshDue: z.boolean().optional(), connected: z.boolean().optional(), catalog: z.string().nullable().optional(), email: z.string().nullable().optional(), url: z.string().url().optional(), ticket: z.string().optional(), cancelled: z.boolean().optional() }).parse(await this.call(input, "antigravity", only));
  }

  removeLogin(name: Exclude<SandboxLogin, "mcp">): Promise<void> {
    const signal = this.session.signal;
    return this.withLogins(async () => {
      const only = await this.bind(signal), remember = await this.rememberedUploads(only.account.userId);
      await this.call({ action: "remove", name }, "logins", only);
      this.uploaded.delete(name);
      await remember();
      this.invalidateAutomations();
      if (name === "claude") cloudClaude = null;
    });
  }

  /** Logins never copied either way: GitHub after the user picked another account, and agents the user disconnected (ADR 0327).
   *  Read inside the login lock, so Disconnect can't change it halfway through a copy. */
  skipLogins: () => Promise<ReadonlySet<string>> = async () => new Set();
  private loginQueue: Promise<unknown> = Promise.resolve();
  /** Copies, saves, removals, and Disconnect run one at a time. Work already inside the lock runs at once. */
  withLogins<T>(work: () => Promise<T>): Promise<T> {
    if (insideLoginLock.getStore()) return work();
    const run = this.loginQueue.then(() => insideLoginLock.run(true, work));
    this.loginQueue = run.catch(() => {});
    return run;
  }

  private copiedAt = 0;
  private activeCopy: Promise<void> | null = null;
  get loginsCopied(): boolean { return this.copiedAt > 0; }
  /** Copies this Mac's Codex, Pi, opencode, Hermes, Devin, Kimi Code, OpenClaw, Agent Zero, and Cursor logins when the user allowed it (ADRs 0128, 0130).
   *  At most once a minute, unless the user just clicked Connect. Callers joining an in-flight copy wait for it so a first wake never races ahead of slow exports like OpenCode 2. */
  copyMacLogins(force = false): Promise<void> {
    if (!force && this.activeCopy) return this.activeCopy;
    if (!force && Date.now() - this.copiedAt < RECHECK_MS) return Promise.resolve();
    const signal = this.session.signal;
    const run = this.withLogins(async () => {
      const only = await this.bind(signal), remember = await this.rememberedUploads(only.account.userId);
      // A finished copy counts even when one login failed, or every wake would wait for the next full copy again.
      try { await this.uploadMacLogins(only); } finally { if (!signal.aborted) { this.copiedAt = Date.now(); await remember(); } }
    }).finally(() => {
      if (this.activeCopy === run) this.activeCopy = null;
    });
    this.activeCopy = run;
    return run;
  }

  /** Loads what this computer last sent for the account, and answers how to save it again. An unchanged login sent after
   *  every restart would put an old copy over a newer one that another computer or a sandbox saved since. */
  private async rememberedUploads(userId: string): Promise<() => Promise<void>> {
    if (!this.copiedFile) return async () => {};
    const file = join(dirname(this.copiedFile), "cloudroom-logins-copied.json");
    const saved = await readFile(file, "utf8").then((text) => uploadsSchema.parse(JSON.parse(text))).catch(() => null);
    if (!this.copiedAt && saved?.userId === userId) this.uploaded = new Map([...Object.entries(saved.logins), ...this.uploaded]);
    return async () => {
      const now = JSON.stringify({ userId, logins: Object.fromEntries(this.uploaded) });
      if (now !== JSON.stringify(saved)) await writeFile(file, now, { mode: 0o600 }).catch(() => {});
    };
  }

  /** Sends this Mac's Codex login again, even unchanged: Cloud's copy may have died while this one still works.
   *  Answers the digest it sent, or null when there was nothing to send (no login, account switched, or Disconnect stopped it). */
  resendMacCodexLogin(expectedUserId?: string): Promise<string | null> {
    const signal = this.session.signal;
    return this.withLogins(async () => {
      if ((await this.skipLogins()).has("codex")) return null;
      const only = await this.bind(signal);
      if (expectedUserId && only.account.userId !== expectedUserId) return null;
      const value = await readFile(codexAuthPath(), "utf8").catch(() => null);
      try { if (!value || !JSON.parse(value)) return null; } catch { return null; }
      const digest = createHash("sha256").update(value).digest("hex");
      this.uploaded.delete("codex");
      await this.putLogin("codex", value, only, true);
      return digest;
    });
  }

  private async uploadMacLogins(only: AccountRequest): Promise<void> {
    const skip = await this.skipLogins();
    const piHome = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent");
    const files = [["codex", codexAuthPath()], ["pi", join(piHome, "auth.json")]] as const;
    // One failed login never stops the others; all failures are reported together.
    const failed: string[] = [];
    const save = (name: "codex" | "pi" | "opencode" | "hermes" | "devin" | "kimi" | "openclaw" | "agent-zero" | "omp" | "a0lite" | "cursor", value: string) => this.putLogin(name, value, only).catch((error: unknown) => { failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`); });
    for (const [name, path] of files) {
      if (skip.has(name)) continue;
      const value = await readFile(path, "utf8").catch(() => null);
      if (!value) continue;
      try { JSON.parse(value); } catch { continue; }
      await save(name, value);
    }
    const copy = async (name: "opencode" | "hermes" | "devin" | "kimi" | "openclaw" | "agent-zero" | "omp" | "a0lite" | "cursor", read: () => Promise<string | null>) => {
      if (skip.has(name)) return;
      const value = await read().catch((error: unknown) => { failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`); return null; });
      if (value) await save(name, value);
    };
    await copy("opencode", macOpencodeCloudLogin);
    await copy("hermes", macHermesLogin);
    await copy("devin", macDevinLogin);
    await copy("kimi", macKimiLogin);
    await copy("openclaw", macOpenclawLogin);
    await copy("agent-zero", macAgentZeroLogin);
    await copy("omp", macOmpLogin);
    await copy("a0lite", macA0liteLogin);
    await copy("cursor", macCursorLogin);
    if (failed.length) throw new CloudroomError(`Some logins could not be copied to cloud sandboxes. ${failed.join("; ")}`);
  }

  private pulledAt = 0;
  /** Fills in the Claude and Codex logins this Mac lacks from the account's cloud logins (ADR 0175).
   *  At most once every 15 minutes, unless a cloud login just changed. */
  copyCloudLogins(force = false): Promise<void> {
    if (!force && Date.now() - this.pulledAt < CLOUD_LOGINS_RECHECK_MS) return Promise.resolve();
    this.pulledAt = Date.now();
    const signal = this.session.signal;
    return this.withLogins(() => this.downloadCloudLogins(signal, force));
  }

  private async downloadCloudLogins(signal: AbortSignal, force: boolean): Promise<void> {
    const skip = await this.skipLogins();
    const [claudeHere, codexHere] = await Promise.all([macClaudeSignedIn(), hasMacCodexLogin()]);
    if (claudeHere || skip.has("claude")) cloudClaude = null;
    const claude = claudeHere === false && !skip.has("claude");
    const codex = !codexHere && !skip.has("codex");
    if (!claude && !codex) return;
    // One account for the whole copy, checked again right before each write (#1940).
    const only = await this.bind(signal);
    const saved = await this.logins(only);
    if (claude) {
      if (!saved.claude) cloudClaude = null;
      else if (force || !cloudClaude) {
        const value = await this.cloudLogin("claude", only);
        cancelled(only.signal);
        cloudClaude = value ? claudeVariables(value) : null;
      }
    }
    if (codex && saved.codex) {
      const value = await this.cloudLogin("codex", only);
      if (!value) return;
      await mkdir(dirname(codexAuthPath()), { recursive: true, mode: 0o700 });
      check(only, await this.account());
      // `wx` never replaces a login Codex saved meanwhile.
      const wrote = await writeFile(codexAuthPath(), value, { mode: 0o600, flag: "wx" }).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; return false; });
      // Switched during the write: take the file back before the next account's copy (queued behind this one) reads it.
      if (wrote && only.signal.aborted) {
        if (await readFile(codexAuthPath(), "utf8").catch(() => null) === value) await rm(codexAuthPath(), { force: true });
        cancelled(only.signal);
      }
      if (!only.signal.aborted) this.uploaded.set("codex", createHash("sha256").update(value).digest("hex"));
    }
  }

  private deepapiNext = 0;
  private deepapi: DeepapiState | null = null;
  private deepapiKey: string | null = null;
  /** The DeepAPI switch, from the last key check. Null hides the switch: signed out, before the website
   *  offers it, or when this computer uses its own DeepAPI setup. */
  deepapiState(): DeepapiState | null { return this.deepapi; }

  /** The account's DeepAPI key for Local threads on other computers, which have no `~/.deepapi` from this app (#3119).
   *  Only while the switch is on; a reset (sign-out, another account) drops it. Their own DeepAPI key wins there. */
  deepapiEnvironment(): HostDaemonContributedEnvEntry[] {
    if (!this.deepapi?.enabled || !this.deepapiKey) return [];
    const marks = {
      source: { core: "machine-environment" as const },
      reason: "Cloudroom DeepAPI key (Settings → General → DeepAPI)",
      deepapiFallback: true as const,
    };
    return [
      { name: "DEEPAPI_API_BASE_URL", value: "https://deepapi.co", ...marks },
      { name: "DEEPAPI_API_KEY", value: this.deepapiKey, ...marks },
    ];
  }

  /** Gives this computer the signed-in account's DeepAPI key for the built-in DeepAPI skill, paid from Cloud Credits
   *  (ADR 20261115-235507). Our files name their account, so another account's key is replaced. The user's own DeepAPI
   *  setup always wins and is never touched. Every 30 minutes; after a failure, at most once a minute. `enabled` and
   *  `capPercent` are the switch and the daily cap in Settings → General → DeepAPI, saved on the website. `replace` ends a
   *  leaked key everywhere and brings its new one here. */
  async copyDeepapiKey(enabled?: boolean, capPercent?: number, replace?: true): Promise<void> {
    const changed = enabled !== undefined || capPercent !== undefined || replace !== undefined;
    if (!changed && Date.now() < this.deepapiNext) return;
    this.deepapiNext = Date.now() + RECHECK_MS;
    // Bound to the account signed in now: its key and its name in the files belong together.
    const only = await this.bind().catch(() => null);
    if (!only) return;
    const files = deepapiFiles(only.account.userId);
    const found = await Promise.all(Object.keys(files).map(name => readFile(join(DEEPAPI_FOLDER(), name), "utf8").then(text => text.startsWith(DEEPAPI_MARK) ? text : "theirs", () => null)));
    const theirs = found.includes("theirs") || (!found.some(text => text?.startsWith(DEEPAPI_MARK)) && Boolean((await macVariables()).DEEPAPI_API_KEY));
    if (theirs && !changed) {
      this.deepapi = null;
      this.deepapiNext = Date.now() + DEEPAPI_RECHECK_MS;
      return;
    }
    // The key goes into shell files, so only the letters of a DeepAPI key are accepted.
    const answer = z.object({ key: z.string().regex(/^[\w-]+$/).nullable(), enabled: z.boolean().optional(), capPercent: z.number().optional() })
      .parse(await this.call({ action: "deepapi", ...(enabled === undefined ? {} : { enabled }), ...(capPercent === undefined ? {} : { capPercent }), ...(replace ? { replace } : {}) }, "logins", only,
        // Until the website answers with a daily cap, so an account that missed its first one still gets it.
        undefined, undefined, this.deepapi?.enabled && this.deepapi.capPercent !== undefined ? undefined : { "X-Cloudroom-DeepAPI": "6" }));
    this.deepapi = answer.enabled === undefined || theirs ? null : { enabled: answer.enabled, capPercent: answer.capPercent };
    this.deepapiKey = answer.key;
    this.deepapiNext = Date.now() + DEEPAPI_RECHECK_MS;
    if (theirs) return;
    const names = Object.keys(files), wanted = answer.key;
    if (wanted && names.every((name, i) => found[i] === files[name]!(wanted))) {
      await syncDeepapiCli(true);
      return;
    }
    // Our old files go first: no key (the switch is off), another account's key, or a new key.
    await Promise.all(names.map((name, i) => found[i] ? rm(join(DEEPAPI_FOLDER(), name), { force: true }) : undefined));
    if (!wanted) {
      await syncDeepapiCli(false);
      return;
    }
    await mkdir(DEEPAPI_FOLDER(), { recursive: true, mode: 0o700 });
    // `wx` never replaces a key DeepAPI's own installer wrote meanwhile.
    for (const name of names) {
      await writeFile(join(DEEPAPI_FOLDER(), name), files[name]!(wanted), { mode: 0o600, flag: "wx" }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    }
    await syncDeepapiCli(true);
  }

  /** Signing out removes the key Cloudroom wrote, so the next person on this computer never spends this account's credits. */
  async removeDeepapiKey(): Promise<void> {
    await Promise.all(Object.keys(deepapiFiles("")).map(name => readFile(join(DEEPAPI_FOLDER(), name), "utf8")
      .then(text => text.startsWith(DEEPAPI_MARK) ? rm(join(DEEPAPI_FOLDER(), name), { force: true }) : undefined, () => undefined)));
    await syncDeepapiCli(false);
  }

  private async cloudLogin(name: "claude" | "codex" | "mcp", only?: AccountRequest): Promise<string | null> {
    return z.object({ value: z.string().nullable() }).parse(await this.call({ action: "get", name }, "logins", only)).value;
  }

  private configAt = 0;
  private configRetry: { stamp: string; delay: number; until: number } | null = null;
  private configDigest = "";
  /** The files behind the last copy that worked, by size and time. */
  private configStamp = "";
  private configRun: Promise<unknown> = Promise.resolve();
  /** Why the last skills upload failed, until one succeeds. */
  configIssue: string | null = null;
  /** Dependency and cache folders the last good upload left out, as `skill/folder`. */
  configLeftOut: string[] = [];
  /** The computer that currently owns Cloud skills for this account, learned from upload replies or environment(). */
  configOwner: SkillsSource | null = null;
  /** When this computer last copied skills and instructions to the signed-in account. Saved, so after a restart Settings
   *  still shows how old the cloud's copy is while uploads keep failing (#214). */
  async configCopiedAt(): Promise<number | null> {
    if (!this.copiedFile) return null;
    const [account, saved] = await Promise.all([
      this.account().catch(() => null),
      // A missing or broken file means no known copy, never a failed skills list.
      readFile(this.copiedFile, "utf8").then(text => z.object({ userId: z.string(), at: z.number() }).parse(JSON.parse(text))).catch(() => null),
    ]);
    return saved && saved.userId === account?.userId ? saved.at : null;
  }
  /** Uploads this Mac's skills and instructions when they change, then pushes them to awake sandboxes. At most once a minute,
   *  unless the user just changed which skills the cloud gets. `inCloud` picks the skills by name; `claim` explicitly moves
   *  Cloud skills ownership to this computer (docs/scopes/skills.md). */
  copyMacConfig(inCloud: (name: string) => boolean, force = false, claim = false): Promise<void> {
    // One upload at a time, so an older skill choice never lands after a newer one.
    const run = this.configRun.then(async () => {
      const session = this.session.signal;
      try {
        await this.uploadConfig(inCloud, force, claim);
      } catch (error) {
        if (session.aborted) throw error;
        this.configIssue = error instanceof Error ? error.message : String(error);
        this.configStamp = "";
        throw error;
      }
    });
    this.configRun = run.catch(() => {});
    return run;
  }

  private async uploadConfig(inCloud: (name: string) => boolean, force: boolean, claim: boolean): Promise<void> {
    if (!force && !claim && Date.now() - this.configAt < RECHECK_MS) return;
    this.configAt = Date.now();
    const session = this.session.signal;
    const me = await this.computerIdentity();
    if (!claim && this.configOwner && me && this.configOwner.id !== me.id) {
      this.configIssue = null;
      return;
    }
    const home = homedir();
    const collect = async () => {
      const instructionPaths = (await Promise.all(
        INSTRUCTION_FILES.map(path => stat(join(home, path)).then(info => info.isFile() ? path : null, () => null)),
      )).filter((path): path is string => path !== null);
      const instructions = await configFiles(home, instructionPaths);
      const selectedSkills = (await macSkills()).filter(skill => inCloud(skill.name));
      const skillEntries = await Promise.all(selectedSkills.map(async skill => ({ name: skill.name, ...(await configFiles(home, skill.paths)) })));
      const unreadable: string[] = [];
      const oversized: string[] = [];
      if (instructions.skipped > 0) unreadable.push("instruction files");
      for (const entry of skillEntries) if (entry.skipped > 0) unreadable.push(entry.name);
      // Drop the largest skills first when uncompressed size would exceed tar's capture buffer (#214).
      let keptSkills = skillEntries.filter(entry => entry.files.length > 0);
      let totalBytes = instructions.bytes + keptSkills.reduce((sum, entry) => sum + entry.bytes, 0);
      if (totalBytes > CONFIG_TAR_BUDGET) {
        const dropped = new Set<string>();
        for (const entry of [...keptSkills].sort((a, b) => b.bytes - a.bytes)) {
          if (totalBytes <= CONFIG_TAR_BUDGET) break;
          dropped.add(entry.name);
          oversized.push(entry.name);
          totalBytes -= entry.bytes;
        }
        keptSkills = keptSkills.filter(entry => !dropped.has(entry.name));
      }
      return { instructions, keptSkills, totalBytes, unreadable, oversized };
    };
    type Picked = Awaited<ReturnType<typeof collect>>;
    const filesOf = (p: Picked) => [...p.keptSkills.flatMap(entry => entry.files), ...p.instructions.files];
    const packAndFit = async (p: Picked): Promise<{ tar: Buffer; body: Buffer<ArrayBuffer> }> => {
      const tar = await packConfigTar(home, filesOf(p));
      const body = gzipSync(tar);
      if (body.length <= CONFIG_LIMIT || !p.keptSkills.length) return { tar, body };
      // Trim the largest skills in one pass using the observed compression ratio, then fall back to instructions alone if still over limit.
      const target = Math.floor(p.instructions.bytes + Math.max(0, p.totalBytes - p.instructions.bytes) * ((CONFIG_LIMIT * 0.85) / body.length));
      const dropped = new Set<string>();
      let remaining = p.totalBytes;
      for (const entry of [...p.keptSkills].sort((a, b) => b.bytes - a.bytes)) {
        if (remaining <= target && dropped.size > 0) break;
        dropped.add(entry.name);
        p.oversized.push(entry.name);
        remaining -= entry.bytes;
      }
      p.keptSkills = p.keptSkills.filter(entry => !dropped.has(entry.name));
      const trimmedFiles = filesOf(p);
      if (!trimmedFiles.length) throw new CloudroomError(summarizeConfigIssue({ fallbackReason: null, oversized: p.oversized, unreadable: p.unreadable, copiedAny: false })!);
      const trimmedTar = await packConfigTar(home, trimmedFiles);
      const trimmedBody = gzipSync(trimmedTar);
      if (trimmedBody.length <= CONFIG_LIMIT || !p.keptSkills.length) return { tar: trimmedTar, body: trimmedBody };
      for (const entry of p.keptSkills) p.oversized.push(entry.name);
      p.keptSkills = [];
      if (!p.instructions.files.length) throw new CloudroomError(summarizeConfigIssue({ fallbackReason: null, oversized: p.oversized, unreadable: p.unreadable, copiedAny: false })!);
      const onlyTar = await packConfigTar(home, p.instructions.files);
      return { tar: onlyTar, body: gzipSync(onlyTar) };
    };

    let picked = await collect();
    // Packing and compressing every skill each minute, only to find the same digest, blocked the server for 0.3 s.
    let stamp = createHash("sha256").update(JSON.stringify(picked)).digest("hex");
    // Keep checking for edits every minute. Only back off the same timed-out bundle.
    cancelled(session);
    const retry = !force && !claim && this.configRetry?.stamp === stamp ? this.configRetry : null;
    if (retry && Date.now() < retry.until) return;
    this.configRetry = null;
    if (stamp === this.configStamp && !force && !claim) return;
    let files = filesOf(picked);
    if (!files.length) {
      const issue = summarizeConfigIssue({ fallbackReason: null, oversized: picked.oversized, unreadable: picked.unreadable, copiedAny: false });
      if (issue) throw new CloudroomError(issue);
      // A computer with no skills or instructions never replaces the account's bundle on its own (#237); only a Settings change may empty it.
      if (!force) { this.configIssue = null; return; }
    }

    let tar: Buffer;
    let body: Buffer<ArrayBuffer>;
    let fallbackReason: string | null = null;
    try {
      ({ tar, body } = await packAndFit(picked));
    } catch (firstError) {
      if (firstError instanceof ConfigTarError && firstError.transient) throw firstError;
      // Re-scan once to survive a file edited or removed mid-tar before falling back to global instructions only.
      picked = await collect();
      stamp = ""; // Files are changing right now, so the next check packs again.
      files = filesOf(picked);
      if (!files.length) {
        const issue = summarizeConfigIssue({ fallbackReason: null, oversized: picked.oversized, unreadable: picked.unreadable, copiedAny: false });
        if (issue) throw new CloudroomError(issue);
        throw firstError;
      }
      try {
        ({ tar, body } = await packAndFit(picked));
      } catch (error) {
        if (error instanceof ConfigTarError && error.transient) throw error;
        if (!picked.keptSkills.length || !picked.instructions.files.length) throw error;
        fallbackReason = error instanceof Error ? error.message : String(error);
        tar = await packConfigTar(home, picked.instructions.files);
        body = gzipSync(tar);
      }
    }

    if (body.length > CONFIG_LIMIT) {
      throw new CloudroomError(`Your skills are too large to copy to cloud sandboxes (${(body.length / 1024 / 1024).toFixed(1)} MB compressed, ${Math.round(CONFIG_LIMIT / 1024 / 1024)} MB limit).`);
    }
    const issue = summarizeConfigIssue({ fallbackReason, oversized: picked.oversized, unreadable: picked.unreadable, copiedAny: true });
    const leftOut = fallbackReason ? [] : [...new Set(picked.keptSkills.flatMap(entry => entry.leftOut.map(name => `${entry.name}/${name}`)))];
    const prevIssue = this.configIssue;
    const digest = contentDigest(tar);
    // Awake sandboxes get the change now; sleeping ones apply it when they wake.
    const push = () => this.call({ action: "push" }, "config").catch((error: unknown) => {
      throw new CloudroomError(`Your skills were saved, but awake sandboxes could not get them yet: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (digest === this.configDigest && !claim) {
      if (!this.configStamp) await push(); // The last push failed.
      this.configIssue = issue;
      this.configLeftOut = leftOut;
      if (!fallbackReason) this.configStamp = stamp;
      if (issue && issue !== prevIssue) throw new CloudroomError(issue);
      return;
    }
    const uploadBody = { action: "upload", ...(me ? { computer: me } : {}), ...(claim ? { claim: true } : {}) };
    const rawReply = await this.call(uploadBody, "config").catch(async (error: unknown) => {
      // Older websites reject extra keys with 400; fall back once on regular uploads so newer apps keep working.
      if (me && !claim && error instanceof CloudroomError && error.status === 400) {
        return this.call({ action: "upload" }, "config");
      }
      throw error;
    });
    const reply = configUploadReplySchema.parse(rawReply);
    if ("skipped" in reply) {
      this.configOwner = reply.owner;
      this.configIssue = null;
      return;
    }
    const response = await fetch(reply.url, { method: "PUT", redirect: "error", headers: { "Content-Type": "application/gzip", "x-upsert": "true" }, body, signal: AbortSignal.timeout(120_000) }).catch((error: unknown) => {
      if (!session.aborted && stamp && error instanceof DOMException && error.code === DOMException.TIMEOUT_ERR) {
        const delay = Math.min(60 * 60_000, (retry?.delay ?? RECHECK_MS) * 2);
        this.configRetry = { stamp, delay, until: Date.now() + delay };
      }
      throw error;
    });
    if (!response.ok) throw new CloudroomError(`Your skills could not be copied to cloud sandboxes (HTTP ${response.status}).`);
    if (session.aborted) return; // Another account signed in meanwhile, and it needs its own copy.
    if (reply.owner) this.configOwner = reply.owner;
    else if (claim && me) this.configOwner = me;
    this.configDigest = digest;
    if (!fallbackReason) this.configStamp = stamp;
    this.configIssue = issue;
    this.configLeftOut = leftOut;
    const account = await this.account().catch(() => null);
    if (account && this.copiedFile) {
      // Written aside and renamed, so a crash mid-write never leaves a cut-off file.
      const file = this.copiedFile, temp = `${file}.${randomUUID()}.tmp`;
      await writeFile(temp, JSON.stringify({ userId: account.userId, at: Date.now() }), { mode: 0o600 }).then(() => rename(temp, file)).catch(() => rm(temp, { force: true }).catch(() => {}));
    }
    await push();
    if (issue && issue !== prevIssue) throw new CloudroomError(issue);
  }
}
