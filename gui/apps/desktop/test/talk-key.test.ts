import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { createTalkKey } from "../src/talk-key.js";

vi.mock("electron", () => ({ globalShortcut: {} }));
vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

afterEach(() => vi.useRealTimers());

it("keeps the recording without sending if the key helper stops during a hold", () => {
  vi.useFakeTimers();
  const helper = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stdin: new PassThrough(),
    kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(
    helper as unknown as ReturnType<typeof spawn>,
  );
  const events = {
    start: vi.fn(),
    send: vi.fn(),
    cancel: vi.fn(),
    leave: vi.fn(),
    switchTarget: vi.fn(),
    isOpen: () => events.start.mock.calls.length > 0,
    helperPath: () => "helper",
    log: vi.fn(),
  };
  const key = createTalkKey(events);
  key.set({
    key: "MetaRight",
    mod: false,
    meta: false,
    control: false,
    alt: false,
    shift: false,
  });
  helper.stdout.write("ready\ndown\n");
  vi.advanceTimersByTime(1500);
  expect(events.start).toHaveBeenCalledWith(false);
  helper.emit("close", 1);
  expect(events.send).not.toHaveBeenCalled();
  expect(events.cancel).not.toHaveBeenCalled();
  expect(events.leave).toHaveBeenCalledOnce();
  key.set(null);
});
