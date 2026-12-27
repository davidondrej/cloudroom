import type { RoomPluginApi } from "@cloudroom/plugin-sdk";

const levels = ["none", "low", "medium", "high", "xhigh", "max"] as const;

/** A0 Lite (docs/adr/20261219-123000-a0-lite-in-local-and-cloud.md) on the shared ACP bridge; host.ts adds what its ACP lacks. */
export default function plugin(room: RoomPluginApi): void {
  room.providers.register({
    id: "acp-a0lite",
    displayName: "A0 Lite",
    family: "acp",
    icon: "provider-a0lite/a0lite",
    strings: {
      signInHint:
        "Run `a0lite provider` on the machine to choose a provider and a model.",
      expiredHint:
        "A0 Lite's provider refused the sign-in. Run `a0lite provider`, then reload.",
      signInCommand: "a0lite provider",
      installUrl: "https://github.com/agent0ai/a0lite",
    },
    experimental_visibility: "installed",
    experimental_nativeSkillRoots: {
      user: [
        { path: ".agents/skills" },
        { path: ".a0lite/config/.a0lite/skills" },
      ],
      project: [
        { path: ".agents/skills", ancestors: true },
        { path: ".a0lite/skills", ancestors: true },
      ],
    },
    experimental_bridgeOptions: {
      acpProviderId: "acp-a0lite",
      acpMinimumVersion: "0.16.0",
      acpInstaller: {
        scriptUrl: "https://a0lite.agent-zero.ai/install.sh",
        args: [],
      },
      acpLaunchSpec: {
        displayName: "A0 Lite",
        command: "a0lite",
        args: ["acp"],
        env: { CLOUDROOM_A0LITE: "1" },
        nativeReasoning: {
          configId: "effort",
          supportedLevels: [...levels],
          defaultLevel: "medium",
        },
      },
    },
    models: { scope: "host" },
    experimental_modelDiscoveryRestart: true,
    // Target-side bridge checks disable installation on Windows (A0 Lite runs only inside WSL there).
    maintenance: {
      health: true,
      usage: false,
      installation: true,
    },
    capabilities: {
      supportsServiceTier: false,
      supportsNativeUserQuestion: false,
      supportsManualCompaction: true,
      supportsThreadArchive: false,
      supportsThreadRename: false,
      fork: "none",
      permissionModes: ["full"], // A0 Lite never asks before it runs a command.
      reasoningLevels: levels,
    },
    composerActions: [],
  });
}
