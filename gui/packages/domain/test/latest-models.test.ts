import { expect, it } from "vitest";
import { followModel, versionsOf } from "../src/latest-models.js";
import follow from "./follow-model.json" with { type: "json" };

const list = ["anthropic/claude-opus-5.5", "claude-opus-5-10", "anthropic/claude-opus-5.6-fast", "anthropic/claude-opus-5.6", "openai/gpt-6-astra", "openai/gpt-6.3-astra", "google/gemini-4-hydrogen", "google/gemini-helium", "zai/glm-5.3-flash", "zai/glm-5.4"].map((id) => ({ id }));

it.each([
  ["claude-opus-5-5[1m]", ["claude-opus-5-10", "anthropic/claude-opus-5.6", "anthropic/claude-opus-5.5"]],
  ["claude-opus-*", ["claude-opus-5-10", "anthropic/claude-opus-5.6", "anthropic/claude-opus-5.5"]],
  ["cloudroom/gpt-6.2-astra", ["openai/gpt-6.3-astra", "openai/gpt-6-astra"]],
  ["gemini-4-hydrogen", ["google/gemini-helium", "google/gemini-4-hydrogen"]],
  ["glm-5.4", ["zai/glm-5.4"]],
  ["claude-fable-5.2", []],
])("lists the versions of %s, newest first", (id, versions) => {
  expect(versionsOf(id, list).map((model) => model.id)).toEqual(versions);
});

it.each(follow.cases)("on %s's list, %s runs as %s", (name, model, runs) => {
  expect(followModel(model!, follow.lists[name as keyof typeof follow.lists], true)).toBe(runs);
});

it("moves our own models up, and never to another provider's copy", () => {
  expect(followModel("cloudroom/glm-5.3", ["zai/glm-5.5", "cloudroom/glm-5.4"], true)).toBe("cloudroom/glm-5.4");
});
