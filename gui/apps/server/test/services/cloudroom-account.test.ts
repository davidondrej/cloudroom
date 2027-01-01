import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { cloudroomThreads, threads } from "@cloudroom/db";
import { eq } from "drizzle-orm";
import { cloudroom } from "../../src/services/cloudroom/commands.js";
import { cloudroomAccount, CloudroomAccountService, pendingLoginTimeoutMs } from "../../src/services/cloudroom/account.js";
import { CodexAccounts } from "../../src/services/cloudroom/codex-accounts.js";
import { createTestAppHarness } from "../helpers/test-app.js";
import { seedHostSession, seedProjectWithSource, seedThread } from "../helpers/seed.js";

const owners = [{ id: "11111111-1111-4111-8111-111111111111", email: "one@example.invalid" }, { id: "22222222-2222-4222-8222-222222222222", email: "two@example.invalid" }];
const listen = async (server: Server) => {
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Not listening");
  return `http://127.0.0.1:${address.port}`;
};
const close = async (server: Server) => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); };

it("pairs through a loopback callback, keeps secrets out of status, persists/reconnects, and signs out without touching history or the VM", async () => {
  const harness = await createTestAppHarness();
  const { host } = seedHostSession(harness.deps);
  const { project } = seedProjectWithSource(harness.deps, { hostId: host.id });
  const account = cloudroomAccount(harness.deps);
  const token = "core-fixture-" + "x".repeat(40), gateToken = "gate-fixture-secret";
  let owner = owners[0]!;
  let offline = false;
  const coreCalls: string[] = [];
  const core = createServer((req, res) => {
    coreCalls.push(req.url!);
    expect(req.headers.authorization).toBe(`Bearer ${token}`);
    expect(req.headers.cookie).toBe(`_port_auth=${gateToken}`);
    res.writeHead(offline ? 503 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(req.url === "/v1/capabilities" ? { version: 1, repository: "/code/prepared", stop: true, resume: true, launch_settings: true, harnesses: [{ id: "codex", model: "test" }] } : { ready: true }));
  });
  const coreUrl = await listen(core);
  let expectedChallenge = "";
  let redemptionDelay: Promise<void> | null = null;
  let redeemed = 0;
  const website = createServer(async (req, res) => {
    if (req.url === "/api/desktop/onboarding") {
      expect(req.headers.origin).toBeUndefined();
      expect(req.headers.cookie).toBeUndefined();
      expect(owners.map(item => `Basic ${Buffer.from(`${item.id}:${token}`).toString("base64")}`)).toContain(req.headers.authorization);
      let text = ""; for await (const chunk of req) text += chunk;
      const progress = JSON.parse(text);
      expect(progress.connected).toBe(true);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ macConnectedAt: "2026-09-20T12:00:00Z", projectSelectedAt: progress.projectSelected ? "2026-09-20T12:00:00Z" : null, firstMessageAt: null }));
      return;
    }
    expect(req.url).toBe("/api/desktop/redeem");
    expect(req.headers.origin).toBeUndefined();
    expect(req.headers.cookie).toBeUndefined();
    let text = ""; for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    expect(createHash("sha256").update(body.verifier).digest("hex")).toBe(expectedChallenge);
    if (body.code === "EEEEFFFF" || body.code === "e".repeat(64)) { res.writeHead(401); res.end(); return; }
    expect(["c".repeat(64), "K7QFM2XD"]).toContain(body.code);
    redeemed++;
    if (redemptionDelay) await redemptionDelay;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ account: owner, connection: { url: coreUrl, token, gateToken } }));
  });
  const websiteUrl = await listen(website);
  const request = async (path: string, body?: unknown, headers?: Record<string, string>) => harness.app.request(`/api/v1/cloudroom/account${path}`, {
    method: body === undefined ? "GET" : "POST", headers: { "Content-Type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const start = async () => {
    const response = await request("/sign-in", { projectId: project.id, websiteUrl });
    expect(response.status).toBe(200);
    const url = new URL((await response.json()).url);
    expectedChallenge = url.searchParams.get("challenge")!;
    expect(url.href).not.toContain(token);
    expect(url.href).not.toContain(gateToken);
    return url;
  };
  const finish = (url: URL, state = url.searchParams.get("state")!) => fetch(`${url.searchParams.get("callback")}?${new URLSearchParams({ code: "c".repeat(64), state })}`);
  const savedPath = join(harness.deps.config.dataDir, "cloudroom.json");
  try {
    expect((await request("/sign-in", { projectId: project.id }, { Origin: "https://attacker.invalid" })).status).toBe(403);
    await expect(account.signIn({ projectId: project.id, websiteUrl: "https://attacker.invalid" })).rejects.toThrow("Cloudroom website");
    const url = await start();
    expect((await request("").then(r => r.json())).signingIn).toBe(true);
    const rejected = await finish(url, "d".repeat(64));
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toContain("<h1>Sign-in not completed</h1>");
    expect((await fetch(url.searchParams.get("callback")!, { method: "POST", body: new URLSearchParams({ code: "c".repeat(64), state: url.searchParams.get("state")! }) })).status).toBe(400);
    expect(redeemed).toBe(0);
    const callbackResponse = await finish(url);
    expect(callbackResponse.status).toBe(200);
    expect(callbackResponse.headers.get("content-type")).toContain("text/html");
    const confirmation = await callbackResponse.text();
    expect(confirmation).toContain("<h1>You’re signed in</h1>");
    expect(confirmation).toContain('href="cloudroom://open"');
    expect(confirmation).toContain("--accent:#bfff00");
    expect(confirmation).not.toContain("#fd360e");
    for (const secret of [token, gateToken, url.searchParams.get("state")!, "c".repeat(64)]) expect(confirmation).not.toContain(secret);
    expect(callbackResponse.headers.get("cache-control")).toBe("no-store");
    expect(callbackResponse.headers.get("referrer-policy")).toBe("no-referrer");
    const nonce = confirmation.match(/<style nonce="([a-f0-9]+)">/)?.[1];
    expect(nonce).toMatch(/^[a-f0-9]{32}$/);
    expect(callbackResponse.headers.get("content-security-policy")).toContain(`style-src 'nonce-${nonce}'`);
    expect(callbackResponse.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(callbackResponse.headers.get("x-content-type-options")).toBe("nosniff");
    const status = await request("").then(r => r.json());
    expect(status).toMatchObject({ ready: true, account: owners[0], signedOut: false, projectId: project.id, signingIn: false });
    expect(JSON.stringify(status)).not.toContain(token);
    expect(JSON.stringify(status)).not.toContain(gateToken);
    expect((await stat(savedPath)).mode & 0o777).toBe(0o600);
    expect(await new CloudroomAccountService(harness.deps).status()).toMatchObject({ account: owners[0], ready: true });
    await expect(finish(url)).rejects.toThrow();
    expect(redeemed).toBe(1);
    offline = true;
    expect(await account.status()).toMatchObject({ ready: false, account: owners[0] });
    offline = false;
    expect(await account.status()).toMatchObject({ ready: true, account: owners[0] });

    const thread = seedThread(harness.deps, { projectId: project.id });
    harness.db.update(threads).set({ executionTarget: "cloud" }).where(eq(threads.id, thread.id)).run();
    harness.db.insert(cloudroomThreads).values({ threadId: thread.id, coreUrl, sessionId: "existing", startRequestId: "existing", model: "test", reasoning: "medium" }).run();
    expect((await request("/logout", {})).status).toBe(200);
    const saved = await readFile(savedPath, "utf8");
    expect(saved).not.toContain(token); expect(saved).not.toContain(gateToken);
    expect(saved).toContain(owners[0]!.id);
    expect(await request("").then(r => r.json())).toMatchObject({ ready: false, account: null, signedOut: true });
    expect(harness.db.select().from(cloudroomThreads).all()).toHaveLength(1);
    await expect(cloudroom(harness.deps).control(thread.id, "stop")).rejects.toThrow(/sign in/i);
    expect(coreCalls.some(path => path.includes("/stop") || path.includes("/close"))).toBe(false);
    owner = owners[1]!;
    const manual = await start();
    expect(manual.searchParams.has("manual")).toBe(false);
    expect(manual.searchParams.has("trace")).toBe(false);
    const paste = (code: string) => request("/sign-in-code", { code });
    expect((await paste("short")).status).toBe(400);
    expect((await paste("0000-0000")).status).toBe(400);
    expect((await paste("EEEE-FFFF")).status).toBe(400);
    expect((await account.status()).signingIn).toBe(true);
    expect((await paste("k7qf-m2xd")).status).toBe(200);
    expect((await paste("K7QF-M2XD")).status).toBe(409);
    await expect(finish(manual)).rejects.toThrow();
    expect(await account.status()).toMatchObject({ ready: true, account: owners[1] });
    expect(harness.db.select().from(cloudroomThreads).get()?.accountId).toBe(owners[0]!.id);
    await expect(cloudroom(harness.deps).control(thread.id, "stop")).rejects.toThrow("Sign in to the account that owns this thread.");
    await account.logout();
    owner = owners[0]!;
    expect((await finish(await start())).status).toBe(200);
    expect(await account.status()).toMatchObject({ ready: true, account: owners[0] });
    await expect(cloudroom(harness.deps).threadClient(thread.id)).resolves.toBeDefined();
    expect(coreCalls.some(path => path.includes("/stop") || path.includes("/close"))).toBe(false);
    await account.logout();

    const cancelled = await start();
    expect((await request("/cancel", {})).status).toBe(200);
    await expect(finish(cancelled)).rejects.toThrow();
    expect((await paste("K7QF-M2XD")).status).toBe(409);
    let release!: () => void;
    redemptionDelay = new Promise<void>(resolve => { release = resolve; });
    const inFlightUrl = await start();
    const inFlight = finish(inFlightUrl).catch(() => null);
    await expect.poll(() => redeemed).toBe(4);
    expect((await finish(inFlightUrl)).status).toBe(400);
    expect((await paste("K7QF-M2XD")).status).toBe(409);
    expect((await account.status()).signingIn).toBe(true);
    await account.logout();
    release();
    await inFlight;
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(await account.status()).toMatchObject({ ready: false, account: null, signingIn: false });
    expect(await readFile(savedPath, "utf8")).not.toContain(token);
  } finally {
    account.cancel(); cloudroom(harness.deps).stop(); await close(website); await close(core); await harness.cleanup();
  }
}, 15000);

it("keeps browser sign-in open while a VM is provisioned and does not call the website or hosting when it expires", async () => {
  const harness = await createTestAppHarness();
  const account = cloudroomAccount(harness.deps);
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  let expire: (() => void) | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(String(input));
    return realFetch(input, init);
  }) as typeof fetch;
  globalThis.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
    if (ms === pendingLoginTimeoutMs) {
      expire = () => { (fn as () => void)(); };
      return realTimeout(() => {}, 0);
    }
    return realTimeout(fn as never, ms as never, ...(args as []));
  }) as unknown as typeof setTimeout;
  try {
    expect(pendingLoginTimeoutMs).toBe(30 * 60_000);
    expect(pendingLoginTimeoutMs).not.toBe(5 * 60_000);
    const started = await account.signIn({ websiteUrl: "http://127.0.0.1:9" });
    expect(started.url).toContain("/desktop?");
    expect(expire).toBeTypeOf("function");
    expect((await account.status()).signingIn).toBe(true);
    account.cancel();
    expect((await account.status()).signingIn).toBe(false);
    expect((await account.status()).signInError).toBeNull();
    await account.signIn({ websiteUrl: "http://127.0.0.1:9" });
    expect((await account.status()).signingIn).toBe(true);
    expire?.();
    expect((await account.status()).signInError).toBe("Sign-in expired. Try again.");
    expect((await account.status()).signingIn).toBe(false);
    expect(calls.filter(url => /^https:|\/api\/setup/.test(url))).toEqual([]);
  } finally {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
    account.cancel();
    await harness.cleanup();
  }
});

it("tells a signed-out user to sign in to Cloudroom when they add a Codex account (#3351)", async () => {
  const harness = await createTestAppHarness();
  try {
    const response = await harness.app.request("/api/v1/cloudroom/account/codex-accounts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "start" }) });
    expect(response.status).not.toBe(500);
    expect((await response.json()).message).toContain("Sign in to Cloudroom");
  } finally {
    await harness.cleanup();
  }
});

// OpenAI stopped accepting an added account's token after a plan change, but it had days left, so nothing renewed it
// (#4704). Only the selected account renews: another one's 401 shows as before.
it("a Codex usage 401 renews the selected account on the website once, and a refused renewal shows Sign in again", async () => {
  const harness = await createTestAppHarness();
  const row = (
    accessToken: string,
    plan: string,
    error: string | null = null,
    id = "a",
  ) => ({
    id,
    name: null,
    email: "a@example.invalid",
    plan,
    accountId: "acct",
    error,
    accessToken,
    expiresAt: Date.now() + 9 * 86_400_000,
  });
  let renewal = row("token-new", "Plus"),
    listed = row("token-old", "Go");
  const calls: string[] = [];
  const codex = (file: string) =>
    new CodexAccounts(
      async (body) => {
        calls.push(String(body.action));
        return {
          selected: "a",
          accounts: [
            body.action === "renew" ? renewal : listed,
            row("token-b", "Go", null, "b"),
          ],
        };
      },
      async () => ({
        website: "http://127.0.0.1:9",
        userId: "user-fixture",
        token: "fake-token",
      }),
      join(harness.deps.config.dataDir, file),
      () => {},
    );
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) =>
    new Headers(init?.headers).get("authorization") === "Bearer token-new"
      ? Response.json({
          rate_limit: {
            primary_window: { used_percent: 3, limit_window_seconds: 18_000 },
          },
        })
      : new Response(null, { status: 401 }),
  );
  const list = async (accounts: CodexAccounts) =>
    (
      (await accounts.request({ action: "list" })) as {
        accounts: {
          plan: string | null;
          error: string | null;
          windows: unknown[];
        }[];
      }
    ).accounts;
  const first = async (accounts: CodexAccounts) => (await list(accounts))[0];
  try {
    const renewed = codex("one.json");
    expect(await list(renewed)).toMatchObject([
      { plan: "Plus", error: null, windows: [{ usedPercent: 3 }] },
      { error: "Codex usage failed (HTTP 401)." },
    ]);
    expect(
      (await renewed.environment()).find(
        (entry) => entry.name === "CLOUDROOM_CODEX_ACCESS_TOKEN",
      )?.value,
    ).toBe("token-new");
    expect(calls).toEqual(["list", "renew"]);
    // A renewed token OpenAI rejects too renews again only after a failed turn, not on every read.
    renewal = row("token-bad", "Plus");
    calls.length = 0;
    const rejected = codex("three.json");
    await list(rejected);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
    await list(rejected);
    expect(calls).toEqual(["list", "renew"]);
    // OpenAI refused the renewal: the account says so at once, and later reads don't ask the website again.
    renewal = row(
      "token-dead",
      "Go",
      "Sign in again. OpenAI refused to renew this login (refresh_token_reused).",
    );
    calls.length = 0;
    const refused = codex("two.json");
    expect((await first(refused))?.error).toMatch(/^Sign in again\./);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
    expect((await first(refused))?.error).toMatch(/^Sign in again\./);
    expect(calls).toEqual(["list", "renew"]);
    // Signed in again: the new token is read at once, not shown as refused.
    listed = row("token-new", "Plus");
    await refused.request({ action: "use", id: "a" });
    expect((await first(refused))?.error).toBeNull();
  } finally {
    vi.restoreAllMocks();
    await harness.cleanup();
  }
});

// A token OpenAI stops accepting minutes after a good read: a failed turn checks it at once, a repeat check shares the
// renewal, a switch during it goes through at once, and a late reply never undoes the switch or writes the file after
// sign-out (#4704).
it("a failed turn's check renews at once, and a late renewal never undoes a switch or a sign-out", async () => {
  const harness = await createTestAppHarness();
  const site = { selected: "a" as string | null, token: "token-a1" };
  const reply = () => ({
    selected: site.selected,
    accounts: [
      {
        id: "a",
        name: null,
        email: "a@example.invalid",
        plan: "Plus",
        accountId: "acct",
        error: null,
        accessToken: site.token,
        expiresAt: Date.now() + 9 * 86_400_000,
      },
    ],
  });
  const calls: string[] = [];
  const deferred = () => {
    let resolve = () => {};
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  let release = () => {};
  let renewing = deferred(),
    sent = deferred(),
    switching: Promise<void> | null = null;
  let signedIn = true;
  const file = join(harness.deps.config.dataDir, "codex-accounts.json");
  const codex = new CodexAccounts(
    async (body) => {
      calls.push(String(body.action));
      if (body.action === "use") site.selected = body.id as string | null;
      const answer = reply();
      if (body.action === "use") {
        sent.resolve();
        await switching;
      }
      if (body.action !== "renew") return answer;
      // The website answers with the selection it read before a slow renewal finished.
      const { selected } = reply();
      const held = deferred();
      release = held.resolve;
      renewing.resolve();
      await held.promise;
      site.token = `${site.token}+`;
      return { ...reply(), selected };
    },
    async () =>
      signedIn
        ? {
            website: "http://127.0.0.1:9",
            userId: "user-fixture",
            token: "fake-token",
          }
        : null,
    file,
    () => {},
  );
  const rejected = new Set<string>();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) =>
    rejected.has(new Headers(init?.headers).get("authorization") ?? "")
      ? new Response(null, { status: 401 })
      : Response.json({}),
  );
  const token = async () =>
    (await codex.environment()).find(
      (entry) => entry.name === "CLOUDROOM_CODEX_ACCESS_TOKEN",
    )?.value ?? null;
  try {
    await codex.request({ action: "list" });
    rejected.add("Bearer token-a1");
    const checks = Promise.all([
      codex.request({ action: "check", id: "a" }),
      codex.request({ action: "check", id: "a" }),
    ]);
    await renewing.promise;
    await codex.request({ action: "use", id: null });
    expect(await token()).toBeNull();
    release();
    await checks;
    // The late reply was dropped, and the website's list after it has both the switch and the new token.
    expect(calls).toEqual(["list", "renew", "use", "list"]);
    expect(await token()).toBeNull();
    expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject({
      selected: null,
      accounts: [{ accessToken: "token-a1+" }],
    });
    // The renewal answers before a switch sent after it: the switch is kept, also in the file an offline restart
    // reads, and the next read asks the website again.
    await codex.request({ action: "use", id: "a" });
    rejected.add("Bearer token-a1+");
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    renewing = deferred();
    const checked = codex.request({ action: "check", id: "a" });
    await renewing.promise;
    const answer = deferred();
    switching = answer.promise;
    sent = deferred();
    const switched = codex.request({ action: "use", id: null });
    await sent.promise;
    release();
    await checked;
    answer.resolve();
    await switched;
    const offline = new CodexAccounts(
      async () => Promise.reject(new Error("offline")),
      async () => ({
        website: "http://127.0.0.1:9",
        userId: "user-fixture",
        token: "fake-token",
      }),
      file,
      () => {},
    );
    expect((await offline.environment()).length).toBe(0);
    calls.length = 0;
    expect(await token()).toBeNull();
    expect(calls).toEqual(["list"]);
    // Signed out while a later renewal runs: its reply never writes the file again.
    await codex.request({ action: "use", id: "a" });
    rejected.add("Bearer token-a1++");
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    renewing = deferred();
    const late = codex.request({ action: "check", id: "a" }).catch(() => null);
    await renewing.promise;
    signedIn = false;
    codex.reset();
    expect(await token()).toBeNull();
    release();
    await late;
    await expect(stat(file)).rejects.toThrow();
  } finally {
    vi.restoreAllMocks();
    await harness.cleanup();
  }
});

it("passes the website's Snippets errors through: 409 stays 409, a website 500 is 400, no website is 503 (#3791)", async () => {
  const harness = await createTestAppHarness();
  let reply = { status: 409, error: "The library changed during this operation. Retry with its current version." };
  const website = createServer((_req, res) => { res.writeHead(reply.status, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: reply.error })); });
  try {
    const url = await listen(website);
    const account = vi.spyOn(cloudroom(harness.deps).sandboxes, "account").mockResolvedValue({ website: url, userId: "user-fixture", token: "fake-token" });
    const sync = async () => {
      const response = await harness.app.request("/api/v1/cloudroom/account/snippets", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "exchange" }) });
      return [response.status, (await response.json()).message];
    };
    expect(await sync()).toEqual([409, reply.error]);
    reply = { status: 500, error: "Storage did not return a revision." };
    expect(await sync()).toEqual([400, reply.error]);
    account.mockResolvedValue({ website: "http://127.0.0.1:9", userId: "user-fixture", token: "fake-token" });
    expect((await sync())[0]).toBe(503);
  } finally {
    await close(website);
    await harness.cleanup();
  }
});
