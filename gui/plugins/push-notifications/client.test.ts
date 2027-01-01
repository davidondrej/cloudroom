// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clientChannel, createClientDelivery } from "./client.js";

class TestNotification {
  static permission: NotificationPermission = "granted";
  static instances: TestNotification[] = [];
  onclick: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn();
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    TestNotification.instances.push(this);
  }
}
const message = {
  id: "event-1",
  title: "Finished",
  body: "Ready",
  threadId: "thread-1",
  channels: ["web"],
};

beforeEach(() => {
  TestNotification.permission = "granted";
  TestNotification.instances = [];
  localStorage.clear();
  vi.stubGlobal("Notification", TestNotification);
  vi.stubGlobal("isSecureContext", true);
  vi.spyOn(window, "focus").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("client system notifications", () => {
  it.each([
    { platform: "macos", icon: undefined },
    { platform: "linux", icon: "http://localhost:3000/icon-192.png?v=room" },
    { platform: "web", icon: "http://localhost:3000/icon-192.png?v=room" },
  ])(
    "uses the appropriate notification icon on $platform",
    async ({ platform, icon }) => {
      if (platform !== "web") vi.stubGlobal("roomDesktop", { platform });
      const delivery = createClientDelivery(vi.fn());
      await delivery.deliver(
        { ...message, channels: [platform === "web" ? "web" : "desktop"] },
        true,
      );
      expect(TestNotification.instances).toHaveLength(1);
      expect(TestNotification.instances[0]?.options.icon).toBe(icon);
      delivery.dispose();
    },
  );

  it("uses the service worker only when the browser rejects page notifications", async () => {
    const showNotification = vi.fn(async () => {});
    const pushManager = { getSubscription: vi.fn().mockResolvedValue({}) };
    vi.stubGlobal("navigator", {
      locks: { request: (_: string, run: () => Promise<void>) => run() },
      serviceWorker: {
        getRegistration: async () => ({ showNotification, pushManager }),
      },
    });
    const delivery = createClientDelivery(vi.fn());
    await delivery.deliver({ ...message, id: "test", threadId: null }, true);
    expect(TestNotification.instances).toHaveLength(1);
    expect(showNotification).not.toHaveBeenCalled();

    vi.stubGlobal(
      "Notification",
      class {
        static permission = "granted";
        constructor() {
          throw new TypeError("Illegal constructor");
        }
      },
    );
    await delivery.deliver(message, true);
    await delivery.deliver(message, true);
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification).toHaveBeenCalledWith("Finished", {
      body: "Ready",
      icon: "http://localhost:3000/icon-192.png?v=room",
      tag: "room-thread-1",
      data: { thread: "thread-1" },
    });
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const background = { ...message, id: "background" };
    await delivery.deliver(background, true);
    expect(showNotification).toHaveBeenCalledTimes(1);
    pushManager.getSubscription.mockResolvedValueOnce(null);
    await delivery.deliver(background, true);
    expect(showNotification).toHaveBeenCalledTimes(2);

    const test = { ...message, id: "retry", threadId: null };
    showNotification.mockRejectedValueOnce(new Error("Worker stopped"));
    await expect(delivery.deliver(test, true)).rejects.toThrow(
      "Worker stopped",
    );
    await delivery.deliver(test, true);
    expect(showNotification).toHaveBeenCalledTimes(4);
    delivery.dispose();
  });

  it("deduplicates windows, navigates on click, and cleans up on disposal", async () => {
    const navigate = vi.fn();
    const first = createClientDelivery(navigate);
    const second = createClientDelivery(navigate);
    await first.deliver(message, true);
    await second.deliver(message, true);
    expect(TestNotification.instances).toHaveLength(1);
    const notification = TestNotification.instances[0]!;
    expect(notification.options.body).toBe("Ready");
    expect(notification.options.tag).toBe("room-thread-1");
    expect(localStorage.getItem("room.push-notifications.seen.web")).toBe(
      JSON.stringify(["event-1"]),
    );
    notification.onclick?.();
    expect(window.focus).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith("thread-1");
    await first.deliver({ ...message, id: "event-2" }, true);
    window.dispatchEvent(new PageTransitionEvent("pagehide"));
    expect(TestNotification.instances[1]?.close).not.toHaveBeenCalled();
    first.dispose();
    expect(TestNotification.instances[1]?.close).toHaveBeenCalled();
    await first.deliver({ ...message, id: "event-3" }, true);
    expect(TestNotification.instances).toHaveLength(2);
    second.dispose();
  });

  it.each([
    { platform: "linux", tag: undefined, replaced: 1 },
    { platform: "windows", tag: "room-thread-1", replaced: 0 },
  ])(
    "replaces a thread's desktop notification itself only off Windows ($platform, #4036)",
    async ({ platform, tag, replaced }) => {
      vi.stubGlobal("roomDesktop", { platform });
      const delivery = createClientDelivery(vi.fn());
      const desktop = { ...message, channels: ["desktop"] };
      await delivery.deliver(desktop, true);
      await delivery.deliver({ ...desktop, id: "event-2" }, true);
      const [first, second] = TestNotification.instances;
      expect(first?.close).toHaveBeenCalledTimes(replaced);
      expect(second?.options.tag).toBe(tag);
      delivery.dispose();
    },
  );

  it("keeps the newest desktop notification tracked and closes the rest only on a real pagehide (#4036)", async () => {
    vi.stubGlobal("roomDesktop", { platform: "linux" });
    const delivery = createClientDelivery(vi.fn());
    const desktop = { ...message, channels: ["desktop"] };
    await delivery.deliver(desktop, true);
    await delivery.deliver({ ...desktop, id: "event-2" }, true);
    await delivery.deliver(
      { ...desktop, id: "event-3", threadId: "t-2" },
      true,
    );
    const [first, second, failed] = TestNotification.instances;
    first?.onclose?.(); // The replaced one's late close keeps the new one tracked.
    failed?.onerror?.();
    const pagehide = (persisted: boolean) =>
      window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted }));
    pagehide(true);
    expect(second?.close).not.toHaveBeenCalled();
    pagehide(false);
    expect(second?.close).toHaveBeenCalledTimes(1);
    expect(failed?.close).not.toHaveBeenCalled();
    delivery.dispose();
    expect(second?.close).toHaveBeenCalledTimes(1);
  });

  it("respects channel, permission, disabled state, and malformed input", async () => {
    const delivery = createClientDelivery(vi.fn());
    await delivery.deliver(message, false);
    await delivery.deliver({ ...message, channels: ["desktop"] }, true);
    await delivery.deliver({ ...message, threadId: 3 }, true);
    TestNotification.permission = "denied";
    await delivery.deliver(message, true);
    expect(TestNotification.instances).toHaveLength(0);
    vi.stubGlobal("roomDesktop", {});
    TestNotification.permission = "granted";
    await delivery.deliver(message, true);
    await delivery.deliver({ ...message, channels: ["desktop"] }, true);
    expect(TestNotification.instances).toHaveLength(1);
    delivery.dispose();
  });

  it.each([
    { platform: "windows", native: 1, fails: false },
    { platform: "windows", native: 1, fails: true },
    { platform: "macos", native: 0, fails: false },
    { platform: "linux", native: 0, fails: false },
  ])(
    "foregrounds natively on click only on $platform (fails: $fails)",
    async ({ platform, native, fails }) => {
      const focusWindow = vi.fn(() => {
        if (fails) throw new Error("bridge gone");
      });
      vi.stubGlobal("roomDesktop", { platform, focusWindow });
      const navigate = vi.fn();
      const delivery = createClientDelivery(navigate);
      await delivery.deliver({ ...message, channels: ["desktop"] }, true);
      TestNotification.instances[0]?.onclick?.();
      expect(focusWindow).toHaveBeenCalledTimes(native);
      expect(window.focus).toHaveBeenCalled();
      expect(navigate).toHaveBeenCalledWith("thread-1");
      expect(TestNotification.instances[0]?.close).toHaveBeenCalled();
      delivery.dispose();
    },
  );

  it("still delivers and deduplicates locally when browser storage is unavailable", async () => {
    const delivery = createClientDelivery(vi.fn());
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("Unavailable");
    });
    await delivery.deliver(message, true);
    await delivery.deliver(message, true);
    expect(TestNotification.instances).toHaveLength(1);
    delivery.dispose();
  });

  it("handles undefined desktop bridge, async focus rejection, and Web Locks edge cases", async () => {
    vi.stubGlobal("roomDesktop", undefined);
    expect(clientChannel()).toBe("web");

    const focusWindow = vi.fn(() => Promise.reject(new Error("ipc failed")));
    vi.stubGlobal("roomDesktop", { platform: "windows", focusWindow });
    const navigate = vi.fn();
    const delivery = createClientDelivery(navigate);

    const request = vi.fn(async (_name: string, cb: () => void) => {
      await Promise.resolve();
      cb();
    });
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: { request },
    });
    try {
      await delivery.deliver({ ...message, channels: ["desktop"] }, true);
      expect(request).toHaveBeenCalledWith(
        "room-notifications-desktop",
        expect.any(Function),
      );
      expect(TestNotification.instances).toHaveLength(1);
      TestNotification.instances[0]?.onclick?.();
      await Promise.resolve();
      expect(focusWindow).toHaveBeenCalledTimes(1);
      expect(navigate).toHaveBeenCalledWith("thread-1");

      // Falls back to delivering if Web Locks itself rejects before invoking the callback.
      request.mockRejectedValueOnce(new Error("SecurityError"));
      await delivery.deliver(
        { ...message, id: "event-2", channels: ["desktop"] },
        true,
      );
      expect(TestNotification.instances).toHaveLength(2);

      // Skips delivery if disposed while waiting on the lock.
      let releaseLock!: () => void;
      request.mockImplementationOnce(async (_name: string, cb: () => void) => {
        await new Promise<void>((resolve) => {
          releaseLock = resolve;
        });
        cb();
      });
      const pending = delivery.deliver(
        { ...message, id: "event-3", channels: ["desktop"] },
        true,
      );
      delivery.dispose();
      releaseLock();
      await pending;
      expect(TestNotification.instances).toHaveLength(2);
    } finally {
      Reflect.deleteProperty(navigator, "locks");
    }
  });
});
