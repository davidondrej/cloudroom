import type { RoomPluginApi, JsonValue } from "@cloudroom/plugin-sdk";

// Uncensored harness (docs/scopes/uncensored.md, ADR 20261205-173332): Pi routed through Cloudroom to Venice AI
// Private zero-data-retention models, billed from Cloud Credits at 1,850 credits / $1. This side registers the harness
// and caches the scoped token from server memory (the server asks the website at most once a day per sign-in).

export const PROVIDER_ID = "uncensored";
const CHECK_MS = 1_000;

type ModelDef = { id: string } & Record<string, JsonValue>;
type Grant = { token: string; expiresAt: number; baseUrl: string; models: ModelDef[] };
type Status = Partial<Grant> & { eligible?: boolean; accepted?: boolean };

function parseGrant(value: unknown): { grant: Grant | null; problem: string } {
  const status = value as Status | null;
  if (!status || typeof status !== "object") {
    return { grant: null, problem: "Uncensored is still starting. Try again in a moment." };
  }
  if (status.eligible === false) {
    return { grant: null, problem: "Uncensored requires a paid Cloudroom plan or at least $10 in bought Cloud Credits." };
  }
  if (status.accepted === false) {
    return { grant: null, problem: "Confirm the one-time Uncensored notice in the harness picker before sending a message." };
  }
  if (typeof status.token !== "string" || typeof status.expiresAt !== "number" || typeof status.baseUrl !== "string" || !Array.isArray(status.models) || !status.models.length) {
    return { grant: null, problem: "Uncensored sent no token. Sign in again and retry." };
  }
  return {
    grant: { token: status.token, expiresAt: status.expiresAt, baseUrl: status.baseUrl, models: status.models },
    problem: "",
  };
}

export default function plugin(room: RoomPluginApi): void {
  let grant: Grant | null = null;
  let problem = "Uncensored is still starting. Try again in a moment.";
  let checking = false;
  const check = async () => {
    if (checking) return;
    checking = true;
    try {
      const next = parseGrant(await room.sdk.cloudroom.uncensored());
      grant = next.grant;
      if (next.problem) problem = next.problem;
    } catch (error) {
      grant = null;
      problem = `Uncensored isn't ready: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      checking = false;
    }
  };
  void check();
  const timer = setInterval(() => void check(), CHECK_MS);
  timer.unref?.();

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
          id: "uncensored/deepseek-v4-1-flash-1017-uncensored",
          displayName: "DeepSeek V4.1 Flash Uncensored",
          description: "Fast uncensored coding & reasoning (private ZDR)",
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
          description: "Low-cost uncensored coding & agentic work (private ZDR)",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "Fast" },
            { reasoningEffort: "high", description: "Thorough" },
            { reasoningEffort: "max", description: "Maximum" },
          ],
          defaultReasoningEffort: "high",
          isDefault: false,
        },
        {
          id: "uncensored/e2ee-deepseek-v4-1-flash-1017-abliterated",
          displayName: "DeepSeek V4.1 Flash Abliterated",
          description: "Private TEE enclave, abliterated coding & reasoning",
          supportedReasoningEfforts: [{ reasoningEffort: "none", description: "Off" }],
          defaultReasoningEffort: "none",
          isDefault: false,
        },
        {
          id: "uncensored/kimi-k3-1-pro-abliterated",
          displayName: "Kimi K3.1 Pro Abliterated",
          description: "Frontier 2.8T abliterated coding & reasoning model (vision, ZDR)",
          supportedReasoningEfforts: [{ reasoningEffort: "none", description: "Off" }],
          defaultReasoningEffort: "none",
          isDefault: false,
        },
        {
          id: "uncensored/amazon-ergo-abliterated",
          displayName: "Amazon Ergo Abliterated",
          description: "1.1T abliterated model for security & agentic coding",
          supportedReasoningEfforts: [{ reasoningEffort: "none", description: "Off" }],
          defaultReasoningEffort: "none",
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
    deriveProviderOptions: () => {
      if (!grant || grant.expiresAt <= Date.now()) {
        void check();
        throw new Error(problem);
      }
      return { uncensored: grant };
    },
  });
  room.onDispose(() => {
    clearInterval(timer);
    registered.dispose();
  });
}
