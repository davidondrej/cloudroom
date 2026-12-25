// @vitest-environment jsdom

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocketManager } from "./socket";

class FakeSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static all: FakeSocket[] = [];
  readyState = FakeSocket.CONNECTING;
  sent: string[] = [];

  constructor() {
    super();
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = FakeSocket.CLOSING;
  }
  accept() {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }
  drop() {
    this.readyState = FakeSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }
  say(message: object) {
    const data = JSON.stringify(message);
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

const START = 1_000_000;
const ping = { type: "ping" };
const systemChange = { type: "changed", entity: "system", changes: [] };
const newest = () => FakeSocket.all.at(-1)!;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
let manager: WebSocketManager;

beforeEach(async () => {
  vi.useFakeTimers({ now: START });
  vi.stubGlobal("WebSocket", FakeSocket);
  FakeSocket.all = [];
  manager = new WebSocketManager();
  manager.connect();
  await pass(0);
  newest().accept();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("replaces a silent connection and tells since when it was dead", async () => {
  const connected = vi.fn();
  manager.onConnected(connected);
  await pass(25_000);
  expect(newest().sent).toEqual([ping]);
  newest().say({ type: "pong" });
  await pass(24_999);
  expect(FakeSocket.all).toHaveLength(1);
  await pass(5_002);
  expect(FakeSocket.all).toHaveLength(2);
  newest().accept();
  expect(connected).toHaveBeenCalledExactlyOnceWith({
    reconnected: true,
    disconnectedAt: START + 25_000,
  });
});

it("subscribes again after a drop, once per target still in use", async () => {
  const system = { kind: "system" } as const;
  const hosts = { kind: "host-list" } as const;
  for (const target of [system, system, hosts]) manager.subscribe(target);
  for (const target of [system, hosts]) manager.unsubscribe(target);
  newest().drop();
  await pass(1_000);
  newest().accept();
  expect(FakeSocket.all).toHaveLength(2);
  expect(newest().sent).toEqual([{ type: "subscribe", target: system }]);
});

it("ignores late events of a replaced socket", async () => {
  const changed = vi.fn();
  manager.onChanged(changed);
  const old = newest();
  manager.reconnectNow();
  await pass(0);
  newest().accept();
  old.say(systemChange);
  old.drop();
  expect(changed).not.toHaveBeenCalled();
  expect(manager.getConnectionState()).toBe("connected");
});

it("routes thread-open signals and buffers an included file once", () => {
  const threadOpen = vi.fn();
  const changed = vi.fn();
  manager.onThreadOpen(threadOpen);
  manager.onChanged(changed);
  const signal = {
    type: "thread-open",
    projectId: "proj_1",
    threadId: "thr_1",
    split: "right",
    file: {
      source: "workspace",
      path: "src/index.ts",
      lineNumber: 7,
    },
  };
  newest().say(signal);

  expect(threadOpen).toHaveBeenCalledWith(signal);
  expect(changed).not.toHaveBeenCalled();
  expect(manager.consumePendingOpenFile("thr_1")).toEqual(signal.file);
  expect(manager.consumePendingOpenFile("thr_1")).toBeNull();
});
