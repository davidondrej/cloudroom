import { z } from "zod";
import type {
  PluginProviderCapabilities,
  PluginProviderReasoningLevel,
} from "@cloudroom/plugin-sdk";
import { experimental_acpLaunchSpecSchema } from "@cloudroom/plugin-sdk/provider-bridge/acp";
import type { AcpLaunchSpec } from "@cloudroom/plugin-sdk/provider-bridge/acp";
import type { AcpNativeRootsResolver } from "./native-roots/resolver.js";

export const ACP_FAMILY = "acp";

export function formatCustomAcpProviderId(slug: string): string {
  return `acp-${slug}`;
}

export type { AcpLaunchSpec };

export interface AcpAgentDefinition {
  id: string;
  displayName: string;
  icon?: string;
  launch: AcpLaunchSpec;
  dialect?: string;
  parameterizedModelPicker?: boolean;
  primaryModels?: readonly string[];
  reasoningProbePriorityModelIds?: readonly string[];
  visibility?: "always" | "installed";
  signInCommand?: string;
  installUrl?: string;
  iconTint?: { light: string; dark: string };
  supportsManualCompaction?: boolean;
  fork?: "none" | "tip";
  reasoningLevels?: readonly PluginProviderReasoningLevel[];
  /** Only the modes the agent itself enforces. Omitted = Manual and Full access. */
  permissionModes?: PluginProviderCapabilities["permissionModes"];
  providerUsage?: boolean;
  providerInstallation?: boolean;
  /** False hides the Standard/Fast toggle: the agent has no fast mode. */
  supportsServiceTier?: boolean;
  installer?:
    | {
        scriptUrl: string;
        scriptSha256?: string;
        powershellUrl?: string;
        powershellSha256?: string;
        args?: readonly string[];
        powershellArgs?: readonly string[];
        env?: Readonly<Record<string, string>>;
        powershellEnv?: Readonly<Record<string, string>>;
        httpsOnlyDownloads?: true;
        windowsNpmPackage?: string;
      }
    | { npmPackage: string };
  /** Older versions cannot run the ACP launch; thread start asks for an update. */
  minimumVersion?: string;
  /** Version installed by a pinned installer, exposed as latestVersion so Auto-update works. */
  pinnedVersion?: string;
  /** True for user-configured ACP agents not shipped by Cloudroom, so telemetry masks their names. */
  custom?: boolean;
  nativeRootsResolver?: AcpNativeRootsResolver;
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/u;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const launchSpecFields = experimental_acpLaunchSpecSchema.shape;

export const customAcpAgentSchema = z
  .object({
    id: z.string().regex(SLUG_PATTERN),
    displayName: z.string().min(1),
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string().regex(ENV_NAME_PATTERN), z.string()).default({}),
    cwd: z.string().min(1).optional(),
    dialect: z.string().min(1).optional(),
    modelCli: launchSpecFields.modelCli,
    reasoningCli: launchSpecFields.reasoningCli,
    nativeReasoning: launchSpecFields.nativeReasoning,
    nativeSkillRoots: launchSpecFields.nativeSkillRoots,
    permissionCli: launchSpecFields.permissionCli,
    permissionEnv: launchSpecFields.permissionEnv,
    supportsManualCompaction: z.boolean().default(false),
  })
  .strict();
export type CustomAcpAgent = z.infer<typeof customAcpAgentSchema>;

const CUSTOM_AGENT_GLYPH = "Toolbox";

export function customAcpAgentDefinition(
  agent: CustomAcpAgent,
  shipped?: AcpAgentDefinition,
): AcpAgentDefinition {
  const nativeSkillRoots =
    agent.nativeSkillRoots ?? shipped?.launch.nativeSkillRoots;
  return {
    id: formatCustomAcpProviderId(agent.id),
    displayName: agent.displayName,
    icon: CUSTOM_AGENT_GLYPH,
    launch: {
      displayName: agent.displayName,
      command: agent.command,
      args: [...agent.args],
      env: { ...agent.env },
      ...(agent.cwd === undefined ? {} : { cwd: agent.cwd }),
      ...(agent.modelCli === undefined ? {} : { modelCli: agent.modelCli }),
      ...(agent.reasoningCli === undefined
        ? {}
        : { reasoningCli: agent.reasoningCli }),
      ...(agent.nativeReasoning === undefined
        ? {}
        : { nativeReasoning: agent.nativeReasoning }),
      ...(nativeSkillRoots === undefined ? {} : { nativeSkillRoots }),
      ...(agent.permissionCli === undefined
        ? {}
        : { permissionCli: agent.permissionCli }),
      ...(agent.permissionEnv === undefined
        ? {}
        : { permissionEnv: agent.permissionEnv }),
    },
    ...(agent.dialect === undefined ? {} : { dialect: agent.dialect }),
    ...(shipped?.nativeRootsResolver === undefined
      ? {}
      : { nativeRootsResolver: shipped.nativeRootsResolver }),
    ...(shipped?.permissionModes === undefined
      ? {}
      : { permissionModes: shipped.permissionModes }),
    visibility: "always",
    fork: "none",
    supportsManualCompaction: agent.supportsManualCompaction,
    ...(shipped === undefined ? { custom: true } : {}),
  };
}

export function parseCustomAcpAgents(args: {
  entries: readonly unknown[];
  reservedProviderIds: ReadonlySet<string>;
}): { agents: CustomAcpAgent[]; problems: string[] } {
  const agents: CustomAcpAgent[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of args.entries.entries()) {
    const parsed = customAcpAgentSchema.safeParse(entry);
    if (!parsed.success) {
      problems.push(
        `entry ${index} is not a valid agent: ${parsed.error.message}`,
      );
      continue;
    }
    const providerId = formatCustomAcpProviderId(parsed.data.id);
    if (args.reservedProviderIds.has(providerId)) {
      problems.push(
        `agent "${parsed.data.id}" resolves to built-in provider "${providerId}"`,
      );
      continue;
    }
    if (seen.has(providerId)) {
      problems.push(`agent "${parsed.data.id}" is configured more than once`);
      continue;
    }
    const launch = experimental_acpLaunchSpecSchema.safeParse(
      customAcpAgentDefinition(parsed.data).launch,
    );
    if (!launch.success) {
      problems.push(
        `agent "${parsed.data.id}" does not produce a launch the bridge accepts: ${launch.error.message}`,
      );
      continue;
    }
    seen.add(providerId);
    agents.push(parsed.data);
  }
  return { agents, problems };
}
