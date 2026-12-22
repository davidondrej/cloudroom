import { DSH_CREDITS_MODEL } from "./dsh-profile.js";
import type { AvailableModel } from "./provider-types.js";
import { reasoningEffortsForLevels } from "./reasoning-efforts.js";

function official(model: string, displayName: string, isDefault = false): AvailableModel {
  const id = JSON.stringify(["deepseek-official", model]);
  return {
    id, model: id, displayName, isDefault, description: "DeepSeek API key",
    supportedReasoningEfforts: reasoningEffortsForLevels(["none", "low", "high", "max"]),
    defaultReasoningEffort: "high",
  };
}

const flash = official("deepseek-flash", "DeepSeek V4.1 Flash", true);
const credits: AvailableModel = {
  id: DSH_CREDITS_MODEL, model: DSH_CREDITS_MODEL, isDefault: false,
  displayName: "DeepSeek V4.1 Flash 1214 · Cloud Credits",
  description: "Billed to your Cloudroom account",
  supportedReasoningEfforts: reasoningEffortsForLevels(["low", "medium", "high"]),
  defaultReasoningEffort: "medium",
};

export function dshModels(native: readonly AvailableModel[]): AvailableModel[] {
  // Signed out, dsh lists only the legacy placeholder. Never default to the paid route.
  const models = native.filter(({ id }) =>
    id !== DSH_CREDITS_MODEL && id !== '["deepseek-official","deepseek-v4-flash"]'
  );
  if (!models.length) return [{ ...flash, displayName: "Sign in to DeepSeek", modelInfo: { requiresSignIn: true } }, credits];
  if (!models.some((entry) => entry.isDefault)) models[0] = { ...models[0]!, isDefault: true };
  return [...models, credits];
}

// The sandbox has a known model list. Local discovery can additionally return user profiles.
const harness = "dsh";
const cloudModels = [flash, official("deepseek-v4-pro", "DeepSeek V4 Pro"), credits];
export const DSH = {
  harness,
  providerId: `acp-${harness}`,
  name: "DeepSeek Harness",
  missingSession: "DeepSeek Harness could not reopen the saved session.",
  defaultModel: flash.id,
  cloudModels,
} as const;
