// @vitest-environment jsdom
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { talkBarPageUrl } from "../src/talk-bar-page.js";
import {
  TALK_BAR_VIEW_CHANNEL,
  TALK_BAR_STATE_CHANNEL,
  TALK_BAR_ACTION_CHANNEL,
} from "../src/talk-bar-ipc.js";

const send = vi.fn();
const ipc = new EventEmitter();
vi.mock("electron", () => ({ ipcRenderer: { on: ipc.on.bind(ipc), send } }));

it("waits for a fresh Enter after a send fails and the destination changes", async () => {
  const page = decodeURIComponent(talkBarPageUrl(false).split(",")[1]!);
  document.body.innerHTML = new DOMParser().parseFromString(
    page,
    "text/html",
  ).body.innerHTML;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  try {
    await import("../src/talk-bar-preload.js");
    window.dispatchEvent(new Event("DOMContentLoaded"));
    const enter = () =>
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    const update = (step: string, note: string | null = null) =>
      ipc.emit(
        TALK_BAR_STATE_CHANNEL,
        {},
        {
          id: 1,
          step,
          note,
          target: { kind: "thread", place: null, project: null },
          insert: { key: 1, text: "Hello" },
        },
      );
    ipc.emit(TALK_BAR_VIEW_CHANNEL, {}, { type: "show", id: 1, note: null });
    update("waiting");
    enter();
    expect(send).toHaveBeenCalledWith(TALK_BAR_ACTION_CHANNEL, {
      type: "send",
      id: 1,
      text: "Hello",
    });
    update("sending");
    enter();
    update(
      "waiting",
      "The project or machine changed. Send again to use this one",
    );
    expect(send).toHaveBeenCalledTimes(1);
    enter();
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});
