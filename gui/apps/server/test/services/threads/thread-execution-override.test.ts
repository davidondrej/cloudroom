import { ACP_AGENT_MANAGED_REASONING_EFFORT } from "@cloudroom/domain";
import { describe, expect, it } from "vitest";
import { createTestProviderRegistry } from "../../helpers/provider-registry.js";
import { resolveThreadExecutionOverrideUpdate } from "../../../src/services/threads/thread-execution-override.js";
import { availableModelFixture } from "../../helpers/available-models.js";

const OPUS = availableModelFixture({
  model: "claude-opus-4-8",
  reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
  defaultReasoningLevel: "medium",
});
const HAIKU = availableModelFixture({ model: "claude-haiku-4-5" });
const CATALOG = [OPUS, HAIKU];
const EMPTY = { modelOverride: null, reasoningLevelOverride: null };

const registry = await createTestProviderRegistry();

describe("resolveThreadExecutionOverrideUpdate", () => {
  it("sets a model that is present in the active catalog", () => {
    expect(
      resolveThreadExecutionOverrideUpdate(registry, {
        existing: EMPTY,
        patch: { model: "claude-opus-4-8" },
        models: CATALOG,
        providerId: "claude-code",
        fallbackModel: null,
      }),
    ).toEqual({
      modelOverride: "claude-opus-4-8",
      reasoningLevelOverride: null,
    });
  });

  it("rejects a model absent from the provider's catalog (cross-provider/unknown)", () => {
    expect(() =>
      resolveThreadExecutionOverrideUpdate(registry, {
        existing: EMPTY,
        patch: { model: "gpt-5" },
        models: CATALOG,
        providerId: "claude-code",
        fallbackModel: null,
      }),
    ).toThrow(/not available in this thread's claude-code model catalog/);
  });

  it("names the models the check accepts, default first, so an agent can pick one at once (#4366)", () => {
    const reject = (models: typeof CATALOG) => () =>
      resolveThreadExecutionOverrideUpdate(registry, {
        existing: EMPTY,
        patch: { model: "gpt-5.5" },
        models,
        providerId: "codex",
        fallbackModel: null,
      });
    const many = Array.from({ length: 14 }, (_, index) =>
      availableModelFixture({ model: `m${index}`, isDefault: index === 3 }),
    );
    expect(reject(CATALOG)).toThrow(
      "Choose one of: claude-opus-4-8, claude-haiku-4-5.",
    );
    expect(reject(many)).toThrow(
      "Choose one of: m3 (default), m0, m1, m2, m4, m5, m6, m7, m8, m9, m10, m11, or 2 more (room-cli provider models codex).",
    );
    expect(reject([])).toThrow("Choose a model offered by codex.");
  });

  it("accepts an explicit reasoning level supported by the target model", () => {
    expect(
      resolveThreadExecutionOverrideUpdate(registry, {
        existing: EMPTY,
        patch: { model: "claude-opus-4-8", reasoningLevel: "high" },
        models: CATALOG,
        providerId: "claude-code",
        fallbackModel: null,
      }),
    ).toEqual({
      modelOverride: "claude-opus-4-8",
      reasoningLevelOverride: "high",
    });
  });

  it("rejects an explicit reasoning level the target model does not support", () => {
    expect(() =>
      resolveThreadExecutionOverrideUpdate(registry, {
        existing: EMPTY,
        patch: { model: "claude-haiku-4-5", reasoningLevel: "max" },
        models: CATALOG,
        providerId: "claude-code",
        fallbackModel: null,
      }),
    ).toThrow(
      /Reasoning level "max" is not supported by model "claude-haiku-4-5"/,
    );
  });

  it("reconciles an incompatible stored reasoning level on a model-only change", () => {
    expect(
      resolveThreadExecutionOverrideUpdate(registry, {
        existing: {
          modelOverride: "claude-opus-4-8",
          reasoningLevelOverride: "max",
        },
        patch: { model: "claude-haiku-4-5" },
        models: CATALOG,
        providerId: "claude-code",
        fallbackModel: null,
      }),
    ).toEqual({
      modelOverride: "claude-haiku-4-5",
      reasoningLevelOverride: "low",
    });
  });

  it("keeps a compatible stored reasoning level on a model-only change", () => {
    expect(
      resolveThreadExecutionOverrideUpdate(registry, {
        existing: {
          modelOverride: "claude-haiku-4-5",
          reasoningLevelOverride: "high",
        },
        patch: { model: "claude-opus-4-8" },
        models: CATALOG,
        providerId: "claude-code",
        fallbackModel: null,
      }),
    ).toEqual({
      modelOverride: "claude-opus-4-8",
      reasoningLevelOverride: "high",
    });
  });

  it("clears both overrides when both are set to null", () => {
    expect(
      resolveThreadExecutionOverrideUpdate(registry, {
        existing: {
          modelOverride: "claude-opus-4-8",
          reasoningLevelOverride: "high",
        },
        patch: { model: null, reasoningLevel: null },
        models: CATALOG,
        providerId: "claude-code",
        fallbackModel: null,
      }),
    ).toEqual(EMPTY);
  });

  it("validates a reasoning-only change against the fallback (next-turn) model", () => {
    expect(() =>
      resolveThreadExecutionOverrideUpdate(registry, {
        existing: EMPTY,
        patch: { reasoningLevel: "high" },
        models: CATALOG,
        providerId: "claude-code",
        fallbackModel: "claude-haiku-4-5",
      }),
    ).toThrow(/not supported by model "claude-haiku-4-5"/);

    expect(
      resolveThreadExecutionOverrideUpdate(registry, {
        existing: EMPTY,
        patch: { reasoningLevel: "xhigh" },
        models: CATALOG,
        providerId: "claude-code",
        fallbackModel: "claude-opus-4-8",
      }),
    ).toEqual({ modelOverride: null, reasoningLevelOverride: "xhigh" });
  });

  it("leaves an unspecified field unchanged", () => {
    expect(
      resolveThreadExecutionOverrideUpdate(registry, {
        existing: {
          modelOverride: "claude-opus-4-8",
          reasoningLevelOverride: "high",
        },
        patch: { reasoningLevel: "max" },
        models: CATALOG,
        providerId: "claude-code",
        fallbackModel: null,
      }),
    ).toEqual({
      modelOverride: "claude-opus-4-8",
      reasoningLevelOverride: "max",
    });
  });

  it("reconciles a stored level the unchanged model no longer advertises", () => {
    const narrowedOpus = availableModelFixture({
      model: "claude-opus-4-8",
      reasoningLevels: ["high", "max"],
      defaultReasoningLevel: "high",
    });

    expect(
      resolveThreadExecutionOverrideUpdate(registry, {
        existing: {
          modelOverride: "claude-opus-4-8",
          reasoningLevelOverride: "medium",
        },
        patch: {},
        models: [narrowedOpus, HAIKU],
        providerId: "claude-code",
        fallbackModel: "claude-opus-4-8",
      }),
    ).toEqual({
      modelOverride: "claude-opus-4-8",
      reasoningLevelOverride: "high",
    });
  });

  it("checks an explicit level on an agent-managed ACP model against the provider's levels (#2692)", () => {
    const managed = {
      ...availableModelFixture({ model: "opencode/big-pickle" }),
      supportedReasoningEfforts: [ACP_AGENT_MANAGED_REASONING_EFFORT],
      defaultReasoningEffort: "medium" as const,
    };

    expect(
      resolveThreadExecutionOverrideUpdate(registry, {
        existing: {
          modelOverride: "opencode/big-pickle",
          reasoningLevelOverride: "high",
        },
        patch: { reasoningLevel: "low" },
        models: [managed],
        providerId: "acp-opencode",
        fallbackModel: "opencode/big-pickle",
      }),
    ).toEqual({
      modelOverride: "opencode/big-pickle",
      reasoningLevelOverride: "low",
    });
  });

  it("stores acp-default as an explicit ACP override even when concrete models are listed and no fallback exists (#2822)", () => {
    const models = [
      availableModelFixture({ model: "openrouter:anthropic/claude-sonnet-5" }),
    ];
    expect(
      resolveThreadExecutionOverrideUpdate(registry, {
        existing: {
          modelOverride: "custom:venice:broken",
          reasoningLevelOverride: null,
        },
        patch: { model: "acp-default" },
        models,
        providerId: "acp-hermes-agent",
        fallbackModel: null,
      }),
    ).toEqual({
      modelOverride: "acp-default",
      reasoningLevelOverride: null,
    });
    expect(
      resolveThreadExecutionOverrideUpdate(registry, {
        existing: {
          modelOverride: "custom:venice:broken",
          reasoningLevelOverride: null,
        },
        patch: { model: "acp-default" },
        models,
        providerId: "acp-hermes-agent",
        fallbackModel: "custom:venice:broken",
      }),
    ).toEqual({
      modelOverride: "acp-default",
      reasoningLevelOverride: null,
    });
  });
});
