import { createHash, generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { Miniflare, Response as MiniflareResponse } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { decodeFrame, encodeFrame, HEARTBEAT_REQUEST, HEARTBEAT_RESPONSE, type Frame } from "@cloudroom/tunnel-contract";
import { OFFLINE_HEADER } from "./pages";
import { GATE_AUTH_HEADER, GATE_MACHINE_ID_HEADER, MACHINE_CREDENTIAL_HEADER, PHONE_SESSION_HEADER, RELAY_SIGNAL_HEADER, SESSION_COOKIE, TUNNEL_SESSION_HEADER, TUNNEL_TARGET_HEADER } from "./protocol-headers";
import worker, { accountSignedOut, parseVisitorHost, readCookie, requestForTunnelDo, returnUrl, unregister, vpsRevoke } from "./worker";
import { DESKTOP_SESSION_TTL_MS, KEEP, MACS_PER_ACCOUNT, SESSION_TTL_MS, createMacSession, createMachine, createShareCode, finishRetireMac, retireStaleMacs, serverByHandle, sha256Hex } from "./store";

type ClientWebSocket = NonNullable<
  Awaited<ReturnType<Miniflare["dispatchFetch"]>>["webSocket"]
>;

const BASE = "cloudroom.test";
const INSTALL_ID = "0123456789abcdef0123456789abcdef";
const DESKTOP_AUTH = `Basic ${Buffer.from("user:token").toString("base64")}`;
const HTML = { accept: "text/html" };
const DIGEST = "a".repeat(64);
const MAC_HEADERS: [string, string][] = [
  ["content-type", "text/html"],
  ["cache-control", "no-store"],
  ["set-cookie", `planted=1; Domain=${BASE}; Path=/`],
  ["clear-site-data", '"cookies"'],
  ["x-room-artifact-sha256", DIGEST],
];
const seen: { path: string; headers: Record<string, string>; target?: string }[] = [];
type Seen = (typeof seen)[number];
const seenWaiters: { match: (entry: Seen) => boolean; resolve: () => void }[] = [];
/** Resolves once the fake Mac has received a request that matches. */
const seenOnce = (match: (entry: Seen) => boolean) =>
  seen.some(match) ? Promise.resolve() : new Promise<void>((resolve) => seenWaiters.push({ match, resolve }));
let website: (request: Request) => MiniflareResponse = () => MiniflareResponse.json({ userId: "user-1" });
let edgeHtml = false;
const proofKeys = generateKeyPairSync("ed25519");
let mf: Miniflare;
let tunnel: ClientWebSocket;
let handle: string;
let credential: string;

async function bundle(): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("./worker.ts", import.meta.url))],
    bundle: true,
    format: "esm",
    target: "esnext",
    conditions: ["workerd", "worker", "browser"],
    write: false,
  });
  return result.outputFiles[0].text;
}

function fetchRelay(url: string, init: RequestInit = {}) {
  return mf.dispatchFetch(url, { redirect: "manual", ...init } as never);
}

// Exercise the real registration route and D1 queries while controlling when the old tunnel closes.
function vpsRegistration(db: D1Database, close: (handle: string) => Promise<Response>) {
  const env = {
    DB: db, BASE_DOMAIN: BASE, WEBSITE_URL: "https://website.test",
    TUNNEL_DO: { idFromName: (handle: string) => handle, get: (handle: string) => ({
      fetch: (request: Request) => {
        expect(new URL(request.url).pathname).toBe("/__control/close");
        return close(handle);
      },
    }) },
  } as unknown as Parameters<typeof worker.fetch>[1];
  return (token: string) => worker.fetch(new Request(`https://${BASE}/api/vps/register`, {
    method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{}",
  }), env, {} as ExecutionContext);
}

async function register(installId = INSTALL_ID) {
  const response = await fetchRelay(`https://${BASE}/api/register`, {
    method: "POST",
    headers: { authorization: DESKTOP_AUTH, "content-type": "application/json" },
    body: JSON.stringify({ installId }),
  });
  if (response.status !== 200) throw new Error(`register ${response.status}: ${await response.text()}`);
  return (await response.json()) as { handle: string; credential: string; serverUrl: string };
}

async function dial(secret: string) {
  return fetchRelay(`https://${handle}.${BASE}/__tunnel?v=1`, {
    headers: { upgrade: "websocket", authorization: `Bearer ${secret}` },
  });
}

function serveMac(ws: ClientWebSocket): void {
  ws.accept();
  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") return;
    const frame = decodeFrame(event.data as ArrayBuffer);
    const send = (out: Frame) => {
      if (ws.readyState === 1) ws.send(new Uint8Array(encodeFrame(out)));
    };
    if (frame.type === "ws-data") {
      send(frame);
      return;
    }
    if (frame.type !== "open-http" && frame.type !== "open-ws") return;
    const asked = Object.fromEntries(frame.headers.map(([k, v]) => [k.toLowerCase(), v]));
    const entry: Seen = { path: frame.path, headers: asked, ...(frame.target ? { target: frame.target } : {}) };
    seen.push(entry);
    for (const waiter of seenWaiters.filter((waiter) => waiter.match(entry))) {
      seenWaiters.splice(seenWaiters.indexOf(waiter), 1);
      waiter.resolve();
    }
    if (frame.type === "open-ws") {
      send({ type: "ws-open-ack", streamId: frame.streamId, protocol: null });
      return;
    }
    if (frame.path === "/hang-html") {
      return;
    }
    if (frame.path === "/install/room-runtime.tgz?cut") {
      send({ type: "resp-head", streamId: frame.streamId, status: 200, headers: [["content-length", "1000"]] });
      send({ type: "body-chunk", streamId: frame.streamId, data: new Uint8Array(400) });
      send({ type: "close-stream", streamId: frame.streamId, code: 1011, reason: "origin reset" });
      return;
    }
    if (frame.path === "/assets/edge-only-bundle.js" || frame.path === "/assets/missing.js") {
      send({ type: "resp-head", streamId: frame.streamId, status: 404, headers: [["content-type", "text/plain"]] });
      send({ type: "body-end", streamId: frame.streamId });
      return;
    }
    if (asked["if-none-match"]) {
      send({ type: "resp-head", streamId: frame.streamId, status: 304, headers: [["etag", asked["if-none-match"]]] });
      send({ type: "body-end", streamId: frame.streamId });
      return;
    }
    const gzip = (asked["accept-encoding"] ?? "").includes("gzip");
    const headers: [string, string][] =
      frame.path.startsWith("/assets/") || frame.path === "/api/v1/cache-probe" || frame.path === "/custom-data"
        ? [["cache-control", "public, max-age=31536000"]]
        : [...MAC_HEADERS];
    if (gzip) headers.push(["content-encoding", "gzip"]);
    send({ type: "resp-head", streamId: frame.streamId, status: 200, headers });
    const body = new TextEncoder().encode(`mac:${frame.target ?? "app"}:${frame.path}`);
    send({ type: "body-chunk", streamId: frame.streamId, data: gzip ? gzipSync(body) : body });
    send({ type: "body-end", streamId: frame.streamId });
  });
}

function cookieFrom(response: { headers: { get(name: string): string | null } }): string {
  const setCookie = response.headers.get("set-cookie") ?? "";
  expect(setCookie).toContain("HttpOnly");
  expect(setCookie).toContain("Secure");
  return setCookie.split(";")[0];
}

/** Simulate a per-Mac session that was already signed in when phone codes were retired. */
async function legacyPhoneCookie(
  server = { handle },
  ttl = SESSION_TTL_MS,
): Promise<string> {
  const db = await mf.getD1Database("DB");
  const token = randomBytes(32).toString("hex");
  const now = Date.now();
  await db.prepare(
    "INSERT INTO session (token_hash, server_id, expires_at, created_at, id, last_seen_at) SELECT ?, id, ?, ?, ?, ? FROM server WHERE handle = ?",
  ).bind(await sha256Hex(token), now + ttl, now, crypto.randomUUID(), now, server.handle).run();
  return `${SESSION_COOKIE}=${token}`;
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: [{ type: "ESModule", path: "/worker.js", contents: await bundle() }],
    modulesRoot: "/",
    scriptPath: "/worker.js",
    compatibilityDate: "2026-06-11",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: { TUNNEL_DO: "TunnelDO" },
    d1Databases: { DB: "relay-test" },
    bindings: {
      BASE_DOMAIN: BASE,
      WEBSITE_URL: "https://website.test",
      CONNECT_SIGNAL_SECRET: "signal-secret",
      // A throwaway key pair: the relay signs phone proofs, the test checks them with the public key only.
      PHONE_PROOF_KEY: proofKeys.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
    },
    serviceBindings: {
      ASSETS: (request: { url: string }) => {
        const pathname = new URL(request.url).pathname;
        // Mirror Cloudflare Workers Static Assets auto-trailing-slash behavior: /index.html redirects 307 to /.
        if (pathname === "/index.html") {
          return new MiniflareResponse(null, { status: 307, headers: { location: "/" } });
        }
        if (edgeHtml && pathname === "/") {
          return new MiniflareResponse("<!doctype html><title>Edge PWA</title>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        if (edgeHtml && pathname === "/assets/edge-only-bundle.js") {
          return new MiniflareResponse("console.log('edge');", {
            status: 200,
            headers: { "content-type": "application/javascript" },
          });
        }
        if (pathname === "/edge-plugins.json") {
          return new MiniflareResponse('{"plugins":[]}', {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (pathname.startsWith("/assets/")) {
          return new MiniflareResponse("Not found", { status: 404 });
        }
        return new MiniflareResponse(`asset:${pathname}`);
      },
    },
    outboundService: (request: unknown) => website(request as Request),
  });
  const db = await mf.getD1Database("DB");
  const migration = ["0001_init.sql", "0002_server_name.sql", "0003_machines.sql", "0004_account_sessions.sql", "0005_vps.sql", "0006_session_device_info.sql", "0007_session_issuer.sql", "0008_share_names.sql"]
    .map((file) => readFileSync(fileURLToPath(new URL(`../migrations/${file}`, import.meta.url)), "utf8"))
    .join(";\n");
  for (const statement of migration.replace(/--.*$/gm, "").split(";")) {
    if (statement.trim()) await db.prepare(statement).run();
  }
  ({ handle, credential } = await register());
  const dialed = await dial(credential);
  if (!dialed.webSocket) throw new Error(`tunnel dial failed: ${dialed.status}`);
  tunnel = dialed.webSocket;
  serveMac(tunnel);
}, 60_000);

afterAll(async () => {
  await mf?.dispose();
});

describe("Cloudroom Connect relay", () => {
  it("asks the website who the Mac belongs to before registering it", async () => {
    website = () => new MiniflareResponse("no", { status: 403 });
    const rejected = await fetchRelay(`https://${BASE}/api/register`, {
      method: "POST",
      headers: { authorization: DESKTOP_AUTH },
      body: JSON.stringify({ installId: INSTALL_ID }),
    });
    expect(rejected.status).toBe(401);
    website = () => MiniflareResponse.json({ userId: "user-1" });
    const unsigned = await fetchRelay(`https://${BASE}/api/register`, {
      method: "POST",
      body: JSON.stringify({ installId: INSTALL_ID }),
    });
    expect(unsigned.status).toBe(401);
  });

  it("keeps the address when the same Mac registers again and retires the old credential", async () => {
    const again = await register();
    expect(again.handle).toBe(handle);
    expect(again.credential).not.toBe(credential);
    expect((await dial(credential)).status).toBe(401);
    credential = again.credential;
    const dialed = await dial(credential);
    expect(dialed.status).toBe(101);
    tunnel.close();
    tunnel = dialed.webSocket!;
    serveMac(tunnel);
  });

  it("gives each of an account's VPSs its own address, and replaces only that VPS's row when it registers again", async () => {
    const db = await mf.getD1Database("DB");
    website = () => MiniflareResponse.json({ userId: "user-vpses" });
    // A VPS row from before an account could have several, keyed by the account.
    await db.prepare("INSERT INTO server (id, user_id, install_id, handle, credential_hash, kind, created_at) VALUES ('legacy-vps', 'user-vpses', 'vps-user-vpses', 'legacyvps', 'hash-legacy-vps', 'vps', ?)")
      .bind(Date.now()).run();
    const registerVps = async (token: string, name: string) => {
      const response = await fetchRelay(`https://${BASE}/api/vps/register`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ name }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as { handle: string; credential: string };
    };
    const rows = async () =>
      (await db.prepare("SELECT handle, name FROM server WHERE user_id = 'user-vpses' AND kind = 'vps' ORDER BY name").all<{ handle: string; name: string | null }>()).results;

    const first = await registerVps("a".repeat(64), "alpha");
    const second = await registerVps("b".repeat(64), "beta");
    expect(first.handle).not.toBe(second.handle);
    expect(await rows()).toEqual([{ handle: first.handle, name: "alpha" }, { handle: second.handle, name: "beta" }]);

    const again = await registerVps("a".repeat(64), "alpha");
    expect(await rows()).toEqual([{ handle: again.handle, name: "alpha" }, { handle: second.handle, name: "beta" }]);
    website = () => MiniflareResponse.json({ userId: "user-1" });
  });

  it("retains a failed VPS close for retry before issuing replacement credentials", async () => {
    const userId = "vps-register-retry";
    const db = await mf.getD1Database("DB");
    const websiteFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ userId }));
    try {
      const attempts: string[] = [];
      let legacyAvailable = false;
      const register = vpsRegistration(db, async (handle) => {
        attempts.push(handle);
        return new Response(null, { status: handle === "oldlegacy" && !legacyAvailable ? 503 : 204 });
      });
      const token = "5".repeat(64);
      const original = await (await register(token)).json() as { handle: string; credential: string };
      const sibling = await (await register("6".repeat(64))).json() as { handle: string; credential: string };
      await db.prepare("INSERT INTO server (id, user_id, install_id, handle, credential_hash, kind, created_at) VALUES (?, ?, ?, ?, ?, 'vps', ?)")
        .bind("old-row", userId, `vps-${userId}`, "oldlegacy", await sha256Hex("old-key"), Date.now()).run();

      const failed = await register(token);
      expect(failed.status).toBe(503);
      expect(await failed.json()).not.toHaveProperty("credential");
      expect(attempts.sort()).toEqual([original.handle, "oldlegacy"].sort());
      const old = await serverByHandle(db, "oldlegacy", true);
      expect(old).not.toBeNull();
      expect(old!.credentialHash).not.toBe(await sha256Hex("old-key"));
      const staleDial = await fetchRelay(`https://${original.handle}.${BASE}/__tunnel?v=2`, {
        headers: { upgrade: "websocket", authorization: `Bearer ${original.credential}` },
      });
      expect(staleDial.status).toBe(401);

      legacyAvailable = true;
      attempts.length = 0;
      const retry = await register(token);
      expect(retry.status).toBe(200);
      expect(attempts).toContain("oldlegacy");
      expect(await serverByHandle(db, "oldlegacy", true)).toBeNull();
      expect(await serverByHandle(db, original.handle, true)).toBeNull();
      const next = await retry.json() as { handle: string; credential: string };
      expect((await serverByHandle(db, next.handle, true))?.credentialHash).toBe(await sha256Hex(next.credential));
      expect((await serverByHandle(db, sibling.handle, true))?.credentialHash).toBe(await sha256Hex(sibling.credential));
    } finally {
      websiteFetch.mockRestore();
    }
  });

  it("keeps the winning VPS registration when an earlier close finishes late", async () => {
    const userId = "vps-register-overlap";
    const db = await mf.getD1Database("DB");
    const websiteFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ userId }));
    try {
      const token = "7".repeat(64);
      const register = vpsRegistration(db, async () => new Response(null, { status: 204 }));
      expect((await register(token)).status).toBe(200);
      let winner: { handle: string; credential: string } | undefined;
      const delayed = vpsRegistration(db, async () => {
        const response = await register(token);
        expect(response.status).toBe(200);
        winner = await response.json() as typeof winner;
        return new Response(null, { status: 204 });
      });
      expect((await delayed(token)).status).toBe(503);
      expect(winner).toBeDefined();
      expect((await serverByHandle(db, winner!.handle, true))?.credentialHash).toBe(await sha256Hex(winner!.credential));
    } finally {
      websiteFetch.mockRestore();
    }
  });

  it("points a signed-out phone to account sign-in", async () => {
    const page = await fetchRelay(`https://${handle}.${BASE}/`, { headers: HTML });
    expect(page.status).toBe(401);
    const html = await page.text();
    expect(html).toContain('href="https://website.test/m"');
    expect(html).not.toContain("<form");
    const api = await fetchRelay(`https://${handle}.${BASE}/api/v1/threads`);
    expect(api.status).toBe(401);
  });

  it("never lets a Mac show a page or set a cookie for a visitor who is not signed in", async () => {
    const mac = `https://${handle}.${BASE}`;
    for (const url of [`${mac}/favicon.html`, `${mac}/manifest.webmanifest`, `https://app.${BASE}/icon-192.png`]) {
      expect(await (await fetchRelay(url)).text()).toBe(`asset:${new URL(url).pathname}`);
    }
    const downloads = {
      "/install.sh": "text/x-shellscript; charset=utf-8",
      "/install/version": "application/json",
      "/install/room-runtime.tgz": "application/gzip",
      "/install/bb-app.tgz": "application/gzip",
    };
    for (const [path, type] of Object.entries(downloads)) {
      const download = await fetchRelay(`${mac}${path}`, { headers: { "accept-encoding": "gzip" } });
      expect(await download.text()).toBe(`mac:app:${path}`);
      expect(Object.fromEntries(download.headers)).toMatchObject({
        "content-type": type,
        "content-security-policy": "sandbox, frame-ancestors 'self'",
        "x-content-type-options": "nosniff",
        "x-room-artifact-sha256": DIGEST,
      });
      expect(download.headers.get("set-cookie")).toBeNull();
      expect(download.headers.get("clear-site-data")).toBeNull();
    }
    const unchanged = await fetchRelay(`${mac}/install/room-runtime.tgz`, { headers: { "if-none-match": '"sha256-1"' } });
    expect(unchanged.status).toBe(304);
    expect(unchanged.headers.get("etag")).toBe('"sha256-1"');
  });

  it("keeps the Mac's content-length on a download, so a body cut short mid-relay fails instead of ending as a clean 200 (#4103)", async () => {
    const download = await fetchRelay(`https://${handle}.${BASE}/install/room-runtime.tgz?cut`);
    expect(download.status).toBe(200);
    expect(download.headers.get("content-length")).toBe("1000");
    await expect(download.arrayBuffer()).rejects.toThrow();
  });

  it("lets no other cloudroom.run address frame the app, a Mac, or a relay page", async () => {
    const appCookie = cookieFrom(await fetchRelay(`https://app.${BASE}/__signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://website.test" },
      body: new URLSearchParams({ token: "a.b.c" }).toString(),
    }));
    const policies: (string | null)[] = [];
    for (const [url, cookie] of [[`https://${handle}.${BASE}/assets/mac.js`, await legacyPhoneCookie()], [`https://app.${BASE}/assets/app.js`, appCookie]]) {
      for (const cache of ["miss", "hit"]) {
        const asset = await fetchRelay(url, { headers: { cookie, "accept-encoding": "gzip" } });
        expect(asset.headers.get("x-room-cache")).toBe(cache);
        expect(await asset.text()).toBe(`mac:app:${new URL(url).pathname}`);
        policies.push(asset.headers.get("content-security-policy"));
      }
    }
    for (const page of [await fetchRelay(`https://app.${BASE}/`, { headers: HTML }), await fetchRelay(`https://${BASE}/pair`)]) {
      policies.push(page.headers.get("content-security-policy"));
    }
    expect(policies).toEqual(Array(6).fill("frame-ancestors 'self'"));
  });

  it("keeps relaying an already paired phone to its Mac", async () => {
    const cookie = await legacyPhoneCookie();
    const response = await fetchRelay(`https://${handle}.${BASE}/api/v1/threads`, {
      headers: { cookie: `${cookie}; theme=dark` },
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("mac:app:/api/v1/threads");
    const forwarded = seen.at(-1)!;
    expect(forwarded.headers[GATE_AUTH_HEADER]).toBe("session");
    expect(forwarded.headers.cookie).toBe("theme=dark");
  });

  it("refuses to issue phone codes or accept one issued before retirement", async () => {
    const issued = await fetchRelay(`https://${BASE}/api/phone-code`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}` },
    });
    expect(issued.status).toBe(404);

    const db = await mf.getD1Database("DB");
    await db.prepare("INSERT INTO code (code_hash, server_id, target, expires_at) SELECT ?, id, NULL, ? FROM server WHERE handle = ?")
      .bind(await sha256Hex("ABCDEFGH"), Date.now() + 60_000, handle).run();
    const root = await fetchRelay(`https://${BASE}/?code=ABCD-EFGH`);
    expect(root.headers.get("location")).toBe("https://website.test/m");
    const qr = await fetchRelay(`https://${BASE}/pair?code=ABCD-EFGH`);
    expect(qr.status).toBe(200);
    const html = await qr.text();
    expect(html).toContain('href="https://website.test/m"');
    expect(html).not.toContain("ABCD-EFGH");
    expect(html).not.toContain("<form");
    const mac = await fetchRelay(`https://${handle}.${BASE}/__pair?code=ABCDEFGH`);
    expect(mac.status).toBe(410);
    const port = await fetchRelay(`https://${handle}--3000.${BASE}/__pair?code=ABCDEFGH`);
    expect(port.status).toBe(400);
    for (const response of [root, qr, mac, port]) expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("opens a shared port after a hop through the signed-in app", async () => {
    const cookie = await legacyPhoneCookie();
    const share = `https://${handle}--3000.${BASE}`;
    const first = await fetchRelay(`${share}/page?x=1`, { headers: HTML });
    expect(first.status).toBe(302);
    const hop = first.headers.get("location")!;
    expect(hop).toBe(
      `https://app.${BASE}/__share?mac=${handle}&port=3000&return=%2Fpage%3Fx%3D1`,
    );
    const legacy = (await fetchRelay(hop, { headers: HTML })).headers.get("location")!;
    expect(legacy).toBe(`https://${handle}.${BASE}/__share?mac=${handle}&port=3000&return=%2Fpage%3Fx%3D1`);
    const ticket = await fetchRelay(legacy, { headers: { cookie } });
    expect(ticket.status).toBe(302);
    const link = ticket.headers.get("location")!;
    expect((await fetchRelay(link.replace("--3000.", "--3001."))).status).toBe(400);
    const pair = await fetchRelay(link);
    expect(pair.headers.get("location")).toBe(`${share}/page?x=1`);
    expect((await fetchRelay(link)).status).toBe(400);
    const shareCookie = cookieFrom(pair);
    const page = await fetchRelay(`${share}/page?x=1`, { headers: { cookie: shareCookie } });
    expect(await page.text()).toBe("mac:3000:/page?x=1");
    expect(page.headers.get("content-security-policy")).toBeNull();
    expect(seen.at(-1)!.headers[TUNNEL_TARGET_HEADER]).toBeUndefined();
    const app = await fetchRelay(`https://${handle}.${BASE}/`, { headers: { cookie: shareCookie } });
    expect(app.status).toBe(401);
  });

  it("sends a phone back only to the shared port's own host after the code", async () => {
    const app = `https://app.${BASE}`;
    const cookie = cookieFrom(await fetchRelay(`${app}/__signin`, {
      method: "POST",
      headers: { origin: "https://website.test", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: "a.b.c" }).toString(),
    }));
    const share = `https://${handle}--3000.${BASE}`;
    const ticket = async (query = "") =>
      (await fetchRelay(`${app}/__share?mac=${handle}&port=3000${query}`, { headers: { cookie } })).headers.get("location")!;
    const reported = await fetchRelay(await ticket("&return=%2F%09%2Fevil.example"));
    expect(reported.status).toBe(302);
    expect(reported.headers.get("location")).toBe(`${share}/`);
    for (const [back, lands] of [
      ["/\n/evil.example", `${share}/`],
      [`blob:${share}/id`, `${share}/`],
      ["/a/..//evil.example", `${share}//evil.example`],
      ["/page\u0000\u007f?x", `${share}/page%00%7F?x`],
    ]) {
      const link = new URL(await ticket());
      link.searchParams.set("return", back);
      const pair = await fetchRelay(link.toString());
      expect(pair.status).toBe(302);
      expect(pair.headers.get("location")).toBe(lands);
      const page = await fetchRelay(lands, { headers: { cookie: cookieFrom(pair) } });
      expect(page.status).toBe(200);
    }
  });

  it("signs every phone out when the Mac asks", async () => {
    const otherMac = await register("fedcba9876543210fedcba9876543210");
    const otherTunnelResponse = await fetchRelay(`${otherMac.serverUrl}/__tunnel?v=1`, {
      headers: { upgrade: "websocket", authorization: `Bearer ${otherMac.credential}` },
    });
    expect(otherTunnelResponse.status).toBe(101);
    const otherTunnel = otherTunnelResponse.webSocket!;
    serveMac(otherTunnel);
    const otherCookie = await legacyPhoneCookie(otherMac);
    const opened = await fetchRelay(`https://${BASE}/api/computers/open`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ handle: otherMac.handle }),
    });
    expect(opened.status).toBe(200);
    const { cookie: desktop } = (await opened.json()) as { cookie: { name: string; value: string } };
    const desktopCookie = `${desktop.name}=${desktop.value}`;
    expect((await fetchRelay(`${otherMac.serverUrl}/x`, { headers: { cookie: desktopCookie } })).status).toBe(200);
    website = () => MiniflareResponse.json({ userId: "user-2" });
    const strangerMac = await register("66666666666666666666666666666666");
    website = () => MiniflareResponse.json({ userId: "user-1" });
    const strangerTunnel = (await fetchRelay(`${strangerMac.serverUrl}/__tunnel?v=1`, {
      headers: { upgrade: "websocket", authorization: `Bearer ${strangerMac.credential}` },
    })).webSocket!;
    serveMac(strangerTunnel);
    const strangerCookie = await legacyPhoneCookie(strangerMac);
    const cookie = await legacyPhoneCookie();
    const secondCookie = await legacyPhoneCookie();
    const share = await fetchRelay(`https://${handle}.${BASE}/__share?port=3000`, {
      headers: { cookie },
    });
    const shareCookie = cookieFrom(await fetchRelay(share.headers.get("location")!));
    const unusedTicket = (await fetchRelay(`https://${handle}.${BASE}/__share?port=3000`, {
      headers: { cookie },
    })).headers.get("location")!;
    const asMac = { authorization: `Bearer ${credential}`, "content-type": "application/json" };
    const machine = (await (await fetchRelay(`https://${BASE}/api/machines`, { method: "POST", headers: asMac, body: "{}" }))
      .json()) as { machineId: string; credential: string };
    const { label } = (await (await fetchRelay(`https://${BASE}/api/connect/machine-label`, {
      method: "POST",
      headers: { [MACHINE_CREDENTIAL_HEADER]: machine.credential, "content-type": "application/json" },
      body: "{}",
    })).json()) as { label: string };
    const db = await mf.getD1Database("DB");
    const untaggedShare = "d".repeat(64);
    await db.prepare("INSERT INTO session (token_hash, server_id, target, expires_at, created_at) VALUES (?, ?, '5173', ?, ?)")
      .bind(await sha256Hex(untaggedShare), machine.machineId, Date.now() + 60_000, Date.now()).run();
    const hostShare = () => fetchRelay(`https://${label}--5173.${BASE}/x`, {
      headers: { cookie: `${SESSION_COOKIE}=${untaggedShare}` },
    });
    expect((await hostShare()).status).toBe(503);
    const addresses = [
      { url: `https://${handle}.${BASE}/ws`, cookie },
      { url: `https://${handle}.${BASE}/ws/terminals/test`, cookie: secondCookie },
      { url: `https://${handle}--3000.${BASE}/ws`, cookie: shareCookie },
    ];
    const sockets = await Promise.all(addresses.map(async (address) => {
      const response = await fetchRelay(address.url, {
        headers: { upgrade: "websocket", cookie: address.cookie },
      });
      expect(response.status).toBe(101);
      const socket = response.webSocket!;
      socket.accept();
      const echoed = new Promise<unknown>((resolve) => {
        socket.addEventListener("message", (event) => resolve(event.data), { once: true });
      });
      socket.send("before sign-out");
      expect(await echoed).toBe("before sign-out");
      return socket;
    }));
    expect(seen.every((entry) => entry.headers[TUNNEL_SESSION_HEADER] === undefined)).toBe(true);
    const delayedUpgrade = requestForTunnelDo(new Request(addresses[0]!.url, {
      headers: { upgrade: "websocket", cookie },
    }), null);
    const namespace = await mf.getDurableObjectNamespace("TUNNEL_DO");
    const stub = namespace.get(namespace.idFromName(handle));
    const closed = sockets.map((socket) => new Promise<void>((resolve) => {
      socket.addEventListener("close", () => {
        socket.close();
        resolve();
      }, { once: true });
    }));
    const revoke = await fetchRelay(`https://${BASE}/api/phone-sessions/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}` },
    });
    expect(revoke.status).toBe(200);
    expect(((await revoke.json()) as { revoked: number }).revoked).toBeGreaterThan(0);
    await Promise.race([
      Promise.all(closed),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Signed-out sockets stayed open")), 1000)),
    ]);
    const delayedReconnect = await stub.fetch(delayedUpgrade.url, {
      headers: Object.fromEntries(delayedUpgrade.headers),
    });
    expect(delayedReconnect.status).toBe(401);
    for (const address of addresses) {
      const reconnect = await fetchRelay(address.url, {
        headers: { upgrade: "websocket", cookie: address.cookie },
      });
      expect(reconnect.status).toBe(401);
    }
    const after = await fetchRelay(`https://${handle}.${BASE}/x`, { headers: { cookie } });
    expect(after.status).toBe(401);
    for (const signedOut of [otherCookie, desktopCookie]) {
      expect((await fetchRelay(`${otherMac.serverUrl}/x`, { headers: { cookie: signedOut } })).status).toBe(401);
    }
    expect((await fetchRelay(unusedTicket)).status).toBe(400);
    expect((await hostShare()).status).toBe(401);
    const mac = (await db.prepare("SELECT id FROM server WHERE handle = ?").bind(handle).first<{ id: string }>())!;
    expect(await createShareCode(db, mac.id, "3000", "user-1", cookie.slice(`${SESSION_COOKIE}=`.length))).toBeNull();
    const stranger = await fetchRelay(`${strangerMac.serverUrl}/x`, { headers: { cookie: strangerCookie } });
    expect(await stranger.text()).toBe("mac:app:/x");
    otherTunnel.close();
    strangerTunnel.close();

    const newCookie = await legacyPhoneCookie();
    const working = await fetchRelay(`https://${handle}.${BASE}/x`, { headers: { cookie: newCookie } });
    expect(await working.text()).toBe("mac:app:/x");
    await db.prepare("DELETE FROM session WHERE token_hash = ?")
      .bind(await sha256Hex(newCookie.split("=")[1]!)).run();
    const expired = await fetchRelay(`https://${handle}.${BASE}/x`, { headers: { cookie: newCookie } });
    expect(expired.status).toBe(401);
    const expiredSocket = await fetchRelay(`https://${handle}.${BASE}/ws`, {
      headers: { upgrade: "websocket", cookie: newCookie },
    });
    expect(expiredSocket.status).toBe(401);
  });

  it("passes a signed-in phone's cloud requests to the website with its session", async () => {
    const cookie = await legacyPhoneCookie();
    const token = cookie.slice(`${SESSION_COOKIE}=`.length);
    let forwarded: { url: string; method: string; session: string | null; body: string } | null = null;
    let vouched: string | null = null;
    let country: string | null = null;
    website = (request) => {
      forwarded = { url: request.url, method: request.method, session: request.headers.get(PHONE_SESSION_HEADER), body: "" };
      country = request.headers.get("x-cloudroom-phone-country");
      vouched = request.headers.get("x-cloudroom-phone-user");
      return MiniflareResponse.json({ threads: [] });
    };
    const response = await fetchRelay(`https://${handle}.${BASE}/__cloud/threads?x=1`, { headers: { cookie, "x-cloudroom-phone-user": "user-2.1.x", "x-cloudroom-phone-country": "US" }, cf: { country: "IN" } as never });
    expect(response.status).toBe(200);
    expect(country).toBe("IN");
    // Signed by the relay for the session's account, never the phone's own header.
    const [user, expires, signature] = (vouched ?? "").split(".");
    expect(user).toBe("user-1");
    const tokenHash = createHash("sha256").update(token).digest("hex");
    const message = `phone-user:user-1:${expires}:${tokenHash}:GET:/api/connect/cloud/threads`;
    expect(verify(null, Buffer.from(message), proofKeys.publicKey, Buffer.from(signature!, "base64url"))).toBe(true);
    expect(await response.json()).toEqual({ threads: [] });
    expect(forwarded).toEqual({ url: "https://website.test/api/connect/cloud/threads?x=1", method: "GET", session: token, body: "" });
    const post = (origin: string) => fetchRelay(`https://${handle}.${BASE}/__cloud/threads/thr_a`, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ action: "stop" }),
    });
    expect((await post("https://evil.test")).status).toBe(403);
    expect((await post(`https://${handle}.${BASE}`)).status).toBe(200);
    expect(forwarded).toMatchObject({ url: "https://website.test/api/connect/cloud/threads/thr_a", method: "POST", session: token });
    const anonymous = await fetchRelay(`https://${handle}.${BASE}/__cloud/threads`);
    expect(anonymous.status).toBe(401);
    const encoded = await fetchRelay(`https://${handle}.${BASE}/__cloud/threads%2F..%2Fadmin`, { headers: { cookie } });
    expect(encoded.status).toBe(404);
    website = () => MiniflareResponse.json({ userId: "user-1" });
  });

  it("names the phone's account to its service worker, and a new sign-in on the phone ends the one it replaces", async () => {
    const signIn = (cookie = "") => fetchRelay(`https://app.${BASE}/__signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://website.test", ...(cookie ? { cookie } : {}) },
      body: new URLSearchParams({ token: "a.b.c" }).toString(),
    });
    const session = (cookie: string) => fetchRelay(`https://app.${BASE}/__session`, { headers: { cookie } });
    const signedIn = await signIn();
    const first = cookieFrom(signedIn);
    const named = await session(first);
    expect(named.status).toBe(200);
    expect(((await named.json()) as { account: string }).account).toBe(createHash("sha256").update("cloudroom-account:user-1").digest("hex").slice(0, 16));
    // The website's post comes from another site: the browser sends only the SameSite=None cookie naming the old sign-in.
    const previous = /__Host-cloudroom-previous=[^;]+/.exec(signedIn.headers.get("set-cookie") ?? "")![0];
    const second = cookieFrom(await signIn(previous));
    expect((await session(second)).status).toBe(200);
    expect((await session(first)).status).toBe(401);
  });

  it("tells only the website which phone sessions are still signed in, so a signed-out phone gets no pushes", async () => {
    const token = (await legacyPhoneCookie()).slice(`${SESSION_COOKIE}=`.length);
    const hash = createHash("sha256").update(token).digest("hex");
    const ask = (secret: string, sessions: unknown) => fetchRelay(`https://${BASE}/api/phone-sessions/live`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ user_id: "user-1", sessions }),
    });
    expect((await ask("wrong", [hash])).status).toBe(401);
    expect((await ask("signal-secret", ["nope"])).status).toBe(400);
    expect(await (await ask("signal-secret", [hash, "0".repeat(64)])).json()).toEqual({ live: [hash] });
    const revoked = await fetchRelay(`https://${BASE}/api/phone-sessions/revoke`, { method: "POST", headers: { authorization: `Bearer ${credential}` } });
    expect(revoked.status).toBe(200);
    expect(await (await ask("signal-secret", [hash])).json()).toEqual({ live: [] });
  });

  it("tells the website whose phone session it is, for app sessions only", async () => {
    const token = (await legacyPhoneCookie()).slice(`${SESSION_COOKIE}=`.length);
    const known = await fetchRelay(`https://${BASE}/api/phone-session`, { headers: { authorization: `Bearer ${token}` } });
    expect(await known.json()).toEqual({ userId: "user-1" });
    const unknown = await fetchRelay(`https://${BASE}/api/phone-session`, { headers: { authorization: `Bearer ${"0".repeat(64)}` } });
    expect(unknown.status).toBe(401);
    const garbage = await fetchRelay(`https://${BASE}/api/phone-session`, { headers: { authorization: "Bearer nope" } });
    expect(garbage.status).toBe(401);
  });

  it("lets a remote host run threads for the Mac and share its own ports", async () => {
    const asMac = { authorization: `Bearer ${credential}`, "content-type": "application/json" };
    const added = await fetchRelay(`https://${BASE}/api/machines`, {
      method: "POST",
      headers: asMac,
      body: JSON.stringify({ name: "MacBook Air" }),
    });
    expect(added.status).toBe(200);
    const machine = (await added.json()) as { machineId: string; credential: string; serverUrl: string };
    expect(machine.serverUrl).toBe(`https://${handle}.${BASE}`);
    const asMachine = { [MACHINE_CREDENTIAL_HEADER]: machine.credential };

    const notAMac = await fetchRelay(`https://${BASE}/api/phones`, {
      method: "POST",
      headers: { authorization: `Bearer ${machine.credential}` },
    });
    expect(notAMac.status).toBe(401);

    const api = await fetchRelay(`https://${handle}.${BASE}/internal/session/open`, { method: "POST", headers: asMachine });
    expect(await api.text()).toBe("mac:app:/internal/session/open");
    expect(seen.at(-1)!.headers[GATE_AUTH_HEADER]).toBe("machine");
    expect(seen.at(-1)!.headers[GATE_MACHINE_ID_HEADER]).toBe(machine.machineId);
    expect(seen.at(-1)!.headers[MACHINE_CREDENTIAL_HEADER]).toBeUndefined();
    const socket = await fetchRelay(`https://${handle}.${BASE}/internal/ws`, {
      headers: { upgrade: "websocket", ...asMachine },
    });
    expect(socket.status).toBe(101);
    socket.webSocket!.accept();
    socket.webSocket!.close();
    const otherMac = await register("fedcba9876543210fedcba9876543210");
    const elsewhere = await fetchRelay(`${otherMac.serverUrl}/internal/session/open`, { method: "POST", headers: asMachine });
    expect(elsewhere.status).toBe(403);
    const manage = await fetchRelay(`https://${handle}.${BASE}/api/v1/hosts/join-codes`, { method: "POST", headers: asMachine });
    expect(manage.status).toBe(403);
    expect((await fetchRelay(`https://${handle}.${BASE}/internal/session/open`, { method: "POST" })).status).toBe(404);
    expect(await (await fetchRelay(`https://${handle}.${BASE}/install.sh`)).text()).toBe("mac:app:/install.sh");

    const labeled = await fetchRelay(`https://${BASE}/api/connect/machine-label`, {
      method: "POST",
      headers: { ...asMachine, "content-type": "application/json" },
      body: JSON.stringify({ desiredName: "MacBook Air" }),
    });
    const { label } = (await labeled.json()) as { label: string };
    const machineTunnel = await fetchRelay(`https://${label}.${BASE}/__tunnel?v=1`, {
      headers: { upgrade: "websocket", authorization: `Bearer ${machine.credential}` },
    });
    expect(machineTunnel.status).toBe(101);
    serveMac(machineTunnel.webSocket!);

    const cookie = await legacyPhoneCookie();
    const share = `https://${label}--5173.${BASE}`;
    const first = await fetchRelay(`${share}/app`, { headers: HTML });
    expect(first.headers.get("location")).toBe(
      `https://app.${BASE}/__share?mac=${handle}&port=5173&machine=${label}&return=%2Fapp`,
    );
    const legacy = (await fetchRelay(first.headers.get("location")!, { headers: HTML })).headers.get("location")!;
    const otherCookie = await legacyPhoneCookie(otherMac);
    const stolenHop = await fetchRelay(`${otherMac.serverUrl}/__share?port=5173&machine=${label}`, {
      headers: { cookie: otherCookie },
    });
    expect(stolenHop.status).toBe(404);
    const ticket = await fetchRelay(legacy, { headers: { cookie } });
    const shareCookie = cookieFrom(await fetchRelay(ticket.headers.get("location")!));
    expect(await (await fetchRelay(`${share}/app`, { headers: { cookie: shareCookie } })).text()).toBe("mac:5173:/app");
    expect((await fetchRelay(`https://${label}.${BASE}/`, { headers: { cookie } })).status).toBe(404);

    const listed = await fetchRelay(`https://${BASE}/api/computers`, { method: "POST", headers: asMac });
    const { computers } = (await listed.json()) as { computers: { handle: string }[] };
    expect(computers.map((computer) => computer.handle)).not.toContain(label);

    const revoked = await fetchRelay(`https://${BASE}/api/machines/revoke`, {
      method: "POST",
      headers: asMac,
      body: JSON.stringify({ machineId: machine.machineId }),
    });
    expect(revoked.status).toBe(200);
    const after = await fetchRelay(`https://${handle}.${BASE}/internal/session/open`, { method: "POST", headers: asMachine });
    expect(after.status).toBe(403);
    machineTunnel.webSocket!.close();
  });

  it("keeps a remote host away from the Mac's relay key and its other Macs, however the path is written", async () => {
    const added = await fetchRelay(`https://${BASE}/api/machines`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Build box" }),
    });
    const machine = (await added.json()) as { credential: string };
    const call = (path: string, headers: Record<string, string> = {}) =>
      fetchRelay(`https://${handle}.${BASE}${path}`, {
        method: "POST",
        headers: { [MACHINE_CREDENTIAL_HEADER]: machine.credential, "content-type": "application/json", ...headers },
        body: "null",
      });
    for (const path of [
      "/api/v1/plugins/connect/rpc/relayCredential",
      "/api/v1/plugins/connect/rpc/%72elayCredential",
      "/api/v1/plugins/%63onnect/rpc/revokeMachine",
      "/api/v1/plugins/connect/rpc/runSetupJob",
      "/api/v1/plugins/connect/rpc/setupJobStatus",
      "/api/v1/plugins/connect/rpc/macs",
      "/api/v1/host%73/join-codes",
      "/api/v1/plugins/connect/rpc/%E0%A4%A",
    ]) {
      expect((await call(path)).status, path).toBe(403);
    }
    const forged = await call("/api/v1/plugins/connect/rpc/status", { [GATE_AUTH_HEADER]: "session" });
    expect(await forged.text()).toBe("mac:app:/api/v1/plugins/connect/rpc/status");
    expect(seen.at(-1)!.headers[GATE_AUTH_HEADER]).toBe("machine");

    const cookie = await legacyPhoneCookie();
    const macsRes = await fetchRelay(`https://${handle}.${BASE}/api/v1/plugins/connect/rpc/macs`, {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: "null",
    });
    expect(await macsRes.text()).toBe("mac:app:/api/v1/plugins/connect/rpc/macs");
    expect(seen.at(-1)!.headers[GATE_AUTH_HEADER]).toBe("session");

    const appCookie = cookieFrom(await fetchRelay(`https://app.${BASE}/__signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://website.test" },
      body: new URLSearchParams({ token: "a.b.c" }).toString(),
    }));
    for (const [origin, phoneCookie] of [
      [`https://${handle}.${BASE}`, cookie],
      [`https://app.${BASE}`, appCookie],
    ]) {
      for (const path of [
        "/api/v1/plugins/connect/rpc/runSetupJob",
        "/api/v1/plugins/connect/rpc/setupJobStatus",
        "/api/v1/plugins/connect/rpc/%72unSetupJob",
        "/api/v1/plugins/connect/rpc/runSetupJob/",
        "/api/v1/plugins/connect/rpc/%E0%A4%A",
      ]) {
        const res = await fetchRelay(`${origin}${path}`, {
          method: "POST",
          headers: { cookie: phoneCookie, "content-type": "application/json" },
          body: "null",
        });
        expect(res.status, `${origin}${path}`).toBe(403);
      }
    }

    const peer = await register("22222222222222222222222222222222");
    const opened = await fetchRelay(`https://${BASE}/api/computers/open`, {
      method: "POST",
      headers: { authorization: `Bearer ${peer.credential}`, "content-type": "application/json" },
      body: JSON.stringify({ handle }),
    });
    expect(opened.status).toBe(200);
    const { cookie: desktop } = (await opened.json()) as { cookie: { name: string; value: string } };
    const desktopCookie = `${desktop.name}=${desktop.value}`;
    for (const method of ["runSetupJob", "setupJobStatus"]) {
      const path = `/api/v1/plugins/connect/rpc/${method}`;
      const res = await fetchRelay(`https://${handle}.${BASE}${path}`, {
        method: "POST",
        headers: { cookie: desktopCookie, "content-type": "application/json" },
        body: "null",
      });
      expect(await res.text()).toBe(`mac:app:${path}`);
      expect(seen.at(-1)!.headers[GATE_AUTH_HEADER]).toBe("session");
    }
  });

  it("enforces a fail-closed allowlist for remote host machine credentials", async () => {
    const added = await fetchRelay(`https://${BASE}/api/machines`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Linux dev box" }),
    });
    expect(added.status).toBe(200);
    const machine = (await added.json()) as { machineId: string; credential: string };
    try {
      const call = (method: string, path: string) =>
        fetchRelay(`https://${handle}.${BASE}${path}`, {
          method,
          headers: {
            [MACHINE_CREDENTIAL_HEADER]: machine.credential,
            ...(method === "GET" ? {} : { "content-type": "application/json" }),
          },
          ...(method === "GET" ? {} : { body: "{}" }),
        });

      const seenBeforeBlocked = seen.length;
      const blocked: ReadonlyArray<[string, string]> = [
        ["POST", "/api/v1/terminals"],
        ["GET", "/api/v1/terminals"],
        ["POST", "/api/v1/files/read"],
        ["POST", "/api/v1/files/write"],
        ["POST", "/api/v1/desktop-browsers/import-cookies"],
        ["POST", "/api/v1/desktop-browsers/connection"],
        ["GET", "/api/v1/hosts/host_primary/directory"],
        ["POST", "/api/v1/hosts/host_primary/provider-clis/install"],
        ["POST", "/api/v1/plugins/connect/token"],
        ["PUT", "/api/v1/plugins/safe-mode"],
        ["POST", "/api/v1/plugins/connect/enable"],
        ["POST", "/api/v1/plugins/connect/disable"],
        ["DELETE", "/api/v1/plugins/third-party"],
        ["POST", "/api/v1/plugins/reload"],
        ["PUT", "/api/v1/plugins/connect/settings"],
        ["POST", "/api/v1/plugins/computer-use/rpc/screenshot"],
        ["POST", "/api/v1/plugins/computer-use/cli"],
        ["POST", "/api/v1/plugins/automations/cli"],
        ["POST", "/api/v1/plugins/gpu/cli"],
        ["POST", "/api/v1/plugins/connect/rpc/remoteInstructions"],
        ["POST", "/api/v1/plugins/director/rpc/get"],
        ["POST", "/api/v1/plugins/director/rpc/logs"],
        ["GET", "/api/v1/cloudroom"],
        ["POST", "/api/v1/cloudroom/account/logout"],
        ["GET", "/api/v1/threads/thr_1/host-files/content"],
        ["GET", "/api/v1/threads/thr_1/files/raw"],
        // Trailing-slash and traversal bypasses of denylisted/blocked routes:
        ["POST", "/api/v1/hosts/join-codes/"],
        ["PUT", "/api/v1/settings/general/"],
        ["POST", "/api/v1/plugins/connect/rpc/relayCredential/"],
        ["POST", "/internal/hosts/enroll-key/"],
        ["GET", "/internal/voice-audio/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"],
        ["POST", "/api/v1/threads/thr_1/%2e%2e/terminals"],
        ["GET", "/api/v1/unknown-future-endpoint"],
        ["POST", "/api/connect/machine-label"],
      ];
      for (const [method, path] of blocked) {
        const res = await call(method, path);
        expect(res.status, `${method} ${path}`).toBe(403);
        // Older host daemons fall back to the relay apex only on this exact body.
        expect(await res.text(), `${method} ${path}`).toBe("Machine not authorized\n");
      }
      expect(seen.length).toBe(seenBeforeBlocked);

      const allowed: ReadonlyArray<[string, string]> = [
        ["POST", "/internal/hosts/enroll"],
        ["POST", "/internal/session/open"],
        ["POST", "/internal/session/events"],
        ["GET", "/internal/skills/tree/abc123"],
        ["GET", "/api/v1/system/config"],
        ["GET", "/api/v1/hosts"],
        ["GET", "/api/v1/projects/proj_1/default-execution-options"],
        ["POST", "/api/v1/projects/proj_1/attachments"],
        ["GET", "/api/v1/threads"],
        ["GET", "/api/v1/threads/by-request-id"],
        ["GET", "/api/v1/threads/thr_1/default-execution-options"],
        ["POST", "/api/v1/threads"],
        ["POST", "/api/v1/threads/fork"],
        ["POST", "/api/v1/plugins/connect/rpc/status"],
        ["POST", "/api/v1/plugins/connect/rpc/expose"],
        ["POST", "/api/v1/plugins/connect/cli"],
        ["POST", "/api/v1/threads/thr_1/interactions/int_1/resolve"],
      ];
      for (const [method, path] of allowed) {
        const res = await call(method, path);
        expect(res.status, `${method} ${path}`).toBe(200);
        expect(seen.at(-1)!.headers[GATE_AUTH_HEADER]).toBe("machine");
        expect(seen.at(-1)!.headers[GATE_MACHINE_ID_HEADER]).toBe(machine.machineId);
      }

      // Signed-in owner phone sessions keep access to owner-Mac routes.
      const cookie = await legacyPhoneCookie();
      const phoneTerminal = await fetchRelay(`https://${handle}.${BASE}/api/v1/terminals`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: "{}",
      });
      expect(phoneTerminal.status).toBe(200);
      expect(seen.at(-1)!.headers[GATE_AUTH_HEADER]).toBe("session");
    } finally {
      await fetchRelay(`https://${BASE}/api/machines/${machine.machineId}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${credential}` },
      });
    }
  });

  it("never edge-caches API responses or port shares, even with public Cache-Control", async () => {
    const app = `https://app.${BASE}`;
    const appCookie = cookieFrom(await fetchRelay(`${app}/__signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://website.test" },
      body: new URLSearchParams({ token: "a.b.c" }).toString(),
    }));
    const picked = await fetchRelay(`${app}/__mac`, {
      method: "POST",
      headers: { cookie: appCookie, origin: app, "content-type": "application/json" },
      body: JSON.stringify({ handle }),
    });
    expect(picked.status).toBe(200);
    const beforeApi = seen.length;
    for (let i = 0; i < 2; i += 1) {
      const res = await fetchRelay(`${app}/api/v1/cache-probe`, { headers: { cookie: appCookie } });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-room-cache")).toBeNull();
    }
    expect(seen.length - beforeApi).toBe(2);

    const beforeOther = seen.length;
    for (let i = 0; i < 2; i += 1) {
      const res = await fetchRelay(`${app}/custom-data`, { headers: { cookie: appCookie } });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-room-cache")).toBeNull();
    }
    expect(seen.length - beforeOther).toBe(2);

    const ticket = await fetchRelay(`${app}/__share?mac=${handle}&port=3000&return=%2F`, { headers: { cookie: appCookie } });
    const shareCookie = cookieFrom(await fetchRelay(ticket.headers.get("location")!));
    const beforeShare = seen.length;
    for (let i = 0; i < 2; i += 1) {
      const res = await fetchRelay(`https://${handle}--3000.${BASE}/assets/dev.js`, { headers: { cookie: shareCookie } });
      expect(res.status).toBe(200);
      expect(res.headers.get("x-room-cache")).toBeNull();
    }
    expect(seen.length - beforeShare).toBe(2);
  });

  it("signs phones in with the account only from the website, keeps them to its Macs, and signs them all out", async () => {
    const app = `https://app.${BASE}`;
    const signIn = (origin?: string) => fetchRelay(`${app}/__signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...(origin ? { origin } : {}) },
      body: new URLSearchParams({ token: "a.b.c" }).toString(),
    });
    website = () => MiniflareResponse.json({ userId: "user-1" });
    expect((await signIn()).headers.get("set-cookie")).toBeNull();
    expect((await signIn("https://evil.test")).headers.get("set-cookie")).toBeNull();
    const cookie = cookieFrom(await signIn("https://website.test"));

    website = () => MiniflareResponse.json({ userId: "user-2" });
    const stranger = await register("33333333333333333333333333333333");
    website = () => MiniflareResponse.json({ userId: "user-1" });
    const pick = await fetchRelay(`${app}/__mac`, {
      method: "POST",
      headers: { cookie, origin: app, "content-type": "application/json" },
      body: JSON.stringify({ handle: stranger.handle }),
    });
    expect(pick.status).toBe(404);
    expect((await fetchRelay(`${app}/__share?mac=${stranger.handle}&port=3000`, { headers: { cookie } })).status).toBe(404);

    const ticket = await fetchRelay(`${app}/__share?mac=${handle}&port=3000&return=%2F`, { headers: { cookie } });
    const shareCookie = cookieFrom(await fetchRelay(ticket.headers.get("location")!));
    const share = `https://${handle}--3000.${BASE}/`;
    expect((await fetchRelay(share, { headers: { cookie: shareCookie } })).status).toBe(200);
    const revoke = await fetchRelay(`https://${BASE}/api/phone-sessions/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}` },
    });
    expect(revoke.status).toBe(200);
    expect((await fetchRelay(share, { headers: { cookie: shareCookie } })).status).toBe(401);
    // Signed out from elsewhere: /m asks before signing this phone in again, even when an API call saw it first.
    const api = await fetchRelay(`${app}/api/v1/system/version`, { headers: { cookie } });
    expect(api.headers.get("set-cookie")).toContain("__Host-cloudroom-signed-out=1");
    const out = await fetchRelay(`${app}/`, { headers: { ...HTML, cookie: `${cookie}; __Host-cloudroom-offline-session=x` } });
    expect(out.headers.get("location")).toBe("https://website.test/m?signed_out=1");
    // The page's offline mark goes too, so the service worker never shows the signed-out account's saved copy.
    expect(out.headers.get("set-cookie")).toContain("__Host-cloudroom-offline-session=; Path=/; Secure; SameSite=Strict; Max-Age=0");
    // A share link keeps the flag too.
    const shared = await fetchRelay(`${app}/__share?mac=${handle}&port=3000&signin=1`, { headers: { ...HTML, cookie } });
    expect(shared.headers.get("location")).toBe("https://website.test/m?share=1&signed_out=1");
  });

  it("reads its cookies by exact name, so another cloudroom.run address can't plant a look-alike sign-in", async () => {
    const app = `https://app.${BASE}`;
    const signIn = async () => cookieFrom(await fetchRelay(`${app}/__signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://website.test" },
      body: new URLSearchParams({ token: "a.b.c" }).toString(),
    }));
    website = () => MiniflareResponse.json({ userId: "user-planter" });
    const planter = await register("50505050505050505050505050505050");
    const planterTunnel = (await fetchRelay(`${planter.serverUrl}/__tunnel?v=1`, {
      headers: { upgrade: "websocket", authorization: `Bearer ${planter.credential}` },
    })).webSocket!;
    serveMac(planterTunnel);
    const planterAsked: string[] = [];
    planterTunnel.addEventListener("message", (event) => {
      if (typeof event.data === "string") return;
      const frame = decodeFrame(event.data as ArrayBuffer);
      if (frame.type === "open-http" || frame.type === "open-ws") planterAsked.push(frame.path);
    });
    try {
      // The other account's own sign-in, which its page on another cloudroom.run address plants with Domain=cloudroom.run.
      const planted = (await signIn()).slice(`${SESSION_COOKIE}=`.length);
      website = () => MiniflareResponse.json({ userId: "user-1" });
      const cookie = await signIn();
      const pick = await fetchRelay(`${app}/__mac`, {
        method: "POST",
        headers: { cookie, origin: app, "content-type": "application/json" },
        body: JSON.stringify({ handle }),
      });
      expect(pick.status).toBe(200);
      const macCookie = await legacyPhoneCookie();
      // Browsers send the Cookie header as UTF-8 bytes; workerd reads them back as these characters.
      const bytes = (value: string) => Buffer.from(value, "utf8").toString("latin1");
      for (const space of ["\u2000", "\u00a0", "\u3000", "\ufeff"]) {
        const lookalike = `${space}${SESSION_COOKIE}=${planted}`;
        for (const headers of [HTML, {}]) {
          const page = await fetchRelay(`${app}/x/page`, { headers: { ...headers, cookie: bytes(`${lookalike}; ${cookie}; theme=dark`) } });
          expect(page.headers.get("x-cloudroom-mac")).toBe(handle);
          expect(await page.text()).toBe("mac:app:/x/page");
          // The Mac gets the plain ASCII cookies, never the relay's own or a look-alike its HTTP client would refuse.
          expect(seen.at(-1)!.headers.cookie).toBe("theme=dark");
        }
        const mac = await fetchRelay(`https://${handle}.${BASE}/x/page`, { headers: { ...HTML, cookie: bytes(`${lookalike}; ${macCookie}`) } });
        expect(await mac.text()).toBe("mac:app:/x/page");
      }
      expect(planterAsked.filter((path) => path.startsWith("/x/"))).toEqual([]);
      // A host holds one cookie of a __Host- name, so a second copy was planted: the relay trusts neither.
      const twice = `${SESSION_COOKIE}=${planted}; ${cookie}`;
      expect((await fetchRelay(`${app}/x/page`, { headers: { ...HTML, cookie: twice } })).headers.get("location")).toBe("https://website.test/m");
      expect((await fetchRelay(`${app}/x/page`, { headers: { cookie: twice } })).status).toBe(401);
    } finally {
      planterTunnel.close(1000, "done");
      website = () => MiniflareResponse.json({ userId: "user-1" });
    }
  });

  it("parses cookies as browsers send them, and passes the Mac only plain ASCII ones that aren't the relay's", () => {
    const [token, other] = ["b".repeat(64), "c".repeat(64)];
    expect(readCookie(` \t${SESSION_COOKIE} = ${token} \t; theme=dark`, SESSION_COOKIE)).toBe(token);
    expect(readCookie(`\u2000${SESSION_COOKIE}=${other}; ${SESSION_COOKIE}=${token}`, SESSION_COOKIE)).toBe(token);
    expect(readCookie("__Host-cloudroom-next=/__share?mac=a&port=1", "__Host-cloudroom-next")).toBe("/__share?mac=a&port=1");
    // One pass: a trailing-space regex took seconds on long runs of inner spaces, which any visitor can send.
    const started = performance.now();
    expect(readCookie(`a${" ".repeat(100_000)}b=1; ${SESSION_COOKIE}=${token}`, SESSION_COOKIE)).toBe(token);
    expect(performance.now() - started).toBeLessThan(1000);
    for (const header of [
      `\u2000${SESSION_COOKIE}=${token}`,
      `${SESSION_COOKIE}\u3000=${token}`,
      // A nameless cookie, as Safari sends it, and a part with no "=".
      `=${SESSION_COOKIE}=${token}`,
      SESSION_COOKIE,
      `${SESSION_COOKIE}=${token}; ${SESSION_COOKIE}=${other}`,
      `${SESSION_COOKIE}=${other}; theme=dark; ${SESSION_COOKIE}=${token}`,
    ]) {
      expect(readCookie(header, SESSION_COOKIE)).toBeNull();
    }
    const cookie = [
      `\u00a0${SESSION_COOKIE}=${other}`, `${SESSION_COOKIE}=${token}`, "__Host-cloudroom-signed-out=1", "__Host-cloudroom-home=abc",
      "__Host-cloudroom-qr-claim=x", "__Host-sid=app", "theme=dark", "a=1", "a=2", "\u00a0__Host-sid=planted", "lang=caf\u00e9", "nameless",
    ].join("; ");
    const forwarded = requestForTunnelDo(new Request(`https://${handle}.${BASE}/`, { headers: { cookie } }), null);
    expect(forwarded.headers.get("cookie")).toBe("__Host-sid=app; theme=dark; a=1; a=2; nameless");
    expect(forwarded.headers.get(TUNNEL_SESSION_HEADER)).toBe(token);
  });

  it("asks a share visitor to sign in for the share, and says when the share is another account's (#1679)", async () => {
    const app = `https://app.${BASE}`;
    const hop = await fetchRelay(`https://${handle}.${BASE}/__share?port=3000&return=%2F`, { headers: HTML });
    expect((await fetchRelay(hop.headers.get("location")!, { headers: HTML })).headers.get("location")).toBe("https://website.test/m?share=1");
    website = () => MiniflareResponse.json({ userId: "user-2" });
    await register("16791679167916791679167916791679");
    const cookie = cookieFrom(await fetchRelay(`${app}/__signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://website.test" },
      body: new URLSearchParams({ token: "a.b.c" }).toString(),
    }));
    const page = async (mac: string) => {
      const response = await fetchRelay(`${app}/__share?mac=${mac}&port=3000&return=%2F`, { headers: { ...HTML, cookie } });
      return [response.status, [...response.headers].join("\n"), await response.text()];
    };
    const other = await page(handle);
    expect(other[2]).toContain("private window");
    expect(other[1]).not.toContain("set-cookie");
    expect(await page("zzzzzz1679")).toEqual(other);
    website = () => MiniflareResponse.json({ userId: "user-1" });
  });

  it("signs the native app in with a one-time code bound to its PKCE verifier, and every outcome returns to the app", async () => {
    const app = `https://app.${BASE}`;
    const hex = async (value: string) =>
      [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const verifier = "1".repeat(64), challenge = await hex(verifier);
    const fromSheet = (fields: Record<string, string>) => fetchRelay(`${app}/__signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://website.test" },
      body: new URLSearchParams({ token: "a.b.c", ...fields }).toString(),
    });
    const firstLoad = (fields: Record<string, string>, site: string | null = "none") => fetchRelay(`${app}/__app-signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...(site ? { "sec-fetch-site": site } : {}) },
      body: new URLSearchParams(fields).toString(),
    });
    website = () => MiniflareResponse.json({ userId: "user-1" });
    const issued = await fromSheet({ app: challenge });
    expect(issued.headers.get("set-cookie")).toBeNull();
    const location = issued.headers.get("location")!;
    expect(location).toMatch(/^cloudroom:\/\/signin\?code=[a-f0-9]{64}$/);
    const code = new URL(location).searchParams.get("code")!;

    // Not with another verifier, nor posted by another site.
    expect((await firstLoad({ code, verifier: "2".repeat(64) })).headers.get("location")).toBe("cloudroom://signin?error=expired");
    expect((await firstLoad({ code, verifier }, "cross-site")).status).toBe(403);
    // A browser that sends no Fetch Metadata needs the iOS app's own header, which no form can send.
    expect((await firstLoad({ code, verifier }, null)).status).toBe(403);
    const marked = await fetchRelay(`${app}/__app-signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-cloudroom-app": "1" },
      body: new URLSearchParams({ code, verifier: "3".repeat(64) }).toString(),
    });
    expect(marked.headers.get("location")).toBe("cloudroom://signin?error=expired");
    const signedIn = await firstLoad({ code, verifier });
    expect(signedIn.headers.get("location")).toBe("/");
    expect(signedIn.headers.get("clear-site-data")).toBe('"cache", "storage"');
    const cookie = cookieFrom(signedIn);
    expect((await fetchRelay(`${app}/__session`, { headers: { cookie } })).status).toBe(200);
    // Once only.
    expect((await firstLoad({ code, verifier })).headers.get("location")).toBe("cloudroom://signin?error=expired");

    // Failures go back to the app too; without a challenge, /m's sign-in works as before.
    website = () => new MiniflareResponse("no", { status: 403 });
    expect((await fromSheet({ app: challenge })).headers.get("location")).toBe("cloudroom://signin?error=no-access");
    website = () => new MiniflareResponse("no", { status: 401 });
    expect((await fromSheet({ app: challenge })).headers.get("location")).toBe("cloudroom://signin?error=signin");
    expect((await fromSheet({})).headers.get("location")).toBe("https://website.test/m");
    website = () => MiniflareResponse.json({ userId: "user-1" });
  });

  it("retires a Mac's key when it signs out or signs in to another account, and ends its tunnel and Mac-to-Mac sign-ins (#5633)", async () => {
    const asMac = (key: string, path: string, body: unknown = {}) => fetchRelay(`https://${BASE}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const namespace = await mf.getDurableObjectNamespace("TUNNEL_DO");
    const online = async (mac: string) =>
      (
        (await (
          await namespace
            .get(namespace.idFromName(mac))
            .fetch(`https://${mac}.${BASE}/__control/status`)
        ).json()) as { online: boolean }
      ).online;
    const goOnline = async (mac: { handle: string; credential: string }) =>
      serveMac(
        (
          await fetchRelay(`https://${mac.handle}.${BASE}/__tunnel?v=1`, {
            headers: {
              upgrade: "websocket",
              authorization: `Bearer ${mac.credential}`,
            },
          })
        ).webSocket!,
      );
    const signIn = async (from: string, to: string) => {
      const opened = await asMac(from, "/api/computers/open", { handle: to });
      expect(opened.status).toBe(200);
      return `${SESSION_COOKIE}=${((await opened.json()) as { cookie: { value: string } }).cookie.value}`;
    };
    const use = (mac: string, cookie: string) =>
      fetchRelay(`https://${mac}.${BASE}/api/v1/threads`, {
        headers: { cookie },
      });
    const leaving = await register("44444444444444444444444444444444");
    const db = await mf.getD1Database("DB");
    const leavingOwner = (await serverByHandle(db, leaving.handle, true))!;
    await goOnline(leaving);
    const outgoing = await signIn(leaving.credential, handle);
    const incoming = await signIn(credential, leaving.handle);
    const expiry = async (cookie: string) =>
      db
        .prepare("SELECT expires_at FROM session WHERE token_hash = ?")
        .bind(await sha256Hex(cookie.split("=")[1]!))
        .first<number>("expires_at");
    // A desktop's port share ends with its 30-day sign-in, which keeps its id when renewed; old ones have no issuer.
    const ticket = await fetchRelay(
      `https://${leaving.handle}.${BASE}/__share?port=3000`,
      { headers: { cookie: incoming } },
    );
    const share = cookieFrom(await fetchRelay(ticket.headers.get("location")!));
    expect(await expiry(share)).toBe(await expiry(incoming));
    await signIn(credential, leaving.handle);
    expect((await use(`${leaving.handle}--3000`, share)).status).toBe(200);
    const oldDesktop = await legacyPhoneCookie(leaving, DESKTOP_SESSION_TTL_MS);
    const oldPhone = await legacyPhoneCookie(leaving);
    const machine = (await (
      await asMac(leaving.credential, "/api/machines", { name: "Host" })
    ).json()) as { credential: string };
    const { label } = (await (
      await fetchRelay(`https://${BASE}/api/connect/machine-label`, {
        method: "POST",
        headers: { [MACHINE_CREDENTIAL_HEADER]: machine.credential },
      })
    ).json()) as { label: string };
    const dialHost = async () => {
      const dialed = await fetchRelay(`https://${label}.${BASE}/__tunnel?v=1`, {
        headers: {
          upgrade: "websocket",
          authorization: `Bearer ${machine.credential}`,
        },
      });
      dialed.webSocket?.accept();
      return dialed.status;
    };
    expect(await dialHost()).toBe(101);
    expect((await use(handle, outgoing)).status).toBe(200);
    expect((await asMac(leaving.credential, "/api/unregister")).status).toBe(200);
    expect((await use(handle, outgoing)).status).toBe(401);
    expect((await use(leaving.handle, incoming)).status).toBe(401);
    expect((await use(`${leaving.handle}--3000`, share)).status).toBe(401);
    expect((await use(leaving.handle, oldDesktop)).status).toBe(401);
    expect((await use(leaving.handle, oldPhone)).status).not.toBe(401);
    // A sign-in to it racing the unregister is refused in the insert itself.
    expect(
      await createMacSession(
        db,
        leavingOwner.id,
        (await serverByHandle(db, handle, true))!,
      ),
    ).toBe("off");
    // Its host keeps its key, but a 503 keeps the daemon redialing until the Mac is back.
    expect(await dialHost()).toBe(503);
    expect(await online(leaving.handle)).toBe(false);
    expect((await asMac(credential, "/api/computers")).status).toBe(200);
    expect((await asMac(leaving.credential, "/api/computers")).status).toBe(401);
    expect((await asMac(leaving.credential, "/api/computers/open", { handle })).status).toBe(401);
    expect(await createMachine(db, leavingOwner, "Late host")).toEqual({ kind: "retired" });
    await register("44444444444444444444444444444444");
    expect(await dialHost()).toBe(101);

    const before = await register("55555555555555555555555555555555");
    await goOnline(before);
    const moved = await signIn(before.credential, handle);
    website = () => MiniflareResponse.json({ userId: "user-2" });
    const after = await register("55555555555555555555555555555555");
    website = () => MiniflareResponse.json({ userId: "user-1" });
    expect((await use(handle, moved)).status).toBe(401);
    expect(await online(before.handle)).toBe(false);
    expect((await asMac(before.credential, "/api/computers")).status).toBe(401);
    const listed = await asMac(after.credential, "/api/computers");
    const { computers } = (await listed.json()) as { computers: { handle: string }[] };
    expect(computers.map((computer) => computer.handle)).not.toContain(handle);
  });

  it("keeps a signing-out Mac findable by its old key until its connections close, so a retry or its next register finishes (#5633)", async () => {
    const db = await mf.getD1Database("DB");
    let fail = true;
    const TUNNEL_DO = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async () => {
          if (fail) throw new Error("relay object did not answer");
          return new Response(null, { status: 204 });
        },
      }),
    };
    const env = {
      DB: db,
      BASE_DOMAIN: BASE,
      TUNNEL_DO,
    } as unknown as Parameters<typeof unregister>[1];
    const ask = (key: string) =>
      unregister(
        new Request(`https://${BASE}/api/unregister`, {
          method: "POST",
          headers: { authorization: `Bearer ${key}` },
        }),
        env,
      );
    const signIn = async (key: string) => {
      const opened = await fetchRelay(`https://${BASE}/api/computers/open`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({ handle }),
      });
      return ((await opened.json()) as { cookie: { value: string } }).cookie
        .value;
    };
    const closed = async (token: string) =>
      (await db
        .prepare("SELECT closed_at FROM session WHERE token_hash = ?")
        .bind(await sha256Hex(token))
        .first<number | null>("closed_at")) !== null;
    const mac = await register("13131313131313131313131313131313");
    const first = await signIn(mac.credential);
    expect((await ask(mac.credential)).status).toBe(503);
    expect(
      (
        await fetchRelay(`https://${BASE}/api/computers`, {
          method: "POST",
          headers: { authorization: `Bearer ${mac.credential}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetchRelay(`https://${handle}.${BASE}/api/v1/threads`, {
          headers: { cookie: `${SESSION_COOKIE}=${first}` },
        })
      ).status,
    ).toBe(401);
    expect(await closed(first)).toBe(false);
    // Turned on again before the retry worked: register closes the rest before the Mac gets its new key.
    const again = await register("13131313131313131313131313131313");
    expect(await closed(first)).toBe(true);
    expect((await ask(mac.credential)).status).toBe(401);

    const second = await signIn(again.credential);
    expect((await ask(again.credential)).status).toBe(503);
    fail = false;
    expect((await ask(again.credential)).status).toBe(200);
    expect(await closed(second)).toBe(true);
    expect((await ask(again.credential)).status).toBe(401);

    // Another account on the same install keeps the old key's unfinished sign-out, and skips a finished one.
    const moving = await register("14141414141414141414141414141414");
    const stale = () =>
      retireStaleMacs(db, "user-2", "14141414141414141414141414141414");
    fail = true;
    expect((await ask(moving.credential)).status).toBe(503);
    expect((await stale()).map((mac) => mac.handle)).toEqual([moving.handle]);
    fail = false;
    expect((await ask(moving.credential)).status).toBe(200);
    expect(await stale()).toEqual([]);
    // One retired before #5633 shipped is cleaned once.
    await db
      .prepare(
        "UPDATE server SET credential_hash = lower(hex(randomblob(32))) WHERE handle = ?",
      )
      .bind(moving.handle)
      .run();
    await finishRetireMac(db, (await stale())[0]!);
    expect(await stale()).toEqual([]);

    // A failed password-reset close or a register whose second check failed stays pending until its connections close.
    const resetInstall = "15151515151515151515151515151515";
    website = () => MiniflareResponse.json({ userId: "user-reset-pending" });
    const resetMac = await register(resetInstall);
    fail = true;
    const resetEnv = { ...env, CONNECT_SIGNAL_SECRET: "signal-secret" } as unknown as Parameters<typeof accountSignedOut>[1];
    expect(
      (
        await accountSignedOut(
          new Request(`https://${BASE}/api/account-signed-out`, {
            method: "POST",
            headers: { authorization: "Bearer signal-secret", "content-type": "application/json" },
            body: JSON.stringify({ user_id: "user-reset-pending" }),
          }),
          resetEnv,
        )
      ).status,
    ).toBe(503);
    expect((await retireStaleMacs(db, "user-2", resetInstall)).map((m) => m.handle)).toEqual([resetMac.handle]);

    const racedInstall = "16161616161616161616161616161616";
    const racedMac = await register(racedInstall);
    let checks = 0;
    website = () =>
      ++checks === 1
        ? MiniflareResponse.json({ userId: "user-reset-pending" })
        : new MiniflareResponse("signed out", { status: 403 });
    expect(
      (
        await fetchRelay(`https://${BASE}/api/register`, {
          method: "POST",
          headers: { authorization: DESKTOP_AUTH, "content-type": "application/json" },
          body: JSON.stringify({ installId: racedInstall }),
        })
      ).status,
    ).toBe(401);
    website = () => MiniflareResponse.json({ userId: "user-1" });
    expect((await retireStaleMacs(db, "user-2", racedInstall)).map((m) => m.handle)).toEqual([racedMac.handle]);
  });

  it("keeps the newest sign-ins of each kind, and one kind never signs out another", async () => {
    website = () => MiniflareResponse.json({ userId: "user-limits" });
    try {
      const a = await register("a".repeat(32));
      const b = await register("b".repeat(32));
      const bTunnel = (await fetchRelay(`${b.serverUrl}/__tunnel?v=1`, {
        headers: { upgrade: "websocket", authorization: `Bearer ${b.credential}` },
      })).webSocket!;
      serveMac(bTunnel);
      const db = await mf.getD1Database("DB");
      const idOf = async (mac: { handle: string }) =>
        (await db.prepare("SELECT id FROM server WHERE handle = ?").bind(mac.handle).first<{ id: string }>())!.id;
      const [aId, bId] = [await idOf(a), await idOf(b)];
      const app = `https://app.${BASE}`;
      const signIn = async () => cookieFrom(await fetchRelay(`${app}/__signin`, {
        method: "POST",
        headers: { origin: "https://website.test", "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: "a.b.c" }).toString(),
      }));
      const openB = async () => {
        const opened = await fetchRelay(`https://${BASE}/api/computers/open`, {
          method: "POST",
          headers: { authorization: `Bearer ${a.credential}`, "content-type": "application/json" },
          body: JSON.stringify({ handle: b.handle }),
        });
        expect(opened.status).toBe(200);
        const { cookie } = (await opened.json()) as { cookie: { name: string; value: string } };
        return `${cookie.name}=${cookie.value}`;
      };
      const share = async (phone: string) => {
        const ticket = await fetchRelay(`${app}/__share?mac=${a.handle}&port=3000&return=%2F`, { headers: { cookie: phone } });
        return cookieFrom(await fetchRelay(ticket.headers.get("location")!));
      };
      const hashOf = (cookie: string) => sha256Hex(cookie.slice(cookie.indexOf("=") + 1));
      const live = async (...cookies: string[]) => Promise.all(cookies.map(async (cookie) =>
        (await db.prepare("SELECT 1 FROM session WHERE token_hash = ?").bind(await hashOf(cookie)).first()) !== null));
      const count = async (where: string, owner: string) =>
        (await db.prepare(`SELECT COUNT(*) AS n FROM session WHERE ${where}`).bind(owner).first<{ n: number }>())!.n;
      // Rows of one kind, newer than the next real one, as if its request reached the database late.
      const fill = async (n: number, serverId: string, target: string | null, userId: string | null, ttl: number) => {
        const start = Date.now() + 60 * 60_000;
        await db.batch(Array.from({ length: n }, (_, i) => db
          .prepare("INSERT INTO session (token_hash, server_id, target, expires_at, created_at, user_id) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(crypto.randomUUID().replaceAll("-", "").repeat(2), serverId, target, start + i + ttl, start + i, userId)));
      };

      // Only Macs can be opened: a remote host's or VPS's address serves no app.
      const asA = { authorization: `Bearer ${a.credential}`, "content-type": "application/json" };
      expect((await fetchRelay(`https://${BASE}/api/machines`, { method: "POST", headers: asA, body: "{}" })).status).toBe(200);
      await db.prepare("INSERT INTO server (id, user_id, install_id, handle, credential_hash, kind, created_at) VALUES ('limits-vps', 'user-limits', 'vps-user-limits', 'limitsvps', 'hash-limits-vps', 'vps', ?)")
        .bind(Date.now()).run();
      const hostHandle = (await db.prepare("SELECT handle FROM server WHERE owner_server_id = ?").bind(aId).first<{ handle: string }>())!.handle;
      for (const target of [hostHandle, "limitsvps"]) {
        const opened = await fetchRelay(`https://${BASE}/api/computers/open`, { method: "POST", headers: asA, body: JSON.stringify({ handle: target }) });
        expect(opened.status).toBe(404);
      }
      const others = async () =>
        (await db.prepare("SELECT COUNT(*) AS n FROM session WHERE server_id NOT IN (?, ?) AND user_id IS NOT 'user-limits'").bind(aId, bId).first<{ n: number }>())!.n;
      const othersBefore = await others();

      // One sign-in of each kind, a day older than everything else, so each is the oldest of its kind.
      const phone = await signIn();
      const desktop = await openB();
      const paired = await legacyPhoneCookie(a);
      const shared = await share(phone);
      for (const cookie of [phone, desktop, paired, shared]) {
        await db.prepare("UPDATE session SET created_at = created_at - 86400000, expires_at = expires_at - 86400000 WHERE token_hash = ?")
          .bind(await hashOf(cookie)).run();
      }

      await fill(KEEP.macToMac.newest, bId, null, null, DESKTOP_SESSION_TTL_MS);
      const desktop2 = await openB();
      expect(await count(`server_id = ? AND target IS NULL AND user_id IS NULL AND expires_at - created_at = ${DESKTOP_SESSION_TTL_MS}`, bId))
        .toBe(KEEP.macToMac.newest);
      expect((await fetchRelay(`${b.serverUrl}/x`, { headers: { cookie: desktop } })).status).toBe(401);
      expect(await (await fetchRelay(`${b.serverUrl}/x`, { headers: { cookie: desktop2 } })).text()).toBe("mac:app:/x");
      expect(await live(phone, paired, shared)).toEqual([true, true, true]);

      await fill(KEEP.shares.newest, aId, "3000", "user-limits", SESSION_TTL_MS);
      const shared2 = await share(phone);
      expect(await count("user_id = ? AND target IS NOT NULL", "user-limits")).toBe(KEEP.shares.newest);
      expect(await live(shared, shared2)).toEqual([false, true]);
      expect(await live(phone, paired, desktop2)).toEqual([true, true, true]);

      await fill(KEEP.phones.newest, bId, null, "user-limits", SESSION_TTL_MS);
      const phone2 = await signIn();
      expect(await count("user_id = ? AND target IS NULL", "user-limits")).toBe(KEEP.phones.newest);
      expect(await live(phone, phone2)).toEqual([false, true]);
      expect(await live(shared2, paired, desktop2)).toEqual([true, true, true]);
      expect(await others()).toBe(othersBefore);
      bTunnel.close();
    } finally {
      website = () => MiniflareResponse.json({ userId: "user-1" });
    }
  });

  it("keeps the newest unused port-share tickets", async () => {
    website = () => MiniflareResponse.json({ userId: "user-codes" });
    try {
      const mac = await register("c".repeat(32));
      const db = await mf.getD1Database("DB");
      const macId = (await serverByHandle(db, mac.handle, true))!.id;
      const codes = async (where: string, owner: string) =>
        (await db.prepare(`SELECT COUNT(*) AS n FROM code WHERE ${where}`).bind(owner).first<{ n: number }>())!.n;
      const phone = cookieFrom(await fetchRelay(`https://app.${BASE}/__signin`, {
        method: "POST",
        headers: { origin: "https://website.test", "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: "a.b.c" }).toString(),
      }));
      await db.batch(Array.from({ length: KEEP.shareCodes.newest }, (_, i) => db
        .prepare("INSERT INTO code (code_hash, server_id, target, expires_at, user_id) VALUES (?, ?, '3000', ?, 'user-codes')")
        .bind(`ticket-${i}`, macId, Date.now() + 2 * 60_000 + i)));
      expect(await createShareCode(db, macId, "3000", "user-codes", "f".repeat(64))).toBeNull();
      expect(await codes("user_id = ? AND target IS NOT NULL", "user-codes")).toBe(KEEP.shareCodes.newest);
      const ticket = await fetchRelay(`https://app.${BASE}/__share?mac=${mac.handle}&port=3000&return=%2F`, { headers: { cookie: phone } });
      expect(await codes("user_id = ? AND target IS NOT NULL", "user-codes")).toBe(KEEP.shareCodes.newest);
      expect(await codes("code_hash = ?", "ticket-0")).toBe(0);
      expect((await fetchRelay(ticket.headers.get("location")!)).status).toBe(302);
    } finally {
      website = () => MiniflareResponse.json({ userId: "user-1" });
    }
  });

  it("refuses a new Mac past the account's limit, but always takes back a Mac it knows", async () => {
    website = () => MiniflareResponse.json({ userId: "user-macs" });
    try {
      const db = await mf.getD1Database("DB");
      const now = Date.now();
      await db.batch(Array.from({ length: MACS_PER_ACCOUNT - 3 }, (_, i) => db
        .prepare("INSERT INTO server (id, user_id, install_id, handle, credential_hash, created_at) VALUES (?, 'user-macs', ?, ?, ?, ?)")
        .bind(`macs-${i}`, String(i).padStart(32, "0"), `macs${i}`, `hash-macs-${i}`, now)));
      // A VPS is not a Mac, so it doesn't count.
      await db.prepare("INSERT INTO server (id, user_id, install_id, handle, credential_hash, kind, created_at) VALUES ('macs-vps', 'user-macs', 'vps-user-macs', 'macsvps', 'hash-macs-vps', 'vps', ?)")
        .bind(now).run();
      // Five new installs at once, with room for three.
      const installs = ["d", "e", "8", "9", "1"].map((digit) => digit.repeat(32));
      const tries = await Promise.all(installs.map((installId) => fetchRelay(`https://${BASE}/api/register`, {
        method: "POST",
        headers: { authorization: DESKTOP_AUTH, "content-type": "application/json" },
        body: JSON.stringify({ installId }),
      })));
      expect(tries.map((response) => response.status).sort()).toEqual([200, 200, 200, 409, 409]);
      const refused = tries.find((response) => response.status === 409)!;
      expect(((await refused.json()) as { error: string }).error).toContain(`(${MACS_PER_ACCOUNT})`);
      expect((await register("0".repeat(32))).handle).toBe("macs0");
      const joined = installs[tries.findIndex((response) => response.status === 200)]!;
      const first = (await tries.find((response) => response.status === 200)!.json()) as { handle: string };
      expect((await register(joined)).handle).toBe(first.handle);
    } finally {
      website = () => MiniflareResponse.json({ userId: "user-1" });
    }
  });

  it("never lets requests at the same time pass a Mac's remote-host limit", async () => {
    const mac = await register("f".repeat(32));
    const added = await Promise.all(Array.from({ length: 25 }, () => fetchRelay(`https://${BASE}/api/machines`, {
      method: "POST",
      headers: { authorization: `Bearer ${mac.credential}`, "content-type": "application/json" },
      body: "{}",
    })));
    expect(added.filter((response) => response.status === 200)).toHaveLength(20);
    expect(added.filter((response) => response.status === 409)).toHaveLength(5);
  });

  it("sends an unanswered read again on the Mac's next tunnel, but never a write", async () => {
    const mac = await register("66666666666666666666666666666666");
    const dialMac = () => fetchRelay(`${mac.serverUrl}/__tunnel?v=1`, {
      headers: { upgrade: "websocket", authorization: `Bearer ${mac.credential}` },
    });
    (await dialMac()).webSocket!.accept();
    const cookie = await legacyPhoneCookie(mac);
    const origin = `https://${mac.handle}.${BASE}`;
    const read = fetchRelay(`${origin}/slow`, { headers: { ...HTML, cookie } });
    const write = fetchRelay(`${origin}/api/v1/send`, { method: "POST", headers: { cookie }, body: "hi" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    serveMac((await dialMac()).webSocket!);
    const [page, post] = await Promise.all([read, write]);
    expect(page.status).toBe(200);
    expect(await page.text()).toBe("mac:app:/slow");
    expect(post.status).toBe(502);
    expect(await post.text()).toContain("tunnel reconnected mid-request");
    expect(seen.some((request) => request.path === "/api/v1/send")).toBe(false);
  });

  it("signs an account's phones and Mac keys out when the website asks, after a password reset (#1920)", async () => {
    const asMac = (key: string) => fetchRelay(`https://${BASE}/api/computers`, { method: "POST", headers: { authorization: `Bearer ${key}` } });
    const signedOut = (secret: string, userId = "user-3") => fetchRelay(`https://${BASE}/api/account-signed-out`, {
      method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify({ user_id: userId }),
    });
    website = () => MiniflareResponse.json({ userId: "user-3" });
    const mac = await register("99999999999999999999999999999999");
    const fake = await register("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    const phone = cookieFrom(await fetchRelay(`https://app.${BASE}/__signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://website.test" },
      body: new URLSearchParams({ token: "a.b.c" }).toString(),
    })).split("=")[1];
    const phoneSession = () => fetchRelay(`https://${BASE}/api/phone-session`, { headers: { authorization: `Bearer ${phone}` } });
    (await fetchRelay(`https://${fake.handle}.${BASE}/__tunnel?v=1`, { headers: { upgrade: "websocket", authorization: `Bearer ${fake.credential}` } })).webSocket!.accept();
    const namespace = await mf.getDurableObjectNamespace("TUNNEL_DO");
    const online = async () => ((await (await namespace.get(namespace.idFromName(fake.handle)).fetch(`https://${fake.handle}.${BASE}/__control/status`)).json()) as { online: boolean }).online;
    expect(await online()).toBe(true);
    expect((await phoneSession()).status).toBe(200);
    expect((await asMac(fake.credential)).status).toBe(200);
    // A request that checked the fake Mac's key just before the sign-out, and only writes after it.
    const db = await mf.getD1Database("DB");
    const checked = (await serverByHandle(db, fake.handle, true))!;

    expect((await signedOut("wrong")).status).toBe(401);
    expect((await signedOut("signal-secret", "not an id")).status).toBe(400);
    expect((await signedOut("signal-secret")).status).toBe(200);
    expect((await phoneSession()).status).toBe(401);
    expect((await asMac(mac.credential)).status).toBe(401);
    expect((await asMac(fake.credential)).status).toBe(401);
    expect(await online()).toBe(false);
    expect(await createMacSession(db, (await serverByHandle(db, mac.handle, true))!.id, checked)).toBeNull();
    // A desktop sign-in revoked while the relay registers it leaves no working key.
    let checks = 0;
    website = () => (++checks === 1 ? MiniflareResponse.json({ userId: "user-3" }) : new MiniflareResponse("signed out", { status: 403 }));
    const raced = await fetchRelay(`https://${BASE}/api/register`, {
      method: "POST",
      headers: { authorization: DESKTOP_AUTH, "content-type": "application/json" },
      body: JSON.stringify({ installId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }),
    });
    expect(raced.status).toBe(401);
    expect(checks).toBe(2);
    website = () => MiniflareResponse.json({ userId: "user-3" });
    // Another account keeps its Mac, and this Mac takes its address back once its app signs in again.
    expect((await asMac(credential)).status).toBe(200);
    expect((await register("99999999999999999999999999999999")).handle).toBe(mac.handle);
    website = () => MiniflareResponse.json({ userId: "user-1" });
  });

  it("closes every Mac's tunnel on an account sign-out even when a phone stream would not close (#1920)", async () => {
    website = () => MiniflareResponse.json({ userId: "user-4" });
    const macs = [await register("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"), await register("cccccccccccccccccccccccccccccccc")];
    website = () => MiniflareResponse.json({ userId: "user-1" });
    const closed: string[] = [];
    const TUNNEL_DO = { idFromName: (name: string) => name, get: (handle: string) => ({ fetch: async (request: Request) => {
      if (request.url.endsWith("/revoke-visitors")) throw new Error("relay object did not answer");
      closed.push(handle);
      return new Response(null, { status: 204 });
    } }) };
    const env = { DB: await mf.getD1Database("DB"), BASE_DOMAIN: BASE, CONNECT_SIGNAL_SECRET: "signal-secret", TUNNEL_DO } as unknown as Parameters<typeof accountSignedOut>[1];
    const response = await accountSignedOut(new Request(`https://${BASE}/api/account-signed-out`, {
      method: "POST", headers: { authorization: "Bearer signal-secret", "content-type": "application/json" }, body: JSON.stringify({ user_id: "user-4" }),
    }), env);
    expect(response.status).toBe(503);
    expect(closed.sort()).toEqual(macs.map((mac) => mac.handle).sort());
  });

  it("revokes an account's VPS relay credential and closes its tunnel on disconnect without touching Macs or other accounts (#2754)", async () => {
    const registerVpsClient = async (userId: string, token: string, name: string) => {
      website = () => MiniflareResponse.json({ userId });
      const response = await fetchRelay(`https://${BASE}/api/vps/register`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ name }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as { handle: string; credential: string; baseDomain: string };
    };
    const revokeVps = (secret: string, userId = "user-vps-1") =>
      fetchRelay(`https://${BASE}/api/vps/revoke`, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
        body: JSON.stringify({ user_id: userId }),
      });

    try {
      website = () => MiniflareResponse.json({ userId: "user-vps-1" });
      const userMac = await register("dddddddddddddddddddddddddddddddd");
      const vps1 = await registerVpsClient("user-vps-1", "1".repeat(64), "vps-one");
      const vps2 = await registerVpsClient("user-vps-2", "2".repeat(64), "vps-two");

      const dialVps1 = await fetchRelay(`https://${vps1.handle}.${BASE}/__tunnel?v=2`, {
        headers: { upgrade: "websocket", authorization: `Bearer ${vps1.credential}` },
      });
      expect(dialVps1.status).toBe(101);
      serveMac(dialVps1.webSocket!);

      const dialVps2 = await fetchRelay(`https://${vps2.handle}.${BASE}/__tunnel?v=2`, {
        headers: { upgrade: "websocket", authorization: `Bearer ${vps2.credential}` },
      });
      expect(dialVps2.status).toBe(101);
      serveMac(dialVps2.webSocket!);

      const namespace = await mf.getDurableObjectNamespace("TUNNEL_DO");
      const online = async (targetHandle: string) =>
        ((await (await namespace.get(namespace.idFromName(targetHandle)).fetch(`https://${targetHandle}.${BASE}/__control/status`)).json()) as { online: boolean }).online;

      // Before disconnect: VPS API port and Core WebSocket port are reachable through the relay.
      expect(await online(vps1.handle)).toBe(true);
      const beforeHttp = await fetchRelay(`https://${vps1.handle}--9850.${BASE}/health`);
      expect(beforeHttp.status).toBe(200);
      const coreWsResp = await fetchRelay(`https://${vps1.handle}--20001.${BASE}/ws`, {
        headers: { upgrade: "websocket" },
      });
      expect(coreWsResp.status).toBe(101);
      const coreWs = coreWsResp.webSocket!;
      coreWs.accept();
      const echoed = new Promise<unknown>((resolve) => {
        coreWs.addEventListener("message", (event) => resolve(event.data), { once: true });
      });
      coreWs.send("ping-vps");
      expect(await echoed).toBe("ping-vps");
      const coreWsClosed = new Promise<void>((resolve) => {
        coreWs.addEventListener("close", () => { coreWs.close(); resolve(); }, { once: true });
      });

      // Auth & validation checks on the website-only revoke endpoint.
      expect((await revokeVps("wrong")).status).toBe(401);
      expect((await revokeVps("signal-secret", "not valid")).status).toBe(400);

      // Disconnect revokes only user-vps-1's VPS credential and closes its tunnel + active visitor WebSocket.
      const revoked = await revokeVps("signal-secret", "user-vps-1");
      expect(revoked.status).toBe(200);
      expect(await revoked.json()).toEqual({ revoked: true });

      await Promise.race([
        coreWsClosed,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("VPS visitor WebSocket stayed open after disconnect")), 1000)),
      ]);
      expect(await online(vps1.handle)).toBe(false);
      expect((await fetchRelay(`https://${vps1.handle}--9850.${BASE}/health`)).status).toBe(404);
      const reconnect = await fetchRelay(`https://${vps1.handle}.${BASE}/__tunnel?v=2`, {
        headers: { upgrade: "websocket", authorization: `Bearer ${vps1.credential}` },
      });
      expect(reconnect.status).toBe(404);

      // Idempotent repeat.
      const again = await revokeVps("signal-secret", "user-vps-1");
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({ revoked: false });

      // Same account's Mac and another account's VPS are untouched.
      const macStillWorks = await fetchRelay(`https://${BASE}/api/computers`, {
        method: "POST",
        headers: { authorization: `Bearer ${userMac.credential}` },
      });
      expect(macStillWorks.status).toBe(200);
      expect((await fetchRelay(`https://${vps2.handle}--9850.${BASE}/health`)).status).toBe(200);

      // A VPS disconnected while /api/vps/register is in flight must not leave a live relay row.
      let checks = 0;
      website = () => (++checks === 1 ? MiniflareResponse.json({ userId: "user-vps-1" }) : new MiniflareResponse("Unknown VPS", { status: 401 }));
      const raced = await fetchRelay(`https://${BASE}/api/vps/register`, {
        method: "POST",
        headers: { authorization: `Bearer ${"1".repeat(64)}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "vps-raced" }),
      });
      expect(raced.status).toBe(401);
      expect(checks).toBe(2);
      const db = await mf.getD1Database("DB");
      const leaked = await db.prepare("SELECT handle FROM server WHERE user_id = 'user-vps-1' AND kind = 'vps'").all();
      expect(leaked.results).toHaveLength(0);

      dialVps2.webSocket!.close(1000, "done");
    } finally {
      website = () => MiniflareResponse.json({ userId: "user-1" });
    }
  });

  it("keeps a retired VPS row when closing its tunnel fails so retrying disconnect still closes it (#2754)", async () => {
    website = () => MiniflareResponse.json({ userId: "user-vps-retry" });
    try {
      const registered = await fetchRelay(`https://${BASE}/api/vps/register`, {
        method: "POST",
        headers: { authorization: `Bearer ${"3".repeat(64)}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "vps-retry" }),
      });
      expect(registered.status).toBe(200);
      const vps = (await registered.json()) as { handle: string; credential: string };

      const db = await mf.getD1Database("DB");
      let failClose = true;
      const closed: string[] = [];
      const TUNNEL_DO = {
        idFromName: (name: string) => name,
        get: (targetHandle: string) => ({
          fetch: async () => {
            if (failClose) throw new Error("relay object did not answer");
            closed.push(targetHandle);
            return new Response(null, { status: 204 });
          },
        }),
      };
      const env = { DB: db, BASE_DOMAIN: BASE, CONNECT_SIGNAL_SECRET: "signal-secret", TUNNEL_DO } as unknown as Parameters<typeof vpsRevoke>[1];
      const ask = () =>
        vpsRevoke(
          new Request(`https://${BASE}/api/vps/revoke`, {
            method: "POST",
            headers: { authorization: "Bearer signal-secret", "content-type": "application/json" },
            body: JSON.stringify({ user_id: "user-vps-retry" }),
          }),
          env,
        );

      // First try: DO fails to close -> 503, old credential is already retired (401), row stays for retry.
      expect((await ask()).status).toBe(503);
      const staleDial = await fetchRelay(`https://${vps.handle}.${BASE}/__tunnel?v=2`, {
        headers: { upgrade: "websocket", authorization: `Bearer ${vps.credential}` },
      });
      expect(staleDial.status).toBe(401);

      // Retry once DO answers -> closes tunnel and deletes the row.
      failClose = false;
      const retried = await ask();
      expect(retried.status).toBe(200);
      expect(await retried.json()).toEqual({ revoked: true });
      expect(closed).toEqual([vps.handle]);
      expect(await serverByHandle(db, vps.handle, true)).toBeNull();
    } finally {
      website = () => MiniflareResponse.json({ userId: "user-1" });
    }
  });

  it("tells the account's Macs their Cloud threads changed, only for the website, and sends a burst's last one", async () => {
    const signal = (secret: string) => fetchRelay(`https://${BASE}/api/threads-changed`, {
      method: "POST", headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" }, body: JSON.stringify({ user_id: "user-1" }),
    });
    expect((await signal("wrong")).status).toBe(401);
    // The app refuses the signal without the JSON content type (415).
    const signals = () => seen.filter((asked) => asked.path === "/api/v1/cloudroom/threads-changed" && asked.headers[RELAY_SIGNAL_HEADER] === "threads" && asked.headers["content-type"] === "application/json").length;
    const wait = () => new Promise((resolve) => setTimeout(resolve, 1_300));
    let before = signals();
    expect((await signal("signal-secret")).status).toBe(202);
    await wait();
    const macs = signals() - before;
    expect(macs).toBeGreaterThan(0);
    // Three at once reach each online Mac twice: at once, then once more at the end of the second.
    before = signals();
    for (let i = 0; i < 3; i++) await signal("signal-secret");
    await wait();
    expect(signals() - before).toBe(2 * macs);
    // A visitor can't send one: the relay drops its header.
    expect(requestForTunnelDo(new Request(`https://${handle}.${BASE}/`, { headers: { [RELAY_SIGNAL_HEADER]: "threads" } }), null).headers.get(RELAY_SIGNAL_HEADER)).toBeNull();
  });

  it("holds new requests while a Mac's tunnel is briefly gone, then sends them on its next tunnel", async () => {
    const mac = await register("88888888888888888888888888888888");
    const dialMac = () => fetchRelay(`${mac.serverUrl}/__tunnel?v=2`, {
      headers: { upgrade: "websocket", authorization: `Bearer ${mac.credential}` },
    });
    const dropped = (await dialMac()).webSocket!;
    dropped.accept();
    const cookie = await legacyPhoneCookie(mac);
    const origin = `https://${mac.handle}.${BASE}`;
    dropped.close(1001, "network dropped");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const read = fetchRelay(`${origin}/api/v1/projects`, { headers: { cookie } });
    const write = fetchRelay(`${origin}/api/v1/held-send`, { method: "POST", headers: { cookie }, body: "hi" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    serveMac((await dialMac()).webSocket!);
    const [got, sent] = await Promise.all([read, write]);
    expect(got.status).toBe(200);
    expect(sent.status).toBe(200);
    expect(await sent.text()).toBe("mac:app:/api/v1/held-send");
  });

  it("shows a page that retries by itself when a page load's tunnel drops twice", async () => {
    const mac = await register("77777777777777777777777777777777");
    const dialMac = () => fetchRelay(`${mac.serverUrl}/__tunnel?v=1`, {
      headers: { upgrade: "websocket", authorization: `Bearer ${mac.credential}` },
    });
    (await dialMac()).webSocket!.accept();
    const cookie = await legacyPhoneCookie(mac);
    const read = fetchRelay(`https://${mac.handle}.${BASE}/stuck`, { headers: { ...HTML, cookie } });
    for (let drop = 0; drop < 2; drop++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      (await dialMac()).webSocket!.accept();
    }
    const page = await read;
    expect(page.status).toBe(502);
    expect(page.headers.get("cache-control")).toBe("no-store");
    const html = await page.text();
    expect(html).toContain("Reconnecting to your computer");
    expect(html).not.toContain("Mac"); // Windows and Linux hosts use this page too (#3959).
  });

  it("signs phones out: one in the app, or all of an account's from the website", async () => {
    website = () => MiniflareResponse.json({ userId: "user-out" });
    const signIn = async () => cookieFrom(await fetchRelay(`https://app.${BASE}/__signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://website.test" },
      body: new URLSearchParams({ token: "a.b.c" }).toString(),
    }));
    const [first, second] = [await signIn(), await signIn()];
    const signedIn = async (cookie: string) => (await fetchRelay(`https://app.${BASE}/api/v1/system/version`, { headers: { cookie } })).status !== 401;
    const signOut = (cookie: string, origin: string) => fetchRelay(`https://app.${BASE}/__signout`, { method: "POST", headers: { cookie, origin } });
    expect((await signOut(first, "https://evil.test")).status).toBe(403);
    const out = await signOut(first, `https://app.${BASE}`);
    expect(out.status).toBe(200);
    expect(out.headers.get("set-cookie")).toContain(`${SESSION_COOKIE}=;`);
    expect(await signedIn(first)).toBe(false);
    expect(await signedIn(second)).toBe(true);
    // Its next page load goes to /m asking first, so the website login it still has doesn't sign it straight back in.
    const marker = /__Host-cloudroom-signed-out=1/.exec(out.headers.get("set-cookie") ?? "")![0];
    const back = await fetchRelay(`https://app.${BASE}/`, { headers: { ...HTML, cookie: marker } });
    expect(back.headers.get("location")).toBe("https://website.test/m?signed_out=1");

    const revoke = (secret: string) => fetchRelay(`https://${BASE}/api/account/phones/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
      body: JSON.stringify({ user_id: "user-out" }),
    });
    expect((await revoke("wrong")).status).toBe(401);
    expect(await signedIn(second)).toBe(true);
    expect((await revoke("signal-secret")).status).toBe(200);
    expect(await signedIn(second)).toBe(false);
    website = () => MiniflareResponse.json({ userId: "user-1" });
  });

  it("signs a phone in on an account with no Mac, serves the edge copy, and moves it to a Mac once one is online", async () => {
    website = () => MiniflareResponse.json({ userId: "user-cloud-only" });
    const signedIn = await fetchRelay(`https://app.${BASE}/__signin`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://website.test" },
      body: new URLSearchParams({ token: "a.b.c" }).toString(),
    });
    expect(signedIn.status).toBe(302);
    const cookie = cookieFrom(signedIn);
    const get = (path: string, headers: Record<string, string> = {}) => fetchRelay(`https://app.${BASE}${path}`, { headers: { cookie, ...headers } });
    edgeHtml = true;
    try {
      const copy = await get("/", HTML);
      expect(copy.headers.get("x-cloudroom-edge-fallback")).toBe("edge");
      expect(await copy.text()).toContain("Edge PWA");
    } finally {
      edgeHtml = false;
    }
    const version = await get("/api/v1/system/version");
    expect(version.status).toBe(503);
    expect(version.headers.get("x-room-tunnel-offline")).toBe("1");

    const mac = await register("12121212121212121212121212121212");
    serveMac((await fetchRelay(`${mac.serverUrl}/__tunnel?v=1`, {
      headers: { upgrade: "websocket", authorization: `Bearer ${mac.credential}` },
    })).webSocket!);
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The open app's Mac probe finds it too, so the app leaves Mac-off mode without a reload.
    expect((await get("/api/v1/system/version")).headers.get("x-cloudroom-mac")).toBe(mac.handle);
    const page = await get("/", HTML);
    expect(page.headers.get("x-cloudroom-mac")).toBe(mac.handle);
    expect(await page.text()).toBe("mac:app:/");
    website = () => MiniflareResponse.json({ userId: "user-1" });
  });

  it("shows the offline page when the Mac is not connected", async () => {
    const cookie = await legacyPhoneCookie();
    // A normal close: the relay does not wait for this Mac to come back.
    tunnel.close(1000, "quit");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const page = await fetchRelay(`https://${handle}.${BASE}/`, {
      headers: { ...HTML, cookie },
    });
    expect(page.status).toBe(503);
    expect(page.headers.get(OFFLINE_HEADER)).toBe("1");
    const html = await page.text();
    expect(html).toContain("Your computer is offline");
    expect(html).not.toContain("Mac");
    const fromOtherAddress = await fetchRelay(`https://${handle}.${BASE}/`, {
      headers: { ...HTML, cookie, "mf-sec-fetch-mode": "navigate", "sec-fetch-site": "same-site" },
    });
    expect(fromOtherAddress.status).toBe(503);
    expect(fromOtherAddress.headers.get(OFFLINE_HEADER)).toBeNull();
    expect(fromOtherAddress.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
  });

  it("tells a remote host which computer is offline (#3274)", async () => {
    const mac = await register("32743274327432743274327432743274");
    const asMac = { authorization: `Bearer ${mac.credential}`, "content-type": "application/json" };
    await fetchRelay(`https://${BASE}/api/computers`, { method: "POST", headers: asMac, body: JSON.stringify({ name: "Studio Mac" }) });
    const added = await fetchRelay(`https://${BASE}/api/machines`, { method: "POST", headers: asMac, body: "{}" });
    const machine = (await added.json()) as { credential: string };
    const spawn = await fetchRelay(`${mac.serverUrl}/api/v1/threads`, {
      method: "POST",
      headers: { [MACHINE_CREDENTIAL_HEADER]: machine.credential },
      body: "{}",
    });
    expect(spawn.status).toBe(503);
    expect(spawn.headers.get("x-bb-tunnel-offline")).toBe("1");
    expect(await spawn.text()).toBe(
      'cloudroom: "Studio Mac" is offline. This host reaches Cloudroom through it: wake it or open Cloudroom on it, then try again.\n',
    );
  });

  it("lists remote sessions, notifies the Mac on new sign-in, and revokes one device without dropping others", async () => {
    const dialed = await dial(credential);
    if (!dialed.webSocket) throw new Error(`tunnel dial failed: ${dialed.status}`);
    tunnel = dialed.webSocket;
    serveMac(tunnel);
    seen.length = 0;

    const app = `https://app.${BASE}`;
    const db = await mf.getD1Database("DB");
    // Account sign-in starts on the most recently seen Mac.
    await db.prepare("UPDATE server SET last_seen_at = ? WHERE handle = ?").bind(Date.now(), handle).run();
    const signIn = async (userAgent: string) => cookieFrom(await fetchRelay(`${app}/__signin`, {
      method: "POST",
      headers: { origin: "https://website.test", "content-type": "application/x-www-form-urlencoded", "user-agent": userAgent },
      body: new URLSearchParams({ token: "a.b.c" }).toString(),
    }));
    const cookie1 = await signIn("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1");
    const cookie2 = await signIn("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36");

    // The background session-connected relay push reaches the Mac.
    await seenOnce((req) => req.path === "/api/v1/cloudroom/connect/session-connected" && req.headers[RELAY_SIGNAL_HEADER] === "session-connected");

    const listed = await fetchRelay(`https://${BASE}/api/phone-sessions/list`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}` },
    });
    expect(listed.status).toBe(200);
    const { sessions } = (await listed.json()) as { sessions: { id: string; label: string; kind: string }[] };
    const iphone = sessions.find((s) => s.label === "iPhone · Safari");
    const chrome = sessions.find((s) => s.label === "Mac · Chrome");
    expect(iphone).toBeDefined();
    expect(chrome).toBeDefined();

    // Open live visitor WebSockets for both devices plus a port share minted from device 1.
    const shareHop1 = await fetchRelay(`${app}/__share?mac=${handle}&port=3000&return=/`, { headers: { cookie: cookie1 } });
    expect(shareHop1.status).toBe(302);
    const sharePair1 = await fetchRelay(shareHop1.headers.get("location")!);
    const shareCookie1 = cookieFrom(sharePair1);
    const shareHopUnused = await fetchRelay(`${app}/__share?mac=${handle}&port=3001&return=/`, { headers: { cookie: cookie1 } });
    const unusedShareUrl = shareHopUnused.headers.get("location")!;

    const ws1Resp = await fetchRelay(`${app}/ws`, { headers: { upgrade: "websocket", cookie: cookie1 } });
    const ws2Resp = await fetchRelay(`${app}/ws`, { headers: { upgrade: "websocket", cookie: cookie2 } });
    const shareWsResp = await fetchRelay(`https://${handle}--3000.${BASE}/ws`, { headers: { upgrade: "websocket", cookie: shareCookie1 } });
    expect(ws1Resp.status).toBe(101);
    expect(ws2Resp.status).toBe(101);
    expect(shareWsResp.status).toBe(101);
    const ws1 = ws1Resp.webSocket!;
    const ws2 = ws2Resp.webSocket!;
    const shareWs = shareWsResp.webSocket!;
    for (const socket of [ws1, ws2, shareWs]) {
      socket.accept();
      const echoed = new Promise<unknown>((resolve) => {
        socket.addEventListener("message", (event) => resolve(event.data), { once: true });
      });
      socket.send("alive");
      expect(await echoed).toBe("alive");
    }
    const ws1Closed = new Promise<void>((resolve) => {
      ws1.addEventListener("close", () => { ws1.close(); resolve(); }, { once: true });
    });
    const shareWsClosed = new Promise<void>((resolve) => {
      shareWs.addEventListener("close", () => { shareWs.close(); resolve(); }, { once: true });
    });
    let ws2Closed = false;
    ws2.addEventListener("close", () => { ws2Closed = true; });

    const revokeOne = await fetchRelay(`https://${BASE}/api/phone-sessions/revoke-one`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: iphone!.id }),
    });
    expect(revokeOne.status).toBe(200);
    expect(await revokeOne.json()).toEqual({ revoked: true });

    await Promise.race([
      Promise.all([ws1Closed, shareWsClosed]),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Sockets stayed open: ws1=${ws1.readyState} share=${shareWs.readyState} ws2=${ws2.readyState}`)), 1000)),
    ]);
    expect(ws2Closed).toBe(false);
    const ws2Echo = new Promise<unknown>((resolve) => {
      ws2.addEventListener("message", (event) => resolve(event.data), { once: true });
    });
    ws2.send("still-alive");
    expect(await ws2Echo).toBe("still-alive");

    const r1 = await fetchRelay(`${app}/api/ping`, { headers: { cookie: cookie1 } });
    const rShare = await fetchRelay(`https://${handle}--3000.${BASE}/api/ping`, { headers: { cookie: shareCookie1 } });
    const rUnused = await fetchRelay(unusedShareUrl);
    const r2 = await fetchRelay(`${app}/api/ping`, { headers: { cookie: cookie2 } });
    expect(r1.status).toBe(401);
    expect(r1.headers.get("x-cloudroom-session-revoked")).toBe("1");
    expect(rShare.status).toBe(401);
    expect(rShare.headers.get("x-cloudroom-session-revoked")).toBe("1");
    expect(rUnused.status).toBe(400);
    expect(r2.status).toBe(200);

    // Retry after an interrupted DO close (revoked_at set, closed_at NULL) still finds the session and completes closure.
    await db.prepare("UPDATE session SET closed_at = NULL WHERE id = ?").bind(iphone!.id).run();
    const retryRevoke = await fetchRelay(`https://${BASE}/api/phone-sessions/revoke-one`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: iphone!.id }),
    });
    expect(retryRevoke.status).toBe(200);
    expect(await retryRevoke.json()).toEqual({ revoked: true });
    // After completion, a subsequent revoke reports revoked: false.
    const alreadyDone = await fetchRelay(`https://${BASE}/api/phone-sessions/revoke-one`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: iphone!.id }),
    });
    expect(await alreadyDone.json()).toEqual({ revoked: false });

    // Machine credentials cannot mutate owner general settings through the relay.
    const addedMachine = await fetchRelay(`https://${BASE}/api/machines`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "worker" }),
    });
    const { credential: machineCred } = (await addedMachine.json()) as { credential: string };
    const machineSettings = await fetchRelay(`https://${handle}.${BASE}/api/v1/settings/general`, {
      method: "PUT",
      headers: { "x-bb-connect-machine": machineCred, "content-type": "application/json" },
      body: "{}",
    });
    expect(machineSettings.status).toBe(403);

    ws2.close(1000, "done");
  });

  it("delivers /api/phones-changed to /__cloud/events without waking Macs, and closes the socket on session revoke", async () => {
    seen.length = 0;
    const cookie = await legacyPhoneCookie();
    const eventsResp = await fetchRelay(`https://${handle}.${BASE}/__cloud/events`, {
      headers: { upgrade: "websocket", cookie, origin: `https://${handle}.${BASE}` },
    });
    expect(eventsResp.status).toBe(101);
    const eventsWs = eventsResp.webSocket!;
    eventsWs.accept();
    eventsWs.send("hello");

    const received = new Promise<string>((resolve) => {
      eventsWs.addEventListener("message", (event) => resolve(String(event.data)), { once: true });
    });
    const closed = new Promise<void>((resolve) => {
      eventsWs.addEventListener("close", () => { eventsWs.close(); resolve(); }, { once: true });
    });

    const ping = await fetchRelay(`https://${BASE}/api/phones-changed`, {
      method: "POST",
      headers: { authorization: "Bearer signal-secret", "content-type": "application/json" },
      body: JSON.stringify({ user_id: "user-1" }),
    });
    expect(ping.status).toBe(202);
    expect(JSON.parse(await received)).toMatchObject({ type: "threads-changed" });
    // Phone-only signals must never wake online Macs.
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(seen.some((req) => req.path.includes("threads-changed"))).toBe(false);

    // Revoking phone sessions immediately closes the hibernatable events socket.
    const revoke = await fetchRelay(`https://${BASE}/api/phone-sessions/revoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${credential}` },
    });
    expect(revoke.status).toBe(200);
    await Promise.race([
      closed,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`events socket stayed open after revoke (readyState=${eventsWs.readyState})`)), 1000)),
    ]);
  });

  it("tells an account's background helpers to check now when a sandbox woke, never for other news, and only a signed-in one", async () => {
    const connect = () => fetchRelay(`https://${BASE}/api/helper-events`, { headers: { upgrade: "websocket", authorization: DESKTOP_AUTH } });
    const signedIn = website;
    website = () => new MiniflareResponse(null, { status: 403 });
    expect((await connect()).status).toBe(403);
    website = signedIn;
    const helper = (await connect()).webSocket!;
    const heard: string[] = [];
    helper.accept();
    helper.addEventListener("message", (event) => { heard.push(String(event.data)); });
    const closed = new Promise<void>((resolve) => { helper.addEventListener("close", () => { helper.close(); resolve(); }); });
    const signal = (scope: string, path = "threads-changed") => fetchRelay(`https://${BASE}/api/${path}`, {
      method: "POST", headers: { authorization: "Bearer signal-secret", "content-type": "application/json" }, body: JSON.stringify({ user_id: "user-1", scope }),
    });
    await signal("phones", "phones-changed");
    await signal("all");
    await signal("woke");
    await expect.poll(() => heard).toEqual(["check"]);
    helper.send(HEARTBEAT_REQUEST);
    await expect.poll(() => heard.at(-1)).toBe(HEARTBEAT_RESPONSE);
    // Every sign-out of the account's devices ends it. A helper still signed in just connects again.
    await fetchRelay(`https://${BASE}/api/phone-sessions/revoke`, { method: "POST", headers: { authorization: `Bearer ${credential}` } });
    await closed;
  });

  it("falls back to edge ASSETS when an online Mac returns 404 for a content-hashed /assets/* file", async () => {
    const cookie = await legacyPhoneCookie();
    edgeHtml = true;
    try {
      const fallbackJs = await fetchRelay(`https://${handle}.${BASE}/assets/edge-only-bundle.js`, {
        headers: { cookie },
      });
      expect(fallbackJs.status).toBe(200);
      expect(fallbackJs.headers.get("x-cloudroom-edge-fallback")).toBe("edge");
      expect(await fallbackJs.text()).toContain("edge");

      // Truly missing assets (404 on both Mac and edge) stay 404, never serving HTML even with Accept: text/html.
      const missing = await fetchRelay(`https://${handle}.${BASE}/assets/missing.js`, {
        headers: { ...HTML, cookie },
      });
      expect(missing.status).toBe(404);
      expect(missing.headers.get("x-cloudroom-edge-fallback")).toBeNull();
    } finally {
      edgeHtml = false;
    }
  });

  it("serves /edge-plugins.json straight from edge ASSETS without hitting an online Mac", async () => {
    const cookie = await legacyPhoneCookie();
    seen.length = 0;
    const response = await fetchRelay(`https://${handle}.${BASE}/edge-plugins.json`, {
      headers: { cookie },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-cloudroom-edge-fallback")).toBe("edge");
    expect(await response.text()).toBe('{"plugins":[]}');
    expect(seen.some((entry) => entry.path === "/edge-plugins.json")).toBe(false);
  });

  it("preserves the reconnect gap hold on app.cloudroom.run when a Mac tunnel drops briefly", async () => {
    const prevWebsite = website;
    website = () => MiniflareResponse.json({ userId: "user-hold" });
    edgeHtml = true;
    let heldWs: ClientWebSocket | undefined;
    try {
      const mac = await register("99999999999999999999999999999999");
      const dialMac = () =>
        fetchRelay(`${mac.serverUrl}/__tunnel?v=2`, {
          headers: { upgrade: "websocket", authorization: `Bearer ${mac.credential}` },
        });
      const dropped = (await dialMac()).webSocket!;
      dropped.accept();

      const signIn = await fetchRelay(`https://app.${BASE}/__signin`, {
        method: "POST",
        headers: { origin: "https://website.test", "content-type": "application/x-www-form-urlencoded" },
        body: "token=a.b.c",
      });
      expect(signIn.status).toBe(302);
      const cookie = cookieFrom(signIn);

      // Non-1000 close enters the 8 s reconnect hold (`holding: true`).
      dropped.close(1001, "brief drop");
      await new Promise((resolve) => setTimeout(resolve, 100));

      const pagePromise = fetchRelay(`https://app.${BASE}/`, { headers: { ...HTML, cookie } });
      await new Promise((resolve) => setTimeout(resolve, 150));

      const redialed = await dialMac();
      expect(redialed.webSocket).toBeTruthy();
      heldWs = redialed.webSocket!;
      serveMac(heldWs);

      const page = await pagePromise;
      expect(page.status).toBe(200);
      expect(page.headers.get("x-cloudroom-edge-fallback")).toBeNull();
      expect(await page.text()).toBe("mac:app:/");
    } finally {
      heldWs?.close(1000, "done");
      edgeHtml = false;
      website = prevWebsite;
    }
  });

  it("falls back to edge HTML after 5s when a zombie Mac socket hangs on a static HTML route without injecting offline meta", async () => {
    const cookie = await legacyPhoneCookie();
    edgeHtml = true;
    try {
      const startedAt = Date.now();
      const response = await fetchRelay(`https://${handle}.${BASE}/hang-html`, {
        headers: { ...HTML, cookie },
      });
      const elapsedMs = Date.now() - startedAt;
      const html = await response.text();
      expect(response.status).toBe(200);
      expect(response.headers.get("x-cloudroom-edge-fallback")).toBe("edge");
      expect(html).toContain("Edge PWA");
      expect(html).not.toContain('name="cloudroom-mac-offline"');
      expect(elapsedMs).toBeLessThan(12_000);
    } finally {
      edgeHtml = false;
    }
  }, 15_000);

  it("serves edge PWA via / (not /index.html 307) only while the Mac is offline, injects offline meta, and keeps /api/* at 503", async () => {
    const cookie = await legacyPhoneCookie();
    edgeHtml = true;
    try {
      // Mac online: never serves edge fallback.
      const online = await fetchRelay(`https://${handle}.${BASE}/`, { headers: { ...HTML, cookie } });
      expect(online.status).toBe(200);
      expect(online.headers.get("x-cloudroom-edge-fallback")).toBeNull();
      expect(await online.text()).toBe("mac:app:/");

      // Mac goes offline: HTML routes and static assets fall back to edge ASSETS via / (not 307 /index.html).
      tunnel.close(1000, "offline");
      await new Promise((resolve) => setTimeout(resolve, 100));

      const fallbackHtml = await fetchRelay(`https://${handle}.${BASE}/threads/thr_abc`, {
        headers: { ...HTML, cookie },
      });
      const html = await fallbackHtml.text();
      expect(fallbackHtml.status).toBe(200);
      expect(fallbackHtml.headers.get("x-cloudroom-edge-fallback")).toBe("edge");
      expect(html).toContain("Edge PWA");
      expect(html).toContain('<meta name="cloudroom-mac-offline" content="1">');
      expect(html).toContain(`<meta name="cloudroom-mac" content="${handle}">`);

      const fallbackJs = await fetchRelay(`https://${handle}.${BASE}/assets/edge-only-bundle.js`, {
        headers: { cookie },
      });
      expect(fallbackJs.status).toBe(200);
      expect(fallbackJs.headers.get("x-cloudroom-edge-fallback")).toBe("edge");
      expect(await fallbackJs.text()).toContain("edge");

      // Backend API paths MUST remain 503 offline even when Accept: text/html is sent, so macOffline() triggers.
      const apiVersion = await fetchRelay(`https://${handle}.${BASE}/api/v1/system/version`, {
        headers: { ...HTML, cookie },
      });
      expect(apiVersion.status).toBe(503);
      expect(apiVersion.headers.get("x-room-tunnel-offline")).toBe("1");
      expect(apiVersion.headers.get("x-bb-tunnel-offline")).toBe("1");
    } finally {
      edgeHtml = false;
    }
  });
});

describe("host and path parsing", () => {
  it("accepts handles and port shares only", () => {
    expect(parseVisitorHost(`abc.${BASE}`, BASE)).toEqual({ handle: "abc", target: null });
    expect(parseVisitorHost(`abc--8080.${BASE}`, BASE)).toEqual({ handle: "abc", target: "8080" });
    expect(parseVisitorHost(`abc--99999.${BASE}`, BASE)).toBeNull();
    expect(parseVisitorHost(`a.b.${BASE}`, BASE)).toBeNull();
    expect(parseVisitorHost(`evil.com`, BASE)).toBeNull();
  });

  it("only returns to pages on the same host, read the way a browser reads them", () => {
    const origin = `https://abc--3000.${BASE}`;
    expect(returnUrl(origin, "/thread/1?x=2")).toBe(`${origin}/thread/1?x=2`);
    expect(returnUrl(origin, null)).toBe(`${origin}/`);
    for (const offHost of [
      "//evil.com",
      "/\\evil.com",
      "https://evil.com",
      "/\t/evil.com",
      "/\t\\evil.com",
      "/\n/evil.com",
      "/\r/evil.com",
      "javascript:alert(1)",
      `http://abc--3000.${BASE}/x`,
      `blob:${origin}/id`,
      `https://user:pass@abc--3000.${BASE}/x`,
      `${origin}@evil.com/`,
      `${origin}.evil.com/`,
      "https://[",
    ]) {
      expect(returnUrl(origin, offHost)).toBe(`${origin}/`);
    }
    expect(returnUrl(origin, "/a/..//evil.com")).toBe(`${origin}//evil.com`);
    expect(returnUrl(origin, "/x?")).toBe(`${origin}/x?`);
    expect(returnUrl(origin, "/a\u0000b\u007f/é")).toBe(`${origin}/a%00b%7F/%C3%A9`);
    expect(SESSION_COOKIE.startsWith("__Host-")).toBe(true);
  });
});
