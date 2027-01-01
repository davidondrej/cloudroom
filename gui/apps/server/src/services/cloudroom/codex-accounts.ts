import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import type { HostDaemonContributedEnvEntry } from "@cloudroom/host-daemon-contract";
import { COMPUTER_TITLE } from "@cloudroom/domain/computer-name";
import { connectPage, OPEN_APP, type ConnectLink } from "@cloudroom/domain/connect-page";
import { forgetCloudAccountSwitch, noteCloudAccountSwitch } from "./account-switches.js";
import type { SandboxAccount } from "./sandboxes.js";
import { ApiError } from "../../errors.js";

// A typed error keeps this message: a plain Error reached the Accounts panel as "HTTP 500: Internal server error" (#3351).
const signInRequired = () => new ApiError(503, "cloudroom_not_configured", "Sign in to Cloudroom to add Codex accounts. They work in Local and Cloud threads.");

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const AUTH = "https://auth.openai.com";
const OAUTH_HOST = "127.0.0.1";
const OAUTH_PORT = 1455;
const OAUTH_PATH = "/auth/callback";
const OAUTH_REDIRECT_URI = `http://${OAUTH_HOST}:${OAUTH_PORT}${OAUTH_PATH}`;
const OAUTH_SCOPE = "openid profile email offline_access api.connectors.read api.connectors.invoke";
const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const SIGN_IN_MS = 10 * 60_000;
const BROWSER_FINISHED_TTL_MS = 2 * 60_000;
const USAGE_MS = 5 * 60_000;
// A failed Local turn checks the login it used at once; repeat failures on it wait a minute (#4704).
const CHECK_MS = 60_000;
// The website renews a token once it has 5 of its 10 days left, so 4 days left means a renewal was missed.
const TOKEN_MARGIN_MS = 4 * 86_400_000;

export type BrowserCodexSignInErrorCode = "timed_out" | "cancelled" | "login_failed";
export type BrowserCodexSignIn = {
  url: string;
  state: string;
  verifier: string;
  account: SandboxAccount;
  server: Server | null;
  timer: ReturnType<typeof setTimeout> | null;
  startedAt: number;
  finishedAt: number | null;
  done: boolean;
  cloudSynced: boolean;
  error: string | null;
  errorCode: BrowserCodexSignInErrorCode | null;
  reported: boolean;
};

const callbackPage = (link: ConnectLink, title: string, text: string) =>
  connectPage({ peer: "openai", link, title, text, actions: OPEN_APP });

function safeStateMatch(expected: string, actual: string): boolean {
  const a = Buffer.from(expected), b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

const remoteSchema = z.object({
  selected: z.string().nullable(),
  accounts: z.array(z.object({
    id: z.string(), name: z.string().nullable(), email: z.string().nullable(), plan: z.string().nullable(),
    accountId: z.string().nullable(), error: z.string().nullable(), accessToken: z.string().min(1), expiresAt: z.number().nullable(),
  })),
});
type Remote = z.infer<typeof remoteSchema>;
type Cached = Remote & { userId: string; at: number };
type Window = { label: string; usedPercent: number; resetsAt: number | null };
const usageWindowSchema = z.object({ used_percent: z.number(), reset_at: z.number().nullish(), limit_window_seconds: z.number().nullish() }).nullish();
const usageSchema = z.object({
  plan_type: z.string().nullish(),
  rate_limit: z.object({ allowed: z.boolean().nullish(), limit_reached: z.boolean().nullish(), primary_window: usageWindowSchema, secondary_window: usageWindowSchema }).nullish(),
  credits: z.object({ has_credits: z.boolean().nullish(), unlimited: z.boolean().nullish(), balance: z.union([z.string(), z.number()]).nullish() }).nullish().catch(null),
});
type Credits = { detail: string | null } | null;

function creditsInUse(usage: z.infer<typeof usageSchema>, windows: Window[]): Credits {
  const limited = usage.rate_limit?.limit_reached === true || windows.some(window => window.usedPercent >= 100);
  if (!limited || usage.credits?.has_credits !== true || usage.credits.unlimited === true || usage.rate_limit?.allowed === false) return null;
  const balance = usage.credits.balance;
  if (balance == null || balance === "") return { detail: null };
  return { detail: /^[\d.,]+$/u.test(String(balance)) ? `${balance} credits left` : `${balance} left` };
}
const tokensSchema = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), id_token: z.string().min(1) });

export type CodexAccountView = { id: string; name: string | null; email: string | null; plan: string | null; inUse: boolean; error: string | null; credits: Credits; windows: Window[] };
export type CodexAccountsRequest =
  | { action: "list" }
  | { action: "check"; id: string }
  | { action: "start" }
  | { action: "poll"; sessionId: string }
  | { action: "use"; id: string | null }
  | { action: "remove" | "rename" | "move"; id: string; name?: string; direction?: "up" | "down" };

const planType = (token: string): string | null => {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, Record<string, unknown> | undefined>;
    const plan = claims["https://api.openai.com/auth"]?.chatgpt_plan_type;
    return typeof plan === "string" ? plan : null;
  } catch { return null; }
};
const label = (seconds: number | null | undefined, fallback: string) => seconds === 18_000 ? "Five-hour limit" : seconds === 604_800 ? "Weekly limit" : fallback;

async function postJson(url: string, body: Record<string, string>, form = false): Promise<Response> {
  return fetch(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15_000),
    headers: { accept: "application/json", "content-type": form ? "application/x-www-form-urlencoded" : "application/json" },
    body: form ? new URLSearchParams(body).toString() : JSON.stringify(body),
  });
}

/** Codex accounts live on the website, which alone renews them (ADR 0195). This Mac signs new ones in with OpenAI's
 *  device code, hands their tokens to the website, and keeps only access tokens, in a 0600 file so Local threads keep
 *  working while the website is unreachable. They never reach the renderer. */
export class CodexAccounts {
  private cached: Cached | null | undefined;
  private loading: Promise<Cached | null> | null = null;
  /** Keyed by access token, so a new sign-in or renewal is read again (#4704). `renewed`: a 401 renewal gave this token
   *  and OpenAI rejected it too, so only a failed turn renews it again. */
  private readonly usage = new Map<
    string,
    {
      windows: Window[];
      credits: Credits;
      error: string | null;
      at: number;
      renewed?: boolean;
    }
  >();
  /** Reply order (#4704): `session` moves on sign-out or an account change, `arrived` counts replies, `sent` numbers
   *  the user's changes and `kept` is the newest one kept. */
  private session = 0;
  private arrived = 0;
  private sent = 0;
  private kept = 0;
  /** When each account's token was last checked, after a failed turn or a usage 401 (#4704). */
  private readonly checked = new Map<string, number>();
  /** Each pending sign-in keeps the Cloudroom account that started it: its tokens go to that account or nowhere. */
  private readonly signIns = new Map<string, { authId: string; userCode: string; expiresAt: number; account: SandboxAccount }>();
  private browserSignInRun: BrowserCodexSignIn | null = null;

  /** `call` sends a request only to the given account, refusing once the signed-in account is another one. */
  constructor(
    private readonly call: (body: Record<string, unknown>, account: SandboxAccount) => Promise<unknown>,
    private readonly account: () => Promise<SandboxAccount | null>,
    private readonly path: string,
    private readonly switched: () => void,
    private readonly withLogins: <T>(work: () => Promise<T>) => Promise<T> = (work) => work(),
  ) {}

  /** The selected account's sign-in for a Local Codex thread. None means the Mac's own `~/.codex` login. */
  async environment(): Promise<HostDaemonContributedEnvEntry[]> {
    const state = await this.load().catch(() => null);
    const account = state?.accounts.find(each => each.id === state.selected);
    if (!account) return [];
    const reason = `Cloudroom Codex account ${account.email ?? account.id}`, source = { core: "machine-environment" as const };
    return [
      { name: "CLOUDROOM_CODEX_ACCESS_TOKEN", value: account.accessToken, source, reason },
      { name: "CLOUDROOM_CODEX_ACCOUNT_ID", value: account.accountId ?? "", source, reason },
      { name: "CLOUDROOM_CODEX_PLAN_TYPE", value: planType(account.accessToken) ?? "", source, reason },
    ];
  }

  /** The selected account's email, while one is selected. */
  async selected(): Promise<string | null> {
    const state = await this.load().catch(() => null);
    const account = state?.accounts.find(each => each.id === state.selected);
    return account ? account.email ?? account.name ?? "Codex account" : null;
  }

  /** Drops pending sign-ins, on sign-out or an account change. */
  reset(): void {
    this.signIns.clear();
    this.checked.clear();
    this.usage.clear();
    this.session++;
    this.cached = undefined;
    this.loading = null;
    this.cancelBrowserSignIn();
  }

  /** Active or recently finished browser PKCE sign-in, if any. */
  browserSignIn(): BrowserCodexSignIn | null {
    const run = this.browserSignInRun;
    if (!run) return null;
    if (!run.done) return run;
    if (run.finishedAt !== null && Date.now() - run.finishedAt > BROWSER_FINISHED_TTL_MS) {
      this.browserSignInRun = null;
      return null;
    }
    return run;
  }

  cancelBrowserSignIn(): void {
    const run = this.browserSignInRun;
    if (!run) return;
    this.browserSignInRun = null;
    if (run.timer) { clearTimeout(run.timer); run.timer = null; }
    if (run.server) { run.server.close(); run.server = null; }
    run.done = true;
    run.finishedAt = Date.now();
  }

  /** Starts a browser PKCE OAuth sign-in against OpenAI and saves the resulting tokens directly to the website
   *  (ADR 0195), with no local Codex CLI install and central website token renewal. */
  async startBrowserSignIn(): Promise<BrowserCodexSignIn> {
    const account = await this.account();
    if (!account) throw signInRequired();
    const existing = this.browserSignInRun;
    if (existing && !existing.done && existing.account.userId === account.userId) return existing;
    this.cancelBrowserSignIn();
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(32).toString("base64url");
    const params = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: OAUTH_REDIRECT_URI,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      scope: OAUTH_SCOPE,
      id_token_add_organizations: "true",
      codex_cli_simplified_flow: "true",
      originator: "codex_cli_rs",
    });
    const run: BrowserCodexSignIn = {
      url: `${AUTH}/oauth/authorize?${params.toString()}`,
      state,
      verifier,
      account,
      server: null,
      timer: null,
      startedAt: Date.now(),
      finishedAt: null,
      done: false,
      cloudSynced: false,
      error: null,
      errorCode: null,
      reported: false,
    };
    const finish = (patch: Partial<Pick<BrowserCodexSignIn, "cloudSynced" | "error" | "errorCode">>) => {
      if (run.done) return;
      run.done = true;
      run.finishedAt = Date.now();
      Object.assign(run, patch);
      if (run.timer) { clearTimeout(run.timer); run.timer = null; }
      if (run.server) { run.server.close(); run.server = null; }
    };
    let exchanging = false;
    const server = createServer(async (req, res) => {
      const parsed = new URL(req.url ?? "/", `http://${OAUTH_HOST}:${OAUTH_PORT}`);
      if (req.method !== "GET" || parsed.pathname !== OAUTH_PATH) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", Connection: "close" }).end("Not found");
        return;
      }
      const returnedState = parsed.searchParams.get("state") ?? "";
      if (!safeStateMatch(run.state, returnedState)) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" }).end(callbackPage("bad", "Invalid sign-in link", "This sign-in link is expired or does not match. Return to Cloudroom and try again."));
        return;
      }
      if (exchanging || run.done) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" }).end(callbackPage("busy", "Finishing sign-in", "You can close this tab and return to Cloudroom."));
        return;
      }
      const errParam = parsed.searchParams.get("error");
      if (errParam) {
        const cancelled = errParam === "access_denied";
        finish({
          errorCode: cancelled ? "cancelled" : "login_failed",
          error: cancelled
            ? "Codex sign-in was cancelled in your browser. Click Connect to try again."
            : `Codex sign-in failed (${parsed.searchParams.get("error_description") || errParam}). Click Connect to try again.`,
        });
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" }).end(callbackPage("bad", "Sign-in cancelled", "You can close this tab and return to Cloudroom."));
        return;
      }
      const code = parsed.searchParams.get("code");
      if (!code) {
        res.writeHead(400, { "Content-Type": "text/html; charset=utf-8", Connection: "close" }).end(callbackPage("bad", "Missing sign-in code", "Return to Cloudroom and try again."));
        return;
      }
      exchanging = true;
      try {
        const exchanged = await postJson(`${AUTH}/oauth/token`, {
          grant_type: "authorization_code",
          code,
          redirect_uri: OAUTH_REDIRECT_URI,
          client_id: CLIENT_ID,
          code_verifier: run.verifier,
        }, true);
        if (!exchanged.ok) throw new Error(`OpenAI did not finish the Codex sign-in (HTTP ${exchanged.status}).`);
        const tokens = tokensSchema.parse(await exchanged.json());
        const saved = await this.withLogins(async () => {
          if (this.browserSignInRun !== run || run.done) return false;
          const current = await this.account();
          if (!current || current.userId !== run.account.userId) {
            throw new Error("Cloudroom account changed during sign-in. Click Connect to try again.");
          }
          await this.save({ action: "add", use: true, tokens }, run.account);
          return this.browserSignInRun === run && !run.done;
        });
        if (!saved) {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" }).end(callbackPage("bad", "Sign-in cancelled", "You can close this tab and return to Cloudroom."));
          return;
        }
        this.switched();
        finish({ cloudSynced: true });
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" }).end(callbackPage("ok", "Codex connected", "You can close this tab and return to Cloudroom."));
      } catch (error) {
        finish({
          errorCode: "login_failed",
          error: error instanceof Error ? error.message : "Codex sign-in failed. Click Connect to try again.",
        });
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", Connection: "close" }).end(callbackPage("bad", "Codex sign-in failed", "Return to Cloudroom to see the error and try again."));
      }
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", (err: NodeJS.ErrnoException) => {
        if (err.code === "EADDRINUSE") {
          reject(new ApiError(409, "codex_auth_busy", `Another Codex sign-in is already open on port ${OAUTH_PORT}. Close it and try again.`));
        } else {
          reject(new ApiError(503, "codex_auth_unavailable", `Could not start Codex browser sign-in: ${err.message}`));
        }
      });
      server.listen(OAUTH_PORT, OAUTH_HOST, () => resolve());
    });
    server.unref();
    run.server = server;
    run.timer = setTimeout(() => {
      finish({
        errorCode: "timed_out",
        error: "Codex sign-in timed out waiting for your browser. Click Connect to try again, or copy the link into another browser.",
      });
    }, SIGN_IN_MS);
    run.timer.unref?.();
    this.browserSignInRun = run;
    return run;
  }

  async request(input: CodexAccountsRequest) {
    if (input.action === "start") return this.start();
    if (input.action === "poll") return this.poll(input.sessionId);
    if (input.action === "list") return this.view(await this.load());
    // A Local turn on this account failed: its token is read now, whatever the last usage read said (#4704).
    if (input.action === "check") {
      const state = await this.load();
      const account = state?.accounts.find((each) => each.id === input.id);
      if (account && this.due(account.id))
        await this.measure(account, () => true, 0);
      return this.view(await this.load(), false);
    }
    const previous = await this.load().catch(() => null);
    const before = previous?.selected ?? null;
    const name = (from: Remote | null, id: string | null) => {
      const account = from?.accounts.find(each => each.id === id);
      return id === null ? `This ${COMPUTER_TITLE}` : account?.name ?? account?.email ?? "another account";
    };
    // Noted before the website applies it: it resumes Cloud sessions as soon as it has the new login.
    const picked = input.action === "use" && input.id !== before;
    if (picked) noteCloudAccountSwitch("codex", { from: name(previous, before), to: name(previous, input.id) });
    const state = await this.save(input).catch((error: unknown) => {
      if (picked) forgetCloudAccountSwitch("codex");
      throw error;
    });
    if (state.selected !== before) {
      if (!picked) noteCloudAccountSwitch("codex", { from: name(previous, before), to: name(state, state.selected) });
      this.switched();
    } else if (picked) forgetCloudAccountSwitch("codex");
    return this.view(state);
  }

  private async view(
    state: Cached | null,
    measure = true,
  ): Promise<{ signedIn: boolean; accounts: CodexAccountView[] }> {
    if (!state) return { signedIn: false, accounts: [] };
    const { selected, userId } = state,
      { arrived, session } = this;
    // Only the selected account renews on a usage 401: the others show the error (#4704).
    if (measure)
      await Promise.all(
        state.accounts.map((account) =>
          this.measure(
            account,
            () =>
              account.id === selected &&
              !this.usage.get(account.accessToken)?.renewed &&
              this.due(account.id),
          ),
        ),
      );
    // A reply arrived meanwhile: show what is kept now, or nothing after sign-out (#4704).
    if (this.session !== session) return { signedIn: false, accounts: [] };
    if (this.arrived !== arrived && this.cached?.userId === userId)
      state = this.cached;
    return {
      signedIn: true,
      accounts: state.accounts.map(account => {
        const measured = this.usage.get(account.accessToken);
        return {
          id: account.id, name: account.name, email: account.email, plan: account.plan, inUse: account.id === state.selected,
          error: account.error ?? measured?.error ?? null, credits: measured?.credits ?? null,
          windows: (measured?.windows ?? []).map(window => window.resetsAt !== null && window.resetsAt <= Date.now() ? { ...window, usedPercent: 0, resetsAt: null } : window),
        };
      }),
    };
  }

  /** The website's list, at most every 10 minutes with accounts (an hour without), or sooner if a token is close to expiry. */
  private async load(force = false): Promise<Cached | null> {
    const account = await this.account();
    if (!account) {
      if (this.cached !== null) { this.cached = null; await rm(this.path, { force: true }).catch(() => {}); }
      return null;
    }
    if (this.cached === undefined) {
      const session = this.session;
      const saved = await readFile(this.path, "utf8").then(
        (text) => JSON.parse(text) as Cached,
        () => null,
      );
      if (this.session !== session) return null;
      // A reply kept during the read is newer (#4704).
      if (this.cached === undefined) this.cached = saved;
    }
    const cached = this.cached?.userId === account.userId ? this.cached : null;
    const selected = cached?.accounts.find(each => each.id === cached.selected);
    const fresh = cached && Date.now() - cached.at < (cached.accounts.length ? 10 : 60) * 60_000 && (!selected?.expiresAt || selected.expiresAt - Date.now() > TOKEN_MARGIN_MS);
    if (fresh && !force) return cached;
    if (!this.loading) {
      const loading = this.remember(account, { action: "list" }).finally(() => {
        if (this.loading === loading) this.loading = null;
      });
      this.loading = loading;
    }
    return this.loading.catch((error: unknown) => {
      const now = this.cached;
      if (cached && !force && now?.userId === cached.userId) return now;
      throw error;
    });
  }

  private async save(body: Record<string, unknown>, expected?: SandboxAccount): Promise<Cached> {
    const account = expected ?? await this.account();
    if (!account) throw signInRequired();
    const state = await this.remember(account, body);
    if (!state) throw signInRequired();
    return state;
  }

  /** Keeps a reply and returns what is kept, or null after sign-out or an account change (#4704). */
  private async remember(
    account: SandboxAccount,
    body: Record<string, unknown>,
  ): Promise<Cached | null> {
    const { session, arrived } = this;
    const change = body.action !== "list" && body.action !== "renew";
    const mine = change ? ++this.sent : this.sent;
    const reply = remoteSchema.parse(await this.call(body, account));
    const current = await this.account().catch(() => null);
    if (this.session !== session || current?.userId !== account.userId)
      return null;
    const quiet = this.arrived++ === arrived;
    // A user's change loses only to one started later. A list or renewal also loses to any change since it was sent.
    // A reply that overlapped another may hold an older token, so the next read asks the website (#4704).
    const keep = change ? mine > this.kept : quiet && mine === this.sent;
    if (keep && change) this.kept = mine;
    const state: Cached =
      keep || this.cached?.userId !== account.userId
        ? {
            ...reply,
            userId: account.userId,
            at: keep && quiet ? Date.now() : 0,
          }
        : { ...this.cached, at: 0 };
    this.cached = state;
    const temp = `${this.path}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(state), { mode: 0o600 })
      .then(() => {
        if (this.cached !== state) throw new Error("A newer reply was kept.");
        return rename(temp, this.path);
      })
      .catch(() => rm(temp, { force: true }));
    return state;
  }

  /** Repeat failures and overlapping reads share one check of a token, at most once a minute. */
  private due(id: string): boolean {
    const last = this.checked.get(id);
    if (last !== undefined && Date.now() - last < CHECK_MS) return false;
    this.checked.set(id, Date.now());
    return true;
  }

  /** On a usage 401, `renew()` says whether to ask the website to renew the token now: OpenAI can stop accepting one
   *  with days left, as after a plan change, and Local turns then get the new one (#4704). */
  private async measure(
    account: Remote["accounts"][number],
    renew: () => boolean,
    maxAge = USAGE_MS,
  ): Promise<void> {
    const previous = this.usage.get(account.accessToken);
    if (previous && Date.now() - previous.at < maxAge) return;
    const usageOf = (of: Remote["accounts"][number]) =>
      fetch(USAGE_URL, {
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
        headers: {
          authorization: `Bearer ${of.accessToken}`,
          "chatgpt-account-id": of.accountId ?? "",
          originator: "cloudroom",
          accept: "application/json",
        },
      });
    let token = account.accessToken,
      renewed = false;
    try {
      let response = await usageOf(account);
      // An older website answers 400: the 401 shows, as before.
      if (response.status === 401 && !account.error && renew()) {
        const fresh = (
          await this.save({ action: "renew", id: account.id }).catch(() => null)
        )?.accounts.find((each) => each.id === account.id);
        if (fresh?.error) throw new Error(fresh.error);
        if (fresh && fresh.accessToken !== account.accessToken) {
          token = fresh.accessToken;
          renewed = true;
          response = await usageOf(fresh);
        }
      }
      if (!response.ok) throw new Error(`Codex usage failed (HTTP ${response.status}).`);
      const usage = usageSchema.parse(await response.json());
      const windows = ([["Primary limit", usage.rate_limit?.primary_window], ["Secondary limit", usage.rate_limit?.secondary_window]] as const)
        .flatMap(([fallback, window]) => window ? [{ label: label(window.limit_window_seconds, fallback), usedPercent: window.used_percent, resetsAt: window.reset_at ? window.reset_at < 1e12 ? window.reset_at * 1_000 : window.reset_at : null }] : []);
      this.usage.set(token, {
        windows,
        credits: creditsInUse(usage, windows),
        error: null,
        at: Date.now(),
      });
    } catch (error) {
      this.usage.set(token, {
        windows: previous?.windows ?? [],
        credits: previous?.credits ?? null,
        error: error instanceof Error ? error.message : String(error),
        at: Date.now(),
        renewed: renewed || previous?.renewed,
      });
    }
  }

  private async start() {
    const account = await this.account();
    if (!account) throw signInRequired();
    const response = await postJson(`${AUTH}/api/accounts/deviceauth/usercode`, { client_id: CLIENT_ID });
    if (!response.ok) throw new Error(`OpenAI could not start the Codex sign-in (HTTP ${response.status}).`);
    const started = z.object({ device_auth_id: z.string(), user_code: z.string() }).parse(await response.json());
    const sessionId = randomUUID(), expiresAt = Date.now() + SIGN_IN_MS;
    this.signIns.set(sessionId, { authId: started.device_auth_id, userCode: started.user_code, expiresAt, account });
    return { sessionId, verificationUri: `${AUTH}/codex/device`, userCode: started.user_code, expiresAt };
  }

  /** Once the user approves the code, the new account's tokens go straight to the website. */
  private async poll(sessionId: string): Promise<{ status: "pending" | "complete" | "error"; message: string | null }> {
    const signIn = this.signIns.get(sessionId);
    if (!signIn || Date.now() > signIn.expiresAt) {
      this.signIns.delete(sessionId);
      return { status: "error", message: "This code expired. Start again." };
    }
    try {
      const response = await postJson(`${AUTH}/api/accounts/deviceauth/token`, { device_auth_id: signIn.authId, user_code: signIn.userCode });
      const body: unknown = await response.json().catch(() => null);
      const approved = z.object({ authorization_code: z.string(), code_verifier: z.string() }).safeParse(body);
      if (!response.ok || !approved.success) {
        if (!/denied|declined/iu.test(JSON.stringify(body ?? ""))) return { status: "pending", message: null };
        this.signIns.delete(sessionId);
        return { status: "error", message: "Codex sign-in was declined." };
      }
      this.signIns.delete(sessionId);
      const exchanged = await postJson(`${AUTH}/oauth/token`, { grant_type: "authorization_code", code: approved.data.authorization_code, redirect_uri: `${AUTH}/deviceauth/callback`, client_id: CLIENT_ID, code_verifier: approved.data.code_verifier }, true);
      if (!exchanged.ok) throw new Error(`OpenAI did not finish the Codex sign-in (HTTP ${exchanged.status}).`);
      await this.save({ action: "add", tokens: tokensSchema.parse(await exchanged.json()) }, signIn.account);
      return { status: "complete", message: null };
    } catch (error) {
      return { status: "error", message: error instanceof Error ? error.message : String(error) };
    }
  }
}
