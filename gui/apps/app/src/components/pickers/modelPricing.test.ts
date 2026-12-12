import { describe, expect, it } from "vitest";
import { formatInlinePrice, typicalTurnEstimate } from "./modelPricing";

describe("formatInlinePrice", () => {
  it("formats input/output credits per 1M tokens compactly", () => {
    expect(formatInlinePrice({ input: 222, output: 833 })).toBe(
      "222/833 cr/1M",
    );
    expect(formatInlinePrice({ input: 5550, output: 14800 })).toBe(
      "5,550/14,800 cr/1M",
    );
  });

  it("rounds fractional prices", () => {
    expect(formatInlinePrice({ input: 12.4, output: 999.6 })).toBe(
      "12/1,000 cr/1M",
    );
  });
});

describe("typicalTurnEstimate", () => {
  it("scales with the model price", () => {
    const cheap = typicalTurnEstimate({ input: 222, output: 833 });
    const pricy = typicalTurnEstimate({ input: 5550, output: 14800 });
    expect(cheap.credits).toMatch(/^~\d/);
    expect(pricy.credits).toMatch(/^~\d/);
    expect(cheap.cost).not.toBe(pricy.cost);
  });
});
