import { lookup as dnsLookup } from "node:dns";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";

export type MarketplaceFetch = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export const MARKETPLACE_FETCH_TIMEOUT_MS = 10_000;
export const MARKETPLACE_PACKUMENT_MAX_BYTES = 8 * 1024 * 1024;

type DnsRecord = { address: string; family: number };
type DnsResolver = (
  hostname: string,
  cb: (err: NodeJS.ErrnoException | null, addrs: readonly DnsRecord[]) => void,
) => void;

const toBlockList = (family: "ipv4" | "ipv6", cidrs: string): BlockList => {
  const list = new BlockList();
  for (const cidr of cidrs.split(",")) {
    const [net, prefix] = cidr.split("/");
    list.addSubnet(net, Number(prefix), family);
  }
  return list;
};

// Keep IPv4 and IPv6 lists separate: Node's BlockList maps IPv4 lookups onto
// ::ffff:0:0/96 when both families share a single BlockList.
const ipv4Deny = toBlockList(
  "ipv4",
  "0.0.0.0/8,10.0.0.0/8,100.64.0.0/10,127.0.0.0/8,169.254.0.0/16,172.16.0.0/12,192.0.0.0/24,192.0.2.0/24,192.168.0.0/16,198.18.0.0/15,198.51.100.0/24,203.0.113.0/24,224.0.0.0/4,240.0.0.0/4",
);
const ipv6Deny = toBlockList(
  "ipv6",
  "::/128,::1/128,::ffff:0:0/96,64:ff9b::/96,100::/64,2001:2::/48,2001:db8::/32,fc00::/7,fe80::/10,ff00::/8",
);

const NO_BODY_STATUS = new Set([204, 205, 304]);

export function assertPublicMarketplaceAddress(address: string): void {
  const family = isIP(address);
  if (family === 0) {
    throw new Error(`marketplace host resolved to invalid address ${address}`);
  }
  const blocked =
    family === 4
      ? ipv4Deny.check(address, "ipv4")
      : ipv6Deny.check(address, "ipv6");
  if (blocked) {
    throw new Error(
      `marketplace host resolved to non-public address ${address}`,
    );
  }
}

export function assertPublicMarketplaceUrl(input: string): URL {
  const url = new URL(input);
  if (url.protocol !== "https:") {
    throw new Error("marketplace requests require an https URL");
  }
  if (url.username || url.password) {
    throw new Error("marketplace URLs cannot contain credentials");
  }
  if (url.port && url.port !== "443") {
    throw new Error("marketplace requests require the standard https port 443");
  }
  const host = url.hostname
    .replace(/^\[|\]$/gu, "")
    .replace(/\.$/u, "")
    .toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) {
    throw new Error(`marketplace host ${host} is not public`);
  }
  if (isIP(host) !== 0) assertPublicMarketplaceAddress(host);
  return url;
}

const systemDns: DnsResolver = (host, cb) =>
  dnsLookup(host, { all: true, verbatim: true }, (err, addrs) =>
    cb(err, addrs),
  );

export function createPublicMarketplaceLookup(
  resolveDns: DnsResolver = systemDns,
): LookupFunction {
  return (hostname, options, cb) => {
    resolveDns(hostname, (err, addrs) => {
      if (err) {
        cb(err, "", 0);
        return;
      }
      try {
        const first = addrs[0];
        if (!first) {
          throw new Error(`marketplace host ${hostname} has no addresses`);
        }
        for (const entry of addrs)
          assertPublicMarketplaceAddress(entry.address);
        if (options.all) cb(null, [...addrs]);
        else cb(null, first.address, first.family);
      } catch (e) {
        cb(e instanceof Error ? e : new Error(String(e)), "", 0);
      }
    });
  };
}

const publicLookup = createPublicMarketplaceLookup();

export const publicMarketplaceFetch: MarketplaceFetch = async (input, init) => {
  const url = assertPublicMarketplaceUrl(input);
  if (init.body != null) {
    throw new Error("marketplace requests cannot contain a body");
  }
  return new Promise<Response>((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: init.method ?? "GET",
        headers: Object.fromEntries(new Headers(init.headers)),
        lookup: publicLookup,
        ...(init.signal != null ? { signal: init.signal } : {}),
      },
      (res) => {
        const status = res.statusCode;
        if (status === undefined) {
          res.destroy();
          reject(new Error("marketplace response has no HTTP status"));
          return;
        }
        const headers = new Headers();
        for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
          const k = res.rawHeaders[i];
          const v = res.rawHeaders[i + 1];
          if (k !== undefined && v !== undefined) headers.append(k, v);
        }
        if (NO_BODY_STATUS.has(status)) {
          res.resume();
          resolve(new Response(null, { status, headers }));
          return;
        }
        resolve(
          new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, {
            status,
            headers,
          }),
        );
      },
    );
    req.once("error", reject);
    req.end();
  });
};

export const marketplaceErrorMessage = (error: unknown): string =>
  error instanceof DOMException && error.name === "TimeoutError"
    ? `request timed out after ${MARKETPLACE_FETCH_TIMEOUT_MS}ms`
    : error instanceof Error
      ? error.message
      : String(error);

export async function boundedResponseBytes(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw new Error(`${label} exceeds ${maxBytes} bytes`);
  }
  if (!response.body) return new Uint8Array();

  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new Error(`${label} exceeds ${maxBytes} bytes`);
    }
    chunks.push(chunk);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export async function boundedResponseJson(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<unknown> {
  const bytes = await boundedResponseBytes(response, maxBytes, label);
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    throw new Error(
      `${label} is not valid JSON: ${marketplaceErrorMessage(error)}`,
    );
  }
}
