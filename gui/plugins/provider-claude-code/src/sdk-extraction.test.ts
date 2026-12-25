import { describe, expect, it } from "vitest";
import {
  extractClaudeContextWindowUsage,
  resolveClaudeModelContextWindowHint,
} from "./sdk-extraction.js";

describe("resolveClaudeModelContextWindowHint", () => {
  it.each([
    "claude-fable-5",
    "claude-fable-5-1",
    "claude-fable-5-2",
    "claude-mythos-5",
    "claude-mythos-5-1",
    "claude-opus-5-5",
    "claude-opus-5-5-20260701",
    "claude-opus-5-6",
    "claude-sonnet-5-5",
    "claude-sonnet-5-6",
    "fable",
    "best",
  ])("treats %s as a 1M-context model", (model) => {
    expect(resolveClaudeModelContextWindowHint(model)).toBe(1_000_000);
  });

  it("keeps the ambiguous default model context unknown", () => {
    expect(resolveClaudeModelContextWindowHint("default")).toBeNull();
  });

  it("uses the default Claude context window for non-1M models", () => {
    expect(resolveClaudeModelContextWindowHint("claude-sonnet-5")).toBe(
      200_000,
    );
  });
});

describe("extractClaudeContextWindowUsage", () => {
  it("matches the selected 200k model instead of inflating from a 1M subagent", () => {
    const usage = extractClaudeContextWindowUsage({
      message: {
        type: "result",
        modelUsage: {
          "claude-sonnet-5": { contextWindow: 200_000 },
          "claude-opus-5-5": { contextWindow: 1_000_000 },
        },
      } as never,
      latestRequestContextTokens: 120_000,
      fallbackModelContextWindow: 200_000,
      selectedModel: "claude-sonnet-5",
    });
    expect(usage).toEqual({
      usedTokens: 120_000,
      modelContextWindow: 200_000,
      estimated: true,
    });
  });

  it("keeps an explicit [1m] window even when modelUsage reports 200k", () => {
    const usage = extractClaudeContextWindowUsage({
      message: {
        type: "result",
        modelUsage: {
          "claude-opus-5": { contextWindow: 200_000 },
        },
      } as never,
      latestRequestContextTokens: 150_000,
      fallbackModelContextWindow: 1_000_000,
      selectedModel: "claude-opus-5[1m]",
    });
    expect(usage).toEqual({
      usedTokens: 150_000,
      modelContextWindow: 1_000_000,
      estimated: true,
    });
  });

  it("promotes a 200k window to 1M once usedTokens exceeds 200k", () => {
    const usage = extractClaudeContextWindowUsage({
      message: {
        type: "result",
        modelUsage: {
          "claude-sonnet-5": { contextWindow: 200_000 },
        },
      } as never,
      latestRequestContextTokens: 245_000,
      fallbackModelContextWindow: 200_000,
      selectedModel: "claude-sonnet-5",
    });
    expect(usage).toEqual({
      usedTokens: 245_000,
      modelContextWindow: 1_000_000,
      estimated: true,
    });
  });
});
