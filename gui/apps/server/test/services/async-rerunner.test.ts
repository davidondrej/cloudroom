import { createDeferredPromise } from "@cloudroom/test-helpers";
import { describe, expect, it } from "vitest";
import { createLifecycleDedupers } from "../../src/lifecycle-dedupers.js";
import {
  createAsyncDeduper,
  createAsyncRerunner,
  runSerialized,
} from "../../src/services/lib/async-deduper.js";

describe("createAsyncRerunner", () => {
  it("starts the first task synchronously", async () => {
    const runner = createAsyncRerunner<string>();
    const calls: string[] = [];

    const completion = runner.run("thread", async () => {
      calls.push("task");
    });

    expect(calls).toEqual(["task"]);
    await completion;
  });

  it("runs a task requested as the completed drain is settling", async () => {
    const runner = createAsyncRerunner<string>();
    const calls: string[] = [];
    const trailing = createDeferredPromise<void>();

    const first = runner.run("thread", async () => {
      calls.push("first");
    });
    queueMicrotask(() => {
      queueMicrotask(() => {
        void runner
          .run("thread", async () => {
            calls.push("trailing");
          })
          .then(trailing.resolve, trailing.reject);
      });
    });

    await Promise.all([first, trailing.promise]);
    expect(calls).toEqual(["first", "trailing"]);
  });

  it("runs the latest task requested while the key is in flight", async () => {
    const runner = createLifecycleDedupers().threadProvisionAdvance;
    const firstStarted = createDeferredPromise<void>();
    const releaseFirst = createDeferredPromise<void>();
    const calls: string[] = [];

    const first = runner.run("thread", async () => {
      calls.push("first");
      firstStarted.resolve();
      await releaseFirst.promise;
    });
    await firstStarted.promise;
    const superseded = runner.run("thread", async () => {
      calls.push("superseded");
    });
    const latest = runner.run("thread", async () => {
      calls.push("latest");
    });

    expect(calls).toEqual(["first"]);
    releaseFirst.resolve();
    await Promise.all([first, superseded, latest]);
    expect(calls).toEqual(["first", "latest"]);
  });

  it("runs a pending task after the in-flight task rejects", async () => {
    const runner = createAsyncRerunner<string>();
    const firstStarted = createDeferredPromise<void>();
    const releaseFirst = createDeferredPromise<void>();
    const calls: string[] = [];

    const first = runner.run("thread", async () => {
      calls.push("first");
      firstStarted.resolve();
      await releaseFirst.promise;
      throw new Error("first failed");
    });
    await firstStarted.promise;
    const pending = runner.run("thread", async () => {
      calls.push("pending");
    });
    releaseFirst.resolve();

    await Promise.all([
      expect(first).rejects.toThrow("first failed"),
      expect(pending).rejects.toThrow("first failed"),
    ]);
    expect(calls).toEqual(["first", "pending"]);
  });
});

describe("runSerialized", () => {
  it("never overlaps two same-tick calls on the same key", async () => {
    const locks = new Map<string, Promise<unknown>>();
    const firstStarted = createDeferredPromise<void>();
    const releaseFirst = createDeferredPromise<void>();
    const events: string[] = [];

    const first = runSerialized(locks, "host", async () => {
      events.push("first:start");
      firstStarted.resolve();
      await releaseFirst.promise;
      events.push("first:end");
      return 1;
    });
    const second = runSerialized(locks, "host", async () => {
      events.push("second:start");
      events.push("second:end");
      return 2;
    });

    await firstStarted.promise;
    expect(events).toEqual(["first:start"]);

    releaseFirst.resolve();
    await expect(Promise.all([first, second])).resolves.toEqual([1, 2]);
    expect(events).toEqual([
      "first:start",
      "first:end",
      "second:start",
      "second:end",
    ]);
  });

  it("runs the next operation after a rejected operation", async () => {
    const locks = new Map<string, Promise<unknown>>();

    const first = runSerialized(locks, "host", async () => {
      throw new Error("boom");
    });
    const second = runSerialized(locks, "host", async () => "recovered");

    await expect(first).rejects.toThrow("boom");
    await expect(second).resolves.toBe("recovered");
  });

  it("removes the map entry only once the tail settles", async () => {
    const locks = new Map<string, Promise<unknown>>();
    const releaseFirst = createDeferredPromise<void>();
    const releaseSecond = createDeferredPromise<void>();

    const first = runSerialized(locks, "host", () => releaseFirst.promise);
    const second = runSerialized(locks, "host", () => releaseSecond.promise);
    expect(locks.has("host")).toBe(true);

    releaseFirst.resolve();
    await first;
    expect(locks.has("host")).toBe(true);

    releaseSecond.resolve();
    await second;
    expect(locks.has("host")).toBe(false);
  });

  it("works with a WeakMap lock store", async () => {
    const locks = new WeakMap<object, Promise<unknown>>();
    const key = {};
    const order: string[] = [];
    const releaseFirst = createDeferredPromise<void>();

    const first = runSerialized(locks, key, async () => {
      order.push("first");
      await releaseFirst.promise;
    });
    const second = runSerialized(locks, key, async () => {
      order.push("second");
    });

    releaseFirst.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
    expect(locks.has(key)).toBe(false);
  });
});

describe("createAsyncDeduper", () => {
  it("shares one in-flight promise and starts fresh after settlement", async () => {
    const deduper = createAsyncDeduper<string, string>();
    const release = createDeferredPromise<string>();
    let calls = 0;

    const first = deduper.run("k", () => {
      calls += 1;
      return release.promise;
    });
    const second = deduper.run("k", async () => {
      calls += 1;
      return "should-not-run";
    });

    expect(second).toBe(first);
    expect(calls).toBe(1);

    release.resolve("first-result");
    await expect(Promise.all([first, second])).resolves.toEqual([
      "first-result",
      "first-result",
    ]);

    const third = await deduper.run("k", async () => {
      calls += 1;
      return "next-result";
    });
    expect(third).toBe("next-result");
    expect(calls).toBe(2);
  });
});
