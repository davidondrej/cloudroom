import { defineRpcContract, type RoomPluginApi, type JsonValue } from "@cloudroom/plugin-sdk";

// Uncensored harness (docs/scopes/uncensored.md, ADR 20261205-173332): Pi routed through Cloudroom to Venice AI
// Private zero-data-retention models, billed from Cloud Credits at 1,850 credits / $1. This side registers the harness
// and caches the scoped token from server memory (the server asks the website at most once a day per sign-in).

export const PROVIDER_ID = "uncensored";
const READY_POLL_MS = 60_000;
const PENDING_POLL_MS = 5_000;
const ERROR_POLL_MS = 15_000;
const EXPIRY_LEAD_MS = 30_000;

type ModelDef = { id: string } & Record<string, JsonValue>;
type Grant = {
  token: string;
  expiresAt: number;
  baseUrl: string;
  models: ModelDef[];
  parameterCounts?: Record<string, string>;
};
type Status = Partial<Grant> & { eligible?: boolean; accepted?: boolean };

function parseParameterCounts(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const counts: Record<string, string> = {};
  for (const [id, count] of Object.entries(value as Record<string, unknown>)) {
    if (typeof count === "string" && count.trim().length > 0) counts[id] = count.trim();
  }
  return Object.keys(counts).length > 0 ? counts : undefined;
}

function parseGrant(value: unknown): { grant: Grant | null; problem: string; delayMs: number } {
  const status = value as Status | null;
  if (!status || typeof status !== "object") {
    return { grant: null, problem: "Uncensored is still starting. Try again in a moment.", delayMs: PENDING_POLL_MS };
  }
  if (status.eligible === false) {
    return { grant: null, problem: "Uncensored requires a paid Cloudroom plan or at least $10 in bought Cloud Credits.", delayMs: READY_POLL_MS };
  }
  if (status.accepted === false) {
    return { grant: null, problem: "Confirm the one-time Uncensored notice in the harness picker before sending a message.", delayMs: PENDING_POLL_MS };
  }
  if (typeof status.token !== "string" || typeof status.expiresAt !== "number" || typeof status.baseUrl !== "string" || !Array.isArray(status.models) || !status.models.length) {
    return { grant: null, problem: "Uncensored sent no token. Sign in again and retry.", delayMs: ERROR_POLL_MS };
  }
  const delayMs = Math.max(PENDING_POLL_MS, Math.min(READY_POLL_MS, status.expiresAt - Date.now() - EXPIRY_LEAD_MS));
  const parameterCounts = parseParameterCounts(status.parameterCounts);
  return {
    grant: {
      token: status.token,
      expiresAt: status.expiresAt,
      baseUrl: status.baseUrl,
      models: status.models,
      ...(parameterCounts ? { parameterCounts } : {}),
    },
    problem: "",
    delayMs,
  };
}

const refreshRpcContract = defineRpcContract({
  refresh: {
    input: {
      "~standard": {
        version: 1 as const,
        vendor: "provider-uncensored",
        validate: (value: unknown) => ({ value: value === true }),
      },
    },
    output: {
      "~standard": {
        version: 1 as const,
        vendor: "provider-uncensored",
        validate: (value: unknown) => ({ value: value as { ready: boolean } }),
      },
    },
  },
});

export default function plugin(room: RoomPluginApi): void {
  let grant: Grant | null = null;
  let problem = "Uncensored is still starting. Try again in a moment.";
  let checking: Promise<void> | null = null;
  let version = 0;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = (delayMs: number) => {
    if (disposed) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void check();
    }, delayMs);
    timer.unref?.();
  };
  const check = async (force = false): Promise<void> => {
    if (disposed) return;
    if (checking) {
      await checking;
      if (!force || disposed) return;
    }
    const startVersion = ++version;
    const run = (async () => {
      let delayMs = ERROR_POLL_MS;
      try {
        const next = parseGrant(await room.sdk.cloudroom.uncensored());
        if (disposed || version !== startVersion) return;
        grant = next.grant;
        if (next.problem) problem = next.problem;
        delayMs = next.delayMs;
      } catch (error) {
        if (disposed || version !== startVersion) return;
        grant = null;
        problem = `Uncensored isn't ready: ${error instanceof Error ? error.message : String(error)}`;
      } finally {
        if (version === startVersion) {
          checking = null;
          if (!disposed) schedule(delayMs);
        }
      }
    })();
    checking = run;
    return run;
  };
  void check();

  room.rpc.register(refreshRpcContract, {
    refresh: async (force) => {
      if (force || !grant || grant.expiresAt <= Date.now()) {
        await check(true);
      }
      return { ready: Boolean(grant) };
    },
  });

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
          description: "Frontier 2.8T abliterated coding & reasoning model (vision, ZDR)",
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
          description: "1.1T model for security & agentic coding (1M ctx, vision, ZDR)",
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
          id: "uncensored/hy4-abliterated",
          displayName: "Tencent HY4 Abliterated",
          parameterCount: "770B",
          description: "770B abliterated reasoning & coding model (1M ctx, vision, ZDR)",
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
          description: "744B flagship abliterated coding & reasoning model (1M ctx, ZDR)",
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
          id: "uncensored/deepseek-v4-1-flash-1017-uncensored",
          displayName: "DeepSeek V4.1 Flash Abliterated",
          parameterCount: "552B",
          description: "Fast abliterated coding & reasoning (ZDR)",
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
          id: "uncensored/qwen4-35b-a3b-abliterated",
          displayName: "Qwen4 35B A3B Abliterated",
          parameterCount: "35B",
          description: "Fast, low-cost abliterated coding & agent model (1M ctx, vision, ZDR)",
          supportedReasoningEfforts: [
            { reasoningEffort: "none", description: "Off" },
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
    deriveProviderOptions: () => {
      if (!grant || grant.expiresAt <= Date.now()) {
        void check();
        throw new Error(problem);
      }
      return { uncensored: grant };
    },
  });
  room.onDispose(() => {
    disposed = true;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    registered.dispose();
  });
}
