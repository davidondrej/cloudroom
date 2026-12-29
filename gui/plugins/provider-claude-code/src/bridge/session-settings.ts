import { isDeepStrictEqual } from "node:util";
import type { TurnStartParams, TurnSteerParams } from "./commands.js";
import {
  buildSessionEnv,
  environmentSignature,
  readAutoCompactWindow,
  readConfigEnvOverrides,
  settingsSignature,
  stripLiveFlagConfig,
} from "./session-env.js";
import {
  buildChromeExtraArgs,
  buildDisallowedTools,
  buildMutableFlagSettings,
  buildPermissionSessionOptions,
  claudeSettingsAllowTrustd,
  toSdkEffort,
  type SessionOptionRuntimeCache,
} from "./session-options.js";
import type {
  ClaudeLiveSessionSettings,
  ClaudeSessionRestart,
  SessionConstructionConfig,
  SessionConstructionParams,
  SettingsRestartRequest,
  ThreadAttachment,
} from "./types.js";

export function mergeRestartRequests(
  current: ClaudeSessionRestart | null,
  incoming: SettingsRestartRequest | null,
): ClaudeSessionRestart | null {
  if (incoming === null) return current;
  if (incoming.mode === "ifUnset" && current !== null) return current;
  return {
    reason: incoming.reason,
    showRuntimeNote: incoming.showRuntimeNote,
  };
}

export function toSessionConstructionConfig(
  params: SessionConstructionParams,
): SessionConstructionConfig {
  return {
    config: stripLiveFlagConfig(params.config),
    dynamicTools: params.dynamicTools,
    sessionOptions: {
      additionalWorkspaceWriteRoots: params.additionalWorkspaceWriteRoots,
      approvedPlanPermissionMode: params.approvedPlanPermissionMode,
      baseInstructions: params.baseInstructions,
      chromeEnabled: params.chromeEnabled,
      claudeAiConnectorsEnabled: params.claudeAiConnectorsEnabled,
      cwd: params.cwd,
      disallowedTools: params.disallowedTools,
      instructionMode: params.instructionMode,
      mcpAllow: params.mcpAllow,
      permissionMode: params.permissionMode,
      permissionScope: params.permissionScope,
      plugins: params.plugins,
      providerSubagentsEnabled: params.providerSubagentsEnabled ?? true,
    },
  };
}

export function toInitialLiveSessionSettings(
  params: SessionConstructionParams,
): ClaudeLiveSessionSettings {
  const autoCompactWindow = readAutoCompactWindow(params.config);
  return {
    ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
    memoryEnabled: params.memoryEnabled ?? true,
    ...(params.model !== undefined ? { model: params.model } : {}),
    providerSubagentsEnabled: params.providerSubagentsEnabled ?? true,
    ...(params.reasoningLevel !== undefined
      ? { reasoningLevel: params.reasoningLevel }
      : {}),
    workflowsEnabled: params.workflowsEnabled,
  };
}

export function withTurnLiveSessionSettings(
  current: ClaudeLiveSessionSettings,
  params: TurnStartParams | TurnSteerParams,
): ClaudeLiveSessionSettings {
  const model = params.model ?? current.model;
  const reasoningLevel = params.reasoningLevel ?? current.reasoningLevel;
  const autoCompactWindow =
    "config" in params && params.config !== undefined
      ? readAutoCompactWindow(params.config)
      : current.autoCompactWindow;

  return {
    ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
    memoryEnabled: params.memoryEnabled ?? current.memoryEnabled,
    ...(model !== undefined ? { model } : {}),
    providerSubagentsEnabled:
      params.providerSubagentsEnabled ?? current.providerSubagentsEnabled,
    ...(reasoningLevel !== undefined ? { reasoningLevel } : {}),
    workflowsEnabled: params.workflowsEnabled ?? current.workflowsEnabled,
  };
}

export function applyTurnEnvironment(
  attachment: ThreadAttachment,
  config: TurnStartParams["config"],
): SettingsRestartRequest | null {
  if (config === undefined) return null;
  const overrides = readConfigEnvOverrides(config);
  const nextEnvSig = environmentSignature(overrides);
  if (attachment.envSignature === nextEnvSig) return null;

  attachment.envSignature = nextEnvSig;
  const nextSettingsSig = settingsSignature(overrides);
  const accountOnly = attachment.settingsSignature === nextSettingsSig;
  attachment.settingsSignature = nextSettingsSig;

  attachment.sessionConstructionConfig = {
    ...attachment.sessionConstructionConfig,
    config: stripLiveFlagConfig(config),
  };
  attachment.sessionOptions.env = buildSessionEnv(
    overrides,
    attachment.sessionConstructionConfig.sessionOptions
      .providerSubagentsEnabled !== false,
  );
  return {
    mode: "replace",
    reason: accountOnly
      ? "Switched Claude account; the session was rebuilt to use it."
      : "Execution settings changed; the Claude session was rebuilt to apply them.",
    showRuntimeNote: !accountOnly,
  };
}

export function applyChromeSetting(
  attachment: ThreadAttachment,
  enabled: boolean | undefined,
): SettingsRestartRequest | null {
  const opts = attachment.sessionConstructionConfig.sessionOptions;
  if (enabled === undefined || opts.chromeEnabled === enabled) return null;

  opts.chromeEnabled = enabled;
  const extraArgs = buildChromeExtraArgs(enabled);
  if (extraArgs) {
    attachment.sessionOptions.extraArgs = extraArgs;
  } else {
    delete attachment.sessionOptions.extraArgs;
  }
  return {
    mode: "replace",
    reason: "Claude in Chrome setting changed",
    showRuntimeNote: false,
  };
}

// Turning native subagents on/off rebuilds the session before next turn (#3499).
export function applySubagentSetting(
  attachment: ThreadAttachment,
  enabled: boolean | undefined,
): SettingsRestartRequest | null {
  const opts = attachment.sessionConstructionConfig.sessionOptions;
  if (enabled === undefined || opts.providerSubagentsEnabled === enabled) {
    return null;
  }
  opts.providerSubagentsEnabled = enabled;
  attachment.sessionOptions.disallowedTools = buildDisallowedTools(opts);
  attachment.sessionOptions.env = buildSessionEnv(
    readConfigEnvOverrides(attachment.sessionConstructionConfig.config),
    enabled,
  );
  return {
    mode: "ifUnset",
    reason: "Claude Code subagent setting changed",
    showRuntimeNote: false,
  };
}

// Re-check trustd flag each turn and rebuild if user settings flipped (#1117).
export function applyTrustdSetting(
  attachment: ThreadAttachment,
): SettingsRestartRequest | null {
  const sandbox = attachment.sessionOptions.sandbox;
  if (!sandbox) return null;
  const allow = claudeSettingsAllowTrustd(
    attachment.sessionOptions.env ?? process.env,
  );
  if (allow === (sandbox.enableWeakerNetworkIsolation === true)) return null;

  const { enableWeakerNetworkIsolation: _prev, ...rest } = sandbox;
  attachment.sessionOptions.sandbox = allow
    ? { ...rest, enableWeakerNetworkIsolation: true }
    : rest;
  return {
    mode: "ifUnset",
    reason:
      "Claude sandbox settings changed; the session was rebuilt to apply them.",
    showRuntimeNote: false,
  };
}

export function applyPermissionSetting(
  attachment: ThreadAttachment,
  params: TurnStartParams | TurnSteerParams,
  cache?: SessionOptionRuntimeCache,
): SettingsRestartRequest | null {
  const { permissionMode, permissionScope } = params;
  const current = attachment.sessionConstructionConfig.sessionOptions;
  if (
    permissionMode === undefined ||
    permissionScope === undefined ||
    (permissionMode === attachment.approvedPlanPermissionMode &&
      permissionScope === current.permissionScope)
  ) {
    return null;
  }

  // Keep Plan mode active until approved; update the target mode for approval.
  const activeMode =
    attachment.permissionMode === "plan" ? "plan" : permissionMode;
  const nextSessionOpts = {
    ...current,
    additionalWorkspaceWriteRoots: params.additionalWorkspaceWriteRoots,
    approvedPlanPermissionMode: permissionMode,
    permissionMode: activeMode,
    permissionScope,
  };
  attachment.sessionConstructionConfig = {
    ...attachment.sessionConstructionConfig,
    sessionOptions: nextSessionOpts,
  };
  attachment.permissionMode = activeMode;
  attachment.approvedPlanPermissionMode = permissionMode;
  delete attachment.sessionOptions.sandbox;
  delete attachment.sessionOptions.additionalDirectories;
  Object.assign(
    attachment.sessionOptions,
    buildPermissionSessionOptions(
      nextSessionOpts,
      attachment.sessionOptions.env ?? process.env,
      cache,
    ),
  );
  return {
    mode: "replace",
    reason: "Permission mode changed",
    showRuntimeNote: false,
  };
}

function applyMcpSetting(
  attachment: ThreadAttachment,
  mcpAllow: TurnStartParams["mcpAllow"],
): SettingsRestartRequest | null {
  const { sessionOptions } = attachment;
  if (isDeepStrictEqual(sessionOptions.mcpAllow, mcpAllow)) return null;
  sessionOptions.mcpAllow = mcpAllow;
  attachment.sessionConstructionConfig.sessionOptions.mcpAllow = mcpAllow;
  return {
    mode: "replace",
    reason:
      "MCP server settings changed; the Claude session was rebuilt to apply them.",
    showRuntimeNote: false,
  };
}

export function collectTurnSettingsRestarts(
  attachment: ThreadAttachment,
  params: TurnStartParams | TurnSteerParams,
  intent: "new-turn" | "steer",
  cache?: SessionOptionRuntimeCache,
): SettingsRestartRequest[] {
  const requests: SettingsRestartRequest[] = [];
  const push = (req: SettingsRestartRequest | null) => {
    if (req !== null) requests.push(req);
  };
  if ("config" in params) {
    push(applyTurnEnvironment(attachment, params.config));
    push(applyMcpSetting(attachment, params.mcpAllow));
  }
  push(applyChromeSetting(attachment, params.chromeEnabled));
  push(applySubagentSetting(attachment, params.providerSubagentsEnabled));
  if (intent === "new-turn") {
    push(applyPermissionSetting(attachment, params, cache));
    push(applyTrustdSetting(attachment));
  }
  return requests;
}

export async function applyLiveSettingsOnSession(args: {
  attachment: ThreadAttachment;
  applyMutableSettings: (
    patch: Parameters<
      import("./sdk-session.js").SdkSession["applyMutableSettings"]
    >[0],
  ) => Promise<void>;
  getAppliedAutoCompactWindow: () => string | undefined;
  next: ClaudeLiveSessionSettings;
  onAutoCompactWindowApplied: (window: string | undefined) => void;
  onModelChanged: (model: string | undefined) => void;
  setModel: (model: string | undefined) => Promise<void>;
}): Promise<void> {
  const prev = args.attachment.liveSettings;
  if (prev.model !== args.next.model) {
    await args.setModel(args.next.model);
    args.onModelChanged(args.next.model);
  }

  // Read appliedAutoCompactWindow after setModel settles so a concurrent resume cannot go stale.
  const appliedWindow = args.getAppliedAutoCompactWindow();
  const compactChanged = appliedWindow !== args.next.autoCompactWindow;
  if (
    prev.memoryEnabled !== args.next.memoryEnabled ||
    prev.reasoningLevel !== args.next.reasoningLevel ||
    prev.workflowsEnabled !== args.next.workflowsEnabled ||
    compactChanged
  ) {
    const autoCompactWindow = compactChanged
      ? (args.next.autoCompactWindow ??
        (appliedWindow !== undefined ? "" : undefined))
      : undefined;
    await args.applyMutableSettings({
      effort:
        args.next.reasoningLevel === undefined
          ? undefined
          : toSdkEffort(args.next.reasoningLevel),
      settings: buildMutableFlagSettings({
        memoryEnabled: args.next.memoryEnabled,
        reasoningLevel: args.next.reasoningLevel,
        workflowsEnabled: args.next.workflowsEnabled,
        ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
      }),
    });
    if (compactChanged) {
      args.onAutoCompactWindowApplied(args.next.autoCompactWindow);
    }
  }
  args.attachment.liveSettings = args.next;
}
