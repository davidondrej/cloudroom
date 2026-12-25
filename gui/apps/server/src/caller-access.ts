import {
  BROWSER_AUTH_PATH,
  CALLER_PROOF_REQUIRED_CODE,
  CALLER_PROOF_REQUIRED_MESSAGE,
  CALLER_PROOF_STATUS_HEADER,
  CALLER_PROOF_TIMED_OUT_MESSAGE,
  CALLER_TOKEN_COOKIE,
  CALLER_TOKEN_HEADER,
  SERVER_CHALLENGE_HEADER,
  SERVER_PROOF_HEADER,
  type CallerAuthMode,
  type CallerPeer,
  type CallerProofIssuer,
} from "@cloudroom/config/caller-proof";
import { isLoopbackAddress } from "@cloudroom/config/loopback";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { networkInterfaces } from "node:os";
import { z } from "zod";
import { ApiError } from "./errors.js";

export { checkOpenWithoutCallerProof } from "@cloudroom/config/caller-proof";

const CALLER_TRUSTED_CONTEXT_KEY = "cloudroomCallerTrusted";
const CALLER_READ_TRUSTED_CONTEXT_KEY = "cloudroomCallerReadTrusted";
const CALLER_TOKEN_REJECTED_CONTEXT_KEY = "cloudroomCallerTokenRejected";

declare module "hono" {
  interface ContextVariableMap {
    [CALLER_TRUSTED_CONTEXT_KEY]: boolean | undefined;
    [CALLER_READ_TRUSTED_CONTEXT_KEY]: boolean | undefined;
    [CALLER_TOKEN_REJECTED_CONTEXT_KEY]: boolean | undefined;
  }
}

export const PLUGIN_WIRE_HTTP_PATH =
  /^\/api\/v1\/plugins\/[^/]+\/http(?:\/|$)/u;

const PREVIEW_READS = [
  /^\/api\/v1\/threads\/[^/]+\/worktree\/files\/.+$/u,
  /^\/api\/v1\/threads\/[^/]+\/thread-storage\/files\/.+$/u,
  /^\/api\/v1\/threads\/[^/]+\/files\/raw$/u,
];

export interface CallerTrustReader {
  get(
    key:
      | typeof CALLER_TRUSTED_CONTEXT_KEY
      | typeof CALLER_READ_TRUSTED_CONTEXT_KEY
      | typeof CALLER_TOKEN_REJECTED_CONTEXT_KEY,
  ): boolean | undefined;
}

function isRead(method: string): boolean {
  const verb = method.toUpperCase();
  return verb === "GET" || verb === "HEAD";
}

function isPreviewRead(method: string, path: string): boolean {
  return isRead(method) && PREVIEW_READS.some((pattern) => pattern.test(path));
}

export function captureCallerTrust(
  context: Context,
  issuer: CallerProofIssuer,
): void {
  // A plain browser cannot set the desktop app's header, so it may present the
  // same caller token as a cookie. The header stays first when both are sent.
  const token =
    context.req.header(CALLER_TOKEN_HEADER) ??
    getCookie(context, CALLER_TOKEN_COOKIE);
  const ignored =
    context.req.header("sec-fetch-site")?.toLowerCase() === "cross-site" &&
    !isPreviewRead(context.req.method, context.req.path);
  const trusted = !ignored && issuer.verify(token);
  // A read token opens only the open reads (checkOpenWithoutCallerProof).
  const readTrusted = trusted || (!ignored && issuer.verifyRead(token));
  context.set(CALLER_TRUSTED_CONTEXT_KEY, trusted);
  context.set(CALLER_READ_TRUSTED_CONTEXT_KEY, readTrusted);
  context.set(
    CALLER_TOKEN_REJECTED_CONTEXT_KEY,
    token !== undefined && !ignored && !readTrusted,
  );
}

export function callerProofStatus(context: CallerTrustReader): string {
  return context.get(CALLER_TOKEN_REJECTED_CONTEXT_KEY) === true
    ? "invalid"
    : "required";
}

interface IncomingSocketBindings {
  incoming?: { socket?: CallerPeer };
}

function incomingSocket(context: Pick<Context, "env">): CallerPeer | undefined {
  const env = context.env as
    | (IncomingSocketBindings & { server?: IncomingSocketBindings })
    | undefined;
  return (env?.server ?? env)?.incoming?.socket;
}

export function arrivedOverLoopback(context: Pick<Context, "env">): boolean {
  const localAddress = incomingSocket(context)?.localAddress;
  return localAddress === undefined || isLoopbackAddress(localAddress);
}

function plainAddress(address: string): string {
  return (address.toLowerCase().split("%")[0] ?? "").replace(
    /^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/u,
    "",
  );
}

// A caller on this computer that reached one of its other addresses, like
// the LAN address of a server bound to 0.0.0.0: its address is one of ours.
function fromThisComputer(remoteAddress: string | undefined): boolean {
  if (remoteAddress === undefined) return false;
  const caller = plainAddress(remoteAddress);
  return Object.values(networkInterfaces()).some(
    (entries) =>
      entries?.some((entry) => plainAddress(entry.address) === caller) ?? false,
  );
}

// The connection whose OS user an open read must match. Null for a request
// without a socket (in process) or one from another computer: binding beyond
// loopback is only for trusted networks (start-server.ts). A caller on this
// computer is checked whichever of its addresses it reached.
export function loopbackPeer(context: Pick<Context, "env">): CallerPeer | null {
  const socket = incomingSocket(context);
  if (socket === undefined) return null;
  return arrivedOverLoopback(context) || fromThisComputer(socket.remoteAddress)
    ? socket
    : null;
}

export function isTrustedCaller(context: CallerTrustReader): boolean {
  return context.get(CALLER_TRUSTED_CONTEXT_KEY) === true;
}

// Local mode trusts a caller only when the request crossed a loopback socket
// on both ends. Checking remoteAddress too keeps a localhost reverse proxy from
// turning into remote access. Requests without a socket are in-process calls,
// which cannot arrive from another machine.
export function isLocalTrustedCaller(
  context: Pick<Context, "env">,
  mode: CallerAuthMode,
): boolean {
  if (mode !== "local") return false;
  const socket = incomingSocket(context);
  if (socket === undefined) return true;
  return (
    socket.localAddress !== undefined &&
    isLoopbackAddress(socket.localAddress) &&
    socket.remoteAddress !== undefined &&
    isLoopbackAddress(socket.remoteAddress)
  );
}

/** A read token or a full one: enough for the open reads only. */
export function isReadTrustedCaller(context: CallerTrustReader): boolean {
  return context.get(CALLER_READ_TRUSTED_CONTEXT_KEY) === true;
}

// `busy`: an open read whose OS user check got no answer, so the caller is
// told to retry instead of being blamed on its sandbox (#2435).
export function callerProofRequiredResponse(
  context: CallerTrustReader,
  busy = false,
): Response {
  return new Response(
    JSON.stringify({
      code: CALLER_PROOF_REQUIRED_CODE,
      message: busy
        ? CALLER_PROOF_TIMED_OUT_MESSAGE
        : CALLER_PROOF_REQUIRED_MESSAGE,
    }),
    {
      headers: {
        "content-type": "application/json",
        [CALLER_PROOF_STATUS_HEADER]: callerProofStatus(context),
      },
      status: 401,
    },
  );
}

export function assertTrustedCaller(context: CallerTrustReader): void {
  if (!isTrustedCaller(context)) {
    throw new ApiError(
      401,
      CALLER_PROOF_REQUIRED_CODE,
      CALLER_PROOF_REQUIRED_MESSAGE,
    );
  }
}

const finishProofSchema = z
  .object({ claim: z.string().min(1).max(256) })
  .strict();

const finishReadProofSchema = z
  .object({ secret: z.string().min(1).max(256) })
  .strict();

export function registerCallerProofRoutes(
  app: Hono,
  issuer: CallerProofIssuer,
): void {
  app.post("/caller-proofs", (context) => context.json(issuer.start()));
  // Before `/caller-proofs/:id`, which would take `reads` for a proof ID.
  app.post("/caller-proofs/reads", (context) => {
    const started = issuer.startRead();
    if (started === null) {
      throw new ApiError(
        503,
        "caller_proof_unavailable",
        "Cloudroom could not write its read proof. Try again.",
      );
    }
    return context.json(started);
  });
  app.post("/caller-proofs/reads/:id", async (context) => {
    const body = finishReadProofSchema.safeParse(
      await context.req.json().catch(() => null),
    );
    const token = body.success
      ? issuer.finishRead(context.req.param("id"), body.data.secret)
      : null;
    if (token === null) {
      throw new ApiError(403, "caller_proof_failed", "Caller proof failed");
    }
    return context.json({ token });
  });
  app.post("/caller-proofs/:id", async (context) => {
    const body = finishProofSchema.safeParse(
      await context.req.json().catch(() => null),
    );
    const token = body.success
      ? await issuer.finish(context.req.param("id"), body.data.claim)
      : null;
    if (token === null) {
      throw new ApiError(403, "caller_proof_failed", "Caller proof failed");
    }
    return context.json({ token });
  });
}

// A one-time browser sign-in: redeem the proof the launcher printed, store the
// caller token in an HttpOnly cookie, and send the browser to the app. The
// cookie has no Secure flag because the npx app is served over loopback HTTP.
export function registerBrowserAuthRoute(
  app: Hono,
  issuer: CallerProofIssuer,
): void {
  app.get(BROWSER_AUTH_PATH, async (context) => {
    const id = context.req.query("id");
    const claim = context.req.query("claim");
    const token =
      id !== undefined && claim !== undefined
        ? await issuer.finish(id, claim)
        : null;
    if (token === null) return context.text("Caller proof failed", 403);
    setCookie(context, CALLER_TOKEN_COOKIE, token, {
      httpOnly: true,
      sameSite: "Strict",
      path: "/",
      maxAge: 24 * 60 * 60,
    });
    context.header("cache-control", "no-store");
    return context.redirect("/");
  });
}

/**
 * Answers the desktop app's server challenge on every reply, so the app knows
 * it talks to this user's Cloudroom and not another program on its port
 * (isServerProofValid). WebSocket handshakes copy it (node-websocket.ts).
 */
export function signServerProof(
  issuer: CallerProofIssuer,
): MiddlewareHandler {
  return async (context, next) => {
    await next();
    const proof = issuer.serverProof(
      context.req.header(SERVER_CHALLENGE_HEADER),
      incomingSocket(context),
    );
    if (proof === null) return;
    try {
      context.header(SERVER_PROOF_HEADER, proof);
    } catch {
      // A reply whose headers can't change goes out unsigned; the app drops it.
    }
  };
}
