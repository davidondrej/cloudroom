import { z } from "zod";
import {
  getHostPathBasename,
  isAbsoluteHostPath,
  isHostPathRoot,
  isWindowsHostPath,
  isWindowsNetworkOrDevicePath,
  normalizeHostPath,
} from "./host-path.js";
import { jsonValueSchema } from "./json.js";
import { permissionModeSchema } from "./prompts.js";
import { count, flag, nonEmpty, num, positive, text } from "./shapes.js";

const timestamps = { createdAt: num, updatedAt: num };
const inputs = jsonValueSchema.nullable();

export const environmentMachineSelectionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("existing"), hostId: nonEmpty }),
  z.object({ type: z.literal("new"), machineProviderId: nonEmpty, inputs }),
]);
export type EnvironmentMachineSelection = z.infer<
  typeof environmentMachineSelectionSchema
>;

export const environmentStatusValues = [
  "creating",
  "provisioning",
  "ready",
  "error",
  "destroyed",
] as const;
export const environmentStatusSchema = z.enum(environmentStatusValues);
export type EnvironmentStatus = z.infer<typeof environmentStatusSchema>;

export const environmentWorkspaceDisplayKindSchema = z.enum([
  "managed-worktree",
  "unmanaged-worktree",
  "other",
]);
export type EnvironmentWorkspaceDisplayKind = z.infer<
  typeof environmentWorkspaceDisplayKindSchema
>;

export const discoveredWorkspacePropertiesSchema = z.object({
  path: nonEmpty,
  isGitRepo: flag,
  isWorktree: flag,
  branchName: text.nullable(),
  defaultBranch: text.nullable(),
});
export type DiscoveredWorkspaceProperties = z.infer<
  typeof discoveredWorkspacePropertiesSchema
>;

const teardownStatus = z.enum(["running", "failed", "removed"]);

export const environmentSchema = z.object({
  id: text,
  name: text.nullable(),
  projectId: text,
  hostId: text,
  path: text.nullable(),
  isGitRepo: flag,
  isWorktree: flag,
  branchName: text.nullable(),
  baseBranch: text.nullable(),
  defaultBranch: text.nullable(),
  mergeBaseBranch: text.nullable(),
  status: environmentStatusSchema,
  environmentProviderId: text.nullable(),
  lifecycle: z.object({
    /**
     * "parked": the folder was removed after archiving, and `path` is where it
     * comes back. Use the folder only while "active".
     */
    phase: z.enum([
      "active",
      "parked",
      "restoring",
      "retiring",
      "teardown",
      "destroyed",
    ]),
    /** Why the last rebuild failed. The thread's next message retries it. */
    restoreError: text.optional(),
    /** Why a retiring folder was kept. Checked again at `retireAt`. */
    keepReason: text.optional(),
    retireAt: num.nullable(),
    teardown: z
      .object({
        status: teardownStatus,
        attempt: count,
        message: text.optional(),
      })
      .nullable(),
  }),
  environmentProviderSelection: z
    .object({ machine: environmentMachineSelectionSchema, inputs })
    .nullable(),
  environmentProviderInstanceKey: text.nullable(),
  managed: flag,
  workspaceProvisionType: z
    .enum(["unmanaged", "managed-worktree", "personal"])
    .nullable(),
  ...timestamps,
});
export type Environment = z.infer<typeof environmentSchema>;
export type EnvironmentProviderSelection = NonNullable<
  Environment["environmentProviderSelection"]
>;
export type WorkspaceProvisionType = NonNullable<
  Environment["workspaceProvisionType"]
>;

type MaybeEnvironment<Key extends keyof Environment> =
  | Pick<Environment, Key>
  | null
  | undefined;

/** True while a parked worktree's folder is gone. */
export function isEnvironmentParked(
  environment: MaybeEnvironment<"lifecycle">,
): boolean {
  const phase = environment?.lifecycle?.phase;
  return phase === "parked" || phase === "restoring";
}

/** Why a parked worktree's folder can't be used yet, or null. */
export function parkedEnvironmentMessage(
  environment: MaybeEnvironment<"lifecycle">,
): string | null {
  if (!environment || !isEnvironmentParked(environment)) return null;
  const { phase, restoreError } = environment.lifecycle;
  if (phase === "restoring") return "Being rebuilt. Try again in a moment.";
  return restoreError === undefined
    ? "Parked to save disk. Returns on your next message."
    : `${restoreError} Send the thread a message to retry.`;
}

export function resolveEnvironmentMergeBaseBranch(
  environment: MaybeEnvironment<
    "baseBranch" | "defaultBranch" | "mergeBaseBranch"
  >,
): string | undefined {
  const { mergeBaseBranch, baseBranch, defaultBranch } = environment ?? {};
  return mergeBaseBranch ?? baseBranch ?? defaultBranch ?? undefined;
}

export type EnvironmentLifecycleEventType =
  | "provision.requested"
  | "provision.succeeded"
  | "provision.failed"
  | "provision.cancelled"
  | "destroy.recorded";
export type EnvironmentLifecycleEvent = {
  [Type in EnvironmentLifecycleEventType]: { type: Type };
}[EnvironmentLifecycleEventType];

type Transition =
  | EnvironmentStatus
  | {
      withWorkspacePath: EnvironmentStatus;
      withoutWorkspacePath: EnvironmentStatus;
    };

const settledTransitions = {
  "provision.requested": "provisioning",
  "destroy.recorded": "destroyed",
} as const;

/** Status, then event, then the next status. A missing event is not allowed. */
export const ENVIRONMENT_LIFECYCLE: Record<
  EnvironmentStatus,
  Partial<Record<EnvironmentLifecycleEventType, Transition>>
> = {
  creating: {
    "provision.requested": "provisioning",
    "provision.failed": "error",
    "provision.cancelled": "error",
    "destroy.recorded": "destroyed",
  },
  provisioning: {
    "provision.succeeded": "ready",
    "provision.failed": "error",
    "provision.cancelled": {
      withWorkspacePath: "ready",
      withoutWorkspacePath: "destroyed",
    },
  },
  ready: settledTransitions,
  error: settledTransitions,
  destroyed: {},
};

export interface EnvironmentLifecycleRowState {
  path: string | null;
  status: EnvironmentStatus;
}
export type EnvironmentLifecycleNoopReason = "illegal-transition";

export function evaluateEnvironmentLifecycleEvent({
  environment: { path, status },
  event,
}: {
  environment: EnvironmentLifecycleRowState;
  event: EnvironmentLifecycleEvent;
}):
  | { to: EnvironmentStatus }
  | { noop: EnvironmentLifecycleNoopReason; detail: string } {
  const next = ENVIRONMENT_LIFECYCLE[status][event.type];
  if (!next) {
    return {
      noop: "illegal-transition",
      detail: `no transition for ${event.type} from status ${status}`,
    };
  }
  if (typeof next === "string") return { to: next };
  return {
    to: path === null ? next.withoutWorkspacePath : next.withWorkspacePath,
  };
}

export const PERSONAL_PROJECT_ID = "proj_personal";

/** Which of the user's own MCP servers an agent may start. */
export const mcpScopeSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.enum(["all", "none"]) }),
  z.strictObject({
    mode: z.literal("selected"),
    allow: z.array(nonEmpty.max(128)).max(200),
  }),
]);
export type McpScope = z.infer<typeof mcpScopeSchema>;

export interface ProjectMcpServerEntry {
  name: string;
  /** claude-user, claude-project, claude-plugin, or codex-config. */
  sources: string[];
}

export const projectSchema = z.object({
  id: text,
  kind: z.enum(["standard", "personal"]),
  name: text,
  gitRemoteUrl: text.nullable(),
  mcpConfig: mcpScopeSchema.nullable().optional(),
  ...timestamps,
});
export type Project = z.infer<typeof projectSchema>;
export type ProjectKind = Project["kind"];

/** Personal project threads never run in a project folder or worktree. */
export function personalProjectAllowsEnvironment({
  type,
  workspace,
}: {
  type: string;
  workspace?: { type: string; path?: string | null };
}): boolean {
  if (type !== "host") {
    return ["reuse", "provider", "project-default"].includes(type);
  }
  return (
    workspace?.type === "personal" ||
    (workspace?.type === "unmanaged" && workspace.path === null)
  );
}

export const projectSourceSchema = z.object({
  id: text,
  projectId: text,
  isDefault: flag,
  ...timestamps,
  type: z.literal("local_path"),
  hostId: text,
  path: text,
});
export type ProjectSource = z.infer<typeof projectSourceSchema>;
export type LocalPathProjectSource = ProjectSource;
export type ProjectSourceType = ProjectSource["type"];

export function isLocalPathProjectSource(
  candidate: ProjectSource,
): candidate is LocalPathProjectSource {
  return candidate.type === "local_path";
}

export function findLocalPathProjectSourceForHost(
  candidates: readonly ProjectSource[],
  wantedHostId: string,
): LocalPathProjectSource | undefined {
  return candidates.find(({ hostId }) => hostId === wantedHostId);
}

export const INVALID_PROJECT_PATH_MESSAGE =
  "Project path must be an absolute path.";
export const PROJECT_PATH_ROOT_MESSAGE =
  "Project path must point to a project directory, not the filesystem root.";
export const UNSUPPORTED_WINDOWS_NETWORK_PROJECT_PATH_MESSAGE =
  "Windows network paths are not supported. Map the share to a drive letter and use a path like C:\\Users\\me\\repo.";

export function isAbsoluteProjectPath(path: string): boolean {
  const trimmed = path.trim();
  return trimmed.startsWith("/") || isWindowsHostPath(trimmed);
}

export function normalizeProjectPathInput(path: string): string {
  // A POSIX folder name can end in spaces (#2666).
  const input = path.trimStart().replace(/[\t\n\v\f\r]+$/u, "");
  if (isWindowsHostPath(input)) {
    return normalizeHostPath(input.trimEnd()) ?? input.trimEnd();
  }
  return input === "/" ? input : input.replace(/\/+$/u, "");
}

export function getProjectPathValidationMessage(input: string): string | null {
  const normalized = normalizeProjectPathInput(input);
  if (
    isWindowsNetworkOrDevicePath(normalized) &&
    !isAbsoluteHostPath(normalized)
  ) {
    return UNSUPPORTED_WINDOWS_NETWORK_PROJECT_PATH_MESSAGE;
  }
  if (!isAbsoluteProjectPath(normalized)) return INVALID_PROJECT_PATH_MESSAGE;
  const isRoot =
    normalized === "/" ||
    (isWindowsHostPath(normalized) && isHostPathRoot(normalized));
  return isRoot ? PROJECT_PATH_ROOT_MESSAGE : null;
}

export function deriveProjectNameFromPath(path: string): string {
  const normalized = normalizeProjectPathInput(path);
  if (isWindowsHostPath(normalized)) {
    const isFolder = getProjectPathValidationMessage(normalized) === null;
    return (isFolder && getHostPathBasename(normalized)) || "";
  }
  return normalized.startsWith("/") ? normalized.split("/").at(-1)! : "";
}

export const hostStatusSchema = z.enum(["connected", "disconnected"]);

export const machineLifecycleSchema = z.object({
  phase: z.enum([
    "creating",
    "active",
    "suspending",
    "suspended",
    "resuming",
    "removing",
    "destroyed",
  ]),
  suspendedAt: num.nullable(),
  message: text.nullable(),
  pendingLog: text,
  teardown: z.object({ status: teardownStatus, attempt: count }).nullable(),
});
export type MachineLifecycle = z.infer<typeof machineLifecycleSchema>;

export const hostPlatformSchema = z.enum([
  "darwin",
  "linux",
  "wsl",
  "win32",
  "unknown",
]);
export type HostPlatform = z.infer<typeof hostPlatformSchema>;

export const hostSchema = z.object({
  id: text,
  name: text,
  type: z.enum(["persistent", "ephemeral"]),
  status: hostStatusSchema,
  machineProviderId: text.nullable(),
  lifecycle: machineLifecycleSchema,
  maxPermissionMode: permissionModeSchema,
  platform: hostPlatformSchema.nullable().optional(),
  lastSeenAt: num.nullable(),
  lastRejectedProtocolVersion: positive.nullable(),
  ...timestamps,
});
export type Host = z.infer<typeof hostSchema>;

export const FILE_LIST_QUERY_MAX_LENGTH = 256;
export const FILE_LIST_LIMIT_MAX = 10_000;
export const FILE_LIST_EXCLUDE_NAME_MAX_LENGTH = 255;
export const FILE_LIST_EXCLUDE_NAMES_MAX = 100;
export const BRANCH_LIST_QUERY_MAX_LENGTH = 256;
export const BRANCH_LIST_LIMIT_MAX = 1000;
