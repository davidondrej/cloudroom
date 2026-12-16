import {
  jsonValueSchema,
  type PermissionEscalation,
  type PromptInput,
  type ReasoningLevel,
  type RuntimePermissionPolicy,
  type ServiceTier,
  buildShellEnvOverrides,
  experimental_privateDataPaths as privateDataPaths,
} from "@cloudroom/plugin-sdk/provider-bridge";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ReasoningEffort as CodexReasoningEffort } from "./generated/codex-app-server/schema/ReasoningEffort.js";
import type { JsonValue } from "./generated/codex-app-server/schema/serde_json/JsonValue.js";
import type { SandboxPolicy } from "./generated/codex-app-server/schema/v2/SandboxPolicy.js";
import type { DynamicToolSpec } from "./generated/codex-app-server/schema/v2/DynamicToolSpec.js";
import type { SandboxMode as CodexSandboxMode } from "./generated/codex-app-server/schema/v2/SandboxMode.js";
import type { ThreadStartParams } from "./generated/codex-app-server/schema/v2/ThreadStartParams.js";
import type { UserInput as CodexUserInput } from "./generated/codex-app-server/schema/v2/UserInput.js";
import type { AskForApproval } from "./generated/codex-app-server/schema/v2/AskForApproval.js";
import type { ApprovalsReviewer } from "./generated/codex-app-server/schema/v2/ApprovalsReviewer.js";
import { mapRoomReasoningLevelToCodex } from "./models.js";

export type CodexSessionOptions = {
  model?: string;
  serviceTier?: ServiceTier;
  reasoningLevel?: ReasoningLevel;
  memoryEnabled?: boolean;
  providerSubagentsEnabled?: boolean;
  contextWindow?: number;
  instructions?: string;
  envVars?: Record<string, string>;
} & RuntimePermissionPolicy;

interface CodexPermissionSettings {
  approvalPolicy: AskForApproval;
  approvalsReviewer: ApprovalsReviewer;
  sandbox: CodexSandboxMode;
  sandboxPolicy: SandboxPolicy;
}

export interface CodexThreadPermissionSettings {
  approvalPolicy: AskForApproval;
  approvalsReviewer: ApprovalsReviewer;
  sandbox: CodexSandboxMode;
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

interface ToCodexPermissionSettingsArgs {
  additionalWorkspaceWriteRoots: readonly string[];
  gitWritableRoots: readonly string[];
  options: CodexSessionOptions;
}

interface BuildCodexConfigArgs {
  additionalWorkspaceWriteRoots: readonly string[];
  /** The session's folder, which its sandbox can write. */
  cwd?: string;
  gitWritableRoots: readonly string[];
  options?: CodexSessionOptions;
  threadId: string;
}

interface RealpathContainedDirectoryArgs {
  candidatePath: string;
  trustedParentPath: string;
}

interface RegularFileInsideDirectoryArgs {
  filePath: string;
  trustedParentPath: string;
}

interface AddRefWritableRootsArgs {
  commonDir: string;
  headRef: string | null;
  writableRoots: string[];
}

interface AddDetachedHeadWritableRootsArgs {
  commonDir: string;
  writableRoots: string[];
}

interface AddOptionalContainedDirectoryArgs extends RealpathContainedDirectoryArgs {
  writableRoots: string[];
}

interface LinkedWorktreeGitDirBelongsToWorkspaceArgs {
  gitDir: string;
  workspaceGitFile: string;
  workspacePath: string;
}

interface ContainedDirectoryResult {
  path: string;
  status: "contained";
}

interface MissingDirectoryResult {
  status: "missing";
}

interface EscapedDirectoryResult {
  status: "escaped";
}

type RealpathContainedDirectoryResult =
  | ContainedDirectoryResult
  | MissingDirectoryResult
  | EscapedDirectoryResult;

type GitHeadState =
  | { type: "detached" }
  | { ref: string; type: "ref" }
  | { type: "unsafe" };

interface CodexInstructionSource {
  approvalPolicy?: AskForApproval;
  instructionMode: "append" | "replace";
  platform?: NodeJS.Platform;
  options: {
    instructions?: string;
    permissionScope?: CodexSessionOptions["permissionScope"];
  };
}

interface CodexInstructionOverrides {
  baseInstructions?: ThreadStartParams["baseInstructions"];
  developerInstructions?: ThreadStartParams["developerInstructions"];
}

// ADR 0108. Codex 0.153-0.162 offers request_user_input_async despite the config
// keys below; it returns accepted:true though no question reaches the user (#885).
const CODEX_PLAIN_CHAT =
  "request_user_input and request_user_input_async don't reach the user; ask in plain chat instead.";

// #1294. The workspace sandbox keeps .agents and .codex read-only, so in a linked
// worktree git can half finish a branch change and still exit 0.
const CODEX_READ_ONLY_GIT =
  "Your sandbox keeps .agents and .codex read-only. git switch, checkout, reset, merge, pull or stash can leave old files there even with exit 0, so run them with escalation. Record git status --porcelain first. After a sandboxed command, preserve pre-existing edits and staged changes, inspect .agents and .codex against that command's intended result, and fix only verified stale files before committing. For merge, pull or stash recovery, do not restore from HEAD or clean; that can discard intended changes. If the intended state is unclear, stop and tell the user.";

// #1805. Codex's Windows sandbox grants itself read access to the user profile
// in the background, minutes after the first command, so room-cli can't be found yet.
const CODEX_WINDOWS_ROOM_CLI =
  "On Windows, Codex's sandbox can take minutes to get read access to Cloudroom's install folder. If room-cli or room-cli.cmd is \"not recognized\" inside the sandbox, rerun the same command with escalation instead of retrying or giving up.";

// #1456. With approval "never" (Full Access), Codex rejects any command that a
// prompt rule matches (user, project or managed .rules), and the model can't ask.
const CODEX_NEVER_ASKS =
  "This permission mode can't ask the user for approval. If a command fails with \"approval required by policy, but AskForApproval is set to Never\", a Codex rule requires approval for that command. Do not retry or work around it. Tell the user that a Codex rule needs approval: they can switch this thread to Manual and send again to approve it themselves, use Auto to let Codex's automatic review decide, or change that rule.";

export function resolveCodexInstructionOverrides(
  command: CodexInstructionSource,
): CodexInstructionOverrides {
  const notes = [
    CODEX_PLAIN_CHAT,
    ...(command.options.permissionScope === "workspace"
      ? [CODEX_READ_ONLY_GIT]
      : []),
    ...(command.options.permissionScope === "workspace" &&
    (command.platform ?? process.platform) === "win32"
      ? [CODEX_WINDOWS_ROOM_CLI]
      : []),
    ...(command.approvalPolicy === "never" ? [CODEX_NEVER_ASKS] : []),
  ].join("\n\n");
  const instructions = command.options.instructions?.trim();
  if (instructions && command.instructionMode === "replace") {
    return { baseInstructions: instructions, developerInstructions: notes };
  }
  return {
    developerInstructions: instructions ? `${notes}\n\n${instructions}` : notes,
  };
}

// Codex makes a command's own TMPDIR writable, and a repo's
// `.codex/config.toml` can set it to any folder, even one above the data
// folder (#4449). So Codex skips TMPDIR, and these temp folders, the ones
// Cloudroom knows, are writable roots instead.
export function codexTempRoots(
  envVars: Record<string, string> | undefined,
): string[] {
  const custom = envVars?.TMPDIR?.trim();
  return [
    ...new Set([
      os.tmpdir(),
      ...(custom && path.isAbsolute(custom) ? [custom] : []),
    ]),
  ];
}

function toWorkspaceWriteCodexSandboxPolicy(
  writableRoots: readonly string[],
  envVars: Record<string, string> | undefined,
): SandboxPolicy {
  return {
    type: "workspaceWrite",
    writableRoots: [...new Set([...writableRoots, ...codexTempRoots(envVars)])],
    networkAccess: true,
    excludeTmpdirEnvVar: true,
    excludeSlashTmp: false,
  };
}

function toEscalationApprovalPolicy(
  escalation: PermissionEscalation,
): AskForApproval {
  return escalation === "deny" ? "never" : "on-request";
}

function toWorkspaceApprovalPolicy(options: {
  approvalReviewer: "automatic" | "user";
  permissionEscalation: PermissionEscalation;
}): AskForApproval {
  if (options.approvalReviewer === "automatic") {
    return "on-request";
  }
  return toEscalationApprovalPolicy(options.permissionEscalation);
}

function readTextFileIfPresent(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function realpathDirectoryIfPresent(directoryPath: string): string | null {
  try {
    if (!fs.statSync(directoryPath).isDirectory()) {
      return null;
    }
    return fs.realpathSync.native(directoryPath);
  } catch {
    return null;
  }
}

function regularFilePathInsideDirectoryIfPresent(
  args: RegularFileInsideDirectoryArgs,
): string | null {
  try {
    const filePath = path.normalize(args.filePath);
    if (
      !fs.lstatSync(filePath).isFile() ||
      !isPathInsideOrEqual(args.trustedParentPath, filePath)
    ) {
      return null;
    }
    return filePath;
  } catch {
    return null;
  }
}

function resolveGitPath(cwd: string, rawPath: string): string {
  return path.isAbsolute(rawPath)
    ? path.normalize(rawPath)
    : path.normalize(path.resolve(cwd, rawPath));
}

function parseGitDirPointer(content: string): string | null {
  const firstLine = content.split(/\r?\n/u)[0]?.trim();
  if (!firstLine?.startsWith("gitdir:")) {
    return null;
  }
  const rawGitDir = firstLine.slice("gitdir:".length).trim();
  return rawGitDir.length > 0 ? rawGitDir : null;
}

function parseGitHeadState(content: string | null): GitHeadState {
  const firstLine = content?.split(/\r?\n/u)[0]?.trim();
  if (!firstLine) {
    return { type: "unsafe" };
  }
  if (!firstLine.startsWith("ref:")) {
    return /^[0-9a-fA-F]{40}([0-9a-fA-F]{24})?$/u.test(firstLine)
      ? { type: "detached" }
      : { type: "unsafe" };
  }
  const ref = firstLine.slice("ref:".length).trim();
  return ref.length > 0 ? { type: "ref", ref } : { type: "unsafe" };
}

function resolveCommonGitDir(gitDir: string): string | null {
  const commonDirContent = readTextFileIfPresent(
    path.join(gitDir, "commondir"),
  );
  const commonDir = commonDirContent?.split(/\r?\n/u)[0]?.trim();
  if (!commonDir) {
    return null;
  }
  return path.isAbsolute(commonDir)
    ? path.normalize(commonDir)
    : path.normalize(path.resolve(gitDir, commonDir));
}

function linkedWorktreeGitDirBelongsToWorkspace(
  args: LinkedWorktreeGitDirBelongsToWorkspaceArgs,
): boolean {
  const rawBacklink = readTextFileIfPresent(path.join(args.gitDir, "gitdir"))
    ?.split(/\r?\n/u)[0]
    ?.trim();
  if (!rawBacklink) {
    return false;
  }

  const linkedGitFile = regularFilePathInsideDirectoryIfPresent({
    filePath: resolveGitPath(args.gitDir, rawBacklink),
    trustedParentPath: args.workspacePath,
  });
  return linkedGitFile === args.workspaceGitFile;
}

function isPathInsideOrEqual(
  parentPath: string,
  candidatePath: string,
): boolean {
  const relative = path.relative(parentPath, candidatePath);
  return (
    relative === "" ||
    (relative.length > 0 &&
      !relative.startsWith("..") &&
      !path.isAbsolute(relative))
  );
}

function realpathContainedDirectory(
  args: RealpathContainedDirectoryArgs,
): RealpathContainedDirectoryResult {
  const realCandidatePath = realpathDirectoryIfPresent(args.candidatePath);
  if (!realCandidatePath) {
    return { status: "missing" };
  }
  if (!isPathInsideOrEqual(args.trustedParentPath, realCandidatePath)) {
    return { status: "escaped" };
  }
  return { status: "contained", path: realCandidatePath };
}

function isSafeGitHeadRef(ref: string): boolean {
  return (
    ref.startsWith("refs/") &&
    !path.isAbsolute(ref) &&
    !ref.includes("\\") &&
    !ref.split("/").some((part) => part === "" || part === "." || part === "..")
  );
}

function addOptionalContainedDirectory(
  args: AddOptionalContainedDirectoryArgs,
): boolean {
  const result = realpathContainedDirectory({
    trustedParentPath: args.trustedParentPath,
    candidatePath: args.candidatePath,
  });
  switch (result.status) {
    case "contained":
      args.writableRoots.push(result.path);
      return true;
    case "missing":
      return true;
    case "escaped":
      return false;
  }
}

function addRefWritableRoots(args: AddRefWritableRootsArgs): boolean {
  if (!args.headRef || !isSafeGitHeadRef(args.headRef)) {
    return true;
  }

  const refsRoot = realpathContainedDirectory({
    trustedParentPath: args.commonDir,
    candidatePath: path.join(args.commonDir, "refs"),
  });
  if (refsRoot.status === "escaped") {
    return false;
  }
  if (
    refsRoot.status === "contained" &&
    !addOptionalContainedDirectory({
      trustedParentPath: refsRoot.path,
      candidatePath: path.dirname(path.join(args.commonDir, args.headRef)),
      writableRoots: args.writableRoots,
    })
  ) {
    return false;
  }

  const logsRefsRoot = realpathContainedDirectory({
    trustedParentPath: args.commonDir,
    candidatePath: path.join(args.commonDir, "logs", "refs"),
  });
  if (logsRefsRoot.status === "escaped") {
    return false;
  }
  if (
    logsRefsRoot.status === "contained" &&
    !addOptionalContainedDirectory({
      trustedParentPath: logsRefsRoot.path,
      candidatePath: path.dirname(
        path.join(args.commonDir, "logs", args.headRef),
      ),
      writableRoots: args.writableRoots,
    })
  ) {
    return false;
  }
  return true;
}

function addDetachedHeadWritableRoots(
  args: AddDetachedHeadWritableRootsArgs,
): boolean {
  return (
    addOptionalContainedDirectory({
      trustedParentPath: args.commonDir,
      candidatePath: path.join(args.commonDir, "refs", "heads"),
      writableRoots: args.writableRoots,
    }) &&
    addOptionalContainedDirectory({
      trustedParentPath: args.commonDir,
      candidatePath: path.join(args.commonDir, "logs", "refs", "heads"),
      writableRoots: args.writableRoots,
    })
  );
}

export function gitWritableRootsForWorkspace(
  cwd: string | undefined,
): string[] {
  const workspacePath = cwd ? realpathDirectoryIfPresent(cwd) : null;
  if (!workspacePath) {
    return [];
  }

  const dotGitPath = path.join(workspacePath, ".git");
  const workspaceGitFile = regularFilePathInsideDirectoryIfPresent({
    filePath: dotGitPath,
    trustedParentPath: workspacePath,
  });
  if (!workspaceGitFile) {
    return [];
  }
  const dotGitContent = readTextFileIfPresent(workspaceGitFile);
  if (!dotGitContent) {
    return [];
  }
  const rawGitDir = parseGitDirPointer(dotGitContent);
  if (!rawGitDir) {
    return [];
  }
  const gitDir = realpathDirectoryIfPresent(
    resolveGitPath(workspacePath, rawGitDir),
  );
  if (!gitDir) {
    return [];
  }
  if (
    !linkedWorktreeGitDirBelongsToWorkspace({
      gitDir,
      workspaceGitFile,
      workspacePath,
    })
  ) {
    return [];
  }

  const commonDirCandidate = resolveCommonGitDir(gitDir);
  const commonDir = commonDirCandidate
    ? realpathDirectoryIfPresent(commonDirCandidate)
    : null;
  if (!commonDir) {
    return [];
  }

  const worktreesRoot = realpathContainedDirectory({
    trustedParentPath: commonDir,
    candidatePath: path.join(commonDir, "worktrees"),
  });
  if (
    worktreesRoot.status !== "contained" ||
    !isPathInsideOrEqual(worktreesRoot.path, gitDir)
  ) {
    return [];
  }

  const objectsRoot = realpathContainedDirectory({
    trustedParentPath: commonDir,
    candidatePath: path.join(commonDir, "objects"),
  });
  if (objectsRoot.status !== "contained") {
    return [];
  }

  const writableRoots = [gitDir, objectsRoot.path];
  const headState = parseGitHeadState(
    readTextFileIfPresent(path.join(gitDir, "HEAD")),
  );
  switch (headState.type) {
    case "detached":
      if (!addDetachedHeadWritableRoots({ commonDir, writableRoots })) {
        return [];
      }
      break;
    case "ref":
      if (
        !addRefWritableRoots({
          commonDir,
          headRef: headState.ref,
          writableRoots,
        })
      ) {
        return [];
      }
      break;
    case "unsafe":
      break;
  }

  return [...new Set(writableRoots)];
}

export function combineWorkspaceWriteRoots(
  roots: readonly string[],
  additionalRoots: readonly string[],
): string[] {
  return [...new Set([...additionalRoots, ...roots])];
}

export function shouldCaptureWorkspaceWriteGitRoots(
  options: CodexSessionOptions,
): boolean {
  return options.permissionScope === "workspace";
}

function toCodexApprovalsReviewer(
  options: CodexSessionOptions,
): ApprovalsReviewer {
  return options.approvalReviewer === "automatic" ? "auto_review" : "user";
}

export function toCodexThreadPermissionSettings(
  options: CodexSessionOptions,
): CodexThreadPermissionSettings {
  const permissionPolicy = options;
  switch (permissionPolicy.permissionScope) {
    case "workspace":
      return {
        approvalPolicy: toWorkspaceApprovalPolicy(permissionPolicy),
        approvalsReviewer: toCodexApprovalsReviewer(options),
        sandbox: "workspace-write",
      };
    case "full":
      return {
        approvalPolicy: "never",
        approvalsReviewer: toCodexApprovalsReviewer(options),
        sandbox: "danger-full-access",
      };
  }
}

/** Allowed lists from Codex `configRequirements/read`; null means unrestricted. */
export interface CodexManagedRequirements {
  allowedApprovalPolicies?: readonly unknown[] | null;
  allowedApprovalsReviewers?: readonly unknown[] | null;
  allowedSandboxModes?: readonly unknown[] | null;
  autoReview?: { requiredOnModels?: readonly string[] | null } | null;
}

// Codex settings of Cloudroom's modes, as toCodexThreadPermissionSettings maps them.
const CLOUDROOM_PERMISSION_MODES = [
  ["Manual", "on-request", "user", "workspace-write"],
  ["Auto", "on-request", "auto_review", "workspace-write"],
  ["Full Access", "never", "user", "danger-full-access"],
] as const;

/** Codex's rule: one `namespace/` prefix is stripped; other slashes never match. */
function requiresAutoReview(
  model: string,
  requirements: CodexManagedRequirements,
): boolean {
  const slug = /^(?:[\w-]+\/)?([^/]+)$/.exec(model)?.[1];
  return (
    slug !== undefined &&
    (requirements.autoReview?.requiredOnModels?.includes(slug) ?? false)
  );
}

function managedPolicyConflicts(
  settings: CodexThreadPermissionSettings,
  requirements: CodexManagedRequirements,
  model: string | null,
): string[] {
  // Codex 0.136 reports auto_review under its old name, guardian_subagent.
  const reviewers = requirements.allowedApprovalsReviewers?.map((reviewer) =>
    reviewer === "guardian_subagent" ? "auto_review" : reviewer,
  );
  const autoReviewOnly: readonly unknown[] | null =
    model !== null && requiresAutoReview(model, requirements)
      ? ["auto_review"]
      : null;
  const checks = [
    [
      "approval_policy",
      settings.approvalPolicy,
      requirements.allowedApprovalPolicies,
    ],
    ["approvals_reviewer", settings.approvalsReviewer, reviewers],
    [
      `model "${model}" with approvals_reviewer`,
      settings.approvalsReviewer,
      autoReviewOnly,
    ],
    ["sandbox_mode", settings.sandbox, requirements.allowedSandboxModes],
  ] as const;
  return checks.flatMap(([key, value, allowed]) =>
    allowed == null || allowed.includes(value)
      ? []
      : [
          `${key} "${value}" (allowed: ${allowed.map((v) => JSON.stringify(v)).join(", ")})`,
        ],
  );
}

/**
 * Codex starts a thread despite a managed requirements.toml conflict, then
 * rejects every turn (#1096). Names the conflict and the modes that fit.
 * `model` is null when Codex picks it (its default, or a resumed thread's
 * saved model); then only suggestions assume it could require auto review.
 */
export function codexManagedPolicyError(
  policy: RuntimePermissionPolicy,
  requirements: CodexManagedRequirements | null | undefined,
  model: string | null,
): string | null {
  if (!requirements) return null;
  const conflicts = managedPolicyConflicts(
    toCodexThreadPermissionSettings(policy),
    requirements,
    model,
  );
  if (conflicts.length === 0) return null;
  const worstModel =
    model ?? requirements.autoReview?.requiredOnModels?.[0] ?? null;
  const fits = CLOUDROOM_PERMISSION_MODES.filter(
    ([, approvalPolicy, approvalsReviewer, sandbox]) =>
      managedPolicyConflicts(
        { approvalPolicy, approvalsReviewer, sandbox },
        requirements,
        worstModel,
      ).length === 0,
  ).map(([label]) => label);
  return `Your organization's Codex policy (requirements.toml) does not allow ${conflicts.join(" or ")}. ${
    fits.length > 0
      ? `Switch this thread's permission mode to ${fits.join(" or ")}.`
      : "No Cloudroom permission mode fits it; ask your Codex admin."
  }`;
}

export function toCodexPermissionSettings(
  args: ToCodexPermissionSettingsArgs,
): CodexPermissionSettings {
  return {
    ...toCodexThreadPermissionSettings(args.options),
    sandboxPolicy:
      args.options.permissionScope === "workspace"
        ? toWorkspaceWriteCodexSandboxPolicy(
            combineWorkspaceWriteRoots(
              args.gitWritableRoots,
              args.additionalWorkspaceWriteRoots,
            ),
            args.options.envVars,
          )
        : { type: "dangerFullAccess" },
  };
}

export function toCodexServiceTier(
  tier: ServiceTier | undefined,
): "fast" | "ultrafast" | null | undefined {
  return tier === "default" ? null : tier;
}

export function toCodexReasoningEffort(
  reasoningLevel: ReasoningLevel,
): CodexReasoningEffort {
  const codexEffort = mapRoomReasoningLevelToCodex(reasoningLevel);
  if (codexEffort == null) {
    throw new Error(
      `Codex does not support the ${reasoningLevel} reasoning level.`,
    );
  }
  return codexEffort;
}

export function toCodexUserInput(input: PromptInput[]): CodexUserInput[] {
  return input.map((chunk): CodexUserInput => {
    switch (chunk.type) {
      case "text":
        return { type: "text", text: chunk.text, text_elements: [] };
      case "image":
        return { type: "image", url: chunk.url };
      case "localImage":
        return { type: "localImage", path: chunk.path };
      case "localFile":
        return {
          type: "text",
          text: `[Attached file: ${chunk.path}]`,
          text_elements: [],
        };
    }
  });
}

function buildShellEnvironmentPolicyConfig(
  envVars?: Record<string, string>,
): Record<string, string> | undefined {
  if (!envVars) {
    return undefined;
  }
  const config: Record<string, string> = {};
  for (const [key, value] of Object.entries(buildShellEnvOverrides(envVars))) {
    if (key.startsWith("CLOUDROOM_CODEX_")) continue;
    config[`shell_environment_policy.set.${key}`] = value;
  }
  return Object.keys(config).length > 0 ? config : undefined;
}

export interface CodexShellEnvironmentFilters {
  include_only?: string[] | null;
  filters?: Record<string, string> | null;
}

/**
 * Codex applies a user's `include_only` (or `filters` set to "include") after
 * `set`, so that allowlist would drop the thread identity Cloudroom sets (#840).
 * Adds exactly the keys this config sets to the user's allowlist.
 */
export function keepShellEnvironmentSetKeys(
  config: { [key in string]?: JsonValue },
  policy: CodexShellEnvironmentFilters | null | undefined,
): { [key in string]?: JsonValue } {
  const prefix = "shell_environment_policy.set.";
  const keys = Object.keys(config)
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
  if (keys.length === 0) return {};
  if (policy?.filters) {
    return Object.values(policy.filters).includes("include")
      ? Object.fromEntries(
          keys.map((key) => [
            `shell_environment_policy.filters.${key}`,
            "include",
          ]),
        )
      : {};
  }
  return policy?.include_only?.length
    ? {
        "shell_environment_policy.include_only": [
          ...new Set([...policy.include_only, ...keys]),
        ],
      }
    : {};
}

const THREAD_IDENTITY_ENV_KEYS = [
  "ROOM_THREAD_ID",
  "ROOM_THREAD_STORAGE",
  "ROOM_PROJECT_ID",
  "ROOM_ENVIRONMENT_ID",
] as const;

/**
 * Codex starts stdio MCP servers with only a few of its own variables, so tool
 * hosts with a shell tool (such as ctx_shell) never saw the thread identity
 * (#1532). Gives each configured stdio server the identity keys this config
 * sets for shells. A key the server's own `env` already sets is left alone.
 */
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
  const env = THREAD_IDENTITY_ENV_KEYS.flatMap((key) => {
    const value = config[`shell_environment_policy.set.${key}`];
    return typeof value === "string" ? [[key, value] as const] : [];
  });
  const result: Record<string, string> = {};
  for (const [name, server] of Object.entries(servers ?? {})) {
    if (!/^[\w-]+$/u.test(name) || typeof server.command !== "string") continue;
    for (const [key, value] of env) {
      if (server.env?.[key] !== undefined) continue;
      result[`mcp_servers.${name}.env.${key}`] = value;
    }
  }
  return result;
}

/**
 * The Codex app's bundled browser and computer-use plugins (`node_repl`,
 * `cua_repl`). They need that app's browser access host, so in Cloudroom they
 * fail with "The browser access host is unavailable" (#3770). Codex 0.151+
 * honors these per thread; older ones ignore them. `features.browser_use` and
 * the like gate only the Codex app, not these tools.
 */
const CODEX_APP_HOST_PLUGINS = [
  "browser",
  "chrome",
  "chrome-dev",
  "chrome-internal",
  "computer-use",
  "unified-computer-use",
] as const;

export function buildCodexConfig(
  args: BuildCodexConfigArgs,
): { [key in string]?: JsonValue } | undefined {
  const config: { [key in string]?: JsonValue } = {};
  if (args.threadId) {
    config["shell_environment_policy.set.ROOM_THREAD_ID"] = args.threadId;
  }
  const shellEnvironmentConfig = buildShellEnvironmentPolicyConfig(
    args.options?.envVars,
  );
  if (shellEnvironmentConfig) {
    Object.assign(config, shellEnvironmentConfig);
  }
  if (args.options?.reasoningLevel) {
    config["model_reasoning_effort"] = toCodexReasoningEffort(
      args.options.reasoningLevel,
    );
  }
  if (args.options?.contextWindow) {
    config["model_context_window"] = args.options.contextWindow;
  }
  config["features.default_mode_request_user_input"] = false;
  // Codex 0.163+: also removes request_user_input_async, which always returns
  // accepted:true though Cloudroom has no answer path (ADR 0108, #885).
  config["tools.experimental_request_user_input.enabled"] = false;
  if (args.options?.providerSubagentsEnabled === false) {
    config["features.multi_agent"] = false;
    config["features.multi_agent_v2.max_concurrent_threads_per_session"] = 1;
  }
  for (const plugin of CODEX_APP_HOST_PLUGINS) {
    config[`plugins.${plugin}@openai-bundled.enabled`] = false;
  }
  config["memories.use_memories"] = args.options?.memoryEnabled ?? true;
  config["memories.generate_memories"] = args.options?.memoryEnabled ?? true;
  if (args.options?.permissionScope === "workspace") {
    const writableRoots = combineWorkspaceWriteRoots(
      args.gitWritableRoots,
      args.additionalWorkspaceWriteRoots,
    );
    // Workspace only: Full access runs commands unsandboxed, and with the
    // profile on, Codex still runs bwrap to read AGENTS.md (#3622).
    Object.assign(
      config,
      buildPrivateDataDenyConfig(
        args.options.envVars,
        process.platform,
        args.cwd ? [args.cwd, ...writableRoots] : writableRoots,
      ),
    );
    if (writableRoots.length > 0) {
      config["sandbox_workspace_write.writable_roots"] = [...writableRoots];
    }
  }
  return Object.keys(config).length > 0 ? config : undefined;
}

const CLOUDROOM_PERMISSION_PROFILE = "cloudroom";
// CALLER_PROOF_DIRECTORY_NAME and its server key in @cloudroom/config.
const CALLER_PROOF_DIR_NAME = "caller-proofs";
const SERVER_KEY_FILE_NAME = "server-key";

/**
 * A Codex permission profile that denies sandboxed commands Cloudroom's
 * credential files (#2191). Each turn's `sandboxPolicy` still sets writes and
 * network, and Codex keeps this profile's deny entries on top. A thread-level
 * `sandbox` mode would replace the profile, so the bridge leaves it out while
 * this profile is set. Not on Windows, whose sandbox was not tested.
 */
export function buildPrivateDataDenyConfig(
  envVars: Record<string, string> | undefined,
  platform: NodeJS.Platform = process.platform,
  writableRoots: readonly string[] = [],
): { [key in string]?: JsonValue } {
  // The data folder's real path: Codex also hides a symlinked path's target,
  // and its Linux sandbox fails to start when it hides the same file twice
  // (Fedora Atomic's `/home` -> `var/home`).
  const dataDir = envVars?.ROOM_DATA_DIR?.trim();
  if (platform === "win32" || !dataDir) return {};
  // On Linux, to hide a missing path in a folder the sandbox can write
  // (the session's folder, its writable roots, /tmp, $TMPDIR), Codex's bwrap
  // makes an empty mode-444 file there, and a killed sandbox leaves it:
  // Cloudroom can't read that `cloudroom.json` (#3947). Such paths are left
  // out; a sandbox that can write the data folder can't protect it anyway.
  // Anywhere else bwrap makes no file, and hides a missing path from the
  // first command after it appears.
  const writable = [
    ...writableRoots,
    "/tmp",
    ...codexTempRoots(envVars),
  ].flatMap((root) => [root, realpathDirectoryIfPresent(root) ?? root]);
  const inWritable = (entry: string) =>
    writable.some((root) => isPathInsideOrEqual(root, entry));
  const realDataDir = realpathDirectoryIfPresent(dataDir) ?? dataDir;
  const proofs = path.join(realDataDir, CALLER_PROOF_DIR_NAME);
  const paths = privateDataPaths(realDataDir)
    // Codex keeps every deny entry for a command the user approved to run
    // outside the sandbox, so a denied `caller-proofs` failed room-cli's caller
    // proof there too (#4449). Outside every folder the sandbox can write, it
    // can't write the proofs anyway: only the server key in it stays denied.
    .map((entry) =>
      entry === proofs && fs.existsSync(entry) && !inWritable(entry)
        ? path.join(entry, SERVER_KEY_FILE_NAME)
        : entry,
    )
    .filter(
      (entry) =>
        platform !== "linux" || fs.existsSync(entry) || !inWritable(entry),
    );
  if (paths.length === 0) return {};
  return {
    default_permissions: CLOUDROOM_PERMISSION_PROFILE,
    [`permissions.${CLOUDROOM_PERMISSION_PROFILE}.filesystem`]: {
      ":root": "read",
      ":workspace_roots": { ".": "write" },
      ...Object.fromEntries(paths.map((entry) => [entry, "deny"])),
    },
    [`permissions.${CLOUDROOM_PERMISSION_PROFILE}.network.enabled`]: true,
  };
}

export function usesPrivateDataDenyProfile(
  config: { [key in string]?: JsonValue } | undefined,
): boolean {
  return config?.default_permissions === CLOUDROOM_PERMISSION_PROFILE;
}

interface CodexDynamicToolInput {
  name: string;
  description: string;
  inputSchema: unknown;
}

export function toCodexDynamicTools(
  dynamicTools: readonly CodexDynamicToolInput[] | undefined,
): DynamicToolSpec[] | undefined {
  return dynamicTools?.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    inputSchema: jsonValueSchema.parse(tool.inputSchema),
  }));
}
