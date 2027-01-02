import type {
  PluginProviderCapabilities,
  PluginProviderDeclaration,
  PluginProviderStrings,
} from "@cloudroom/plugin-sdk";
import { ACP_FAMILY, type AcpAgentDefinition } from "./agents.js";

const ACP_BASE_CAPABILITIES: PluginProviderCapabilities = {
  supportsServiceTier: true,
  supportsNativeUserQuestion: false,
  supportsManualCompaction: false,
  supportsThreadArchive: false,
  supportsThreadRename: false,
  fork: "none",
  permissionModes: ["accept-edits", "full"],
  reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
};

const ACP_SERVICE_TIERS = [
  { id: "default", label: "Default" },
  { id: "fast", label: "Fast" },
] as const;

const DEFAULT_FORK = "none" as const;

// Grok (#1160), Cursor and Antigravity report a signed-out CLI as auth_required:
// the picker offers its login, then restarts discovery once the user signed in.
const SIGN_IN_DIALECTS = new Set(["grok", "cursor", "antigravity", "dsh"]);
function offersSignIn(agent: AcpAgentDefinition): boolean {
  return (
    agent.dialect !== undefined &&
    SIGN_IN_DIALECTS.has(agent.dialect) &&
    agent.signInCommand !== undefined
  );
}

function acpStrings(agent: AcpAgentDefinition): PluginProviderStrings {
  const signIn = agent.signInCommand;
  return {
    signInHint:
      signIn === undefined
        ? `Sign in to ${agent.displayName} on the machine, then reload.`
        : `Run \`${signIn}\` on the machine to sign in.`,
    expiredHint:
      signIn === undefined
        ? `Your ${agent.displayName} session expired. Sign in on the machine, then reload.`
        : `Your ${agent.displayName} session expired. Run \`${signIn}\`, then reload.`,
    ...(offersSignIn(agent) ? { signInCommand: signIn } : {}),
    installUrl: agent.installUrl ?? "https://agentclientprotocol.com",
    ...(agent.iconTint === undefined ? {} : { iconTint: agent.iconTint }),
  };
}

export function acpProviderDeclaration(
  agent: AcpAgentDefinition,
): PluginProviderDeclaration {
  return {
    id: agent.id,
    displayName: agent.displayName,
    family: ACP_FAMILY,
    ...(agent.icon === undefined ? {} : { icon: agent.icon }),
    strings: acpStrings(agent),
    ...(agent.supportsServiceTier === false
      ? {}
      : { serviceTiers: [...ACP_SERVICE_TIERS] }),
    ...(agent.visibility === undefined
      ? {}
      : { experimental_visibility: agent.visibility }),
    ...(agent.launch.nativeSkillRoots === undefined
      ? {}
      : {
          experimental_nativeSkillRoots: {
            user: [...agent.launch.nativeSkillRoots.user],
            project: [...agent.launch.nativeSkillRoots.project],
          },
        }),
    ...(agent.nativeRootsResolver === undefined
      ? {}
      : { experimental_resolvesNativeRoots: true }),
    experimental_bridgeOptions: {
      ...(agent.dialect === undefined ? {} : { acpDialect: agent.dialect }),
      acpProviderId: agent.id,
      // The bridge runs it with the CLI's full path when that folder is off PATH,
      // like Grok's %USERPROFILE%\.grok\bin on Windows.
      ...(offersSignIn(agent) ? { acpLoginCommand: agent.signInCommand } : {}),
      ...(agent.parameterizedModelPicker === true
        ? { parameterizedModelPicker: true }
        : {}),
      ...(agent.primaryModels === undefined
        ? {}
        : { primaryModels: [...agent.primaryModels] }),
      ...(agent.reasoningProbePriorityModelIds === undefined
        ? {}
        : {
            reasoningProbePriorityModelIds: [
              ...agent.reasoningProbePriorityModelIds,
            ],
          }),
      ...(agent.installer === undefined
        ? {}
        : {
            acpInstaller:
              "npmPackage" in agent.installer
                ? { npmPackage: agent.installer.npmPackage }
                : {
                    scriptUrl: agent.installer.scriptUrl,
                    ...(agent.installer.scriptSha256 === undefined
                      ? {}
                      : { scriptSha256: agent.installer.scriptSha256 }),
                    ...(agent.installer.powershellUrl === undefined
                      ? {}
                      : { powershellUrl: agent.installer.powershellUrl }),
                    ...(agent.installer.powershellSha256 === undefined
                      ? {}
                      : { powershellSha256: agent.installer.powershellSha256 }),
                    args: [...(agent.installer.args ?? [])],
                    ...(agent.installer.powershellArgs === undefined
                      ? {}
                      : {
                          powershellArgs: [...agent.installer.powershellArgs],
                        }),
                    ...(agent.installer.env === undefined
                      ? {}
                      : { env: { ...agent.installer.env } }),
                    ...(agent.installer.powershellEnv === undefined
                      ? {}
                      : {
                          powershellEnv: { ...agent.installer.powershellEnv },
                        }),
                    ...(agent.installer.httpsOnlyDownloads === undefined
                      ? {}
                      : { httpsOnlyDownloads: true }),
                    ...(agent.installer.windowsNpmPackage === undefined
                      ? {}
                      : {
                          windowsNpmPackage: agent.installer.windowsNpmPackage,
                        }),
                  },
          }),
      ...(agent.minimumVersion === undefined
        ? {}
        : { acpMinimumVersion: agent.minimumVersion }),
      ...(agent.pinnedVersion === undefined
        ? {}
        : { acpPinnedVersion: agent.pinnedVersion }),
      ...(agent.custom === true ? { customAgent: true } : {}),
      acpLaunchSpec: { ...agent.launch },
    },
    // A project's opencode.json can hide providers, so OpenCode and its fork Kilo list models per project (#1236).
    models: { scope: agent.dialect === "opencode" ? "workspace" : "host" },
    // Every ACP bridge caches its agent's models, so `--restart` is how a
    // signed-in agent or an edited agent config (opencode.json) shows (#1236).
    experimental_modelDiscoveryRestart: true,
    maintenance: {
      health: true,
      usage: agent.providerUsage === true,
      installation:
        agent.providerInstallation === true || agent.installer !== undefined,
    },
    capabilities: {
      ...ACP_BASE_CAPABILITIES,
      supportsServiceTier: agent.supportsServiceTier ?? true,
      fork: agent.fork ?? DEFAULT_FORK,
      permissionModes: [
        ...(agent.permissionModes ?? ACP_BASE_CAPABILITIES.permissionModes),
      ],
      ...(agent.supportsManualCompaction === true
        ? { supportsManualCompaction: true }
        : {}),
      reasoningLevels:
        agent.reasoningLevels === undefined
          ? [...ACP_BASE_CAPABILITIES.reasoningLevels]
          : [...agent.reasoningLevels],
    },
    composerActions: [],
  };
}
