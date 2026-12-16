// Requests whose Host is <id>.<sandboxDomain> go to that sandbox's Core on the loopback; everything else is the API.
// Core checks its own Bearer token, so the proxy adds no auth of its own.
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import type { SandboxRecord, Sandboxes } from "./sandboxes.js";

/** How often an open upgrade (terminal, preview tunnel) counts as activity. */
export const UPGRADE_ACTIVITY_MS = 60_000;

/** Headers that describe one hop, not the message (RFC 9110 7.6.1). */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** GETs the app and the Mac helper send on a timer: they must not keep a sandbox awake. */
const POLLS = ["/v1/health", "/v1/ready", "/v1/capabilities"];
/** The app reads an open thread's checkout every 10 s without waking it (useCloudroomThreadWorkspace,
 *  `threadWorkspace` with wake off), so looking at a thread is not using it. */
const WORKSPACE_POLL = /^\/v1\/sessions\/[^/]+\/workspace$/;
/** Paths the Mac's helpers use on their own, by any method: the preview helper checks and tunnels every few
 *  seconds, and the app reports Mac access every few minutes. Measured against a live sandbox, 2026-12-14. */
const BACKGROUND = ["/v1/previews", "/v1/mac/helper"];

export type SandboxTarget =
  | { kind: "api" }
  | { kind: "unknown" }
  | { kind: "sandbox"; record: SandboxRecord };

function hostname(host: string | undefined): string {
  if (!host) return "";
  const name = host.startsWith("[")
    ? host.slice(0, host.indexOf("]") + 1)
    : host.replace(/:\d+$/, "");
  return name.toLowerCase().replace(/\.$/, "");
}

/** Where a request goes, by its Host. Any name under the sandbox domain that is not a known sandbox is unknown. */
export function sandboxFor(
  host: string | undefined,
  sandboxes: Sandboxes,
  domain: string,
): SandboxTarget {
  if (!domain) return { kind: "api" };
  const name = hostname(host);
  const suffix = `.${domain.toLowerCase()}`;
  if (!name.endsWith(suffix)) return { kind: "api" };
  const id = name.slice(0, -suffix.length);
  const record = /^[a-f0-9]{20}$/.test(id) ? sandboxes.byId(id) : undefined;
  return record ? { kind: "sandbox", record } : { kind: "unknown" };
}

/** True when a request shows someone is using the sandbox. A preview dev server still keeps its sandbox awake
 *  while it runs, because Core refuses the drain during background jobs (up to the sweeper's 2-hour cap). */
export function isActivity(req: IncomingMessage): boolean {
  const path = (req.url ?? "/").split("?")[0] ?? "/";
  if (BACKGROUND.some((each) => path === each || path.startsWith(`${each}/`))) {
    return false;
  }
  if (req.headers.upgrade) return true;
  if (req.method === "HEAD") return false;
  if (req.method !== "GET") return true;
  if (POLLS.includes(path) || WORKSPACE_POLL.test(path)) return false;
  return !req.headers.accept?.includes("text/event-stream");
}

function touch(req: IncomingMessage, record: SandboxRecord): void {
  if (isActivity(req)) record.lastActive = Date.now();
}

/** Drops hop-by-hop headers, including any the Connection header names. */
export function endToEnd(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const named = new Set(
    String(headers.connection ?? "")
      .split(",")
      .map((each) => each.trim().toLowerCase())
      .filter(Boolean),
  );
  const out: OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(key) || named.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function sendError(res: ServerResponse, status: number, error: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = JSON.stringify({ error });
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

/** 410 with no Cloudroom code: the app takes it as a stale address (staleSandboxAddress in the app's protocol.ts),
 *  forgets it, and wakes the sandbox through the API. A 503 would only make it retry the same address. */
const ASLEEP = "The sandbox is asleep.";
const UNREACHABLE = "The sandbox did not answer.";
export const UNKNOWN_SANDBOX = "No such sandbox.";

/** Streams the request to Core and Core's answer back, unbuffered, so SSE events arrive as Core writes them. */
export function proxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  record: SandboxRecord,
): void {
  if (record.state !== "awake") {
    req.resume();
    return sendError(res, 410, ASLEEP);
  }
  touch(req, record);
  req.socket.setTimeout(0);
  const upstream = httpRequest({
    host: record.address ?? "127.0.0.1",
    port: record.port,
    method: req.method,
    path: req.url,
    headers: {
      ...endToEnd(req.headers),
      host: `${record.address ?? "127.0.0.1"}:${record.port}`,
    },
  });
  upstream.on("response", (answer) => {
    answer.socket.setTimeout(0);
    res.writeHead(answer.statusCode ?? 502, endToEnd(answer.headers));
    res.flushHeaders();
    answer.pipe(res);
    answer.on("error", () => res.destroy());
  });
  upstream.on("error", () => sendError(res, 502, UNREACHABLE));
  // The app closed the request or the stream: stop Core's side too.
  res.on("close", () => {
    if (!res.writableFinished) upstream.destroy();
  });
  req.pipe(upstream);
}

function refuse(socket: Duplex, status: number, reason: string, error: string) {
  const body = JSON.stringify({ error });
  socket.end(
    `HTTP/1.1 ${status} ${reason}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`,
  );
}

/** Joins the upgraded socket to Core's: the request line and headers go first, with Host rewritten. */
export function proxyUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  record: SandboxRecord,
): void {
  if (record.state !== "awake") {
    return refuse(socket, 410, "Gone", ASLEEP);
  }
  touch(req, record);
  const address = record.address ?? "127.0.0.1";
  const upstream = connect(record.port, address);
  const lines = [`${req.method} ${req.url} HTTP/1.1`];
  for (let at = 0; at < req.rawHeaders.length; at += 2) {
    const key = req.rawHeaders[at] ?? "";
    if (key.toLowerCase() === "host") continue;
    lines.push(`${key}: ${req.rawHeaders[at + 1] ?? ""}`);
  }
  lines.push(`Host: ${address}:${record.port}`, "", "");
  upstream.write(lines.join("\r\n"));
  if (head.length) upstream.write(head);
  socket.pipe(upstream).pipe(socket);
  // A terminal in use stays activity while it is open; a preview tunnel never is.
  const active = isActivity(req);
  const keepAwake = setInterval(() => {
    if (active) record.lastActive = Date.now();
  }, UPGRADE_ACTIVITY_MS);
  keepAwake.unref();
  let closed = false;
  /** `answered`: the app got a 502 and its socket closes once that is sent. */
  const close = (answered = false) => {
    if (closed) return;
    closed = true;
    clearInterval(keepAwake);
    upstream.destroy();
    if (!answered) socket.destroy();
  };
  upstream.on("error", () => {
    // Nothing reached the app yet: answer it, as a plain request would get.
    if (upstream.bytesRead === 0 && socket.writable) {
      socket.unpipe(upstream);
      refuse(socket, 502, "Bad Gateway", UNREACHABLE);
      close(true);
      return;
    }
    close();
  });
  socket.on("error", () => close());
  upstream.on("close", () => close());
  socket.on("close", () => close());
}
