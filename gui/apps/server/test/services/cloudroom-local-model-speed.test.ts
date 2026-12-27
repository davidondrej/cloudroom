import { describe, expect, it } from "vitest";
import {
  downloadSpeed,
  recordDownloadSample,
  type DownloadSample,
} from "../../src/services/cloudroom/local-models.js";

const MB = 1e6;

/** One sample per second at a steady speed, from `start` bytes. */
function steady(seconds: number, bytesPerSecond: number, total: number, start = 0): DownloadSample[] {
  const samples: DownloadSample[] = [];
  for (let second = 0; second <= seconds; second += 1) {
    recordDownloadSample(samples, { at: second * 1_000, done: start + second * bytesPerSecond, total });
  }
  return samples;
}

describe("local model download speed", () => {
  it("reports the speed and the time left", () => {
    const samples = steady(20, 100 * MB, 2_700 * MB);

    expect(downloadSpeed(samples, 20_000)).toEqual({ bytesPerSecond: 100 * MB, secondsLeft: 7 });
    // Only the last few seconds are kept.
    expect(samples.length).toBeLessThan(10);
  });

  it("follows a speed change within a few seconds", () => {
    const samples = steady(10, 100 * MB, 10_000 * MB);
    for (let second = 11; second <= 20; second += 1) {
      recordDownloadSample(samples, {
        at: second * 1_000,
        done: 1_000 * MB + (second - 10) * 10 * MB,
        total: 10_000 * MB,
      });
    }

    expect(downloadSpeed(samples, 20_000).bytesPerSecond).toBe(10 * MB);
  });

  it("says nothing in the first second", () => {
    const samples = steady(0, 100 * MB, 2_700 * MB);

    expect(downloadSpeed(samples, 500)).toEqual({ bytesPerSecond: null, secondsLeft: null });
    expect(downloadSpeed([], 5_000)).toEqual({ bytesPerSecond: null, secondsLeft: null });
  });

  it("shows no speed during a stall, and the real speed once it resumes", () => {
    const total = 2_700 * MB;
    const samples = steady(10, 100 * MB, total);

    expect(downloadSpeed(samples, 15_000)).toEqual({ bytesPerSecond: null, secondsLeft: null });

    recordDownloadSample(samples, { at: 60_000, done: 1_000 * MB, total });
    recordDownloadSample(samples, { at: 61_000, done: 1_100 * MB, total });
    expect(downloadSpeed(samples, 61_000).bytesPerSecond).toBe(100 * MB);
  });

  it("starts over when the next file begins", () => {
    const samples = steady(10, 100 * MB, 2_700 * MB);
    recordDownloadSample(samples, { at: 10_500, done: 0, total: 500 });

    expect(samples).toEqual([{ at: 10_500, done: 0, total: 500 }]);
    expect(downloadSpeed(samples, 10_600).bytesPerSecond).toBeNull();
  });
});
