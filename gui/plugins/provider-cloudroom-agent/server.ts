import type { RoomPluginApi, JsonValue } from "@cloudroom/plugin-sdk";
import { AUTO_MODEL_ID, FALLBACK_SPECS, PI_PROVIDER, parseModelInfo, parsePiModels, type LabModelInfo } from "./src/catalog.js";

// Cloudroom (docs/scopes/cloudroom-agent.md): Pi on curated frontier models through Cloudroom's AI Gateway proxy,
// paid with Cloud Credits. Keeps a 7-day scoped token in memory and passes it to src/host.ts with every command.

export const PROVIDER_ID = "cloudroom-agent";
/** Often, so a sign-in or an account change counts at once. The server answers from memory and asks the website daily. */
const CHECK_MS = 5_000;

type ModelDef = { id: string } & Record<string, JsonValue>;
type Grant = {
  token: string;
  expiresAt: number;
  baseUrl: string;
  model: ModelDef;
  models?: ModelDef[];
  modelInfo?: Record<string, LabModelInfo>;
};

function parseGrant(value: unknown): Grant {
  const grant = value as Partial<Grant> | null;
  const models = parsePiModels(grant?.models) as ModelDef[] | null;
  const single = grant?.model && typeof grant.model.id === "string" ? grant.model : models?.[0];
  if (typeof grant?.token !== "string" || typeof grant.expiresAt !== "number" || typeof grant.baseUrl !== "string" || !single) {
    throw new Error("Cloudroom sent no token.");
  }
  const modelInfo = parseModelInfo(grant.modelInfo);
  return {
    token: grant.token,
    expiresAt: grant.expiresAt,
    baseUrl: grant.baseUrl,
    model: single,
    ...(models ? { models } : {}),
    ...(modelInfo ? { modelInfo } : {}),
  };
}

const EFFORTS = [
  { reasoningEffort: "low" as const, description: "Fast" },
  { reasoningEffort: "medium" as const, description: "Balanced" },
  { reasoningEffort: "high" as const, description: "Thorough" },
];

export default function plugin(room: RoomPluginApi): void {
  let grant: Grant | null = null;
  let problem = "Cloudroom is still starting. Try again in a moment.";
  let checking = false;
  const check = async () => {
    if (checking) return;
    checking = true;
    try {
      grant = parseGrant(await room.sdk.cloudroom.inference());
    } catch (error) {
      // Signed out, or no token for this account: never keep another sign-in's.
      grant = null;
      problem = `Cloudroom isn't ready: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      checking = false;
    }
  };
  void check();
  const timer = setInterval(() => void check(), CHECK_MS);
  timer.unref?.();

  const registered = room.providers.register({
    id: PROVIDER_ID,
    displayName: "Cloudroom",
    icon: "provider-cloudroom-agent/cloudroom-agent",
    strings: {
      signInHint: "Sign in to use Cloudroom.",
      expiredHint: "Sign in again to use Cloudroom.",
      installUrl: "https://cloudroom.dev",
    },
    experimental_modelDiscoveryRestart: true,
    maintenance: { health: true, usage: false, installation: true },
    env: { passthrough: ["ROOM_PI_BRIDGE_COMMAND", "ROOM_PI_BRIDGE_ARGS", "ROOM_BUNDLED_PI_CLI"] },
    models: {
      scope: "host",
      fallback: FALLBACK_SPECS.map(([id, displayName, lab]) => ({
        id: `${PI_PROVIDER}/${id}`,
        displayName,
        description: id === AUTO_MODEL_ID ? "A mix of frontier models" : `${displayName} via Cloudroom`,
        ...(lab ? { modelInfo: { creator: lab } } : {}),
        supportedReasoningEfforts: EFFORTS,
        defaultReasoningEffort: "medium",
        isDefault: id === AUTO_MODEL_ID,
      })),
    },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      fork: "checkpoint",
      supportsManualCompaction: true,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["full"],
      reasoningLevels: ["none", "low", "medium", "high", "xhigh", "max"],
    },
    reasoningLevels: [
      { id: "none", label: "None" },
      { id: "low", label: "Low" },
      { id: "medium", label: "Medium" },
      { id: "high", label: "High" },
      { id: "xhigh", label: "Extra High" },
      { id: "max", label: "Max" },
    ],
    composerActions: [],
    deriveProviderOptions: () => {
      if (!grant || grant.expiresAt <= Date.now()) {
        void check();
        throw new Error(problem);
      }
      return { cloudroomAgent: grant };
    },
  });
  room.onDispose(() => {
    clearInterval(timer);
    registered.dispose();
  });
}
