import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatCatalogSnapshot } from "./bridge/catalog-metadata.js";
import { createPiModelContextWindowResolverFrom } from "./delta-translation.js";
import { buildPiAvailableModels } from "./model-list.js";

describe("pi model list", () => {
  it("marks custom Pi models local-only according to their effective endpoint", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-catalog-"));
    try {
      const file = join(dir, "models.json");
      writeFileSync(file, JSON.stringify({ providers: {
        custom: { baseUrl: "http://gpu.local", models: [{ id: "remote", baseUrl: "https://api.example.org" }] },
      } }));
      const { available } = formatCatalogSnapshot([
        { provider: "custom", id: "local" },
        { provider: "custom", id: "remote" },
        { provider: "other", id: "rpc", baseUrl: "http://localhost:9000" },
      ], file, undefined);
      expect(available.models.filter((m) => m.localOnly).map((m) => m.id).sort()).toEqual(["custom/local", "other/rpc"]);
      expect(available.models.find((m) => m.id === "custom/remote")).toBeDefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes off as none without changing models that lack off", () => {
    const { models } = buildPiAvailableModels({
      models: [
        {
          id: "kimi-k2.7-code",
          name: "Kimi K2.7 Code",
          provider: "ollama-cloud",
          reasoning: true,
          input: ["text"],
          supportedThinkingLevels: ["off", "low", "medium", "high"],
        },
        {
          id: "minimax-m2.7",
          name: "MiniMax M2.7",
          provider: "ollama-cloud",
          reasoning: true,
          input: ["text"],
          supportedThinkingLevels: ["low", "medium", "high"],
        },
        {
          id: "non-reasoning-model",
          name: "Non-reasoning model",
          provider: "custom",
          reasoning: false,
          input: ["text"],
          supportedThinkingLevels: ["off"],
        },
      ],
    });

    expect(
      models[0]?.supportedReasoningEfforts.map(
        ({ reasoningEffort }) => reasoningEffort,
      ),
    ).toEqual(["none", "low", "medium", "high"]);
    expect(
      models[1]?.supportedReasoningEfforts.map(
        ({ reasoningEffort }) => reasoningEffort,
      ),
    ).toEqual(["low", "medium", "high"]);
    expect(models[2]).toMatchObject({
      supportedReasoningEfforts: [{ reasoningEffort: "none" }],
      defaultReasoningEffort: "none",
    });
  });

  it("offers None and Medium only on Ollama reasoning models among local ones (#4111)", () => {
    const local = (provider: string, id: string, reasoning: boolean) => ({
      id,
      name: id,
      provider,
      reasoning,
      input: ["text"],
      supportedThinkingLevels: ["off"],
    });
    const { models } = buildPiAvailableModels({
      models: [
        local("ollama", "qwen3:8b", true),
        local("ollama", "llama3.2:3b", false),
        local("llamacpp", "qwen3-8b", true),
        local("lmstudio", "qwen3-8b", true),
      ],
    });

    expect(
      models.map((model) => [
        model.supportedReasoningEfforts.map((effort) => effort.reasoningEffort),
        model.defaultReasoningEffort,
      ]),
    ).toEqual([
      [["none", "medium"], "medium"],
      [["none"], "none"],
      [["none"], "none"],
      [["none"], "none"],
    ]);
  });

  it("routes dated Pi versions to the selected-only bucket", () => {
    const { models, selectedOnlyModels } = buildPiAvailableModels({
      models: [
        {
          id: "claude-opus-4-8",
          name: "Claude Opus 4.8",
          provider: "anthropic",
          reasoning: true,
          input: ["text"],
          supportedThinkingLevels: ["low", "medium", "high", "xhigh"],
        },
        {
          id: "claude-opus-4-6-20240620",
          name: "Claude Opus 4.6 (2024-06-20)",
          provider: "anthropic",
          reasoning: true,
          input: ["text"],
          supportedThinkingLevels: ["low", "medium", "high"],
        },
      ],
    });

    expect(models.map((model) => model.id)).toEqual([
      "anthropic/claude-opus-4-8",
    ]);
    expect(selectedOnlyModels.map((model) => model.id)).toEqual([
      "anthropic/claude-opus-4-6-20240620",
    ]);
    expect(selectedOnlyModels[0]).toEqual(
      expect.objectContaining({
        displayName: "Claude Opus 4.6 (2024-06-20)",
        isDefault: false,
      }),
    );
  });

  it("keeps the provider prefix on aggregator models whose id has a slash", () => {
    const { models } = buildPiAvailableModels({
      models: [
        {
          id: "deepseek/deepseek-v4-flash-0731",
          name: "DeepSeek V4 Flash",
          provider: "openrouter",
          reasoning: true,
          input: ["text"],
          supportedThinkingLevels: ["low", "medium", "high"],
        },
        {
          id: "openai/gpt-5.1-codex",
          name: "GPT-5.1 Codex",
          provider: "openrouter",
          reasoning: true,
          input: ["text"],
          supportedThinkingLevels: ["low", "medium", "high"],
        },
        {
          id: "accounts/fireworks/models/deepseek-v4-flash",
          name: "DeepSeek V4 Flash",
          provider: "fireworks",
          reasoning: false,
          input: ["text"],
          supportedThinkingLevels: [],
        },
      ],
    });

    expect(models.map((model) => model.id)).toEqual([
      "openrouter/deepseek/deepseek-v4-flash-0731",
      "openrouter/openai/gpt-5.1-codex",
      "fireworks/accounts/fireworks/models/deepseek-v4-flash",
    ]);
    expect(models.find((model) => model.isDefault)?.id).toBe(
      "openrouter/openai/gpt-5.1-codex",
    );
  });

  it("restricts and orders the picker using Pi's workspace model scope", () => {
    const { models, selectedOnlyModels } = buildPiAvailableModels({
      models: [
        {
          id: "claude-sonnet-5",
          name: "Claude Sonnet 5",
          provider: "anthropic",
          reasoning: true,
          input: ["text"],
          supportedThinkingLevels: ["low", "medium", "high"],
        },
        {
          id: "gpt-5.4",
          name: "GPT-5.4",
          provider: "openai",
          reasoning: true,
          input: ["text"],
          supportedThinkingLevels: ["low", "medium", "high"],
        },
      ],
      scopedModelIds: ["openai/gpt-5.4", "anthropic/claude-sonnet-5"],
      preferredDefaultId: "openai/gpt-5.4",
    });

    expect(models.map((model) => model.id)).toEqual([
      "openai/gpt-5.4",
      "anthropic/claude-sonnet-5",
    ]);
    expect(models.find((model) => model.isDefault)?.id).toBe("openai/gpt-5.4");
    expect(selectedOnlyModels).toHaveLength(0);
  });

  it("inherits Pi's saved default when no scope is configured", () => {
    const { models } = buildPiAvailableModels({
      models: [
        {
          id: "claude-sonnet-5",
          name: "Claude Sonnet 5",
          provider: "anthropic",
          reasoning: true,
          input: ["text"],
          supportedThinkingLevels: ["low", "medium", "high"],
        },
        {
          id: "gpt-5.4",
          name: "GPT-5.4",
          provider: "openai",
          reasoning: true,
          input: ["text"],
          supportedThinkingLevels: ["low", "medium", "high"],
        },
      ],
      preferredDefaultId: "anthropic/claude-sonnet-5",
    });

    expect(models.find((model) => model.isDefault)?.id).toBe(
      "anthropic/claude-sonnet-5",
    );
  });

  it("keeps a dated model explicitly included by Pi's scope", () => {
    const { models, selectedOnlyModels } = buildPiAvailableModels({
      models: [
        {
          id: "claude-opus-4-8",
          name: "Claude Opus 4.8",
          provider: "anthropic",
          reasoning: true,
          input: ["text"],
          supportedThinkingLevels: ["low", "medium", "high"],
        },
        {
          id: "claude-opus-4-8-20260115",
          name: "Claude Opus 4.8 (2026-01-15)",
          provider: "anthropic",
          reasoning: true,
          input: ["text"],
          supportedThinkingLevels: ["low", "medium", "high"],
        },
      ],
      scopedModelIds: ["anthropic/claude-opus-4-8-20260115"],
      preferredDefaultId: "anthropic/claude-opus-4-8-20260115",
    });

    expect(models.map((model) => model.id)).toEqual([
      "anthropic/claude-opus-4-8-20260115",
    ]);
    expect(models[0]?.isDefault).toBe(true);
    expect(selectedOnlyModels).toHaveLength(0);
  });

  it("reads the context window of the provider that served the message", () => {
    const resolveContextWindow = createPiModelContextWindowResolverFrom([
      {
        id: "deepseek/deepseek-v4-flash",
        provider: "openrouter",
        contextWindow: 1_048_575,
      },
      {
        id: "deepseek-v4-flash",
        provider: "deepseek",
        contextWindow: 1_000_000,
      },
    ]);

    const assistant = (provider: string | undefined, model: string) => ({
      role: "assistant" as const,
      content: [],
      ...(provider === undefined ? {} : { provider }),
      model,
    });

    expect(
      resolveContextWindow(
        assistant("openrouter", "deepseek/deepseek-v4-flash"),
      ),
    ).toBe(1_048_575);
    expect(
      resolveContextWindow(assistant("deepseek", "deepseek-v4-flash")),
    ).toBe(1_000_000);
    expect(
      resolveContextWindow(assistant(undefined, "deepseek-v4-flash")),
    ).toBe(1_000_000);
    expect(resolveContextWindow(assistant("openrouter", "unknown"))).toBeNull();
    expect(
      resolveContextWindow(assistant("openrouter", "deepseek-v4-flash")),
    ).toBeNull();
  });

  it("deduplicates native llama.cpp alias models when canonical llamacpp has the same model", () => {
    const { models, selectedOnlyModels } = buildPiAvailableModels({
      models: [
        {
          id: "Qwen3.5-4B-Uncensored-HauhauCS-Aggressive",
          name: "Qwen3.5-4B-Uncensored-HauhauCS-Aggressive",
          provider: "llama.cpp",
          reasoning: true,
          input: ["text"],
          supportedThinkingLevels: ["off", "low", "medium", "high"],
        },
        {
          id: "Qwen3.5-4B-Uncensored-HauhauCS-Aggressive",
          name: "Qwen3.5 4B Uncensored",
          provider: "llamacpp",
          reasoning: true,
          input: ["text", "image"],
          supportedThinkingLevels: ["off", "low", "medium", "high"],
        },
      ],
    });

    expect(models.map((m) => ({ id: m.id, displayName: m.displayName }))).toEqual([
      {
        id: "llamacpp/Qwen3.5-4B-Uncensored-HauhauCS-Aggressive",
        displayName: "Qwen3.5 4B Uncensored",
      },
    ]);
    expect(selectedOnlyModels).toEqual([]);
  });
});
