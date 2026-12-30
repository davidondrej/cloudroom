import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostDaemonApp } from "./app.js";
import { writeHostAuthState } from "./auth-state.js";
import { usesSecureInternalFetchTransport } from "./server-client.js";
import { startHostDaemon } from "./start-host-daemon.js";

// Stops a start that got past enrollment, before anything spawns.
vi.mock("./app.js", () => ({
  createHostDaemonApp: vi.fn(async () => {
    throw new Error("stopped before app");
  }),
}));

describe("startHostDaemon over a remote http:// server URL (#2194)", () => {
  let dataDir = "";
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function start(
    allowInsecure: boolean,
    serverUrl = "http://192.0.2.10:38886",
    stubFetch = true,
  ) {
    dataDir = await mkdtemp(join(tmpdir(), "bb-insecure-url-"));
    vi.stubEnv("ROOM_DATA_DIR", dataDir);
    vi.stubEnv("ROOM_SERVER_URL", serverUrl);
    if (allowInsecure) vi.stubEnv("ROOM_ALLOW_INSECURE_SERVER_URL", "1");
    const bearers: string[] = [];
    if (stubFetch)
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_input: unknown, init?: RequestInit) => {
          const auth = new Headers(init?.headers).get("authorization");
          if (auth) bearers.push(auth);
          return new Response("{}", { status: 500 });
        }),
      );
    const error = await startHostDaemon({
      enrollKey: "fake-enroll-key",
      hostId: "host-test",
      hostName: "test",
    }).catch((caught: unknown) => caught);
    return { bearers, error };
  }

  it("refuses before sending any bearer credential", async () => {
    const { bearers, error } = await start(false);
    expect(String(error)).toMatch(/over plain HTTP/u);
    expect(bearers).toEqual([]);
  });

  it("connects when ROOM_ALLOW_INSECURE_SERVER_URL=1 opts in", async () => {
    const { bearers } = await start(true);
    expect(bearers).toContain("Bearer fake-enroll-key");
  });

  it("treats every loopback address as local", () => {
    for (const url of [
      "http://127.0.0.2:1",
      "http://[::1]:1",
      "http://localhost:1",
      "http://localhost.:1",
      "http://owner.bb.localhost:42745",
    ])
      expect(usesSecureInternalFetchTransport(url)).toBe(true);
    expect(usesSecureInternalFetchTransport("http://192.0.2.10:1")).toBe(false);
  });

  it("does not follow a server redirect to another origin", async () => {
    let elsewhereHits = 0;
    const listen = async (handler: Parameters<typeof createServer>[1]) => {
      const server = createServer(handler);
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      return server;
    };
    const port = (server: Server) =>
      (server.address() as { port: number }).port;
    const elsewhere = await listen((_req, res) => {
      elsewhereHits += 1;
      res.end("{}");
    });
    const redirecting = await listen((req, res) => {
      res
        .writeHead(307, {
          location: `http://127.0.0.1:${port(elsewhere)}${req.url}`,
        })
        .end();
    });
    try {
      const { error } = await start(
        false,
        `http://127.0.0.1:${port(redirecting)}`,
        false,
      );
      expect(error).toBeInstanceOf(Error);
      expect(elsewhereHits).toBe(0);
    } finally {
      redirecting.close();
      elsewhere.close();
    }
  });
});

describe("startHostDaemon next to room-runtime's own server (#4456)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("takes the launch flag out of its env, gives an unproven server no enroll key, and hands the proof check to the session", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "bb-own-server-"));
    const bearers: string[] = [];
    const squatter = createServer((req, res) => {
      if (req.headers.authorization) bearers.push(req.headers.authorization);
      res.writeHead(201, { "content-type": "application/json" }).end("{}");
    });
    await new Promise<void>((resolve) =>
      squatter.listen(0, "127.0.0.1", resolve),
    );
    const { port } = squatter.address() as { port: number };
    vi.stubEnv("ROOM_DATA_DIR", dataDir);
    vi.stubEnv("ROOM_SERVER_URL", `http://127.0.0.1:${port}`);
    vi.stubEnv("ROOM_SERVER_SHARES_DATA_DIR", "1");
    try {
      const error = await startHostDaemon({
        enrollKey: "fake-enroll-key",
        hostId: "host-test",
        hostName: "test",
      }).catch((caught: unknown) => caught);
      expect(String(error)).toMatch(/could not prove/u);
      expect(bearers).toEqual([]);
      // Children spawn with process.env: none of them gets the flag.
      expect(process.env.ROOM_SERVER_SHARES_DATA_DIR).toBeUndefined();

      // Already enrolled: the session's WebSocket and caller token check the same proof.
      await writeHostAuthState(dataDir, {
        hostId: "host-test",
        hostKey: "fake-host-key",
      });
      vi.stubEnv("ROOM_SERVER_SHARES_DATA_DIR", "1");
      await expect(
        startHostDaemon({
          bbExecutableDirectory: dataDir,
          hostId: "host-test",
          hostName: "test",
        }),
      ).rejects.toThrow(/stopped before app/u);
      expect(vi.mocked(createHostDaemonApp)).toHaveBeenCalledWith(
        expect.objectContaining({ serverProofFetch: expect.any(Function) }),
      );
    } finally {
      squatter.close();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
