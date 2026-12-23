import { describe, expect, it } from "vitest";
import { defaultExperiments, experimentsSchema } from "../src/settings.js";

describe("experimentsSchema", () => {
  it("accepts the default experiment values", () => {
    expect(experimentsSchema.parse(defaultExperiments)).toEqual(
      defaultExperiments,
    );
  });
});
