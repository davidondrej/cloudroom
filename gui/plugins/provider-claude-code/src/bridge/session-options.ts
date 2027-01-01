import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { Options, Settings } from "@anthropic-ai/claude-agent-sdk";
import {
  experimental_claudeUnsavedSessionsDirName as CLAUDE_UNSAVED_SESSIONS_DIR_NAME,
  experimental_privateDataPaths as privateDataPaths,
  type InstructionMode,
  type ReasoningLevel,
  type RuntimePermissionScope,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { ClaudePermissionMode } from "../interactive-contract.js";
import {
  canStartLinuxSandbox,
  claudeSettingsAllowTrustd,
  claudeTempDir,
  keepClaudeTranscripts,
  macUserTempDirs,
  resolveClaudeCodeExecutable,
  type HostProbeCache,
} from "./host-env-probes.js";
import {
  readProjectInstructions,
  readProjectSkills,
  withProjectInstructions,
} from "./project-instructions.js";
import type {
  ClaudeMutableFlagSettings,
  ClaudeSdkReasoningEffort,
  SdkSessionOptions,
} from "./sdk-session.js";

export {
  claudeSettingsAllowTrustd,
  claudeTempDir,
  keepClaudeTranscripts,
  macUserTempDirs,
  readProjectInstructions,
  readProjectSkills,
  resolveClaudeCodeExecutable,
  withProjectInstructions,
};

export type SessionOptionRuntimeCache = HostProbeCache;

export interface BuildSessionOptionsArgs {
  additionalWorkspaceWriteRoots?: readonly string[];
  approvedPlanPermissionMode?: ClaudePermissionMode;
  baseInstructions?: string;
  chromeEnabled: boolean;
  claudeAiConnectorsEnabled?: boolean;
  cwd: string;
  disallowedTools?: readonly string[];
  instructionMode: InstructionMode;
  mcpAllow?: readonly string[];
  memoryEnabled?: boolean;
  model?: string;
  permissionMode: ClaudePermissionMode;
  permissionScope: RuntimePermissionScope;
  plugins?: SdkSessionOptions["plugins"];
  providerSubagentsEnabled?: boolean;
  reasoningLevel?: ReasoningLevel;
  workflowsEnabled: boolean;
}

export interface PermissionEscalationWorkContext {
  agentId?: string;
  promptId?: string;
  toolUseId?: string;
}

const ADAPTIVE_THINKING = {
  display: "summarized",
  type: "adaptive",
} satisfies Exclude<Options["thinking"], undefined>;

const PRIVATE_WRITE_DENY_BASENAMES = new Set([
  "caller-proofs",
  CLAUDE_UNSAVED_SESSIONS_DIR_NAME,
]);

const TIMER_DISALLOWED_TOOLS = [
  "ScheduleWakeup",
  "CronCreate",
  "CronDelete",
  "CronList",
  "RemoteTrigger",
] as const;

export const CLAUDE_SUBAGENT_TOOLS = ["Agent", "Task"];

export function buildDisallowedTools(
  params: Pick<
    BuildSessionOptionsArgs,
    "disallowedTools" | "providerSubagentsEnabled"
  >,
): string[] {
  return [
    ...(params.disallowedTools ?? []),
    ...TIMER_DISALLOWED_TOOLS,
    ...(params.providerSubagentsEnabled === false ? CLAUDE_SUBAGENT_TOOLS : []),
  ];
}

export function toSdkEffort(
  reasoningLevel: ReasoningLevel,
): ClaudeSdkReasoningEffort {
  switch (reasoningLevel) {
    case "ultracode":
      return "xhigh";
    case "none":
      return "low";
    case "ultra":
    case "persistent":
      return "max";
    default:
      return reasoningLevel;
  }
}

/**
 * Builds `Read(//path)` deny rules for Cloudroom credentials (#2191), enforced
 * on Read/Grep/Glob and mirrored into sandbox `denyRead`. Also adds `Edit(//path)`
 * rules for `caller-proofs` (#2192) and `claude-unsaved-sessions` (#568) only
 * once each folder exists: on Linux, a missing `denyWrite` path causes bwrap to
 * create an empty mount stub that breaks Cloudroom files (`auth.json`,
 * `plugins/snapshots`).
 */
export function privateDataDenyRules(env: NodeJS.ProcessEnv): string[] {
  const absPaths = privateDataPaths(env.ROOM_DATA_DIR).filter((p) =>
    p.startsWith("/"),
  );
  const rules = absPaths.map((p) => `Read(/${p})`);
  for (const p of absPaths) {
    if (PRIVATE_WRITE_DENY_BASENAMES.has(basename(p)) && existsSync(p)) {
      rules.push(`Edit(/${p})`);
    }
  }
  return rules;
}

export function buildChromeExtraArgs(
  chromeEnabled: boolean,
): Options["extraArgs"] | undefined {
  return chromeEnabled ? { chrome: null } : undefined;
}

export function buildMutableFlagSettings(args: {
  autoCompactWindow?: string | undefined;
  memoryEnabled: boolean;
  reasoningLevel: ReasoningLevel | undefined;
  workflowsEnabled: boolean;
}): ClaudeMutableFlagSettings {
  return {
    autoMemoryEnabled: args.memoryEnabled,
    enableWorkflows: args.workflowsEnabled,
    ...(args.reasoningLevel !== undefined
      ? { effortLevel: toSdkEffort(args.reasoningLevel) }
      : {}),
    ultracode: args.reasoningLevel === "ultracode",
    ...(args.autoCompactWindow !== undefined
      ? { env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: args.autoCompactWindow } }
      : {}),
  };
}

export function buildReadonlyDenialMessage(): string {
  return "bb readonly mode allows reading and analysis only. Continue with a read-only answer; do not modify files, run mutating shell commands, use network, or use mutating tools.";
}

export function buildWorkspaceWriteDenialMessage(): string {
  return "Cloudroom's workspace sandbox allows work inside the current workspace only. Stay inside the workspace or explain why extra access is needed.";
}

type PermissionSlice = Pick<
  BuildSessionOptionsArgs,
  | "additionalWorkspaceWriteRoots"
  | "approvedPlanPermissionMode"
  | "cwd"
  | "permissionMode"
  | "permissionScope"
>;

function isWorkspaceSandboxed(params: PermissionSlice): boolean {
  return (
    params.permissionScope === "workspace" &&
    (params.permissionMode === "acceptEdits" ||
      params.permissionMode === "auto")
  );
}

export function buildPermissionSessionOptions(
  params: PermissionSlice,
  env: NodeJS.ProcessEnv,
  cache?: SessionOptionRuntimeCache,
): Pick<
  SdkSessionOptions,
  | "additionalDirectories"
  | "approvedPlanPermissionMode"
  | "permissionMode"
  | "projectSettings"
  | "sandbox"
> {
  const approvedMode =
    params.approvedPlanPermissionMode ?? params.permissionMode;
  const sandboxed = isWorkspaceSandboxed(params);
  let sandbox: Options["sandbox"] | undefined;
  if (sandboxed && canStartLinuxSandbox(cache)) {
    const allowWrite = [
      ...(params.additionalWorkspaceWriteRoots ?? []),
      ...macUserTempDirs(),
    ];
    sandbox = {
      allowUnsandboxedCommands: true,
      autoAllowBashIfSandboxed: true,
      enabled: true,
      failIfUnavailable: false,
      network: { allowLocalBinding: true },
      // macOS trustd access for TLS verification (#1117).
      ...(claudeSettingsAllowTrustd(env)
        ? { enableWeakerNetworkIsolation: true }
        : {}),
      ...(allowWrite.length > 0 ? { filesystem: { allowWrite } } : {}),
    };
  }
  const extraDirs = sandboxed
    ? (params.additionalWorkspaceWriteRoots ?? [])
    : [];

  return {
    approvedPlanPermissionMode: approvedMode,
    permissionMode: params.permissionMode,
    // Load project settings/hooks only in Full access mode.
    projectSettings: approvedMode === "bypassPermissions",
    ...(sandbox ? { sandbox } : {}),
    ...(extraDirs.length > 0 ? { additionalDirectories: [...extraDirs] } : {}),
  };
}

function buildInitialSettings(
  params: BuildSessionOptionsArgs,
  env: NodeJS.ProcessEnv,
): Settings {
  const deny = privateDataDenyRules(env);
  return {
    autoMemoryEnabled: params.memoryEnabled ?? true,
    disableClaudeAiConnectors: params.claudeAiConnectorsEnabled !== true,
    enableWorkflows: params.workflowsEnabled,
    skillOverrides: { loop: "off", schedule: "off" },
    ultracode: params.reasoningLevel === "ultracode",
    ...(deny.length > 0 ? { permissions: { deny } } : {}),
  };
}

export function buildSessionOptions(
  params: BuildSessionOptionsArgs,
  env: NodeJS.ProcessEnv,
  cache?: SessionOptionRuntimeCache,
): SdkSessionOptions {
  keepClaudeTranscripts(env, cache?.keptTranscripts);
  const executable = resolveClaudeCodeExecutable({ env });
  const extraArgs = buildChromeExtraArgs(params.chromeEnabled);
  const systemPrompt: Exclude<Options["systemPrompt"], undefined> =
    params.instructionMode === "replace"
      ? (params.baseInstructions ?? "You are a helpful coding assistant.")
      : {
          preset: "claude_code",
          type: "preset",
          ...(params.baseInstructions
            ? { append: params.baseInstructions }
            : {}),
        };

  return {
    cwd: params.cwd,
    disallowedTools: buildDisallowedTools(params),
    env,
    mcpAllow: params.mcpAllow,
    model: params.model,
    settings: buildInitialSettings(params, env),
    systemPrompt,
    ...buildPermissionSessionOptions(params, env, cache),
    ...(params.reasoningLevel
      ? {
          effort: toSdkEffort(params.reasoningLevel),
          thinking: ADAPTIVE_THINKING,
        }
      : {}),
    ...(extraArgs ? { extraArgs } : {}),
    ...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
    ...(params.plugins ? { plugins: params.plugins } : {}),
  };
}
