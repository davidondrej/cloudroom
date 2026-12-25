import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket as NodeWebSocket } from "ws";
import {
  decodeFrame,
  encodeFrame,
  type Frame,
  type HeaderPair,
} from "@cloudroom/tunnel-contract";
import { resolveLoopbackUrl, TunnelSession } from "../src/session.js";

const DOWNLOAD_BYTES = 4 * 1024 * 1024;

/** A tunnel on a slow link: what is sent stays queued until `drain` is set. */
class SlowTunnel extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  drain = false;
  readonly frames: Frame[] = [];
  readonly textMessages: string[] = [];
  onTerminate?: () => void;

  send(data: string | Uint8Array): void {
    if (typeof data === "string") {
      this.textMessages.push(data);
      return;
    }
    this.frames.push(decodeFrame(data));
    if (!this.drain) this.bufferedAmount += data.byteLength;
  }

  terminate(): void {
    this.onTerminate?.();
  }

  bodyBytes(): number {
    return this.frames.reduce(
      (total, frame) =>
        total + (frame.type === "body-chunk" ? frame.data.byteLength : 0),
      0,
    );
  }
}

let server: Server;
let wsServer: WebSocketServer;
let origin: string;
const observedHttpHeaders: IncomingMessage["headers"][] = [];
const observedWsHeaders: IncomingMessage["headers"][] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    observedHttpHeaders.push({ ...request.headers });
    if (request.url === "/echo-headers") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(request.headers));
      return;
    }
    response.end(Buffer.alloc(DOWNLOAD_BYTES));
  });
  wsServer = new WebSocketServer({ server });
  wsServer.on("connection", (socket, request) => {
    observedWsHeaders.push({ ...request.headers });
    if (request.url === "/ws-close-1001") {
      socket.close(1001, "going away");
      return;
    }
    if (request.url === "/ws-close-3001") {
      socket.close(3001, "custom code");
      return;
    }
    socket.on("message", (data, isBinary) => {
      socket.send(data, { binary: isBinary });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(
  () =>
    new Promise<void>((resolve) => {
      wsServer.close(() => server.close(() => resolve()));
    }),
);

describe("TunnelSession", () => {
  it("stops reading a big download while the tunnel is backed up, so a ping is never stuck behind it", async () => {
    const tunnel = new SlowTunnel();
    const session = new TunnelSession({
      tunnel: tunnel as unknown as NodeWebSocket,
      log: { warn() {} },
      resolveOrigin: () => ({
        kind: "ok",
        resolved: { origin, publicOrigin: origin },
      }),
    });
    session.start();
    tunnel.emit(
      "message",
      Buffer.from(
        encodeFrame({
          type: "open-http",
          streamId: 1,
          method: "GET",
          path: "/big",
          headers: [],
          hasBody: false,
        }),
      ),
      true,
    );

    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(tunnel.bodyBytes()).toBeGreaterThan(0);
    expect(tunnel.bodyBytes()).toBeLessThan(1024 * 1024);

    tunnel.drain = true;
    tunnel.bufferedAmount = 0;
    await expect
      .poll(() => tunnel.frames.at(-1)?.type, { timeout: 5_000 })
      .toBe("body-end");
    expect(tunnel.bodyBytes()).toBe(DOWNLOAD_BYTES);
    session.dispose();
  });

  it("rejects malformed tunnel paths that could leave loopback on HTTP or WebSocket", () => {
    expect(
      resolveLoopbackUrl("http://127.0.0.1:38886", "/api/v1/threads?a=1")?.href,
    ).toBe("http://127.0.0.1:38886/api/v1/threads?a=1");
    expect(
      resolveLoopbackUrl("ws://127.0.0.1:38886", "/ws?token=1")?.href,
    ).toBe("ws://127.0.0.1:38886/ws?token=1");
    for (const bad of [
      "@evil.test/steal",
      "//evil.test/steal",
      "/\\evil.test/steal",
      "http://evil.test/",
    ]) {
      expect(resolveLoopbackUrl("http://127.0.0.1:38886", bad), bad).toBeNull();
      expect(resolveLoopbackUrl("ws://127.0.0.1:38886", bad), bad).toBeNull();
    }

    const tunnel = new SlowTunnel();
    const session = new TunnelSession({
      tunnel: tunnel as unknown as NodeWebSocket,
      log: { warn() {} },
      resolveOrigin: () => ({
        kind: "ok",
        resolved: {
          origin,
          publicOrigin: origin,
          headers: { "x-cloudroom-caller": "secret" },
        },
      }),
    });
    session.start();
    tunnel.emit(
      "message",
      Buffer.from(
        encodeFrame({
          type: "open-http",
          streamId: 10,
          method: "GET",
          path: "@evil.test/steal",
          headers: [],
          hasBody: false,
        }),
      ),
      true,
    );
    tunnel.emit(
      "message",
      Buffer.from(
        encodeFrame({
          type: "open-ws",
          streamId: 11,
          path: "//evil.test/ws",
          headers: [],
          protocols: [],
        }),
      ),
      true,
    );
    expect(
      tunnel.frames.find((f) => f.type === "resp-head" && f.streamId === 10),
    ).toMatchObject({ status: 400 });
    expect(
      tunnel.frames.find((f) => f.type === "close-stream" && f.streamId === 11),
    ).toMatchObject({ code: 1008 });
    session.dispose();
  });

  it("drops malformed open-http frames with a warning, zero unhandled rejections, and keeps serving subsequent requests", async () => {
    const warnings: string[] = [];
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const tunnel = new SlowTunnel();
    tunnel.drain = true;
    const session = new TunnelSession({
      tunnel: tunnel as unknown as NodeWebSocket,
      log: { warn: (message) => warnings.push(message) },
      resolveOrigin: () => ({
        kind: "ok",
        resolved: { origin, publicOrigin: origin },
      }),
    });
    session.start();

    try {
      const malformedPayloads = [
        JSON.stringify({
          method: "GET",
          path: "/",
          headers: null,
          hasBody: false,
        }),
        JSON.stringify({ method: "GET", path: 5, headers: [], hasBody: false }),
        JSON.stringify({
          method: "GET",
          path: "/",
          headers: [[1, 2]],
          hasBody: false,
        }),
      ];
      let streamId = 200;
      for (const json of malformedPayloads) {
        const body = new TextEncoder().encode(json);
        const raw = new Uint8Array(5 + body.length);
        raw[0] = 1;
        new DataView(raw.buffer).setUint32(1, streamId++);
        raw.set(body, 5);
        tunnel.emit("message", Buffer.from(raw), true);
      }

      tunnel.emit(
        "message",
        Buffer.from(
          encodeFrame({
            type: "open-http",
            streamId: 210,
            method: "GET",
            path: "/echo-headers",
            headers: [],
            hasBody: false,
          }),
        ),
        true,
      );

      await expect
        .poll(() =>
          tunnel.frames.some(
            (f) => f.streamId === 210 && f.type === "body-end",
          ),
        )
        .toBe(true);
      expect(
        tunnel.frames.find((f) => f.streamId === 210 && f.type === "resp-head"),
      ).toMatchObject({ status: 200 });
      expect(rejections).toEqual([]);
      expect(warnings).toHaveLength(3);
      for (const warning of warnings) {
        expect(warning).toContain("tunnel bad frame:");
      }
    } finally {
      process.off("unhandledRejection", onUnhandled);
      session.dispose();
    }
  });

  it("replies with close-stream 1011 and leaves no stream behind when resolveOrigin throws", async () => {
    const warnings: string[] = [];
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onUnhandled);
    let shouldThrow = true;
    const tunnel = new SlowTunnel();
    tunnel.drain = true;
    const session = new TunnelSession({
      tunnel: tunnel as unknown as NodeWebSocket,
      log: { warn: (message) => warnings.push(message) },
      resolveOrigin: () => {
        if (shouldThrow) throw new Error("origin table broken");
        return { kind: "ok", resolved: { origin, publicOrigin: origin } };
      },
    });
    session.start();

    try {
      tunnel.emit(
        "message",
        Buffer.from(
          encodeFrame({
            type: "open-http",
            streamId: 220,
            method: "GET",
            path: "/echo-headers",
            headers: [],
            hasBody: false,
          }),
        ),
        true,
      );
      tunnel.emit(
        "message",
        Buffer.from(
          encodeFrame({
            type: "open-ws",
            streamId: 221,
            path: "/ws",
            headers: [],
            protocols: [],
          }),
        ),
        true,
      );

      await expect
        .poll(
          () =>
            tunnel.frames.filter(
              (f) =>
                f.type === "close-stream" &&
                (f.streamId === 220 || f.streamId === 221),
            ).length,
        )
        .toBe(2);

      expect(
        tunnel.frames.find(
          (f) => f.streamId === 220 && f.type === "close-stream",
        ),
      ).toEqual({
        type: "close-stream",
        streamId: 220,
        code: 1011,
        reason: "Error: origin table broken",
      });
      expect(
        tunnel.frames.find(
          (f) => f.streamId === 221 && f.type === "close-stream",
        ),
      ).toEqual({
        type: "close-stream",
        streamId: 221,
        code: 1011,
        reason: "Error: origin table broken",
      });
      expect(session.remoteClients).toBe(0);
      expect(rejections).toEqual([]);
      expect(warnings.length).toBeGreaterThanOrEqual(2);

      // Reusing streamId 220 after recovery proves no stale HTTP stream was left behind
      shouldThrow = false;
      tunnel.emit(
        "message",
        Buffer.from(
          encodeFrame({
            type: "open-http",
            streamId: 220,
            method: "GET",
            path: "/echo-headers",
            headers: [],
            hasBody: false,
          }),
        ),
        true,
      );
      await expect
        .poll(() =>
          tunnel.frames.some(
            (f) => f.streamId === 220 && f.type === "body-end",
          ),
        )
        .toBe(true);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      session.dispose();
    }
  });

  it("relays WS text/binary data, replays pre-open buffered frames after ws-open-ack, and maps close codes", async () => {
    const tunnel = new SlowTunnel();
    tunnel.drain = true;
    const remoteChanges: number[] = [];
    const session = new TunnelSession({
      tunnel: tunnel as unknown as NodeWebSocket,
      log: { warn() {} },
      resolveOrigin: () => ({
        kind: "ok",
        resolved: { origin, publicOrigin: origin },
      }),
      onRemoteClientsChange: (count) => remoteChanges.push(count),
    });
    session.start();

    const inject = (frame: Frame) =>
      tunnel.emit("message", Buffer.from(encodeFrame(frame)), true);

    inject({
      type: "open-ws",
      streamId: 30,
      path: "/ws",
      headers: [],
      protocols: [],
    });
    inject({
      type: "ws-data",
      streamId: 30,
      isBinary: false,
      data: new TextEncoder().encode("first-text"),
    });
    inject({
      type: "ws-data",
      streamId: 30,
      isBinary: true,
      data: new Uint8Array([1, 2, 3, 4]),
    });

    await expect
      .poll(
        () =>
          tunnel.frames.filter((f) => f.streamId === 30 && f.type === "ws-data")
            .length,
        { timeout: 5_000 },
      )
      .toBe(2);

    const stream30 = tunnel.frames.filter((f) => f.streamId === 30);
    expect(stream30[0]).toMatchObject({ type: "ws-open-ack", protocol: null });
    expect(stream30[1]).toMatchObject({ type: "ws-data", isBinary: false });
    if (stream30[1]?.type === "ws-data") {
      expect(new TextDecoder().decode(stream30[1].data)).toBe("first-text");
    }
    expect(stream30[2]).toMatchObject({ type: "ws-data", isBinary: true });
    if (stream30[2]?.type === "ws-data") {
      expect(Array.from(stream30[2].data)).toEqual([1, 2, 3, 4]);
    }

    // Second bare /ws should not re-trigger onRemoteClientsChange until count returns to 0
    inject({
      type: "open-ws",
      streamId: 31,
      path: "/ws?second=1",
      headers: [],
      protocols: [],
    });
    await expect
      .poll(() =>
        tunnel.frames.some(
          (f) => f.streamId === 31 && f.type === "ws-open-ack",
        ),
      )
      .toBe(true);
    expect(session.remoteClients).toBe(2);
    expect(remoteChanges).toEqual([1]);

    // Close-code mapping: 1001 maps to 1000, 3001 passes through
    inject({
      type: "open-ws",
      streamId: 32,
      path: "/ws-close-1001",
      headers: [],
      protocols: [],
    });
    inject({
      type: "open-ws",
      streamId: 33,
      path: "/ws-close-3001",
      headers: [],
      protocols: [],
    });
    await expect
      .poll(() => tunnel.frames.filter((f) => f.type === "close-stream").length)
      .toBe(2);
    expect(
      tunnel.frames.find((f) => f.type === "close-stream" && f.streamId === 32),
    ).toEqual({
      type: "close-stream",
      streamId: 32,
      code: 1000,
      reason: "going away",
    });
    expect(
      tunnel.frames.find((f) => f.type === "close-stream" && f.streamId === 33),
    ).toEqual({
      type: "close-stream",
      streamId: 33,
      code: 3001,
      reason: "custom code",
    });

    inject({ type: "close-stream", streamId: 30, code: 1000, reason: "done" });
    expect(session.remoteClients).toBe(1);
    expect(remoteChanges).toEqual([1]);

    inject({ type: "close-stream", streamId: 31, code: 1000, reason: "done" });
    expect(session.remoteClients).toBe(0);
    expect(remoteChanges).toEqual([1, 0]);
    session.dispose();
  });

  it("maps an origin WS connect refusal to a clean 1000 close-stream and resets remoteClients", async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const unusedPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const warnings: string[] = [];
    const tunnel = new SlowTunnel();
    tunnel.drain = true;
    const session = new TunnelSession({
      tunnel: tunnel as unknown as NodeWebSocket,
      log: { warn: (message) => warnings.push(message) },
      resolveOrigin: () => ({
        kind: "ok",
        resolved: {
          origin: `http://127.0.0.1:${unusedPort}`,
          publicOrigin: "https://mac.cloudroom.run",
        },
      }),
    });
    session.start();

    tunnel.emit(
      "message",
      Buffer.from(
        encodeFrame({
          type: "open-ws",
          streamId: 35,
          path: "/ws",
          headers: [],
          protocols: [],
        }),
      ),
      true,
    );

    await expect
      .poll(() =>
        tunnel.frames.find(
          (f) => f.streamId === 35 && f.type === "close-stream",
        ),
      )
      .toMatchObject({ type: "close-stream", streamId: 35, code: 1000 });
    expect(session.remoteClients).toBe(0);
    expect(warnings.some((w) => w.includes("origin ws error on /ws"))).toBe(
      true,
    );
    session.dispose();
  });

  it("ignores stray body-end, handles invalid relay WS close codes, and avoids remoteClients flaps on reused WS stream ids", async () => {
    const tunnel = new SlowTunnel();
    tunnel.drain = true;
    const remoteChanges: number[] = [];
    const session = new TunnelSession({
      tunnel: tunnel as unknown as NodeWebSocket,
      log: { warn() {} },
      resolveOrigin: () => ({
        kind: "ok",
        resolved: { origin, publicOrigin: origin },
      }),
      onRemoteClientsChange: (count) => remoteChanges.push(count),
    });
    session.start();

    const inject = (frame: Frame) =>
      tunnel.emit("message", Buffer.from(encodeFrame(frame)), true);

    const hitsBefore = observedHttpHeaders.length;
    inject({
      type: "open-http",
      streamId: 300,
      method: "GET",
      path: "/echo-headers",
      headers: [],
      hasBody: false,
    });
    inject({ type: "body-end", streamId: 300 });
    await expect
      .poll(() =>
        tunnel.frames.some((f) => f.streamId === 300 && f.type === "body-end"),
      )
      .toBe(true);
    expect(observedHttpHeaders.length - hitsBefore).toBe(1);

    inject({
      type: "open-ws",
      streamId: 301,
      path: "/ws",
      headers: [],
      protocols: [],
    });
    await expect
      .poll(() =>
        tunnel.frames.some(
          (f) => f.streamId === 301 && f.type === "ws-open-ack",
        ),
      )
      .toBe(true);
    expect(session.remoteClients).toBe(1);
    expect(remoteChanges).toEqual([1]);

    // Replacing stream 301 with another bare /ws keeps remoteClients steady at 1 (no 1 -> 0 -> 1 flap)
    inject({
      type: "open-ws",
      streamId: 301,
      path: "/ws?replaced=1",
      headers: [],
      protocols: [],
    });
    await expect
      .poll(
        () =>
          tunnel.frames.filter(
            (f) => f.streamId === 301 && f.type === "ws-open-ack",
          ).length,
      )
      .toBe(2);
    expect(session.remoteClients).toBe(1);
    expect(remoteChanges).toEqual([1]);

    // Invalid close code (1005) and >123-byte reason from relay must not throw or leak remoteClients
    expect(() =>
      inject({
        type: "close-stream",
        streamId: 301,
        code: 1005,
        reason: "x".repeat(200),
      }),
    ).not.toThrow();
    expect(session.remoteClients).toBe(0);
    expect(remoteChanges).toEqual([1, 0]);
    session.dispose();
  });

  it("applies the same origin, path, and gate-auth guards to both HTTP and WS streams", async () => {
    const cases: Array<{
      name: string;
      path: string;
      target?: string;
      headers: HeaderPair[];
      expectedHttpStatus?: number;
      expectedHttpBody?: string;
      expectedWsCloseCode?: number;
      expectedWsCloseReason?: string;
      expectedGateAuth?: "session" | "machine";
    }> = [
      {
        name: "bad path (@evil)",
        path: "@evil.test/steal",
        headers: [],
        expectedHttpStatus: 400,
        expectedHttpBody: "invalid tunnel path",
        expectedWsCloseCode: 1008,
        expectedWsCloseReason: "invalid tunnel path",
      },
      {
        name: "bad path (//evil)",
        path: "//evil.test/steal",
        headers: [],
        expectedHttpStatus: 400,
        expectedHttpBody: "invalid tunnel path",
        expectedWsCloseCode: 1008,
        expectedWsCloseReason: "invalid tunnel path",
      },
      {
        name: "unregistered target",
        path: "/echo-headers",
        target: "99999",
        headers: [],
        expectedHttpStatus: 404,
        expectedHttpBody: "this port is not shared",
        expectedWsCloseCode: 1008,
        expectedWsCloseReason: "this port is not shared",
      },
      {
        name: "spoofed gate-auth downgraded to session",
        path: "/echo-headers",
        headers: [["X-BB-Gate-Auth", "local"]],
        expectedGateAuth: "session",
      },
      {
        name: "missing gate-auth forced to session",
        path: "/echo-headers",
        headers: [],
        expectedGateAuth: "session",
      },
      {
        name: "machine gate-auth preserved over session",
        path: "/echo-headers",
        headers: [
          ["X-BB-Gate-Auth", "machine"],
          ["x-room-gate-auth", "session"],
        ],
        expectedGateAuth: "machine",
      },
    ];

    const tunnel = new SlowTunnel();
    tunnel.drain = true;
    const session = new TunnelSession({
      tunnel: tunnel as unknown as NodeWebSocket,
      log: { warn() {} },
      resolveOrigin: (target) =>
        target === undefined
          ? {
              kind: "ok",
              resolved: {
                origin,
                publicOrigin: "https://mac.cloudroom.run",
                enforceGateAuth: true,
              },
            }
          : { kind: "unregistered" },
    });
    session.start();

    let nextId = 100;
    for (const tc of cases) {
      const httpId = nextId++;
      const wsId = nextId++;
      const httpBefore = observedHttpHeaders.length;
      const wsBefore = observedWsHeaders.length;

      tunnel.emit(
        "message",
        Buffer.from(
          encodeFrame({
            type: "open-http",
            streamId: httpId,
            method: "GET",
            path: tc.path,
            headers: tc.headers,
            hasBody: false,
            ...(tc.target !== undefined ? { target: tc.target } : {}),
          }),
        ),
        true,
      );
      tunnel.emit(
        "message",
        Buffer.from(
          encodeFrame({
            type: "open-ws",
            streamId: wsId,
            path: tc.path,
            headers: tc.headers,
            protocols: [],
            ...(tc.target !== undefined ? { target: tc.target } : {}),
          }),
        ),
        true,
      );

      if (tc.expectedHttpStatus !== undefined) {
        await expect
          .poll(() =>
            tunnel.frames.some(
              (f) => f.streamId === httpId && f.type === "body-end",
            ),
          )
          .toBe(true);
        const head = tunnel.frames.find(
          (f) => f.streamId === httpId && f.type === "resp-head",
        );
        expect(head, tc.name).toMatchObject({ status: tc.expectedHttpStatus });
        const body = Buffer.concat(
          tunnel.frames
            .filter((f) => f.streamId === httpId && f.type === "body-chunk")
            .map((f) =>
              f.type === "body-chunk" ? Buffer.from(f.data) : Buffer.alloc(0),
            ),
        ).toString();
        expect(body, tc.name).toBe(tc.expectedHttpBody);
        expect(
          tunnel.frames.find(
            (f) => f.streamId === wsId && f.type === "close-stream",
          ),
          tc.name,
        ).toEqual({
          type: "close-stream",
          streamId: wsId,
          code: tc.expectedWsCloseCode,
          reason: tc.expectedWsCloseReason,
        });
      } else {
        await expect
          .poll(() => observedHttpHeaders.length > httpBefore)
          .toBe(true);
        await expect.poll(() => observedWsHeaders.length > wsBefore).toBe(true);
        const httpHdr = observedHttpHeaders[httpBefore];
        const wsHdr = observedWsHeaders[wsBefore];
        expect(httpHdr?.["x-room-gate-auth"], `${tc.name} (http)`).toBe(
          tc.expectedGateAuth,
        );
        expect(
          httpHdr?.["x-bb-gate-auth"],
          `${tc.name} (http)`,
        ).toBeUndefined();
        expect(wsHdr?.["x-room-gate-auth"], `${tc.name} (ws)`).toBe(
          tc.expectedGateAuth,
        );
        expect(wsHdr?.["x-bb-gate-auth"], `${tc.name} (ws)`).toBeUndefined();
        tunnel.emit(
          "message",
          Buffer.from(
            encodeFrame({
              type: "close-stream",
              streamId: wsId,
              code: 1000,
              reason: "done",
            }),
          ),
          true,
        );
      }
    }
    session.dispose();
  });
});
