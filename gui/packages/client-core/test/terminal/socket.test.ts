import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TerminalWebSocketTransport } from "../../src/terminal/socket.js";

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  bufferedAmount = 0;
  sent: { type: string; dataBase64?: string }[] = [];
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (event: { data: string }) => void;

  constructor(readonly url: URL) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code = 1000) {
    if (code !== 1000 && code < 3000) throw new Error("Browsers refuse it");
    this.readyState = 3;
    this.onclose?.();
  }
  accept() {
    this.readyState = 1;
    this.onopen?.();
  }
  say(message: object) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  output(seq: number) {
    this.say({ type: "output", chunk: { seq, dataBase64: "eA==" } });
  }
  typed() {
    return this.sent.flatMap(({ dataBase64 }) => dataBase64 ?? []);
  }
}

const newest = () => FakeSocket.all.at(-1)!;
const on = {
  onConnectionState: vi.fn(),
  onInputOverflow: vi.fn(),
  onMessage: vi.fn(),
  onSequenceGap: vi.fn(),
};
let terminal: TerminalWebSocketTransport;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.stubGlobal("WebSocket", FakeSocket);
  FakeSocket.all = [];
  terminal = new TerminalWebSocketTransport({ url: "ws://server/t", ...on });
  terminal.start();
});

afterEach(() => {
  terminal.dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("keeps typing in order while connecting, backed up and reconnecting", () => {
  terminal.sendInput("YQ==");
  terminal.sendInput("Yg==");
  newest().accept();
  expect(newest().typed()).toEqual(["YQ==", "Yg=="]);

  newest().bufferedAmount = 2 * 1024 * 1024;
  terminal.sendInput("Yw==");
  newest().bufferedAmount = 0;
  terminal.sendInput("ZA==");
  expect(newest().typed()).toHaveLength(2);
  vi.advanceTimersByTime(10);
  expect(newest().typed().slice(2)).toEqual(["Yw==", "ZA=="]);

  vi.spyOn(newest(), "send").mockImplementation(() => {
    throw new Error("broken");
  });
  terminal.sendInput("ZQ==");
  terminal.sendInput("Zg==");
  vi.advanceTimersByTime(100);
  newest().accept();
  expect(newest().typed()).toEqual(["ZQ==", "Zg=="]);
});

it("refuses input it can't keep, and says so", () => {
  expect(terminal.sendInput("AAAA".repeat(349_525))).toBe(true);
  expect(terminal.sendInput("AAAA")).toBe(false);
  expect(on.onInputOverflow).toHaveBeenCalledExactlyOnceWith(1024 * 1024);
});

it("skips replayed output, reports a gap, and asks for the rest", () => {
  newest().accept();
  for (const seq of [0, 1, 1, 4]) newest().output(seq);
  const shown = on.onMessage.mock.calls.map(([message]) => message.chunk.seq);
  expect(shown).toEqual([0, 1, 4]);
  expect(on.onSequenceGap).toHaveBeenCalledExactlyOnceWith(2, 4);
  newest().close();
  vi.advanceTimersByTime(100);
  expect(newest().url.search).toBe("?sinceSeq=5");
});

it("stays closed once the terminal has ended", () => {
  newest().accept();
  newest().say({ type: "error", code: "terminal_exited", message: "Gone" });
  newest().close();
  vi.runAllTimers();
  expect(FakeSocket.all).toHaveLength(1);
  expect(on.onConnectionState).toHaveBeenLastCalledWith("closed");
});

it("replaces a connection that stops answering", () => {
  newest().accept();
  vi.advanceTimersByTime(60_000);
  expect(on.onConnectionState).toHaveBeenLastCalledWith("reconnecting");
  vi.advanceTimersByTime(100);
  expect(FakeSocket.all).toHaveLength(2);
});
