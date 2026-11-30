import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createTcpServer, type Socket } from "node:net";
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
      dataDir: null,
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
      dataDir: null,
      kind: "compatible",
      serverUrl: testServer.url,
    });
  });

  it("reports the data directory the probed server declares", async () => {
    const fetchImpl = vi
      .fn<ServerProbeFetch>()
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(
        Response.json({
          dataDir: "/Users/example/.bb",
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
      dataDir: "/Users/example/.bb",
      kind: "compatible",
      serverUrl: "https://studio.example",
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
      dataDir: null,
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

      const busy = await probeLocalServer({ serverUrl, timeoutMs: 100 });
      for (const socket of sockets) socket.destroy();
      await new Promise((resolvePromise) => listener.close(resolvePromise));
      const refused = await probeLocalServer({ serverUrl, timeoutMs: 100 });

      expect([busy.kind, refused.kind]).toEqual(["busy", "unavailable"]);
    }
  });

  it("counts a connect error other than a reset as free", async () => {
    fakeConnect.errorCode = "EACCES";
    try {
      const probe = await probeLocalServer({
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
    const fetchImpl = vi
      .fn<ServerProbeFetch>()
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockRejectedValueOnce(
        new DOMException("This operation was aborted", "AbortError"),
      )
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(
        Response.json({
          hostDaemonPort: 4_242,
          voiceTranscriptionEnabled: false,
        }),
      );

    await expect(
      waitForCompatibleServer({
        fetchImpl,
        intervalMs: 1,
        serverUrl: "http://127.0.0.1:65535",
        timeoutMs: 100,
      }),
    ).resolves.toEqual({
      dataDir: null,
      kind: "compatible",
      serverUrl: "http://127.0.0.1:65535",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
});
