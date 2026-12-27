import { expect, it } from "vitest";
import { pickDefaultAgent, type Listed } from "./models.js";

it("ignores local Pi models when ranking eligible Director models", () => {
  const model = (id: string, localOnly = false): Listed => ({
    id, model: id, displayName: id, localOnly, defaultReasoningEffort: "high", supportedReasoningEfforts: [],
  });
  const catalogs = new Map([
    ["codex", [model("gpt-6.3-astra")]],
    ["pi", [model("custom/gpt-6.4-astra", true), model("custom/sonnet-5.5")]],
  ]);
  expect(pickDefaultAgent(["codex", "pi"], catalogs)?.model).toBe("gpt-6.3-astra");
});
