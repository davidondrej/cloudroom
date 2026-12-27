import { expect, it } from "vitest";
import { versionsOf } from "../src/latest-models.js";

const list = ["anthropic/claude-opus-5.5", "claude-opus-5-10", "anthropic/claude-opus-5.6-fast", "anthropic/claude-opus-5.6", "openai/gpt-6-astra", "openai/gpt-6.3-astra", "google/gemini-4-hydrogen", "google/gemini-helium", "zai/glm-5.3-flash", "zai/glm-5.4"].map((id) => ({ id }));

it.each([
  ["claude-opus-5-5", ["claude-opus-5-10", "anthropic/claude-opus-5.6", "anthropic/claude-opus-5.5"]],
  ["cloudroom/gpt-6.2-astra", ["openai/gpt-6.3-astra", "openai/gpt-6-astra"]],
  ["gemini-4-hydrogen", ["google/gemini-helium", "google/gemini-4-hydrogen"]],
  ["glm-5.4", ["zai/glm-5.4"]],
  ["claude-fable-5.2", []],
])("lists the versions of %s, newest first", (id, versions) => {
  expect(versionsOf(id, list).map((model) => model.id)).toEqual(versions);
});
