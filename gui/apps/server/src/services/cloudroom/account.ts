import { connectPage, OPEN_APP } from "@cloudroom/domain/connect-page";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import { z } from "zod";
import { getProject, type DbConnection } from "@cloudroom/db";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { cloudroom, configuredWebsite, trustedWebsite } from "./commands.js";
import { cancelClaudeToken } from "./claude-token.js";
import { cancelGithubLogin } from "./github-login.js";
import { macAccess, supportedMacAccessLevels } from "./previews.js";
import { hasMacCodexLogin, macGithubLogin } from "./sandboxes.js";
import { copyLogins } from "./sync.js";
import { linkInstall, reportSignIn, reportSignInFailed, signInTrackingEnabled } from "./setup-telemetry.js";

// Keep the loopback listener open while a VM is provisioned. The one-use pairing code expires separately after five minutes.
export const pendingLoginTimeoutMs = 30 * 60_000;
const signInSchema = z.object({ projectId: z.string().min(1).optional(), websiteUrl: z.string().url().optional(), provider: z.enum(["github", "google"]).optional() }).strict();
const handoffSchema = z.object({
  account: z.object({ id: z.string().uuid(), email: z.string().email() }).strict(),
  connection: z.object({ url: z.string().url(), token: z.string().min(32), gateToken: z.string().regex(/^[a-zA-Z0-9._~-]{1,4096}$/).optional() }).strict().optional(),
  sandboxes: z.object({ token: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
}).strict().refine((handoff) => handoff.connection || handoff.sandboxes, "A VM connection or cloud sandboxes are required.");
type Deps = Pick<AppDeps, "db" | "hub" | "config" | "providerRegistry">;
type Pending = {
  server: Server;
  abort: AbortController;
  timer: ReturnType<typeof setTimeout>;
  claimed: boolean;
  url: string;
  trace: string | undefined;
  finish: (code: string, manual: boolean) => Promise<void>;
};
const MANUAL_CODE_PATTERN = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/;
const accounts = new WeakMap<DbConnection, CloudroomAccountService>();

function callbackPage(success: boolean, message: string, nonce: string): string {
  return connectPage({
    peer: "laptop", link: success ? "ok" : "bad", nonce, actions: OPEN_APP,
    title: success ? "You’re signed in" : "Sign-in not completed", text: message,
  });
}

export function cloudroomAccount(deps: Deps) {
  let service = accounts.get(deps.db);
  if (!service) { service = new CloudroomAccountService(deps); accounts.set(deps.db, service); }
  return service;
}

/** The system of the computer this server runs on, whose access the app saves, not the one viewing it (#958). */
const computerOs = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";

export class CloudroomAccountService {
  private pending: Pending | null = null;
  private error: string | null = null;
  private attempt = 0;
  constructor(private readonly deps: Deps) {}

  async status() {
    const status = await cloudroom(this.deps).status();
    const macAccessLevel = await macAccess(this.deps);
    const [codex, github] = await Promise.all([hasMacCodexLogin(), macGithubLogin()]);
    return {
      ...status,
      macAccess: macAccessLevel === null ? null : macAccessLevel !== "off",
      macAccessLevel,
      macAccessLevels: supportedMacAccessLevels,
      computerOs,
      copyLogins: await copyLogins(this.deps),
      localLogins: { codex, github: github.found, ...(github.user ? { githubUser: github.user } : {}) },
      signingIn: this.pending !== null,
      signInUrl: this.pending?.url ?? null,
      signInError: this.error,
    };
  }


  browserLaunch(raw: unknown) {
    const { trace, opened } = z.object({ trace: z.string().regex(/^[a-f0-9]{32}$/), opened: z.boolean() }).strict().parse(raw);
    if (this.pending?.trace === trace) reportSignIn(trace, opened ? "browser_launched" : "browser_failed");
  }

  async submitCode(raw: unknown) {
    const parsed = z.object({ code: z.string().trim().min(1) }).strict().safeParse(raw);
    if (!parsed.success) throw new ApiError(400, "invalid_signin_code", "This code is invalid or expired. Get a new code in your browser.");
    const rawCode = parsed.data.code;
    const normalized = /^[a-f0-9]{64}$/.test(rawCode) ? rawCode : rawCode.toUpperCase().replace(/[\s-]+/g, "");
    if (!/^[a-f0-9]{64}$/.test(normalized) && !MANUAL_CODE_PATTERN.test(normalized)) {
      throw new ApiError(400, "invalid_signin_code", "This code is invalid or expired. Get a new code in your browser.");
    }
    if (!this.pending) throw new ApiError(409, "cloudroom_signin_expired", "Start sign-in again from Cloudroom.");
    await this.pending.finish(normalized, true);
  }

  cancel(reason: "cancelled" | "replaced" | "expired" = "cancelled"): void {
    this.attempt++;
    const pending = this.pending;
    this.pending = null;
    if (pending) {
      reportSignIn(pending.trace, reason);
      clearTimeout(pending.timer);
      pending.abort.abort();
      pending.server.close();
      pending.server.closeAllConnections();
    }
    this.error = null;
  }

  async logout(): Promise<void> {
    this.cancel();
    cancelGithubLogin();
    cancelClaudeToken();
    await cloudroom(this.deps).disconnect();
  }

  async signIn(raw: unknown): Promise<{ url: string }> {
    const input = signInSchema.parse(raw);
    if (input.projectId && !getProject(this.deps.db, input.projectId)) throw new ApiError(404, "project_not_found", "Project not found.");
    const origin = new URL(input.websiteUrl ?? configuredWebsite());
    if (origin.href !== `${origin.origin}/` || !trustedWebsite(origin.origin)) throw new ApiError(400, "invalid_request", "Use the Cloudroom website or an explicit loopback development server.");
    this.cancel("replaced");
    const trace = signInTrackingEnabled() ? randomBytes(16).toString("hex") : undefined;
    reportSignIn(trace, "started");
    const attempt = this.attempt;
    const state = randomBytes(32).toString("hex");
    const verifier = randomBytes(32).toString("hex");
    const challenge = createHash("sha256").update(verifier).digest("hex");
    const abort = new AbortController();
    let callback = "";
    const server = createServer(async (request, response) => {
      const reply = (status: number, message: string) => {
        const nonce = randomBytes(16).toString("hex");
        response.writeHead(status, { Connection: "close", "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": `default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` });
        response.end(callbackPage(status === 200, message, nonce));
      };
      // A plain GET navigation: Safari warns when an https page posts a form to http, even 127.0.0.1. The state and verifier still bind it to this app.
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (request.method !== "GET" || url.pathname !== "/cloudroom/return" || request.url!.length > 512 || request.headers.host !== new URL(callback).host) return reply(400, "Invalid sign-in callback. Return to Cloudroom.");
      const receivedState = url.searchParams.get("state") ?? "";
      const code = url.searchParams.get("code") ?? "";
      if (!/^[a-f0-9]{64}$/.test(receivedState) || !timingSafeEqual(Buffer.from(receivedState), Buffer.from(state)) || !/^[a-f0-9]{64}$/.test(code)) {
        reportSignIn(trace, "callback_rejected");
        return reply(400, "Sign-in expired or did not match this app.");
      }
      try {
        await finish(code, false);
        reply(200, "Next, connect Claude Code and Codex in the app.");
      } catch (error) {
        if (!abort.signal.aborted) reply(400, error instanceof ApiError ? error.message : "Sign-in failed. Try again.");
      }
    });
    // Both returns use the same one-use pairing and the verifier held only by this attempt.
    const finish = async (code: string, manual: boolean) => {
      const pending = this.pending;
      if (pending?.server !== server || pending.claimed) throw new ApiError(409, "cloudroom_signin_busy", "Sign-in expired or already in progress.");
      pending.claimed = true;
      reportSignIn(trace, manual ? "code_submitted" : "callback_received");
      let redeemed = false;
      try {
        const exchanged = await fetch(`${origin.origin}/api/desktop/redeem`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, verifier }),
          redirect: "error", signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]),
        });
        if (!exchanged.ok) {
          await exchanged.body?.cancel();
          if (manual && (exchanged.status === 401 || exchanged.status === 429)) {
            // A stale or mistyped paste must not consume the current browser attempt.
            pending.claimed = false;
            reportSignIn(trace, "code_rejected");
            throw exchanged.status === 429
              ? new ApiError(429, "rate_limited", "Too many attempts. Wait a minute and try again.")
              : new ApiError(400, "invalid_signin_code", "This code is invalid or expired. Get a new code in your browser.");
          }
          throw new ApiError(503, "cloudroom_signin_failed", exchanged.status === 401 ? "Sign-in expired or was already used. Try again." : "Cloudroom could not verify your account. Start sign-in again.");
        }
        const reader = exchanged.body?.getReader();
        if (!reader) throw new Error("Empty handoff");
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            size += value.length;
            if (size > 16384) throw new Error("Invalid handoff");
            chunks.push(value);
          }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        const handoff = handoffSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        abort.signal.throwIfAborted();
        redeemed = true;
        reportSignIn(trace, "redeemed");
        // A GitHub login still waiting was started for the account signed in until now: another account ends it,
        // or its card would show the old account's code and the login would be saved there.
        const current = await cloudroom(this.deps).sandboxes.account().catch(() => null);
        abort.signal.throwIfAborted();
        if (current?.userId !== handoff.account.id) cancelGithubLogin();
        await cloudroom(this.deps).configure(handoff.connection ? { ...handoff.connection, projectId: input.projectId } : null, handoff.account, abort.signal, origin.origin, handoff.sandboxes?.token);
        abort.signal.throwIfAborted();
        linkInstall();
        reportSignIn(trace, "completed");
      } catch (error) {
        if (abort.signal.aborted) throw new ApiError(409, "cloudroom_signin_cancelled", "Sign-in was cancelled or replaced.");
        if (!pending.claimed) throw error;
        this.error = error instanceof ApiError ? error.message : "Sign-in could not complete. Start again from Cloudroom.";
        reportSignIn(trace, redeemed ? "save_failed" : "redeem_failed");
        reportSignInFailed(this.error);
        throw new ApiError(503, "cloudroom_signin_failed", this.error);
      } finally {
        if (pending.claimed && this.pending === pending) {
          clearTimeout(pending.timer);
          this.pending = null;
          server.close();
        }
      }
    };
    server.requestTimeout = 20_000;
    server.headersTimeout = 10_000;
    await new Promise<void>((resolve, reject) => {
      server.once("error", error => { reportSignIn(trace, "listen_failed"); reject(error); });
      server.listen(0, "127.0.0.1", resolve);
    });
    if (attempt !== this.attempt) { server.close(); throw new ApiError(409, "cloudroom_signin_cancelled", "Sign-in was cancelled or replaced."); }
    const address = server.address();
    if (!address || typeof address === "string") { server.close(); throw new Error("Sign-in callback unavailable"); }
    callback = `http://127.0.0.1:${address.port}/cloudroom/return`;
    const timer = setTimeout(() => { if (this.pending?.server === server) { this.cancel("expired"); this.error = "Sign-in expired. Try again."; reportSignInFailed(this.error); } }, pendingLoginTimeoutMs);
    timer.unref();
    const signInUrl = `${origin.origin}/desktop?${new URLSearchParams({ callback, state, challenge, ...(trace ? { trace } : {}), ...(input.provider ? { provider: input.provider } : {}) })}`;
    this.pending = { server, abort, timer, claimed: false, url: signInUrl, trace, finish };
    reportSignIn(trace, "listening");
    return { url: signInUrl };
  }
}
