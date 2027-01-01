import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudError, patient, temporary } from "./cloud-api";

describe("temporary", () => {
  it("matches temporary sandbox refusals and rejects other errors", () => {
    expect(temporary(new CloudError("busy", 409, "sandbox_busy"))).toBe(true);
    expect(temporary(new CloudError("claim", 409, "sandbox_claim_busy"))).toBe(true);
    expect(temporary(new CloudError("soon", 503, "retry_soon"))).toBe(true);
    expect(temporary(new CloudError("soon", 409, "retry_soon"))).toBe(true);
    for (const code of [
      "sandbox_restoring",
      "sandbox_restarting",
      "sandbox_repairing",
      "sandbox_full",
      "sandbox_outage",
    ]) {
      expect(temporary(new CloudError("wait", 429, code))).toBe(true);
    }

    expect(temporary(new CloudError("held", 409, "send_held"))).toBe(false);
    expect(temporary(new CloudError("rate", 429, "rate_limited"))).toBe(false);
    expect(temporary(new CloudError("missing", 404, null))).toBe(false);
    expect(temporary(new CloudError("down", 503, null))).toBe(false);
    expect(temporary(new Error("boom"))).toBe(false);
  });
});

describe("patient", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries temporary refusals, notifies waiting once, and resolves when a retry succeeds", async () => {
    vi.useFakeTimers();
    const busy = new CloudError("This sandbox is busy.", 409, "sandbox_busy");
    const waiting = vi.fn();
    let calls = 0;
    const result = patient(
      async () => {
        calls += 1;
        if (calls < 3) throw busy;
        return "sent";
      },
      { waiting },
    );

    await vi.advanceTimersByTimeAsync(3_000);
    expect(calls).toBe(2);
    expect(waiting).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4_500);
    await expect(result).resolves.toBe("sent");
    expect(calls).toBe(3);
    expect(waiting).toHaveBeenCalledTimes(1);
  });

  it("does not retry non-temporary errors", async () => {
    const fatal = new CloudError("Thread not found.", 404, null);
    const waiting = vi.fn();
    const run = vi.fn(async () => {
      throw fatal;
    });

    await expect(patient(run, { waiting })).rejects.toBe(fatal);
    expect(run).toHaveBeenCalledTimes(1);
    expect(waiting).not.toHaveBeenCalled();
  });

  it("stops retrying once the next delay would exceed 30s", async () => {
    vi.useFakeTimers();
    const busy = new CloudError("This sandbox is busy.", 409, "sandbox_busy");
    const run = vi.fn(async () => {
      throw busy;
    });

    const settled = patient(run).catch((error: unknown) => error);
    // Delays: 3000 + 4500 + 6750 + 10000 = 24250ms; next 10000ms would exceed 30000ms.
    await vi.advanceTimersByTimeAsync(24_250);
    expect(await settled).toBe(busy);
    expect(run).toHaveBeenCalledTimes(5);
  });

  it("wakes immediately and rethrows the last refusal when aborted during a wait", async () => {
    vi.useFakeTimers();
    const busy = new CloudError("This sandbox is busy.", 409, "sandbox_busy");
    const controller = new AbortController();
    const run = vi.fn(async () => {
      throw busy;
    });

    const settled = patient(run, { signal: controller.signal }).catch(
      (error: unknown) => error,
    );
    await Promise.resolve();
    expect(run).toHaveBeenCalledTimes(1);

    controller.abort();
    expect(await settled).toBe(busy);
    expect(run).toHaveBeenCalledTimes(1);
  });
});
