import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { WebSocket as NodeWebSocket } from "ws";
import {
  HEARTBEAT_REQUEST,
  HEARTBEAT_RESPONSE,
} from "@cloudroom/tunnel-contract";
import { TunnelSession } from "../src/session.js";

class HeartbeatTunnel extends EventEmitter {
  readyState = 1;
  readonly textMessages: string[] = [];
  onTerminate?: () => void;

  send(data: string | Uint8Array): void {
    if (typeof data === "string") {
      this.textMessages.push(data);
    }
  }

  terminate(): void {
    this.onTerminate?.();
  }
}

describe("TunnelSession heartbeat liveness", () => {
  it("pings every 4 s, treats any message as alive, and runs dispose -> terminate -> onHeartbeatMissed on miss", () => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      const warnings: string[] = [];
      const tunnel = new HeartbeatTunnel();
      tunnel.onTerminate = () => events.push("terminate");
      const session = new TunnelSession({
        tunnel: tunnel as unknown as NodeWebSocket,
        log: { warn: (message) => warnings.push(message) },
        resolveOrigin: () => ({ kind: "unregistered" }),
        onHeartbeatMissed: () => events.push("onHeartbeatMissed"),
      });
      const originalDispose = session.dispose.bind(session);
      session.dispose = () => {
        events.push("dispose");
        originalDispose();
      };
      session.start();

      vi.advanceTimersByTime(4_000);
      expect(tunnel.textMessages).toEqual([HEARTBEAT_REQUEST]);

      tunnel.emit("message", Buffer.from(HEARTBEAT_RESPONSE), false);

      vi.advanceTimersByTime(8_000);
      expect(tunnel.textMessages).toEqual([
        HEARTBEAT_REQUEST,
        HEARTBEAT_REQUEST,
        HEARTBEAT_REQUEST,
      ]);
      expect(events).toEqual([]);

      vi.advanceTimersByTime(4_000);
      expect(events).toEqual(["dispose", "terminate", "onHeartbeatMissed"]);
      expect(warnings).toContain("tunnel heartbeat missed; reconnecting");
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips heartbeat sends without throwing when the tunnel is not open", () => {
    vi.useFakeTimers();
    try {
      const tunnel = new HeartbeatTunnel();
      tunnel.readyState = 3;
      const session = new TunnelSession({
        tunnel: tunnel as unknown as NodeWebSocket,
        log: { warn() {} },
        resolveOrigin: () => ({ kind: "unregistered" }),
      });
      session.start();

      expect(() => vi.advanceTimersByTime(4_000)).not.toThrow();
      expect(tunnel.textMessages).toEqual([]);
      session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
