import type {
  BridgeToolCallRequest,
  PermissionEscalation,
  ReasoningLevel,
  createBridgeIo,
  turnStartParamsSchema as canonicalTurnStartParamsSchema,
  turnSteerParamsSchema as canonicalTurnSteerParamsSchema,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { z } from "zod";
import type { ClaudePermissionMode } from "../interactive-contract.js";
import type {
  ThreadForkParams,
  ThreadResumeParams,
  ThreadStartParams,
} from "./commands.js";
import type { SdkSessionOptions } from "./sdk-session.js";
import type { ClaudeSessionLifecycle } from "./session-lifecycle.js";
import type { BuildSessionOptionsArgs } from "./session-options.js";
import type { UnsavedClaudeSession } from "./unsaved-sessions.js";

export interface BridgeEventNotification {
  id?: string | number;
  jsonrpc: "2.0";
  method: string;
  params: Record<string, unknown>;
}

export type BridgeOutboundMessage =
  | BridgeEventNotification
  | BridgeToolCallRequest;

export type BridgeIoChannel = ReturnType<
  typeof createBridgeIo<BridgeOutboundMessage>
>;

export interface ThreadIdRef {
  current: string;
}

export interface ClaudeSessionRestart {
  reason: string;
  showRuntimeNote: boolean;
}

export interface SettingsRestartRequest extends ClaudeSessionRestart {
  mode: "replace" | "ifUnset";
}

export interface ClaudeLiveSessionSettings {
  autoCompactWindow?: string;
  memoryEnabled: boolean;
  model?: string;
  providerSubagentsEnabled: boolean;
  reasoningLevel?: ReasoningLevel;
  workflowsEnabled: boolean;
}

export interface SessionConstructionConfig {
  config: ThreadResumeParams["config"];
  dynamicTools: ThreadResumeParams["dynamicTools"];
  sessionOptions: Omit<
    BuildSessionOptionsArgs,
    "memoryEnabled" | "model" | "reasoningLevel" | "workflowsEnabled"
  >;
}

export type SessionConstructionParams =
  | ThreadStartParams
  | ThreadResumeParams
  | ThreadForkParams;

export interface ThreadAttachment {
  approvedPlanPermissionMode: ClaudePermissionMode;
  closing: boolean;
  envSignature: string;
  liveSettings: ClaudeLiveSessionSettings;
  permissionEscalation: PermissionEscalation | null;
  permissionMode: ClaudePermissionMode;
  providerThreadId?: string;
  residentSession: ClaudeSessionLifecycle | null;
  /** Hosts approved via "Allow for session" on SandboxNetworkAccess asks (#3082). */
  sandboxNetworkHosts: Set<string>;
  sessionConstructionConfig: SessionConstructionConfig;
  sessionOptions: SdkSessionOptions;
  settingsSignature: string;
  threadIdRef: ThreadIdRef;
  /** A session Cloudroom started fresh that Claude hasn't saved yet (#568). */
  unsavedSession?: UnsavedClaudeSession;
}

export type CanonicalTurnStartParams = z.infer<
  typeof canonicalTurnStartParamsSchema
>;
export type CanonicalTurnSteerParams = z.infer<
  typeof canonicalTurnSteerParamsSchema
>;

export interface CanonicalTurnAcceptance {
  clientRequestId: CanonicalTurnStartParams["clientRequestId"];
  providerThreadId: string;
}

export interface ClaudeCodeThreadStopResult {
  ok: true;
  sessionKept?: true;
}

export const THREAD_STOP_CLOSE_TIMEOUT_MS = 4_000;
export const TURN_INTERRUPT_TIMEOUT_MS = 2_000;
// Claude reads an interrupt only after a running MCP refresh (#2144).
export const MCP_REFRESH_STOP_WAIT_MS = 5_000;
// Must match UNDELIVERED_MESSAGE_WARNING in @cloudroom/domain.
export const UNDELIVERED_MESSAGE_WARNING =
  "May not have been delivered: the agent stopped before reading it";
export const THREAD_STOPPED_MESSAGE =
  "Thread stopped while awaiting permission approval";
