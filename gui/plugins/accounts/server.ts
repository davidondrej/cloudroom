import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { z } from "zod";
import { COMPUTER_TITLE } from "@cloudroom/domain/computer-name";
import {
  claudeBinary,
  ClaudeLogin,
  claudePlanName,
  claudeSecret,
  claudeUsage,
  type ClaudeUsage,
  localClaudeAccount,
  mergeClaudeTurnWindows,
  profileAccount,
  profilePlan,
  profileUsage,
  rateLimitsToClaudeUsage,
  signOut,
  tokenOrganization,
  type MacClaude,
} from "./src/claude.js";
import {
  codexListSchema,
  codexPollSchema,
  codexStartSchema,
  localCodexEmail,
} from "./src/codex.js";
import {
  cursorAccount,
  cursorEnv,
  cursorSecretSchema,
  cursorUsage,
  isCursorKey,
  localCursorStatus,
} from "./src/cursor.js";
import {
  ACCOUNTS_CHANGED,
  LOCAL,
  MAX_ACCOUNTS,
  accountsRpcContract,
  providerSchema,
  usageWindowSchema,
  type AccountView,
  type Provider,
  type UsageWindow,
} from "./src/contract.js";
import {
  AGY_FILE_LOGIN,
  AGY_TOKEN,
  AntigravityLogin,
  agyUsage,
  assertAgyLoginSupported,
  isAgyCode,
  placeAgyLogin,
  readAgyLogin,
  readFreshAgyOAuth,
  readOwnAgyLogin,
} from "./src/antigravity.js";
import { afterUsage, limitMark, limitMarkSchema } from "./src/limit-mark.js";
import { limitedThreads } from "./src/limited-threads.js";
import { accountTelemetry, errorCode, type AddKind } from "./src/telemetry.js";
import {
  newProfile,
  prepareProfile,
  releaseProfile,
  startMcpSync,
} from "./src/profile.js";
import { SignInAgainError, type Secret, type SignedIn } from "./src/tokens.js";

const USAGE_EVERY_MS = 5 * 60_000;
// How long Reload waits for Claude accounts not in use before answering with what it has (#4447).
const IDLE_RELOAD_WAIT_MS = 20_000;
// Claude /api/oauth/usage throttles aggressively per token; poll on a randomized 15–45 min cadence.
const CLAUDE_POLL_MIN_MS = 15 * 60_000;
const CLAUDE_POLL_MAX_MS = 45 * 60_000;
const CLAUDE_MIN_GAP_MS = 5 * 60_000;
const CLAUDE_POST_TURN_MIN_MS = 15_000;
const CLAUDE_POST_TURN_MAX_MS = 45_000;
// Accounts not in use are read every 12th check: hourly.
const IDLE_USAGE_TICKS = 12;

const isNetworkError = (message: string) =>
  /fetch failed|failed to fetch|offline|timed? out|timeout|network error|ECONNRESET|ENOTFOUND/i.test(message);

const randomDelay = (minMs: number, maxMs: number): number =>
  minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
const MAC_NEEDS_CLOUD =
  "Approve this Mac's Claude account for Cloud first: click Use on it in Settings → Agents → Accounts.";
const LOGIN_FAILED =
  "This account's Claude login stopped working. Sign in again.";
const OTHER_ACCOUNT = "This login belongs to another account. Sign in again.";
// Turn failures a token OpenAI stopped accepting causes: a 401, Codex's `other` (as a workspace routing discovery 401),
// a dropped stream or connection, or no reason given (#4704). Another known HTTP status is no rejected token.
const TOKEN_FAILURES = new Set<string | undefined>([
  undefined,
  "unauthorized",
  "unknown",
  "stream-disconnected",
  "connection-failed",
  "too-many-failed-attempts",
]);

const storedSchema = z.object({
  id: z.string(),
  provider: providerSchema,
  name: z.string().nullish(),
  email: z.string().nullable(),
  plan: z.string().nullable(),
  // Claude's plan tier, such as `max_20x`: it names Max and Ultra apart. Missing: saved before tiers were read.
  tier: z.string().nullish(),
  accountKey: z.string().nullable(),
  // The account's own Claude folder with its full login (claude.ai connectors); older accounts have only the one-year token.
  profile: z.string().nullish(),
  org: z.string().nullish(),
  createdAt: z.number(),
});
type Stored = z.infer<typeof storedSchema>;
// Providers whose accounts this Mac stores, in the order the user set. Codex accounts live on the website (ADR 0195).
type Ordered = "claude-code" | "acp-cursor" | "acp-antigravity";
const secretSchema = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresAt: z.number().nullable(),
  idToken: z.string().optional(),
  issuedAt: z.number().optional(),
});
type Adding = {
  // Null while the profile folder is being prepared asynchronously.
  login: string | null;
  // Missing for the Mac's own login, which only needs Cloud's one-year token.
  profile?: string;
  replace: string | null;
  mac: boolean;
  account?: Awaited<ReturnType<typeof profileAccount>>;
  url?: string;
  prepareError?: unknown;
  busy?: boolean;
  expiry?: NodeJS.Timeout;
  // For telemetry: which add this is, and when it started.
  kind: AddKind;
  startedAt: number;
};
type Usage = {
  windows: UsageWindow[];
  credits: { detail: string | null } | null;
  error: string | null;
  signInAgain: boolean;
  at: number;
};

export default async function plugin(room: RoomPluginApi) {
  room.cli.register({
    name: "deepapi-consent",
    summary: "Show a pending Cloud Credits choice in the calling thread.",
    commands: [],
    async run([id], ctx) {
      if (!id || !ctx.threadId) return { exitCode: 1 };
      const unattended = await room.sdk.plugins.callRpc({
        pluginId: "automations", method: "running_in_thread", input: { threadId: ctx.threadId },
        outputSchema: z.boolean(), signal: ctx.signal,
      }).catch(() => false);
      if (unattended) return { exitCode: 1 };
      if (id === "supported") return { exitCode: 0 };
      const answer = await room.sdk.cloudroom.requestDeepapiConsent(ctx.threadId, id, ctx.signal);
      return { exitCode: answer.approved ? 0 : 1 };
    },
  });
  const kv = room.storage.kv;
  const telemetry = accountTelemetry(room);
  // The usage box hears only its own plugin's signals: tell it too, or it shows the old account until its next poll
  // (#2261).
  const publishChanged = (provider?: Provider) => {
    room.realtime.publish(ACCOUNTS_CHANGED, provider ? { provider } : {});
    void Promise.resolve()
      .then(() =>
        room.sdk.plugins.callRpc({
          pluginId: "provider-usage",
          method: "accountsChanged",
          input: {},
          outputSchema: z.null(),
          signal: AbortSignal.timeout(10_000),
        }),
      )
      .catch(() => {});
  };
  const secretsDir = path.join(
    room.server.experimental_dataDir,
    "plugins",
    room.pluginId,
    "secrets",
  );
  await fs.mkdir(secretsDir, { recursive: true, mode: 0o700 });
  const secretPath = (id: string) => path.join(secretsDir, `${id}.json`);
  const profilesDir = path.join(path.dirname(secretsDir), "profiles");
  const profilePath = (profile: string) => path.join(profilesDir, profile);
  // Each added Antigravity account's own HOME, holding its login (src/antigravity.ts). Named by the account's id.
  const agyDir = path.join(path.dirname(secretsDir), "antigravity");
  const agyBackup = path.join(path.dirname(secretsDir), "antigravity-local-backup.json");
  const agyMacCloudDir = path.join(path.dirname(secretsDir), "antigravity-mac-cloud");
  const agyHome = (id: string) => path.join(agyDir, id);
  const readAgy = (id: string) => fs.readFile(path.join(agyHome(id), AGY_TOKEN), "utf8");
  const agyLogin = new AntigravityLogin();
  // Sign-ins of this computer's own Antigravity login. Their HOME is the real one: never deleted.
  const agyMacLogins = new Set<string>();
  // One-time Cloud approvals for This Mac's Antigravity login, stored in agyMacCloudDir.
  const agyMacCloudLogins = new Map<string, string>();
  // Sign-ins in progress: the new account's id, and when the add began (telemetry).
  const agyAdds = new Map<string, { id: string; startedAt: number }>();
  const agyPlaceErrors = new Map<string, string>();
  room.onDispose(() => agyLogin.stopAll());
  // A read said this computer's agy is signed out (or gone). Not set before the first read or by a failed one.
  let agyMacSignedOut = false;
  // This Mac's Antigravity subscription, shown in Settings → Agents → Accounts only while connected (David, 2026-11-21).
  let antigravityLocal: {
    at: number;
    connected: boolean;
    email: string | null;
    plan: string | null;
    windows: UsageWindow[];
  } = { at: 0, connected: false, email: null, plan: null, windows: [] };
  // Without a Keychain, agy keeps this computer's own login in the shared file, where an added account's login is
  // placed: then its status read names that account. The read is this computer's own only when it names that login.
  let agyMacReadOwn = true;
  let cursorLocal: { signedIn: boolean; email: string | null; grokOnly?: boolean; at: number } | null = null;
  const refreshCursorLocal = async () => {
    const read = await localCursorStatus();
    cursorLocal = {
      signedIn: read.signedIn,
      grokOnly: read.grokOnly,
      email: read.signedIn ? (read.email ?? cursorLocal?.email ?? null) : null,
      at: Date.now(),
    };
    return cursorLocal;
  };
  // Windows keeps a folder a running Claude still holds (EBUSY, EPERM): try again every 10 minutes, at most 6 times,
  // then at the next start (#5135).
  const keptProfiles = new Map<
    string,
    { tries: number; timer?: NodeJS.Timeout }
  >();
  const keepProfile = (profile: string, error: unknown) => {
    room.log.warn(
      `Claude account folder kept: ${error instanceof Error ? error.message : String(error)}`,
    );
    const kept = keptProfiles.get(profile);
    clearTimeout(kept?.timer);
    const tries = (kept?.tries ?? 0) + 1;
    if (disposed || tries > 6) return forgetKept(profile);
    const timer = setTimeout(() => void dropProfile(profile), 10 * 60_000);
    keptProfiles.set(profile, { tries, timer });
  };
  const forgetKept = (profile: string) => {
    clearTimeout(keptProfiles.get(profile)?.timer);
    keptProfiles.delete(profile);
  };
  room.onDispose(() => {
    for (const { timer } of keptProfiles.values()) clearTimeout(timer);
    keptProfiles.clear();
  });
  // One cleanup per folder at a time: a second call joins it, so it can't leave the first one's retry timer behind.
  const dropping = new Map<string, Promise<void>>();
  // Never rejects: callers run it in the background.
  const dropProfile = (profile: string): Promise<void> => {
    const running = dropping.get(profile);
    if (running) return running;
    const run = removeProfile(profile).finally(() => dropping.delete(profile));
    dropping.set(profile, run);
    return run;
  };
  const removeProfile = async (profile: string) => {
    clearTimeout(keptProfiles.get(profile)?.timer);
    if (stillNamed("profile", profile)) return forgetKept(profile);
    try {
      await releaseProfile(profilePath(profile));
    } catch (error) {
      return keepProfile(profile, error);
    }
    await signOut(profilePath(profile));
    try {
      await fs.rm(profilePath(profile), { recursive: true, force: true });
      forgetKept(profile);
    } catch (error) {
      keepProfile(profile, error);
    }
  };
  // A record this build can't read (a newer build's, or damaged) stays stored, and every login stays, instead of all
  // accounts going at once.
  // A stored value that isn't a list is kept, unread, as one unreadable record.
  const raw: unknown = await kv.get("accounts:v1");
  const records = Array.isArray(raw) ? raw : [];
  let unreadable =
    raw === undefined || Array.isArray(raw)
      ? records.filter((entry) => !storedSchema.safeParse(entry).success)
      : [raw];
  let accounts = records.flatMap((entry) => storedSchema.safeParse(entry).data ?? []);
  // Every secret or profile folder deletion keeps one that a kept record (readable or not, any agent) still names.
  // Callers take the entry out of `accounts` or `unreadable` first.
  const stillNamed = (key: "id" | "profile", value: string) =>
    [...accounts, ...unreadable].some((entry) => Reflect.get(Object(entry), key) === value);
  const dropSecret = async (id: string) => {
    if (!stillNamed("id", id)) await fs.rm(secretPath(id), { force: true });
  };
  // Codex accounts moved to the website, which renews them for Local and Cloud threads (ADR 0195). The ones this Mac
  // kept sign in again (docs/scopes/multiple-subscriptions.md, decision 14). Not while a record is unreadable.
  const moved = accounts.filter((account) => account.provider === "codex");
  if (moved.length > 0 && unreadable.length === 0) {
    accounts = accounts.filter((account) => account.provider !== "codex");
    await Promise.all(moved.map((account) => dropSecret(account.id)));
    await kv.set("accounts:v1", [...accounts, ...unreadable]);
  }
  const order = z
    .object({
      "claude-code": z.array(z.string()),
      "acp-cursor": z.array(z.string()).default([LOCAL]),
      "acp-antigravity": z.array(z.string()).default([LOCAL]),
    })
    .catch({ "claude-code": [LOCAL], "acp-cursor": [LOCAL], "acp-antigravity": [LOCAL] })
    .parse(await kv.get("order:v1"));
  const limits = z
    .record(z.string(), limitMarkSchema)
    .catch({})
    .parse(await kv.get("limits:v1"));
  // Added Claude accounts whose full login failed here, and when: a Local turn Claude couldn't authenticate, or a login
  // Claude Code can't renew. Kept apart from usage, which the one-year token can still read. Only Sign in again or a
  // later Local turn that ends fine clears it (#1979).
  const loginFailed = z
    .record(z.string(), z.number())
    .catch({})
    .parse(await kv.get("login-failed:v1"));
  // `at` undefined clears it.
  const noteLoginFailed = async (id: string, at: number | undefined) => {
    if (loginFailed[id] === at) return;
    if (at === undefined) delete loginFailed[id];
    else loginFailed[id] = at;
    await kv.set("login-failed:v1", loginFailed);
    publishChanged();
  };
  // Names given to "This Mac", one per login it has had, keyed "<agent> <login>". A login is its email, plus its
  // organization for Claude: another login never wears the old one's name. Added accounts keep theirs on their record.
  const localNames = z
    .record(z.string(), z.string())
    .catch({})
    .parse(await kv.get("local-names:v1"));
  const localName = (provider: Provider, login: string | null) =>
    login === null ? null : (localNames[`${provider} ${login}`] ?? null);
  const saveLocalNames = () => kv.set("local-names:v1", localNames);
  let inCloud = z.string().nullable().catch(null).parse(await kv.get("cloud:v1"));
  // Timestamp of the last confirmed Cloud Claude account switch in this run; rejects earlier Cloud frames.
  let cloudConfirmedAt = 0;
  // The Mac's own Claude login, and the organization of the one-year token Cloud uses for it.
  let mac: MacClaude | null = (await localClaudeAccount()) ?? null;
  const macLogin = () => (mac ? `${mac.email} ${mac.org ?? ""}` : null);
  const limitKey = (provider: Provider, id: string) =>
    provider === "claude-code" && id === LOCAL && mac
      ? `claude-code:local:${macLogin()}`
      : `${provider}:${id}`;
  const oldLocal = limits["claude-code:local"];
  if (mac && oldLocal !== undefined) {
    limits[limitKey("claude-code", LOCAL)] ??= oldLocal;
    delete limits["claude-code:local"];
    await kv.set("limits:v1", limits);
  }
  // Signing the Mac in or out can change the account in use; Cloud then follows it.
  const refreshMac = async () => {
    const read = await localClaudeAccount();
    if (read === undefined) return mac;
    const before = current("claude-code");
    if (read?.email !== mac?.email || read?.org !== mac?.org) usage.delete(LOCAL);
    mac = read;
    if (current("claude-code") !== before) void changed();
    return mac;
  };
  // The Mac login approved for Cloud: its identity (`~/.claude.json`) and plan. Its one-year token is secrets/local.json.
  const macCloudSchema = z.object({
    email: z.string(),
    org: z.string().nullable(),
    plan: z.string().nullable(),
  });
  let macCloud = macCloudSchema.nullable().catch(null).parse(await kv.get("mac-cloud:v1"));
  // `inCloud` is the account Cloud last confirmed. `cloudStale`: it has a newer token to upload.
  let cloudStale = z.boolean().catch(false).parse(await kv.get("cloud-stale:v1"));
  let cloudPending: string | null = null;
  // Counts stale marks, so an upload that started before a mark doesn't clear it.
  let staleMarks = 0;
  let cloudQueue: Promise<unknown> = Promise.resolve();
  // Before Cursor accounts, Cloud used a copy of the Mac's own Cursor login.
  let cursorInCloud = z.string().catch(LOCAL).parse(await kv.get("cursor-cloud:v1"));
  // Cloud Antigravity follows the selected account; null means Cloud still holds its pre-existing login.
  let agyInCloud = z.string().nullable().catch(null).parse(await kv.get("antigravity-cloud:v1"));
  let agyCloudStale = false;
  let agyCloudPending: string | null = null;
  let agyCloudQueue: Promise<unknown> = Promise.resolve();
  const agyMacCloudSchema = z.object({ email: z.string() });
  let agyMacCloud = agyMacCloudSchema.nullable().catch(null).parse(await kv.get("antigravity-mac-cloud:v1"));
  // Every account's last bars are kept across restarts: an account not in use is rarely read again, and its reset
  // times stay true until they pass.
  const usage = new Map<string, Usage>(
    Object.entries(
      z
        .record(z.string(), z.array(usageWindowSchema).catch([]))
        .catch({})
        .parse(await kv.get("usage:v1")),
    ).map(([id, windows]) => [
      id,
      {
        windows: windows.map((window) => ({ ...window, checkedAt: window.checkedAt ?? 0 })),
        credits: null,
        error: null,
        signInAgain: false,
        at: 0,
      },
    ]),
  );
  const sameEmail = (
    a: string | null | undefined,
    b: string | null | undefined,
  ) =>
    a != null && b != null && a.trim().toLowerCase() === b.trim().toLowerCase();
  // A Claude account saved before accounts kept their organization has no `org`, and its email label can name another
  // account than its token (#748). Its token's organization is read once per start, below, and never saved: Sign in
  // again saves the real one.
  const tokenOrgs = new Map<string, string>();
  // A warning only: such a token is on a confirmed organization (an account's full login, or This Mac's) under another
  // email. A Team seat shares its organization, and a card with no email is unknown, so nothing stops its turns.
  const otherAccount = (id: string) => {
    const entry = accounts.find(
      (account) => account.id === id && account.provider === "claude-code",
    );
    const org = entry?.email && !entry.org ? tokenOrgs.get(id) : undefined;
    return (
      org !== undefined &&
      [
        ...accounts.filter(
          (account) => account.provider === "claude-code" && account.id !== id,
        ),
        ...(mac ? [mac] : []),
      ].some((card) => card.org === org && !sameEmail(card.email, entry?.email))
    );
  };
  // A Local turn on it fails at once: its full login failed or can't be renewed or, with no full login, its key was
  // rejected. A rejected one-year token alone doesn't count: Claude Code renews the full login on the account's next
  // turn. A Local plan-limit card doesn't offer it, and no limited thread is retried on it (#2678).
  const localSignedOut = (id: string) =>
    id in loginFailed ||
    (!accounts.find((entry) => entry.id === id)?.profile &&
      usage.get(id)?.signInAgain === true);
  // Background work never throws: outside a request, an unhandled error stops the whole server. Once this run is
  // disposed (a reload) its storage throws, so work still waiting on a read ends there.
  let disposed = false;
  room.onDispose(() => {
    disposed = true;
  });
  const background = (work: Promise<unknown>) =>
    void work.catch((error: unknown) => {
      if (!disposed)
        room.log.warn(
          `Accounts background work failed: ${error instanceof Error ? error.message : String(error)}`,
        );
    });
  const saveUsage = () =>
    kv.set(
      "usage:v1",
      Object.fromEntries(
        [...usage].flatMap(([id, { windows }]) =>
          stillNamed("id", id) ? [[id, windows]] : [],
        ),
      ),
    );
  type ThreadAccount = { id: string; key: string; profile?: string };
  const threadAccount = new Map<string, ThreadAccount>();
  // A helper call, such as thread naming, uses the account in use but has no thread to note.
  const noteThreadAccount = (
    threadId: string | undefined,
    provider: Provider,
    id: string,
  ) => {
    const ran: ThreadAccount = { id, key: limitKey(provider, id) };
    if (threadId !== undefined) threadAccount.set(threadId, ran);
    return ran;
  };
  // A message that joins a running turn asks for the env again, but that turn keeps the Claude, Codex or Cursor it
  // began on until it ends. Only a new turn notes its thread, so a late limit stays the old account's (#1300).
  const newTurn = async (threadId: string | undefined) => {
    try {
      if (
        threadId &&
        (await room.sdk.threads.get({ threadId })).status === "active"
      )
        return undefined;
    } catch {}
    return threadId;
  };
  // Claude account folders exist only on this computer. A thread on another machine (SSH, manual, another Mac) that
  // gets no account runs on that machine's own login (claude-code scope), so its limits are no account's here (#531).
  const ownLogin = new Set<string>();
  const noteOwnLogin = (threadId: string | undefined, own: boolean) => {
    if (threadId === undefined) return;
    if (own) ownLogin.add(threadId);
    else ownLogin.delete(threadId);
  };
  // Teleport keeps the thread: in Cloud it runs on the selected account again. A harness switch leaves Claude.
  const onOwnLogin = (
    thread: { id: string; providerId: string; executionTarget?: string } | null,
  ) =>
    thread !== null &&
    thread.providerId === "claude-code" &&
    thread.executionTarget !== "cloud" &&
    ownLogin.has(thread.id);
  const AGY_MAC_NEEDS_CLOUD = `Approve This ${COMPUTER_TITLE}'s Antigravity login for Cloud once in Settings → Agents → Accounts first.`;
  const providerLoginError = (message: string) => {
    const error = new Error(message);
    error.name = "ProviderLoginError";
    return error;
  };
  // This computer is the host the server saved in its own host-id file, never a guess from connected hosts. A failed
  // read keeps the last id read; before any, every host is another machine and runs on its own login (#2758).
  let thisComputer = "";
  const onAnotherMachine = async (hostId: string | undefined) => {
    // Only a read id is ever written, so a failed or empty read never undoes one.
    const read = await fs
      .readFile(path.join(room.server.experimental_dataDir, "host-id"), "utf8")
      .then((id) => id.trim(), () => "");
    if (read) thisComputer = read;
    return !!hostId && hostId !== thisComputer;
  };
  // When each limit was noted and each running turn began, since this start. They tell a limit that has lifted.
  const limitedAt = new Map<string, number>();
  const turnBegan = new Map<string, number>();
  const claudeLogin = new ClaudeLogin(
    path.dirname(secretsDir),
    () => room.server.experimental_claudeSetupToken?.(),
    (message) => room.log.warn(message),
  );
  const adding = new Map<string, Adding>();
  const saving = new Map<string | null, Adding>();
  const clearAdding = (sessionId: string): Adding | undefined => {
    const state = adding.get(sessionId);
    if (!state) return undefined;
    clearTimeout(state.expiry);
    adding.delete(sessionId);
    return state;
  };
  const endAdding = (sessionId: string) => {
    const state = clearAdding(sessionId);
    if (state?.login) claudeLogin.stop(state.login);
    if (state?.profile) background(dropProfile(state.profile));
  };
  const trackAdding = (sessionId: string, state: Adding) => {
    // One sign-in per account (or new account, or the Mac's approval): a retry ends the older one and its folder, which
    // otherwise waited for its expiry (#5135).
    for (const [id, other] of adding)
      if (other.mac === state.mac && other.replace === state.replace)
        endAdding(id);
    // Drop abandoned sign-in sessions and temp profiles after ClaudeLogin's 10m limit (2 steps max -> 22m cap).
    state.expiry = setTimeout(() => {
      if (adding.get(sessionId) === state) endAdding(sessionId);
    }, 22 * 60_000);
    adding.set(sessionId, state);
  };
  room.onDispose(() => {
    for (const state of adding.values()) clearTimeout(state.expiry);
    adding.clear();
    claudeLogin.stopAll();
  });
  // An unreadable record may own any folder, so none is dropped then.
  if (unreadable.length === 0) {
    void fs.readdir(profilesDir).then(
      (found) => Promise.all(found.map(dropProfile)),
      () => {},
    );
    void fs.readdir(agyDir).then(
      (found) =>
        Promise.all(
          found
            .filter((id) => !stillNamed("id", id))
            .map((id) => fs.rm(agyHome(id), { recursive: true, force: true })),
        ),
      () => {},
    );
  }
  let codexInUse = LOCAL;
  let codexAccounts = 0;
  // Codex accounts are known once the website's list was read (the usage box reads it).
  let codexListed = false;

  // `connect` marks the user adding, picking, or moving an account, which connects Claude again (ADR 0327).
  // `picked`: the provider whose account the user just picked.
  const changed = async (connect = false, picked?: Provider) => {
    await Promise.all([
      kv.set("accounts:v1", [...accounts, ...unreadable]),
      kv.set("order:v1", order),
      kv.set("limits:v1", limits),
    ]);
    publishChanged();
    return {
      cloud: followInCloud(connect),
      cursor: followCursorInCloud(connect),
      antigravity: followAntigravityInCloud(picked === "acp-antigravity"),
      resumed: Promise.all([
        noteInUse("claude-code", current("claude-code")),
        noteInUse("acp-cursor", current("acp-cursor")),
        noteInUse("acp-antigravity", current("acp-antigravity")),
      ]),
    };
  };
  // The Mac's Claude login shows unless it is signed out or already added as an account.
  const macShown = () => {
    const login = mac;
    return (
      login !== null &&
      !accounts.some(
        (entry) =>
          entry.provider === "claude-code" &&
          login.org !== null &&
          entry.org === login.org &&
          entry.email === login.email,
      )
    );
  };
  // The added Antigravity account that is this computer's own login (emails in any case). It hides "This Mac", as above.
  const agyMacAdded = () => {
    const email =
      antigravityLocal.connected &&
      agyMacReadOwn &&
      antigravityLocal.email?.toLowerCase();
    return email
      ? accounts.find(
          (entry) =>
            entry.provider === "acp-antigravity" &&
            entry.email?.toLowerCase() === email,
        )
      : undefined;
  };
  const ids = (provider: Ordered = "claude-code"): string[] => {
    const saved = accounts
      .filter((account) => account.provider === provider)
      .map((account) => account.id);
    const kept = order[provider].filter(
      (id) => id === LOCAL || saved.includes(id),
    );
    // A missing Mac login goes last, so its return never switches accounts.
    order[provider] = [
      ...kept,
      ...saved.filter((id) => !kept.includes(id)),
      ...(kept.includes(LOCAL) ? [] : [LOCAL]),
    ];
    // A hidden Mac login leaves the order, so it comes back last.
    const hidden =
      provider === "claude-code"
        ? !macShown()
        : provider === "acp-antigravity"
          ? agyMacSignedOut || agyMacAdded() !== undefined
          : provider === "acp-cursor" && cursorLocal?.signedIn === false;
    if (saved.length > 0 && hidden)
      order[provider] = order[provider].filter((id) => id !== LOCAL);
    return order[provider];
  };
  // The top account is the one every thread uses (ADR 0197).
  const current = (provider: Provider): string =>
    provider === "codex" ? codexInUse : (ids(provider)[0] ?? LOCAL);
  const limitedUntil = (provider: Provider, id: string): number | null => {
    const mark = limits[limitKey(provider, id)];
    const until = typeof mark === "object" ? mark.until : mark;
    return until !== undefined && until > Date.now() ? until : null;
  };
  // Cloud keeps one Claude login (ADR 0197). The Mac's own login has no one-year token, so once Cloud is on
  // another account, picking the Mac's login needs one approval for Cloud first.
  const macCloudReady = () =>
    mac !== null && macCloud?.email === mac.email && macCloud.org === mac.org;
  // Cloud is on, or switching to, a login other than the approved Mac one. Null: Cloud keeps its own login.
  const macNeedsCloud = () => !macCloudReady() && (cloudPending ?? inCloud) !== null;
  // Until now the Mac's Claude login was hidden, never in use, once accounts existed. It now shows last, once.
  if (!(await kv.get("mac-login:v1"))) {
    ids();
    if (accounts.some((account) => account.provider === "claude-code"))
      order["claude-code"] = [
        ...order["claude-code"].filter((id) => id !== LOCAL),
        LOCAL,
      ];
    await kv.set("order:v1", order);
    await kv.set("mac-login:v1", true);
  }
  const views = (provider: Provider) =>
    provider === "codex"
      ? codexView()
      : provider === "acp-cursor"
        ? cursorView()
        : provider === "acp-antigravity"
          ? antigravityView()
          : claudeView();
  const accountName = async (provider: Provider, id: string) => {
    const view = (await views(provider).catch(() => [])).find((entry) => entry.id === id);
    return (
      view?.name ??
      view?.email ??
      (id === LOCAL ? `This ${COMPUTER_TITLE}` : "another account")
    );
  };
  const limited = await limitedThreads(
    room,
    accountName,
    async (provider, id) =>
      localSignedOut(id) || !(await agyPlaced(provider, id)),
  );
  // Cloud gets the names too: Core's "keep working" after the switch then shows as the same one line.
  const cloudSwitch = async (
    provider: Provider,
    from: string | null,
    to: string,
  ) =>
    from && from !== to
      ? {
          from: await accountName(provider, from),
          to: await accountName(provider, to),
        }
      : null;
  // The account each agent's threads use. A new one, picked from any thread or Settings, continues every thread a plan
  // limit stopped on another account (ADR 20261107-082836). Codex learns its account from the website's list.
  const inUse: Partial<Record<Provider, string>> = {
    "claude-code": current("claude-code"),
    "acp-cursor": current("acp-cursor"),
    "acp-antigravity": current("acp-antigravity"),
  };
  const noteInUse = async (provider: Provider, id: string) => {
    const before = inUse[provider];
    inUse[provider] = id;
    if (before === undefined || before === id) return;
    // Reading the models notices the new login, lists again, and updates every open picker.
    for (const providerId of provider === "acp-cursor" ? [provider, "acp-grok"] : [provider])
      void Promise.resolve()
        .then(() => room.sdk.system.executionOptions({ providerId }))
        .catch(() => {});
    await limited.switched(provider, id);
  };
  let codexResumed: Promise<void> = Promise.resolve();

  const writeSecret = async (
    id: string,
    secret: Secret | z.infer<typeof cursorSecretSchema>,
  ) => {
    const temp = `${secretPath(id)}.${randomUUID()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(secret), { mode: 0o600 });
    await fs.rename(temp, secretPath(id));
  };
  const readSecret = async (id: string): Promise<Secret> =>
    secretSchema.parse(JSON.parse(await fs.readFile(secretPath(id), "utf8")));
  const readCursorKey = async (account: Stored): Promise<string> =>
    cursorSecretSchema.parse(
      JSON.parse(await fs.readFile(secretPath(account.id), "utf8")),
    ).apiKey;
  // Cloud keeps one Claude login per user, so it follows the account in use (ADR 0197).
  // Resolves to why Cloud is not on the account, or null.
  // Switches run one at a time.
  const followInCloud = (connect: boolean): Promise<string | null> => {
    const run = cloudQueue.then(() => followOnce(connect));
    cloudQueue = run.catch(() => null);
    return run;
  };
  const followOnce = async (connect: boolean): Promise<string | null> => {
    const marks = staleMarks;
    const id = current("claude-code");
    const account = accounts.find((entry) => entry.id === id);
    if (id === inCloud && !cloudStale) return null;
    if (!account && !(id === LOCAL && macCloudReady())) return null;
    const plan = account ? account.plan : macCloud?.plan;
    cloudPending = id;
    try {
      const secret = await readSecret(id);
      const switched = await cloudSwitch("claude-code", inCloud, id);
      const status = await room.sdk.cloudroom.claudeAuth({
        action: "token",
        requestId: randomUUID(),
        token: secret.accessToken,
        ...(plan ? { plan } : {}),
        follow: !connect,
        ...(switched ? { switched } : {}),
      });
      // A disconnected Claude skips background saves, so Cloud is still not on this account.
      if (status.state !== "connected")
        return "Claude isn't connected in Cloud.";
      if (inCloud !== id) cloudConfirmedAt = Date.now();
      inCloud = id;
      // A mark made during the upload (say a new plan) still needs its own upload.
      if (staleMarks === marks) cloudStale = false;
      await kv.set("cloud:v1", id);
      await kv.set("cloud-stale:v1", cloudStale);
      return null;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      room.log.warn(`Cloud could not switch Claude accounts: ${message}`);
      return message;
    } finally {
      cloudPending = null;
    }
  };
  const markStale = async () => {
    staleMarks++;
    cloudStale = true;
    await kv.set("cloud-stale:v1", true);
  };

  // Cloud keeps one Cursor login per user too: the account in use, or a copy of the Mac's own login.
  const followCursorInCloud = async (connect = false): Promise<string | null> => {
    const id = current("acp-cursor");
    if (id === cursorInCloud) return null;
    const account = accounts.find((entry) => entry.id === id);
    try {
      const switched = await cloudSwitch("acp-cursor", cursorInCloud, id);
      const status = await room.sdk.cloudroom.cursorAccount({
        requestId: randomUUID(),
        apiKey: account ? await readCursorKey(account) : null,
        follow: !connect,
        ...(switched ? { switched } : {}),
      });
      if (status.state !== "connected") return "Cursor isn't connected in Cloud.";
      cursorInCloud = id;
      await kv.set("cursor-cloud:v1", id);
      return followCursorInCloud(connect); // The user may have picked another account meanwhile.
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      room.log.warn(`Cloud could not switch Cursor accounts: ${message}`);
      return message;
    }
  };

  // Cloud keeps one Antigravity login per user, following the selected account. Switching back to This Mac needs one
  // Google sign-in approval for Cloud once (matching Claude Code's Decision 22), avoiding macOS Keychain prompts.
  const agyMacCloudReady = () =>
    Boolean(
      antigravityLocal.email &&
        agyMacCloud?.email.toLowerCase() === antigravityLocal.email.toLowerCase(),
    );
  const agyMacNeedsCloud = () =>
    !agyMacCloudReady() && (agyCloudPending ?? agyInCloud) !== null && (agyCloudPending ?? agyInCloud) !== LOCAL;
  // Cloud's login can change without this computer (Cloud's own Google sign-in, another computer), so agyInCloud can be
  // stale. True only when Cloud reports another email than the account's; unsure (unreachable, API key) is false.
  const agyCloudMoved = async (id: string): Promise<boolean> => {
    const email = id === LOCAL ? agyMacCloud?.email : accounts.find((entry) => entry.id === id)?.email;
    if (!email || typeof room.sdk.cloudroom?.antigravityStatus !== "function") return false;
    const status = await room.sdk.cloudroom
      .antigravityStatus(AbortSignal.timeout(10_000))
      .catch(() => null);
    const cloud = status?.connected ? status.email : null;
    return !!cloud && cloud.toLowerCase() !== email.toLowerCase();
  };
  // `pick`: the user picked this account, so a stale agyInCloud must not skip the upload.
  const followAntigravityInCloud = (pick = false): Promise<string | null> => {
    const run = agyCloudQueue.then(() => followAntigravityOnce(pick));
    agyCloudQueue = run.catch(() => null);
    return run;
  };
  const followAntigravityOnce = async (pick: boolean): Promise<string | null> => {
    const id = current("acp-antigravity");
    if (id === agyInCloud) {
      if (!(pick && (await agyCloudMoved(id)))) return null;
      // Cloud is not on it any more: a failed upload below must stay retried at start and on the timer.
      agyInCloud = null;
      await kv.set("antigravity-cloud:v1", null);
    }
    const account = accounts.find((entry) => entry.id === id);
    if (!account && !(id === LOCAL && agyMacCloudReady())) return null;
    if (typeof room.sdk.cloudroom?.antigravityAccount !== "function") return null;
    agyCloudPending = id;
    try {
      const oauth = await readFreshAgyOAuth(account ? agyHome(account.id) : agyMacCloudDir);
      const switched = await cloudSwitch("acp-antigravity", agyInCloud, id);
      const status = await room.sdk.cloudroom.antigravityAccount({
        oauth,
        ...(switched ? { switched } : {}),
      });
      if (!status.connected) {
        agyCloudStale = false;
        return "Antigravity isn't connected in Cloud.";
      }
      agyInCloud = id;
      agyCloudStale = false;
      await kv.set("antigravity-cloud:v1", id);
      return null;
    } catch (error) {
      const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : null;
      // Retry only transient failures; 4xx/auth/cap errors wait for the next manual switch or re-auth.
      agyCloudStale = status === null || status >= 500;
      const message = error instanceof Error ? error.message : String(error);
      room.log.warn(`Cloud could not switch Antigravity accounts: ${message}`);
      return message;
    } finally {
      agyCloudPending = null;
    }
  };

  // agy reads the account in use's login from one file; this computer's own login needs none (src/antigravity.ts).
  // Every folder on disk counts as ours, so a removed account's login still gets replaced. One at a time.
  let agyQueue: Promise<unknown> = Promise.resolve();
  const agyGrants = async () => {
    const grants = await Promise.all(
      (await fs.readdir(agyDir).catch(() => [])).map((entry) =>
        readAgy(entry).then(
          (text) => readAgyLogin(text).grant,
          () => null,
        ),
      ),
    );
    return new Set(grants.filter((grant) => grant !== null));
  };
  const syncAgyFile = async (clear = false) => {
    const id = current("acp-antigravity");
    const grants = await agyGrants();
    // Runs in agyQueue: removing an account waits for it before deleting the account's HOME.
    await placeAgyLogin(
      clear || id === LOCAL ? null : await readOwnAgyLogin(agyHome(id)),
      grants,
      undefined,
      agyBackup,
    );
    if (agyPlaceErrors.delete(id)) publishChanged();
  };
  const withAgyQueue = <T>(work: () => Promise<T>): Promise<T> => {
    const run = agyQueue.then(work);
    agyQueue = run.catch(() => {});
    return run;
  };
  const placeAgy = (): Promise<void> => withAgyQueue(() => syncAgyFile());
  // A Local turn runs on an added Antigravity account only once its login is in place; otherwise on this computer's
  // own login (another one sits in the file, #3171).
  const agyPlaced = async (provider: Provider, id: string): Promise<boolean> =>
    provider !== "acp-antigravity" ||
    id === LOCAL ||
    placeAgy().then(
      () => true,
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        room.log.warn(`Antigravity account not used: ${message}`);
        if (agyPlaceErrors.get(id) !== message) {
          agyPlaceErrors.set(id, message);
          publishChanged();
        }
        return false;
      },
    );

  type ReadMode = "free" | "failure";
  const readAccountUsage = async (
    account: Stored | typeof LOCAL,
    mode: ReadMode | undefined,
    previous: Usage | undefined,
  ): Promise<ClaudeUsage | null> => {
    if (account === LOCAL) {
      const read = await profileUsage();
      await refreshMac();
      return read;
    }
    if (account.provider === "acp-cursor")
      // Every read lists all of Cursor's pools, so a 3P bar it leaves out is gone.
      return { windows: await cursorUsage(await readCursorKey(account)), credits: null, reportedModels: [] };
    if (account.provider === "acp-antigravity") {
      const read = await agyUsage(
        agyHome(account.id),
        room.server.experimental_dataDir,
      );
      if (!read) return null;
      if (!read.windows.length) {
        if (previous?.windows.length) return null;
        throw new Error("Antigravity didn't report this account's limits. Reload to try again.");
      }
      account.plan = read.plan ?? account.plan;
      return { windows: read.windows, credits: null };
    }
    const profile = account.profile ? profilePath(account.profile) : undefined;
    if (mode === "free" || mode === "failure") return profile ? profileUsage(profile) : null;
    return claudeUsage(
      profile,
      previous?.windows.length ? previous : undefined,
    );
  };
  const pendingReads = new Map<
    string,
    { mark: (typeof limits)[string] | undefined; mode?: ReadMode; done: Promise<void> }
  >();
  const refreshUsage = (
    account: Stored | typeof LOCAL,
    force = false,
    mode?: ReadMode,
  ): Promise<void> => {
    const local = account === LOCAL;
    const id = local ? LOCAL : account.id;
    const provider = local ? "claude-code" : account.provider;
    const key = limitKey(provider, id);
    const mark = limits[key];
    const pending = pendingReads.get(key);
    if (pending && pending.mark === mark) {
      // Reload after a failure must get its own observation after the baseline.
      if (pending.mode === "failure" && mode !== "failure") {
        const profile = local ? undefined : account.profile;
        return pending.done.then(() => {
          // Sign in again already starts a read for the replacement profile.
          if (!local && account.profile !== profile) return;
          return refreshUsage(account, force, mode);
        });
      }
      if (pending.mode === mode || !force) return pending.done;
    }
    const previous = usage.get(id);
    if (!force && previous && Date.now() - previous.at < USAGE_EVERY_MS) return Promise.resolve();
    const stale = () =>
      disposed ||
      limits[key] !== mark ||
      (local ? !mac || limitKey("claude-code", LOCAL) !== key : !accounts.includes(account)) ||
      pendingReads.get(key)?.done !== done;
    const load = async () => {
      let read: ClaudeUsage | null;
      try {
        read = await readAccountUsage(account, mode, previous);
        if (!read || stale()) return;
        if (read.loginEnded) {
          if (!local) await noteLoginFailed(id, loginFailed[id] ?? Date.now());
          if (!read.windows.length || stale()) return;
        }
      } catch (error) {
        if (mode || stale()) return;
        // A failed usage check can't invalidate a login or make old bars fresh.
        const signInAgain = error instanceof SignInAgainError;
        const message = error instanceof Error ? error.message : String(error);
        if (!signInAgain && (previous?.signInAgain || isNetworkError(message))) return;
        if (previous?.windows.length && /HTTP (429|5\d\d)/.test(message)) return;
        usage.set(id, {
          windows: previous?.windows ?? [],
          credits: previous?.credits ?? null,
          error: message,
          signInAgain,
          at: Date.now(),
        });
        if (message !== previous?.error) publishChanged(provider);
        return;
      }

      const kept = (previous?.windows ?? []).filter(
        (window) =>
          window.model &&
          (window.resetsAt ?? 0) > Date.now() &&
          (!read.reportedModels || read.reportedModels.includes(window.model)) &&
          !read.windows.some((next) => next.label === window.label),
      );
      // A bar this read returned is checked now, unless it's the last read's, kept through a short error.
      const now = Date.now();
      const windows = [
        ...read.windows.map((window) => ({ ...window, checkedAt: window.checkedAt ?? now })),
        ...kept,
      ];
      usage.set(id, {
        windows,
        credits: read.credits,
        error: null,
        signInAgain: false,
        at: read.unconfirmed ? (previous?.at ?? 0) : now,
      });
      const next = mark === undefined ? undefined : afterUsage(mark, read, mode === "failure");
      if (next !== mark) {
        if (next === null) {
          delete limits[key];
          limitedAt.delete(key);
        } else if (next !== undefined) limits[key] = next;
        await kv.set("limits:v1", limits);
      }
      // Exact, check time included: every read is saved, and open pages never grey a bar the server just read.
      const moved = JSON.stringify(windows) !== JSON.stringify(previous?.windows);
      if (!local && moved) await saveUsage();
      if (next !== mark || previous?.error || !read.credits !== !previous?.credits || moved)
        publishChanged(provider);
    };
    const done: Promise<void> = load().finally(() => {
      if (pendingReads.get(key)?.done === done) pendingReads.delete(key);
    });
    pendingReads.set(key, { mark, mode, done });
    return done;
  };
  // Only the Claude account in use is polled on the short timer (full logins via /api/oauth/usage; token-only
  // accounts update passively from turns). Cursor's usage is a plain read.
  const readMacUsage = () =>
    mac &&
    (limitedUntil("claude-code", LOCAL) ||
      (current("claude-code") === LOCAL && accounts.some((a) => a.provider === "claude-code")));
  const refreshClaudeActive = (force = false) =>
    Promise.all([
      readMacUsage() ? refreshUsage(LOCAL, force) : undefined,
      ...accounts
        .filter(
          (account) =>
            account.provider === "claude-code" &&
            account.id === current("claude-code"),
        )
        .map((account) => refreshUsage(account, force)),
    ]);
  const refreshAll = (force = false, includeClaude = true) =>
    Promise.all([
      includeClaude ? refreshClaudeActive(force) : undefined,
      ...accounts
        .filter(
          (account) =>
            account.provider === "acp-cursor" ||
            account.id === current("acp-antigravity"),
        )
        .map((account) => refreshUsage(account, force)),
    ]);
  let claudePollTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleClaudePoll = () => {
    if (disposed) return;
    if (claudePollTimer !== null) clearTimeout(claudePollTimer);
    claudePollTimer = setTimeout(() => {
      claudePollTimer = null;
      if (disposed) return;
      background(refreshClaudeActive());
      scheduleClaudePoll();
    }, randomDelay(CLAUDE_POLL_MIN_MS, CLAUDE_POLL_MAX_MS));
    claudePollTimer.unref();
  };
  let claudePostTurnTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleClaudePostTurnRefresh = (id: string) => {
    if (disposed || claudePostTurnTimer !== null) return;
    const lastAt = usage.get(id)?.at ?? 0;
    if (lastAt > 0 && Date.now() - lastAt < CLAUDE_MIN_GAP_MS) return;
    claudePostTurnTimer = setTimeout(() => {
      claudePostTurnTimer = null;
      if (disposed) return;
      const latestAt = usage.get(id)?.at ?? 0;
      if (latestAt > 0 && Date.now() - latestAt < CLAUDE_MIN_GAP_MS) return;
      if (id === LOCAL) {
        if (readMacUsage()) background(refreshUsage(LOCAL, true));
        return;
      }
      const account = accounts.find(
        (entry) => entry.provider === "claude-code" && entry.id === id,
      );
      if (account && account.id === current("claude-code")) {
        background(refreshUsage(account, true));
      }
    }, randomDelay(CLAUDE_POST_TURN_MIN_MS, CLAUDE_POST_TURN_MAX_MS));
    claudePostTurnTimer.unref();
  };
  // Claude accounts not in use get a free read at start and every hour, one at a time (never a fake reply).
  const refreshIdle = async () => {
    for (const account of accounts) {
      if (disposed) return;
      // Antigravity's read runs agy for a few seconds, so its other accounts are read hourly too.
      if (
        (account.provider !== "claude-code" && account.provider !== "acp-antigravity") ||
        account.id === current(account.provider) ||
        !accounts.includes(account)
      )
        continue;
      // Antigravity's read has no modes; without one its errors are kept, so the row says why it has no bars.
      await refreshUsage(
        account,
        true,
        account.provider === "acp-antigravity" ? undefined : "free",
      );
    }
  };
  // Added accounts per agent ("This Mac" not counted), for the daily `accounts_snapshot`. Codex is null until the
  // website's list was read.
  const snapshot = () => {
    const added = (provider: Ordered) =>
      accounts.filter((account) => account.provider === provider).length;
    const kind = (id: string) => (id === LOCAL ? "this_mac" : "added");
    return {
      claude: added("claude-code"),
      codex: codexListed ? codexAccounts : null,
      cursor: added("acp-cursor"),
      claude_in_use: kind(current("claude-code")),
      codex_in_use: codexListed ? kind(codexInUse) : null,
      cursor_in_use: kind(current("acp-cursor")),
    };
  };
  // A token Cloud hasn't confirmed yet is retried every few minutes, and at start.
  let ticks = 0;
  const timer = setInterval(() => {
    background(refreshAll(false, false));
    background(telemetry.daily(snapshot));
    if (++ticks % IDLE_USAGE_TICKS === 0) {
      background(refreshIdle());
      background(refreshPlans());
    }
    if (cloudStale) void followInCloud(false);
    if (agyCloudStale && current("acp-antigravity") !== agyInCloud) void followAntigravityInCloud();
  }, USAGE_EVERY_MS);
  if (cloudStale) void followInCloud(false);
  if (current("acp-antigravity") !== LOCAL && current("acp-antigravity") !== agyInCloud)
    void followAntigravityInCloud();
  timer.unref();
  room.onDispose(() => {
    clearInterval(timer);
    if (claudePollTimer !== null) clearTimeout(claudePollTimer);
    if (claudePostTurnTimer !== null) clearTimeout(claudePostTurnTimer);
  });
  scheduleClaudePoll();
  background(refreshAll(false, true));
  background(refreshIdle());
  // Each Claude account saved before organizations with an email, which runs on its token alone, reads that token's
  // organization once per start, one at a time (#748). A failed read leaves it unread until the next start.
  background(
    (async () => {
      for (const entry of accounts.filter(
        (account) =>
          account.provider === "claude-code" &&
          account.email &&
          !account.org &&
          !account.profile,
      )) {
        if (disposed) return;
        const org = await readSecret(entry.id)
          .then((saved) => tokenOrganization(saved.accessToken))
          .catch(() => null);
        if (org && !entry.org && accounts.includes(entry))
          tokenOrgs.set(entry.id, org);
      }
      if (!disposed && [...tokenOrgs.keys()].some((id) => otherAccount(id)))
        publishChanged();
    })(),
  );
  if (current("acp-antigravity") !== LOCAL) background(placeAgy());
  // Plans change on Claude's side, and `claude auth status` keeps the one a login signed in with (#2534). So each full
  // login's plan is read live at start and hourly, with no reply. Accounts saved before plan tiers were read fall back
  // to `claude auth status` once, so Ultra shows as Ultra. A changed plan Cloud runs on is sent to Cloud again.
  const refreshPlans = async () => {
    let moved = false;
    for (const entry of accounts) {
      if (disposed) return;
      if (entry.provider !== "claude-code" || !entry.profile) continue;
      const dir = profilePath(entry.profile);
      const found =
        (await profilePlan(dir).catch(() => null)) ??
        (entry.tier === undefined
          ? await profileAccount(dir).catch(() => null)
          : null);
      const plan = found?.plan ?? entry.plan;
      if (
        !found ||
        !accounts.includes(entry) ||
        (entry.org && "org" in found && found.org && found.org !== entry.org) ||
        (plan === entry.plan && found.tier === entry.tier)
      )
        continue;
      const planMoved = plan !== entry.plan;
      entry.plan = plan;
      entry.tier = found.tier;
      moved = true;
      if (planMoved && (entry.id === inCloud || entry.id === cloudPending)) await markStale();
    }
    // The Mac's own login approved for Cloud, while Cloud runs on it and its usage is read anyway.
    await refreshMac();
    const approved = macCloud;
    const onMac = () => inCloud === LOCAL || cloudPending === LOCAL;
    if (approved && onMac() && macCloudReady() && readMacUsage()) {
      const found = await profilePlan().catch(() => null);
      // The terminal login may have changed during the read: only the approved login's plan counts.
      if (
        found &&
        found.plan !== approved.plan &&
        (!approved.org || found.org === approved.org) &&
        macCloud === approved &&
        macCloudReady() &&
        onMac() &&
        !disposed
      ) {
        macCloud = { ...approved, plan: found.plan };
        await kv.set("mac-cloud:v1", macCloud);
        await markStale();
        moved = true;
      }
    }
    if (moved) await changed();
  };
  background(refreshPlans());

  // Adding never switches accounts: the one in use stays in use.
  const add = async (
    signedIn: SignedIn,
    login: Pick<Stored, "profile" | "org" | "tier">,
  ) => {
    if (
      accounts.filter((account) => account.provider === "claude-code").length >=
      MAX_ACCOUNTS
    )
      throw new Error(
        `You can connect up to ${MAX_ACCOUNTS} accounts per provider.`,
      );
    const account: Stored = {
      id: randomUUID(),
      provider: "claude-code",
      email: signedIn.email,
      plan: signedIn.plan,
      accountKey: signedIn.accountKey,
      ...login,
      createdAt: Date.now(),
    };
    await writeSecret(account.id, { ...signedIn.secret, issuedAt: Date.now() });
    const macInUse = current("claude-code") === LOCAL;
    accounts = [...accounts, account];
    // Adding the Mac's own account hides its tile: the copy keeps the selection.
    if (macInUse && !macShown()) move(account.id, 0);
    ids();
    await changed(true);
    background(refreshUsage(account, true));
  };

  // Listed in the order they were added, the machine's own login first, so picking an account never moves a row.
  // The saved order only says which account is in use: its first entry.
  const shown = (provider: Ordered): string[] => {
    const added = (id: string) =>
      accounts.find((entry) => entry.id === id)?.createdAt ?? 0;
    return [...ids(provider)].sort((a, b) => added(a) - added(b));
  };
  const rows = (
    provider: Ordered,
    localEmail: string | null,
    localLogin = localEmail,
  ): AccountView[] => {
    const using = current(provider);
    return shown(provider).map((id) => {
      const account = accounts.find((entry) => entry.id === id);
      const measured = id === LOCAL && (provider !== "claude-code" || !readMacUsage()) ? undefined : usage.get(id);
      const other = otherAccount(id);
      return {
        id,
        name: id === LOCAL ? localName(provider, localLogin) : (account?.name ?? null),
        email: id === LOCAL ? localEmail : (account?.email ?? null),
        plan:
          provider === "claude-code"
            ? (claudePlanName(account?.plan ?? null, account?.tier) ?? null)
            : (account?.plan ?? null),
        inUse: id === using,
        limitedUntil: limitedUntil(provider, id),
        error:
          id in loginFailed
            ? LOGIN_FAILED
            : other
              ? OTHER_ACCOUNT
              : (measured?.error ?? null),
        credits: id === using ? (measured?.credits ?? null) : null,
        // Accounts not in use aren't checked, so a window past its reset shows empty.
        windows: (measured?.windows ?? []).map((window) =>
          window.resetsAt !== null && window.resetsAt <= Date.now()
            ? { ...window, usedPercent: 0, resetsAt: null }
            : window,
        ),
        needsSignIn: false,
        limitedLogin:
          provider === "claude-code" && account !== undefined && !account.profile,
        signedOut: id in loginFailed || measured?.signInAgain === true,
        localSignedOut: localSignedOut(id),
        otherAccount: other,
      };
    });
  };
  const claudeView = async (refresh = false, skipLocal = false): Promise<AccountView[]> => {
    await refreshMac();
    if (refresh) {
      const active = current("claude-code");
      const claude = accounts.filter((a) => a.provider === "claude-code");
      // Accounts not in use get a free read only, never a reply: a flagged one at once, the rest at most every 5
      // minutes, so repeated Reloads don't trip Claude's usage throttle. One at a time, as the hourly read, so a
      // failed Keychain read stops the rest.
      const idle = async () => {
        for (const a of claude) {
          if (disposed) return;
          if (a.id === active || !a.profile || !accounts.includes(a)) continue;
          await refreshUsage(
            a,
            Boolean(limitedUntil("claude-code", a.id)),
            "free",
          );
        }
      };
      // Reload waits for the idle reads at most 20 s, so slow ones can't push the usage card past its 40 s deadline;
      // the rest finish in the background and show on open pages when they land.
      const idleReads = idle();
      background(idleReads);
      let idleWait: ReturnType<typeof setTimeout> | undefined;
      await Promise.all([
        ...claude
          .filter((a) => a.id === active)
          .map((a) => refreshUsage(a, true)),
        Promise.race([
          idleReads.catch(() => {}),
          new Promise<void>((resolve) => {
            idleWait = setTimeout(resolve, IDLE_RELOAD_WAIT_MS);
            idleWait.unref?.();
          }),
        ]).finally(() => clearTimeout(idleWait)),
        readMacUsage() && (!skipLocal || Boolean(limitedUntil("claude-code", LOCAL)))
          ? refreshUsage(LOCAL, true)
          : undefined,
      ]);
    }
    const needsCloud = macNeedsCloud();
    const macRemote = macCloudReady();
    return rows("claude-code", mac?.email ?? null, macLogin()).map((row) => ({
      ...row,
      ...(row.id === LOCAL && needsCloud ? { needsSignIn: true } : {}),
      remoteReady: row.id === LOCAL ? macRemote : true,
    }));
  };
  // "This Mac" is the Mac's own Cursor login and stays selectable: Cloud then uses a copy of it, as before accounts.
  const cursorView = async (): Promise<AccountView[]> => {
    if (!cursorLocal || Date.now() - cursorLocal.at > USAGE_EVERY_MS)
      await refreshCursorLocal();
    return rows("acp-cursor", cursorLocal?.email ?? null);
  };
  // This computer's login in use is now also an added account, which hides "This Mac": the copy keeps the selection, as
  // Claude's Add does. It is the same login, so no limited thread continues on it as after a switch.
  const keepAgyMacOnCopy = (before: string) => {
    const copy = before === LOCAL ? agyMacAdded() : undefined;
    if (!copy) return;
    move(copy.id, 0, "acp-antigravity");
    inUse["acp-antigravity"] = copy.id;
  };
  // A status read naming `email` is this computer's own unless it keeps a file login with another email: the backup
  // while an added account's login is placed, else the shared file unless it holds one of ours. Unsure counts as not.
  const agyReadIsMac = async (email: string | null): Promise<boolean> => {
    const read = (file: string) =>
      fs
        .readFile(file, "utf8")
        .then((text) => readAgyLogin(text))
        .catch(() => null);
    try {
      let own = await read(agyBackup);
      if (!own) {
        const placed = await read(path.join(os.homedir(), AGY_TOKEN));
        own = placed && !(await agyGrants()).has(placed.grant) ? placed : null;
      }
      return own === null || own.email?.toLowerCase() === email?.toLowerCase();
    } catch {
      return false;
    }
  };
  // The host may still report the old account's usage for a minute after logout.
  let verifyUsageAfterLogout = false;
  const nativeAgyAccount = (action: "logout" | "status") =>
    room.sdk.plugins.callRpc({
      pluginId: "provider-acp",
      method: "antigravityAccount",
      input: { action },
      outputSchema: z.object({ state: z.string(), message: z.string().nullable() }),
    });
  let antigravityLocalReading: Promise<void> | null = null;
  const refreshAntigravityLocal = (force = false): Promise<void> => {
    if (antigravityLocalReading) return antigravityLocalReading;
    if (!force && antigravityLocal.at > 0 && Date.now() - antigravityLocal.at < USAGE_EVERY_MS)
      return Promise.resolve();
    const run = (async () => {
      const previous = antigravityLocal;
      const response = await room.sdk.system
        .usageLimits({ providerId: "acp-antigravity" })
        .catch(() => null);
      const now = Date.now();
      const usage = response?.["acp-antigravity"];
      if (usage?.status === "ok" && verifyUsageAfterLogout) {
        const native = await nativeAgyAccount("status").catch(() => null);
        if (native?.state !== "connected") return;
      }
      // A logout can finish while any read is in flight.
      if (antigravityLocal !== previous) return;
      if (response === null || usage?.status === "error") {
        antigravityLocal = { ...previous, at: now };
        return;
      }
      // Checked against the files now: agy keeps a status up to a minute, so one from before a switch names the old login.
      const own =
        usage?.status === "ok"
          ? await agyReadIsMac(usage.accountEmail ?? null)
          : agyMacReadOwn;
      if (antigravityLocal !== previous) return;
      verifyUsageAfterLogout = false;
      const next =
        usage?.status === "ok"
          ? {
              at: now,
              connected: true,
              email: usage.accountEmail ?? null,
              plan: usage.planLabel ?? null,
              windows: usage.windows
                .filter(
                  (window) =>
                    !/\b3p\b/iu.test(window.label) || window.usedPercent > 0,
                )
                .map((window) => ({
                  label: window.label,
                  usedPercent: window.usedPercent,
                  resetsAt: Date.parse(window.resetsAt ?? "") || null,
                  checkedAt: now,
                })),
            }
          : { at: now, connected: false, email: null, plan: null, windows: [] };
      const moved =
        own !== agyMacReadOwn ||
        next.connected !== antigravityLocal.connected ||
        next.email !== antigravityLocal.email ||
        next.plan !== antigravityLocal.plan ||
        JSON.stringify(next.windows) !== JSON.stringify(antigravityLocal.windows);
      const before = current("acp-antigravity");
      const signedOut = !next.connected;
      const flipped = signedOut !== agyMacSignedOut;
      antigravityLocal = next;
      agyMacReadOwn = own;
      agyMacSignedOut = signedOut;
      keepAgyMacOnCopy(before);
      if (flipped || current("acp-antigravity") !== before) await changed();
      else if (moved) publishChanged("acp-antigravity");
    })().finally(() => {
      if (antigravityLocalReading === run) antigravityLocalReading = null;
    });
    antigravityLocalReading = run;
    return run;
  };
  // "This Mac" shows only while this computer's agy is signed in; added accounts always show.
  const antigravityView = async (refresh = false): Promise<AccountView[]> => {
    // Reload in the usage box also reads the added account in use again (#3647).
    const active = refresh
      ? accounts.find(
          (entry) =>
            entry.provider === "acp-antigravity" &&
            entry.id === current("acp-antigravity"),
        )
      : undefined;
    if (refresh || antigravityLocal.at === 0)
      await Promise.all([
        refreshAntigravityLocal(refresh),
        active && refreshUsage(active, true),
      ]);
    else background(refreshAntigravityLocal());
    const now = Date.now();
    return rows("acp-antigravity", antigravityLocal.email).flatMap((row) =>
      row.id !== LOCAL
        ? [
            {
              ...row,
              error: agyPlaceErrors.get(row.id) ?? row.error,
              localSignedOut: row.localSignedOut || agyPlaceErrors.has(row.id),
            },
          ]
        : antigravityLocal.connected
          ? [
              {
                ...row,
                plan: antigravityLocal.plan,
                needsSignIn: agyMacNeedsCloud(),
                windows: antigravityLocal.windows.map((window) =>
                  window.resetsAt !== null && window.resetsAt <= now
                    ? { ...window, usedPercent: 0, resetsAt: null }
                    : window,
                ),
              },
            ]
          : [],
    );
  };
  // This computer's own login, read now, so a rename never names the login before it.
  const thisLogin = async (provider: Provider): Promise<string | null> => {
    if (provider === "codex") return localCodexEmail();
    if (provider === "claude-code") {
      await refreshMac();
      return macLogin();
    }
    if (provider === "acp-antigravity") {
      await refreshAntigravityLocal(true);
      return antigravityLocal.connected ? antigravityLocal.email : null;
    }
    return (await refreshCursorLocal()).email;
  };
  // "This Mac" Codex usage comes from the reader the usage card uses, on this Mac only. The list waits for it only on
  // Reload: otherwise it shows the last bars, and one background read at a time refreshes them at most every 5 minutes.
  let codexLocal: { at: number; windows: UsageWindow[] } = {
    at: 0,
    windows: [],
  };
  let codexLocalReading: Promise<void> | null = null;
  const refreshCodexLocal = (force = false): Promise<void> => {
    if (codexLocalReading) return codexLocalReading;
    if (!force && Date.now() - codexLocal.at < USAGE_EVERY_MS)
      return Promise.resolve();
    const run = (async () => {
      // Named, this computer reads its own `~/.codex` login; unnamed, the saved account in use would answer (#3759).
      // This reads the host-id; until one is read, the row keeps its last bars.
      await onAnotherMachine(undefined);
      if (!thisComputer) return;
      const usage = (
        await room.sdk.system
          .usageLimits({ providerId: "codex", hostId: thisComputer })
          .catch(() => null)
      )?.codex;
      const now = Date.now();
      const windows =
        usage?.status === "ok"
          ? usage.windows.map((window) => ({
              label:
                window.kind === "five-hour" ? "Five-hour limit" : window.label,
              usedPercent: window.usedPercent,
              resetsAt: Date.parse(window.resetsAt ?? "") || null,
              checkedAt: now,
            }))
          : // A failed read keeps the last bars and their check time, so the page greys them once old; a signed-out
            // Mac has none.
            !usage || usage.status === "error"
            ? codexLocal.windows
            : [];
      const changed =
        JSON.stringify(windows) !== JSON.stringify(codexLocal.windows);
      codexLocal = { at: now, windows };
      // Open lists read again, check time included, so they never grey a bar just read.
      if (changed) publishChanged("codex");
    })().finally(() => {
      if (codexLocalReading === run) codexLocalReading = null;
    });
    codexLocalReading = run;
    return run;
  };
  // Codex accounts live on the website (ADR 0195). "This Mac" is the Mac's own `~/.codex` login and stays selectable:
  // Cloud then uses the copy of it the app uploads, as before. Added accounts' bars are read on every list, at most
  // every 5 minutes, by the Cloudroom service.
  const codexView = async (
    result?: unknown,
    refresh = false,
  ): Promise<AccountView[]> => {
    const list = codexListSchema.parse(
      result ?? (await room.sdk.cloudroom.codexAccounts({ action: "list" })),
    );
    const selected = list.accounts.find((account) => account.inUse);
    codexInUse = selected?.id ?? LOCAL;
    codexAccounts = list.accounts.length;
    codexListed = true;
    codexResumed = noteInUse("codex", codexInUse);
    if (refresh) await refreshCodexLocal(true);
    else background(refreshCodexLocal());
    const email = await localCodexEmail();
    // A signed-out This Mac leaves the list while an added account is in use, like Claude's.
    return [
      ...(email === null && selected ? [] : [{
        id: LOCAL,
        name: localName("codex", email),
        email,
        plan: null,
        inUse: !selected,
        limitedUntil: limitedUntil("codex", LOCAL),
        error: null,
        credits: null,
        windows: codexLocal.windows,
        needsSignIn: false,
        limitedLogin: false,
        signedOut: false,
        localSignedOut: false,
      }]),
      ...list.accounts.map((account) => ({
        ...account,
        error: account.error && isNetworkError(account.error) ? null : account.error,
        limitedUntil: limitedUntil("codex", account.id),
        needsSignIn: false,
        limitedLogin: false,
        signedOut: false,
        localSignedOut: false,
      })),
    ];
  };
  const codex = async (
    input: Parameters<typeof room.sdk.cloudroom.codexAccounts>[0],
  ) => {
    const views = await codexView(await room.sdk.cloudroom.codexAccounts(input));
    publishChanged();
    return views;
  };
  const move = (id: string, to: number, provider: Ordered = "claude-code") => {
    const list = ids(provider).filter((entry) => entry !== id);
    list.splice(Math.max(0, Math.min(list.length, to)), 0, id);
    order[provider] = list;
  };
  const stored = (id: string) => {
    if (id === LOCAL)
      throw new Error("This machine's own login can't be changed here.");
    return id;
  };
  const claudeMismatch = (expected: string | null, got: string | null) =>
    new Error(
      got && expected && !sameEmail(got, expected)
        ? `Signed in as ${got}, expected ${expected}. Click Switch account at the bottom of Claude's page or open the link in a private window.`
        : `That is a different Claude account. Click Switch account at the bottom of Claude's page or open the link in a private window, then sign in with ${expected ?? "this account's email"}.`,
    );
  // `claude auth status` can name no organization, as when a token in the shared settings.json wins over the login (#4668).
  const unconfirmedLogin = () =>
    new Error(
      "Couldn't confirm which Claude account signed in. If ~/.claude/settings.json sets a token or key, such as ANTHROPIC_AUTH_TOKEN or apiKeyHelper, Claude Code uses it instead of this login. Remove it there, then try again.",
    );

  // Checks that a full login matches the row being re-signed in: runs after Step 1 (before Tab 2) and re-checks on save.
  const assertTargetMatch = async (
    existing: Stored,
    signedIn: { email: string | null; orgId: string | null },
    resolveLegacyOrg: boolean,
  ) => {
    if (!signedIn.orgId) throw unconfirmedLogin();
    if (existing.email && signedIn.email && !sameEmail(existing.email, signedIn.email))
      throw claudeMismatch(existing.email, signedIn.email);
    if (existing.email && !signedIn.email)
      throw new Error("Couldn't confirm this account. Try again.");
    // A row with an email but no `org` is matched by that email alone: its old token can be another account's (#748).
    // It can't become an account already added.
    if (existing.email && !existing.org) {
      if (
        accounts.some(
          (entry) =>
            entry.provider === "claude-code" &&
            entry.id !== existing.id &&
            entry.org === signedIn.orgId &&
            sameEmail(entry.email, signedIn.email),
        )
      )
        throw new Error(
          `${signedIn.email} is already added. Remove this one instead.`,
        );
      return;
    }
    // A revoked legacy token can't name its org; email above still guards against signing into the wrong account.
    const before =
      existing.org ??
      (resolveLegacyOrg
        ? await readSecret(existing.id)
            .then((saved) => tokenOrganization(saved.accessToken))
            .catch((error: unknown) =>
              error instanceof SignInAgainError ? signedIn.orgId : null,
            )
        : signedIn.orgId);
    if (!before)
      throw new Error("Couldn't confirm this account. Try again.");
    if (before !== signedIn.orgId)
      throw claudeMismatch(existing.email, signedIn.email);
  };

  // Both sign-ins must be the same account: the full login runs Local threads, the one-year token runs Cloud.
  const save = async (state: Adding, token: string, beginSave: () => void) => {
    const account = state.account!;
    if (!account.orgId) throw unconfirmedLogin();
    const approved = await tokenOrganization(token);
    if (!approved)
      throw new Error(
        "Couldn't confirm which Claude account you approved. Try again.",
      );
    if (account.orgId !== approved)
      throw new Error(
        "Both sign-ins must use the same Claude account. Start again.",
      );
    const secret = { ...claudeSecret(token), issuedAt: Date.now() };
    const existing = state.replace
      ? accounts.find(
          (entry) => entry.provider === "claude-code" && entry.id === state.replace,
        )
      : accounts.find(
          (entry) =>
            entry.provider === "claude-code" &&
            entry.org === account.orgId &&
            sameEmail(entry.email, account.email),
        );
    if (state.replace && !existing)
      throw new Error("This account is no longer connected.");
    if (existing) await assertTargetMatch(existing, account, !state.replace);
    beginSave();
    if (!existing)
      return add(
        { email: account.email, plan: account.plan, accountKey: null, secret },
        { profile: state.profile, org: account.orgId, tier: account.tier },
      );
    const old = existing.profile;
    await writeSecret(existing.id, secret);
    const macInUse = current("claude-code") === LOCAL;
    existing.email = account.email;
    existing.plan = account.plan ?? existing.plan;
    existing.tier = account.tier ?? existing.tier;
    existing.profile = state.profile;
    existing.org = account.orgId;
    tokenOrgs.delete(existing.id);
    // A row with no `org` can turn out to be the Mac's own account, which hides its tile: the copy keeps the selection.
    if (macInUse && !macShown()) move(existing.id, 0);
    // Discard the old login's pending result so the new login gets its own check.
    pendingReads.delete(limitKey("claude-code", existing.id));
    if (old) void dropProfile(old);
    // The new login replaces the rejected one: its error clears now, not at the next usage read.
    const seen = usage.get(existing.id);
    if (seen?.signInAgain) usage.set(existing.id, { ...seen, error: null, signInAgain: false });
    await noteLoginFailed(existing.id, undefined);
    // Cloud gets the new token on its next follow, even after a restart.
    if (existing.id === inCloud) await markStale();
    await changed(true);
    background(refreshUsage(existing, true));
  };

  // One approval gives Cloud a one-year token for the Mac's own login, which then goes in use once Cloud has it.
  const saveMac = async (token: string, beginSave: () => void) => {
    const login = await refreshMac();
    if (!login)
      throw new Error("Sign in to Claude Code on this computer first: run `claude`, then try again.");
    // Each failure has its own message and telemetry code: they used to share one, so the cause was unknowable.
    const status = await profileAccount().catch(() => null);
    if (!status?.orgId)
      throw new Error(
        "Couldn't read this computer's Claude login. Run `claude auth status` in a terminal, then try again.",
      );
    const approved = await tokenOrganization(token);
    if (!approved)
      throw new Error("Couldn't confirm which Claude account you approved. Try again.");
    // `claude setup-token` approves whichever account claude.ai has open in the browser, not this computer's login.
    if (approved !== status.orgId)
      throw new Error(
        `Your browser approved a different Claude account than this computer uses. Sign out of claude.ai or open the link in a private window, then approve with ${login.email}.`,
      );
    beginSave();
    await writeSecret(LOCAL, { ...claudeSecret(token), issuedAt: Date.now() });
    macCloud = { email: login.email, org: login.org, plan: status.plan };
    await kv.set("mac-cloud:v1", macCloud);
    if (inCloud === LOCAL) await markStale();
    const before = [...order["claude-code"]];
    move(LOCAL, 0);
    const failed = await (await changed(true)).cloud;
    if (failed) {
      order["claude-code"] = before;
      await changed();
      throw new Error(`Cloud didn't switch accounts: ${failed}. Click Use to try again.`);
    }
  };

  // An account Cursor already knows (same user) keeps its place and gets the new key.
  const addCursor = async (apiKey: string) => {
    const key = apiKey.trim();
    if (!isCursorKey(key))
      throw new Error("Paste a Cursor API key from cursor.com/dashboard.");
    const found = await cursorAccount(key);
    const existing = accounts.find(
      (entry) =>
        entry.provider === "acp-cursor" &&
        found.accountKey !== null &&
        entry.accountKey === found.accountKey,
    );
    if (!existing && ids("acp-cursor").length > MAX_ACCOUNTS)
      throw new Error(
        `You can connect up to ${MAX_ACCOUNTS} accounts per provider.`,
      );
    const account: Stored = existing ?? {
      id: randomUUID(),
      provider: "acp-cursor",
      email: found.email,
      plan: found.plan,
      accountKey: found.accountKey,
      createdAt: Date.now(),
    };
    await writeSecret(account.id, { apiKey: key });
    account.email = found.email;
    account.plan = found.plan;
    if (!existing) accounts = [...accounts, account];
    // Cloud gets the new key on its next follow.
    if (account.id === cursorInCloud) cursorInCloud = "";
    await changed();
    background(refreshUsage(account, true));
  };

  // Each Antigravity account signs in with Google in its own HOME, so its login never touches this computer's.
  const agyCount = () => accounts.filter((account) => account.provider === "acp-antigravity").length;
  const startAntigravity = async () => {
    if (agyCount() >= MAX_ACCOUNTS)
      throw new Error(`You can connect up to ${MAX_ACCOUNTS} accounts per provider.`);
    const id = randomUUID();
    await fs.mkdir(agyHome(id), { recursive: true, mode: 0o700 });
    try {
      const started = await agyLogin.start(agyHome(id));
      agyAdds.set(started.sessionId, { id, startedAt: Date.now() });
      return started;
    } catch (error) {
      await fs.rm(agyHome(id), { recursive: true, force: true });
      throw error;
    }
  };
  // Adding never switches accounts; adding this computer's own login in use moves it to the copy. The same Google account
  // twice (in any case) is refused: Remove it first to sign in again.
  const completeAntigravity = async (sessionId: string, code: string) => {
    const id = agyAdds.get(sessionId)?.id;
    if (!id) throw new Error("This sign-in expired. Start again.");
    // A mistyped code keeps the sign-in open, so the user can paste again.
    if (!isAgyCode(code)) throw new Error("Paste the code Google showed.");
    try {
      const { login } = await agyLogin.complete(sessionId, code);
      if (!agyAdds.has(sessionId)) throw new Error("This sign-in was cancelled.");
      const { email } = readAgyLogin(login);
      if (
        email !== null &&
        accounts.some(
          (entry) =>
            entry.provider === "acp-antigravity" &&
            entry.email?.toLowerCase() === email.toLowerCase(),
        )
      )
        throw new Error(`${email} is already added.`);
      if (agyCount() >= MAX_ACCOUNTS)
        throw new Error(`You can connect up to ${MAX_ACCOUNTS} accounts per provider.`);
      const account: Stored = {
        id,
        provider: "acp-antigravity",
        email,
        plan: null,
        accountKey: null,
        createdAt: Date.now(),
      };
      const before = current("acp-antigravity");
      accounts = [...accounts, account];
      agyAdds.delete(sessionId);
      keepAgyMacOnCopy(before);
      ids("acp-antigravity");
      await changed();
      background(refreshUsage(account, true));
    } catch (error) {
      agyAdds.delete(sessionId);
      agyLogin.cancel(sessionId);
      if (!accounts.some((entry) => entry.id === id))
        await fs.rm(agyHome(id), { recursive: true, force: true });
      throw error;
    }
  };

  const remove = async (provider: Provider, id: string) => {
    stored(id);
    delete limits[limitKey(provider, id)];
    if (provider === "codex") {
      await codex({ action: "remove", id });
      await kv.set("limits:v1", limits);
      return;
    }
    const removed = accounts.find((account) => account.id === id);
    accounts = accounts.filter((account) => account.id !== id);
    tokenOrgs.delete(id);
    if (removed?.profile) void dropProfile(removed.profile);
    order[provider] = order[provider].filter((entry) => entry !== id);
    if (removed?.provider === "acp-antigravity") {
      agyPlaceErrors.delete(id);
      // The next account goes in use before this one's folder, and with it its login, is gone.
      await placeAgy().catch((error: unknown) =>
        room.log.warn(`Antigravity login not switched: ${error instanceof Error ? error.message : String(error)}`),
      );
      await fs.rm(agyHome(id), { recursive: true, force: true });
    }
    usage.delete(id);
    await noteLoginFailed(id, undefined);
    await dropSecret(id);
    await saveUsage();
    // Cloud can't follow the Mac's login without its approval, so the next added account goes in use.
    if (
      (provider === "claude-code" && current(provider) === LOCAL && macNeedsCloud()) ||
      (provider === "acp-antigravity" && current(provider) === LOCAL && agyMacNeedsCloud())
    ) {
      const next = ids(provider).find((entry) => entry !== LOCAL);
      if (next) move(next, 0, provider);
    }
    await changed();
  };

  // "This Mac" goes while the added accounts stay: the next account takes over first, then this computer signs out.
  // For agents that share Cloud's login, the last account goes through Disconnect instead.
  const removeMac = async (provider: Provider) => {
    const next = (await views(provider)).find((view) => view.id !== LOCAL);
    if (!next && provider !== "acp-antigravity")
      throw new Error("This is the last account. Disconnect the agent instead.");
    // Cloud follows in the background, as after any switch.
    if (next && current(provider) === LOCAL) await useAccount(provider, next.id, undefined, undefined);
    if (provider === "acp-antigravity") {
      // Hold the queue while clearing our placed file so no Local turn races with `agy acp` logout.
      await withAgyQueue(async () => {
        await syncAgyFile(true);
        try {
          await room.sdk.cloudroom.disconnectAgent(provider, { macOnly: true });
        } finally {
          await syncAgyFile().catch((error: unknown) =>
            room.log.warn(`Antigravity login not restored: ${error instanceof Error ? error.message : String(error)}`),
          );
        }
      });
      antigravityLocal = { at: Date.now(), connected: false, email: null, plan: null, windows: [] };
      agyMacSignedOut = true;
    } else {
      await room.sdk.cloudroom.disconnectAgent(provider, { macOnly: true });
      if (provider === "claude-code") {
        // The Mac's Cloud approval goes with its login.
        macCloud = null;
        await dropSecret(LOCAL);
        await kv.set("mac-cloud:v1", null);
        await refreshMac();
      } else if (provider === "acp-cursor") {
        cursorLocal = { signedIn: false, email: null, at: Date.now() };
      }
    }
    if (provider !== "codex") ids(provider);
    await changed();
  };

  // The Mac's own login already runs Local threads: Cloud only needs its one-year token.
  const startClaude = async (
    input: { mac?: boolean | undefined; id?: string | undefined } | null,
    add: Pick<Adding, "kind" | "startedAt">,
  ): Promise<{ sessionId: string; authorizeUrl: string | null }> => {
    if (input?.mac) {
      if (!(await refreshMac()))
        throw new Error("Sign in to Claude Code on this Mac first: run `claude`.");
      const started = claudeLogin.start();
      trackAdding(started.sessionId, {
        login: started.sessionId,
        replace: null,
        mac: true,
        ...(started.authorizeUrl ? { url: started.authorizeUrl } : {}),
        ...add,
      });
      return started;
    }
    const replace = input?.id ? stored(input.id) : null;
    const target = replace
      ? accounts.find(
          (entry) => entry.provider === "claude-code" && entry.id === replace,
        )
      : null;
    if (replace && !target)
      throw new Error("This account is no longer connected.");
    if (!claudeBinary())
      throw new Error("Install Claude Code on this computer, then try again.");
    const sessionId = randomUUID();
    const state: Adding = {
      login: null,
      replace,
      mac: false,
      ...add,
    };
    trackAdding(sessionId, state);
    // Prepare the profile and spawn Claude in the background so `claude.start` returns immediately (never hitting Connect's 30 s 504).
    background(
      (async () => {
        let profile: string | undefined;
        try {
          const prepStart = Date.now();
          profile = await newProfile(profilesDir, (name) =>
            stillNamed("profile", name),
          );
          if (disposed || adding.get(sessionId) !== state) {
            background(dropProfile(profile));
            return;
          }
          state.profile = profile;
          await prepareProfile(profilePath(profile));
          const prepMs = Date.now() - prepStart;
          if (prepMs >= 5_000)
            room.log.warn(`Claude account profile preparation took ${prepMs}ms`);
          if (disposed || adding.get(sessionId) !== state) {
            background(dropProfile(profile));
            return;
          }
          const started = claudeLogin.start(profilePath(profile), target?.email);
          if (disposed || adding.get(sessionId) !== state) {
            claudeLogin.stop(started.sessionId);
            background(dropProfile(profile));
            return;
          }
          state.login = started.sessionId;
          if (started.authorizeUrl) state.url = started.authorizeUrl;
        } catch (error) {
          if (profile) {
            state.profile = undefined;
            background(dropProfile(profile));
          }
          state.prepareError = error;
        }
      })(),
    );
    return { sessionId, authorizeUrl: null };
  };
  // Codex sign-ins in progress, for telemetry. The website keeps the sign-in itself.
  const codexAdds = new Map<string, Pick<Adding, "kind" | "startedAt">>();

  // Picks the account every thread uses. `following` is Cloud's follow, still running unless `cloud` waited for it; none
  // for Codex, whose website switches Cloud in the same call.
  const useAccount = async (
    provider: Provider,
    id: string,
    cloud: boolean | undefined,
    threadId: string | undefined,
  ): Promise<{ following: Promise<string | null> | null }> => {
    if (provider !== "claude-code") delete limits[limitKey(provider, id)];
    // The thread it was picked from continues too: the user asked, even after a Stop or a limit this plugin
    // never noted.
    if (threadId)
      await limited.record(
        threadId,
        provider,
        limited.account(threadId) ?? current(provider),
      );
    if (provider === "codex") {
      inUse.codex ??= codexInUse;
      await codex({ action: "use", id: id === LOCAL ? null : id });
      await kv.set("limits:v1", limits);
      await codexResumed;
      return { following: null };
    }
    if (provider === "acp-antigravity" && id === LOCAL) {
      await refreshAntigravityLocal(true);
      if (!antigravityLocal.connected)
        throw new Error("Sign in to Antigravity on this Mac first: run `agy`.");
      if (agyMacNeedsCloud()) throw new Error(AGY_MAC_NEEDS_CLOUD);
    }
    if (provider === "claude-code" && id === LOCAL) {
      if (!(await refreshMac()))
        throw new Error(
          "Sign in to Claude Code on this Mac first: run `claude`.",
        );
      if (macNeedsCloud()) throw new Error(MAC_NEEDS_CLOUD);
    }
    // This Mac without a Cursor login would leave Cloud on the previous account.
    if (provider === "acp-cursor" && id === LOCAL) {
      if (!(await refreshCursorLocal()).signedIn)
        throw new Error(
          "Sign in to Grok Build or Cursor on this Mac first: run `grok login` or `cursor-agent login`.",
        );
    }
    const before = [...order[provider]];
    move(id, 0, provider);
    if (provider === "acp-antigravity")
      await placeAgy().catch((error: unknown) => {
        order[provider] = before;
        throw error;
      });
    const follow = await changed(true, provider);
    const following =
      provider === "acp-cursor"
        ? follow.cursor
        : provider === "acp-antigravity"
          ? follow.antigravity
          : follow.cloud;
    const account = accounts.find((entry) => entry.id === id);
    if (account) background(refreshUsage(account, true));
    else if (provider === "claude-code" && id === LOCAL && mac) background(refreshUsage(LOCAL, true));
    await follow.resumed;
    // Cloud can't use Grok Build's own login, so back on This Mac it may stay on the added account.
    const grokOnly = provider === "acp-cursor" && id === LOCAL && cursorLocal?.grokOnly;
    const failed = cloud || grokOnly ? await following : null;
    if (failed) throw new Error(`Cloud didn't switch accounts: ${failed}`);
    return { following };
  };

  // Settings shows the saved rows first. Check each provider's accounts one at a time
  // so we don't launch a batch of agy processes or simultaneous Keychain reads.
  const checkAccounts = async (provider: Provider, manual: boolean) => {
    if (provider === "codex") return codexView(undefined, manual);
    if (provider === "claude-code" && readMacUsage()) await refreshUsage(LOCAL, false, "free");
    for (const account of accounts.filter((a) => a.provider === provider)) {
      if (disposed) return [];
      if (!accounts.includes(account)) continue;
      if (provider === "claude-code") {
        if (account.profile) await refreshUsage(account, false, "free");
      } else {
        await refreshUsage(account, manual);
      }
    }
    if (manual && provider === "acp-antigravity") await refreshAntigravityLocal(true);
    if (manual && provider === "acp-cursor") await refreshCursorLocal();
    return views(provider);
  };

  room.rpc.register(
    accountsRpcContract,
    {
      "accounts.list": ({ provider, refresh, skipLocal, check }) => {
        if (check) return checkAccounts(provider, check === "manual");
        if (refresh && provider === "claude-code") return claudeView(true, Boolean(skipLocal));
        if (refresh && provider === "acp-antigravity") return antigravityView(true);
        if (refresh && provider === "codex") return codexView(undefined, true);
        return views(provider);
      },
      "accounts.use": async ({ provider, id, cloud, threadId, where }) => {
        const startedAt = Date.now();
        // Read before the switch changes them.
        const before = {
          provider,
          where: where ?? null,
          to: id === LOCAL ? ("this_mac" as const) : ("added" as const),
          accounts: provider === "codex" ? codexAccounts + 1 : ids(provider).length,
          target_at_limit: limitedUntil(provider, id) !== null,
          waiting_threads:
            limited.waiting(provider) +
            (threadId && limited.account(threadId) === undefined ? 1 : 0),
        };
        const cloudMoves =
          provider === "claude-code"
            ? (id !== (cloudPending ?? inCloud) || cloudStale) &&
              (id !== LOCAL || macCloudReady())
            : provider === "acp-antigravity"
              ? id !== (agyCloudPending ?? agyInCloud) &&
                (id !== LOCAL || agyMacCloudReady())
              : provider === "acp-cursor" && id !== cursorInCloud;
        let picked: Awaited<ReturnType<typeof useAccount>>;
        try {
          picked = await useAccount(provider, id, cloud, threadId);
        } catch (error) {
          telemetry.switched({
            ...before,
            outcome: "failed",
            code: errorCode(error),
            ms: Date.now() - startedAt,
          });
          throw error;
        }
        telemetry.switched({
          ...before,
          outcome: "ok",
          code: null,
          ms: Date.now() - startedAt,
        });
        if (picked.following && cloudMoves)
          void picked.following.then(
            (failed) => telemetry.cloudSwitched(provider, startedAt, failed),
            (error: unknown) =>
              telemetry.cloudSwitched(provider, startedAt, error ?? "failed"),
          );
        return null;
      },
      "accounts.move": async ({ provider, id, direction }) => {
        if (provider === "codex") {
          await codex({ action: "move", id: stored(id), direction });
          return null;
        }
        const before = [...order[provider]];
        move(
          id,
          ids(provider).indexOf(id) + (direction === "up" ? -1 : 1),
          provider,
        );
        if (
          provider === "claude-code" &&
          current(provider) === LOCAL &&
          macNeedsCloud()
        ) {
          order[provider] = before;
          throw new Error(MAC_NEEDS_CLOUD);
        }
        if (
          provider === "acp-antigravity" &&
          current(provider) === LOCAL &&
          agyMacNeedsCloud()
        ) {
          order[provider] = before;
          throw new Error(AGY_MAC_NEEDS_CLOUD);
        }
        if (provider === "acp-antigravity")
          await placeAgy().catch((error: unknown) => {
            order[provider] = before;
            throw error;
          });
        await changed(true);
        return null;
      },
      "accounts.remove": async ({ provider, id }) => {
        if (id === LOCAL) {
          await removeMac(provider);
          return null;
        }
        const others = ids("claude-code").filter((entry) => entry !== id && entry !== LOCAL);
        if (
          provider === "claude-code" &&
          id === current(provider) &&
          others.length === 0 &&
          !macCloudReady() &&
          (cloudPending ?? inCloud) === id
        )
          throw new Error(
            "Cloud still runs on this account. Use your Mac's Claude login first (one approval), or Disconnect Claude Code.",
          );
        if (
          provider === "acp-cursor" &&
          id === cursorInCloud &&
          !ids(provider).some((entry) => entry !== id && entry !== LOCAL) &&
          (await refreshCursorLocal()).grokOnly
        )
          throw new Error(
            "Cloud still runs on this account and can't use Grok Build's own login. Add another account first, or use Disconnect.",
          );
        const othersAgy = ids("acp-antigravity").filter((entry) => entry !== id && entry !== LOCAL);
        // This computer's own login added as an account hides "This Mac", so it can't be approved first. Removing the copy
        // brings it back, asking for that approval, while Cloud keeps the same Google account.
        if (
          provider === "acp-antigravity" &&
          id === current(provider) &&
          othersAgy.length === 0 &&
          agyMacAdded()?.id !== id &&
          !agyMacCloudReady() &&
          (agyCloudPending ?? agyInCloud) === id
        )
          throw new Error(
            "Cloud still runs on this account. Approve This Mac for Cloud first, or Disconnect Antigravity.",
          );
        await remove(provider, id);
        return null;
      },
      "accounts.clear": async ({ provider }) => {
        // The account in use goes last, so Cloud never switches to another one on the way.
        const added = (await views(provider))
          .filter((view) => view.id !== LOCAL)
          .sort((a, b) => Number(a.inUse) - Number(b.inUse));
        for (const view of added) await remove(provider, view.id);
        // Disconnect also removes local records kept because startup couldn't read every record.
        const gone = [...accounts, ...unreadable].filter((entry) => Reflect.get(Object(entry), "provider") === provider);
        const named = (entry: unknown, key: string) => {
          const value: unknown = Reflect.get(Object(entry), key);
          return typeof value === "string" && /^[\w-]+$/.test(value) ? value : null;
        };
        accounts = accounts.filter((entry) => entry.provider !== provider);
        unreadable = unreadable.filter((entry) => !gone.includes(entry));
        for (const entry of gone) {
          const profile = named(entry, "profile");
          const id = named(entry, "id");
          if (profile) await dropProfile(profile);
          if (id && id !== LOCAL) await dropSecret(id);
        }
        if (gone.length > 0) await changed();
        for (const key of Object.keys(localNames))
          if (key.startsWith(`${provider} `)) delete localNames[key];
        await saveLocalNames();
        if (provider === "acp-cursor") {
          cursorLocal = null;
          cursorInCloud = LOCAL;
          await kv.set("cursor-cloud:v1", LOCAL);
        }
        // Disconnect signs Claude out in Cloud too, so the Mac's Cloud token goes as well.
        if (provider === "claude-code") {
          macCloud = null;
          inCloud = null;
          cloudConfirmedAt = Date.now();
          cloudStale = false;
          await dropSecret(LOCAL);
          await kv.set("mac-cloud:v1", null);
          await kv.set("cloud:v1", null);
          await kv.set("cloud-stale:v1", false);
        }
        if (provider === "acp-antigravity") {
          agyMacCloud = null;
          agyInCloud = null;
          agyCloudStale = false;
          await fs.rm(agyMacCloudDir, { recursive: true, force: true });
          await kv.set("antigravity-mac-cloud:v1", null);
          await kv.set("antigravity-cloud:v1", null);
        }
        return null;
      },
      "accounts.rename": async ({ provider, id, name }) => {
        if (id === LOCAL) {
          const login = await thisLogin(provider);
          if (login === null) throw new Error("This login has no email to name.");
          const key = `${provider} ${login}`;
          if (name.trim()) localNames[key] = name.trim();
          else delete localNames[key];
          await saveLocalNames();
          publishChanged();
          return null;
        }
        if (provider === "codex") {
          await codex({ action: "rename", id: stored(id), name });
          return null;
        }
        const account = accounts.find(
          (entry) => entry.provider === provider && entry.id === id,
        );
        if (!account) throw new Error("This account is no longer connected.");
        account.name = name.trim() || null;
        await changed();
        return null;
      },
      "claude.start": async (input) => {
        const add = {
          kind: (input?.mac ? "approve_mac" : input?.id ? "sign_in_again" : "new") as AddKind,
          startedAt: Date.now(),
        };
        // The Mac's own login needs only the one-year token; any other account starts with its full login.
        const step = input?.mac ? "token" : "login";
        telemetry.add("claude-code", add, "started", step);
        try {
          return await startClaude(input, add);
        } catch (error) {
          telemetry.add("claude-code", add, "failed", step, error);
          throw error;
        }
      },
      "claude.poll": async ({ sessionId }) => {
        const state = adding.get(sessionId);
        if (!state)
          return {
            status: "error" as const,
            message: "This sign-in expired. Start again.",
            authorizeUrl: null,
          };
        const pending = {
          status: "pending" as const,
          message: null,
          authorizeUrl: state.url ?? null,
        };
        // A retry can cancel the approval check. Once the write starts, let it finish before polling its replacement.
        const targetId = state.mac ? LOCAL : state.replace;
        if (state.busy || saving.has(targetId)) return pending;
        const beginSave = () => {
          if (clearAdding(sessionId) !== state)
            throw new Error("This sign-in expired. Start again.");
          saving.set(targetId, state);
        };
        state.busy = true;
        try {
          if (state.prepareError !== undefined) throw state.prepareError;
          if (state.login === null) return pending;
          const { result, url } = claudeLogin.poll(state.login);
          if (url) state.url = url;
          if (!result) return { ...pending, authorizeUrl: state.url ?? null };
          if (state.mac) {
            await saveMac(result, beginSave);
            telemetry.add("claude-code", state, "done", "token");
            return { status: "complete" as const, message: null, authorizeUrl: null };
          }
          if (!state.account) {
            const signedIn = await profileAccount(profilePath(state.profile!));
            if (state.replace) {
              const target = accounts.find(
                (entry) =>
                  entry.provider === "claude-code" && entry.id === state.replace,
              );
              if (!target)
                throw new Error("This account is no longer connected.");
              await assertTargetMatch(target, signedIn, true);
            } else if (!signedIn.orgId) {
              // A new account must name its organization too, before Tab 2 asks for a second sign-in.
              throw unconfirmedLogin();
            } else if (
              // A plain add of an account already here would only refresh it, and no row appears (#2547).
              accounts.some(
                (entry) =>
                  entry.provider === "claude-code" &&
                  signedIn.orgId !== null &&
                  entry.org === signedIn.orgId &&
                  sameEmail(entry.email, signedIn.email),
              )
            )
              throw new Error(
                `${signedIn.email ?? "This Claude account"} is already added. Sign out of claude.ai or use a private window, then try again.`,
              );
            // After every wait above: an expired or newer sign-in never starts Tab 2.
            if (disposed || adding.get(sessionId) !== state)
              throw new Error("This sign-in expired. Start again.");
            state.account = signedIn;
            const next = claudeLogin.start();
            state.login = next.sessionId;
            if (next.authorizeUrl) state.url = next.authorizeUrl;
            telemetry.add("claude-code", state, "step_done", "login");
            return { ...pending, authorizeUrl: state.url ?? null };
          }
          await save(state, result, beginSave);
          telemetry.add("claude-code", state, "done", "token");
          return { status: "complete" as const, message: null, authorizeUrl: null };
        } catch (error) {
          telemetry.add(
            "claude-code",
            state,
            "failed",
            state.mac || state.account ? "token" : "login",
            error,
          );
          const active = clearAdding(sessionId) ?? saving.get(targetId);
          if (active === state && state.profile)
            background(dropProfile(state.profile));
          return {
            status: "error" as const,
            message: error instanceof Error ? error.message : String(error),
            authorizeUrl: null,
          };
        } finally {
          if (saving.get(targetId) === state) saving.delete(targetId);
          state.busy = false;
        }
      },
      "antigravity.start": async (input) => {
        if (input?.mac && !input?.cloud) {
          const started = await agyLogin.start(os.homedir(), true);
          agyMacLogins.add(started.sessionId);
          return started;
        }
        // Before the local probe, so Approve for Cloud on Windows never asks for an `agy` sign-in it can't use (#3437).
        assertAgyLoginSupported();
        if (input?.mac && input?.cloud) {
          await refreshAntigravityLocal(true);
          if (!antigravityLocal.connected || !antigravityLocal.email)
            throw new Error("Sign in to Antigravity on this Mac first: run `agy`.");
          const tempHome = path.join(path.dirname(secretsDir), `antigravity-mac-cloud-${randomUUID()}`);
          await fs.mkdir(tempHome, { recursive: true, mode: 0o700 });
          try {
            const started = await agyLogin.start(tempHome, false);
            agyMacCloudLogins.set(started.sessionId, tempHome);
            return started;
          } catch (error) {
            await fs.rm(tempHome, { recursive: true, force: true });
            throw error;
          }
        }
        const add = { kind: "new" as const, startedAt: Date.now() };
        telemetry.add("acp-antigravity", add, "started", "login");
        try {
          return await startAntigravity();
        } catch (error) {
          telemetry.add("acp-antigravity", add, "failed", "login", error);
          throw error;
        }
      },
      "antigravity.complete": async ({ sessionId, code }) => {
        if (agyMacCloudLogins.has(sessionId)) {
          if (!isAgyCode(code)) throw new Error("Paste the code Google showed.");
          const tempHome = agyMacCloudLogins.get(sessionId)!;
          try {
            const { login } = await agyLogin.complete(sessionId, code);
            if (!agyMacCloudLogins.delete(sessionId)) throw new Error("This sign-in was cancelled.");
            const { email } = readAgyLogin(login);
            if (
              antigravityLocal.email &&
              email &&
              email.toLowerCase() !== antigravityLocal.email.toLowerCase()
            ) {
              throw new Error(
                `Approve with ${antigravityLocal.email} (got ${email}). Sign out of Google or use a private window, then try again.`,
              );
            }
            const target = path.join(agyMacCloudDir, AGY_TOKEN);
            await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
            const temp = `${target}.${randomUUID()}.tmp`;
            await fs.writeFile(temp, login, { mode: 0o600 });
            await fs.rename(temp, target);
            agyMacCloud = { email: email ?? antigravityLocal.email ?? "" };
            await kv.set("antigravity-mac-cloud:v1", agyMacCloud);
            await useAccount("acp-antigravity", LOCAL, true, undefined);
            return null;
          } finally {
            agyMacCloudLogins.delete(sessionId);
            await fs.rm(tempHome, { recursive: true, force: true });
          }
        }
        if (agyMacLogins.has(sessionId)) {
          if (!isAgyCode(code)) throw new Error("Paste the code Google showed.");
          const failed = await agyLogin.complete(sessionId, code).then(() => null, (error: unknown) => error);
          // Cancelled meanwhile: the dialog's close already took it out.
          if (!agyMacLogins.delete(sessionId)) throw new Error("This sign-in was cancelled.");
          if (failed) throw failed;
          // agy's answer decides: its status read is cached for up to a minute, so it may still say signed out.
          background(refreshAntigravityLocal(true));
          publishChanged();
          return null;
        }
        const add = {
          kind: "new" as const,
          startedAt: agyAdds.get(sessionId)?.startedAt ?? Date.now(),
        };
        try {
          await completeAntigravity(sessionId, code);
        } catch (error) {
          telemetry.add("acp-antigravity", add, "failed", "login", error);
          throw error;
        }
        telemetry.add("acp-antigravity", add, "done", "login");
        return null;
      },
      "antigravity.logout": async () => {
        const result = await nativeAgyAccount("logout");
        if (result.state !== "missing" || result.message)
          throw new Error(result.message ?? "Could not confirm Antigravity signed out.");
        verifyUsageAfterLogout = true;
        antigravityLocal = { at: Date.now(), connected: false, email: null, plan: null, windows: [] };
        agyMacSignedOut = true;
        ids("acp-antigravity");
        await changed();
        return null;
      },
      "antigravity.cancel": async ({ sessionId }) => {
        agyMacLogins.delete(sessionId);
        const macCloudHome = agyMacCloudLogins.get(sessionId);
        agyMacCloudLogins.delete(sessionId);
        const id = agyAdds.get(sessionId)?.id;
        agyAdds.delete(sessionId);
        agyLogin.cancel(sessionId);
        if (id) await fs.rm(agyHome(id), { recursive: true, force: true });
        if (macCloudHome) await fs.rm(macCloudHome, { recursive: true, force: true });
        return null;
      },
      // Cursor's one step is the key, so it sends no `started`.
      "cursor.add": async ({ apiKey }) => {
        const add = { kind: "new" as const, startedAt: Date.now() };
        try {
          await addCursor(apiKey);
        } catch (error) {
          telemetry.add("acp-cursor", add, "failed", "key", error);
          throw error;
        }
        telemetry.add("acp-cursor", add, "done", "key");
        return null;
      },
      "codex.start": async () => {
        const add = { kind: "new" as const, startedAt: Date.now() };
        telemetry.add("codex", add, "started", "device");
        try {
          const started = codexStartSchema.parse(
            await room.sdk.cloudroom.codexAccounts({ action: "start" }),
          );
          codexAdds.set(started.sessionId, add);
          return started;
        } catch (error) {
          telemetry.add("codex", add, "failed", "device", error);
          throw error;
        }
      },
      "codex.poll": async ({ sessionId }) => {
        const polled = codexPollSchema.parse(
          await room.sdk.cloudroom.codexAccounts({ action: "poll", sessionId }),
        );
        const add = codexAdds.get(sessionId);
        if (add && polled.status !== "pending") {
          codexAdds.delete(sessionId);
          telemetry.add(
            "codex",
            add,
            polled.status === "complete" ? "done" : "failed",
            "device",
            polled.message,
          );
        }
        if (polled.status === "complete") {
          publishChanged();
        }
        return polled;
      },
    },
    {
      experimental_discoverable: true,
      experimental_description:
        "Several subscriptions per provider (Claude Code, Codex, Cursor). accounts.list returns one provider's accounts in order, with usage and which one is in use.",
    },
  );

  const claudeTokenEnv = (
    token: string,
    plan: string | null | undefined,
    reason: string,
  ) => [
    { name: "CLAUDE_CODE_OAUTH_TOKEN", value: token, reason },
    { name: "CLAUDE_CODE_SUBSCRIPTION_TYPE", value: plan ?? "", reason },
    { name: "ANTHROPIC_API_KEY", value: "", reason },
  ];

  // The server asks this check when the env fails or times out: true if an empty env would run another login.
  type LoginContext = {
    threadId?: string;
    hostId?: string;
    onLoginCheck?: (check: (primaryHostId: string | null) => boolean) => void;
  };
  // An added account's login that can't be read stops a new turn instead of running it on another login (#1190).
  // A message joining a running turn keeps the login that turn began on (#1300), and a call outside a thread, such as
  // naming one, keeps this computer's: both come with no `threadId` from newTurn.
  const cantRead = (threadId: string | undefined, message: string) => {
    if (threadId !== undefined) throw providerLoginError(message);
  };
  const claudeUnreadable = (account: Stored) =>
    `Could not use Claude account ${account.email ?? account.id}: its saved login can't be read. Sign in again to it, or switch accounts, in Settings → Agents → Accounts.`;
  // Null when no token was saved: another machine then runs on its own login (#531).
  const accountToken = (threadId: string | undefined, account: Stored) =>
    readSecret(account.id).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT")
        cantRead(threadId, claudeUnreadable(account));
      return null;
    });
  room.providers.experimental_contributeEnv(
    "claude-code",
    async (context: LoginContext) => {
      let selected: string | undefined;
      context.onLoginCheck?.((primaryHostId) => {
        const id = selected ?? current("claude-code");
        const remote = context.hostId !== (primaryHostId ?? thisComputer);
        if (id === LOCAL && (!remote || !macCloudReady())) return false;
        // This computer runs an added account only on its own folder or token.
        if (!remote) return true;
        return existsSync(secretPath(id));
      });
      const threadId = await newTurn(context.threadId);
      await refreshMac();
      const id = current("claude-code");
      selected = id;
      const ran = noteThreadAccount(threadId, "claude-code", id);
      const account = accounts.find((entry) => entry.id === id);
      const reason = `Cloudroom account ${account?.email ?? account?.id ?? mac?.email ?? LOCAL}`;
      // A token-only account works on any machine, so it never waits for host-id (#2758).
      if (account && !account.profile) {
        const secret = await accountToken(threadId, account);
        if (secret) {
          noteOwnLogin(threadId, false);
          return claudeTokenEnv(secret.accessToken, account.plan, reason);
        }
        const remote = await onAnotherMachine(context.hostId);
        if (!remote) cantRead(threadId, claudeUnreadable(account));
        noteOwnLogin(threadId, remote);
        room.log.warn(`Claude account ${account.id}: its saved token can't be read`);
        return [];
      }
      // Remote machines lack this computer's profile folders, so send the saved 1-year token instead.
      const remote = await onAnotherMachine(context.hostId);
      // Sign in again replaces the profile and paired machines' token together.
      if (account?.profile) ran.profile = account.profile;
      if (remote) {
        const secret = account
          ? await accountToken(threadId, account)
          : macCloudReady()
            ? await readSecret(LOCAL).catch(() => null)
            : null;
        if (secret) {
          noteOwnLogin(threadId, false);
          return claudeTokenEnv(
            secret.accessToken,
            account ? account.plan : macCloud?.plan,
            reason,
          );
        }
        noteOwnLogin(threadId, true);
        return [];
      }
      noteOwnLogin(threadId, false);
      if (ran.profile) {
        const profile = profilePath(ran.profile);
        await prepareProfile(profile).catch((error: unknown) =>
          room.log.warn(
            `Claude account folder not refreshed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        await startMcpSync(profile, (error: unknown) =>
          room.log.warn(
            `MCP sign-ins not copied to Claude account: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return [
          { name: "CLAUDE_CONFIG_DIR", value: profile, reason },
          { name: "CLAUDE_CODE_OAUTH_TOKEN", value: "", reason },
          { name: "CLAUDE_CODE_SUBSCRIPTION_TYPE", value: "", reason },
          { name: "CLAUDE_SECURESTORAGE_CONFIG_DIR", value: "", reason },
          { name: "ANTHROPIC_API_KEY", value: "", reason },
        ];
      }
      return [];
    },
  );

  const cursorLogin = async (context: LoginContext) => {
    const id = current("acp-cursor");
    // As for Claude, another machine runs on its own login when no key was saved (#531).
    context.onLoginCheck?.(
      (primaryHostId) =>
        id !== LOCAL &&
        (context.hostId === (primaryHostId ?? thisComputer) ||
          existsSync(secretPath(id))),
    );
    const threadId = await newTurn(context.threadId);
    noteThreadAccount(threadId, "acp-cursor", id);
    const account = accounts.find((entry) => entry.id === id);
    if (!account) return [];
    const key = await readCursorKey(account).catch(
      async (error: NodeJS.ErrnoException) => {
        if (
          error.code !== "ENOENT" ||
          !(await onAnotherMachine(context.hostId))
        )
          cantRead(
            threadId,
            `Could not use Cursor account ${account.email ?? account.id}: its saved API key can't be read. Switch accounts, or remove it and add it again, in Settings → Agents → Accounts.`,
          );
        return null;
      },
    );
    if (!key) return [];
    const reason = `Cloudroom account ${account.email ?? account.id}`;
    return Object.entries(cursorEnv(key)).map(([name, value]) => ({
      name,
      value,
      reason,
    }));
  };
  for (const agent of ["acp-cursor", "acp-grok"])
    room.providers.experimental_contributeEnv(agent, cursorLogin);

  // An added Antigravity account runs agy in file-login mode, reading the login placeAgy put in place.
  // Fail closed if the selected account's login can't be placed: never silently run on This Mac's account.
  room.providers.experimental_contributeEnv(
    "acp-antigravity",
    async (context: LoginContext) => {
      const id = current("acp-antigravity");
      // Another machine runs on its own agy login: the account's file is only on this computer.
      if (await onAnotherMachine(context.hostId)) return [];
      context.onLoginCheck?.(() => id !== LOCAL);
      const threadId = await newTurn(context.threadId);
      if (id === LOCAL) {
        await placeAgy().catch(() => {});
        noteThreadAccount(threadId, "acp-antigravity", LOCAL);
        return [];
      }
      const placed = await agyPlaced("acp-antigravity", id);
      if (!placed) {
        const account = accounts.find((entry) => entry.id === id);
        const label = account?.email ?? id;
        const reason = agyPlaceErrors.get(id) ?? "Its saved login could not be placed.";
        throw providerLoginError(
          `Could not use Antigravity account ${label}: ${reason} Switch accounts or remove and add it again.`,
        );
      }
      noteThreadAccount(threadId, "acp-antigravity", id);
      const account = accounts.find((entry) => entry.id === id);
      const reason = `Cloudroom account ${account?.email ?? id}`;
      // The account's id changes the env on every switch, so a running agy restarts on the new login.
      return Object.entries({ ...AGY_FILE_LOGIN, CLOUDROOM_ANTIGRAVITY_ACCOUNT: id }).map(([name, value]) => ({
        name,
        value,
        reason,
      }));
    },
  );

  // Cloud can still be on another account, for example when this computer's login isn't approved for Cloud.
  const turnAccount = (provider: Provider, target?: string) => {
    if (target === "cloud" && provider === "acp-cursor" && ids(provider).includes(cursorInCloud)) return cursorInCloud;
    if (target !== "cloud" || provider !== "claude-code" || inCloud === null || cloudPending !== null)
      return current(provider);
    const known = inCloud === LOCAL
      ? macCloudReady()
      : accounts.some((account) => account.provider === provider && account.id === inCloud);
    return known ? inCloud : current(provider);
  };

  room.events.on("turn.failed", async (event) => {
    const category = event.errorInfo?.category;
    // Wait for a login switch without limiting the whole account.
    const modelCredits = category === "billing" && event.errorInfo?.providerCode === "usage_credits_required";
    const observed = threadAccount.get(event.threadId);
    // A Local Codex turn on an added account can fail on a token OpenAI stopped accepting, as after a plan change: the
    // Cloudroom service checks the login that turn used now and renews it on a 401, so the next turn gets the new one
    // (#4704). A turn Cloudroom itself ended (a restart) is no rejected token.
    const codexCheck =
      observed?.key.startsWith("codex:") &&
      observed.id !== LOCAL &&
      event.interruptionReason === null &&
      TOKEN_FAILURES.has(category) &&
      (event.errorInfo?.httpStatusCode ?? 401) === 401
        ? observed.id
        : null;
    if (
      !codexCheck &&
      !modelCredits &&
      category !== "rate-limit" &&
      category !== "unauthorized"
    )
      return;
    const thread = await room.sdk.threads
      .get({ threadId: event.threadId })
      .catch(() => null);
    if (
      codexCheck &&
      thread?.providerId === "codex" &&
      thread.executionTarget !== "cloud"
    )
      await codex({ action: "check", id: codexCheck }).catch(() => {});
    if (
      !modelCredits &&
      category !== "rate-limit" &&
      category !== "unauthorized"
    )
      return;
    // Claude couldn't authenticate a Local turn on an account's full login, even after renewing it ("OAuth session
    // expired and could not be refreshed"): that login needs Sign in again (#1979). Cloud threads use the one-year
    // token, and an organization block is no login problem.
    if (category === "unauthorized") {
      const account = accounts.find((entry) => entry.id === observed?.id);
      if (
        account &&
        // Sign in again replaces the profile but keeps the account id.
        (!account.profile || account.profile === observed?.profile) &&
        event.errorInfo?.providerCode !== "oauth_org_not_allowed" &&
        thread?.providerId === "claude-code" &&
        thread.executionTarget !== "cloud" &&
        !onOwnLogin(thread)
      ) {
        // A token-only account has no full login to mark: flag it directly so it prompts Sign in again without pinging /v1/messages.
        if (account.profile) await noteLoginFailed(account.id, Date.now());
        else {
          const previous = usage.get(account.id);
          usage.set(account.id, {
            windows: previous?.windows ?? [],
            credits: previous?.credits ?? null,
            error: "Claude rejected this login. Sign in again.",
            signInAgain: true,
            at: Date.now(),
          });
          publishChanged("claude-code");
        }
      }
      return;
    }
    const provider = providerSchema.safeParse(thread?.providerId);
    if (!provider.success || (modelCredits && provider.data !== "claude-code")) return;
    // The machine's own login hit its limit: no account here is limited, and no switch here moves the thread.
    if (onOwnLogin(thread)) return;
    // Local turns started before plugin startup have no known account.
    const ran = observed?.key.startsWith(`${provider.data}:`) ? observed : undefined;
    const used = ran?.id ?? turnAccount(provider.data, thread?.executionTarget);
    // Cloud Antigravity only matches the desktop pick once Cloud confirmed following it.
    if (thread?.executionTarget === "cloud" && provider.data === "acp-antigravity" && agyInCloud !== used)
      return;
    const several =
      provider.data === "codex"
        ? codexAccounts > 0
        : ids(provider.data).length > 1;
    if (
      !modelCredits &&
      (ran !== undefined || thread?.executionTarget === "cloud") &&
      (used !== LOCAL || several)
    ) {
      const key = ran?.key ?? limitKey(provider.data, used);
      limits[key] = limitMark(event.rateLimits, usage.get(used)?.windows);
      limitedAt.set(key, Date.now());
      // Start the baseline read before publishing the rejection to open panels.
      const account = accounts.find((entry) => entry.id === used);
      if (provider.data === "claude-code" && used === LOCAL && mac && key === limitKey("claude-code", LOCAL))
        background(refreshUsage(LOCAL, true, "failure"));
      else if (account?.profile) background(refreshUsage(account, true, "failure"));
      await changed();
    }
    // Core continues Cloud threads on a new login (ADR 0117).
    if (thread?.executionTarget === "cloud") return;
    // Noted even with one account: adding and picking a second one continues it too.
    await limited.record(
      event.threadId,
      provider.data,
      used,
      event.requestId,
    );
    const now = current(provider.data);
    // It ran on an account the user already switched away from: it continues on the new one at once.
    if (used !== now && limitedUntil(provider.data, now) === null)
      await limited.resume(event.threadId, now);
  });

  // Update Claude usage bars passively from real turns (Local and Cloud) with zero extra API calls.
  room.events.on(
    "experimental_provider.rateLimits",
    async ({ threadId, rateLimits, observedAtMs }) => {
      if (disposed || rateLimits.providerId !== "claude-code") return;
      const read = rateLimitsToClaudeUsage(rateLimits);
      if (!read) return;
      const thread = await room.sdk.threads.get({ threadId }).catch(() => null);
      if (disposed || !thread || thread.providerId !== "claude-code" || onOwnLogin(thread))
        return;
      const observed = threadAccount.get(threadId);
      const ran = observed?.key.startsWith("claude-code:") ? observed : undefined;
      let used: string;
      let key: string;
      if (thread.executionTarget === "cloud") {
        // Ignore stale historic Cloud replays or turns while Cloud is switching accounts.
        if (
          cloudStale ||
          cloudPending !== null ||
          observedAtMs < cloudConfirmedAt ||
          Date.now() - observedAtMs > 5 * 60_000
        )
          return;
        const cloudId =
          inCloud ??
          (accounts.some((entry) => entry.provider === "claude-code")
            ? null
            : LOCAL);
        if (!cloudId || (ran && ran.id !== cloudId)) return;
        used = cloudId;
        key = limitKey("claude-code", cloudId);
      } else {
        if (!ran) return;
        if (ran.id !== LOCAL) {
          const account = accounts.find(
            (entry) => entry.provider === "claude-code" && entry.id === ran.id,
          );
          if (!account || (account.profile && account.profile !== ran.profile))
            return;
        }
        used = ran.id;
        key = ran.key;
      }

      const previous = usage.get(used);
      const mergedWindows = read.windows.length
        ? mergeClaudeTurnWindows(previous?.windows ?? [], read.windows, observedAtMs)
        : (previous?.windows ?? []);
      const credits = read.credits ?? (rateLimits.status === "blocked" ? previous?.credits ?? null : null);
      const moved = JSON.stringify(mergedWindows) !== JSON.stringify(previous?.windows);
      const creditsChanged = !credits !== !previous?.credits;
      const clearErr = rateLimits.status !== "blocked" && (previous?.error || previous?.signInAgain);
      if (read.windows.length > 0 || read.credits !== null || clearErr) {
        usage.set(used, {
          windows: mergedWindows,
          credits,
          error: clearErr ? null : (previous?.error ?? null),
          signInAgain: clearErr ? false : (previous?.signInAgain ?? false),
          at: Math.max(previous?.at ?? 0, observedAtMs),
        });
      }

      const mark = limits[key];
      const nextMark =
        mark === undefined
          ? undefined
          : afterUsage(mark, read, rateLimits.status === "blocked");
      if (nextMark !== mark) {
        if (nextMark === null) {
          delete limits[key];
          limitedAt.delete(key);
        } else if (nextMark !== undefined) {
          limits[key] = nextMark;
        }
        await kv.set("limits:v1", limits);
      }
      if (used !== LOCAL && moved) await saveUsage();
      if (moved || creditsChanged || clearErr || nextMark !== mark) {
        publishChanged("claude-code");
      }
    },
  );

  // A thread that runs again, or is gone, no longer waits for a switch.
  for (const name of [
    "thread.active",
    "thread.archived",
    "thread.deleted",
  ] as const)
    room.events.on(name, ({ thread }) => limited.forget(thread.id));

  // A turn that began after the limit and ended fine: the account works again, as after a limit reset from Claude.
  // A turn already running when the limit hit proves nothing, so it never clears it.
  room.events.on("thread.active", ({ thread }) => {
    turnBegan.set(thread.id, Date.now());
    const provider = providerSchema.safeParse(thread.providerId);
    if (thread.executionTarget === "cloud" && provider.success && provider.data !== "codex")
      noteThreadAccount(thread.id, provider.data, turnAccount(provider.data, thread.executionTarget));
  });
  room.events.on("thread.failed", ({ thread }) => {
    turnBegan.delete(thread.id);
  });
  room.events.on("thread.idle", async ({ thread }) => {
    const began = turnBegan.get(thread.id);
    turnBegan.delete(thread.id);
    const provider = providerSchema.safeParse(thread.providerId);
    if (began === undefined || !provider.success || onOwnLogin(thread)) return;
    // A Local turn on an account's full login that began after the login failed, and ended fine: it works again.
    const observed = threadAccount.get(thread.id);
    const ran = observed?.key.startsWith(`${provider.data}:`) ? observed : undefined;
    if (
      ran !== undefined &&
      thread.executionTarget !== "cloud" &&
      began > (loginFailed[ran.id] ?? Infinity)
    )
      await noteLoginFailed(ran.id, undefined);
    const used = ran?.id ?? current(provider.data);
    const key = ran?.key ?? limitKey(provider.data, used);
    if (!(key in limits) || began <= (limitedAt.get(key) ?? 0)) {
      if (provider.data === "claude-code") scheduleClaudePostTurnRefresh(used);
      return;
    }
    const mark = limits[key];
    if (typeof mark === "object" && (mark.windowKey === "overage" || mark.windowKey.startsWith("seven_day_"))) {
      // Success on another model or on the base plan cannot clear a model or spending limit.
      const account = accounts.find((entry) => entry.id === used);
      if (used === LOCAL && mac) background(refreshUsage(LOCAL, true));
      else if (account) background(refreshUsage(account, true));
      return;
    }
    delete limits[key];
    limitedAt.delete(key);
    await kv.set("limits:v1", limits);
    publishChanged();
    // Read the bars recorded at failure again for the login that actually recovered.
    const account = accounts.find((entry) => entry.id === used);
    if (account?.profile) background(refreshUsage(account, true));
    else if (used === LOCAL && key === limitKey("claude-code", LOCAL) && provider.data === "claude-code" && mac)
      background(refreshUsage(LOCAL, true));
  });

  // Codex signs in from the app (codex-accounts.ts); this only notes which account each thread starts on.
  room.providers.experimental_contributeEnv(
    "codex",
    async (context: { threadId?: string }) => {
      // Read the account before the await, so a switch during it can't note the new one for this turn.
      const id = codexInUse;
      noteThreadAccount(await newTurn(context.threadId), "codex", id);
      return [];
    },
  );
}
