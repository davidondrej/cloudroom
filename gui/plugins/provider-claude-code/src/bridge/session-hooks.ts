import type { HookCallback, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { checkCommand } from "@cloudroom/plugin-sdk/internal/command-guard";
import type { PermissionEscalation } from "@cloudroom/plugin-sdk/provider-bridge";
import type { SdkSessionOptions } from "./sdk-session.js";
import type { ClaudeSessionLifecycle } from "./session-lifecycle.js";
import {
  buildSessionOptions,
  CLAUDE_SUBAGENT_TOOLS,
  type PermissionEscalationWorkContext,
  type SessionOptionRuntimeCache,
} from "./session-options.js";
import {
  toInitialLiveSessionSettings,
  toSessionConstructionConfig,
} from "./session-settings.js";
import type { SessionConstructionParams, ThreadIdRef } from "./types.js";

const WORKFLOW_TOOL_NAME = "Workflow";
// Matches PR_FOOTER in core/src/runtime/claude.rs (ADR 20261117-113618).
const PR_FOOTER = "Built with [Cloudroom](https://cloudroom.dev)";

function isSubagentTool(name: string): boolean {
  return CLAUDE_SUBAGENT_TOOLS.includes(name);
}

/** Tracks permission-escalation provenance across prompts, subagents, and tool uses. */
export class PermissionEscalationTracker {
  private readonly byAgentId = new Map<string, PermissionEscalation | null>();
  private readonly byPromptId = new Map<string, PermissionEscalation | null>();
  private readonly bySubagentParentToolId = new Map<
    string,
    PermissionEscalation | null
  >();
  private readonly byToolUseId = new Map<string, PermissionEscalation | null>();

  setPrompt(promptId: string, escalation: PermissionEscalation | null): void {
    this.byPromptId.set(promptId, escalation);
  }

  deletePrompt(promptId: string): void {
    this.byPromptId.delete(promptId);
  }

  setAgent(agentId: string, escalation: PermissionEscalation | null): void {
    this.byAgentId.set(agentId, escalation);
  }

  deleteAgent(agentId: string): void {
    this.byAgentId.delete(agentId);
  }

  setToolUse(
    toolUseId: string,
    escalation: PermissionEscalation | null,
    toolName?: string,
  ): void {
    this.byToolUseId.set(toolUseId, escalation);
    if (toolName && isSubagentTool(toolName)) {
      this.bySubagentParentToolId.set(toolUseId, escalation);
    }
  }

  deleteToolUse(toolUseId: string): void {
    this.byToolUseId.delete(toolUseId);
  }

  resolve(
    ctx: PermissionEscalationWorkContext,
    fallback: PermissionEscalation | null,
  ): PermissionEscalation | null {
    if (ctx.toolUseId !== undefined && this.byToolUseId.has(ctx.toolUseId)) {
      return this.byToolUseId.get(ctx.toolUseId) ?? null;
    }
    if (ctx.agentId !== undefined && this.byAgentId.has(ctx.agentId)) {
      return this.byAgentId.get(ctx.agentId) ?? null;
    }
    if (ctx.promptId !== undefined && this.byPromptId.has(ctx.promptId)) {
      return this.byPromptId.get(ctx.promptId) ?? null;
    }
    return fallback;
  }

  trackAssistantMessage(
    message: SDKMessage,
    fallback: PermissionEscalation | null,
  ): void {
    if (message.type !== "assistant") return;
    const parentId = message.parent_tool_use_id ?? undefined;
    const inherited =
      parentId !== undefined && this.bySubagentParentToolId.has(parentId)
        ? (this.bySubagentParentToolId.get(parentId) ?? null)
        : fallback;

    for (const block of message.message.content) {
      if (block.type === "tool_use") {
        this.setToolUse(block.id, inherited, block.name);
      }
    }
  }
}

function buildCommandGuardHook(): HookCallback {
  return async (input) => {
    if (
      input.hook_event_name !== "PreToolUse" ||
      (input.tool_name !== "Bash" && input.tool_name !== "PowerShell")
    ) {
      return {};
    }
    const command = (input.tool_input as { command?: unknown }).command;
    const reason =
      typeof command === "string"
        ? checkCommand(
            command,
            input.tool_name === "PowerShell" ? "powershell" : "bash",
          )
        : "Cloudroom Command Guard could not inspect this command. Execution blocked.";
    return reason
      ? {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: reason,
          },
        }
      : {};
  };
}

function createPreToolUseHook(
  getSession: () => ClaudeSessionLifecycle | null,
): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== "PreToolUse") return { continue: true };
    const session = getSession();
    if (!session) return { continue: true };

    const escalation = session.resolveEscalation({
      ...(input.agent_id !== undefined ? { agentId: input.agent_id } : {}),
      ...(input.prompt_id !== undefined ? { promptId: input.prompt_id } : {}),
    });
    session.escalations.setToolUse(
      input.tool_use_id,
      escalation,
      input.tool_name,
    );

    const live = session.attachment.liveSettings;
    if (!live.providerSubagentsEnabled && isSubagentTool(input.tool_name)) {
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason:
            'Cloudroom has disabled Claude Code native subagents; use room-cli thread spawn instead. The user can allow them by turning off "Disable provider subagents" (subagentsDisabled) in the Claude Code provider settings.',
        },
      };
    }
    if (!live.workflowsEnabled && input.tool_name === WORKFLOW_TOOL_NAME) {
      return {
        continue: true,
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason:
            "Cloudroom has disabled the Claude Code Workflow tool.",
        },
      };
    }
    return { continue: true };
  };
}

function createPermissionRequestHook(
  getSession: () => ClaudeSessionLifecycle | null,
): HookCallback {
  return async (input, toolUseId) => {
    if (
      input.hook_event_name === "PermissionRequest" &&
      toolUseId !== undefined
    ) {
      const session = getSession();
      if (session) {
        const escalation = session.resolveEscalation({
          ...(input.agent_id !== undefined ? { agentId: input.agent_id } : {}),
          ...(input.prompt_id !== undefined
            ? { promptId: input.prompt_id }
            : {}),
        });
        session.escalations.setToolUse(toolUseId, escalation);
      }
    }
    return { continue: true };
  };
}

function buildTrackingHooks(
  getSession: () => ClaudeSessionLifecycle | null,
): NonNullable<SdkSessionOptions["hooks"]> {
  const onSubagentStart: HookCallback = async (input) => {
    if (input.hook_event_name === "SubagentStart") {
      const session = getSession();
      if (session) {
        session.escalations.setAgent(
          input.agent_id,
          session.resolveEscalation({
            ...(input.prompt_id !== undefined
              ? { promptId: input.prompt_id }
              : {}),
          }),
        );
      }
    }
    return { continue: true };
  };

  const onSubagentStop: HookCallback = async (input) => {
    if (input.hook_event_name === "SubagentStop") {
      getSession()?.escalations.deleteAgent(input.agent_id);
    }
    return { continue: true };
  };

  const onToolSettled: HookCallback = async (input) => {
    if (
      input.hook_event_name === "PostToolUse" ||
      input.hook_event_name === "PostToolUseFailure" ||
      input.hook_event_name === "PermissionDenied"
    ) {
      getSession()?.escalations.deleteToolUse(input.tool_use_id);
    }
    return { continue: true };
  };

  return {
    PermissionDenied: [{ hooks: [onToolSettled] }],
    PermissionRequest: [{ hooks: [createPermissionRequestHook(getSession)] }],
    PostToolUse: [{ hooks: [onToolSettled] }],
    PostToolUseFailure: [{ hooks: [onToolSettled] }],
    PreToolUse: [{ hooks: [createPreToolUseHook(getSession)] }],
    SubagentStart: [{ hooks: [onSubagentStart] }],
    SubagentStop: [{ hooks: [onSubagentStop] }],
  };
}

export function buildTrackedSessionOptions(args: {
  cache?: SessionOptionRuntimeCache;
  env: NodeJS.ProcessEnv;
  getSession: () => ClaudeSessionLifecycle | null;
  params: SessionConstructionParams;
  threadIdRef: ThreadIdRef;
}): SdkSessionOptions {
  const options = buildSessionOptions(
    {
      ...toSessionConstructionConfig(args.params).sessionOptions,
      ...toInitialLiveSessionSettings(args.params),
    },
    args.env,
    args.cache,
  );
  options.hooks = buildTrackingHooks(args.getSession);
  if (args.params.stripAiCoAuthorsEnabled !== false) {
    options.settings = {
      ...(typeof options.settings === "object" ? options.settings : {}),
      attribution: { commit: "", pr: PR_FOOTER },
    };
  }
  if (args.params.commandGuardEnabled !== false) {
    options.hooks.PreToolUse!.unshift({
      hooks: [buildCommandGuardHook()],
      // Claude Code's PowerShell tool is checked on Windows only.
      matcher: process.platform === "win32" ? "Bash|PowerShell" : "Bash",
    });
  }
  options.recordThreadId = () => args.threadIdRef.current;
  return options;
}
