import type {
  ClientTurnRequestId,
  DynamicTool,
  InstructionMode,
  JsonObject,
  PromptInput,
  PromptMode,
  ReasoningLevel,
  RuntimePermissionPolicy,
  ServiceTier,
} from "@cloudroom/domain";
import type {
  AgentRuntimeBridgeLaunch,
  AgentRuntimeSkillRoot,
} from "./types.js";

export interface CreateBridgeAdapterOptions {
  additionalWorkspaceWriteRoots: readonly string[];
  bridgeLaunch: AgentRuntimeBridgeLaunch;
  bridgeBundleDir?: string;
  bridgeNodeEnv?: Record<string, string>;
  bridgeNodeExecutablePath?: string;
  /** The bridge's temp folder, which the runtime removes after it exits. */
  bridgeTempDir?: string;
}

export type ProviderExecutionContext = {
  model?: string;
  serviceTier?: ServiceTier;
  reasoningLevel?: ReasoningLevel;
  promptMode?: PromptMode;
  providerOptions: JsonObject;
  instructions?: string;
  envVars?: Record<string, string>;
} & RuntimePermissionPolicy;

export type AdapterCommand =
  | {
      type: "skills/configure";
      skillRoots: readonly AgentRuntimeSkillRoot[];
    }
  | {
      type: "model/list";
      cwd?: string;
      fresh?: boolean;
      env?: Record<string, string>;
    }
  | { type: "provider/health"; cwd?: string }
  | { type: "provider/usage"; cwd?: string }
  | {
      type: "provider/installation/status";
      cwd?: string;
      requirement?: "thread_rewind";
    }
  | {
      type: "provider/installation/run";
      action: "install" | "update";
      cwd?: string;
    }
  | {
      type: "thread/start";
      threadId: string;
      cwd: string;
      replacesProviderThreadId?: string;
      options: ProviderExecutionContext;
      dynamicTools?: DynamicTool[];
      disallowedTools?: readonly string[];
      instructionMode: InstructionMode;
    }
  | {
      type: "thread/resume";
      threadId: string;
      cwd: string;
      providerThreadId: string;
      options: ProviderExecutionContext;
      dynamicTools?: DynamicTool[];
      disallowedTools?: readonly string[];
      instructionMode: InstructionMode;
    }
  | {
      type: "thread/fork";
      threadId: string;
      cwd: string;
      sourceProviderThreadId: string;
      sourceProviderCheckpointId?: string;
      replacesProviderThreadId?: string;
      options: ProviderExecutionContext;
      dynamicTools?: DynamicTool[];
      disallowedTools?: readonly string[];
      instructionMode: InstructionMode;
    }
  | {
      type: "turn/start";
      threadId: string;
      providerThreadId: string;
      input: PromptInput[];
      clientRequestId: ClientTurnRequestId;
      options: ProviderExecutionContext;
    }
  | {
      type: "turn/steer";
      threadId: string;
      providerThreadId: string;
      expectedTurnId: string;
      input: PromptInput[];
      clientRequestId: ClientTurnRequestId;
      options: ProviderExecutionContext;
      interrupt?: boolean;
    }
  | {
      type: "thread/stop";
      threadId: string;
      providerThreadId: string;
      activeTurnId: string | null;
      keepSession?: boolean;
    }
  | {
      type: "thread/discard";
      threadId: string;
      providerThreadId: string;
    }
  | {
      type: "thread/goal/clear";
      threadId: string;
      providerThreadId: string;
    }
  | {
      type: "thread/goal/set";
      threadId: string;
      providerThreadId: string;
      status?: "active" | "paused";
      objective?: string;
    }
  | {
      type: "thread/name/set";
      threadId: string;
      providerThreadId: string;
      title: string;
    }
  | {
      type: "thread/archive";
      threadId: string;
      providerThreadId: string;
    }
  | {
      type: "thread/unarchive";
      threadId: string;
      providerThreadId: string;
    };
