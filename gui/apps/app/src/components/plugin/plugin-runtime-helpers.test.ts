import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPluginRemountKey,
  formatPluginError,
  invokePluginCallbackSafely,
} from "./plugin-runtime-helpers";

describe("plugin-runtime-helpers", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("warns without crashing when a slot callback throws synchronously or rejects asynchronously", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(() =>
      invokePluginCallbackSafely({
        pluginId: "demo",
        slotLabel: "threadPanelAction",
        itemId: "sync-boom",
        execute: () => {
          throw new Error("sync failure");
        },
      }),
    ).not.toThrow();

    expect(() =>
      invokePluginCallbackSafely({
        pluginId: "demo",
        slotLabel: "sidebarFooterAction",
        itemId: "async-boom",
        execute: () => Promise.reject(new Error("async failure")),
      }),
    ).not.toThrow();

    await Promise.resolve();
    await Promise.resolve();

    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenNthCalledWith(
      1,
      '[plugin:demo] threadPanelAction "sync-boom" failed: sync failure',
    );
    expect(warn).toHaveBeenNthCalledWith(
      2,
      '[plugin:demo] sidebarFooterAction "async-boom" failed: async failure',
    );
    expect(formatPluginError("plain string")).toBe("plain string");
    expect(
      createPluginRemountKey(
        { pluginId: "demo", id: "item", generation: 3 },
        { prefix: "thread", suffix: ["thr_1"] },
      ),
    ).toBe("thread/demo/item/3/thr_1");
  });
});
