import { mkdtemp, rm } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCallerProofIssuer,
  SERVER_CHALLENGE_HEADER,
  SERVER_PROOF_HEADER,
  type CallerProofIssuer,
} from "@cloudroom/config/caller-proof";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  probeLocalServer,
  probeRoomServer,
  type ServerProbeFetch,
  waitForCompatibleServer,
} from "../src/server-probe.js";

interface TestServer {
  close(): Promise<void>;
  url: string;
}

interface StartTestServerArgs {
  handler(request: IncomingMessage, response: ServerResponse): void;
}

const testServers: TestServer[] = [];
const dataDirs: string[] = [];

// The app's data folder, with the proof folder a running Cloudroom makes.
async function appDataDir(): Promise<{
  dataDir: string;
  issuer: CallerProofIssuer;
}> {
  const dataDir = await mkdtemp(join(tmpdir(), "server-probe-"));
  dataDirs.push(dataDir);
  return { dataDir, issuer: await createCallerProofIssuer({ dataDir }) };
}

const SYSTEM_CONFIG = JSON.stringify({
  hostDaemonPort: 38887,
  primaryHostPlatform: null,
  voiceTranscriptionEnabled: false,
});
// Makes the next port checks hang (dropped connects) or fail with this code.
const fakeConnect = vi.hoisted(() => ({ drop: false, errorCode: "" }));

vi.mock("node:net", async (importOriginal) => {
  const net = await importOriginal<typeof import("node:net")>();
  return {
    ...net,
    connect: (...args: Parameters<typeof net.connect>) => {
      if (!fakeConnect.drop && fakeConnect.errorCode === "")
        return net.connect(...args);
      const socket = new net.Socket();
      const code = fakeConnect.errorCode;
      if (code !== "")
        setImmediate(() =>
          socket.destroy(Object.assign(new Error(code), { code })),
        );
      return socket;
    },
  };
});

function writeJson(
  response: ServerResponse,
  status: number,
  body: string,
): void {
  response.writeHead(status, {
    "content-type": "application/json",
  });
  response.end(body);
}

async function startTestServer(args: StartTestServerArgs): Promise<TestServer> {
  const server = createServer(args.handler);
  await new Promise<void>((resolvePromise) => {
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected test server to listen on a TCP port");
  }
  const testServer: TestServer = {
    close: async () => {
      await new Promise<void>((resolvePromise, rejectPromise) => {
        server.close((error) => {
          if (error) {
            rejectPromise(error);
            return;
          }
          resolvePromise();
        });
      });
    },
    url: `http://127.0.0.1:${address.port}`,
  };
  testServers.push(testServer);
  return testServer;
}

afterEach(async () => {
  while (testServers.length > 0) {
    const testServer = testServers.pop();
    if (testServer !== undefined) {
      await testServer.close();
    }
  }
  for (const dataDir of dataDirs.splice(0)) {
    await rm(dataDir, { force: true, recursive: true });
  }
});

describe("probeBbServer", () => {
  it("uses the provided authenticated fetch implementation", async () => {
    const fetchImpl = vi
      .fn<ServerProbeFetch>()
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(
        Response.json({
          hostDaemonPort: 4_242,
          voiceTranscriptionEnabled: false,
        }),
      );

    await expect(
      probeRoomServer({
        fetchImpl,
        serverUrl: "https://studio.example",
        timeoutMs: 1_000,
      }),
    ).resolves.toEqual({
      kind: "compatible",
      serverUrl: "https://studio.example",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("accepts a server with bb health and system config endpoints", async () => {
    const testServer = await startTestServer({
      handler(request, response) {
        if (request.url === "/health") {
          writeJson(response, 200, JSON.stringify({ ok: true }));
          return;
        }
        if (request.url === "/api/v1/system/config") {
          writeJson(
            response,
            200,
            JSON.stringify({
              hostDaemonPort: 38887,
              primaryHostPlatform: null,
              voiceTranscriptionEnabled: false,
            }),
          );
          return;
        }
        writeJson(response, 404, JSON.stringify({ message: "not found" }));
      },
    });

    await expect(
      probeRoomServer({ serverUrl: testServer.url, timeoutMs: 500 }),
    ).resolves.toEqual({
      kind: "compatible",
      serverUrl: testServer.url,
    });
  });

  it("rejects a health-only service as incompatible", async () => {
    const testServer = await startTestServer({
      handler(request, response) {
        if (request.url === "/health") {
          writeJson(response, 200, JSON.stringify({ ok: true }));
          return;
        }
        writeJson(response, 404, JSON.stringify({ message: "not found" }));
      },
    });

    const result = await probeRoomServer({
      serverUrl: testServer.url,
      timeoutMs: 500,
    });

    expect(result.kind).toBe("incompatible");
  });

  it("does not depend on the production version endpoint for startup compatibility", async () => {
    let versionRequestCount = 0;
    const testServer = await startTestServer({
      handler(request, response) {
        if (request.url === "/health") {
          writeJson(response, 200, JSON.stringify({ ok: true }));
          return;
        }
        if (request.url === "/api/v1/system/config") {
          writeJson(
            response,
            200,
            JSON.stringify({
              hostDaemonPort: 38887,
              primaryHostPlatform: null,
              voiceTranscriptionEnabled: false,
            }),
          );
          return;
        }
        if (request.url === "/api/v1/system/version") {
          versionRequestCount += 1;
          writeJson(response, 500, JSON.stringify({ message: "unexpected" }));
          return;
        }
        writeJson(response, 404, JSON.stringify({ message: "not found" }));
      },
    });

    await expect(
      probeRoomServer({ serverUrl: testServer.url, timeoutMs: 500 }),
    ).resolves.toEqual({
      kind: "compatible",
      serverUrl: testServer.url,
    });
    expect(versionRequestCount).toBe(0);
  });

  it("reports unavailable when nothing is listening", async () => {
    const testServer = await startTestServer({
      handler(_request, response) {
        writeJson(response, 200, JSON.stringify({ ok: true }));
      },
    });
    const unavailableUrl = testServer.url;
    await testServer.close();
    testServers.pop();

    const result = await probeRoomServer({
      serverUrl: unavailableUrl,
      timeoutMs: 500,
    });

    expect(result.kind).toBe("unavailable");
  });
});

// A server started on a port held like this fails with EADDRINUSE (#2806).
describe("probeLocalServer", () => {
  it("reports busy for a listener that stays silent, resets, closes or sends junk, and free once it is gone", async () => {
    const { dataDir } = await appDataDir();
    for (const onSocket of [
      () => {},
      (socket: Socket) => socket.resetAndDestroy(),
      (socket: Socket) => socket.end(),
      (socket: Socket) => socket.end("junk\r\n\r\n"),
    ]) {
      const sockets: Socket[] = [];
      const listener = createTcpServer((socket) => {
        sockets.push(socket.on("error", () => {}));
        onSocket(socket);
      });
      await new Promise<void>((resolvePromise) =>
        listener.listen(0, "127.0.0.1", resolvePromise),
      );
      const serverUrl = `http://127.0.0.1:${(listener.address() as { port: number }).port}`;

      const busy = await probeLocalServer({ dataDir, serverUrl, timeoutMs: 100 });
      for (const socket of sockets) socket.destroy();
      await new Promise((resolvePromise) => listener.close(resolvePromise));
      const refused = await probeLocalServer({
        dataDir,
        serverUrl,
        timeoutMs: 100,
      });

      expect([busy.kind, refused.kind]).toEqual(["busy", "unavailable"]);
    }
  });

  it("counts a connect error other than a reset as free", async () => {
    fakeConnect.errorCode = "EACCES";
    try {
      const probe = await probeLocalServer({
        dataDir: "/nonexistent",
        serverUrl: "http://127.0.0.1:65535",
        timeoutMs: 100,
      });
      expect(probe.kind).toBe("unavailable");
    } finally {
      fakeConnect.errorCode = "";
    }
  });

  it("counts a connect that times out as free", async () => {
    vi.useFakeTimers();
    fakeConnect.drop = true;
    try {
      const probe = probeLocalServer({
        dataDir: "/nonexistent",
        serverUrl: "http://127.0.0.1:65535",
        timeoutMs: 100,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await probe).kind).toBe("unavailable");
    } finally {
      fakeConnect.drop = false;
      vi.useRealTimers();
    }
  });
});

describe("waitForCompatibleServer", () => {
  it("retries when system config is transiently unavailable", async () => {
    const { dataDir, issuer } = await appDataDir();
    let configReads = 0;
    // A server that signs its replies, then is too busy for one config read.
    const fetchImpl = vi.fn<ServerProbeFetch>(async (input, init) => {
      const signed = (body: unknown) =>
        Response.json(body, {
          headers: {
            [SERVER_PROOF_HEADER]:
              issuer.serverProof(
                new Headers(init?.headers).get(SERVER_CHALLENGE_HEADER) ??
                  undefined,
                { localAddress: "127.0.0.1", localPort: 65_535 },
              ) ?? "",
          },
        });
      if (new URL(input).pathname === "/health") return signed({ ok: true });
      configReads += 1;
      if (configReads === 1) {
        throw new DOMException("This operation was aborted", "AbortError");
      }
      return signed({
        hostDaemonPort: 4_242,
        voiceTranscriptionEnabled: false,
      });
    });

    await expect(
      waitForCompatibleServer({
        dataDir,
        fetchImpl,
        intervalMs: 1,
        serverUrl: "http://127.0.0.1:65535",
        timeoutMs: 1_000,
      }),
    ).resolves.toEqual({
      kind: "compatible",
      serverUrl: "http://127.0.0.1:65535",
    });
    expect(configReads).toBe(2);
  });
});

// The port can be taken by a sandboxed agent or another OS account while
// Cloudroom is down. Answering like Cloudroom must never be enough.
describe("server proof before attaching", () => {
  // Answers /health and /api/v1/system/config like Cloudroom, with the server
  // proof `sign` makes, if any. Logs every request.
  async function startCloudroomLike(
    sign: (request: IncomingMessage) => string | null = () => null,
  ): Promise<{ requests: string[]; url: string }> {
    const requests: string[] = [];
    const server = await startTestServer({
      handler(request, response) {
        requests.push(`${request.method} ${request.url}`);
        const proof = sign(request);
        if (proof !== null) response.setHeader(SERVER_PROOF_HEADER, proof);
        if (request.url === "/health") {
          writeJson(response, 200, JSON.stringify({ ok: true }));
          return;
        }
        if (request.url === "/api/v1/system/config") {
          writeJson(response, 200, SYSTEM_CONFIG);
          return;
        }
        writeJson(response, 404, JSON.stringify({ message: "not found" }));
      },
    });
    return { requests, url: server.url };
  }

  const signedBy = (issuer: CallerProofIssuer) => (request: IncomingMessage) =>
    issuer.serverProof(request.headers[SERVER_CHALLENGE_HEADER] as string, {
      localAddress: request.socket.localAddress,
      localPort: request.socket.localPort,
    });

  it("never attaches to a program that answers like Cloudroom but can't prove it", async () => {
    const { dataDir } = await appDataDir();
    for (const sign of [() => null, () => "A".repeat(43)]) {
      const lookalike = await startCloudroomLike(sign);

      const probe = await probeLocalServer({
        dataDir,
        serverUrl: lookalike.url,
        timeoutMs: 1_000,
      });
      const waited = await waitForCompatibleServer({
        dataDir,
        intervalMs: 1,
        serverUrl: lookalike.url,
        timeoutMs: 1_000,
      });

      expect([probe.kind, waited.kind]).toEqual(["unverified", "unverified"]);
      // Its first reply fails: no caller proof, no read of the user's data.
      expect(lookalike.requests).toEqual(["GET /health", "GET /health"]);
    }
  });

  it("never attaches to a program that passes requests on to a real Cloudroom elsewhere", async () => {
    const { dataDir, issuer } = await appDataDir();
    // A real Cloudroom with the same data folder, on another port.
    const real = await startCloudroomLike(signedBy(issuer));
    const relay = await startTestServer({
      handler(request, response) {
        void fetch(`${real.url}${request.url}`, {
          headers: request.headers as Record<string, string>,
        }).then(async (answer) => {
          const proof = answer.headers.get(SERVER_PROOF_HEADER);
          if (proof !== null) response.setHeader(SERVER_PROOF_HEADER, proof);
          writeJson(response, answer.status, await answer.text());
        });
      },
    });

    await expect(
      probeLocalServer({ dataDir, serverUrl: relay.url, timeoutMs: 1_000 }),
    ).resolves.toMatchObject({ kind: "unverified" });
    // The real one did answer, with a proof for its own port.
    expect(real.requests).toEqual(["GET /health"]);
  });

  it("attaches to a server that signs with the key in the app's data folder", async () => {
    const { dataDir, issuer } = await appDataDir();
    const server = await startCloudroomLike(signedBy(issuer));

    await expect(
      probeLocalServer({ dataDir, serverUrl: server.url, timeoutMs: 1_000 }),
    ).resolves.toEqual({ kind: "compatible", serverUrl: server.url });

    // Another data folder has another key.
    const other = await appDataDir();
    await expect(
      probeLocalServer({
        dataDir: other.dataDir,
        serverUrl: server.url,
        timeoutMs: 1_000,
      }),
    ).resolves.toMatchObject({ kind: "unverified" });
  });
});
