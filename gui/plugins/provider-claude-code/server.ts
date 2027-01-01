import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import {
  claudeLoginHostContract,
  claudeLoginRpcContract,
} from "./src/login-contract.js";
import {
  CLAUDE_CODE_ACTIVE_CATALOG_DATA,
  CLAUDE_XHIGH_CAPABLE_REASONING_EFFORT_DATA,
  DEFAULT_CLAUDE_CODE_MODEL,
  claudeModelLabel,
} from "./src/model-catalog-data.js";
import { CLAUDE_NATIVE_ROOTS_DECLARATION } from "./src/native-roots.js";
import { registerUsageSource } from "./src/usage-source.js";

const CLAUDE_SETTINGS_SCHEMA = {
  memoryEnabled: {
    type: "boolean" as const,
    label: "Claude Code memory",
    description:
      "Allow Claude Code to read and write its native auto-memory for Cloudroom threads.",
    default: true,
  },
  subagentsDisabled: {
    type: "boolean" as const,
    label: "Disable provider subagents",
    description:
      "Hide Claude Code's native Agent tool and ~/.claude/agents subagents so agents use Cloudroom for delegation. Turn off to use them.",
    default: true,
  },
  workflowsDisabled: {
    type: "boolean" as const,
    label: "Disable Workflow tool",
    description:
      "Hide Claude Code's native Workflow tool for Cloudroom threads.",
    default: false,
  },
  chromeEnabled: {
    type: "boolean" as const,
    label: "Claude in Chrome",
    description:
      "Start Claude Code with the Claude in Chrome browser tools. Needs the Chrome extension and a claude.ai login on the host.",
    default: false,
  },
  claudeAiConnectorsEnabled: {
    type: "boolean" as const,
    label: "claude.ai connectors",
    description:
      "Load connectors from your claude.ai account, like Gmail and Google Drive. Applies to new Claude sessions. Needs a full Claude Code login on this computer: if an account shows “Sign in again for claude.ai connectors” in Settings → Agents → Accounts, click it.",
    default: false,
  },
};

const CLAUDE_REASONING_LEVELS = [
  { id: "low" as const, label: "Low" },
  { id: "medium" as const, label: "Medium" },
  { id: "high" as const, label: "High" },
  { id: "xhigh" as const, label: "Extra High" },
  {
    id: "ultracode" as const,
    label: "Ultracode",
    description: "Extra-high effort plus standing workflow orchestration.",
  },
  { id: "max" as const, label: "Max" },
];

// `claude auth status` sees only host-local logins; Cloudroom can also inject
// a cloud login (ADR 0175), which provider health reports as ready.
// Ask about Claude only: checking every agent made the signed-out warning seconds late.
async function hasReadyProviderState(
  room: RoomPluginApi,
  hostId: string,
): Promise<boolean> {
  try {
    const { providers } = await room.sdk.system.providerStates({
      hostId,
      providerId: "claude-code",
    });
    return providers.some(
      (entry) => entry.providerId === "claude-code" && entry.status === "ready",
    );
  } catch {
    return false;
  }
}

async function resolveTargetHostId(
  room: RoomPluginApi,
  hostId: string | undefined,
  environmentId: string | undefined,
): Promise<string> {
  const resolved = environmentId
    ? (await room.sdk.environments.get({ environmentId })).hostId
    : (hostId ?? (await room.sdk.system.config()).primaryHostId);
  if (!resolved) throw new Error("No local machine is connected.");
  return resolved;
}

function buildFallbackModels() {
  return CLAUDE_CODE_ACTIVE_CATALOG_DATA.map((entry) => ({
    id: entry.model,
    displayName: claudeModelLabel(entry.model) ?? entry.model,
    description: entry.description,
    supportedReasoningEfforts: CLAUDE_XHIGH_CAPABLE_REASONING_EFFORT_DATA,
    defaultReasoningEffort: entry.defaultReasoningEffort,
    isDefault: entry.model === DEFAULT_CLAUDE_CODE_MODEL,
  }));
}

function registerClaudeAccountRpc(room: RoomPluginApi): void {
  const hostClient = room.hosts.experimental_client({
    contract: claudeLoginHostContract,
  });
  room.rpc.register(claudeLoginRpcContract, {
    async claudeAccount({ hostId, environmentId, ...accountInput }) {
      const targetHostId = await resolveTargetHostId(
        room,
        hostId,
        environmentId,
      );
      const reply = {
        ...(await hostClient.call("account", accountInput, {
          hostId: targetHostId,
        })),
        host_id: targetHostId,
      };
      if (reply.state !== "missing" || accountInput.action !== "status") {
        return reply;
      }
      return (await hasReadyProviderState(room, targetHostId))
        ? { ...reply, state: "connected" as const }
        : reply;
    },
  });
}

function registerClaudeProvider(room: RoomPluginApi): void {
  room.providers.register({
    id: "claude-code",
    displayName: "Claude Code",
    icon: "./icons/claude-code.svg",
    strings: {
      signInHint: "Run `claude` on the machine to sign in.",
      expiredHint: "Your Claude session expired. Run `claude`, then reload.",
      installUrl: "https://claude.com/claude-code",
      brandPrefix: "Claude ",
      planModeCopy:
        "Claude Code will plan without normal full-access execution.",
      iconTint: { light: "#D97757", dark: "#D97757" },
    },
    ...CLAUDE_NATIVE_ROOTS_DECLARATION,
    maintenance: { health: true, usage: true, installation: true },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: true,
      fork: "checkpoint",
      supportsManualCompaction: true,
      resumesInNewFolder: true,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      permissionModes: ["accept-edits", "auto", "full"],
      reasoningLevels: ["low", "medium", "high", "xhigh", "ultracode", "max"],
    },
    reasoningLevels: CLAUDE_REASONING_LEVELS,
    composerActions: ["plan"],
    // `provider models claude-code --restart` lists with a fresh CLI after an upgrade (#5223).
    experimental_modelDiscoveryRestart: true,
    env: {
      passthrough: ["ROOM_CLAUDE_CODE_EXECUTABLE", "BB_CLAUDE_CODE_EXECUTABLE"],
    },
    models: {
      scope: "host",
      fallback: buildFallbackModels(),
    },
    deriveProviderOptions({ promptMode, settings }) {
      return {
        memoryEnabled: settings.memoryEnabled !== false,
        providerSubagentsEnabled: settings.subagentsDisabled !== true,
        workflowsEnabled: settings.workflowsDisabled !== true,
        chromeEnabled: settings.chromeEnabled === true,
        claudeAiConnectorsEnabled: settings.claudeAiConnectorsEnabled === true,
        ...(promptMode === "plan" ? { claudeCodePermissionMode: "plan" } : {}),
      };
    },
  });
}

export default function plugin(room: RoomPluginApi): void {
  registerUsageSource(room);
  room.agents.configure(({ provider }) => ({
    tools: [],
    skills: provider.id === "claude-code" ? ["claude-code-provider"] : [],
  }));
  room.experimental_aiServices.register({
    id: "claude-code",
    displayName: "Claude Code",
    kinds: ["inference"],
  });
  registerClaudeAccountRpc(room);
  room.settings.define(CLAUDE_SETTINGS_SCHEMA);
  registerClaudeProvider(room);
}
