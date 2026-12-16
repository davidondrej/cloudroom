import { expect, it } from "vitest";
import { followModel } from "../src/model-levels.js";

// Real lists (2026-12-14): Claude Code's active catalog with its legacy IDs, and Codex's `model/list`.
const CLAUDE = ["claude-opus-5-5[1m]", "claude-fable-5-2", "claude-fable-5-1", "claude-opus-5[1m]", "claude-opus-4-8[1m]", "claude-sonnet-5", "claude-opus-4-8", "opus"];
const CODEX = ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6.2-astra", "gpt-reserve", "gpt-6.1-sol", "gpt-6-astra", "gpt-5.6-sol"];

it("follows a model family only up, and keeps a pick it doesn't follow (ADR 20261214-222358)", () => {
  // A catalog leaves out models that still run: Opus 5.5 never drops to 4.8, nor Sonnet 5.5 to 5.
  expect(followModel("claude-opus-5-5", CLAUDE, true)).toBe("claude-opus-5-5");
  expect(followModel("claude-sonnet-5-5", CLAUDE, true)).toBe("claude-sonnet-5-5");
  expect(followModel("claude-opus-4-8[1m]", CLAUDE, true)).toBe("claude-opus-5-5[1m]");
  expect(followModel("gpt-6-astra", CODEX, true)).toBe("gpt-6.3-astra");
  expect(followModel("gpt-6-astra", CODEX)).toBe("gpt-6-astra");
  expect(followModel("astra", CODEX)).toBe("gpt-6.3-astra");
  expect(followModel("gpt-reserve", CODEX, true)).toBe("gpt-reserve");
});
