import { defaultAppSettings } from "@cloudroom/domain";
import { CALLER_PROOF_STATUS_HEADER } from "@cloudroom/config/caller-proof";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/server.js";
import {
  startTestServer,
  withTestHarness,
  type RunningTestServer,
} from "../helpers/test-app.js";

const LOCAL_PLUGIN_SOURCE = `
  import { defineRpcContract } from "@cloudroom/plugin-sdk";
  import { z } from "zod";

  const rpcContract = defineRpcContract({
    ping: { input: z.object({}), output: z.object({ pong: z.boolean() }) },
  });

  export default function plugin(bb: any) {
    bb.http.route("GET", "/local", (c: any) => c.json({ ok: true }), {
      auth: "local",
    });
    bb.rpc.register(rpcContract, {
      ping: () => ({ pong: true }),
    });
  }
`;

type TestApp = ReturnType<typeof createApp>["app"];
type SocketAddresses = { localAddress?: string; remoteAddress?: string };

const LOOPBACK: SocketAddresses = {
  localAddress: "127.0.0.1",
  remoteAddress: "127.0.0.1",
};
const NON_LOOPBACK_REMOTE: SocketAddresses = {
  localAddress: "127.0.0.1",
  remoteAddress: "203.0.113.10",
};

let server: RunningTestServer | null = null;

afterEach(async () => {
  await server?.close();
  server = null;
});

async function withLocalPlugin(
  callerAuthMode: "local" | "required",
  run: (app: TestApp) => Promise<void>,
): Promise<void> {
  await withTestHarness({ callerAuthMode }, async (harness) => {
    const { app, pluginService } = createApp(harness.deps);
    const rootDir = join(harness.config.dataDir, "local-trust-plugin");
    await mkdir(rootDir, { recursive: true });
    await writeFile(
      join(rootDir, "package.json"),
      JSON.stringify({
        name: "bb-plugin-local-trust",
        version: "0.1.0",
        bb: {
          name: "Local trust fixture",
          description: "Local trust fixture.",
          branding: { icon: "Zap" },
          server: "./server.ts",
        },
      }),
    );
    await writeFile(join(rootDir, "server.ts"), LOCAL_PLUGIN_SOURCE);
    const entry = await pluginService.installPath(rootDir);
    expect(entry.status).toBe("running");
    try {
      await run(app);
    } finally {
      await pluginService.stop();
    }
  });
}

function socketFetch(
  app: TestApp,
  path: string,
  init: {
    body?: unknown;
    headers?: Record<string, string>;
    method?: string;
    socket: SocketAddresses;
  },
): Promise<Response> {
  return Promise.resolve(
    app.fetch(
      new Request(`http://127.0.0.1:3334${path}`, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: { "content-type": "application/json", ...init.headers },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      }),
      { incoming: { socket: init.socket } },
    ),
  );
}

function send(
  baseUrl: string,
  path: string,
  init: {
    body?: unknown;
    headers?: Record<string, string>;
    method?: string;
  } = {},
): Promise<Response> {
  return fetch(new URL(path, baseUrl), {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json", ...init.headers },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

function socketRequest(
  app: ReturnType<typeof createApp>["app"],
  path: string,
  socket: { localAddress?: string; remoteAddress?: string },
): Promise<Response> {
  return Promise.resolve(
    app.fetch(new Request(`http://localhost${path}`), {
      incoming: { socket },
    }),
  );
}

describe("local-trust caller auth", () => {
  it("allows loopback reads and mutations without a caller proof or token", async () => {
    server = await startTestServer({ callerAuthMode: "local" });

    const read = await send(server.baseUrl, "/api/v1/projects");
    expect(read.status).toBe(200);

    const mutation = await send(server.baseUrl, "/api/v1/settings/general", {
      method: "PUT",
      body: defaultAppSettings,
    });
    expect(mutation.status).toBe(200);
  });

  it("does not issue a browser credential in local mode", async () => {
    server = await startTestServer({ callerAuthMode: "local" });

    const app = await send(server.baseUrl, "/");
    expect(app.status).toBe(200);
    expect(app.headers.get("set-cookie")).toBeNull();

    const api = await send(server.baseUrl, "/api/v1/projects");
    expect(api.status).toBe(200);
    expect(api.headers.get("set-cookie")).toBeNull();
    expect(api.headers.get(CALLER_PROOF_STATUS_HEADER)).toBeNull();

    const browserAuth = await send(server.baseUrl, "/auth/browser");
    expect(browserAuth.status).toBe(404);
    expect(browserAuth.headers.get("location")).toBeNull();

    const startProof = await send(server.baseUrl, "/api/v1/caller-proofs", {
      method: "POST",
    });
    expect(startProof.status).toBe(404);
  });

  it("still rejects unproven callers in required mode", async () => {
    server = await startTestServer({ callerAuthMode: "required" });

    const response = await send(server.baseUrl, "/api/v1/projects");
    expect(response.status).toBe(401);
    expect(response.headers.get(CALLER_PROOF_STATUS_HEADER)).toBe("required");
  });

  it("allows loopback host enrollment in local mode", async () => {
    server = await startTestServer({ callerAuthMode: "local" });

    const response = await send(server.baseUrl, "/internal/hosts/enroll-key", {
      body: {},
    });

    expect(response.status).toBe(201);
    const body = (await response.json()) as { enrollKey?: unknown };
    expect(body.enrollKey).toMatch(/^bbde_/u);
  });

  it("still requires caller proof for loopback host enrollment in required mode", async () => {
    server = await startTestServer({ callerAuthMode: "required" });

    const response = await send(server.baseUrl, "/internal/hosts/enroll-key", {
      body: {},
    });

    expect(response.status).toBe(401);
    expect(response.headers.get(CALLER_PROOF_STATUS_HEADER)).toBe("required");
  });

  it("refuses a loopback listener reached from a non-loopback remote address", async () => {
    await withTestHarness({ callerAuthMode: "local" }, async (harness) => {
      const { app } = createApp(harness.deps);
      const response = await socketRequest(app, "/api/v1/projects", {
        localAddress: "127.0.0.1",
        remoteAddress: "203.0.113.10",
      });

      expect(response.status).toBe(401);
    });
  });

  it("refuses a non-loopback local address even when the remote is loopback", async () => {
    await withTestHarness({ callerAuthMode: "local" }, async (harness) => {
      const { app } = createApp(harness.deps);
      const response = await socketRequest(app, "/api/v1/projects", {
        localAddress: "203.0.113.10",
        remoteAddress: "127.0.0.1",
      });

      expect(response.status).toBe(401);
    });
  });

  it("trusts loopback sockets and requests without a socket", async () => {
    await withTestHarness({ callerAuthMode: "local" }, async (harness) => {
      const { app } = createApp(harness.deps);

      const loopback = await socketRequest(app, "/api/v1/projects", {
        localAddress: "::ffff:127.0.0.1",
        remoteAddress: "::1",
      });
      expect(loopback.status).toBe(200);

      const inProcess = await app.request("/api/v1/projects");
      expect(inProcess.status).toBe(200);
    });
  });

  it("does not trust loopback sockets in required mode", async () => {
    await withTestHarness({ callerAuthMode: "required" }, async (harness) => {
      const { app } = createApp(harness.deps);
      const response = await socketRequest(app, "/api/v1/projects", {
        localAddress: "127.0.0.1",
        remoteAddress: "127.0.0.1",
      });

      expect(response.status).toBe(401);
    });
  });

  it("trusts local-auth plugin HTTP and RPC routes on loopback", async () => {
    await withLocalPlugin("local", async (app) => {
      const http = await socketFetch(
        app,
        "/api/v1/plugins/local-trust/http/local",
        { socket: LOOPBACK },
      );
      expect(http.status).toBe(200);
      expect(await http.json()).toEqual({ ok: true });

      const rpc = await socketFetch(
        app,
        "/api/v1/plugins/local-trust/rpc/ping",
        { body: {}, method: "POST", socket: LOOPBACK },
      );
      expect(rpc.status).toBe(200);
      expect(await rpc.json()).toEqual({ ok: true, result: { pong: true } });
    });
  });

  it("refuses local-auth plugin routes from a non-loopback remote", async () => {
    await withLocalPlugin("local", async (app) => {
      const response = await socketFetch(
        app,
        "/api/v1/plugins/local-trust/http/local",
        { socket: NON_LOOPBACK_REMOTE },
      );

      expect(response.status).toBe(401);
    });
  });

  it("still refuses unproven local-auth plugin routes in required mode", async () => {
    await withLocalPlugin("required", async (app) => {
      const http = await socketFetch(
        app,
        "/api/v1/plugins/local-trust/http/local",
        { socket: LOOPBACK },
      );
      expect(http.status).toBe(401);

      const rpc = await socketFetch(
        app,
        "/api/v1/plugins/local-trust/rpc/ping",
        { body: {}, method: "POST", socket: LOOPBACK },
      );
      expect(rpc.status).toBe(401);
    });
  });

  it("keeps the hostile-origin boundary for local-auth plugin routes", async () => {
    await withLocalPlugin("local", async (app) => {
      const response = await socketFetch(
        app,
        "/api/v1/plugins/local-trust/http/local",
        {
          headers: { origin: "https://evil.example" },
          socket: LOOPBACK,
        },
      );

      expect(response.status).toBe(403);
    });
  });
});
