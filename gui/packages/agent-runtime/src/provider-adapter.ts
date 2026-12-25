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

export type ProviderExecutionContext = RuntimePermissionPolicy & {
  envVars?: Record<string, string>;
  instructions?: string;
  model?: string;
  promptMode?: PromptMode;
  providerOptions: JsonObject;
  reasoningLevel?: ReasoningLevel;
  serviceTier?: ServiceTier;
};

interface SessionOpenFields {
  cwd: string;
  disallowedTools?: readonly string[];
  dynamicTools?: DynamicTool[];
  instructionMode: InstructionMode;
  options: ProviderExecutionContext;
  threadId: string;
}

interface ExistingThreadTarget {
  providerThreadId: string;
  threadId: string;
}

interface TurnSubmissionFields extends ExistingThreadTarget {
  clientRequestId: ClientTurnRequestId;
  input: PromptInput[];
  options: ProviderExecutionContext;
}

type ProviderQueryCommand =
  | {
      type: "skills/configure";
      skillRoots: readonly AgentRuntimeSkillRoot[];
    }
  | {
      type: "model/list";
      cwd?: string;
      env?: Record<string, string>;
      fresh?: boolean;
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
    };

type SessionLifecycleCommand =
  | (SessionOpenFields & {
      type: "thread/start";
      replacesProviderThreadId?: string;
    })
  | (SessionOpenFields & {
      type: "thread/resume";
      providerThreadId: string;
    })
  | (SessionOpenFields & {
      type: "thread/fork";
      replacesProviderThreadId?: string;
      sourceProviderCheckpointId?: string;
      sourceProviderThreadId: string;
    });

type ThreadControlCommand =
  | (TurnSubmissionFields & { type: "turn/start" })
  | (TurnSubmissionFields & {
      type: "turn/steer";
      expectedTurnId: string;
      interrupt?: boolean;
    })
  | (ExistingThreadTarget & {
      type: "thread/stop";
      activeTurnId: string | null;
      keepSession?: boolean;
    })
  | (ExistingThreadTarget & { type: "thread/discard" })
  | (ExistingThreadTarget & { type: "thread/goal/clear" })
  | (ExistingThreadTarget & {
      type: "thread/goal/set";
      objective?: string;
      status?: "active" | "paused";
    })
  | (ExistingThreadTarget & { type: "thread/name/set"; title: string })
  | (ExistingThreadTarget & { type: "thread/archive" })
  | (ExistingThreadTarget & { type: "thread/unarchive" });

export type AdapterCommand =
  | ProviderQueryCommand
  | SessionLifecycleCommand
  | ThreadControlCommand;
