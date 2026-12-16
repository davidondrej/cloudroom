import { CALLER_TOKEN_HEADER } from "@cloudroom/config/caller-proof";
import { createNodeRoomSdk } from "@cloudroom/sdk/node";
import { createNodeWebsocketFactory } from "@cloudroom/sdk/node-websocket";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  startTestServer,
  type RunningTestServer,
} from "../helpers/test-app.js";

const sockets = new Set<WebSocket>();
let server: RunningTestServer | null = null;

function websocketUrl(baseUrl: string, path: string): string {
  const url = new URL(path, baseUrl);
  url.protocol = "ws:";
  return url.href;
}

function openWebSocket(
  url: string,
  origin?: string,
  callerToken?: string,
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const headers =
      callerToken === undefined ? {} : { [CALLER_TOKEN_HEADER]: callerToken };
    const socket =
      origin === undefined
        ? new WebSocket(url, { headers })
        : new WebSocket(url, { headers, origin });
    sockets.add(socket);
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

function rejectedWebSocketStatus(
  url: string,
  origin?: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, origin === undefined ? {} : { origin });
    sockets.add(socket);
    socket.once("open", () =>
      reject(new Error(`WebSocket unexpectedly opened for ${origin}`)),
    );
    socket.once("unexpected-response", (_request, response) => {
      const status = response.statusCode;
      response.resume();
      if (status === undefined) {
        reject(new Error("WebSocket rejection omitted an HTTP status"));
        return;
      }
      resolve(status);
    });
    socket.once("error", () => {});
  });
}

async function closeSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) {
    sockets.delete(socket);
    return;
  }
  await new Promise<void>((resolve) => {
    socket.once("close", resolve);
    socket.close();
  });
  sockets.delete(socket);
}

afterEach(async () => {
  for (const socket of sockets) {
    socket.terminate();
  }
  sockets.clear();
  if (server !== null) {
    await server.close();
    server = null;
  }
});

describe("browser WebSocket origin boundary", () => {
  it("rejects hostile browser origins on realtime and terminal sockets", async () => {
    server = await startTestServer();
    const realtimeUrl = websocketUrl(server.baseUrl, "/ws");
    const terminalUrl = websocketUrl(
      server.baseUrl,
      "/ws/terminals/known-to-attacker",
    );

    await expect(
      rejectedWebSocketStatus(realtimeUrl, "https://evil.example"),
    ).resolves.toBe(403);
    await expect(
      rejectedWebSocketStatus(terminalUrl, "https://evil.example"),
    ).resolves.toBe(403);
  });

  it("accepts trusted browser origins for both browser-facing sockets", async () => {
    server = await startTestServer({
      appUrl: "https://bb.example.test",
      devAppPort: 5173,
    });
    const realtimeUrl = websocketUrl(server.baseUrl, "/ws");
    const terminalUrl = websocketUrl(
      server.baseUrl,
      "/ws/terminals/missing-terminal",
    );

    const token = server.callerToken;
    const sameOrigin = await openWebSocket(realtimeUrl, server.baseUrl, token);
    await closeSocket(sameOrigin);

    const configuredApp = await openWebSocket(
      realtimeUrl,
      "https://bb.example.test",
      token,
    );
    await closeSocket(configuredApp);

    const devOrigin = new URL(server.baseUrl);
    devOrigin.port = "5173";
    const dev = await openWebSocket(realtimeUrl, devOrigin.origin, token);
    await closeSocket(dev);

    const terminal = await openWebSocket(terminalUrl, server.baseUrl, token);
    await closeSocket(terminal);
  });

  it("refuses realtime and terminal sockets from callers without a caller token", async () => {
    server = await startTestServer();
    for (const path of ["/ws", "/ws/terminals/known-to-attacker"]) {
      const url = websocketUrl(server.baseUrl, path);
      await expect(rejectedWebSocketStatus(url)).resolves.toBe(401);
      await expect(rejectedWebSocketStatus(url, server.baseUrl)).resolves.toBe(
        401,
      );
    }
  });

  it("accepts loopback sockets without a caller token in local auth mode", async () => {
    server = await startTestServer({ callerAuthMode: "local" });
    const realtimeUrl = websocketUrl(server.baseUrl, "/ws");
    const terminalUrl = websocketUrl(
      server.baseUrl,
      "/ws/terminals/missing-terminal",
    );

    await closeSocket(await openWebSocket(realtimeUrl, server.baseUrl));
    await closeSocket(await openWebSocket(terminalUrl, server.baseUrl));
  });

  it("keeps the hostile-origin boundary in local auth mode", async () => {
    server = await startTestServer({ callerAuthMode: "local" });
    const realtimeUrl = websocketUrl(server.baseUrl, "/ws");

    await expect(
      rejectedWebSocketStatus(realtimeUrl, "https://evil.example"),
    ).resolves.toBe(403);
  });

  it("keeps absent-Origin Node SDK realtime and CLI terminal sockets working", async () => {
    server = await startTestServer();
    const sdk = createNodeRoomSdk({ baseUrl: server.baseUrl });

    let stopTarget = (): void => {};
    let stopConnection = (): void => {};
    const connected = new Promise<void>((resolve) => {
      stopConnection = sdk.subscribe({
        event: "realtime:connection",
        callback: (event) => {
          if (event.state === "connected") {
            resolve();
          }
        },
      });
      stopTarget = sdk.subscribe({
        event: "system:changed",
        callback: () => {},
      });
    });
    await connected;
    stopTarget();
    stopConnection();

    const terminalSocket = createNodeWebsocketFactory()(
      websocketUrl(server.baseUrl, "/ws/terminals/missing-terminal"),
    );
    await new Promise<void>((resolve, reject) => {
      terminalSocket.onopen = () => resolve();
      terminalSocket.onerror = () =>
        reject(new Error("CLI terminal WebSocket handshake failed"));
    });
    terminalSocket.close();
  });
});
