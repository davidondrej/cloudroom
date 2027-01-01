import type { ToolCallResponse } from "@cloudroom/domain";
import type { HostDaemonContributedEnvEntry } from "@cloudroom/host-daemon-contract";
import type { ExperimentalPluginProviderEnvContext } from "@cloudroom/plugin-sdk";
import type {
  PluginAgentConfigurationContext,
  PluginAgentToolContext,
  PluginAgentToolRecord,
} from "./plugin-api.js";
import type {
  PluginAgentToolContribution,
  PluginMentionResolveResult,
  PluginService,
  PluginSkillRootContribution,
} from "./plugin-service.js";

type PluginAgentBridge = Pick<
  PluginService,
  | "listSkillRootContributions"
  | "listAgentTools"
  | "listInstructionContributions"
  | "findAgentTool"
  | "invokeAgentTool"
  | "resolveMention"
> &
  Partial<
    Pick<
      PluginService,
      | "resolveAgentConfiguration"
      | "resolveProviderEnv"
      | "resolveProviderEnvHealth"
    >
  >;

let activeBridge: PluginAgentBridge | undefined;

export function setPluginAgentContributions(
  next: PluginAgentBridge | undefined,
): void {
  activeBridge = next;
}

export function getPluginSkillRootContributions(): PluginSkillRootContribution[] {
  return activeBridge ? activeBridge.listSkillRootContributions() : [];
}

export function listPluginAgentTools(): PluginAgentToolContribution[] {
  return activeBridge ? activeBridge.listAgentTools() : [];
}

export function listPluginInstructionContributions() {
  return activeBridge ? activeBridge.listInstructionContributions() : [];
}

export function findPluginAgentTool(
  name: string,
): { pluginId: string; record: PluginAgentToolRecord } | undefined {
  return activeBridge?.findAgentTool(name);
}

export async function resolvePluginAgentConfiguration(args: {
  context: Omit<PluginAgentConfigurationContext, "pluginMetadata">;
  skillIdsByPlugin: ReadonlyMap<string, readonly string[]>;
  pluginId?: string;
}) {
  const bridge = activeBridge;
  if (!bridge?.resolveAgentConfiguration) {
    const tools = bridge ? bridge.listAgentTools() : [];
    return {
      tools:
        args.pluginId === undefined
          ? tools
          : tools.filter((entry) => entry.pluginId === args.pluginId),
      selectedSkillIdsByPlugin: new Map<string, ReadonlySet<string>>(),
      dynamicInstructions: [] as Array<{ pluginId: string; text: string }>,
    };
  }
  return bridge.resolveAgentConfiguration(args);
}

export async function resolvePluginProviderEnv(args: {
  providerId: string;
  context: ExperimentalPluginProviderEnvContext;
  pluginId?: string;
}): Promise<HostDaemonContributedEnvEntry[]> {
  const bridge = activeBridge;
  if (!bridge?.resolveProviderEnv) return [];
  const resolved = await bridge.resolveProviderEnv(args);
  return resolved.entries.map(({ name, value, source, reason }) => ({
    name,
    value,
    source,
    reason,
  }));
}

export async function resolvePluginProviderEnvHealth(args: {
  providerId: string;
  hostId: string;
}) {
  const bridge = activeBridge;
  if (!bridge?.resolveProviderEnvHealth) return null;
  return bridge.resolveProviderEnvHealth({
    providerId: args.providerId,
    context: { hostId: args.hostId },
  });
}

export async function resolvePluginMention(args: {
  pluginId: string;
  itemId: string;
  threadId?: string;
}): Promise<PluginMentionResolveResult> {
  const bridge = activeBridge;
  if (!bridge) {
    return {
      ok: false,
      error: "plugin mention resolution is unavailable on this server",
    };
  }
  return bridge.resolveMention(args);
}

export async function invokePluginAgentTool(
  tool: { pluginId: string; record: PluginAgentToolRecord },
  args: { input: unknown; ctx: PluginAgentToolContext },
): Promise<ToolCallResponse> {
  const bridge = activeBridge;
  if (!bridge) {
    return {
      success: false,
      contentItems: [
        { type: "inputText", text: `Unsupported tool: ${tool.record.name}` },
      ],
    };
  }
  return bridge.invokeAgentTool({
    pluginId: tool.pluginId,
    record: tool.record,
    input: args.input,
    ctx: args.ctx,
  });
}
