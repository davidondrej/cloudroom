import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { codexExtensionKinds } from "./src/extension-kinds.js";
import { CODEX_NATIVE_ROOTS_DECLARATION } from "./src/native-roots.js";
import { registerUsageSource } from "./src/usage-source.js";

const CODEX_PROVIDER_ID = "codex";

const CODEX_REASONING_DESCRIPTORS = [
  { id: "low", label: "Low" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "xhigh", label: "Extra High" },
  { id: "max", label: "Max" },
  {
    id: "ultra",
    label: "Ultra",
    description: "Max effort plus automatic task delegation.",
  },
  {
    id: "persistent",
    label: "Persistent",
    description: "Keep working for hours on one request. May use more tokens.",
  },
] as const;

const CODEX_SERVICE_TIER_DESCRIPTORS = [
  { id: "default", label: "Default" },
  { id: "fast", label: "Fast" },
  { id: "ultrafast", label: "Ultra Fast" },
] as const;

export default function plugin(room: RoomPluginApi): void {
  registerUsageSource(room);

  // Attach the built-in Codex helper skill exclusively to Codex threads.
  room.agents.configure(({ provider }) => ({
    tools: [],
    skills: provider.id === CODEX_PROVIDER_ID ? ["codex-provider"] : [],
  }));

  room.experimental_aiServices.register({
    id: CODEX_PROVIDER_ID,
    displayName: "Codex (ChatGPT account or API key)",
    kinds: ["inference", "voice"],
  });

  room.settings.define({
    memoryEnabled: {
      type: "boolean",
      label: "Codex memory",
      description:
        "Allow Codex to recall existing memories and generate new memories from Cloudroom threads.",
      default: true,
    },
    subagentsDisabled: {
      type: "boolean",
      label: "Disable provider subagents",
      description:
        "Prevent Codex from starting native subagents so agents use Cloudroom for delegation.",
      default: false,
    },
  });

  room.providers.register({
    id: CODEX_PROVIDER_ID,
    displayName: "Codex",
    icon: "./icons/codex.svg",
    strings: {
      signInHint: "Run `codex` on the machine to sign in.",
      expiredHint: "Your Codex session expired. Run `codex`, then reload.",
      installUrl: "https://developers.openai.com/codex/cli",
      brandPrefix: "GPT-",
    },
    models: { scope: "host" },
    experimental_modelDiscoveryRestart: true,
    ...CODEX_NATIVE_ROOTS_DECLARATION,
    maintenance: { health: true, usage: true, installation: true },
    capabilities: {
      supportsServiceTier: true,
      supportsNativeUserQuestion: false,
      fork: "checkpoint",
      supportsManualCompaction: true,
      resumesInNewFolder: true,
      supportsThreadArchive: true,
      supportsThreadRename: true,
      permissionModes: ["accept-edits", "auto", "full"],
      reasoningLevels: CODEX_REASONING_DESCRIPTORS.map((entry) => entry.id),
    },
    reasoningLevels: [...CODEX_REASONING_DESCRIPTORS],
    serviceTiers: [...CODEX_SERVICE_TIER_DESCRIPTORS],
    composerActions: ["plan", "goal"],
    deriveProviderOptions: ({ settings }) => ({
      memoryEnabled: settings.memoryEnabled !== false,
      providerSubagentsEnabled: settings.subagentsDisabled !== true,
    }),
    extensionKinds: codexExtensionKinds,
  });
}
