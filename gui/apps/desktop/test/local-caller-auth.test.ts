import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CALLER_PROOF_STATUS_HEADER,
  CALLER_TOKEN_HEADER,
  createCallerProofIssuer,
  SERVER_CHALLENGE_HEADER,
  SERVER_PROOF_HEADER,
} from "@cloudroom/config/caller-proof";
import {
  createHumanClickSigner,
  createHumanClickVerifier,
  HUMAN_CLICK_HEADER,
} from "@cloudroom/config/human-click";
import {
  callerTokenTarget,
  createLocalCallerAuth,
  createLocalServerGate,
  type LocalCallerOrigins,
} from "../src/local-caller-auth.js";

const origins: LocalCallerOrigins = {
  app: "http://localhost:17225",
  daemons: new Set(["http://127.0.0.1:39887"]),
  server: "http://127.0.0.1:39886",
};

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/**
 * This app's server, signing each reply with the key in the app's data folder.
 * With `lookalike`, a program that took the port instead: it passes on a real
 * Cloudroom's challenges but can't sign, and it notes each request it gets.
 */
async function startProofServer({
  dataDir: sharedDataDir,
  localHelperPorts = [],
  lookalike,
}: {
  dataDir?: string;
  localHelperPorts?: number[];
  lookalike?: string[];
} = {}): Promise<string> {
  const dataDir =
    sharedDataDir ?? (await mkdtemp(join(tmpdir(), "desktop-caller-proof-")));
  const issuer = await createCallerProofIssuer({ dataDir });
  if (lookalike === undefined) vi.stubEnv("ROOM_DATA_DIR", dataDir);
  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on("end", () => {
      void (async () => {
        const path = new URL(request.url ?? "/", "http://x").pathname;
        lookalike?.push(`${request.method} ${path}`);
        const json = (status: number, value: unknown) => {
          const proof =
            lookalike === undefined
              ? issuer.serverProof(
                  request.headers[SERVER_CHALLENGE_HEADER] as string | undefined,
                  request.socket,
                )
              : null;
          response.writeHead(status, {
            "content-type": "application/json",
            ...(proof === null ? {} : { [SERVER_PROOF_HEADER]: proof }),
          });
          response.end(JSON.stringify(value));
        };
        // The server's proof path, and the host daemon's.
        const proofPath = path.replace(/^\/api\/v1/u, "");
        if (proofPath === "/caller-proofs") return json(200, issuer.start());
        if (proofPath.startsWith("/caller-proofs/")) {
          const { claim } = JSON.parse(body) as { claim: string };
          const token = await issuer.finish(path.split("/").pop()!, claim);
          return token === null ? json(403, {}) : json(200, { token });
        }
        if (path === "/api/v1/system/config") {
          return json(200, { localHelperPorts });
        }
        return json(404, {});
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDir, { force: true, recursive: true });
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("no port");
  return `http://127.0.0.1:${address.port}`;
}

function refusal(url: string, status: string, topFrame = true) {
  return {
    frame: { parent: topFrame ? null : {} },
    responseHeaders: { [CALLER_PROOF_STATUS_HEADER]: [status] },
    statusCode: 401,
    url,
    webContentsId: 1,
  };
}

describe("callerTokenTarget", () => {
  it("sends the server token only to the server and app origins", () => {
    expect(
      callerTokenTarget("http://127.0.0.1:39886/api/v1/terminals", origins),
    ).toEqual({ origin: "http://127.0.0.1:39886" });
    expect(callerTokenTarget("ws://127.0.0.1:39886/ws", origins)).toEqual({
      origin: "http://127.0.0.1:39886",
    });
    expect(
      callerTokenTarget("http://localhost:17225/api/v1/threads", origins),
    ).toEqual({ origin: "http://127.0.0.1:39886" });
  });

  it("proves to a local helper daemon even while another Mac is on screen", () => {
    const target = {
      origin: "http://127.0.0.1:39887",
      proofPath: "/caller-proofs",
    };
    expect(
      callerTokenTarget("http://127.0.0.1:39887/open-in-target", origins),
    ).toEqual(target);
    expect(
      callerTokenTarget("http://127.0.0.1:39887/open-in-target", {
        ...origins,
        app: null,
        server: null,
      }),
    ).toEqual(target);
  });

  it("never sends a token to other local ports or remote sites", () => {
    expect(callerTokenTarget("http://127.0.0.1:3000/", origins)).toBeNull();
    expect(
      callerTokenTarget("http://localhost:39886/api/v1/hosts", origins),
    ).toBeNull();
    expect(callerTokenTarget("https://example.com/", origins)).toBeNull();
  });
});

describe("createLocalCallerAuth", () => {
  it("reloads the app only when the server says its token is invalid", async () => {
    const serverUrl = await startProofServer();
    const reloadAppWindows = vi.fn();
    const auth = createLocalCallerAuth({
      isAppWebContents: (id) => id === 1,
      localServerUrl: () => serverUrl,
      reloadAppWindows,
    });
    await auth.prepare(serverUrl, serverUrl);

    auth.completed(refusal(`${serverUrl}/api/v1/hosts`, "required"));
    auth.completed(refusal(`${serverUrl}/api/v1/hosts`, "invalid", false));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(reloadAppWindows).not.toHaveBeenCalled();

    auth.completed(refusal(`${serverUrl}/api/v1/hosts`, "invalid"));
    await vi.waitFor(() => expect(reloadAppWindows).toHaveBeenCalledTimes(1));
  });

  it("proves nothing to a server that can't prove it is this user's Cloudroom", async () => {
    const requests: string[] = [];
    const serverUrl = await startProofServer({ lookalike: requests });
    const auth = createLocalCallerAuth({
      isAppWebContents: (id) => id === 1,
      localServerUrl: () => serverUrl,
      reloadAppWindows: vi.fn(),
    });
    await auth.prepare(serverUrl, serverUrl);
    const headers = await new Promise<Record<string, string>>((resolve) =>
      auth.beforeSendHeaders(
        {
          requestHeaders: {},
          url: `${serverUrl}/api/v1/threads`,
          webContentsId: 1,
        },
        ({ requestHeaders }) => resolve(requestHeaders),
      ),
    );
    expect(headers[CALLER_TOKEN_HEADER]).toBeUndefined();
    // Its unsigned challenge ended the proof: the app wrote no file to finish it.
    expect(requests).toContain("POST /api/v1/caller-proofs");
    expect(
      requests.filter((line) => line.startsWith("POST /api/v1/caller-proofs/")),
    ).toEqual([]);
  });

  it("gives a helper port's caller proof only to a daemon that signs for that port", async () => {
    // A program on a free helper port passes the real server's challenge on to the app
    // and its claim back to the server (#4455): the app's proof file would earn it a server token.
    const relayed: string[] = [];
    const stolen: string[] = [];
    const relay = http.createServer((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on("end", () => {
        void (async () => {
          const path = new URL(request.url ?? "/", "http://x").pathname;
          relayed.push(`${request.method} ${path}`);
          const real = await fetch(`${serverUrl}/api/v1${path}`, {
            body: request.method === "POST" ? body : undefined,
            headers: { "content-type": "application/json" },
            method: request.method,
          });
          const text = await real.text();
          if (path.startsWith("/caller-proofs/") && real.ok) {
            stolen.push((JSON.parse(text) as { token: string }).token);
          }
          response.writeHead(real.status, {
            "content-type": "application/json",
          });
          response.end(text);
        })();
      });
    });
    await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
    cleanups.push(
      () => new Promise<void>((resolve) => relay.close(() => resolve())),
    );
    const relayPort = (relay.address() as { port: number }).port;
    // The real daemon signs with the server's data folder, like the host daemon's local API.
    const dataDir = await mkdtemp(join(tmpdir(), "desktop-caller-proof-"));
    const daemonUrl = await startProofServer({ dataDir });
    const serverUrl = await startProofServer({
      dataDir,
      localHelperPorts: [relayPort, Number(new URL(daemonUrl).port)],
    });
    const auth = createLocalCallerAuth({
      isAppWebContents: (id) => id === 1,
      localServerUrl: () => serverUrl,
      reloadAppWindows: vi.fn(),
    });
    await auth.prepare(serverUrl, serverUrl);
    const send = (url: string) =>
      new Promise<Record<string, string>>((resolve) =>
        auth.beforeSendHeaders(
          { requestHeaders: {}, url, webContentsId: 1 },
          ({ requestHeaders }) => resolve(requestHeaders),
        ),
      );

    const toRelay = await send(`http://127.0.0.1:${relayPort}/status`);
    expect(toRelay[CALLER_TOKEN_HEADER]).toBeUndefined();
    expect(stolen).toEqual([]);
    expect(
      relayed.filter((line) => line.startsWith("POST /caller-proofs/")),
    ).toEqual([]);

    const toDaemon = await send(`${daemonUrl}/open-in-target`);
    expect(toDaemon[CALLER_TOKEN_HEADER]).toEqual(expect.any(String));
  });

  it("signs interaction responses only from the app's own top-level frame", async () => {
    const serverUrl = await startProofServer();
    const signer = createHumanClickSigner();
    const verifier = createHumanClickVerifier(signer.publicKey);
    const auth = createLocalCallerAuth({
      isAppWebContents: (id) => id === 1,
      localServerUrl: () => serverUrl,
      reloadAppWindows: vi.fn(),
      signHumanClick: signer.sign,
    });
    await auth.prepare(serverUrl, serverUrl);

    const path = "/api/v1/threads/thr_1/interactions/pint_23456789ab/respond";
    const send = (frame: { parent: unknown } | null) =>
      new Promise<Record<string, string>>((resolve) =>
        auth.beforeSendHeaders(
          {
            frame,
            method: "POST",
            requestHeaders: { [HUMAN_CLICK_HEADER]: "forged" },
            url: `${serverUrl}${path}`,
            webContentsId: 1,
          },
          ({ requestHeaders }) => resolve(requestHeaders),
        ),
      );

    const subframe = await send({ parent: {} });
    expect(subframe[HUMAN_CLICK_HEADER]).toBeUndefined();

    const topFrame = await send({ parent: null });
    expect(verifier.verify(topFrame[HUMAN_CLICK_HEADER], "POST", path)).toBe(
      true,
    );
  });
});

describe("createLocalServerGate", () => {
  it("refuses every reply from the server port that lacks its server proof", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "desktop-server-gate-"));
    cleanups.push(() => rm(dataDir, { force: true, recursive: true }));
    const issuer = await createCallerProofIssuer({ dataDir });
    const gate = createLocalServerGate({
      dataDir: () => dataDir,
      serverUrl: () => "http://127.0.0.1:39886",
    });
    const socket = { localAddress: "127.0.0.1", localPort: 39_886 };
    let nextId = 0;
    const send = (url: string, requestHeaders: Record<string, string> = {}) => {
      const details = { id: (nextId += 1), requestHeaders, url };
      gate.beforeSendHeaders(details);
      return details;
    };
    const reply = (
      details: { id: number; url: string },
      proof?: string | null,
    ) =>
      gate.headersReceived({
        ...details,
        responseHeaders:
          proof === undefined || proof === null
            ? {}
            : { [SERVER_PROOF_HEADER]: [proof] },
      });
    const answer = (details: { requestHeaders: Record<string, string> }) =>
      issuer.serverProof(details.requestHeaders[SERVER_CHALLENGE_HEADER], socket);

    // Pages, scripts, API calls and WebSocket handshakes: never from a cache.
    for (const url of [
      "http://127.0.0.1:39886/",
      "http://127.0.0.1:39886/assets/view.js",
      "ws://127.0.0.1:39886/ws",
    ]) {
      const request = send(url, { "Cache-Control": "max-age=60" });
      expect(request.requestHeaders).toMatchObject({
        "cache-control": "no-cache",
        pragma: "no-cache",
      });
      expect(request.requestHeaders["Cache-Control"]).toBeUndefined();
      expect(reply(request, answer(request))).toBe(true);
    }
    expect(gate.blocked).toBe(false);

    const request = send("http://127.0.0.1:39886/api/v1/threads");
    expect(reply(request)).toBe(false);
    expect(gate.blocked).toBe(true);
    // A proof for another challenge, or one used up by a redirect, fails.
    const other = send("http://127.0.0.1:39886/api/v1/threads");
    expect(reply(send("http://127.0.0.1:39886/x"), answer(other))).toBe(false);
    expect(reply(other, answer(other))).toBe(true);
    expect(reply(other, answer(other))).toBe(false);

    // Other addresses pass untouched, and are never blocked.
    const elsewhere = send("https://cloudroom.run/");
    expect(elsewhere.requestHeaders).toEqual({});
    expect(reply(elsewhere)).toBe(true);
    expect(gate.blocks("https://cloudroom.run/")).toBe(false);

    // The refused replies blocked the port: nothing more goes to it until a check passes.
    expect(gate.blocks("http://127.0.0.1:39886/api/v1/threads")).toBe(true);
    expect(gate.blocks("ws://127.0.0.1:39886/ws")).toBe(true);
    gate.unblock();
    expect(gate.blocks("http://127.0.0.1:39886/api/v1/threads")).toBe(false);
  });

  it("drops a helper port's unsigned reply without blocking the server", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "desktop-server-gate-"));
    cleanups.push(() => rm(dataDir, { force: true, recursive: true }));
    const issuer = await createCallerProofIssuer({ dataDir });
    const gate = createLocalServerGate({
      daemonOrigins: () => new Set(["http://127.0.0.1:39887"]),
      dataDir: () => dataDir,
      serverUrl: () => "http://127.0.0.1:39886",
    });
    let nextId = 0;
    const exchange = (
      url: string,
      socket?: { localAddress: string; localPort: number },
    ) => {
      const details = {
        id: (nextId += 1),
        requestHeaders: {} as Record<string, string>,
        url,
      };
      gate.beforeSendHeaders(details);
      const proof =
        socket &&
        issuer.serverProof(
          details.requestHeaders[SERVER_CHALLENGE_HEADER],
          socket,
        );
      return gate.headersReceived({
        ...details,
        responseHeaders: proof ? { [SERVER_PROOF_HEADER]: [proof] } : {},
      });
    };

    expect(
      exchange("http://127.0.0.1:39887/status", {
        localAddress: "127.0.0.1",
        localPort: 39_887,
      }),
    ).toBe(true);
    // Unsigned, or the server's answer passed on from another port: refused, and the server stays open.
    expect(exchange("http://127.0.0.1:39887/status")).toBe(false);
    expect(
      exchange("http://127.0.0.1:39887/status", {
        localAddress: "127.0.0.1",
        localPort: 39_886,
      }),
    ).toBe(false);
    expect(gate.blocked).toBe(false);
    // Other local ports are left alone.
    expect(exchange("http://127.0.0.1:3000/")).toBe(true);
  });
});
