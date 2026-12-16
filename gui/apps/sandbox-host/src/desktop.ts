// The app's sign-in: an email and password page stands in for the website's account login, then the app redeems a one-shot code
// for the account, the single-VM connection (owner only) and the sandbox token (gui/apps/server/src/services/cloudroom/account.ts).
import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import type { Host } from "./context.js";
import { HttpError, readText } from "./http.js";
import { escape, sendPage } from "./html.js";
import type { User } from "./users.js";

const CALLBACK = /^http:\/\/127\.0\.0\.1:\d{1,5}\/cloudroom\/return$/;
const HEX64 = /^[a-f0-9]{64}$/;
const MAX_FORM = 8 * 1024;
const WRONG_PASSWORD_DELAY_MS = 1_000;

type SignIn = { callback: string; state: string; challenge: string };

function signInFields(get: (name: string) => string | null): SignIn | null {
  const callback = get("callback") ?? "";
  const state = get("state") ?? "";
  const challenge = get("challenge") ?? "";
  if (!CALLBACK.test(callback) || !HEX64.test(state) || !HEX64.test(challenge))
    return null;
  return { callback, state, challenge };
}

function page(response: ServerResponse, status: number, body: string): void {
  sendPage(response, status, body, {
    title: "Sign in to Cloudroom",
    formAction: "'self' http://127.0.0.1:*",
  });
}

function form(signIn: SignIn, email: string, error?: string): string {
  const hidden = (name: keyof SignIn) =>
    `<input type="hidden" name="${name}" value="${escape(signIn[name])}">`;
  return `<h1>Sign in to Cloudroom</h1>
${error ? `<p class="error">${escape(error)}</p>` : ""}
<form method="post" action="/desktop">
${hidden("callback")}${hidden("state")}${hidden("challenge")}
<input type="email" name="email" value="${escape(email)}" autocomplete="username" placeholder="Email" ${email ? "" : "autofocus "}required>
<input type="password" name="password" autocomplete="current-password" placeholder="Password" ${email ? "autofocus " : ""}required>
<button type="submit">Sign in</button>
</form>`;
}

const invalid = (response: ServerResponse) =>
  page(
    response,
    400,
    "<h1>Sign-in link not valid</h1><p>Start again from the Cloudroom app.</p>",
  );

/** GET shows the password form; POST checks it and sends the browser back to the app with a one-shot code. */
export async function desktop(
  host: Host,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<void> {
  if (request.method === "GET") {
    const signIn = signInFields((name) => url.searchParams.get(name));
    if (!signIn) return invalid(response);
    return page(response, 200, form(signIn, ""));
  }
  if (request.method !== "POST") throw new HttpError(405, "Method not allowed");
  const fields = new URLSearchParams(await readText(request, MAX_FORM));
  const signIn = signInFields((name) => fields.get(name));
  if (!signIn) return invalid(response);
  const email = fields.get("email") ?? "";
  let user;
  try {
    user = await host.users.checkPassword(email, fields.get("password") ?? "");
  } catch (error) {
    if (error instanceof HttpError && error.status === 429) {
      return page(response, 429, form(signIn, email, error.message));
    }
    throw error;
  }
  if (!user) {
    await sleep(WRONG_PASSWORD_DELAY_MS);
    return page(response, 401, form(signIn, email, "Wrong email or password."));
  }
  const location = `${signIn.callback}?${new URLSearchParams({ code: host.codes.issue(signIn.challenge, user.id), state: signIn.state })}`;
  response.writeHead(302, {
    location,
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  response.end();
}

/** POST /api/desktop/redeem, unauthenticated: the code and PKCE verifier prove the browser sign-in. */
export function redeem(host: Host, input: Record<string, unknown>): unknown {
  const { code, verifier } = input;
  if (
    typeof code !== "string" ||
    typeof verifier !== "string" ||
    !HEX64.test(code) ||
    !HEX64.test(verifier)
  ) {
    throw new HttpError(400, "Invalid sign-in code.");
  }
  const redeemed = host.codes.redeem(code, verifier);
  const user = redeemed && host.users.byId(redeemed.userId);
  if (!user || user.disabled) {
    throw new HttpError(401, "Sign-in expired or was already used.");
  }
  // Only the owner gets the single VM.
  const vm = user.role === "owner" ? host.config.vm : undefined;
  return {
    account: { id: user.id, email: user.email },
    // Only the fields the app's strict handoff schema allows.
    ...(vm
      ? {
          connection: {
            url: vm.url,
            token: vm.token,
            ...(vm.gateToken ? { gateToken: vm.gateToken } : {}),
          },
        }
      : {}),
    sandboxes: { token: user.sandboxToken },
  };
}

export async function signOut(host: Host, user: User): Promise<unknown> {
  await host.users.rotateToken(user);
  return { ok: true };
}
