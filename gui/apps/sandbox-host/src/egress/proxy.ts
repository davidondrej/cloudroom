// The only way out of a sandbox: an HTTP proxy on the isolated network's gateway. A request names a host; the host
// must be on the sandbox owner's allowlist, and what it resolves to must be a public address.
import { lookup } from "node:dns/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { BlockList, connect, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { endToEnd } from "../proxy.js";
import type { User } from "../users.js";
import type { Blocked, BlockLog } from "./blocked.js";
import { PATTERN, type Policy } from "./policy.js";

const CONNECT_TIMEOUT_MS = 10_000;

const refused = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  refused.addSubnet(net, bits, "ipv4");
}
for (const [net, bits] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  refused.addSubnet(net, bits, "ipv6");
}
const tailnet = new BlockList();
tailnet.addSubnet("100.64.0.0", 10, "ipv4");

/** An IPv4-mapped IPv6 address is judged as the IPv4 address it holds. */
function plain(ip: string): { address: string; family: "ipv4" | "ipv6" } {
  const lower = ip.toLowerCase();
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower)?.[1];
  if (dotted) return { address: dotted, family: "ipv4" };
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex) {
    const high = parseInt(hex[1]!, 16);
    const low = parseInt(hex[2]!, 16);
    return {
      address: [high >> 8, high & 255, low >> 8, low & 255].join("."),
      family: "ipv4",
    };
  }
  return { address: ip, family: isIP(ip) === 6 ? "ipv6" : "ipv4" };
}

/** False for loopback, private, link-local, tailnet, metadata and other addresses a sandbox must not reach. */
export function isPublic(ip: string): boolean {
  const { address, family } = plain(ip);
  return !refused.check(address, family);
}

export function isTailnet(ip: string): boolean {
  const { address, family } = plain(ip);
  return family === "ipv4" && tailnet.check(address, "ipv4");
}

const dnsLookupAll = async (host: string): Promise<string[]> =>
  (await lookup(host, { all: true })).map((each) => each.address);

type Parsed = { host: string; port: number };

export class EgressProxy {
  private server: Server | null = null;
  private readonly sockets = new Set<Duplex>();

  private readonly resolve: (host: string) => Promise<string[]>;
  private readonly publicCheck: (ip: string) => boolean;
  private readonly dialTo: (address: string, port: number) => Socket;

  /** `hooks` are for tests: a resolver, an address check, and where a dial really goes. */
  constructor(
    private readonly lookupOwner: (sourceIp: string) => User | null,
    private readonly policy: Policy,
    private readonly blocked: BlockLog,
    hooks: {
      resolve?: (host: string) => Promise<string[]>;
      publicCheck?: (ip: string) => boolean;
      connect?: (address: string, port: number) => Socket;
    } = {},
  ) {
    this.resolve = hooks.resolve ?? dnsLookupAll;
    this.publicCheck = hooks.publicCheck ?? isPublic;
    this.dialTo = hooks.connect ?? ((host, port) => connect({ host, port }));
  }

  listen(address: string, port: number): Promise<void> {
    const server = createServer((req, res) => void this.plain(req, res));
    server.on("connect", (req, socket: Duplex, head) => {
      void this.tunnel(req, socket as Socket, head);
    });
    // Streams stay open as long as the agent's download does.
    server.requestTimeout = 0;
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, address, () => resolve());
    });
  }

  /** The port it listens on, for tests that ask for port 0. */
  get port(): number {
    const address = this.server?.address();
    return address && typeof address === "object" ? address.port : 0;
  }

  close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    return new Promise((resolve) =>
      this.server ? this.server.close(() => resolve()) : resolve(),
    );
  }

  private owner(ip: string | undefined): User | null {
    if (!ip) return null;
    const user = this.lookupOwner(plain(ip).address);
    return user && !user.disabled ? user : null;
  }

  /** The addresses to dial, or the reason there are none. Null reason means refuse as unlisted. */
  private async check(
    user: User,
    target: Parsed,
    port: number,
  ): Promise<{ addresses: string[] } | { reason: Blocked["reason"] }> {
    const { host } = target;
    const fail = (reason: Blocked["reason"]) => {
      this.blocked.add(user.id, {
        at: Date.now(),
        host,
        port: target.port,
        reason,
      });
      return { reason };
    };
    if (target.port !== port) return fail("port");
    if (isIP(host) !== 0 || host.includes("*") || !PATTERN.test(host)) {
      return fail("invalid");
    }
    if (!this.policy.allowed(user, host)) return fail("not-listed");
    let addresses: string[];
    try {
      addresses = await this.resolve(host);
    } catch {
      return { addresses: [] };
    }
    const tailnetOk = this.policy.allowedTailnet(user, host);
    const usable = addresses.filter(
      (ip) => this.publicCheck(ip) || (isTailnet(ip) && tailnetOk),
    );
    return usable.length ? { addresses: usable } : fail("private");
  }

  private async tunnel(
    req: IncomingMessage,
    client: Socket,
    head: Buffer,
  ): Promise<void> {
    client.on("error", () => client.destroy());
    const user = this.owner(client.remoteAddress);
    if (!user) return deny(client, "unknown", "your sandbox");
    const target = parseHostPort(req.url ?? "", 443);
    if (!target) return deny(client, "unknown", "that address");
    const result = await this.check(user, target, 443);
    if (!("addresses" in result))
      return deny(client, result.reason, target.host);
    const upstream = await this.dial(result.addresses, 443);
    if (!upstream) {
      client.end("HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n");
      return;
    }
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    client.pipe(upstream).pipe(client);
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    this.sockets.add(upstream);
    upstream.on("close", () => this.sockets.delete(upstream));
  }

  /** The first address that answers within 10 s, or null. */
  private async dial(
    addresses: string[],
    port: number,
  ): Promise<Socket | null> {
    for (const address of addresses) {
      const socket = await new Promise<Socket | null>((resolve) => {
        const attempt = this.dialTo(address, port);
        attempt.setTimeout(CONNECT_TIMEOUT_MS, () => {
          attempt.destroy();
          resolve(null);
        });
        attempt.once("connect", () => {
          attempt.setTimeout(0);
          resolve(attempt);
        });
        attempt.once("error", () => resolve(null));
      });
      if (socket) return socket;
    }
    return null;
  }

  private async plain(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const user = this.owner(req.socket.remoteAddress);
    const send = (status: number, body: string) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(status, {
        "content-type": "text/plain",
        "content-length": Buffer.byteLength(body),
        connection: "close",
      });
      res.end(body);
    };
    if (!user) return send(403, "sandbox-host: unknown sandbox\n");
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      return send(400, "sandbox-host: use an http:// address\n");
    }
    if (url.protocol !== "http:") {
      return send(400, "sandbox-host: use an http:// address\n");
    }
    const target = {
      host: url.hostname.toLowerCase(),
      port: Number(url.port || 80),
    };
    const result = await this.check(user, target, 80);
    if (!("addresses" in result)) {
      return send(
        403,
        `sandbox-host: ${target.host} is not on your allowlist\n`,
      );
    }
    const upstream = httpRequest({
      host: result.addresses[0]!,
      port: 80,
      method: req.method,
      path: `${url.pathname}${url.search}`,
      headers: { ...endToEnd(req.headers), host: url.host },
      timeout: CONNECT_TIMEOUT_MS,
    });
    upstream.on("response", (answer) => {
      res.writeHead(answer.statusCode ?? 502, endToEnd(answer.headers));
      answer.pipe(res);
      answer.on("error", () => res.destroy());
    });
    upstream.on("timeout", () => upstream.destroy());
    upstream.on("error", () =>
      send(502, "sandbox-host: the site did not answer\n"),
    );
    res.on("close", () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  }
}

function parseHostPort(text: string, fallback: number): Parsed | null {
  const match = /^([^:\s]+):(\d{1,5})$/.exec(text);
  if (!match)
    return text && /^[^:\s]+$/.test(text)
      ? { host: text.toLowerCase(), port: fallback }
      : null;
  return { host: match[1]!.toLowerCase(), port: Number(match[2]) };
}

function deny(socket: Duplex, reason: string, host: string): void {
  const body = `sandbox-host: ${host} is not on your allowlist\n`;
  socket.end(
    `HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\ncontent-length: ${Buffer.byteLength(body)}\r\nx-sandbox-host-reason: ${reason}\r\nconnection: close\r\n\r\n${body}`,
  );
}
