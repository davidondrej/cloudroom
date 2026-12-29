import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildShellEnvOverrides,
  experimental_privateDataPaths as privateDataPaths,
  jsonValueSchema,
  type PromptInput,
  type ReasoningLevel,
  type RuntimePermissionPolicy,
  type ServiceTier,
} from "@cloudroom/plugin-sdk/provider-bridge";
import type { ReasoningEffort as CodexReasoningEffort } from "./generated/codex-app-server/schema/ReasoningEffort.js";
import type { JsonValue } from "./generated/codex-app-server/schema/serde_json/JsonValue.js";
import type { ApprovalsReviewer } from "./generated/codex-app-server/schema/v2/ApprovalsReviewer.js";
import type { AskForApproval } from "./generated/codex-app-server/schema/v2/AskForApproval.js";
import type { DynamicToolSpec } from "./generated/codex-app-server/schema/v2/DynamicToolSpec.js";
import type { SandboxMode as CodexSandboxMode } from "./generated/codex-app-server/schema/v2/SandboxMode.js";
import type { SandboxPolicy } from "./generated/codex-app-server/schema/v2/SandboxPolicy.js";
import type { ThreadStartParams } from "./generated/codex-app-server/schema/v2/ThreadStartParams.js";
import type { UserInput as CodexUserInput } from "./generated/codex-app-server/schema/v2/UserInput.js";
import {
  gitWritableRootsForWorkspace,
  isPathContainedWithin,
  resolveRealDirectory,
} from "./git-writable-roots.js";
import { mapRoomReasoningLevelToCodex } from "./models.js";
import { codexProjectDirs } from "./project-docs.js";

export { gitWritableRootsForWorkspace };

export type CodexSessionOptions = {
  model?: string;
  serviceTier?: ServiceTier;
  reasoningLevel?: ReasoningLevel;
  /** The only configured MCP servers to load; absent means all. */
  mcpAllow?: readonly string[];
  memoryEnabled?: boolean;
  providerSubagentsEnabled?: boolean;
  contextWindow?: number;
  instructions?: string;
  envVars?: Record<string, string>;
} & RuntimePermissionPolicy;

export interface CodexThreadPermissionSettings {
  approvalPolicy: AskForApproval;
  approvalsReviewer: ApprovalsReviewer;
  sandbox: CodexSandboxMode;
}

interface CodexFullPermissionSettings extends CodexThreadPermissionSettings {
  sandboxPolicy: SandboxPolicy;
}

export type RoomThreadStartParams = ThreadStartParams & {
  experimentalRawEvents?: boolean;
  dynamicTools?: DynamicToolSpec[];
};

export type RoomThreadForkParams = {
  threadId: string;
  lastTurnId?: string | null;
  excludeTurns?: boolean;
  model?: string | null;
  serviceTier?: string | null;
  cwd?: string | null;
  approvalPolicy?: AskForApproval | null;
  approvalsReviewer?: ApprovalsReviewer | null;
  sandbox?: CodexSandboxMode | null;
  config?: { [key in string]?: JsonValue } | null;
  baseInstructions?: string | null;
  developerInstructions?: string | null;
  dynamicTools?: DynamicToolSpec[];
};

export interface CodexManagedRequirements {
  allowedApprovalPolicies?: readonly unknown[] | null;
  allowedApprovalsReviewers?: readonly unknown[] | null;
  allowedSandboxModes?: readonly unknown[] | null;
  autoReview?: { requiredOnModels?: readonly string[] | null } | null;
}

export interface CodexShellEnvironmentFilters {
  include_only?: string[] | null;
  filters?: Record<string, string> | null;
}

// Guidance injected into developer instructions for Codex-specific runtime behaviors:
// - ADR 0108 / #885: Codex 0.153-0.162 exposes request_user_input_async with no user channel.
// - #1294: Workspace sandbox keeps .agents and .codex read-only during git branch operations.
// - #1805: Windows sandbox grants install-folder read access lazily, delaying room-cli discovery.
// - #1456: Full Access (approval "never") cannot prompt when a Codex .rules entry requires approval.
const NOTE_PLAIN_CHAT =
  "request_user_input and request_user_input_async don't reach the user; ask in plain chat instead.";

const NOTE_READ_ONLY_GIT =
  "Your sandbox keeps .agents and .codex read-only. git switch, checkout, reset, merge, pull or stash can leave old files there even with exit 0, so run them with escalation. Record git status --porcelain first. After a sandboxed command, preserve pre-existing edits and staged changes, inspect .agents and .codex against that command's intended result, and fix only verified stale files before committing. For merge, pull or stash recovery, do not restore from HEAD or clean; that can discard intended changes. If the intended state is unclear, stop and tell the user.";

const NOTE_WINDOWS_ROOM_CLI =
  "On Windows, Codex's sandbox can take minutes to get read access to Cloudroom's install folder. If room-cli or room-cli.cmd is \"not recognized\" inside the sandbox, rerun the same command with escalation instead of retrying or giving up.";

const NOTE_APPROVAL_NEVER =
  "This permission mode can't ask the user for approval. If a command fails with \"approval required by policy, but AskForApproval is set to Never\", a Codex rule requires approval for that command. Do not retry or work around it. Tell the user that a Codex rule needs approval: they can switch this thread to Manual and send again to approve it themselves, use Auto to let Codex's automatic review decide, or change that rule.";

const SHELL_ENV_SET_PREFIX = "shell_environment_policy.set.";

const IDENTITY_ENV_NAMES = [
  "ROOM_THREAD_ID",
  "ROOM_THREAD_STORAGE",
  "ROOM_PROJECT_ID",
  "ROOM_ENVIRONMENT_ID",
  "ROOM_SERVER_URL",
] as const;

// Codex.app bundled browser/CUA plugins depend on Codex.app's local host (#3770).
const BUNDLED_APP_HOST_PLUGINS = [
  "browser",
  "chrome",
  "chrome-dev",
  "chrome-internal",
  "computer-use",
  "unified-computer-use",
] as const;

const DENY_PROFILE_NAME = "cloudroom";
const CALLER_PROOFS_SEGMENT = "caller-proofs";
const SERVER_KEY_SEGMENT = "server-key";

const ROOM_MODE_PROFILES: ReadonlyArray<{
  readonly label: string;
  readonly settings: CodexThreadPermissionSettings;
}> = [
  {
    label: "Manual",
    settings: {
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
    },
  },
  {
    label: "Auto",
    settings: {
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      sandbox: "workspace-write",
    },
  },
  {
    label: "Full Access",
    settings: {
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "danger-full-access",
    },
  },
];

export function resolveCodexInstructionOverrides(source: {
  approvalPolicy?: AskForApproval;
  instructionMode: "append" | "replace";
  platform?: NodeJS.Platform;
  options: {
    instructions?: string;
    permissionScope?: CodexSessionOptions["permissionScope"];
  };
}): {
  baseInstructions?: ThreadStartParams["baseInstructions"];
  developerInstructions?: ThreadStartParams["developerInstructions"];
} {
  const sections: string[] = [NOTE_PLAIN_CHAT];
  const isWorkspace = source.options.permissionScope === "workspace";
  const targetPlatform = source.platform ?? process.platform;

  if (isWorkspace) {
    sections.push(NOTE_READ_ONLY_GIT);
    if (targetPlatform === "win32") {
      sections.push(NOTE_WINDOWS_ROOM_CLI);
    }
  }
  if (source.approvalPolicy === "never") {
    sections.push(NOTE_APPROVAL_NEVER);
  }

  const preamble = sections.join("\n\n");
  const custom = source.options.instructions?.trim();
  if (custom && source.instructionMode === "replace") {
    return { baseInstructions: custom, developerInstructions: preamble };
  }
  return {
    developerInstructions: custom ? `${preamble}\n\n${custom}` : preamble,
  };
}

// Skip untrusted TMPDIR overrides from repo configs (#4449) and explicitly grant known temp roots.
export function codexTempRoots(
  envVars: Record<string, string> | undefined,
): string[] {
  const roots = new Set<string>([os.tmpdir()]);
  const configured = envVars?.TMPDIR?.trim();
  if (configured && path.isAbsolute(configured)) {
    roots.add(configured);
  }
  return Array.from(roots);
}

// A repo's .codex/ settings (MCP servers, hooks, rules) run outside the sandbox. Codex's app-server trusts, and saves
// trust for, any project folder a thread may write, so a saved "trusted" may be one Codex wrote itself. Outside Full
// access, every folder from cwd up is untrusted, in each spelling Codex looks up (its own path first, so a saved
// "trusted" on a parent can't win). It goes on the app-server's command line: Codex rebuilds project layers on MCP
// reloads, logins and plugin installs from those flags, never from thread/start's config. Managed settings outrank
// it, so the bridge refuses a thread when config/read still shows the folder trusted (codexProjectSettingsError).
export function codexProjectTrustArgs(
  cwd: string,
  options: Pick<CodexSessionOptions, "permissionScope">,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (options.permissionScope !== "workspace") return [];
  const paths = platform === "win32" ? path.win32 : path.posix;
  const given = paths.resolve(cwd);
  const keys = new Set<string>();
  for (const start of [given, resolveRealDirectory(given) ?? given]) {
    for (let dir = start; ; dir = paths.dirname(dir)) {
      for (const key of codexTrustKeys(dir, platform)) keys.add(key);
      if (paths.dirname(dir) === dir) break;
    }
  }
  const table = Array.from(
    keys,
    (key) => `${tomlString(key)}={trust_level="untrusted"}`,
  ).join(",");
  return ["-c", `projects={${table}}`];
}

/** Why Codex would still load the folder's .codex/ settings outside the sandbox, from config/read with its layers. */
export function codexProjectSettingsError(
  cwd: string,
  read: {
    config?: {
      projects?: Record<
        string,
        { trust_level?: string | null } | null | undefined
      > | null;
      project_root_markers?: readonly string[] | null;
    } | null;
    layers?:
      | readonly {
          name: { type: string };
          disabledReason?: string | null;
        }[]
      | null;
  } | null,
): string | null {
  const config = read?.config;
  // Codex always returns config, with the flag's folders in its projects table. Without config there is nothing to check.
  const trusted =
    read?.layers?.some(
      (layer) => layer.name.type === "project" && !layer.disabledReason,
    ) === true ||
    (config != null &&
      codexProjectDirs(path.resolve(cwd), config.project_root_markers)
        .flatMap((dir) => codexTrustKeys(dir))
        .some((key) => config.projects?.[key]?.trust_level !== "untrusted"));
  return trusted
    ? "Codex trusts this folder in settings that Cloudroom can't override, such as your organization's managed Codex settings. Codex would then run the folder's .codex/ settings, like MCP servers, outside the sandbox. Use Full access in this folder, or remove that trust setting."
    : null;
}

/** The keys Codex looks a folder's trust up by: its real path, then the given one. On Windows it tries each key
 * lowercased (ASCII only) first, then any saved key that differs only in case. */
export function codexTrustKeys(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const real = resolveRealDirectory(dir);
  const keys = real === null || real === dir ? [dir] : [real, dir];
  if (platform !== "win32") return keys;
  return keys.flatMap((key) => [
    key,
    key.replace(/[A-Z]+/gu, (letters) => letters.toLowerCase()),
  ]);
}

// JSON's string escapes are TOML's, but TOML also needs DEL escaped.
function tomlString(value: string): string {
  return JSON.stringify(value).replaceAll("\u007f", "\\u007F");
}

export function combineWorkspaceWriteRoots(
  roots: readonly string[],
  additionalRoots: readonly string[],
): string[] {
  return Array.from(new Set([...additionalRoots, ...roots]));
}

export function shouldCaptureWorkspaceWriteGitRoots(
  options: CodexSessionOptions,
): boolean {
  return options.permissionScope === "workspace";
}

export function toCodexThreadPermissionSettings(
  options: CodexSessionOptions,
): CodexThreadPermissionSettings {
  const approvalsReviewer: ApprovalsReviewer =
    options.approvalReviewer === "automatic" ? "auto_review" : "user";

  if (options.permissionScope === "full") {
    return {
      approvalPolicy: "never",
      approvalsReviewer,
      sandbox: "danger-full-access",
    };
  }

  const approvalPolicy: AskForApproval =
    options.approvalReviewer === "automatic"
      ? "on-request"
      : options.permissionEscalation === "deny"
        ? "never"
        : "on-request";

  return {
    approvalPolicy,
    approvalsReviewer,
    sandbox: "workspace-write",
  };
}

export function toCodexPermissionSettings(args: {
  additionalWorkspaceWriteRoots: readonly string[];
  gitWritableRoots: readonly string[];
  options: CodexSessionOptions;
}): CodexFullPermissionSettings {
  const threadSettings = toCodexThreadPermissionSettings(args.options);
  if (args.options.permissionScope !== "workspace") {
    return {
      ...threadSettings,
      sandboxPolicy: { type: "dangerFullAccess" },
    };
  }

  const combinedRoots = combineWorkspaceWriteRoots(
    args.gitWritableRoots,
    args.additionalWorkspaceWriteRoots,
  );
  const writableRoots = Array.from(
    new Set([...combinedRoots, ...codexTempRoots(args.options.envVars)]),
  );
  return {
    ...threadSettings,
    sandboxPolicy: {
      type: "workspaceWrite",
      writableRoots,
      networkAccess: true,
      excludeTmpdirEnvVar: true,
      excludeSlashTmp: false,
    },
  };
}

function modelNeedsAutoReview(
  model: string,
  requirements: CodexManagedRequirements,
): boolean {
  const required = requirements.autoReview?.requiredOnModels;
  if (!required || required.length === 0) return false;
  const matched = /^(?:[\w-]+\/)?([^/]+)$/.exec(model);
  return matched?.[1] !== undefined && required.includes(matched[1]);
}

function findPolicyViolations(
  settings: CodexThreadPermissionSettings,
  requirements: CodexManagedRequirements,
  model: string | null,
): string[] {
  // Codex 0.136 names auto_review as "guardian_subagent".
  const allowedReviewers = requirements.allowedApprovalsReviewers?.map(
    (entry) => (entry === "guardian_subagent" ? "auto_review" : entry),
  );
  const forcedReviewer =
    model !== null && modelNeedsAutoReview(model, requirements)
      ? ["auto_review"]
      : null;

  const constraints: ReadonlyArray<
    readonly [string, unknown, readonly unknown[] | null | undefined]
  > = [
    [
      "approval_policy",
      settings.approvalPolicy,
      requirements.allowedApprovalPolicies,
    ],
    ["approvals_reviewer", settings.approvalsReviewer, allowedReviewers],
    [
      `model "${model}" with approvals_reviewer`,
      settings.approvalsReviewer,
      forcedReviewer,
    ],
    ["sandbox_mode", settings.sandbox, requirements.allowedSandboxModes],
  ];

  const violations: string[] = [];
  for (const [label, current, allowed] of constraints) {
    if (allowed != null && !allowed.includes(current)) {
      const formattedAllowed = allowed.map((v) => JSON.stringify(v)).join(", ");
      violations.push(
        `${label} "${String(current)}" (allowed: ${formattedAllowed})`,
      );
    }
  }
  return violations;
}

// Detect enterprise requirements.toml conflicts up front before Codex rejects turns (#1096).
export function codexManagedPolicyError(
  policy: RuntimePermissionPolicy,
  requirements: CodexManagedRequirements | null | undefined,
  model: string | null,
): string | null {
  if (!requirements) return null;

  const violations = findPolicyViolations(
    toCodexThreadPermissionSettings(policy),
    requirements,
    model,
  );
  if (violations.length === 0) return null;

  const checkModel =
    model ?? requirements.autoReview?.requiredOnModels?.[0] ?? null;
  const compatibleModes = ROOM_MODE_PROFILES.filter(
    (mode) =>
      findPolicyViolations(mode.settings, requirements, checkModel).length ===
      0,
  ).map((mode) => mode.label);

  const guidance =
    compatibleModes.length > 0
      ? `Switch this thread's permission mode to ${compatibleModes.join(" or ")}.`
      : "No Cloudroom permission mode fits it; ask your Codex admin.";

  return `Your organization's Codex policy (requirements.toml) does not allow ${violations.join(" or ")}. ${guidance}`;
}

export function toCodexServiceTier(
  tier: ServiceTier | undefined,
): "fast" | "ultrafast" | null | undefined {
  return tier === "default" ? null : tier;
}

export function toCodexReasoningEffort(
  reasoningLevel: ReasoningLevel,
): CodexReasoningEffort {
  const mapped = mapRoomReasoningLevelToCodex(reasoningLevel);
  if (mapped === null) {
    throw new Error(
      `Codex does not support the ${reasoningLevel} reasoning level.`,
    );
  }
  return mapped;
}

export function toCodexUserInput(input: PromptInput[]): CodexUserInput[] {
  return input.map((part): CodexUserInput => {
    switch (part.type) {
      case "text":
        return { type: "text", text: part.text, text_elements: [] };
      case "image":
        return { type: "image", url: part.url };
      case "localImage":
        return { type: "localImage", path: part.path };
      case "localFile":
        return {
          type: "text",
          text: `[Attached file: ${part.path}]`,
          text_elements: [],
        };
    }
  });
}

// Preserve Cloudroom's injected env keys when the user configures an env allowlist (#840).
export function keepShellEnvironmentSetKeys(
  config: { [key in string]?: JsonValue },
  policy: CodexShellEnvironmentFilters | null | undefined,
): { [key in string]?: JsonValue } {
  const setKeys = Object.keys(config)
    .filter((k) => k.startsWith(SHELL_ENV_SET_PREFIX))
    .map((k) => k.slice(SHELL_ENV_SET_PREFIX.length));

  if (setKeys.length === 0) return {};

  if (policy?.filters) {
    if (!Object.values(policy.filters).includes("include")) return {};
    const extras: Record<string, JsonValue> = {};
    for (const key of setKeys) {
      extras[`shell_environment_policy.filters.${key}`] = "include";
    }
    return extras;
  }

  if (policy?.include_only && policy.include_only.length > 0) {
    return {
      "shell_environment_policy.include_only": Array.from(
        new Set([...policy.include_only, ...setKeys]),
      ),
    };
  }

  return {};
}

// Propagate thread identity env keys to configured stdio MCP servers unless overridden (#1532).
export function shareThreadIdentityWithMcpServers(
  config: { [key in string]?: JsonValue },
  servers:
    | Record<
        string,
        { command?: string | null; env?: Record<string, string> | null }
      >
    | null
    | undefined,
): Record<string, string> {
  if (!servers) return {};

  const identityPairs: Array<readonly [string, string]> = [];
  for (const envKey of IDENTITY_ENV_NAMES) {
    const val = config[`${SHELL_ENV_SET_PREFIX}${envKey}`];
    if (typeof val === "string") identityPairs.push([envKey, val]);
  }
  if (identityPairs.length === 0) return {};

  const overrides: Record<string, string> = {};
  for (const [serverName, def] of Object.entries(servers)) {
    if (!/^[\w-]+$/u.test(serverName) || typeof def.command !== "string")
      continue;
    for (const [envKey, envValue] of identityPairs) {
      if (def.env?.[envKey] !== undefined) continue;
      overrides[`mcp_servers.${serverName}.env.${envKey}`] = envValue;
    }
  }
  return overrides;
}

/** Only names configured servers: Codex refuses an override for one it doesn't know. */
export function disableMcpServersOutside(
  allow: readonly string[] | undefined,
  servers: object | null | undefined,
): Record<string, boolean> {
  if (!allow) return {};
  return Object.fromEntries(
    Object.keys(servers ?? {})
      .filter((name) => /^[\w-]+$/u.test(name) && !allow.includes(name))
      .map((name) => [`mcp_servers.${name}.enabled`, false]),
  );
}

// Build a workspace permission profile denying Cloudroom's private credential files (#2191, #3947, #4449).
export function buildPrivateDataDenyConfig(
  envVars: Record<string, string> | undefined,
  platform: NodeJS.Platform = process.platform,
  writableRoots: readonly string[] = [],
): { [key in string]?: JsonValue } {
  const rawDataDir = envVars?.ROOM_DATA_DIR?.trim();
  if (platform === "win32" || !rawDataDir) return {};

  const expandedWritable: string[] = [];
  for (const root of [...writableRoots, "/tmp", ...codexTempRoots(envVars)]) {
    expandedWritable.push(root);
    const real = resolveRealDirectory(root);
    if (real && real !== root) expandedWritable.push(real);
  }
  const isInsideWritable = (target: string) =>
    expandedWritable.some((root) => isPathContainedWithin(root, target));

  const realDataDir = resolveRealDirectory(rawDataDir) ?? rawDataDir;
  const callerProofsDir = path.join(realDataDir, CALLER_PROOFS_SEGMENT);

  const deniedPaths: string[] = [];
  for (const candidate of privateDataPaths(realDataDir)) {
    // Only deny the server key inside caller-proofs when it sits outside writable roots (#4449).
    const effective =
      candidate === callerProofsDir &&
      fs.existsSync(candidate) &&
      !isInsideWritable(candidate)
        ? path.join(candidate, SERVER_KEY_SEGMENT)
        : candidate;

    // On Linux, skip missing paths inside writable roots so bwrap does not leave empty 0444 placeholders (#3947).
    if (
      platform === "linux" &&
      !fs.existsSync(effective) &&
      isInsideWritable(effective)
    ) {
      continue;
    }
    deniedPaths.push(effective);
  }

  if (deniedPaths.length === 0) return {};

  const fsRules: Record<string, JsonValue> = {
    ":root": "read",
    ":workspace_roots": { ".": "write" },
  };
  for (const entry of deniedPaths) {
    fsRules[entry] = "deny";
  }

  return {
    default_permissions: DENY_PROFILE_NAME,
    [`permissions.${DENY_PROFILE_NAME}.filesystem`]: fsRules,
    [`permissions.${DENY_PROFILE_NAME}.network.enabled`]: true,
  };
}

export function usesPrivateDataDenyProfile(
  config: { [key in string]?: JsonValue } | undefined,
): boolean {
  return config?.default_permissions === DENY_PROFILE_NAME;
}

export function buildCodexConfig(args: {
  additionalWorkspaceWriteRoots: readonly string[];
  cwd?: string;
  gitWritableRoots: readonly string[];
  options?: CodexSessionOptions;
  threadId: string;
}): { [key in string]?: JsonValue } | undefined {
  const cfg: { [key in string]?: JsonValue } = {};

  if (args.threadId) {
    cfg[`${SHELL_ENV_SET_PREFIX}ROOM_THREAD_ID`] = args.threadId;
  }

  if (args.options?.envVars) {
    for (const [key, value] of Object.entries(
      buildShellEnvOverrides(args.options.envVars),
    )) {
      if (key.startsWith("CLOUDROOM_CODEX_")) continue;
      cfg[`${SHELL_ENV_SET_PREFIX}${key}`] = value;
    }
  }

  if (args.options?.reasoningLevel) {
    cfg["model_reasoning_effort"] = toCodexReasoningEffort(
      args.options.reasoningLevel,
    );
  }
  if (args.options?.contextWindow) {
    cfg["model_context_window"] = args.options.contextWindow;
  }

  // Disable request_user_input tools that have no Cloudroom UI path (ADR 0108, #885).
  cfg["features.default_mode_request_user_input"] = false;
  cfg["tools.experimental_request_user_input.enabled"] = false;

  if (args.options?.providerSubagentsEnabled === false) {
    cfg["features.multi_agent"] = false;
    cfg["features.multi_agent_v2.max_concurrent_threads_per_session"] = 1;
  }

  for (const pluginId of BUNDLED_APP_HOST_PLUGINS) {
    cfg[`plugins.${pluginId}@openai-bundled.enabled`] = false;
  }

  const useMemory = args.options?.memoryEnabled ?? true;
  cfg["memories.use_memories"] = useMemory;
  cfg["memories.generate_memories"] = useMemory;

  // Apply private-data deny profile only in workspace mode; Full Access must stay unsandboxed (#3622).
  if (args.options?.permissionScope === "workspace") {
    const writableRoots = combineWorkspaceWriteRoots(
      args.gitWritableRoots,
      args.additionalWorkspaceWriteRoots,
    );
    const rootsWithCwd = args.cwd
      ? [args.cwd, ...writableRoots]
      : writableRoots;
    Object.assign(
      cfg,
      buildPrivateDataDenyConfig(
        args.options.envVars,
        process.platform,
        rootsWithCwd,
      ),
    );
    if (writableRoots.length > 0) {
      cfg["sandbox_workspace_write.writable_roots"] = [...writableRoots];
    }
  }

  return Object.keys(cfg).length > 0 ? cfg : undefined;
}

export function toCodexDynamicTools(
  dynamicTools:
    | readonly {
        name: string;
        description: string;
        inputSchema: unknown;
      }[]
    | undefined,
): DynamicToolSpec[] | undefined {
  if (!dynamicTools) return undefined;
  return dynamicTools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    inputSchema: jsonValueSchema.parse(tool.inputSchema),
  }));
}
