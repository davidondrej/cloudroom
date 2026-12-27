import {
  CALLER_PROOF_STATUS_HEADER,
  CALLER_TOKEN_HEADER,
} from "@cloudroom/config/caller-proof";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import {
  startTestServer,
  type RunningTestServer,
} from "../../helpers/test-app.js";

const PLUGIN_SOURCE = `
  class StatefulWsHandler {
    prefix: string;
    events: string[];
    constructor(prefix: string, events: string[]) {
      this.prefix = prefix;
      this.events = events;
    }
    onOpen(socket: any) {
      this.events.push(this.prefix + ":open");
      socket.send(this.prefix + ":opened");
    }
    onMessage(socket: any, data: any) {
      this.events.push(this.prefix + ":msg:" + String(data));
      socket.send(this.prefix + ":echo:" + String(data));
    }
    onClose(_socket: any, info: { code: number }) {
      this.events.push(this.prefix + ":close:" + String(info.code));
    }
  }

  export default function plugin(bb: any) {
    const statefulEvents: string[] = [];
    bb.http.route("GET", "/local", (c: any) => c.json({ ok: "local" }));
    bb.http.route("GET", "/token", (c: any) => c.json({ ok: "token" }), {
      auth: "token",
    });
    bb.http.route("GET", "/none", (c: any) => c.json({ ok: "none" }), {
      auth: "none",
    });
    bb.http.route("GET", "/stateful-events", (c: any) => c.json({ events: statefulEvents }), {
      auth: "none",
    });
    bb.http.experimental_websocket("/ws-local", () => ({
      onOpen(socket: any) { socket.send("ws-local"); },
    }));
    bb.http.experimental_websocket("/ws-token", () => ({
      onOpen(socket: any) { socket.send("ws-token"); },
    }), { auth: "token" });
    bb.http.experimental_websocket("/ws-none", () => ({
      onOpen(socket: any) { socket.send("ws-none"); },
    }), { auth: "none" });
    bb.http.experimental_websocket(
      "/ws-stateful",
      () => new StatefulWsHandler("bound", statefulEvents),
      { auth: "none" },
    );
  }
`;

function wsUrl(baseUrl: string, path: string): string {
  const url = new URL(`/api/v1/plugins/auth-goal/http${path}`, baseUrl);
  url.protocol = "ws:";
  return url.href;
}

function rejectStatus(
  url: string,
  headers?: Record<string, string>,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, headers ? { headers } : undefined);
    socket.once("open", () => {
      socket.terminate();
      reject(new Error(`Unexpectedly opened WebSocket at ${url}`));
    });
    socket.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    socket.once("error", () => {});
  });
}

function openFirstMessage(
  url: string,
  headers?: Record<string, string>,
): Promise<{ message: string; socket: WebSocket }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, headers ? { headers } : undefined);
    socket.once("message", (data) =>
      resolve({ message: String(data), socket }),
    );
    socket.once("error", reject);
  });
}

function nextMessage(socket: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    socket.once("message", (data) => resolve(String(data)));
    socket.once("error", reject);
  });
}

function waitForClose(socket: WebSocket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    socket.once("close", () => resolve());
  });
}

describe("Plugin HTTP and WebSocket unified authorization (Goal 2)", () => {
  let server: RunningTestServer;
  let pluginDir: string;
  const sockets = new Set<WebSocket>();

  beforeEach(async () => {
    server = await startTestServer({ devAppPort: 5173 });
    pluginDir = join(server.config.dataDir, "fixtures", "bb-plugin-auth-goal");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(
      join(pluginDir, "package.json"),
      JSON.stringify({
        name: "bb-plugin-auth-goal",
        version: "0.1.0",
        bb: {
          name: "Auth Goal Fixture",
          description: "Goal 2 auth verification fixture",
          branding: { icon: "Shield" },
          server: "./server.ts",
        },
      }),
    );
    await writeFile(join(pluginDir, "server.ts"), PLUGIN_SOURCE);
    const entry = await server.pluginService.installPath(pluginDir);
    expect(entry.status).toBe("running");
  });

  afterEach(async () => {
    for (const socket of sockets) socket.terminate();
    sockets.clear();
    await server.pluginService.stop();
    await server.close();
  });

  it("enforces local, token (x-room-plugin-token, x-bb-plugin-token, ?token=), and none consistently across HTTP and WebSocket", async () => {
    const token = await server.pluginService.httpToken("auth-goal");
    expect(token).toBeDefined();

    // auth: "none" works without headers on both HTTP and WS
    const httpNone = await fetch(
      `${server.baseUrl}/api/v1/plugins/auth-goal/http/none`,
    );
    expect(httpNone.status).toBe(200);
    await expect(httpNone.json()).resolves.toEqual({ ok: "none" });
    const wsNone = await openFirstMessage(wsUrl(server.baseUrl, "/ws-none"));
    sockets.add(wsNone.socket);
    expect(wsNone.message).toBe("ws-none");

    // Primary header on HTTP and WS
    const httpPrimary = await fetch(
      `${server.baseUrl}/api/v1/plugins/auth-goal/http/token`,
      { headers: { "x-room-plugin-token": token! } },
    );
    expect(httpPrimary.status).toBe(200);
    const wsPrimary = await openFirstMessage(
      wsUrl(server.baseUrl, "/ws-token"),
      { "x-room-plugin-token": token! },
    );
    sockets.add(wsPrimary.socket);
    expect(wsPrimary.message).toBe("ws-token");

    // Legacy header on HTTP and WS
    const httpLegacy = await fetch(
      `${server.baseUrl}/api/v1/plugins/auth-goal/http/token`,
      { headers: { "x-bb-plugin-token": token! } },
    );
    expect(httpLegacy.status).toBe(200);
    const wsLegacy = await openFirstMessage(
      wsUrl(server.baseUrl, "/ws-token"),
      { "x-bb-plugin-token": token! },
    );
    sockets.add(wsLegacy.socket);
    expect(wsLegacy.message).toBe("ws-token");

    // Query parameter ?token= on HTTP and WS
    const httpQuery = await fetch(
      `${server.baseUrl}/api/v1/plugins/auth-goal/http/token?token=${encodeURIComponent(token!)}`,
    );
    expect(httpQuery.status).toBe(200);
    const wsQuery = await openFirstMessage(
      wsUrl(server.baseUrl, `/ws-token?token=${encodeURIComponent(token!)}`),
    );
    sockets.add(wsQuery.socket);
    expect(wsQuery.message).toBe("ws-token");

    // Missing caller proof on local auth returns 401 with caller proof status header on HTTP, 401 on WS
    const httpMissingProof = await fetch(
      `${server.baseUrl}/api/v1/plugins/auth-goal/http/local`,
    );
    expect(httpMissingProof.status).toBe(401);
    expect(
      httpMissingProof.headers.get(CALLER_PROOF_STATUS_HEADER),
    ).toBeTruthy();

    await expect(
      rejectStatus(wsUrl(server.baseUrl, "/ws-local")),
    ).resolves.toBe(401);

    // Valid caller proof succeeds on both HTTP and WS
    const httpLocal = await fetch(
      `${server.baseUrl}/api/v1/plugins/auth-goal/http/local`,
      { headers: { [CALLER_TOKEN_HEADER]: server.callerToken } },
    );
    expect(httpLocal.status).toBe(200);
    const wsLocal = await openFirstMessage(wsUrl(server.baseUrl, "/ws-local"), {
      [CALLER_TOKEN_HEADER]: server.callerToken,
    });
    sockets.add(wsLocal.socket);
    expect(wsLocal.message).toBe("ws-local");
  });

  it("preserves `this` binding for class-based stateful plugin WebSocket handlers across open, message, and close", async () => {
    const opened = await openFirstMessage(
      wsUrl(server.baseUrl, "/ws-stateful"),
    );
    sockets.add(opened.socket);
    expect(opened.message).toBe("bound:opened");

    const echoPromise = nextMessage(opened.socket);
    opened.socket.send("hello");
    await expect(echoPromise).resolves.toBe("bound:echo:hello");

    const closedPromise = waitForClose(opened.socket);
    opened.socket.close(1000, "done");
    await closedPromise;

    await vi.waitFor(async () => {
      const response = await fetch(
        `${server.baseUrl}/api/v1/plugins/auth-goal/http/stateful-events`,
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({
        events: ["bound:open", "bound:msg:hello", "bound:close:1000"],
      });
    });
  });

  it("returns 503 plugin_reloaded on HTTP and WebSocket on same-auth-mode reloads, auth-mode changes, and disables", async () => {
    const token = await server.pluginService.httpToken("auth-goal");
    expect(token).toBeDefined();

    const originalHttpToken = server.pluginService.httpToken.bind(
      server.pluginService,
    );

    const interceptNextTokenLookup = () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve;
      });
      const spy = vi
        .spyOn(server.pluginService, "httpToken")
        .mockImplementationOnce(async (id, opts) => {
          const result = await originalHttpToken(id, opts);
          markEntered();
          await gate;
          return result;
        });
      return { entered, release, spy };
    };

    // Case 1: Same-auth-mode reload (token -> token) during HTTP auth returns 503
    const sameModeHttp = interceptNextTokenLookup();
    const httpSamePending = fetch(
      `${server.baseUrl}/api/v1/plugins/auth-goal/http/token`,
      { headers: { "x-room-plugin-token": token! } },
    );
    await sameModeHttp.entered;
    await server.pluginService.reload("auth-goal");
    sameModeHttp.release();
    const httpSameRes = await httpSamePending;
    expect(httpSameRes.status).toBe(503);
    await expect(httpSameRes.json()).resolves.toEqual({
      ok: false,
      error: 'plugin "auth-goal" reloaded during the request — retry',
    });
    sameModeHttp.spy.mockRestore();

    // Case 2: Same-auth-mode reload (token -> token) during WebSocket auth returns 503
    const sameModeWs = interceptNextTokenLookup();
    const wsSamePending = rejectStatus(wsUrl(server.baseUrl, "/ws-token"), {
      "x-room-plugin-token": token!,
    });
    await sameModeWs.entered;
    await server.pluginService.reload("auth-goal");
    sameModeWs.release();
    await expect(wsSamePending).resolves.toBe(503);
    sameModeWs.spy.mockRestore();

    // Case 3: Auth mode changes from token -> local mid-authentication on HTTP
    const changedAuthHttp = interceptNextTokenLookup();
    const httpChangedPending = fetch(
      `${server.baseUrl}/api/v1/plugins/auth-goal/http/token`,
      { headers: { "x-room-plugin-token": token! } },
    );
    await changedAuthHttp.entered;
    await writeFile(
      join(pluginDir, "server.ts"),
      `
        export default function plugin(bb: any) {
          bb.http.route("GET", "/token", (c: any) => c.json({ ok: "reloaded-local" }), { auth: "local" });
          bb.http.experimental_websocket("/ws-token", () => ({
            onOpen(socket: any) { socket.send("ws-reloaded"); },
          }), { auth: "token" });
        }
      `,
    );
    await server.pluginService.reload("auth-goal");
    changedAuthHttp.release();
    const httpChangedRes = await httpChangedPending;
    expect(httpChangedRes.status).toBe(503);
    changedAuthHttp.spy.mockRestore();

    // Case 4: Plugin is disabled mid-authentication on WebSocket
    const disabledWs = interceptNextTokenLookup();
    const wsDisabledPending = rejectStatus(wsUrl(server.baseUrl, "/ws-token"), {
      "x-room-plugin-token": token!,
    });
    await disabledWs.entered;
    await server.pluginService.setEnabled("auth-goal", false);
    disabledWs.release();
    await expect(wsDisabledPending).resolves.toBe(503);
    disabledWs.spy.mockRestore();
  });

  it("rejects unsupported plugin asset names including Object.prototype properties with 404", async () => {
    for (const name of ["toString", "constructor", "__proto__", "unknown.js"]) {
      const response = await fetch(
        `${server.baseUrl}/api/v1/plugins/auth-goal/assets/${name}`,
        { headers: { [CALLER_TOKEN_HEADER]: server.callerToken } },
      );
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({
        ok: false,
        error: "unknown plugin asset",
      });
    }
  });
});
