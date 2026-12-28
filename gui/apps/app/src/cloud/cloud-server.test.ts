// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudError, cloudApi } from "./cloud-api";
import { installCloudServer } from "./cloud-server";

vi.mock("@/lib/net/socket", () => ({
  wsManager: {
    getConnectionState: () => "disconnected",
    runWithoutSocket: vi.fn(),
  },
}));

vi.mock("./cloud-mode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./cloud-mode")>();
  return {
    ...actual,
    macOnline: vi.fn(async () => false),
    markMacOff: vi.fn(),
  };
});

describe("CloudServer send/stop coordination", () => {
  const originalFetch = window.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(cloudApi, "subscribeEvents").mockReturnValue(() => undefined);
    vi.spyOn(cloudApi, "threads").mockResolvedValue([
      {
        thread_id: "thr_cloud1",
        title: "Cloud thread",
        project_id: "proj_1",
        project_name: "Project",
        state: "asleep",
        created_at: "2026-12-28T00:00:00Z",
        woke_at: null,
      },
    ]);
    vi.spyOn(cloudApi, "history").mockResolvedValue({
      records: [],
      awake: true,
      truncated: false,
    });
    vi.spyOn(cloudApi, "listen").mockReturnValue(() => undefined);
    // Network fallback for saved config / non-cloud reads.
    window.fetch = vi.fn(
      async () => new Response(JSON.stringify({}), { status: 404 }),
    ) as never;
    installCloudServer();
  });

  afterEach(() => {
    window.fetch = originalFetch;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("stops the agent again when Stop arrives during an in-flight retry that finishes waking the sandbox", async () => {
    const retryReady = Promise.withResolvers<void>();
    const retryFinished = Promise.withResolvers<void>();
    const sendSpy = vi
      .spyOn(cloudApi, "send")
      .mockRejectedValueOnce(new CloudError("This sandbox is busy.", 409, "sandbox_busy"))
      .mockImplementationOnce(async () => {
        retryReady.resolve();
        await retryFinished.promise;
      });
    const stopSpy = vi.spyOn(cloudApi, "stop").mockResolvedValue(undefined);

    const sendResponse = window.fetch(
      `${window.location.origin}/api/v1/threads/thr_cloud1/send`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req_1",
          input: [{ type: "text", text: "Wake and run" }],
        }),
      },
    );

    // Advance past the 3s backoff so retry attempt #2 is in flight.
    await vi.advanceTimersByTimeAsync(3_000);
    await retryReady.promise;
    expect(sendSpy).toHaveBeenCalledTimes(2);

    // User clicks Stop while retry attempt #2 is in flight (server sees asleep sandbox -> no-op).
    const stopRes = await window.fetch(
      `${window.location.origin}/api/v1/threads/thr_cloud1/stop`,
      {
        method: "POST",
      },
    );
    expect(stopRes.ok).toBe(true);
    expect(stopSpy).toHaveBeenCalledTimes(1);

    // Retry attempt #2 finishes waking the sandbox and returns 200.
    retryFinished.resolve();
    const res = await sendResponse;
    expect(res.ok).toBe(true);

    // CloudThread must issue a follow-up stop before resolving so the agent cannot keep running.
    expect(stopSpy).toHaveBeenCalledTimes(2);
  });

  it("ends a sleeping retry wait immediately on Stop without sending again", async () => {
    const busy = new CloudError("This sandbox is busy.", 409, "sandbox_busy");
    const firstAttempt = Promise.withResolvers<void>();
    const sendSpy = vi.spyOn(cloudApi, "send").mockImplementationOnce(async () => {
      firstAttempt.resolve();
      throw busy;
    });
    vi.spyOn(cloudApi, "stop").mockResolvedValue(undefined);

    const sendResponse = window.fetch(
      `${window.location.origin}/api/v1/threads/thr_cloud1/send`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestId: "req_2",
          input: [{ type: "text", text: "Wait for wake" }],
        }),
      },
    );

    await firstAttempt.promise;
    await Promise.resolve();
    await Promise.resolve();

    // Stop while sleeping in the 3s retry delay.
    await window.fetch(`${window.location.origin}/api/v1/threads/thr_cloud1/stop`, {
      method: "POST",
    });

    // Send settles immediately without advancing the 3s timer and without a second send attempt.
    const res = await sendResponse;
    expect(res.ok).toBe(false);
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });
});
