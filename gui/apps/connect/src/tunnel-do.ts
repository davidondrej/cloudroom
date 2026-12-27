import {
  HEARTBEAT_REQUEST,
  HEARTBEAT_RESPONSE,
  TUNNEL_PROTOCOL_QUERY_PARAM,
  decodeFrame,
  encodeFrame,
  type Frame,
  type HeaderPair,
} from "@cloudroom/tunnel-contract";
import { relayedResponse } from "./response-encoding.js";
import { RELAY_SIGNAL_HEADER, SESSION_REVOKED_HEADER, TUNNEL_MACHINE_HEADER, TUNNEL_SESSION_HEADER, TUNNEL_TARGET_HEADER, TUNNEL_VPS_HEADER } from "./protocol-headers.js";
import { machineOwner, markServerSeen, markSessionSeenByHash, sessionLookup, sha256Hex } from "./store.js";
import { timedDb } from "./timeout.js";

export interface Env {
  TUNNEL_DO: DurableObjectNamespace;
  DB: D1Database;
  BASE_DOMAIN: string;
  WEBSITE_URL: string;
  ASSETS?: Fetcher;
  /** Shared with the website (Vercel), which alone tells the relay an account's Cloud threads changed (#237). */
  CONNECT_SIGNAL_SECRET?: string;
  /** Ed25519 private key (PKCS8, base64) the relay signs phone proofs with; the website holds only the public key. */
  PHONE_PROOF_KEY?: string;
}

const TUNNEL_TAG = "tunnel";
const PHONE_EVENT_TAG = "phone-event";
const HELPER_TAG = "helper";
const PHONE_SESSION_ID_HEADER = "x-cloudroom-phone-session-id";
const RESP_HEAD_TIMEOUT_MS = 30_000;
/** Static app shell and assets have an edge fallback, so fail a zombie lid-close socket in 5 s instead of 30 s. */
const APP_SHELL_HEAD_TIMEOUT_MS = 5_000;
/** The Mac pings every 10s. A sleeping Mac's socket can still look open for minutes, so a silent one is gone. */
const HEARTBEAT_STALE_MS = 30_000;
/** From protocol 2 the Mac pings every 4s, so a dead tunnel is spotted sooner. */
const FAST_HEARTBEAT_STALE_MS = 12_000;
/** A dropped Mac is usually back in a second or two. New requests wait for it this long after the drop instead of failing.
 * With the 30s answer deadline this stays under the Worker's 40s limit. */
const GAP_HOLD_MS = 8_000;
const GAP_MAX_WAITERS = 200;
/** A Mac sending a big download can't get its ping through: the ping waits behind megabytes of data.
 * So while its data arrives, the relay tells it so this often. Any message from the relay counts as alive on the Mac. */
const HEARD_EVERY_MS = 2_000;

const WS_READY_STATE_OPEN = 1;
/** The Mac's app fetches the account's changed Cloud threads when it gets this (#237). Older apps answer 404. */
export const SIGNAL_PATH = "/api/v1/cloudroom/threads-changed";
/** The Mac's app notifies the local user when a new phone or other Mac signs in through Connect. Older apps answer 404. */
export const SESSION_CONNECTED_PATH = "/api/v1/cloudroom/connect/session-connected";
const SIGNAL_EVERY_MS = 1_000;

/** Saved on the Mac's tunnel socket, never in Durable Object storage: a storage hiccup resets the object and drops the Mac. */
type TunnelInfo = { connectedAt?: number; mac?: string; serverId?: string; protocolVersion?: number };

function tunnelInfo(ws: WebSocket): TunnelInfo {
  return (ws.deserializeAttachment() as TunnelInfo | null) ?? {};
}

export const TUNNEL_OFFLINE_HEADER = "x-room-tunnel-offline";
export const LEGACY_TUNNEL_OFFLINE_HEADER = "x-bb-tunnel-offline";
/** Marks errors the relay made itself (tunnel dropped, Mac too slow), so the Worker can tell them from the Mac's own. */
export const TUNNEL_ERROR_HEADER = "x-cloudroom-tunnel-error";

const HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "expect",
  "host",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  TUNNEL_TARGET_HEADER,
  TUNNEL_SESSION_HEADER,
  TUNNEL_MACHINE_HEADER,
  TUNNEL_VPS_HEADER,
]);

function forwardableHeaders(headers: Headers): HeaderPair[] {
  const pairs: HeaderPair[] = [];
  headers.forEach((value, name) => {
    if (!HOP_HEADERS.has(name.toLowerCase())) pairs.push([name, value]);
  });
  return pairs;
}

function declaredLength(headers: HeaderPair[]): number | null {
  const values = headers.filter(([name]) => name.toLowerCase() === "content-length").map(([, value]) => value.trim());
  if (values.length !== 1 || !/^\d{1,15}$/.test(values[0])) return null;
  return Number(values[0]);
}

function isStaticAppRequest(request: Request, url: URL, target: string | undefined): boolean {
  if (target !== undefined) return false;
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  let path: string;
  try {
    path = decodeURI(url.pathname);
  } catch {
    return false;
  }
  return !(
    path === "/api" ||
    path.startsWith("/api/") ||
    path === "/internal" ||
    path.startsWith("/internal/") ||
    path === "/health" ||
    path === "/ws" ||
    path.startsWith("/ws/") ||
    path === "/install.sh" ||
    path.startsWith("/install/")
  );
}

function readTunnelTarget(headers: Headers): string | undefined {
  const value = headers.get(TUNNEL_TARGET_HEADER);
  return value !== null && value !== "" ? value : undefined;
}

export function parseClientProtocolVersion(raw: string | null): number {
  if (raw === null || raw === "") return 0;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

const PORT_SHARE_TOO_OLD =
  "this Mac's Cloudroom is too old for port sharing — update Cloudroom";

type OpenHttp = Extract<Frame, { type: "open-http" }>;

interface PendingHttp {
  resolve: (response: Response) => void;
  writer: WritableStreamDefaultWriter<Uint8Array> | null;
  writeChain: Promise<void>;
  timeout: ReturnType<typeof setTimeout>;
  deadline: number;
  /** A bodyless GET or HEAD can be sent once more on the next tunnel, if the Mac hadn't answered when the tunnel dropped. */
  resend: OpenHttp | null;
  held: boolean;
  /** The sign-in that opened it (SHA-256 of its token), so revoking that sign-in ends it. */
  tokenHash?: string;
  /** A HEAD answer carries the GET's content-length but no body, so it can't be held to that length. */
  isHead: boolean;
}

export class TunnelDO {
  private readonly pendingHttp = new Map<number, PendingHttp>();
  private nextStreamId: number;
  /** Requests waiting for the Mac's next tunnel. Each is called with that tunnel, or null when the wait is over. */
  private readonly gapWaiters = new Set<(tunnel: WebSocket | null) => void>();
  /** When the Mac's tunnel dropped; 0 while it is connected or was closed on purpose. In memory only: losing it just means no waiting. */
  private droppedAt = 0;
  /** When the Mac last sent a frame. A big download can queue pings behind it, so frames count as alive too. */
  private lastFrameAt = 0;
  private lastHeardSentAt = 0;
  /** Bumped synchronously on any visitor/session revoke so async WS auth can verify no revoke raced in flight. */
  private revocationEpoch = 0;

  private readonly env: Env;

  constructor(
    private readonly state: DurableObjectState,
    env: Env,
  ) {
    // Its sign-in checks run under blockConcurrencyWhile, so a hung query would stall the whole object.
    this.env = { ...env, DB: timedDb(env.DB) };
    let maxSeen = 0;
    for (const ws of this.state.getWebSockets()) {
      const attachment = ws.deserializeAttachment() as {
        streamId?: number;
      } | null;
      if (attachment?.streamId && attachment.streamId > maxSeen)
        maxSeen = attachment.streamId;
    }
    this.nextStreamId = maxSeen + 1;
    this.state.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair(HEARTBEAT_REQUEST, HEARTBEAT_RESPONSE),
    );
  }

  fetch(request: Request): Response | Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/__tunnel") {
      return this.acceptTunnel(
        request,
        url.searchParams.get("serverId"),
        parseClientProtocolVersion(
          url.searchParams.get(TUNNEL_PROTOCOL_QUERY_PARAM),
        ),
      );
    }
    if (url.pathname === "/__control/close") {
      this.droppedAt = 0;
      for (const ws of this.state.getWebSockets(TUNNEL_TAG)) {
        try {
          ws.close(1000, "revoked by owner");
        } catch {}
      }
      this.abandonStreams("tunnel revoked", "tunnel revoked");
      this.releaseWaiters(null);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/__phone-events") {
      return this.acceptPhoneEvents(request);
    }
    if (url.pathname === "/__helper-events") return this.acceptPhoneEvents(request, HELPER_TAG);
    if (request.method === "POST" && url.pathname === "/__control/phone-notify") {
      this.signalPhones();
      if (url.searchParams.has("helpers")) for (const helper of this.state.getWebSockets(HELPER_TAG)) this.trySend(helper, "check");
      return new Response(null, { status: 202 });
    }
    if (request.method === "POST" && url.pathname === "/__control/threads-changed") {
      this.signalThreads();
      return new Response(null, { status: 202 });
    }
    if (url.pathname === "/__control/status") {
      const online = this.tunnelSocket() !== null;
      const holding = !online && this.droppedAt > 0 && this.droppedAt + GAP_HOLD_MS > Date.now();
      return Response.json({ online, holding });
    }
    if (
      request.method === "POST" &&
      url.pathname === "/__control/revoke-visitors"
    ) {
      this.revocationEpoch += 1;
      this.abandonStreams("phone access revoked", "phone access revoked");
      for (const phone of this.state.getWebSockets(PHONE_EVENT_TAG)) {
        try {
          phone.close(1000, "phone access revoked");
        } catch {}
      }
      this.releaseWaiters(null);
      return new Response(null, { status: 204 });
    }
    if (
      request.method === "POST" &&
      url.pathname === "/__control/revoke-session"
    ) {
      return request.json().then((body) => {
        const parsed = body as { sessionId?: unknown; sessionIds?: unknown; tokenHashes?: unknown } | null;
        const hashes = new Set(Array.isArray(parsed?.tokenHashes) ? parsed.tokenHashes : []);
        const ids = Array.isArray(parsed?.sessionIds)
          ? parsed.sessionIds.filter((value): value is string => typeof value === "string" && value.length > 0)
          : typeof parsed?.sessionId === "string" && parsed.sessionId
            ? [parsed.sessionId]
            : [];
        if (ids.length === 0) return new Response(null, { status: 204 });
        this.revocationEpoch += 1;
        for (const id of ids) this.revokeSessionVisitors(id);
        // Its open HTTP streams too, such as a shared port's event stream.
        const tunnel = this.tunnelSocket();
        for (const [streamId, entry] of [...this.pendingHttp]) {
          if (!entry.tokenHash || !hashes.has(entry.tokenHash)) continue;
          if (tunnel) this.trySend(tunnel, encodeFrame({ type: "close-stream", streamId, code: 1000, reason: "session revoked" }));
          this.failHttpStream(streamId, 401, "session revoked");
        }
        return new Response(null, { status: 204 });
      }, () => new Response(null, { status: 400 }));
    }
    if (
      request.method === "POST" &&
      url.pathname === "/__control/session-connected"
    ) {
      return request.json().then((body) => {
        const info = body as { label?: unknown; kind?: unknown; at?: unknown } | null;
        if (
          typeof info?.label === "string" &&
          (info.kind === "phone" || info.kind === "mac") &&
          typeof info.at === "number"
        ) {
          this.signalSessionConnected({ label: info.label, kind: info.kind, at: info.at });
        }
        return new Response(null, { status: 202 });
      }, () => new Response(null, { status: 400 }));
    }

    const tunnel = this.tunnelSocket();
    if (!tunnel) {
      return this.waitForTunnel().then((next) => (next ? this.relay(request, url, next, true) : this.offlineResponse()));
    }
    return this.relay(request, url, tunnel);
  }

  /** Resolves with the Mac's next tunnel, or null when it dropped too long ago or does not return in time. */
  private waitForTunnel(): Promise<WebSocket | null> {
    const waitMs = this.droppedAt + GAP_HOLD_MS - Date.now();
    if (waitMs <= 0 || this.gapWaiters.size >= GAP_MAX_WAITERS) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = (tunnel: WebSocket | null) => {
        clearTimeout(timer);
        this.gapWaiters.delete(waiter);
        resolve(tunnel);
      };
      const timer = setTimeout(() => waiter(null), waitMs);
      this.gapWaiters.add(waiter);
    });
  }

  private releaseWaiters(tunnel: WebSocket | null): void {
    for (const waiter of [...this.gapWaiters]) waiter(tunnel);
  }

  private relay(request: Request, url: URL, tunnel: WebSocket, waited = false): Response | Promise<Response> {
    const target = readTunnelTarget(request.headers);
    if (target !== undefined && (tunnelInfo(tunnel).protocolVersion ?? 0) < 1) {
      return new Response(`cloudroom: ${PORT_SHARE_TOO_OLD}\n`, {
        status: 502,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      return this.authorizeAndOpenWebSocket(request, url, tunnel, target);
    }
    return this.proxyHttp(request, url, tunnel, target, waited);
  }

  /** Verifies WS auth against D1 without holding blockConcurrencyWhile (which would stall parallel HTTP boot calls).
   *  Checks revocationEpoch synchronously after D1 returns so a mid-flight revoke re-verifies before accepting the socket. */
  private async authorizeAndOpenWebSocket(
    request: Request,
    url: URL,
    tunnel: WebSocket,
    target: string | undefined,
  ): Promise<Response> {
    // Only the Worker sets this, for a VPS's ports: its Cores check their own tokens (ADR 0319).
    if (request.headers.get(TUNNEL_VPS_HEADER) === "1" && target !== undefined) {
      return this.openVisitorWebSocket(request, url, tunnel, target);
    }
    const machineId = request.headers.get(TUNNEL_MACHINE_HEADER);
    const token = request.headers.get(TUNNEL_SESSION_HEADER);
    if (!machineId && (!token || !/^[a-f0-9]{64}$/.test(token))) {
      return new Response("Sign in required\n", { status: 401 });
    }
    try {
      const { serverId } = tunnelInfo(tunnel);
      for (let attempt = 0; attempt < 2; attempt++) {
        const epoch = this.revocationEpoch;
        if (machineId) {
          if (target !== undefined || (await machineOwner(this.env.DB, machineId)) !== serverId) {
            return new Response("Machine not authorized\n", { status: 403 });
          }
          if (this.revocationEpoch !== epoch) continue;
          if (this.tunnelSocket() !== tunnel) return this.offlineResponse();
          return this.openVisitorWebSocket(request, url, tunnel, target);
        }
        const lookup = await sessionLookup(this.env.DB, token!);
        if (lookup.status === "revoked") {
          return new Response("Sign in required\n", {
            status: 401,
            headers: { [SESSION_REVOKED_HEADER]: "1" },
          });
        }
        const session = lookup.status === "active" ? lookup.session : null;
        if (
          !session ||
          session.serverId !== serverId ||
          session.target !== (target ?? null)
        ) {
          return new Response("Sign in required\n", { status: 401 });
        }
        if (this.revocationEpoch !== epoch) continue;
        if (this.tunnelSocket() !== tunnel) return this.offlineResponse();
        const seenHash = session.target === null ? session.tokenHash : undefined;
        const response = this.openVisitorWebSocket(request, url, tunnel, target, session.id, seenHash);
        if (seenHash) {
          void markSessionSeenByHash(this.env.DB, seenHash).catch(() => {});
        }
        return response;
      }
      return new Response("Could not verify phone sign-in\n", { status: 503 });
    } catch {
      return new Response("Could not verify phone sign-in\n", { status: 503 });
    }
  }

  private tunnelSocket(): WebSocket | null {
    const sockets = this.state.getWebSockets(TUNNEL_TAG);
    for (let i = sockets.length - 1; i >= 0; i--) {
      const ws = sockets[i];
      if (ws.readyState !== WS_READY_STATE_OPEN) continue;
      const { connectedAt = 0, mac, protocolVersion = 0 } = tunnelInfo(ws);
      const lastPing = this.state.getWebSocketAutoResponseTimestamp(ws)?.getTime() ?? 0;
      const lastHeard = Math.max(connectedAt, lastPing, this.lastFrameAt);
      const silentMs = Date.now() - lastHeard;
      if (silentMs <= (protocolVersion >= 2 ? FAST_HEARTBEAT_STALE_MS : HEARTBEAT_STALE_MS)) return ws;
      console.log({ event: "tunnel_silent_dropped", mac, silentSeconds: Math.round(silentMs / 1000) });
      // Counted from when the Mac was last heard, so a sleeping Mac answers "offline" at once.
      this.droppedAt ||= lastHeard;
      try {
        ws.close(1011, "heartbeat timed out");
      } catch {}
    }
    return null;
  }

  private trySend(
    tunnel: WebSocket,
    data: ArrayBuffer | ArrayBufferView | string,
  ): boolean {
    try {
      tunnel.send(data);
      return true;
    } catch {
      return false;
    }
  }

  private offlineResponse(): Response {
    return new Response(
      "cloudroom: this Mac is offline\n",
      {
        status: 503,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          [TUNNEL_OFFLINE_HEADER]: "1",
          [LEGACY_TUNNEL_OFFLINE_HEADER]: "1",
        },
      },
    );
  }

  /** "Last online" for the offline page, written when the Mac connects and when it drops. */
  private async markPresence(serverId: string | undefined): Promise<void> {
    if (!serverId) return;
    try {
      await markServerSeen(this.env.DB, serverId);
    } catch {}
  }

  /** Older relays set a 50 s presence alarm. One may still fire once after a deploy; let it end without rescheduling. */
  async alarm(): Promise<void> {}

  private acceptTunnel(
    request: Request,
    serverId: string | null,
    protocolVersion: number,
  ): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    for (const existing of this.state.getWebSockets(TUNNEL_TAG)) {
      try {
        existing.close(1000, "replaced by a new tunnel connection");
      } catch {}
    }
    this.abandonStreams("tunnel reconnected mid-request", "tunnel reconnected", true);
    void this.markPresence(serverId ?? undefined);
    const mac = new URL(request.url).hostname.split(".")[0];
    console.log({ event: "tunnel_connected", mac });
    if (this.droppedAt) {
      console.log({ event: "tunnel_gap", mac, gapMs: Date.now() - this.droppedAt, waiting: this.gapWaiters.size });
      this.droppedAt = 0;
    }
    const pair = new WebSocketPair();
    pair[1].serializeAttachment({
      connectedAt: Date.now(),
      mac,
      ...(serverId ? { serverId } : {}),
      protocolVersion,
    } satisfies TunnelInfo);
    this.state.acceptWebSocket(pair[1], [TUNNEL_TAG]);
    this.resendHeld(pair[1]);
    this.releaseWaiters(pair[1]);
    if (this.signalPending) this.signalThreads();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** Accepts a Mac-off PWA's or background helper's live-events WebSocket (keyed by account DO `phone:<userId>`).
   *  Hibernatable: zero idle cost. */
  private acceptPhoneEvents(request: Request, tag = PHONE_EVENT_TAG): Response {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 426 });
    }
    const sessionId = request.headers.get(PHONE_SESSION_ID_HEADER);
    const pair = new WebSocketPair();
    const tags = sessionId ? [tag, `session:${sessionId}`] : [tag];
    pair[1].serializeAttachment({ kind: tag, ...(sessionId ? { sessionId } : {}) });
    this.state.acceptWebSocket(pair[1], tags);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  private phoneSignalAt = 0;
  private phoneSignalTimer: ReturnType<typeof setTimeout> | null = null;
  /** Pushes a lightweight `threads-changed` event to all connected Mac-off PWAs on this account (max 1/s). */
  private signalPhones(): void {
    const sockets = this.state.getWebSockets(PHONE_EVENT_TAG);
    if (sockets.length === 0) return;
    const wait = this.phoneSignalAt + SIGNAL_EVERY_MS - Date.now();
    if (wait > 0) {
      this.phoneSignalTimer ??= setTimeout(() => { this.phoneSignalTimer = null; this.signalPhones(); }, wait);
      return;
    }
    this.phoneSignalAt = Date.now();
    const payload = JSON.stringify({ type: "threads-changed", at: this.phoneSignalAt });
    for (const socket of sockets) {
      try {
        socket.send(payload);
      } catch {}
    }
  }

  /** In memory only: an evicted object forgets a signal, and the app also fetches after every reconnect. */
  private signalPending = false;
  private signalAt = 0;
  private signalTimer: ReturnType<typeof setTimeout> | null = null;
  /** Tells the Mac its account's Cloud threads changed (#237): at most once a second, and a burst always ends with one,
   *  so its last change is never left for the hourly check. With no tunnel, the next tunnel gets it. */
  private signalThreads(): void {
    const tunnel = this.tunnelSocket();
    if (!tunnel) { this.signalPending = true; return; }
    const wait = this.signalAt + SIGNAL_EVERY_MS - Date.now();
    if (wait > 0) {
      this.signalTimer ??= setTimeout(() => { this.signalTimer = null; this.signalThreads(); }, wait);
      return;
    }
    this.signalPending = false;
    this.signalAt = Date.now();
    const url = new URL(`https://${tunnelInfo(tunnel).mac ?? "mac"}.${this.env.BASE_DOMAIN}${SIGNAL_PATH}`);
    // The JSON content type is required: the app answers 415 to any other POST under /api/v1/cloudroom.
    void Promise.resolve(this.relay(new Request(url, { method: "POST", headers: { [RELAY_SIGNAL_HEADER]: "threads", "content-type": "application/json" } }), url, tunnel))
      .then((response) => response.body?.cancel(), () => {});
  }

  /** Tells an online Mac that a new phone or other Mac just signed in to it over Connect. */
  private signalSessionConnected(info: { label: string; kind: "phone" | "mac"; at: number }): void {
    const tunnel = this.tunnelSocket();
    if (!tunnel) return;
    const url = new URL(`https://${tunnelInfo(tunnel).mac ?? "mac"}.${this.env.BASE_DOMAIN}${SESSION_CONNECTED_PATH}`);
    void Promise.resolve(
      this.relay(
        new Request(url, {
          method: "POST",
          headers: { [RELAY_SIGNAL_HEADER]: "session-connected", "content-type": "application/json" },
          body: JSON.stringify(info),
        }),
        url,
        tunnel,
      ),
    ).then((response) => response.body?.cancel(), () => {});
  }

  /** Closes only visitor WebSockets belonging to one revoked session, leaving other devices connected. */
  private revokeSessionVisitors(sessionId: string): void {
    const tunnel = this.tunnelSocket();
    for (const visitor of this.state.getWebSockets(`session:${sessionId}`)) {
      const tags = this.state.getTags(visitor);
      if (tunnel && !tags.includes(PHONE_EVENT_TAG)) {
        const { streamId } = visitor.deserializeAttachment() as { streamId: number };
        this.trySend(tunnel, encodeFrame({
          type: "close-stream", streamId, code: 1000, reason: "session revoked",
        }));
      }
      try {
        visitor.close(tags.includes(PHONE_EVENT_TAG) ? 1000 : 1001, "session revoked");
      } catch {}
    }
  }

  private openVisitorWebSocket(
    request: Request,
    url: URL,
    tunnel: WebSocket,
    target: string | undefined,
    sessionId?: string,
    tokenHash?: string,
  ): Response {
    const streamId = this.nextStreamId++;
    const protocols =
      request.headers
        .get("sec-websocket-protocol")
        ?.split(",")
        .map((p) => p.trim())
        .filter(Boolean) ?? [];

    const opened = this.trySend(
      tunnel,
      encodeFrame({
        type: "open-ws",
        streamId,
        path: url.pathname + url.search,
        headers: forwardableHeaders(request.headers),
        protocols,
        ...(target !== undefined ? { target } : {}),
      }),
    );
    if (!opened) return this.offlineResponse();

    const pair = new WebSocketPair();
    pair[1].serializeAttachment({
      streamId,
      ...(tokenHash ? { tokenHash } : {}),
    });
    const tags = sessionId ? [`visitor:${streamId}`, `session:${sessionId}`] : [`visitor:${streamId}`];
    this.state.acceptWebSocket(pair[1], tags);

    const responseHeaders = new Headers();
    if (protocols.length > 0) {
      responseHeaders.set("sec-websocket-protocol", protocols[0]);
    }
    return new Response(null, {
      status: 101,
      webSocket: pair[0],
      headers: responseHeaders,
    });
  }

  private async proxyHttp(
    request: Request,
    url: URL,
    tunnel: WebSocket,
    target: string | undefined,
    waited = false,
  ): Promise<Response> {
    const token = request.headers.get(TUNNEL_SESSION_HEADER);
    const tokenHash = token ? await sha256Hex(token) : undefined;
    // A request that waited for the Mac: its sign-in may have ended meanwhile, when there was no stream to close yet.
    // Checked right before the stream is listed, so a later revoke finds it.
    if (waited && token) {
      const lookup = await sessionLookup(this.env.DB, token).catch(() => null);
      if (!lookup) return new Response("Could not verify phone sign-in\n", { status: 503 });
      if (lookup.status !== "active") {
        return new Response("Sign in required\n", { status: 401, headers: lookup.status === "revoked" ? { [SESSION_REVOKED_HEADER]: "1" } : {} });
      }
    }
    const streamId = this.nextStreamId++;
    const hasBody = request.body !== null;
    const open: OpenHttp = {
      type: "open-http",
      streamId,
      method: request.method,
      path: url.pathname + url.search,
      headers: forwardableHeaders(request.headers),
      hasBody,
      ...(target !== undefined ? { target } : {}),
    };

    const headTimeoutMs = isStaticAppRequest(request, url, target)
      ? APP_SHELL_HEAD_TIMEOUT_MS
      : RESP_HEAD_TIMEOUT_MS;
    const responsePromise = new Promise<Response>((resolve) => {
      const deadline = Date.now() + headTimeoutMs;
      this.pendingHttp.set(streamId, {
        resolve,
        writer: null,
        writeChain: Promise.resolve(),
        timeout: this.headDeadline(streamId, deadline),
        deadline,
        resend: !hasBody && (request.method === "GET" || request.method === "HEAD") ? open : null,
        held: false,
        tokenHash,
        isHead: request.method === "HEAD",
      });
    });

    const opened = this.trySend(tunnel, encodeFrame(open));
    if (!opened) {
      const entry = this.pendingHttp.get(streamId);
      if (entry) {
        this.pendingHttp.delete(streamId);
        clearTimeout(entry.timeout);
      }
      return this.offlineResponse();
    }

    if (hasBody) {
      void this.pumpRequestBody(streamId, request.body!, tunnel);
    }
    return responsePromise;
  }

  private headDeadline(streamId: number, deadline: number): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      this.failHttpStream(streamId, 504, "timed out waiting for the tunnel client");
    }, Math.max(0, deadline - Date.now()));
  }

  /** Sends held reads again on the new tunnel, under new stream ids, so late frames from the old tunnel are ignored. */
  private resendHeld(tunnel: WebSocket): void {
    for (const [oldId, entry] of [...this.pendingHttp]) {
      if (!entry.held || !entry.resend) continue;
      const streamId = this.nextStreamId++;
      const open = { ...entry.resend, streamId };
      this.pendingHttp.delete(oldId);
      clearTimeout(entry.timeout);
      this.pendingHttp.set(streamId, { ...entry, held: false, resend: null, timeout: this.headDeadline(streamId, entry.deadline) });
      console.log({ event: "tunnel_request_resent", path: open.path.split("?")[0] });
      if (!this.trySend(tunnel, encodeFrame(open))) this.failHttpStream(streamId, 502, "tunnel reconnected mid-request");
    }
  }

  private async pumpRequestBody(
    streamId: number,
    body: ReadableStream<Uint8Array>,
    tunnel: WebSocket,
  ): Promise<void> {
    try {
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (let offset = 0; offset < value.length; offset += 1024 * 1024) {
          const sent = this.trySend(
            tunnel,
            encodeFrame({
              type: "body-chunk",
              streamId,
              data: value.subarray(offset, offset + 1024 * 1024),
            }),
          );
          if (!sent) return;
        }
      }
      this.trySend(tunnel, encodeFrame({ type: "body-end", streamId }));
    } catch {
      this.trySend(
        tunnel,
        encodeFrame({
          type: "close-stream",
          streamId,
          code: 1011,
          reason: "request body error",
        }),
      );
    }
  }

  /** With `hold`, unanswered reads wait for the next tunnel instead of failing (until their own deadline). */
  private abandonStreams(httpReason: string, wsReason: string, hold = false): void {
    const tunnel = this.tunnelSocket();
    for (const [streamId, entry] of [...this.pendingHttp]) {
      if (hold && entry.resend && !entry.writer) {
        entry.held = true;
        continue;
      }
      if (tunnel) {
        this.trySend(tunnel, encodeFrame({
          type: "close-stream", streamId, code: 1000, reason: httpReason,
        }));
      }
      this.failHttpStream(streamId, 502, httpReason);
    }
    for (const visitor of this.state.getWebSockets()) {
      const tags = this.state.getTags(visitor);
      if (!tags.includes(TUNNEL_TAG) && !tags.includes(PHONE_EVENT_TAG)) {
        if (tunnel) {
          const { streamId } = visitor.deserializeAttachment() as { streamId: number };
          this.trySend(tunnel, encodeFrame({
            type: "close-stream", streamId, code: 1000, reason: wsReason,
          }));
        }
        try {
          visitor.close(1001, wsReason);
        } catch {}
      }
    }
  }

  private failHttpStream(
    streamId: number,
    status: number,
    message: string,
  ): void {
    const entry = this.pendingHttp.get(streamId);
    if (!entry) return;
    this.pendingHttp.delete(streamId);
    clearTimeout(entry.timeout);
    if (entry.writer) {
      void entry.writeChain
        .then(() => entry.writer?.abort(message))
        .catch(() => {});
    } else {
      entry.resolve(
        new Response(`cloudroom: ${message}\n`, {
          status,
          headers: { "content-type": "text/plain; charset=utf-8", [TUNNEL_ERROR_HEADER]: "1" },
        }),
      );
    }
  }

  private cancelHttpStream(streamId: number, message: string): void {
    const entry = this.pendingHttp.get(streamId);
    if (!entry) return;
    this.pendingHttp.delete(streamId);
    clearTimeout(entry.timeout);
    const tunnel = this.tunnelSocket();
    if (!tunnel) return;
    this.trySend(
      tunnel,
      encodeFrame({
        type: "close-stream",
        streamId,
        code: 1000,
        reason: message,
      }),
    );
  }

  webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): void {
    if (ws.readyState !== WS_READY_STATE_OPEN) return;
    const tags = this.state.getTags(ws);
    if (tags.includes(PHONE_EVENT_TAG)) return;
    if (tags.includes(TUNNEL_TAG)) {
      this.lastFrameAt = Date.now();
      if (typeof message === "string") return;
      if (this.lastFrameAt - this.lastHeardSentAt >= HEARD_EVERY_MS) {
        this.lastHeardSentAt = this.lastFrameAt;
        try {
          ws.send(HEARTBEAT_RESPONSE);
        } catch {}
      }
      this.onTunnelFrame(decodeFrame(message));
      return;
    }
    const attachment = ws.deserializeAttachment() as { streamId: number; tokenHash?: string };
    if (attachment.tokenHash) {
      void markSessionSeenByHash(this.env.DB, attachment.tokenHash).catch(() => {});
    }
    const tunnel = this.tunnelSocket();
    if (!tunnel) {
      ws.close(1011, "tunnel disconnected");
      return;
    }
    const isBinary = typeof message !== "string";
    const sent = this.trySend(
      tunnel,
      encodeFrame({
        type: "ws-data",
        streamId: attachment.streamId,
        isBinary,
        data: isBinary
          ? new Uint8Array(message)
          : new TextEncoder().encode(message),
      }),
    );
    if (!sent) ws.close(1011, "tunnel disconnected");
  }

  private onTunnelFrame(frame: Frame): void {
    switch (frame.type) {
      case "resp-head": {
        const entry = this.pendingHttp.get(frame.streamId);
        if (!entry) return;
        clearTimeout(entry.timeout);
        entry.resend = null;
        const headers = frame.headers.filter(
          ([name]) => !HOP_HEADERS.has(name.toLowerCase()),
        );
        if (
          frame.status === 204 ||
          frame.status === 205 ||
          frame.status === 304
        ) {
          this.pendingHttp.delete(frame.streamId);
          entry.resolve(new Response(null, { status: frame.status, headers }));
          return;
        }
        // A known length rides along, so a body cut short mid-relay fails at the visitor instead of ending as a clean 200 (#4103).
        const length = entry.isHead ? null : declaredLength(headers);
        const { readable, writable } =
          length === null
            ? new TransformStream<Uint8Array, Uint8Array>()
            : new FixedLengthStream(length);
        let response: Response;
        try {
          response = relayedResponse(readable, frame.status, headers);
        } catch {
          this.pendingHttp.delete(frame.streamId);
          entry.resolve(
            new Response(
              `cloudroom: unrelayable origin response (status ${frame.status})\n`,
              {
                status: 502,
                headers: { "content-type": "text/plain; charset=utf-8" },
              },
            ),
          );
          return;
        }
        entry.writer = writable.getWriter();
        void entry.writer.closed.catch(() => {
          this.cancelHttpStream(
            frame.streamId,
            "visitor canceled response body",
          );
        });
        entry.resolve(response);
        return;
      }
      case "body-chunk": {
        const entry = this.pendingHttp.get(frame.streamId);
        if (!entry?.writer) return;
        const copy = frame.data.slice();
        entry.writeChain = entry.writeChain
          .then(() => entry.writer!.write(copy))
          .catch(() => {});
        return;
      }
      case "body-end": {
        const entry = this.pendingHttp.get(frame.streamId);
        if (!entry) return;
        this.pendingHttp.delete(frame.streamId);
        entry.writeChain = entry.writeChain
          .then(() => entry.writer?.close())
          .catch(() => {});
        return;
      }
      case "close-stream": {
        if (this.pendingHttp.has(frame.streamId)) {
          this.failHttpStream(
            frame.streamId,
            502,
            `tunnel client aborted: ${frame.reason}`,
          );
        } else {
          try {
            this.visitorSocket(frame.streamId)?.close(
              safeCloseCode(frame.code),
              frame.reason,
            );
          } catch {}
        }
        return;
      }
      case "ws-data": {
        const visitor = this.visitorSocket(frame.streamId);
        if (!visitor) return;
        try {
          visitor.send(
            frame.isBinary ? frame.data : new TextDecoder().decode(frame.data),
          );
        } catch {}
        return;
      }
      case "ws-open-ack":
        return;
      case "open-http":
      case "open-ws":
        return;
    }
  }

  private visitorSocket(streamId: number): WebSocket | null {
    return this.state.getWebSockets(`visitor:${streamId}`)[0] ?? null;
  }

  webSocketClose(ws: WebSocket, code: number, reason: string): void {
    const tags = this.state.getTags(ws);
    if (tags.includes(PHONE_EVENT_TAG)) {
      try {
        ws.close(safeCloseCode(code), reason);
      } catch {}
      return;
    }
    if (tags.includes(TUNNEL_TAG)) {
      const { connectedAt, mac, serverId } = tunnelInfo(ws);
      const connectedSeconds = connectedAt ? Math.round((Date.now() - connectedAt) / 1000) : null;
      console.log({ event: "tunnel_closed", mac, code, reason, connectedSeconds });
      if (this.tunnelSocket() !== null) return;
      // A normal close (1000) was on purpose, such as a Mac that signed out. Anything else is a drop.
      if (code === 1000) this.droppedAt = 0;
      else this.droppedAt ||= Date.now();
      void this.markPresence(serverId);
      this.abandonStreams(
        "tunnel disconnected mid-request",
        "tunnel disconnected",
        true,
      );
      return;
    }
    const attachment = ws.deserializeAttachment() as { streamId: number };
    const tunnel = this.tunnelSocket();
    if (tunnel) {
      this.trySend(
        tunnel,
        encodeFrame({
          type: "close-stream",
          streamId: attachment.streamId,
          code: safeCloseCode(code),
          reason,
        }),
      );
    }
    try {
      ws.close(safeCloseCode(code), reason);
    } catch {}
  }

  webSocketError(ws: WebSocket): void {
    this.webSocketClose(ws, 1011, "socket error");
  }
}

function safeCloseCode(code: number): number {
  return code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
}
