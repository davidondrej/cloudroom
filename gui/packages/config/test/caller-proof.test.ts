import { spawnSync } from "node:child_process";
import { symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import {
  chmod,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import http, { createServer, type Server } from "node:http";
import { endianness, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CALLER_PROOF_STATUS_HEADER,
  CALLER_PROOF_TIMED_OUT_MESSAGE,
  CALLER_TOKEN_HEADER,
  callerTokenFor,
  checkOpenWithoutCallerProof,
  createCallerProofFetch,
  createCallerProofIssuer,
  createServerProofFetch,
  lsofListsCaller,
  proveLocalCaller,
  redactCallerCredentials,
  SERVER_CALLER_PROOF_PATH,
  SERVER_CHALLENGE_HEADER,
  SERVER_PROOF_HEADER,
  SERVER_READ_PROOF_PATH,
  ServerProofError,
  startLocalCallerProof,
  tcpConnectionOwner,
  type CallerProofIssuer,
} from "../src/caller-proof.js";

const dirs: string[] = [];

async function tempDataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "caller-proof-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    await chmod(join(dir, "caller-proofs"), 0o700).catch(() => {});
    await rm(dir, { force: true, recursive: true });
  }
});

const urlOf = (input: Parameters<typeof fetch>[0]) =>
  new URL(input instanceof Request ? input.url : String(input));

function issuerFetch(issuer: CallerProofIssuer, origin: string): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = urlOf(input);
    const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
      new Response(JSON.stringify(body), { headers, status });
    if (url.origin !== origin) throw new Error(`unexpected ${url.href}`);
    if (url.pathname === SERVER_CALLER_PROOF_PATH) return json(issuer.start());
    if (url.pathname.startsWith(`${SERVER_CALLER_PROOF_PATH}/`)) {
      const { claim } = JSON.parse(String(init?.body)) as { claim: string };
      const token = await issuer.finish(url.pathname.split("/").pop()!, claim);
      return token === null ? json({}, 403) : json({ token });
    }
    const token = new Headers(init?.headers).get(CALLER_TOKEN_HEADER);
    return issuer.verify(token ?? undefined)
      ? json({ ok: true })
      : json({}, 401, { [CALLER_PROOF_STATUS_HEADER]: "required" });
  }) as typeof fetch;
}

async function withProofServer(
  options: { startStatus?: number },
  run: (args: { baseUrl: string; issuer: CallerProofIssuer }) => Promise<void>,
): Promise<void> {
  const issuer = await createCallerProofIssuer({
    dataDir: await tempDataDir(),
  });
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (
      request.method !== "POST" ||
      url.pathname !== SERVER_CALLER_PROOF_PATH
    ) {
      response.writeHead(404).end();
      return;
    }
    if (options.startStatus !== undefined && options.startStatus !== 200) {
      response.writeHead(options.startStatus, {
        "content-type": "application/json",
      });
      response.end("{}");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(issuer.start()));
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected proof test server to have a TCP address");
  }
  try {
    await run({ baseUrl: `http://127.0.0.1:${address.port}`, issuer });
  } finally {
    await new Promise<void>((resolvePromise, reject) => {
      server.close((error) => (error ? reject(error) : resolvePromise()));
    });
  }
}

describe("caller proof", () => {
  it("gives a token only to a caller that can write in the data folder", async () => {
    const issuer = await createCallerProofIssuer({
      dataDir: await tempDataDir(),
    });
    const origin = "http://127.0.0.1:1";
    const token = await proveLocalCaller({
      baseUrl: origin,
      fetch: issuerFetch(issuer, origin),
      proofPath: SERVER_CALLER_PROOF_PATH,
    });
    expect(token).toEqual(expect.any(String));
    expect(issuer.verify(token!)).toBe(true);
    expect(issuer.verify("not-a-token")).toBe(false);
    expect(await readdir(issuer.directory)).toEqual(["server-key"]);
  });

  it("starts a local caller proof and writes its proof file", async () => {
    await withProofServer({}, async ({ baseUrl, issuer }) => {
      const started = await startLocalCallerProof({ baseUrl });
      if (started === null) throw new Error("expected a started proof");
      expect(started.directory).toBe(issuer.directory);
      const filePath = join(started.directory, started.id);
      expect(await readFile(filePath, "utf8")).toBe(started.id);
      expect((await stat(filePath)).mode & 0o777).toBe(0o600);
      // It leaves the proof open, so a browser route can finish it later.
      expect(await issuer.finish(started.id, started.claim)).toEqual(
        expect.any(String),
      );
      expect(await readdir(issuer.directory)).toEqual(["server-key"]);
    });
  });

  it("returns no proof when the start response is bad or the target is not loopback", async () => {
    await withProofServer({ startStatus: 503 }, async ({ baseUrl }) => {
      expect(await startLocalCallerProof({ baseUrl })).toBeNull();
    });
    expect(
      await startLocalCallerProof({ baseUrl: "http://192.0.2.1:41886" }),
    ).toBeNull();
  });

  it("refuses a caller that only knows the proof file name", async () => {
    const issuer = await createCallerProofIssuer({
      dataDir: await tempDataDir(),
    });
    const started = issuer.start();
    await writeFile(join(issuer.directory, started.id), started.id);
    expect(await issuer.finish(started.id, "guessed-claim")).toBeNull();
    expect(await issuer.finish(started.id, started.claim)).toEqual(
      expect.any(String),
    );
    expect(await issuer.finish(started.id, started.claim)).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "refuses a symlinked proof file",
    async () => {
      const dataDir = await tempDataDir();
      const issuer = await createCallerProofIssuer({ dataDir });
      const linked = issuer.start();
      const elsewhere = join(dataDir, "elsewhere");
      await writeFile(elsewhere, linked.id);
      await symlink(elsewhere, join(issuer.directory, linked.id));
      expect(await issuer.finish(linked.id, linked.claim)).toBeNull();
    },
  );

  it("refuses missing files, wrong content, and old proofs", async () => {
    let now = 1_000_000;
    const dataDir = await tempDataDir();
    const issuer = await createCallerProofIssuer({ dataDir, now: () => now });

    const missing = issuer.start();
    expect(await issuer.finish(missing.id, missing.claim)).toBeNull();

    const wrong = issuer.start();
    await writeFile(join(issuer.directory, wrong.id), "something else");
    expect(await issuer.finish(wrong.id, wrong.claim)).toBeNull();

    const old = issuer.start();
    await writeFile(join(issuer.directory, old.id), old.id);
    now += 31_000;
    expect(await issuer.finish(old.id, old.claim)).toBeNull();
  });

  it("redeems one proof once, even when asked many times at once", async () => {
    const issuer = await createCallerProofIssuer({
      dataDir: await tempDataDir(),
    });
    const started = issuer.start();
    await writeFile(join(issuer.directory, started.id), started.id);
    const tokens = await Promise.all(
      Array.from({ length: 20 }, () =>
        issuer.finish(started.id, started.claim),
      ),
    );
    expect(tokens.filter((token) => token !== null)).toHaveLength(1);
  });

  it("expires idle tokens", async () => {
    let now = 1_000_000;
    const issuer = await createCallerProofIssuer({
      dataDir: await tempDataDir(),
      now: () => now,
    });
    const started = issuer.start();
    await writeFile(join(issuer.directory, started.id), started.id);
    const token = (await issuer.finish(started.id, started.claim))!;
    now += 23 * 60 * 60 * 1000;
    expect(issuer.verify(token)).toBe(true);
    now += 25 * 60 * 60 * 1000;
    expect(issuer.verify(token)).toBe(false);
    expect(issuer.verify(issuer.issueInternal())).toBe(true);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "returns no token when the caller cannot write there",
    async () => {
      const issuer = await createCallerProofIssuer({
        dataDir: await tempDataDir(),
      });
      await chmod(issuer.directory, 0o500);
      const origin = "http://127.0.0.1:2";
      expect(
        await proveLocalCaller({
          baseUrl: origin,
          fetch: issuerFetch(issuer, origin),
          proofPath: SERVER_CALLER_PROOF_PATH,
        }),
      ).toBeNull();

      // The refusal names the write that failed, so a sandboxed agent that thinks it has Full access learns it doesn't (#3072).
      const refused = await createCallerProofFetch(issuerFetch(issuer, origin))(
        `${origin}/api/v1/threads`,
        { body: "{}", method: "POST" },
      );
      expect(refused.status).toBe(401);
      expect(((await refused.json()) as { message: string }).message).toBe(
        `Cloudroom refused this request because the caller could not prove it runs outside a sandbox: it could not write in ${issuer.directory} (EACCES), so it most likely runs in a sandbox, even if its thread shows Full access. If a sandboxed agent sent it, run the command outside the sandbox (the user must approve it), or switch the thread to Full access.`,
      );

      // The server's own busy refusal of a read keeps its retry advice (#2435).
      const busy = await createCallerProofFetch(((input, init) =>
        new URL(String(input)).pathname === "/api/v1/threads"
          ? Promise.resolve(
              Response.json(
                { message: CALLER_PROOF_TIMED_OUT_MESSAGE },
                {
                  headers: { [CALLER_PROOF_STATUS_HEADER]: "required" },
                  status: 401,
                },
              ),
            )
          : issuerFetch(issuer, origin)(input, init)) as typeof fetch)(
        `${origin}/api/v1/threads`,
      );
      expect(((await busy.json()) as { message: string }).message).toBe(
        CALLER_PROOF_TIMED_OUT_MESSAGE,
      );
    },
  );

  it("tries a failed proof again after a short wait, even while requests keep failing", async () => {
    const issuer = await createCallerProofIssuer({
      dataDir: await tempDataDir(),
    });
    const origin = "http://127.0.0.1:4";
    const base = issuerFetch(issuer, origin);
    let proofsRefused = true;
    const authed = createCallerProofFetch(((input, init) =>
      proofsRefused &&
      new URL(String(input)).pathname === SERVER_CALLER_PROOF_PATH
        ? Promise.resolve(new Response("{}", { status: 503 }))
        : base(input, init)) as typeof fetch);
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);

    expect((await authed(`${origin}/api/v1/hosts`)).status).toBe(401);
    proofsRefused = false;
    now += 1_500;
    expect((await authed(`${origin}/api/v1/hosts`)).status).toBe(401);
    now += 1_000;
    expect((await authed(`${origin}/api/v1/hosts`)).status).toBe(200);

    // A proof that times out says Cloudroom is busy, and its POST is never sent (#1285).
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sent: string[] = [];
    const busy = createCallerProofFetch(((input) => {
      sent.push(new URL(String(input)).pathname);
      now += 60_000;
      return Promise.reject(
        Object.assign(new Error("busy"), { name: "TimeoutError" }),
      );
    }) as typeof fetch);
    const refused = await busy("http://127.0.0.1:9/api/v1/hosts", {
      body: "{}",
      method: "POST",
    });
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({
      message: CALLER_PROOF_TIMED_OUT_MESSAGE,
    });
    expect(sent).toEqual([SERVER_CALLER_PROOF_PATH]);
  });

  it("keeps a Request's own headers when it adds the caller token", async () => {
    const issuer = await createCallerProofIssuer({
      dataDir: await tempDataDir(),
    });
    const origin = "http://127.0.0.1:5";
    const base = issuerFetch(issuer, origin);
    const seen: Headers[] = [];
    const authed = createCallerProofFetch(((input, init) => {
      if (
        new URL(String(input instanceof Request ? input.url : input))
          .pathname === "/api/v1/terminals"
      ) {
        seen.push(new Headers(init?.headers));
      }
      return base(input instanceof Request ? input.url : input, init);
    }) as typeof fetch);
    await authed(
      new Request(`${origin}/api/v1/terminals`, {
        body: "{}",
        headers: {
          authorization: "Bearer other",
          "content-type": "application/json",
        },
        method: "POST",
      }),
    );
    expect(seen[0]?.get("authorization")).toBe("Bearer other");
    expect(seen[0]?.get("content-type")).toBe("application/json");
    expect(seen[0]?.get(CALLER_TOKEN_HEADER)).toEqual(expect.any(String));
  });

  it("lets a token lookup prove again once a failed proof is old", async () => {
    const issuer = await createCallerProofIssuer({
      dataDir: await tempDataDir(),
    });
    const origin = "http://127.0.0.1:6";
    const base = issuerFetch(issuer, origin);
    let proofsRefused = true;
    vi.stubGlobal("fetch", ((input, init) =>
      proofsRefused
        ? Promise.resolve(new Response("{}", { status: 503 }))
        : base(input, init)) as typeof fetch);
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      expect(await callerTokenFor(origin)).toBeNull();
      proofsRefused = false;
      now += 1_500;
      expect(await callerTokenFor(origin)).toBeNull();
      now += 1_000;
      expect(await callerTokenFor(origin)).toEqual(expect.any(String));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("proves on a refused request and retries it once", async () => {
    const issuer = await createCallerProofIssuer({
      dataDir: await tempDataDir(),
    });
    const origin = "http://127.0.0.1:3";
    const calls: string[] = [];
    const base = issuerFetch(issuer, origin);
    const authed = createCallerProofFetch(((input, init) => {
      calls.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
      return base(input, init);
    }) as typeof fetch);

    const response = await authed(`${origin}/api/v1/terminals`);
    expect(response.status).toBe(200);
    expect(calls).toEqual([
      "GET /api/v1/terminals",
      `POST ${SERVER_CALLER_PROOF_PATH}`,
      expect.stringMatching(/^POST \/api\/v1\/caller-proofs\//u),
      "GET /api/v1/terminals",
    ]);

    calls.length = 0;
    const post = await authed(`${origin}/api/v1/terminals`, {
      body: "{}",
      method: "POST",
    });
    expect(post.status).toBe(200);
    expect(calls).toEqual(["POST /api/v1/terminals"]);
  });

  it.each([
    [
      "refuses a proof",
      7,
      () => Promise.resolve(new Response("{}", { status: 403 })),
      "was refused (403)",
    ],
    [
      "is slower than the caller's own request timeout",
      8,
      () =>
        Promise.reject(
          Object.assign(new Error("Cloudroom request timed out after 6s."), {
            name: "RoomRequestTimeoutError",
          }),
        ),
      "timed out",
    ],
  ])(
    "proves again when a busy server %s, so the request still goes through",
    async (_, port, fail, reason) => {
      const issuer = await createCallerProofIssuer({
        dataDir: await tempDataDir(),
      });
      const origin = `http://127.0.0.1:${port}`;
      const base = issuerFetch(issuer, origin);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      let refused = false;
      const authed = createCallerProofFetch(((input, init) => {
        const finishing = new URL(String(input)).pathname.startsWith(
          `${SERVER_CALLER_PROOF_PATH}/`,
        );
        if (finishing && !refused) {
          refused = true;
          return fail();
        }
        return base(input, init);
      }) as typeof fetch);

      const response = await authed(`${origin}/internal/hosts/enroll`, {
        body: "{}",
        method: "POST",
      });
      expect(response.status).toBe(200);
      expect(warn).toHaveBeenCalledWith(
        `Cloudroom caller proof ${reason}; retrying in 1 s`,
      );
      expect(await readdir(issuer.directory)).toEqual(["server-key"]);
    },
  );

  it("stops a stalled proof once every request waiting for it was aborted, never while one without a signal waits (#2446)", async () => {
    const origin = "http://127.0.0.1:11";
    const proofs: Array<{
      signal: AbortSignal;
      answer: (response: Response) => void;
    }> = [];
    const authed = createCallerProofFetch(((input, init) => {
      if (new URL(String(input)).pathname !== SERVER_CALLER_PROOF_PATH) {
        return Promise.resolve(
          new Response("{}", {
            headers: { [CALLER_PROOF_STATUS_HEADER]: "required" },
            status: 401,
          }),
        );
      }
      const signal = init!.signal!;
      return new Promise<Response>((answer, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
        proofs.push({ signal, answer });
      });
    }) as typeof fetch);
    const ask = (signal?: AbortSignal) =>
      authed(`${origin}/api/v1/hosts`, signal ? { signal } : undefined);
    const giveUp = async (
      controller: AbortController,
      request: Promise<Response>,
    ) => {
      controller.abort(new Error("gave up"));
      await expect(request).rejects.toThrow("gave up");
    };

    const [first, second] = [new AbortController(), new AbortController()];
    const firstRequest = ask(first.signal);
    const secondRequest = ask(second.signal);
    await vi.waitFor(() => expect(proofs).toHaveLength(1));
    await giveUp(first, firstRequest);
    expect(proofs[0]!.signal.aborted).toBe(false);
    await giveUp(second, secondRequest);
    expect(proofs[0]!.signal.aborted).toBe(true);

    const third = new AbortController();
    const thirdRequest = ask(third.signal);
    const patient = ask();
    await vi.waitFor(() => expect(proofs).toHaveLength(2));
    await giveUp(third, thirdRequest);
    expect(proofs[1]!.signal.aborted).toBe(false);
    proofs[1]!.answer(new Response("{}", { status: 503 }));
    expect((await patient).status).toBe(401);
  });
});

// Like the server on Windows: a read of user data needs a read token.
function readProofFetch(
  issuer: CallerProofIssuer,
  origin: string,
  hideProof = false,
): typeof fetch {
  const base = issuerFetch(issuer, origin);
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = urlOf(input);
    const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
      new Response(JSON.stringify(body), { headers, status });
    if (url.pathname === SERVER_READ_PROOF_PATH) {
      const started = issuer.startRead()!;
      // A Low-integrity command can't read the folder; here the file is gone.
      if (hideProof) unlinkSync(join(started.directory, started.id));
      return json(started);
    }
    if (url.pathname.startsWith(`${SERVER_READ_PROOF_PATH}/`)) {
      const { secret } = JSON.parse(String(init?.body)) as { secret: string };
      const token = issuer.finishRead(url.pathname.split("/").pop()!, secret);
      return token === null ? json({}, 403) : json({ token });
    }
    if (url.pathname === "/api/v1/threads") {
      const token = new Headers(init?.headers).get(CALLER_TOKEN_HEADER);
      return issuer.verifyRead(token ?? undefined)
        ? json({ ok: true })
        : json({}, 401, { [CALLER_PROOF_STATUS_HEADER]: "required" });
    }
    return base(input, init);
  }) as typeof fetch;
}

describe("read proof", () => {
  it("trades a secret the caller read for a token that opens reads only, once", async () => {
    let now = 1_000_000;
    const issuer = await createCallerProofIssuer({
      dataDir: await tempDataDir(),
      now: () => now,
    });
    const secretOf = (started: { directory: string; id: string }) =>
      readFile(join(started.directory, started.id), "utf8");

    const guessed = issuer.startRead()!;
    const secret = await secretOf(guessed);
    expect(issuer.finishRead(guessed.id, "guess")).toBeNull();
    expect(issuer.finishRead(guessed.id, secret)).toBeNull();

    const old = issuer.startRead()!;
    const oldSecret = await secretOf(old);
    now += 31_000;
    expect(issuer.finishRead(old.id, oldSecret)).toBeNull();

    const started = issuer.startRead()!;
    const startedSecret = await secretOf(started);
    const token = issuer.finishRead(started.id, startedSecret);
    expect(token).toEqual(expect.any(String));
    expect(issuer.finishRead(started.id, startedSecret)).toBeNull();
    expect(issuer.verifyRead(token!)).toBe(true);
    expect(issuer.verify(token!)).toBe(false);
    expect(await readdir(issuer.directory)).toEqual(["server-key"]);
  });

  it("on Windows, opens the reads of user data only with a read token", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const peer = {
        localAddress: "127.0.0.1",
        localPort: 39_886,
        remoteAddress: "127.0.0.1",
        remotePort: 50_000,
      };
      for (const path of [
        "/api/v1/threads",
        "/api/v1/threads/thread-1/events",
        "/api/v1/threads/thread-1/timeline",
        "/api/v1/threads/thread-1/output",
        "/api/v1/system/config",
      ]) {
        expect(await checkOpenWithoutCallerProof("GET", path, peer)).toBe(
          "refused",
        );
        expect(await checkOpenWithoutCallerProof("GET", path, peer, true)).toBe(
          "open",
        );
      }
      expect(
        await checkOpenWithoutCallerProof(
          "GET",
          "/api/v1/system/version",
          peer,
        ),
      ).toBe("open");
      expect(
        await checkOpenWithoutCallerProof("GET", "/api/v1/hosts", peer, true),
      ).toBe("refused");
      expect(
        await checkOpenWithoutCallerProof(
          "POST",
          "/api/v1/threads",
          peer,
          true,
        ),
      ).toBe("refused");
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("proves a read token when a read of user data is refused, and keeps it", async () => {
    const issuer = await createCallerProofIssuer({
      dataDir: await tempDataDir(),
    });
    const origin = "http://127.0.0.1:21";
    const calls: string[] = [];
    const base = readProofFetch(issuer, origin);
    const authed = createCallerProofFetch(((input, init) => {
      calls.push(`${init?.method ?? "GET"} ${urlOf(input).pathname}`);
      return base(input, init);
    }) as typeof fetch);

    // A Request without a body is sent again too.
    expect((await authed(new Request(`${origin}/api/v1/threads`))).status).toBe(
      200,
    );
    expect(calls).toEqual([
      "GET /api/v1/threads",
      `POST ${SERVER_READ_PROOF_PATH}`,
      expect.stringMatching(/^POST \/api\/v1\/caller-proofs\/reads\//u),
      "GET /api/v1/threads",
    ]);
    calls.length = 0;
    expect((await authed(`${origin}/api/v1/threads`)).status).toBe(200);
    expect(calls).toEqual(["GET /api/v1/threads"]);
  });

  it("says why when the caller can't read the proof folder", async () => {
    const issuer = await createCallerProofIssuer({
      dataDir: await tempDataDir(),
    });
    const origin = "http://127.0.0.1:22";
    const calls: string[] = [];
    const base = readProofFetch(issuer, origin, true);
    const authed = createCallerProofFetch(((input, init) => {
      calls.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
      return base(input, init);
    }) as typeof fetch);

    const refused = await authed(`${origin}/api/v1/threads`);
    expect(refused.status).toBe(401);
    expect(((await refused.json()) as { message: string }).message).toContain(
      "could not read",
    );
    // No write proof: a caller that can't read the folder can't write it.
    expect(calls).not.toContain(`POST ${SERVER_CALLER_PROOF_PATH}`);
  });

  it("falls back to a write proof on a server without read proofs", async () => {
    const issuer = await createCallerProofIssuer({
      dataDir: await tempDataDir(),
    });
    const origin = "http://127.0.0.1:23";
    // issuerFetch has no read proofs and wants a full token for every read.
    const authed = createCallerProofFetch(issuerFetch(issuer, origin));
    expect((await authed(`${origin}/api/v1/threads`)).status).toBe(200);
  });
});

describe("server proof", () => {
  const servers: Server[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // A server on 127.0.0.1 that answers every request with `sign`'s proof, if any.
  async function startServer(
    sign: (
      challenge: string | undefined,
      socket: { localAddress?: string; localPort?: number },
    ) => string | null,
  ): Promise<string> {
    const server = createServer((request, response) => {
      const challenge = request.headers[SERVER_CHALLENGE_HEADER];
      const proof = sign(
        typeof challenge === "string" ? challenge : undefined,
        {
          localAddress: request.socket.localAddress,
          localPort: request.socket.localPort,
        },
      );
      if (proof !== null) response.setHeader(SERVER_PROOF_HEADER, proof);
      response.writeHead(200).end("{}");
    });
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  const realServer = (issuer: CallerProofIssuer) =>
    startServer((challenge, socket) => issuer.serverProof(challenge, socket));

  it("passes a real server's replies and drops a lookalike's", async () => {
    const dataDir = await tempDataDir();
    const issuer = await createCallerProofIssuer({ dataDir });
    const verified = createServerProofFetch(() => dataDir);

    const real = await realServer(issuer);
    expect((await verified(`${real}/health`)).status).toBe(200);

    // Answers like Cloudroom, but has no key: a sandboxed agent, another OS account, an older Cloudroom.
    const lookalike = await startServer(() => null);
    await expect(verified(`${lookalike}/health`)).rejects.toThrow(
      ServerProofError,
    );
    const guessing = await startServer(() => "A".repeat(43));
    await expect(verified(`${guessing}/health`)).rejects.toThrow(
      ServerProofError,
    );

    // Another data folder has another key.
    const otherDataDir = await tempDataDir();
    await createCallerProofIssuer({ dataDir: otherDataDir });
    await expect(
      createServerProofFetch(() => otherDataDir)(`${real}/health`),
    ).rejects.toThrow(ServerProofError);
  });

  it("keeps the key across restarts and the stale file sweep", async () => {
    const dataDir = await tempDataDir();
    const first = await createCallerProofIssuer({ dataDir });
    const keyPath = join(first.directory, "server-key");
    const key = await readFile(keyPath, "utf8");
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
    const old = new Date(Date.now() - 10 * 60_000);
    await utimes(keyPath, old, old);

    const second = await createCallerProofIssuer({ dataDir });
    expect(await readFile(keyPath, "utf8")).toBe(key);
    const real = await realServer(second);
    expect(
      (await createServerProofFetch(() => dataDir)(`${real}/health`)).status,
    ).toBe(200);

    // A broken key is replaced.
    await writeFile(keyPath, "broken");
    await createCallerProofIssuer({ dataDir });
    expect(await readFile(keyPath, "utf8")).toMatch(/^[0-9a-f]{64}$/u);
    expect(await readdir(first.directory)).toEqual(["server-key"]);
  });

  it("drops an answer made for another address or port", async () => {
    const dataDir = await tempDataDir();
    const issuer = await createCallerProofIssuer({ dataDir });
    const verified = createServerProofFetch(() => dataDir);
    // A program on the port passing the request on to a real Cloudroom that
    // listens somewhere else: the answer names where that one was reached.
    for (const elsewhere of [
      { localPort: 1 },
      { localAddress: "::1" },
      { localAddress: "192.168.1.20" },
    ]) {
      const relay = await startServer((challenge, socket) =>
        issuer.serverProof(challenge, { ...socket, ...elsewhere }),
      );
      await expect(verified(`${relay}/health`)).rejects.toThrow(
        ServerProofError,
      );
    }

    const mapped = await startServer((challenge, socket) =>
      issuer.serverProof(challenge, {
        ...socket,
        localAddress: `::ffff:${socket.localAddress}`,
      }),
    );
    expect((await verified(`${mapped}/health`)).status).toBe(200);
    // localhost may reach either loopback address.
    const viaV6 = await startServer((challenge, socket) =>
      issuer.serverProof(challenge, { ...socket, localAddress: "::1" }),
    );
    const port = new URL(viaV6).port;
    expect((await verified(`http://localhost:${port}/health`)).status).toBe(200);
  });

  it("answers only a well-formed challenge on a known socket", async () => {
    const dataDir = await tempDataDir();
    const issuer = await createCallerProofIssuer({ dataDir });
    const socket = { localAddress: "127.0.0.1", localPort: 39_886 };
    for (const challenge of [
      undefined,
      "",
      "a".repeat(63),
      "A".repeat(64),
      issuer.start().id,
    ]) {
      expect(issuer.serverProof(challenge, socket)).toBeNull();
    }
    expect(issuer.serverProof("a".repeat(64), undefined)).toBeNull();
    expect(issuer.serverProof("a".repeat(64), socket)).toEqual(
      expect.any(String),
    );
  });

  it("leaves other addresses alone", async () => {
    const seen: Headers[] = [];
    const verified = createServerProofFetch(
      () => "/nowhere",
      async (_input, init) => {
        seen.push(new Headers(init?.headers));
        return new Response("{}");
      },
    );
    expect((await verified("https://cloudroom.run/api")).status).toBe(200);
    expect(seen[0]?.has(SERVER_CHALLENGE_HEADER)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "refuses a key in a symlinked file or folder",
    async () => {
      const dataDir = await tempDataDir();
      const issuer = await createCallerProofIssuer({ dataDir });
      const real = await realServer(issuer);
      const keyPath = join(issuer.directory, "server-key");
      const elsewhere = join(dataDir, "elsewhere");
      writeFileSync(elsewhere, await readFile(keyPath, "utf8"));
      unlinkSync(keyPath);
      symlinkSync(elsewhere, keyPath);
      await expect(
        createServerProofFetch(() => dataDir)(`${real}/health`),
      ).rejects.toThrow(ServerProofError);

      const linkedDataDir = await tempDataDir();
      await symlink(issuer.directory, join(linkedDataDir, "caller-proofs"));
      await expect(
        createServerProofFetch(() => linkedDataDir)(`${real}/health`),
      ).rejects.toThrow(ServerProofError);
    },
  );
});

describe("lsofListsCaller", () => {
  const peer = {
    localAddress: "127.0.0.1",
    localPort: 46305,
    remoteAddress: "127.0.0.1",
    remotePort: 42044,
  };

  it("keeps the rightmost arrow when a zone suffix hides another", () => {
    expect(lsofListsCaller(peer, "n127.0.0.1:42044->127.0.0.1:46305")).toBe(
      true,
    );
    expect(
      lsofListsCaller(peer, "n127.0.0.1:42044->127.0.0.1%:9->garbage:46305"),
    ).toBe(false);
    expect(lsofListsCaller(peer, "n127.0.0.1%\r:42044->127.0.0.1:46305")).toBe(
      false,
    );
  });

  it("rejects a malformed socket line before an external deadline", () => {
    const source = new URL("../src/caller-proof.ts", import.meta.url).href;
    const checked = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `import { lsofListsCaller } from ${JSON.stringify(source)};
        const listing = \`n\${":1->".repeat(60_000)}:x\`;
        if (lsofListsCaller(${JSON.stringify(peer)}, listing)) process.exit(1);`,
      ],
      { encoding: "utf8", timeout: 5_000 },
    );
    expect(checked.error?.message).toBeUndefined();
    expect(checked.status).toBe(0);
  }, 10_000);
});

// Rows as Linux writes them on little-endian machines (all our CI runners).
describe.runIf(endianness() === "LE")("tcpConnectionOwner", () => {
  const header =
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
  const row = (local: string, remote: string, uid: number, inode = 1) =>
    `   0: ${local} ${remote} ${inode === 0 ? "06" : "01"} 00000000:00000000 00:00000000 00000000 ${uid}        0 ${inode} 1 0000000000000000 20 0 0 10 -1`;
  const table = (...rows: string[]) => [header, ...rows, ""].join("\n");
  // 127.0.0.1:42044 (A43C) is the caller, 127.0.0.1:46305 (B4E1) is us.
  const v4 = (address: string, port: string) => `${address}:${port}`;
  const v6 = (address: string, port: string) =>
    `0000000000000000FFFF0000${address}:${port}`;
  const peer = {
    localAddress: "127.0.0.1",
    localPort: 46305,
    remoteAddress: "127.0.0.1",
    remotePort: 42044,
  };

  it("finds the one live socket at the caller's end of this connection", () => {
    const tcp = table(
      // Our own end of the connection, with our uid.
      row(v4("0100007F", "B4E1"), v4("0100007F", "A43C"), 1003),
      // Another account using the same ports from 127.0.0.2.
      row(v4("0200007F", "A43C"), v4("0100007F", "B4E1"), 65534),
      // The caller's end, plus a closed earlier socket the kernel lists as uid 0.
      row(v4("0100007F", "A43C"), v4("0100007F", "B4E1"), 1001),
      row(v4("0100007F", "A43C"), v4("0100007F", "B4E1"), 0, 0),
    );
    expect(tcpConnectionOwner(peer, [tcp, null])).toBe(1001);
    // A dual-stack listener sees the same IPv4 caller as IPv4-mapped.
    const mapped = {
      ...peer,
      localAddress: "::ffff:127.0.0.1",
      remoteAddress: "::ffff:127.0.0.1",
    };
    expect(tcpConnectionOwner(mapped, [tcp, null])).toBe(1001);
    // A caller on an IPv6 socket is listed in tcp6, also for 127.0.0.1.
    const tcp6 = table(
      row(v6("0100007F", "A43C"), v6("0100007F", "B4E1"), 1002),
    );
    expect(tcpConnectionOwner(peer, [table(), tcp6])).toBe(1002);
    const loopback6 = "00000000000000000000000001000000";
    expect(
      tcpConnectionOwner(
        { ...peer, localAddress: "::1", remoteAddress: "::1" },
        [null, table(row(`${loopback6}:A43C`, `${loopback6}:B4E1`, 1004))],
      ),
    ).toBe(1004);
  });

  it("names no owner when the tables can't say for sure", () => {
    const caller = row(v4("0100007F", "A43C"), v4("0100007F", "B4E1"), 1001);
    expect(tcpConnectionOwner(peer, [null, null])).toBeNull();
    expect(tcpConnectionOwner(peer, [table(), table()])).toBeNull();
    expect(
      tcpConnectionOwner({ ...peer, remotePort: undefined }, [
        table(caller),
        null,
      ]),
    ).toBeNull();
    const twice = table(
      row(v6("0100007F", "A43C"), v6("0100007F", "B4E1"), 1003),
    );
    expect(tcpConnectionOwner(peer, [table(caller), twice])).toBeNull();
  });
});

describe("caller credential redaction", () => {
  it("redacts tokens, cookies, claims, and full proof URLs", () => {
    const redacted = redactCallerCredentials(
      "open http://127.0.0.1:41886/auth/browser?id=abc&claim=secret-claim cloudroom_caller=secret-token x-cloudroom-caller: secret-header",
    );

    expect(redacted).not.toContain("secret-claim");
    expect(redacted).not.toContain("secret-token");
    expect(redacted).not.toContain("secret-header");
    expect(redacted).not.toContain("/auth/browser");
    expect(redacted).toContain("[redacted]");
  });
});
