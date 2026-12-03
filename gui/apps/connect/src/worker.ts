import { MAX_SHARE_NAMES, isShareName } from "@cloudroom/domain/share-name";
import { serveWithCache } from "./cache.js";
import { OFFLINE_HEADER, messagePage, offlinePage, phoneSignInPage, reconnectingPage } from "./pages.js";
import {
  GATE_AUTH_HEADER,
  GATE_MACHINE_ID_HEADER,
  LEGACY_GATE_AUTH_HEADER,
  LEGACY_GATE_MACHINE_ID_HEADER,
  LEGACY_MACHINE_CREDENTIAL_HEADER,
  LEGACY_TUNNEL_SESSION_HEADER,
  LEGACY_TUNNEL_TARGET_HEADER,
  MACHINE_CREDENTIAL_HEADER,
  PHONE_COUNTRY_HEADER,
  PHONE_SESSION_HEADER,
  PHONE_USER_HEADER,
  RELAY_SIGNAL_HEADER,
  SESSION_COOKIE,
  SESSION_REVOKED_HEADER,
  TUNNEL_MACHINE_HEADER,
  TUNNEL_SESSION_HEADER,
  TUNNEL_TARGET_HEADER,
  TUNNEL_VPS_HEADER,
} from "./protocol-headers.js";
import {
  DESKTOP_SESSION_TTL_MS,
  MACS_PER_ACCOUNT,
  SESSION_TTL_MS,
  accountHandles,
  accountServers,
  cloudServer,
  beginRetireMac,
  beginRevokeAllSessions,
  beginRevokeMacSessions,
  beginRevokeSession,
  claimShareName,
  sessionByToken,
  completeRevokeSessions,
  createAppCode,
  createMacSession,
  createMachine,
  createPhoneSession,
  createShareCode,
  deleteAccountServers,
  deleteMachine,
  deleteRetiredVps,
  deleteServerByCredential,
  deviceLabelFromUserAgent,
  endSession,
  finishRetireMac,
  hasPhone,
  dropAppCode,
  redeemAppCode,
  liveSessions,
  listSessions,
  machineByCredential,
  markSessionSeenByHash,
  newHandle,
  phoneUser,
  pickServer,
  redeemShareCode,
  registerServer,
  registerVps,
  retireAccountMacs,
  retireAccountServers,
  retireKey,
  retireStaleMacs,
  retireVps,
  serverByCredential,
  serverByHandle,
  serverById,
  sessionLookup,
  sessionWithServerLookup,
  setServerName,
  shareByName,
  sha256Hex,
  tunnelKey,
  type Server,
  type Session,
} from "./store.js";
import { LEGACY_TUNNEL_OFFLINE_HEADER, TUNNEL_ERROR_HEADER, TUNNEL_OFFLINE_HEADER, TunnelDO, type Env } from "./tunnel-do.js";
import { RelayTimeout, timedDb, withTimeout } from "./timeout.js";

export { TunnelDO };

const PORT = /^[1-9][0-9]{0,4}$/;
const CLOUD_PATH = /^\/__cloud\/([a-z0-9_/-]{1,200})$/;
const TOKEN = /^[a-f0-9]{64}$/;
const HANDLE = /^[a-z0-9]{1,63}$/;
const PUBLIC_APP_FILES =
  /^\/(?:manifest[\w-]*\.webmanifest|apple-touch-icon[\w-]*\.png|icon-[\w-]+\.png|favicon[\w.-]*)$/;
/** What a new remote host downloads before it has a credential, and its type. The Mac checks the one-time enrollment itself. */
const INSTALL_FILES = new Map([
  ["/install.sh", "text/x-shellscript; charset=utf-8"],
  ["/install/version", "application/json"],
  ["/install/room-runtime.tgz", "application/gzip"],
  ["/install/bb-app.tgz", "application/gzip"],
]);
/** The only Mac headers a download keeps, so no Mac can answer it with a web page or a cookie for cloudroom.run. */
const INSTALL_HEADERS = new Set(["cache-control", "content-encoding", "content-length", "etag", "vary", "x-room-artifact-sha256", "x-bb-artifact-sha256"]);
const MACHINE_ALLOWED_CONNECT_RPCS = new Set(["status", "listShares", "expose", "unexpose"]);
const MACHINE_ALLOWED_CLI_PLUGINS = new Set(["connect"]);
const MACHINE_ALLOWED_INTERNAL_GET = new Set(["/internal/ws", "/internal/session/project-attachment-content"]);
const MACHINE_ALLOWED_INTERNAL_POST = new Set([
  "/internal/hosts/enroll",
  "/internal/session/open",
  "/internal/session/events",
  "/internal/session/tool-call",
  "/internal/session/interactive-request",
  "/internal/session/interactive-request/interrupt",
  "/internal/session/thread-memory-limit",
]);
const MACHINE_ALLOWED_API_GET = new Set([
  "/api/v1/system/config",
  "/api/v1/system/version",
  "/api/v1/system/attention",
  "/api/v1/system/providers",
  "/api/v1/system/execution-options",
  "/api/v1/hosts",
  "/api/v1/projects",
  "/api/v1/environments",
  "/api/v1/plugins",
  "/api/v1/plugins/contributions",
  "/api/v1/threads",
  "/api/v1/threads/by-request-id",
  "/api/v1/threads/count",
  "/api/v1/threads/running",
  "/api/v1/threads/search",
]);
const MACHINE_ALLOWED_THREAD_GET_SUFFIXES = new Set([
  "child-summary",
  "default-execution-options",
  "timeline",
  "timeline/turn-summary-details",
  "context",
  "conversation-outline",
  "output",
  "events",
  "events/wait",
  "queued-messages",
  "interactions",
  "plugin-metadata",
]);
const MACHINE_ALLOWED_THREAD_POST_SUFFIXES = new Set([
  "send",
  "stop",
  "retry",
  "compact",
  "context/clear",
  "plan/cancel",
  "goal",
  "goal/clear",
  "queued-messages",
  "archive-all",
  "unarchive",
  "read",
  "unread",
]);
/** Phones never run Mac-to-Mac host setup jobs; only the desktop app's Mac-to-Mac session calls them. */
const PHONE_REFUSED_CONNECT_RPCS = new Set(["runSetupJob", "setupJobStatus"]);
const SESSION_ID = /^[a-f0-9-]{16,64}$/;
// The phone sign-in this browser holds, so the next sign-in from the website can end it. Its own token, not its id:
// only the browser that holds a sign-in can end it. Read by `/__signin` only, and never sent on to a Mac.
const PREVIOUS_COOKIE = "__Host-cloudroom-previous";
const APP_HANDLE = "app";
const LOGIN_TOKEN = /^[\w-]+\.[\w-]+\.[\w-]+$/;
/** The native app's PKCE challenge and verifier (phone roadmap Phase 5): 32 random bytes and their SHA-256, as hex. */
const PKCE = /^[a-f0-9]{64}$/;
/** Where the native app's sign-in ends: the system browser sheet closes on this scheme, and so does the app's WebView. */
/** The iOS app's marker on its sign-in load (`/__app-signin`): a header no browser form can send. */
const APP_HEADER = "x-cloudroom-app";
const appReturn = (params: Record<string, string>) => `cloudroom://signin?${new URLSearchParams(params)}`;
const MAC_HEADER = "x-cloudroom-mac";
const EDGE_FALLBACK_HEADER = "x-cloudroom-edge-fallback";
const PHONE_SESSION_ID_HEADER = "x-cloudroom-phone-session-id";
const EDGE_STATIC_PATHS = /^\/(?:assets\/.+|edge-plugins\/.+|edge-plugins\.json|sw\.js|app-files\.json|gitlab\.svg)$/;
const EDGE_HASHED_ASSET = /^\/assets\/[^/]+$/;
const EDGE_ONLY_PATHS = /^\/(?:edge-plugins\/.+|edge-plugins\.json)$/;
const EDGE_PLUGIN_ASSET = /^\/api\/v1\/plugins\/(automations|director|secrets|gpu|push-notifications|streamer-mode)\/assets\/(app\.js|app\.css)$/;
// Non-secret browser marker for the offline snippet library. It grants no server access.
const OFFLINE_COOKIE = "__Host-cloudroom-offline-session";
const NEXT_COOKIE = "__Host-cloudroom-next";
/** Set when the phone signs itself out: its next visit to /m asks before signing in again. */
const SIGNED_OUT_COOKIE = "__Host-cloudroom-signed-out";
/** The Mac a phone picked, kept while the relay shows it another Mac because that one is offline. */
const HOME_COOKIE = "__Host-cloudroom-home";

interface Visitor {
  handle: string;
  target: string | null;
}

function text(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  return body !== null && typeof body === "object" ? (body as Record<string, unknown>) : {};
}

function computerName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 64) || null;
}

/** The relay object answers within 30 s (its own deadline for a silent Mac). Past that it's stuck. */
const MAC_CALL_TIMEOUT_MS = 40_000;
/** A request with no answer by now is logged once as `relay_stuck`, with the step it is waiting on. */
const STUCK_LOG_MS = 10_000;

/** The step a request is on: "start", "server lookup", "session lookup", or "mac" (waiting for the Mac's answer). */
interface Trace {
  stage: string;
}
const ONLINE_CHECK_TIMEOUT_MS = 3_000;

/** Calls a Mac's relay object. A stuck call gets an error the app retries, never a hang. */
function callMac(stub: DurableObjectStub, request: Request): Promise<Response> {
  const call = stub.fetch(request);
  return withTimeout(call, MAC_CALL_TIMEOUT_MS, "relay object").catch((error: unknown) => {
    if (!(error instanceof RelayTimeout)) throw error;
    void call.then((late) => late.body?.cancel().catch(() => {}), () => {});
    return new Response("cloudroom: the relay did not answer\n", {
      status: 504,
      headers: { "content-type": "text/plain; charset=utf-8", [TUNNEL_ERROR_HEADER]: "1" },
    });
  });
}

type MacStatus = "online" | "holding" | "offline" | "unknown";

/** Asks the Mac's tunnel object whether it is online, in its brief reconnect hold, or offline. */
async function macStatus(env: Env, handle: string): Promise<MacStatus> {
  const stub = env.TUNNEL_DO.get(env.TUNNEL_DO.idFromName(handle));
  const status = await withTimeout(
    stub
      .fetch(new Request(`https://${handle}.${env.BASE_DOMAIN}/__control/status`))
      .then((response) => response.json() as Promise<{ online?: unknown; holding?: unknown }>),
    ONLINE_CHECK_TIMEOUT_MS,
    "online check",
  ).catch(() => null);
  if (status === null) return "unknown";
  if (status.online === true) return "online";
  return status.holding === true ? "holding" : "offline";
}

/** Asks the Mac's tunnel object, so it's right the moment a Mac sleeps or wakes. A slow answer counts as offline. */
async function isOnline(env: Env, handle: string): Promise<boolean> {
  return (await macStatus(env, handle)) === "online";
}

/** Your Macs, for switching between them (signed in to the same Cloudroom account). Also saves the caller's name. */
async function computers(request: Request, env: Env, self: Server): Promise<Response> {
  const name = computerName((await readJson(request)).name);
  if (name !== null && name !== self.name) await setServerName(env.DB, self.id, name).catch(() => {});
  const servers = await accountServers(env.DB, self.userId);
  return json({
    selfHandle: self.handle,
    computers: await Promise.all(
      servers.map(async (server) => ({
        handle: server.handle,
        name: (server.id === self.id ? name : null) ?? server.name ?? "Mac",
        live: server.id === self.id || (await isOnline(env, server.handle)),
        url: `https://${server.handle}.${env.BASE_DOMAIN}`,
      })),
    ),
  });
}

function notifySessionConnected(
  env: Env,
  ctx: ExecutionContext,
  handle: string,
  info: { label: string; kind: "phone" | "mac"; at: number },
): void {
  ctx.waitUntil(
    env.TUNNEL_DO.get(env.TUNNEL_DO.idFromName(handle))
      .fetch(
        new Request(`https://${handle}.${env.BASE_DOMAIN}/__control/session-connected`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(info),
        }),
      )
      .then((response) => response.body?.cancel(), () => {}),
  );
}

/** Signs the caller in to another Mac on the same account. The desktop app installs the cookie and opens the Mac. */
async function openComputer(request: Request, env: Env, ctx: ExecutionContext, self: Server): Promise<Response> {
  const handle = (await readJson(request)).handle;
  const target = typeof handle === "string" && HANDLE.test(handle) ? await serverByHandle(env.DB, handle, true) : null;
  // Only Macs: a remote host's or VPS's address serves no app, so a sign-in there would only add a row.
  if (!target || target.userId !== self.userId || target.id === self.id || target.ownerServerId !== null || target.vps || target.cloud) {
    return json({ error: "That Mac is not on your account." }, 404);
  }
  if (!(await isOnline(env, target.handle))) return json({ error: "That Mac is offline.", offline: true }, 409);
  const origin = `https://${target.handle}.${env.BASE_DOMAIN}`;
  const expiresAt = Date.now() + DESKTOP_SESSION_TTL_MS;
  const label = self.name ?? "Mac";
  const created = await createMacSession(env.DB, target.id, self, label);
  if (created === null) return json({ error: "Unknown Mac." }, 401);
  if (created === "off")
    return json({ error: "That Mac is offline.", offline: true }, 409);
  if (!created.replaced) {
    notifySessionConnected(env, ctx, target.handle, { label, kind: "mac", at: Date.now() });
  }
  return json({ url: origin, cookie: { name: SESSION_COOKIE, value: created.token, expiresAt } });
}

function redirect(location: string, ...setCookies: string[]): Response {
  const headers = new Headers({ location, "cache-control": "no-store" });
  for (const cookie of setCookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function wantsHtml(request: Request): boolean {
  return (request.headers.get("accept") ?? "").includes("text/html");
}

function bearer(request: Request): string {
  const auth = request.headers.get("authorization") ?? "";
  return auth.startsWith("Bearer ") ? auth.slice(7) : "";
}

export function parseVisitorHost(host: string, baseDomain: string): Visitor | null {
  const suffix = `.${baseDomain}`;
  if (!host.endsWith(suffix)) return null;
  const [handle, target, extra] = host.slice(0, -suffix.length).split("--");
  if (!handle || !HANDLE.test(handle) || extra !== undefined) return null;
  if (target === undefined) return { handle, target: null };
  return PORT.test(target) && Number(target) <= 65535 ? { handle, target } : null;
}

/**
 * A request's cookies, as the browser sent them. Only ASCII spaces and tabs are trimmed, as browsers trim cookie names
 * (RFC 6265). Never `trim()`: it also strips Unicode spaces, so a page on another cloudroom.run address could set
 * `\u2000__Host-cloudroom` for the whole domain, and the relay would read it as this host's own `__Host-` cookie.
 * A part with no "=", or with "=" first, has no name and matches no cookie.
 */
function cookieParts(header: string | null): { name: string; value: string; part: string }[] {
  // One pass from each end. A regex like /[ \t]+$/ rescans long runs of inner spaces: seconds of CPU on a 128 KB header.
  const trimmed = (text: string) => {
    let start = 0;
    let end = text.length;
    while (start < end && (text[start] === " " || text[start] === "\t")) start++;
    while (end > start && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
    return text.slice(start, end);
  };
  return (header ?? "").split(";").map(trimmed).filter(Boolean).map((part) => {
    const index = part.indexOf("=");
    return index === -1
      ? { name: "", value: part, part }
      : { name: trimmed(part.slice(0, index)), value: trimmed(part.slice(index + 1)), part };
  });
}

/** This host's cookie `name`. Relay cookies are `__Host-` cookies, which a browser keeps once per host: a second copy was
 *  planted (a browser bug), so neither counts. */
export function readCookie(header: string | null, name: string): string | null {
  const found = cookieParts(header).filter((cookie) => cookie.name === name);
  return found.length === 1 ? found[0]!.value : null;
}

export function requestForTunnelDo(
  request: Request,
  target: string | null,
  machineId: string | null = null,
): Request {
  const headers = new Headers(request.headers);
  for (const name of [
    TUNNEL_TARGET_HEADER,
    LEGACY_TUNNEL_TARGET_HEADER,
    TUNNEL_SESSION_HEADER,
    LEGACY_TUNNEL_SESSION_HEADER,
    TUNNEL_MACHINE_HEADER,
    MACHINE_CREDENTIAL_HEADER,
    LEGACY_MACHINE_CREDENTIAL_HEADER,
    GATE_AUTH_HEADER,
    LEGACY_GATE_AUTH_HEADER,
    GATE_MACHINE_ID_HEADER,
    LEGACY_GATE_MACHINE_ID_HEADER,
    TUNNEL_VPS_HEADER,
    RELAY_SIGNAL_HEADER,
  ]) {
    headers.delete(name);
  }
  // The relay's own cookies (`__Host-cloudroom` and `__Host-cloudroom-*`) stay here. The Mac and its port shares get the
  // others unchanged, but only plain ASCII ones, as RFC 6265 defines cookies: the Mac's HTTP client refuses characters
  // past U+00FF and would fail the request, and a look-alike name must not reach an app that trims it.
  const cookie = cookieParts(headers.get("cookie"))
    .filter(({ name, part }) => name !== SESSION_COOKIE && !name.startsWith(`${SESSION_COOKIE}-`) && /^[\t\x20-\x7e]*$/.test(part))
    .map(({ part }) => part)
    .join("; ");
  if (cookie) headers.set("cookie", cookie);
  else headers.delete("cookie");
  if (target !== null) headers.set(TUNNEL_TARGET_HEADER, target);
  const upgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket";
  if (machineId !== null) {
    headers.set(GATE_AUTH_HEADER, "machine");
    headers.set(LEGACY_GATE_AUTH_HEADER, "machine");
    headers.set(GATE_MACHINE_ID_HEADER, machineId);
    headers.set(LEGACY_GATE_MACHINE_ID_HEADER, machineId);
    if (upgrade) headers.set(TUNNEL_MACHINE_HEADER, machineId);
    return new Request(request, { headers });
  }
  const token = readCookie(request.headers.get("cookie"), SESSION_COOKIE);
  // HTTP too, so revoking a sign-in can end its open streams. The tunnel never passes it on to the Mac.
  if (token) headers.set(TUNNEL_SESSION_HEADER, token);
  headers.set(GATE_AUTH_HEADER, "session");
  headers.set(LEGACY_GATE_AUTH_HEADER, "session");
  return new Request(request, { headers });
}

function decodedPath(pathname: string): string | null {
  try {
    return decodeURI(pathname);
  } catch {
    return null;
  }
}

/** Decodes and normalizes a machine-authenticated path, failing closed on trailing slashes, encoded slashes, dot segments, or double slashes. */
function canonicalMachinePath(rawPathname: string): string | null {
  if (
    !rawPathname.startsWith("/") ||
    (rawPathname.length > 1 && rawPathname.endsWith("/")) ||
    /\\|\0|%2f|%5c|%00/iu.test(rawPathname)
  ) {
    return null;
  }
  if (rawPathname === "/") return "/";
  const decodedSegments: string[] = [];
  for (const segment of rawPathname.slice(1).split("/")) {
    if (segment === "") return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded === "" || decoded === "." || decoded === ".." || /[/\\\0]/u.test(decoded)) return null;
    decodedSegments.push(decoded);
  }
  return `/${decodedSegments.join("/")}`;
}

/** Fail-closed allowlist of daemon and remote-thread routes a Connect machine credential may reach. */
function isMachineAllowedRoute(rawMethod: string, rawPathname: string): boolean {
  const path = canonicalMachinePath(rawPathname);
  if (path === null) return false;
  const method = rawMethod.toUpperCase();

  if (path.startsWith("/internal/")) {
    if (method === "GET") {
      return (
        MACHINE_ALLOWED_INTERNAL_GET.has(path) ||
        /^\/internal\/skills\/tree\/[^/]+$/u.test(path) ||
        /^\/internal\/plugins\/[^/]+\/host\/[^/]+$/u.test(path) ||
        /^\/internal\/provider-bridges\/[^/]+$/u.test(path)
      );
    }
    return method === "POST" && MACHINE_ALLOWED_INTERNAL_POST.has(path);
  }

  if (!path.startsWith("/api/v1/")) return false;

  if (method === "GET") {
    if (
      MACHINE_ALLOWED_API_GET.has(path) ||
      /^\/api\/v1\/(?:hosts|projects|environments|threads)\/[^/]+$/u.test(path) ||
      /^\/api\/v1\/projects\/[^/]+\/default-execution-options$/u.test(path) ||
      /^\/api\/v1\/threads\/[^/]+\/interactions\/[^/]+$/u.test(path)
    ) {
      return true;
    }
    const threadSub = /^\/api\/v1\/threads\/[^/]+\/(.+)$/u.exec(path)?.[1];
    return threadSub !== undefined && MACHINE_ALLOWED_THREAD_GET_SUFFIXES.has(threadSub);
  }

  if (method === "POST") {
    if (
      path === "/api/v1/threads" ||
      path === "/api/v1/threads/fork" ||
      path === "/api/v1/threads/resolve-mentions" ||
      /^\/api\/v1\/projects\/[^/]+\/attachments$/u.test(path)
    ) {
      return true;
    }
    const pluginRpc = /^\/api\/v1\/plugins\/([^/]+)\/rpc\/([^/]+)$/u.exec(path);
    if (pluginRpc) {
      const [, pluginId, rpcMethod] = pluginRpc;
      if (pluginId === "connect") return MACHINE_ALLOWED_CONNECT_RPCS.has(rpcMethod!);
      return false;
    }
    const pluginCli = /^\/api\/v1\/plugins\/([^/]+)\/cli$/u.exec(path)?.[1];
    if (pluginCli !== undefined) return MACHINE_ALLOWED_CLI_PLUGINS.has(pluginCli);
    if (
      /^\/api\/v1\/threads\/[^/]+\/queued-messages\/[^/]+\/send$/u.test(path) ||
      /^\/api\/v1\/threads\/[^/]+\/interactions\/[^/]+\/(?:respond|resolve|cancel)$/u.test(path)
    ) {
      return true;
    }
    const threadSub = /^\/api\/v1\/threads\/[^/]+\/(.+)$/u.exec(path)?.[1];
    return threadSub !== undefined && MACHINE_ALLOWED_THREAD_POST_SUFFIXES.has(threadSub);
  }

  if (method === "PATCH") {
    return (
      /^\/api\/v1\/threads\/[^/]+$/u.test(path) ||
      /^\/api\/v1\/threads\/[^/]+\/plugin-metadata$/u.test(path) ||
      /^\/api\/v1\/threads\/[^/]+\/queued-messages\/[^/]+(?:\/order)?$/u.test(path)
    );
  }

  if (method === "DELETE") {
    return /^\/api\/v1\/threads\/[^/]+\/queued-messages\/[^/]+$/u.test(path);
  }

  return false;
}

/** Phones never set up another Mac to run threads; only the desktop app's Mac-to-Mac session does. */
function isPhoneRefused(method: string, pathname: string): boolean {
  if (method !== "POST") return false;
  const path = decodedPath(pathname);
  if (path === null) return true;
  const rpc = /^\/api\/v1\/plugins\/connect\/rpc\/([^/]+)\/?$/u.exec(path)?.[1];
  return rpc !== undefined && PHONE_REFUSED_CONNECT_RPCS.has(rpc);
}

function withRevokedSession(response: Response): Response {
  const marked = new Response(response.body, response);
  marked.headers.set(SESSION_REVOKED_HEADER, "1");
  marked.headers.append("set-cookie", clearSessionCookie());
  // Signed out from elsewhere: /m then asks before it signs in again, rather than using the website login by itself.
  marked.headers.append("set-cookie", `${SIGNED_OUT_COOKIE}=1; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${30 * 86_400}`);
  return marked;
}

export function returnUrl(origin: string, value: string | null): string {
  try {
    const href = new URL(value ?? "/", origin).href;
    if (href.startsWith(`${origin}/`)) return href;
  } catch {}
  return `${origin}/`;
}

const clearOfflineCookie = () => `${OFFLINE_COOKIE}=; Path=/; Secure; SameSite=Strict; Max-Age=0`;
const clearSessionCookie = () => `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`;

function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_MS / 1000}`;
}

function homeCookie(handle: string | null): string {
  return `${HOME_COOKIE}=${handle ?? ""}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${handle === null ? 0 : SESSION_TTL_MS / 1000}`;
}

/** Whose sign-in the website says `authorization` is: the account, 401 or 403 when it refuses it, null when unsure. */
async function websiteUser(env: Env, path: string, authorization: string): Promise<string | 401 | 403 | null> {
  const verified = await fetch(`${new URL(env.WEBSITE_URL).origin}${path}`, {
    method: "POST",
    headers: { authorization },
    redirect: "manual",
    // A website that doesn't answer is "try again", never a hang: the app's sign-in sheet waits on this.
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  if (verified?.status === 401) return 401;
  if (verified?.status === 403) return 403;
  const userId = verified?.ok
    ? ((await verified.json().catch(() => null)) as { userId?: unknown } | null)?.userId
    : undefined;
  return typeof userId === "string" && userId ? userId : null;
}

async function register(request: Request, env: Env): Promise<Response> {
  const authorization = request.headers.get("authorization") ?? "";
  if (!/^Basic [A-Za-z0-9+/=]{1,2048}$/.test(authorization)) {
    return json({ error: "Sign in to Cloudroom first." }, 401);
  }
  const body = (await request.json().catch(() => null)) as { installId?: unknown } | null;
  const installId = body?.installId;
  if (typeof installId !== "string" || !/^[a-f0-9]{32}$/.test(installId)) {
    return json({ error: "Invalid install ID." }, 400);
  }
  const userId = await websiteUser(env, "/api/desktop/connect", authorization);
  if (userId === 401 || userId === 403) return json({ error: "Cloudroom rejected this Mac's sign-in." }, 401);
  if (userId === null) return json({ error: "Cloudroom could not verify this Mac. Try again soon." }, 503);
  // Another account's row for this install, or this one's unfinished sign-out, ends first (#5633). Its retry finds it again.
  for (const stale of await retireStaleMacs(env.DB, userId, installId)) {
    if (!(await endMacAccess(env, stale)))
      return json(
        {
          error: "Could not close this Mac's old connections. Try again soon.",
        },
        503,
      );
    await finishRetireMac(env.DB, stale);
  }
  const registered = await registerServer(env.DB, userId, installId);
  if (!registered) {
    return json({ error: `This account has the most Macs Cloudroom allows (${MACS_PER_ACCOUNT}). Contact support to remove old ones.` }, 409);
  }
  // A sign-in revoked while this ran (password reset, #1920) must not leave a working key, so it is checked again.
  const again = await websiteUser(env, "/api/desktop/connect", authorization);
  if (again !== userId) {
    await retireKey(env.DB, registered.credential);
    return again === 401 || again === 403 ? json({ error: "Cloudroom rejected this Mac's sign-in." }, 401) : json({ error: "Cloudroom could not verify this Mac. Try again soon." }, 503);
  }
  const { handle, credential } = registered;
  return json({ handle, credential, serverUrl: `https://${handle}.${env.BASE_DOMAIN}` });
}

/**
 * The relay vouches for the phone's account to the website, which then needn't call back on reads (ADR
 * 20261119-190100): `<user>.<expiry ms>.<Ed25519 signature, base64url>`, good for a minute. It covers the session
 * token's hash, the method and the website path, so it proves only this request. The relay signs with a private key
 * only it holds (`PHONE_PROOF_KEY`); the website checks with the public one, so it can't make a proof. The relay
 * checked the session just before. Off without the key.
 */
let proofKey: { source: string; key: CryptoKey } | null = null;
async function vouch(env: Env, userId: string, token: string, method: string, path: string): Promise<string | null> {
  const source = env.PHONE_PROOF_KEY?.trim();
  if (!source) return null;
  // A malformed key gives no proof, so the website checks the session with the relay as before, instead of a 500.
  try {
    if (proofKey?.source !== source) {
      const der = Uint8Array.from(atob(source), (char) => char.charCodeAt(0));
      proofKey = { source, key: await crypto.subtle.importKey("pkcs8", der, { name: "Ed25519" }, false, ["sign"]) };
    }
    const expires = Date.now() + 60_000;
    const message = `phone-user:${userId}:${expires}:${await sha256Hex(token)}:${method}:${path}`;
    const signature = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, proofKey.key, new TextEncoder().encode(message)));
    const base64url = btoa(String.fromCharCode(...signature)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return `${userId}.${expires}.${base64url}`;
  } catch {
    return null;
  }
}

async function cloud(request: Request, path: string, url: URL, env: Env, token: string, userId: string): Promise<Response> {
  const headers = new Headers({ [PHONE_SESSION_HEADER]: token, [PHONE_COUNTRY_HEADER]: String(request.cf?.country ?? "") });
  const vouched = await vouch(env, userId, token, request.method, `/api/connect/cloud/${path}`);
  if (vouched) headers.set(PHONE_USER_HEADER, vouched);
  for (const name of ["accept", "content-type"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  if (hasBody && request.headers.get("origin") !== url.origin) return json({ error: "Wrong origin." }, 403);
  const response = await fetch(new URL(`/api/connect/cloud/${path}${url.search}`, env.WEBSITE_URL), {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    redirect: "manual",
  }).catch(() => null);
  return response ?? json({ error: "Cloudroom is unreachable. Try again." }, 502);
}

/** Adds a remote host that runs threads for this Mac. Its daemon sends the credential to reach the Mac. */
async function addMachine(request: Request, env: Env, owner: Server): Promise<Response> {
  const machine = await createMachine(env.DB, owner, computerName((await readJson(request)).name));
  if (machine.kind === "retired") return json({ error: "Unknown Mac." }, 401);
  if (machine.kind === "limit") return json({ error: "machine_limit" }, 409);
  return json({
    machineId: machine.id,
    credential: machine.credential,
    serverUrl: serverOrigin(owner, null, env),
  });
}

async function removeMachine(request: Request, env: Env, owner: Server): Promise<Response> {
  const machineId = (await readJson(request)).machineId;
  if (typeof machineId !== "string" || !machineId) return json({ error: "Missing machineId." }, 400);
  const handle = await deleteMachine(env.DB, owner.id, machineId);
  if (handle !== null) {
    const stub = env.TUNNEL_DO.get(env.TUNNEL_DO.idFromName(handle));
    await stub.fetch(new Request(`https://${handle}.${env.BASE_DOMAIN}/__control/close`)).catch(() => {});
  }
  return json({ ok: true });
}

/** A user's VPS gets its address once the website confirms its token (ADR 0319). The website saves the handle first,
 *  on the VPS that token belongs to: an account may have several. */
async function vpsRegister(request: Request, env: Env): Promise<Response> {
  const token = bearer(request);
  if (!/^[a-f0-9]{64}$/.test(token)) return json({ error: "Unknown VPS." }, 401);
  const name = computerName((await readJson(request)).name);
  const handle = newHandle();
  const verify = async (confirm = false): Promise<string | 401 | null> => {
    const verified = await fetch(`${new URL(env.WEBSITE_URL).origin}/api/connect/vps`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(confirm ? { handle, verify: true } : { handle }),
      redirect: "manual",
    }).catch(() => null);
    if (verified?.status === 401) return 401;
    const userId = verified?.ok
      ? ((await verified.json().catch(() => null)) as { userId?: unknown } | null)?.userId
      : undefined;
    return typeof userId === "string" && userId ? userId : null;
  };
  const userId = await verify();
  if (userId === 401) return json({ error: "Unknown VPS." }, 401);
  if (userId === null) {
    return json({ error: "Cloudroom could not verify this VPS. Try again soon." }, 503);
  }
  const installId = `vps:${await sha256Hex(token)}`;
  const cleanup = await retireVpsTunnels(env, userId, installId);
  if (cleanup instanceof Response) return cleanup;
  const credential = await registerVps(env.DB, userId, installId, handle, name);
  if (credential === null) return json({ error: "Another VPS registration is in progress. Try again." }, 503);
  // A disconnect or re-pair while this ran (#2754) must not leave a live relay row, so it is checked again.
  const again = await verify(true);
  if (again !== userId) {
    await deleteServerByCredential(env.DB, credential);
    return again === 401
      ? json({ error: "Unknown VPS." }, 401)
      : json({ error: "Cloudroom could not verify this VPS. Try again soon." }, 503);
  }
  return json({ handle, credential, baseDomain: env.BASE_DOMAIN });
}

/** Keep retired rows until every close succeeds so a retry can still find the old tunnels. */
async function retireVpsTunnels(env: Env, userId: string, installId?: string): Promise<{ revoked: boolean } | Response> {
  const retired = await retireVps(env.DB, userId, installId);
  if (retired.length > 0) {
    const closed = await controlAll(env, retired.map((row) => row.handle), "close");
    if (!closed) return json({ error: "Could not close VPS tunnel. Try again." }, 503);
    await deleteRetiredVps(env.DB, userId, retired);
  }
  return { revoked: retired.length > 0 };
}

/** The website disconnected an account's VPS (#2754). Macs, remote hosts, and phone sessions keep working. */
export async function vpsRevoke(request: Request, env: Env): Promise<Response> {
  const verified = await websiteCall(request, env);
  if (verified instanceof Response) return verified;
  const cleanup = await retireVpsTunnels(env, verified.userId);
  return cleanup instanceof Response ? cleanup : json(cleanup);
}

/** A VPS's ports are its sandboxes' Cores and its service's API, which check their own tokens (ADR 0319). The relay
 *  only carries the bytes: no phone session, cookie, or cache, since cached responses would skip those tokens. */
function vpsForward(request: Request, env: Env, server: Server, target: string): Promise<Response> {
  const headers = new Headers(request.headers);
  for (const name of [TUNNEL_SESSION_HEADER, LEGACY_TUNNEL_SESSION_HEADER, TUNNEL_MACHINE_HEADER, MACHINE_CREDENTIAL_HEADER, LEGACY_MACHINE_CREDENTIAL_HEADER, GATE_AUTH_HEADER, LEGACY_GATE_AUTH_HEADER, GATE_MACHINE_ID_HEADER, LEGACY_GATE_MACHINE_ID_HEADER, RELAY_SIGNAL_HEADER, "cookie"]) {
    headers.delete(name);
  }
  headers.set(TUNNEL_TARGET_HEADER, target);
  headers.set(TUNNEL_VPS_HEADER, "1");
  return env.TUNNEL_DO.get(env.TUNNEL_DO.idFromName(server.handle)).fetch(new Request(request, { headers }));
}

/** A remote host's daemon asks for its own address, which carries the ports it shares. */
async function machineLabel(request: Request, env: Env): Promise<Response> {
  const machine = await machineByCredential(
    env.DB,
    request.headers.get(MACHINE_CREDENTIAL_HEADER) ??
      request.headers.get(LEGACY_MACHINE_CREDENTIAL_HEADER) ??
      "",
  );
  if (!machine) return json({ error: "unauthorized" }, 401);
  const name = computerName((await readJson(request)).desiredName);
  if (name !== null && name !== machine.name) await setServerName(env.DB, machine.id, name).catch(() => {});
  return json({ label: machine.handle });
}

/** The account and body of a website call. Only the website may call, with the shared secret. */
async function websiteCall(request: Request, env: Env): Promise<{ userId: string; body: Record<string, unknown> } | Response> {
  const secret = env.CONNECT_SIGNAL_SECRET ?? "";
  const [given, wanted] = await Promise.all([sha256Hex(bearer(request)), sha256Hex(secret)]);
  if (!secret || given !== wanted) return json({ error: "Not allowed." }, 401);
  const raw = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const userId = typeof raw?.user_id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(raw.user_id) ? raw.user_id : null;
  return userId && raw ? { userId, body: raw } : json({ error: "Invalid account." }, 400);
}

/** Tells each Mac's relay object to `action` (revoke-visitors, close). False if one did not answer. */
async function controlAll(env: Env, handles: string[], action: string): Promise<boolean> {
  const done = await Promise.all(handles.map((handle) =>
    env.TUNNEL_DO.get(env.TUNNEL_DO.idFromName(handle))
      .fetch(new Request(`https://${handle}.${env.BASE_DOMAIN}/__control/${action}`, { method: "POST" }))
      .then((response) => response.ok, () => false),
  ));
  return !done.includes(false);
}

function phoneEventsStub(env: Env, userId: string): DurableObjectStub {
  return env.TUNNEL_DO.get(env.TUNNEL_DO.idFromName(`phone:${userId}`));
}

/** Upgrades a signed-in Mac-off PWA to its account-scoped live-events WebSocket (no Mac tunnel needed). */
function phoneEventsSocket(
  request: Request,
  url: URL,
  env: Env,
  userId: string,
  sessionId?: string,
): Promise<Response> | Response {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
    return text("expected websocket\n", 426);
  }
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) return json({ error: "Wrong origin." }, 403);
  const headers = new Headers(request.headers);
  headers.delete("cookie");
  if (sessionId) headers.set(PHONE_SESSION_ID_HEADER, sessionId);
  return phoneEventsStub(env, userId).fetch(
    new Request(`https://phone.${env.BASE_DOMAIN}/__phone-events`, { method: "GET", headers }),
  );
}

/** A background helper's line to its account's live events, where it only ever hears "check now". The website checks its
 *  sign-in on every connect, so a signed-out computer can't come back. */
async function helperEvents(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return text("expected websocket\n", 426);
  const userId = await websiteUser(env, "/api/desktop/connect", request.headers.get("authorization") ?? "");
  if (typeof userId !== "string") return json({ error: "Could not verify this computer." }, userId ?? 503);
  return phoneEventsStub(env, userId).fetch(new Request(`https://phone.${env.BASE_DOMAIN}/__helper-events`, { headers: { upgrade: "websocket" } }));
}

/** The website signed the account out everywhere (password reset, account deleted; #1920): its phones and codes go,
 *  and its Mac keys retire, so an old key can't open its Macs. With `delete_servers`, all server rows go too. Safe to repeat. */
export async function accountSignedOut(request: Request, env: Env): Promise<Response> {
  const verified = await websiteCall(request, env);
  if (verified instanceof Response) return verified;
  const { userId, body } = verified;
  const deleteServers = body.delete_servers === true;
  // Keys first, so a Mac (or host/VPS when deleting) can't make a new sign-in between the two.
  const toClose = deleteServers
    ? await retireAccountServers(env.DB, userId)
    : await retireAccountMacs(env.DB, userId);
  const { revoked, tokenHashes } = await beginRevokeAllSessions(env.DB, userId);
  // Both always run: a phone stream that would not close must not keep every tunnel open.
  const closed = await Promise.all([
    controlAll(env, await accountHandles(env.DB, userId), "revoke-visitors"),
    controlAll(env, toClose, "close"),
    phoneEventsStub(env, userId)
      .fetch(new Request(`https://phone.${env.BASE_DOMAIN}/__control/revoke-visitors`, { method: "POST" }))
      .then((response) => response.ok, () => false),
  ]);
  if (!closed.every(Boolean)) return json({ error: "Could not close connections. Try again." }, 503);
  await completeRevokeSessions(env.DB, tokenHashes);
  if (deleteServers) await deleteAccountServers(env.DB, userId);
  return json({ revoked });
}

/** The website, before a push: which of the account's phone sessions (token hashes, at most 10) are still signed in. */
async function phoneSessionsLive(request: Request, env: Env): Promise<Response> {
  const verified = await websiteCall(request, env);
  if (verified instanceof Response) return verified;
  const hashes = verified.body.sessions;
  if (!Array.isArray(hashes) || hashes.length > 10 || !hashes.every((hash) => typeof hash === "string" && TOKEN.test(hash))) {
    return json({ error: "Invalid sessions." }, 400);
  }
  return json({ live: await liveSessions(env.DB, verified.userId, hashes as string[]) });
}

/** Apps seen in this window get "threads changed"; older installs that never come back don't. */
const SIGNAL_SEEN_MS = 30 * 86_400_000;
/** The website says an account's Cloud threads changed (#237): notifies connected Mac-off PWAs and (unless
 *  `scope: "phones"`) each online app computer, and its background helpers when a sandbox `woke`. Only the website may
 *  send it, with the shared secret. A failed delivery is logged: Core asks again while a command waits. */
async function threadsChanged(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const verified = await websiteCall(request, env);
  if (verified instanceof Response) return verified;
  const { userId, body } = verified;
  const phonesOnly = body.scope === "phones";
  const failed = (error: unknown) => console.log({ event: "signal_failed", error: String(error) });
  ctx.waitUntil((async () => {
    await phoneEventsStub(env, userId)
      .fetch(new Request(`https://phone.${env.BASE_DOMAIN}/__control/phone-notify${body.scope === "woke" ? "?helpers" : ""}`, { method: "POST" }))
      .catch(failed);
    if (phonesOnly) return;
    const seen = Date.now() - SIGNAL_SEEN_MS;
    for (const server of await accountServers(env.DB, userId)) {
      if ((server.lastSeenAt ?? 0) < seen) continue;
      await env.TUNNEL_DO.get(env.TUNNEL_DO.idFromName(server.handle))
        .fetch(new Request(`https://${server.handle}.${env.BASE_DOMAIN}/__control/threads-changed`, { method: "POST" })).catch(failed);
    }
  })().catch(failed));
  return json({ ok: true }, 202);
}

async function phonesChanged(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const verified = await websiteCall(request, env);
  if (verified instanceof Response) return verified;
  const { userId } = verified;
  ctx.waitUntil(
    phoneEventsStub(env, userId)
      .fetch(new Request(`https://phone.${env.BASE_DOMAIN}/__control/phone-notify`, { method: "POST" }))
      .catch(() => {}),
  );
  return json({ ok: true }, 202);
}

/** Closes revoked sign-ins' open connections on every relay object of the account and its phones' live events. False if
 *  one did not answer. */
async function closeSessions(
  env: Env,
  userId: string,
  sessionIds: string[],
  tokenHashes: string[],
): Promise<boolean> {
  const revokeBody = JSON.stringify({ sessionIds, tokenHashes });
  const revoke = (stub: DurableObjectStub, host: string) =>
    stub
      .fetch(
        new Request(`https://${host}/__control/revoke-session`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: revokeBody,
        }),
      )
      .then(
        (response) => response.ok,
        () => false,
      );
  const closed = await Promise.all([
    ...(await accountHandles(env.DB, userId)).map((handle) =>
      revoke(
        env.TUNNEL_DO.get(env.TUNNEL_DO.idFromName(handle)),
        `${handle}.${env.BASE_DOMAIN}`,
      ),
    ),
    revoke(phoneEventsStub(env, userId), `phone.${env.BASE_DOMAIN}`),
  ]);
  return !closed.includes(false);
}

/** Ends one sign-in and the ones made from it (its port shares), and closes their open connections on every Mac. The
 *  Mac's per-phone sign-out and the phone's own Sign out both use it. */
async function revokeOne(env: Env, userId: string, sessionId: string): Promise<Response> {
  const { sessionIds, tokenHashes } = await beginRevokeSession(env.DB, userId, sessionId);
  if (sessionIds.length > 0) {
    if (!(await closeSessions(env, userId, sessionIds, tokenHashes))) {
      return json({ error: "Could not close that session's connections. Try again." }, 503);
    }
    await completeRevokeSessions(env.DB, tokenHashes);
  }
  return json({ revoked: sessionIds.length > 0 });
}

/** Ends what a retired Mac key reached (#5633): its tunnel and its remote hosts' tunnels close, and the Mac-to-Mac
 *  sign-ins it made and the ones made to it end with their port shares. Phones keep theirs. False if a relay object did
 *  not answer: nothing is marked closed, so the caller fails and its retry closes the rest. */
async function endMacAccess(env: Env, mac: Server): Promise<boolean> {
  const { sessionIds, tokenHashes, hosts } = await beginRevokeMacSessions(
    env.DB,
    mac,
  );
  const closed = await Promise.all([
    controlAll(env, [mac.handle, ...hosts], "close"),
    sessionIds.length === 0 ||
      closeSessions(env, mac.userId, sessionIds, tokenHashes),
  ]);
  if (closed.includes(false)) return false;
  await completeRevokeSessions(env.DB, tokenHashes);
  return true;
}

/** Remote access off, sign-out, or another account on this Mac (`PhoneRelay.retire`). The key stops working first, so it
 *  can't open anything new meanwhile. A 503 keeps the app's saved key, and only its retry can still finish (#5633). */
export async function unregister(
  request: Request,
  env: Env,
): Promise<Response> {
  const mac = await beginRetireMac(env.DB, bearer(request));
  if (!mac) return json({ error: "Unknown Mac." }, 401);
  if (!(await endMacAccess(env, mac)))
    return json(
      { error: "Could not close this Mac's connections. Try again." },
      503,
    );
  await finishRetireMac(env.DB, mac);
  return json({ ok: true });
}

/** The phone's own Sign out, with its Mac on or off: never the Mac's desktop sign-out. Clears the phone's cookies. */
async function signOutHere(request: Request, url: URL, env: Env, userId: string, session: Session): Promise<Response> {
  if (request.headers.get("origin") !== url.origin) return json({ error: "Wrong origin." }, 403);
  const done = await revokeOne(env, userId, session.id);
  if (!done.ok) return done;
  const out = json({ ok: true });
  out.headers.append("set-cookie", `${SESSION_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`);
  out.headers.append("set-cookie", homeCookie(null));
  out.headers.append("set-cookie", `${SIGNED_OUT_COOKIE}=1; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${30 * 86_400}`);
  return out;
}

/** Sign out all phones (the Mac, or the website for an account with or without a Mac): ends every relay sign-in of
 *  the account and closes its phones' open connections. */
async function signOutPhones(env: Env, userId: string): Promise<Response> {
  const { revoked, tokenHashes } = await beginRevokeAllSessions(env.DB, userId);
  const closed = await Promise.all([
    controlAll(env, await accountHandles(env.DB, userId), "revoke-visitors"),
    phoneEventsStub(env, userId)
      .fetch(new Request(`https://phone.${env.BASE_DOMAIN}/__control/revoke-visitors`, { method: "POST" }))
      .then((response) => response.ok, () => false),
  ]);
  if (!closed.every(Boolean)) {
    return json({ error: "Could not close phone connections. Try again." }, 503);
  }
  await completeRevokeSessions(env.DB, tokenHashes);
  return json({ revoked });
}

async function apex(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method === "POST" && url.pathname === "/api/threads-changed") return threadsChanged(request, env, ctx);
  if (request.method === "POST" && url.pathname === "/api/phones-changed") return phonesChanged(request, env, ctx);
  if (request.method === "GET" && url.pathname === "/api/helper-events") return helperEvents(request, env);
  if (request.method === "POST" && url.pathname === "/api/account-signed-out") return accountSignedOut(request, env);
  // The website's Settings > Phones > Sign out all phones: an account with no Mac has no other way to end them.
  if (request.method === "POST" && url.pathname === "/api/account/phones/revoke") {
    const verified = await websiteCall(request, env);
    return verified instanceof Response ? verified : signOutPhones(env, verified.userId);
  }
  if (request.method === "POST" && url.pathname === "/api/phone-sessions/live") return phoneSessionsLive(request, env);
  if (request.method === "POST" && url.pathname === "/api/register") {
    return register(request, env);
  }
  if (request.method === "POST" && url.pathname === "/api/connect/machine-label") {
    return machineLabel(request, env);
  }
  if (request.method === "POST" && url.pathname === "/api/vps/register") {
    return vpsRegister(request, env);
  }
  if (request.method === "POST" && url.pathname === "/api/vps/revoke") {
    return vpsRevoke(request, env);
  }
  if (request.method === "GET" && url.pathname === "/api/phone-session") {
    const token = bearer(request);
    const userId = TOKEN.test(token) ? await phoneUser(env.DB, token) : null;
    return userId ? json({ userId }) : json({ error: "Unknown phone." }, 401);
  }
  if (request.method === "POST" && url.pathname === "/api/unregister")
    return unregister(request, env);
  if (request.method === "POST" && url.pathname.startsWith("/api/")) {
    const server = await serverByCredential(env.DB, bearer(request));
    if (!server || server.ownerServerId !== null || server.vps) return json({ error: "Unknown Mac." }, 401);
    if (url.pathname === "/api/computers") return computers(request, env, server);
    if (url.pathname === "/api/computers/open") return openComputer(request, env, ctx, server);
    if (url.pathname === "/api/phones") return json({ phone: await hasPhone(env.DB, server.userId) });
    if (url.pathname === "/api/phone-sessions/list") {
      return json({ sessions: await listSessions(env.DB, server.userId) });
    }
    if (url.pathname === "/api/phone-sessions/revoke-one") {
      const sessionId = (await readJson(request)).sessionId;
      if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) {
        return json({ error: "Invalid sessionId." }, 400);
      }
      return revokeOne(env, server.userId, sessionId);
    }
    if (url.pathname === "/api/machines") return addMachine(request, env, server);
    if (url.pathname === "/api/machines/revoke") return removeMachine(request, env, server);
    if (url.pathname === "/api/share-names") return nameShare(request, env, server);
    if (url.pathname === "/api/phone-sessions/revoke") {
      return signOutPhones(env, server.userId);
    }
  }
  if (request.method === "GET" && url.pathname === "/") return redirect(new URL("/m", env.WEBSITE_URL).href);
  // Old QR links and the release health check still open /pair.
  if (request.method === "GET" && url.pathname === "/pair") return phoneSignInPage(env.WEBSITE_URL, 200);
  return text("Not found\n", 404);
}

function sessionToken(request: Request): string | null {
  const token = readCookie(request.headers.get("cookie"), SESSION_COOKIE);
  return token && TOKEN.test(token) ? token : null;
}

function serverOrigin(server: Server, target: string | null, env: Env): string {
  return `https://${server.handle}${target === null ? "" : `--${target}`}.${env.BASE_DOMAIN}`;
}

const nameOrigin = (name: string, env: Env) => `https://${name}.${env.BASE_DOMAIN}`;

/** Gives a shared port of a Mac, or of its remote host, a readable link. */
async function nameShare(request: Request, env: Env, mac: Server): Promise<Response> {
  const { port, machine, names } = await readJson(request);
  if (
    !PORT.test(String(port)) || Number(port) > 65535 ||
    !Array.isArray(names) || names.length === 0 || names.length > MAX_SHARE_NAMES || !names.every(isShareName)
  ) {
    return json({ error: "Invalid name." }, 400);
  }
  const host =
    machine === undefined ? mac
    : typeof machine === "string" && HANDLE.test(machine) ? await serverByHandle(env.DB, machine, true)
    : null;
  if (!host || (host.id !== mac.id && host.ownerServerId !== mac.id)) return json({ error: "Unknown host." }, 404);
  return json({ name: await claimShareName(env.DB, mac, host, String(port), names) });
}

/**
 * A readable link, `<name>.cloudroom.run`: past the sign-in, the same as its port's own address. Anyone can guess a name,
 * so until a visitor signs in to its account, every name answers the same, taken or not, and never tells its Mac's
 * address: with that, one link seen on a screen would match all of a person's others.
 */
async function namedShare(request: Request, url: URL, env: Env, ctx: ExecutionContext, name: string, trace: Trace): Promise<Response> {
  if (url.pathname === "/__pair") {
    const share = await shareByName(env.DB, name, true);
    const token = share && (await redeemShareCode(env.DB, url.searchParams.get("code") ?? "", share.server, share.port));
    if (!token) return messagePage("Link expired", "Open the link again.", 400);
    return redirect(returnUrl(nameOrigin(name, env), url.searchParams.get("return")), sessionCookie(token));
  }
  if (url.pathname.startsWith("/__")) return text("Not found\n", 404);
  const token = sessionToken(request);
  trace.stage = "session lookup";
  const lookup = token ? await sessionLookup(env.DB, token) : { status: "missing" as const };
  if (lookup.status === "active") {
    const { serverId, target } = lookup.session;
    // Read again before asking for a new sign-in: the name may have just moved to the port this sign-in is for.
    for (const fresh of [false, true]) {
      const share = await shareByName(env.DB, name, fresh);
      if (share?.server.id !== serverId || share.port !== target) continue;
      trace.stage = "mac";
      // The Mac knows the port only by its own address, and lets the app accept requests that come from there.
      const own = request.headers.get("origin") === nameOrigin(name, env) ? withOrigin(request, serverOrigin(share.server, target, env)) : request;
      return forward(own, env, ctx, share.server, target);
    }
  }
  let denied = text("Sign in required\n", 401);
  if (request.method === "GET" && wantsHtml(request)) {
    const next = new URL(`https://${APP_HANDLE}.${env.BASE_DOMAIN}/__share`);
    next.searchParams.set("name", name);
    next.searchParams.set("return", url.pathname + url.search);
    denied = redirect(next.toString());
  }
  return lookup.status === "revoked" ? withRevokedSession(denied) : denied;
}

/** The one-time ticket for a readable link, only for the account that has the name. */
async function nameTicket(env: Env, name: string, userId: string, url: URL, token: string): Promise<Response | null> {
  const share = isShareName(name) ? await shareByName(env.DB, name, true) : null;
  if (!share || share.server.userId !== userId) return null;
  const code = await createShareCode(env.DB, share.server.id, share.port, userId, token);
  if (code === null) return text("Sign in required\n", 401);
  const next = new URL(`${nameOrigin(name, env)}/__pair`);
  next.searchParams.set("code", code);
  next.searchParams.set("return", url.searchParams.get("return") ?? "/");
  return redirect(next.toString());
}

/** Sends a phone to the app to get a one-time ticket for a shared port, on the Mac or one of its remote hosts. */
function shareHop(mac: Server, port: string, returnPath: string, env: Env, machineHandle?: string): string {
  const next = new URL(`https://${APP_HANDLE}.${env.BASE_DOMAIN}/__share`);
  next.searchParams.set("mac", mac.handle);
  next.searchParams.set("port", port);
  if (machineHandle !== undefined) next.searchParams.set("machine", machineHandle);
  next.searchParams.set("return", returnPath);
  return next.toString();
}

/** Icons and manifests come from the relay's own copy, so a Mac never answers a visitor who is not signed in. */
function publicAppFile(request: Request, url: URL, env: Env): Promise<Response> | null {
  return env.ASSETS && request.method === "GET" && PUBLIC_APP_FILES.test(url.pathname) ? env.ASSETS.fetch(request) : null;
}

/** Exact content-hashed Vite bundles from our own trusted deployment serve straight from edge before D1/DO/Mac.
 *  Older/dev builds whose hash isn't in ASSETS miss (404) and fall through to the authenticated per-Mac path. */
async function edgeHashedAsset(request: Request, url: URL, env: Env): Promise<Response | null> {
  if (!env.ASSETS || (request.method !== "GET" && request.method !== "HEAD")) return null;
  if (!EDGE_HASHED_ASSET.test(url.pathname)) return null;
  const asset = await env.ASSETS.fetch(request).catch(() => null);
  if (!asset?.ok || (asset.headers.get("content-type") ?? "").startsWith("text/html")) {
    void asset?.body?.cancel().catch(() => {});
    return null;
  }
  if (request.method === "HEAD") void asset.body?.cancel().catch(() => {});
  const response = new Response(request.method === "HEAD" ? null : asset.body, asset);
  response.headers.set(EDGE_FALLBACK_HEADER, "edge");
  response.headers.set("cache-control", "public, max-age=31536000, immutable");
  return response;
}

/** A browser can only save an install download, never open it as a page on cloudroom.run. */
function installFile(response: Response, contentType: string): Response {
  const download = new Response(response.body, response);
  for (const name of [...download.headers.keys()]) {
    if (!INSTALL_HEADERS.has(name)) download.headers.delete(name);
  }
  download.headers.set("content-type", contentType);
  download.headers.set("content-security-policy", "sandbox");
  download.headers.set("x-content-type-options", "nosniff");
  return download;
}

async function visitor(
  request: Request,
  url: URL,
  env: Env,
  ctx: ExecutionContext,
  { handle, target }: Visitor,
  trace: Trace,
): Promise<Response> {
  const isTunnel = url.pathname === "/__tunnel";
  trace.stage = "server lookup";
  const server = await serverByHandle(env.DB, handle, isTunnel);
  trace.stage = "mac";
  // A no-Mac account's stand-in has no address of its own: phones use it only through app.cloudroom.run.
  if (!server || server.cloud) {
    return wantsHtml(request)
      ? messagePage("Not found", "This Cloudroom address does not exist.", 404)
      : text("Not found\n", 404);
  }
  const stub = env.TUNNEL_DO.get(env.TUNNEL_DO.idFromName(server.handle));

  if (isTunnel) {
    if (target !== null) return text("Not found\n", 404);
    if ((await sha256Hex(bearer(request))) !== server.credentialHash) {
      return text("Invalid credential\n", 401);
    }
    // A remote host keeps its key (#4677) but stays off while its Mac has Remote access off (#5633). A 503, not a 401,
    // keeps its daemon dialing (every 10 s at most), so it is back once the Mac registers again.
    if (
      server.ownerServerId !== null &&
      (await tunnelKey(env.DB, handle))?.ownerOff !== false
    ) {
      return text(
        "cloudroom: this host's computer has Remote access off\n",
        503,
      );
    }
    const forward = new URL(request.url);
    forward.searchParams.set("serverId", server.id);
    const accepted = await stub.fetch(new Request(forward, request));
    // A key retired between the check and the tunnel opening (#1920), or a host's Mac turned off meanwhile: the retire's
    // close may have come first.
    const now = await tunnelKey(env.DB, handle).catch(() => null);
    if (!now || now.credentialHash !== server.credentialHash || now.ownerOff) {
      await stub.fetch(new Request(`https://${server.handle}.${env.BASE_DOMAIN}/__control/close`, { method: "POST" })).catch(() => {});
    }
    return accepted;
  }

  // `/__` paths are the tunnel's own controls (close, revoke), never a sandbox's.
  if (server.vps) return target === null || url.pathname.startsWith("/__") ? text("Not found\n", 404) : vpsForward(request, env, server, target);

  if (server.ownerServerId === null && target === null) {
    const hashed = await edgeHashedAsset(request, url, env);
    if (hashed) return hashed;
    const installType = request.method === "GET" ? INSTALL_FILES.get(url.pathname) : undefined;
    if (installType !== undefined) {
      return installFile(await callMac(stub, requestForTunnelDo(request, null)), installType);
    }
    const presented =
      request.headers.get(MACHINE_CREDENTIAL_HEADER) ??
      request.headers.get(LEGACY_MACHINE_CREDENTIAL_HEADER);
    if (presented !== null) {
      const machine = await machineByCredential(env.DB, presented);
      if (!machine || machine.ownerServerId !== server.id) {
        return text("Machine not authorized\n", 403);
      }
      // Same body as a bad key: older host daemons fall back to the apex only on this exact text.
      if (!isMachineAllowedRoute(request.method, url.pathname)) {
        return text("Machine not authorized\n", 403);
      }
      const response = await callMac(stub, requestForTunnelDo(request, null, machine.id));
      if (response.status !== 503 || response.headers.get(TUNNEL_OFFLINE_HEADER) !== "1") return response;
      // The host may be a Linux box, so "this Mac" reads as itself. Name the computer it reaches Cloudroom through (#3274).
      const who = server.name ? `"${server.name}"` : "The computer running your Cloudroom server";
      return new Response(
        `cloudroom: ${who} is offline. This host reaches Cloudroom through it: wake it or open Cloudroom on it, then try again.\n`,
        { status: 503, headers: response.headers },
      );
    }
    if (url.pathname.startsWith("/internal")) return text("Not found\n", 404);
  }

  if (url.pathname === "/__pair") {
    if (target === null) return phoneSignInPage(env.WEBSITE_URL, 410);
    const token = await redeemShareCode(env.DB, url.searchParams.get("code") ?? "", server, target);
    if (token === null) return messagePage("Link expired", "Open the link again.", 400);
    return redirect(returnUrl(serverOrigin(server, target, env), url.searchParams.get("return")), sessionCookie(token));
  }

  const token = sessionToken(request);
  trace.stage = "session lookup";
  const lookup = token ? await sessionLookup(env.DB, token) : { status: "missing" as const };
  const session: Session | null = lookup.status === "active" ? lookup.session : null;
  const sessionRevoked = lookup.status === "revoked";
  trace.stage = "mac";
  const signedIn = session?.serverId === server.id && session.target === target;

  // A remote host's address only carries its shared ports. Phones sign in to them through the Mac they belong to.
  if (server.ownerServerId !== null) {
    if (target === null || url.pathname.startsWith("/__")) return text("Not found\n", 404);
    if (!signedIn) {
      if (request.method !== "GET" || !wantsHtml(request)) {
        const denied = text("Sign in required\n", 401);
        return sessionRevoked ? withRevokedSession(denied) : denied;
      }
      const owner = await serverById(env.DB, server.ownerServerId);
      if (!owner) return text("Not found\n", 404);
      const hop = redirect(shareHop(owner, target, url.pathname + url.search, env, server.handle));
      return sessionRevoked ? withRevokedSession(hop) : hop;
    }
  }

  if (signedIn && session && target === null) {
    ctx.waitUntil(markSessionSeenByHash(env.DB, session.tokenHash).catch(() => {}));
  }

  const cloudPath = CLOUD_PATH.exec(url.pathname)?.[1];
  if (cloudPath !== undefined) {
    if (!signedIn || target !== null || !token) {
      const denied = json({ error: "Sign in required." }, 401);
      return sessionRevoked ? withRevokedSession(denied) : denied;
    }
    if (cloudPath === "events") {
      return phoneEventsSocket(request, url, env, session?.userId ?? server.userId, session?.id);
    }
    return cloud(request, cloudPath, url, env, token, server.userId);
  }
  // A phone on a Mac's own address (an older install) signs out the same way.
  if (request.method === "POST" && url.pathname === "/__signout" && signedIn && session?.isPhone && target === null) {
    return signOutHere(request, url, env, server.userId, session);
  }

  if (url.pathname === "/__share") {
    if (target !== null) return text("Not found\n", 404);
    if (!signedIn || !token) {
      const next = new URL(`https://${APP_HANDLE}.${env.BASE_DOMAIN}/__share${url.search}`);
      next.searchParams.set("mac", server.handle);
      next.searchParams.set("signin", "1");
      const hop = redirect(next.toString());
      return sessionRevoked ? withRevokedSession(hop) : hop;
    }
    return shareRedirect(env, server, url, token);
  }
  if (url.pathname.startsWith("/__")) return text("Not found\n", 404);

  if (!signedIn) {
    const file = target === null ? publicAppFile(request, url, env) : null;
    if (file) return file;
    if (request.method !== "GET" || !wantsHtml(request)) {
      const denied = text("Sign in required\n", 401);
      return sessionRevoked ? withRevokedSession(denied) : denied;
    }
    if (target === null) {
      const denied = phoneSignInPage(env.WEBSITE_URL, 401);
      return sessionRevoked ? withRevokedSession(denied) : denied;
    }
    const hop = redirect(shareHop(server, target, url.pathname + url.search, env));
    return sessionRevoked ? withRevokedSession(hop) : hop;
  }
  return forward(request, env, ctx, server, target, session?.isPhone ?? false);
}

/** Serves the Cloudflare-hosted PWA static shell/assets while the user's Mac is offline or slow to answer,
 *  or when an online Mac returns 404 for a content-hashed `/assets/*` bundle from an edge-served build. */
async function edgeAppFallback(
  request: Request,
  pathname: string,
  env: Env,
  server: Server,
  confirmedOffline = false,
): Promise<Response | null> {
  if (!env.ASSETS || (request.method !== "GET" && request.method !== "HEAD")) return null;
  const pluginAsset = EDGE_PLUGIN_ASSET.exec(pathname);
  if (pluginAsset) {
    const origin = new URL(request.url).origin;
    const asset = await env.ASSETS.fetch(
      new Request(`${origin}/edge-plugins/${pluginAsset[1]}/${pluginAsset[2]}`, { method: request.method }),
    ).catch(() => null);
    if (!asset?.ok) return null;
    const response = new Response(asset.body, asset);
    response.headers.set(EDGE_FALLBACK_HEADER, "edge");
    return response;
  }
  if (EDGE_STATIC_PATHS.test(pathname) || PUBLIC_APP_FILES.test(pathname)) {
    const asset = await env.ASSETS.fetch(request).catch(() => null);
    if (!asset?.ok) return null;
    const response = new Response(asset.body, asset);
    response.headers.set(EDGE_FALLBACK_HEADER, "edge");
    return response;
  }
  if (wantsHtml(request)) {
    const origin = new URL(request.url).origin;
    // Request "/" rather than "/index.html": Cloudflare Workers Static Assets redirects /index.html -> / (307).
    const asset = await env.ASSETS.fetch(new Request(`${origin}/`, { method: request.method })).catch(() => null);
    if (!asset?.ok || !(asset.headers.get("content-type") ?? "").startsWith("text/html")) return null;
    const headers = new Headers(asset.headers);
    // Use "edge" (not "1") so phones still on v175's sw.js don't discard this HTML for a stale Mac shell.
    headers.set(EDGE_FALLBACK_HEADER, "edge");
    headers.set(MAC_HEADER, server.handle);
    headers.set("cache-control", "no-store");
    if (request.method === "HEAD" || !confirmedOffline) {
      if (request.method === "HEAD") void asset.body?.cancel().catch(() => {});
      return new Response(request.method === "HEAD" ? null : asset.body, { status: asset.status, headers });
    }
    const html = await asset.text();
    const meta = `<meta name="cloudroom-mac-offline" content="1"><meta name="cloudroom-mac" content="${server.handle}">`;
    const body = /<head>/i.test(html) ? html.replace(/<head>/i, `$&${meta}`) : `${meta}${html}`;
    headers.delete("content-length");
    headers.delete("content-encoding");
    return new Response(body, { status: asset.status, headers });
  }
  return null;
}

async function shareRedirect(env: Env, mac: Server, url: URL, token: string): Promise<Response> {
  const port = url.searchParams.get("port") ?? "";
  if (!PORT.test(port)) return text("Not found\n", 404);
  const machineHandle = url.searchParams.get("machine");
  const host =
    machineHandle === null
      ? mac
      : HANDLE.test(machineHandle)
        ? await serverByHandle(env.DB, machineHandle, true)
        : null;
  if (!host || (host.id !== mac.id && host.ownerServerId !== mac.id)) return text("Not found\n", 404);
  const code = await createShareCode(env.DB, host.id, port, mac.userId, token);
  if (code === null) return text("Sign in required\n", 401);
  const next = new URL(`${serverOrigin(host, port, env)}/__pair`);
  next.searchParams.set("code", code);
  next.searchParams.set("return", url.searchParams.get("return") ?? "/");
  return redirect(next.toString());
}

async function forward(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  server: Server,
  target: string | null,
  isPhone = false,
  knownOffline = false,
): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  // A no-Mac stand-in has no tunnel: the phone gets the edge copy of the app, which runs on Cloud threads alone.
  if (server.cloud) {
    const edge = target === null ? await edgeAppFallback(request, pathname, env, server, true) : null;
    if (edge) return edge;
    return wantsHtml(request)
      ? offlinePage(null)
      : new Response("cloudroom: no Mac on this account\n", { status: 503, headers: { [TUNNEL_OFFLINE_HEADER]: "1" } });
  }
  if (isPhone && target === null && isPhoneRefused(request.method, pathname)) {
    return text("Phones cannot run Mac setup jobs\n", 403);
  }
  // Edge plugin manifests/bundles exist only on Cloudflare edge, never on a Mac.
  if (target === null && EDGE_ONLY_PATHS.test(pathname)) {
    const edge = await edgeAppFallback(request, pathname, env, server);
    if (edge) return edge;
  }
  const stub = env.TUNNEL_DO.get(env.TUNNEL_DO.idFromName(server.handle));
  const doRequest = requestForTunnelDo(request, target);
  if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
    return callMac(stub, doRequest);
  }
  const decoded = decodedPath(pathname);
  // Only cache the Cloudroom app's own static assets and HTML shell — never API, internal, health, WS, or port shares.
  const bypassCache =
    target !== null ||
    decoded === null ||
    decoded === "/api" ||
    decoded.startsWith("/api/") ||
    decoded === "/internal" ||
    decoded.startsWith("/internal/") ||
    decoded === "/health" ||
    decoded === "/ws" ||
    decoded.startsWith("/ws/");
  // pageMac() already confirmed every Mac's DO is offline for this HTML navigation — jump straight to edge fallback.
  if (knownOffline && target === null && !bypassCache) {
    const fallback = await edgeAppFallback(request, pathname, env, server, true);
    if (fallback) return fallback;
    if (wantsHtml(request)) return offlinePage(server.lastSeenAt);
  }
  const response = bypassCache
    ? await callMac(stub, doRequest)
    : (
        await serveWithCache(
          request,
          server.handle,
          ctx,
          (init) => {
            if (init === undefined) return callMac(stub, doRequest);
            const headers = new Headers(doRequest.headers);
            headers.set("if-none-match", init.ifNoneMatch);
            return callMac(stub, new Request(doRequest, { headers }));
          },
        )
      ).response;
  const offline =
    response.status === 503 &&
    (response.headers.get(TUNNEL_OFFLINE_HEADER) === "1" ||
      response.headers.get(LEGACY_TUNNEL_OFFLINE_HEADER) === "1");
  const timedOut = response.status === 504 && response.headers.get(TUNNEL_ERROR_HEADER) === "1";
  const isEdgePluginAsset = EDGE_PLUGIN_ASSET.test(pathname);
  const missingAsset = response.status === 404 && (pathname.startsWith("/assets/") || isEdgePluginAsset);
  if ((offline || timedOut || missingAsset) && target === null && (!bypassCache || isEdgePluginAsset)) {
    const fallback = await edgeAppFallback(request, pathname, env, server, offline);
    if (fallback) {
      void response.body?.cancel().catch(() => {});
      return fallback;
    }
  }
  if (response.status >= 502 && response.status <= 504) {
    console.log({
      event: "phone_request_failed",
      mac: server.handle,
      port: target,
      path: pathname,
      status: response.status,
      reason: offline ? "mac offline" : response.status === 504 ? "timed out" : "mac error",
    });
  }
  if (offline && (target !== null || !bypassCache) && wantsHtml(request)) return offlinePage(server.lastSeenAt);
  // A dropped page load gets a page that retries, not plain text. The Mac's own errors and API calls pass through.
  if (response.headers.get(TUNNEL_ERROR_HEADER) === "1" && request.method === "GET" && wantsHtml(request)) {
    return reconnectingPage(response.status);
  }
  return response;
}

/** Ends a phone sign-in by its token, with its port shares and open connections. False: its connections didn't close. */
async function endPhoneSession(env: Env, token: string): Promise<boolean> {
  const session = await sessionByToken(env.DB, token);
  if (!session) return true;
  const owner = session.userId ?? (await serverById(env.DB, session.serverId))?.userId;
  if (!owner) {
    await endSession(env.DB, token);
    return true;
  }
  return (await revokeOne(env, owner, session.id)).ok;
}
async function signIn(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const website = new URL(env.WEBSITE_URL);
  const setup = `${website.origin}/m`;
  if (request.headers.get("origin") !== website.origin) return redirect(setup);
  const form = await request.formData().catch(() => null);
  const login = form?.get("token");
  // The native app's sign-in sends its PKCE challenge: every outcome then goes back to the app, never to a page in the
  // browser sheet, and success is a one-time code for the app's WebView instead of a cookie here (phone roadmap Phase 5).
  const challenge = form?.get("app");
  const app = typeof challenge === "string" && PKCE.test(challenge) ? challenge : null;
  const fail = (error: string, page: () => Response) => (app ? redirect(appReturn({ error })) : page());
  // Anything that fails while the app waits (a lookup that times out) still goes back to the app, never a bare error page.
  const run = async (): Promise<Response> => {
    if (typeof login !== "string" || login.length > 8192 || !LOGIN_TOKEN.test(login)) return fail("signin", () => redirect(setup));
    const verify = () => websiteUser(env, "/api/connect/phone-sign-in", `Bearer ${login}`);
    const userId = await verify();
    if (userId === 401) return fail("signin", () => redirect(setup));
    if (userId === 403) return fail("no-access", () => messagePage("No access yet", "This Cloudroom account can't use the app yet.", 403));
    if (userId === null) return fail("unavailable", () => messagePage("Try again", "Cloudroom could not check your sign-in. Try again soon.", 503));
    // An account with no Mac gets its stand-in, so the phone runs Cloud threads from the edge copy (phone roadmap, Phase 4).
    const [mac = await cloudServer(env.DB, userId)] = (await accountServers(env.DB, userId)).sort(
      (a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0),
    );
    if (app) {
      const code = await createAppCode(env.DB, mac, userId, app).catch(() => null);
      if (code === null) return fail("unavailable", () => redirect(setup));
      // Checked again after the code exists, like a session below: a login signed out meanwhile gets nothing.
      if ((await verify()) !== userId) {
        await dropAppCode(env.DB, code, app).catch(() => {});
        return fail("signin", () => redirect(setup));
      }
      return redirect(appReturn({ code }));
    }
    const label = deviceLabelFromUserAgent(request.headers.get("user-agent"), "Phone");
    const token = await createPhoneSession(env.DB, mac.id, userId, label);
    // A login signed out while this ran (password reset, #1920) must not leave a session, so it is checked again.
    if (token === null || (await verify()) !== userId) {
      if (token !== null) await endSession(env.DB, token);
      return redirect(setup);
    }
    // The sign-in it replaces ends, another account's included: its pushes, shares and connections stop with it. The
    // website posts here from another site, so the browser leaves out the Lax session cookie: the None cookie holds it.
    // A sign-in that can't end the old one doesn't happen.
    const cookies = request.headers.get("cookie");
    for (const replaced of new Set([sessionToken(request), readCookie(cookies, PREVIOUS_COOKIE)])) {
      if (replaced && replaced !== token && !(await endPhoneSession(env, replaced).catch(() => false))) {
        await endSession(env.DB, token);
        return messagePage("Try again", "Cloudroom could not sign out this phone's last sign-in. Try again soon.", 503);
      }
    }
    // The stand-in has no Mac to tell.
    if (!mac.cloud) notifySessionConnected(env, ctx, mac.handle, { label, kind: "phone", at: Date.now() });
    return redirect(
      shareReturn(readCookie(cookies, NEXT_COOKIE)),
      sessionCookie(token),
      `${PREVIOUS_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=${SESSION_TTL_MS / 1000}`,
      homeCookie(null),
      `${SIGNED_OUT_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
      `${NEXT_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=0`,
    );
  };
  return app ? run().catch(() => redirect(appReturn({ error: "unavailable" }))) : run();
}

/**
 * The native app's first WebView load spends the one-time code from `/__signin` with its PKCE verifier, and gets an
 * account session like a phone signed in at /m. Only a load the app itself made: a page on another site must not post
 * an attacker's code here and sign this browser in as the attacker (login CSRF). The iOS app sends `x-cloudroom-app`,
 * which no form can; Android's WebView can't add headers to a POST, but sends `Sec-Fetch-Site: none`, which no other
 * site's form can either. A browser that sends neither is refused.
 */
async function appSignIn(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const site = request.headers.get("sec-fetch-site");
  const native = request.headers.get(APP_HEADER) === "1" ? site === null || site === "none" : site === "none";
  if (!native) return text("Forbidden\n", 403);
  const form = await request.formData().catch(() => null);
  const code = form?.get("code"), verifier = form?.get("verifier");
  if (typeof code !== "string" || !TOKEN.test(code) || typeof verifier !== "string" || !PKCE.test(verifier)) {
    return redirect(appReturn({ error: "expired" }));
  }
  const label = deviceLabelFromUserAgent(request.headers.get("user-agent"), "Phone");
  let spent: Awaited<ReturnType<typeof redeemAppCode>>;
  try {
    spent = await redeemAppCode(env.DB, code, verifier, label);
  } catch {
    return redirect(appReturn({ error: "unavailable" }));
  }
  if (!spent) return redirect(appReturn({ error: "expired" }));
  // The sign-in it replaces ends with its port shares and connections, as on the website's sign-in, or this one doesn't happen.
  const replaced = sessionToken(request);
  if (replaced && replaced !== spent.token && !(await endPhoneSession(env, replaced).catch(() => false))) {
    await endSession(env.DB, spent.token).catch(() => {});
    return redirect(appReturn({ error: "unavailable" }));
  }
  const mac = await serverById(env.DB, spent.serverId).catch(() => null);
  if (mac && !mac.cloud) notifySessionConnected(env, ctx, mac.handle, { label, kind: "phone", at: Date.now() });
  const signedIn = redirect("/", sessionCookie(spent.token), homeCookie(null), `${SIGNED_OUT_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`);
  // A new sign-in, maybe another account: the last one's service worker and saved copies go (iOS 17+, Android).
  signedIn.headers.set("clear-site-data", '"cache", "storage"');
  return signedIn;
}

function shareReturn(value: string | null): string {
  try {
    const next = decodeURIComponent(value ?? "");
    return next.startsWith("/__share?") ? next : "/";
  } catch {
    return "/";
  }
}

function withOrigin(request: Request, origin: string): Request {
  const headers = new Headers(request.headers);
  headers.set("origin", origin);
  return new Request(request, { headers });
}

async function switchMac(request: Request, url: URL, env: Env, token: string, userId: string): Promise<Response> {
  if (request.headers.get("origin") !== url.origin) return json({ error: "Wrong origin." }, 403);
  const handle = (await readJson(request)).handle;
  const mac = typeof handle === "string" && HANDLE.test(handle) ? await serverByHandle(env.DB, handle, true) : null;
  if (!mac || mac.userId !== userId || mac.ownerServerId !== null || mac.vps || mac.cloud || !(await pickServer(env.DB, token, mac))) {
    return json({ error: "That Mac is not on your account." }, 404);
  }
  const switched = json({ ok: true });
  switched.headers.append("set-cookie", homeCookie(null));
  return switched;
}

async function onlineMac(env: Env, picked: Server): Promise<Server | null> {
  const others = (await accountServers(env.DB, picked.userId)).filter((mac) => mac.id !== picked.id);
  if (others.length === 0) return null;
  const states = await Promise.all(others.map((mac) => isOnline(env, mac.handle)));
  const index = states.indexOf(true);
  return index === -1 ? null : others[index]!;
}

/**
 * The Mac a page load shows. While the picked Mac is offline the phone moves to an online one, and the cookie keeps
 * the pick so the phone goes back when that Mac returns. Without it the move was for good (2026-11-11).
 * `home` is the cookie's new value: null clears it, undefined leaves it.
 */
async function pageMac(
  request: Request,
  env: Env,
  token: string,
  picked: Server,
): Promise<{ server: Server; home?: string | null; offline?: boolean }> {
  const kept = readCookie(request.headers.get("cookie"), HOME_COOKIE);
  const home = kept === null ? null : ((await accountServers(env.DB, picked.userId)).find((mac) => mac.handle === kept && mac.id !== picked.id) ?? null);
  if (home && (await isOnline(env, home.handle)) && (await pickServer(env.DB, token, home))) return { server: home, home: null };
  // The stand-in never connects: it is always offline.
  const status = picked.cloud ? "offline" : await macStatus(env, picked.handle);
  if (status !== "online") {
    const other = await onlineMac(env, picked);
    if (other && (await pickServer(env.DB, token, other))) return { server: other, ...(home ? {} : { home: picked.handle }) };
    return { server: picked, offline: status === "offline", ...(kept !== null && !home ? { home: null } : {}) };
  }
  return { server: picked, ...(kept !== null && !home ? { home: null } : {}) };
}

async function phoneApp(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method === "POST" && url.pathname === "/__signin") return signIn(request, env, ctx);
  if (request.method === "POST" && url.pathname === "/__app-signin") return appSignIn(request, env, ctx);
  const hashed = await edgeHashedAsset(request, url, env);
  if (hashed) return hashed;
  const token = sessionToken(request);
  const lookup = token ? await sessionWithServerLookup(env.DB, token) : { status: "missing" as const };
  const session = lookup.status === "active" ? lookup.session : null;
  const sessionRevoked = lookup.status === "revoked";
  // `/__cloud/*` talks to the cloud backend by `session.userId` and never needs the picked Mac row.
  const cloudPath = CLOUD_PATH.exec(url.pathname)?.[1];
  if (cloudPath !== undefined) {
    if (!token || !session?.userId || session.target !== null) {
      const denied = text("Sign in required\n", 401);
      return sessionRevoked ? withRevokedSession(denied) : denied;
    }
    ctx.waitUntil(markSessionSeenByHash(env.DB, session.tokenHash).catch(() => {}));
    if (cloudPath === "events") {
      return phoneEventsSocket(request, url, env, session.userId, session.id);
    }
    return cloud(request, cloudPath, url, env, token, session.userId);
  }
  const picked = lookup.status === "active" && session?.userId && session.target === null ? lookup.server : null;
  if (!token || !session?.userId || !picked || picked.userId !== session.userId) {
    const mac = url.searchParams.get("mac") ?? "";
    const named = isShareName(url.searchParams.get("name"));
    if (url.pathname === "/__share" && (named || HANDLE.test(mac))) {
      if (!named && url.searchParams.get("signin") !== "1") {
        const hop = redirect(`https://${mac}.${env.BASE_DOMAIN}/__share${url.search}`);
        return sessionRevoked ? withRevokedSession(hop) : hop;
      }
      url.searchParams.delete("signin");
      // A signed-out phone keeps its flag here too: /m asks before it signs the phone in again.
      const out = sessionRevoked || readCookie(request.headers.get("cookie"), SIGNED_OUT_COOKIE) !== null;
      const hop = redirect(
        `${new URL(env.WEBSITE_URL).origin}/m?share=1${out ? "&signed_out=1" : ""}`,
        `${NEXT_COOKIE}=${encodeURIComponent(url.pathname + url.search)}; Path=/; Secure; HttpOnly; SameSite=None; Max-Age=900`,
      );
      return sessionRevoked ? withRevokedSession(hop) : hop;
    }
    const file = publicAppFile(request, url, env);
    if (file) return file;
    if (request.method !== "GET" || !wantsHtml(request)) {
      const denied = text("Sign in required\n", 401);
      return sessionRevoked ? withRevokedSession(denied) : denied;
    }
    // Signed out here, or ended from elsewhere: /m asks before it signs this phone in again, rather than doing it by
    // itself with the website login the phone still has.
    const out = sessionRevoked || readCookie(request.headers.get("cookie"), SIGNED_OUT_COOKIE) !== null;
    const hop = redirect(`${new URL(env.WEBSITE_URL).origin}/m${out ? "?signed_out=1" : ""}`);
    return sessionRevoked ? withRevokedSession(hop) : hop;
  }
  ctx.waitUntil(markSessionSeenByHash(env.DB, session.tokenHash).catch(() => {}));
  // The service worker asks before it shows a push's text: still signed in, and to which account (a hash).
  if (request.method === "GET" && url.pathname === "/__session") {
    return json({ account: (await sha256Hex(`cloudroom-account:${session.userId}`)).slice(0, 16) });
  }
  if (request.method === "POST" && url.pathname === "/__mac") {
    return switchMac(request, url, env, token, session.userId);
  }
  // Sign out in the app: ends this phone's session only.
  if (request.method === "POST" && url.pathname === "/__signout") return signOutHere(request, url, env, session.userId, session);
  if (url.pathname === "/__share") {
    const name = url.searchParams.get("name");
    const ticket = name === null ? null : await nameTicket(env, name, session.userId, url, token);
    if (ticket) return ticket;
    const handle = name === null ? (url.searchParams.get("mac") ?? "") : "";
    const mac = HANDLE.test(handle) ? await serverByHandle(env.DB, handle, true) : null;
    if (!mac || mac.userId !== session.userId || mac.ownerServerId !== null || mac.vps || mac.cloud) {
      // Unknown and other accounts' handles and names get the same page, so it never confirms one exists (#1679).
      // Signing out of the website keeps this relay session, so a private window is the way in.
      if (mac?.userId === session.userId || !wantsHtml(request)) return text("Not found\n", 404);
      return messagePage(
        "Page not found",
        "This page wasn't found. If someone shared it with you, it may belong to another Cloudroom account: open it in a private window and sign in with that account.",
        404,
      );
    }
    return shareRedirect(env, mac, url, token);
  }
  if (url.pathname.startsWith("/__")) return text("Not found\n", 404);
  // A phone on the no-Mac stand-in polls the version: the account's first Mac coming online moves it there.
  const firstMac = picked.cloud && url.pathname === "/api/v1/system/version" ? await onlineMac(env, picked) : null;
  const { server, home, offline } =
    request.method === "GET" && wantsHtml(request)
      ? await pageMac(request, env, token, picked)
      : firstMac && token && (await pickServer(env.DB, token, firstMac))
        ? { server: firstMac, offline: false }
        : { server: picked, offline: false };
  const proxied =
    request.headers.get("origin") === url.origin ? withOrigin(request, serverOrigin(server, null, env)) : request;
  const response = await forward(proxied, env, ctx, server, null, true, offline === true);
  if (response.webSocket) return response;
  const scoped = new Response(response.body, response);
  scoped.headers.set(MAC_HEADER, server.handle);
  if (home !== undefined) scoped.headers.append("set-cookie", homeCookie(home));
  return scoped;
}

/**
 * Every cloudroom.run address is one browser site, and any account can serve pages on its own. So no other address may
 * frame ours. A page opened from another address also never gets the offline mark: with it, the phone's service worker
 * shows its saved copy instead, and copies saved before this rule have no frame rule.
 */
function guardFromOtherAddresses(request: Request, response: Response): Response {
  if (response.webSocket) return response;
  const guarded = new Response(response.body, response);
  guarded.headers.append("content-security-policy", "frame-ancestors 'self'");
  const previous = readCookie(request.headers.get("cookie"), OFFLINE_COOKIE);
  const snippets = new URL(request.url).pathname === "/__cloud/snippets";
  const signingIn = previous && response.headers.getAll("Set-Cookie").some(cookie => cookie.startsWith(SESSION_COOKIE + "="));
  const loginPage = wantsHtml(request) && (/\/m(\?(?:share=1|setup=computer|signed_out=1|share=1&signed_out=1))?$/.test(response.headers.get("location") ?? "") || !sessionToken(request));
  if (previous && (signingIn || loginPage || (response.status === 401 && (snippets || wantsHtml(request))))) {
    guarded.headers.append("set-cookie", clearOfflineCookie());
  } else if (!previous && response.ok && snippets) {
    guarded.headers.append("set-cookie", `${OFFLINE_COOKIE}=${crypto.randomUUID()}; Path=/; Secure; SameSite=Strict; Max-Age=${SESSION_TTL_MS / 1000}`);
  }
  if (request.headers.get("sec-fetch-mode") === "navigate" && request.headers.get("sec-fetch-site") === "same-site") {
    guarded.headers.delete(OFFLINE_HEADER);
    guarded.headers.delete(TUNNEL_OFFLINE_HEADER);
    guarded.headers.delete(LEGACY_TUNNEL_OFFLINE_HEADER);
  }
  return guarded;
}

/** Port shares serve the owner's own dev servers, which set their own rules. */
function route(request: Request, env: Env, ctx: ExecutionContext, trace: Trace): Promise<Response> {
  const url = new URL(request.url);
  const host = url.hostname.toLowerCase();
  const guard = (response: Response) => guardFromOtherAddresses(request, response);
  if (host === env.BASE_DOMAIN) return apex(request, url, env, ctx).then(guard);
  if (host === `${APP_HANDLE}.${env.BASE_DOMAIN}`) return phoneApp(request, url, env, ctx).then(guard);
  const label = host.endsWith(`.${env.BASE_DOMAIN}`) ? host.slice(0, -env.BASE_DOMAIN.length - 1) : "";
  if (isShareName(label)) return namedShare(request, url, env, ctx, label, trace);
  const parsed = parseVisitorHost(host, env.BASE_DOMAIN);
  if (!parsed) return Promise.resolve(text("Not found\n", 404));
  const response = visitor(request, url, env, ctx, parsed, trace);
  return parsed.target === null ? response.then(guard) : response;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // The timer belongs to this request, so it fires even when the wait is on something another request started.
    const trace: Trace = { stage: "start" };
    const stuck = setTimeout(() => {
      const url = new URL(request.url);
      console.log({ event: "relay_stuck", stage: trace.stage, method: request.method, host: url.hostname, path: url.pathname, seconds: STUCK_LOG_MS / 1000 });
    }, STUCK_LOG_MS);
    try {
      return await route(request, { ...env, DB: timedDb(env.DB) }, ctx, trace);
    } catch (error) {
      if (!(error instanceof RelayTimeout) && !String((error as Error)?.message).startsWith("D1_ERROR")) throw error;
      const url = new URL(request.url);
      console.log({ event: "db_unavailable", host: url.hostname, path: url.pathname, message: (error as Error).message });
      return new Response("Cloudroom is busy. Try again in a few seconds.\n", {
        status: 503,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "retry-after": "5" },
      });
    } finally {
      clearTimeout(stuck);
    }
  },
} satisfies ExportedHandler<Env>;
