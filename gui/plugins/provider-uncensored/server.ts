import type { RoomPluginApi } from "@cloudroom/plugin-sdk";

export const PROVIDER_ID = "uncensored";

// The server supplies the current sign-in's grant on each local turn.
export default function plugin(room: RoomPluginApi): void {
  const registered = room.providers.register({
    id: PROVIDER_ID,
    displayName: "Uncensored",
    icon: "provider-uncensored/uncensored",
    strings: {
      signInHint: "Sign in to Cloudroom to use Uncensored.",
      expiredHint: "Sign in to Cloudroom again to use Uncensored.",
      installUrl: "https://cloudroom.dev/billing?from=uncensored_install",
    },
    experimental_modelDiscoveryRestart: true,
    maintenance: { health: true, usage: false, installation: true },
    env: { passthrough: ["ROOM_PI_BRIDGE_COMMAND", "ROOM_PI_BRIDGE_ARGS", "ROOM_BUNDLED_PI_CLI"] },
    models: {
      scope: "host",
      fallback: [
        {
          id: "uncensored/kimi-k3-1-pro-abliterated",
          displayName: "Kimi K3.1 Pro Abliterated",
          parameterCount: "2.8T",
          modelInfo: {
            creator: "Moonshot AI",
            parameters: "2.8T",
            contextWindow: 256_000,
            vision: true,
            zeroDataRetention: true,
            creditsPer1M: { input: 4_700, output: 23_500, cachedInput: 470 },
          },
          description: "Frontier 2.8T abliterated coding & reasoning model (256k ctx, vision, ZDR)",
          supportedReasoningEfforts: [
            { reasoningEffort: "none", description: "Off" },
            { reasoningEffort: "low", description: "Fast" },
            { reasoningEffort: "high", description: "Thorough" },
            { reasoningEffort: "max", description: "Maximum" },
          ],
          defaultReasoningEffort: "high",
          isDefault: false,
        },
        {
          id: "uncensored/amazon-ergo-abliterated",
          displayName: "Amazon Ergo Abliterated",
          parameterCount: "1.1T",
          modelInfo: {
            creator: "Amazon",
            parameters: "1.1T",
            contextWindow: 256_000,
            vision: true,
            zeroDataRetention: true,
            creditsPer1M: { input: 2_252, output: 6_757, cachedInput: 68 },
          },
          description: "1.1T model for security & agentic coding (256k ctx, vision, ZDR)",
          supportedReasoningEfforts: [
            { reasoningEffort: "none", description: "Off" },
            { reasoningEffort: "low", description: "Fast" },
            { reasoningEffort: "high", description: "Thorough" },
            { reasoningEffort: "max", description: "Maximum" },
          ],
          defaultReasoningEffort: "high",
          isDefault: false,
        },
        {
          id: "uncensored/glm-5-3-abliterated",
          displayName: "GLM 5.3 Abliterated",
          parameterCount: "744B",
          modelInfo: {
            creator: "Z.ai (Zhipu)",
            parameters: "744B",
            contextWindow: 256_000,
            vision: false,
            zeroDataRetention: true,
            creditsPer1M: { input: 2_960, output: 5_919, cachedInput: 592 },
          },
          description: "744B flagship abliterated coding & reasoning model (256k ctx, ZDR)",
          supportedReasoningEfforts: [
            { reasoningEffort: "none", description: "Off" },
            { reasoningEffort: "low", description: "Fast" },
            { reasoningEffort: "high", description: "Thorough" },
            { reasoningEffort: "max", description: "Maximum" },
          ],
          defaultReasoningEffort: "high",
          isDefault: false,
        },
        {
          id: "uncensored/deepseek-v4-1-flash-1214-uncensored",
          displayName: "DeepSeek V4.1 Flash 1214 Uncensored",
          parameterCount: "552B",
          modelInfo: {
            creator: "DeepSeek",
            parameters: "552B",
            contextWindow: 256_000,
            vision: true,
            zeroDataRetention: true,
            creditsPer1M: { input: 234, output: 877, cachedInput: 37 },
          },
          description: "Coding and reasoning with parallel tool calls (256k ctx, vision, ZDR)",
          supportedReasoningEfforts: [
            { reasoningEffort: "none", description: "Off" },
            { reasoningEffort: "low", description: "Fast" },
            { reasoningEffort: "high", description: "Thorough" },
            { reasoningEffort: "max", description: "Maximum" },
          ],
          defaultReasoningEffort: "high",
          isDefault: true,
        },
        {
          id: "uncensored/glm-5-3-flash-uncensored",
          displayName: "GLM 5.3 Flash Uncensored",
          parameterCount: "320B",
          modelInfo: {
            creator: "Z.ai (Zhipu)",
            parameters: "320B",
            contextWindow: 256_000,
            vision: true,
            zeroDataRetention: true,
            creditsPer1M: { input: 325, output: 1_082, cachedInput: 65 },
          },
          description: "Low-cost uncensored coding & agentic work (256k ctx, vision, private ZDR)",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "Fast" },
            { reasoningEffort: "high", description: "Thorough" },
            { reasoningEffort: "max", description: "Maximum" },
          ],
          defaultReasoningEffort: "high",
          isDefault: false,
        },
      ],
    },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      fork: "checkpoint",
      supportsManualCompaction: true,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["full"],
      reasoningLevels: ["none", "low", "high", "max"],
    },
    reasoningLevels: [
      { id: "none", label: "None" },
      { id: "low", label: "Low" },
      { id: "high", label: "High" },
      { id: "max", label: "Max" },
    ],
    composerActions: [],
  });
  room.onDispose(() => registered.dispose());
}
