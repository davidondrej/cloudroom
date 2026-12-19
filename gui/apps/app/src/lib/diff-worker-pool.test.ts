import { describe, expect, it } from "vitest";
import { computeDiffWorkerPoolSize } from "./diff-worker-pool";

describe("computeDiffWorkerPoolSize", () => {
  it("caps a touch device at one worker however many cores it reports", () => {
    expect(
      computeDiffWorkerPoolSize({
        hardwareConcurrency: 8,
        coarsePointer: true,
        deviceMemory: undefined,
      }),
    ).toBe(1);
  });

  it("caps a low-memory device at one worker", () => {
    expect(
      computeDiffWorkerPoolSize({
        hardwareConcurrency: 8,
        coarsePointer: false,
        deviceMemory: 4,
      }),
    ).toBe(1);
    expect(
      computeDiffWorkerPoolSize({
        hardwareConcurrency: 8,
        coarsePointer: false,
        deviceMemory: 8,
      }),
    ).toBe(2);
  });

  it("caps a desktop at two workers", () => {
    expect(
      computeDiffWorkerPoolSize({
        hardwareConcurrency: 16,
        coarsePointer: false,
        deviceMemory: undefined,
      }),
    ).toBe(2);
    expect(
      computeDiffWorkerPoolSize({
        hardwareConcurrency: 4,
        coarsePointer: false,
        deviceMemory: undefined,
      }),
    ).toBe(2);
  });

  it("uses one worker on dual-core or unknown hardware", () => {
    expect(
      computeDiffWorkerPoolSize({
        hardwareConcurrency: 2,
        coarsePointer: false,
        deviceMemory: undefined,
      }),
    ).toBe(1);
    expect(
      computeDiffWorkerPoolSize({
        hardwareConcurrency: undefined,
        coarsePointer: true,
        deviceMemory: undefined,
      }),
    ).toBe(1);
  });
});
