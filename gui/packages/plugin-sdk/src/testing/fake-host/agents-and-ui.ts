import {
  deepFreezePluginMetadata,
  validatePluginMetadata,
} from "@cloudroom/domain";
import type {
  JsonValue,
  PluginAgentConfigurationContext,
  PluginAgentToolContext,
  PluginAgentToolResult,
  PluginAgents,
  PluginInteractionRequest,
  PluginInteractionResult,
  PluginRowPresentation,
  PluginUi,
} from "@cloudroom/plugin-sdk";
import {
  normalizeAgentToolRegistration,
  normalizeInteractionRequest,
  normalizeMentionProviderRegistration,
  normalizePluginAgentConfiguration,
} from "../../internal/host-policy.js";
import { formatError, type FakeHostState } from "./state.js";
import type { FakeAgentToolRecord } from "./types.js";

export function buildAgentsApi(state: FakeHostState): PluginAgents {
  return {
    configure(provider) {
      state.assertLive();
      if (state.agentConfigurationProvider !== null) {
        throw new Error("agent configuration is already registered");
      }
      if (typeof provider !== "function") {
        throw new Error(
          "configure requires a provider function (context) => ({ tools, skills, instructions? })",
        );
      }
      state.agentConfigurationProvider = provider;
    },
    contributeInstructions(provider) {
      state.assertLive();
      if (state.instructionProvider !== null) {
        throw new Error("agent instructions are already registered");
      }
      if (typeof provider !== "function") {
        throw new Error(
          "contributeInstructions requires a provider function (ctx) => string | null",
        );
      }
      state.instructionProvider = provider;
    },
    registerTool(tool: {
      name: string;
      description: string;
      instructions?: string;
      presentation?: PluginRowPresentation;
      parameters: unknown;
      execute(
        params: never,
        ctx: PluginAgentToolContext,
      ): PluginAgentToolResult | Promise<PluginAgentToolResult>;
    }) {
      state.assertLive();
      const record = normalizeAgentToolRegistration({
        pluginId: state.pluginId,
        declaredIconNames: state.declaredIconNames,
        tool,
      });
      if (state.agentTools.some((existing) => existing.name === record.name)) {
        throw new Error(`tool "${record.name}" is already registered`);
      }
      state.agentTools.push(record);
    },
  };
}

export async function invokeFakeAgentTool(
  state: FakeHostState,
  name: string,
  input: unknown,
  ctx?: Partial<PluginAgentToolContext>,
): Promise<PluginAgentToolResult> {
  const tool = state.agentTools.find((entry) => entry.name === name);
  if (tool === undefined) {
    throw new Error(`no agent tool "${name}" is registered`);
  }
  const parsed = tool.parse(input);
  if (!parsed.ok) {
    throw new Error(`tool "${name}" arguments are invalid: ${parsed.error}`);
  }
  return tool.execute(parsed.value, {
    threadId: ctx?.threadId ?? "thread-test",
    projectId: ctx?.projectId ?? "project-test",
    signal: ctx?.signal ?? new AbortController().signal,
  });
}

export async function evaluateFakeAgentConfiguration(
  state: FakeHostState,
  context: PluginAgentConfigurationContext,
): Promise<{
  tools: FakeAgentToolRecord[];
  skills: string[];
  instructions: string | null;
}> {
  if (state.agentConfigurationProvider === null) {
    return {
      tools: [...state.agentTools],
      skills: [...state.agentSkillIds],
      instructions: null,
    };
  }
  const pluginMetadata = deepFreezePluginMetadata(
    validatePluginMetadata(context.pluginMetadata ?? {}),
  );
  try {
    const normalized = normalizePluginAgentConfiguration({
      knownSkillIds: new Set(state.agentSkillIds),
      knownToolIds: new Set(state.agentTools.map((tool) => tool.name)),
      pluginId: state.pluginId,
      value: state.agentConfigurationProvider({ ...context, pluginMetadata }),
    });
    const allowed = new Set(normalized.toolIds);
    const tools = state.agentTools
      .filter((tool) => allowed.has(tool.name))
      .map((tool) => {
        const overrideSchema = normalized.toolParameterOverrides.get(tool.name);
        return overrideSchema === undefined
          ? tool
          : { ...tool, inputSchema: overrideSchema };
      });
    return {
      tools,
      skills: normalized.skillIds,
      instructions: normalized.instructions,
    };
  } catch (error) {
    state.emitLog("warn", `agent configure failed: ${formatError(error)}`);
    return { tools: [], skills: [], instructions: null };
  }
}

export function buildUiApi(state: FakeHostState): PluginUi {
  return {
    requestInput(request, requestOptions) {
      state.assertLive();
      const normalized = normalizeInteractionRequest(request);
      const storedRequest: PluginInteractionRequest = {
        threadId: normalized.threadId,
        rendererId: normalized.rendererId,
        title: normalized.title,
        payload: normalized.payload,
        timeoutMs: normalized.timeoutMs,
        ...(normalized.presentation === null
          ? {}
          : { presentation: normalized.presentation }),
        ...(normalized.describeSubmission === null
          ? {}
          : { describeSubmission: normalized.describeSubmission }),
      };
      const id = `fake-interaction-${state.nextInteractionSeq++}`;
      return new Promise<PluginInteractionResult>((resolve) => {
        const onAbort = (): void => {
          const entry = state.pendingInteractions.get(id);
          if (entry === undefined) return;
          clearTimeout(entry.timer);
          state.pendingInteractions.delete(id);
          resolve({ outcome: "cancelled", reason: "request-aborted" });
        };
        requestOptions?.signal?.addEventListener("abort", onAbort, {
          once: true,
        });
        const timer = setTimeout(() => {
          state.pendingInteractions.delete(id);
          resolve({ outcome: "cancelled", reason: "timeout" });
        }, normalized.timeoutMs);
        state.pendingInteractions.set(id, {
          request: storedRequest,
          resolve,
          timer,
        });
      });
    },
    registerMentionProvider(provider) {
      state.assertLive();
      state.mentionProviders.push(
        normalizeMentionProviderRegistration(provider, state.mentionProviders),
      );
    },
  };
}

export function settlePendingInteraction(
  state: FakeHostState,
  id: string,
  outcome:
    | { outcome: "submitted"; value: JsonValue }
    | { outcome: "cancelled"; reason: "user" },
): void {
  const entry = state.pendingInteractions.get(id);
  if (entry === undefined) {
    throw new Error(`no pending interaction "${id}"`);
  }
  clearTimeout(entry.timer);
  state.pendingInteractions.delete(id);
  entry.resolve(outcome);
}
