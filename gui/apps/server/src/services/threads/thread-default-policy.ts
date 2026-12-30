import { getEnvironmentProvider } from "../plugins/plugin-environment-provider-registry.js";
import type {
  AvailableModel,
  LocalPathProjectSource,
  PermissionMode,
  ProjectExecutionDefaults,
  RecordedPermissionMode,
  ReasoningLevel,
  ServiceTier,
  Thread,
} from "@cloudroom/domain";
import { getEnvironment } from "@cloudroom/db";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "../environments/environment-provider-ids.js";
import {
  PERSONAL_PROJECT_ID,
  clampPermissionModeToCeiling,
  defaultReasoningLevel,
  isLocalPathProjectSource,
  permissionModeRank,
  reconcileReasoningLevel,
} from "@cloudroom/domain";
import type {
  EnvironmentArgs,
  ProviderEnvironmentArgs,
} from "@cloudroom/server-contract";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import {
  classifyGitCheckoutAvailability,
  getCachedProjectSourceByHost,
  gitCheckoutAvailabilityKey,
  resolveGitCheckoutAvailability,
  type CheckoutInspectionCache,
  type GitCheckoutAvailability,
} from "../environments/provider-availability.js";
import type { WorkSessionDeps } from "../../types.js";
import type { ProviderRegistryService } from "../providers/provider-registry.js";
import { ApiError } from "../../errors.js";
import { callHostRetryableOnlineRpc } from "../hosts/online-rpc.js";
import { requirePrimaryHostId } from "../hosts/primary-host.js";
import { requireConnectedHostSession } from "../lib/entity-lookup.js";
import type { HostNotConnectedStep } from "../lib/lifecycle-api-errors.js";
import { resolveProjectWorkspaceTarget } from "../projects/project-workspace.js";
import { resolveDefaultWorktreeBaseBranch } from "../projects/worktree-base-branch.js";
import {
  checkoutProviderInputs,
  worktreeProviderInputs,
} from "./thread-environment-placement.js";
import { isLiveParentThread, type ParentThread } from "./thread-parent.js";
import { getSupportedReasoningLevelsForProvider } from "./thread-reasoning-policy.js";

export const DEFAULT_SERVICE_TIER: ServiceTier = "default";
export const DEFAULT_REASONING_LEVEL: ReasoningLevel =
  defaultReasoningLevel(undefined);

const DEFAULT_PERMISSION_MODE: PermissionMode = "full";

function listDefaultProviderIdCandidates(
  registry: ProviderRegistryService,
): string[] {
  const available = registry
    .list()
    .filter((registration) => registration.info.available)
    .map((registration) => registration.info.id);
  const preferred = registry.getUserDefaultProviderId();
  if (preferred !== null && available.includes(preferred)) {
    return [preferred, ...available.filter((id) => id !== preferred)];
  }
  return available;
}

function requireDefaultProviderId(registry: ProviderRegistryService): string {
  const providerId = listDefaultProviderIdCandidates(registry)[0];
  if (providerId === undefined) {
    throw new ApiError(
      409,
      "no_provider_available",
      "No agent provider is enabled. Enable an agent provider plugin in Settings → Plugins to start a thread.",
    );
  }
  return providerId;
}

interface ResolveCreateThreadExecutionDefaultsArgs {
  requestedProviderId?: string;
  storedDefaults: ProjectExecutionDefaults | null;
}

interface CreateThreadExecutionDefaultsResolved {
  executionDefaults: ProjectExecutionDefaults | null;
  providerId: string;
  providerFallbackCandidates: readonly string[];
}

interface IsManagedChildThreadArgs {
  parentThread?: ParentThread | null;
  thread: Pick<Thread, "parentThreadId" | "projectId">;
}

interface ResolveThreadDefaultPermissionModeArgs {
  thread: Pick<Thread, "providerId">;
}

interface ResolveThreadExecutionPermissionModeArgs {
  /** Whether the thread is still in Codex's Plan mode; read only before a saved mode narrows (#4368). */
  isInPlanMode?: () => boolean;
  lastExecutionPermissionMode?: RecordedPermissionMode;
  parentThread?: ParentThread | null;
  parentThreadExecutionPermissionMode?: RecordedPermissionMode;
  projectExecutionPermissionMode?: PermissionMode;
  requestedPermissionMode?: PermissionMode;
  thread: Pick<
    Thread,
    "originKind" | "parentThreadId" | "projectId" | "providerId"
  >;
}

interface ResolveCreateThreadEnvironmentArgs {
  checkoutInspectionCache?: CheckoutInspectionCache;
  /** How a create refuses a primary machine that isn't connected (#2733). */
  hostRefusal?: HostNotConnectedStep;
  parentThread: ParentThread | null;
  projectId: string;
  /** Wakes a host before its checkout is inspected; a suspended host can't answer (#2704). */
  readyHost?: (hostId: string) => Promise<void>;
  requestedEnvironment: CreateThreadEnvironment;
}

interface ResolveSupportedPermissionModeArgs {
  preferredPermissionMode: PermissionMode;
  providerId: string;
}

type CreateThreadEnvironment =
  | EnvironmentArgs
  | ProviderEnvironmentArgs
  | { type: "project-default" };
export type ResolvedCreateThreadEnvironment = Exclude<
  CreateThreadEnvironment,
  { type: "project-default" }
>;

type ImplicitHostDefaultEnvironment = Extract<
  EnvironmentArgs,
  { type: "host" }
> & {
  workspace: { branch?: undefined; path: null; type: "unmanaged" };
};

function isImplicitHostDefaultEnvironment(
  environment: ResolvedCreateThreadEnvironment,
): environment is ImplicitHostDefaultEnvironment {
  return (
    environment.type === "host" &&
    environment.workspace.type === "unmanaged" &&
    environment.workspace.path === null &&
    environment.workspace.branch === undefined
  );
}

function isPersonalWorkspaceEnvironment(
  environment: CreateThreadEnvironment,
): boolean {
  return (
    environment.type === "project-default" ||
    (environment.type === "host" &&
      environment.workspace.type === "personal") ||
    (environment.type === "provider" &&
      environment.environmentProviderId ===
        DEFAULT_ENVIRONMENT_PROVIDER_ID.personalWorkspace)
  );
}

function requireHostEnvironmentId(
  environment: Extract<EnvironmentArgs, { type: "host" }>,
): string {
  if (environment.hostId !== undefined) {
    return environment.hostId;
  }
  throw new Error("Host environment is missing hostId");
}

function isManagedChildThread(args: IsManagedChildThreadArgs): boolean {
  if (args.thread.parentThreadId === null) {
    return false;
  }

  return isLiveParentThread({ parentThread: args.parentThread ?? null });
}

function resolveSupportedPermissionMode(
  registry: ProviderRegistryService,
  args: ResolveSupportedPermissionModeArgs,
): PermissionMode {
  const permissionModes = registry.getSupportedPermissionModes(args.providerId);
  if (!permissionModes) {
    return args.preferredPermissionMode;
  }

  if (permissionModes.includes(args.preferredPermissionMode)) {
    return args.preferredPermissionMode;
  }
  if (permissionModes.includes(DEFAULT_PERMISSION_MODE)) {
    return DEFAULT_PERMISSION_MODE;
  }
  if (permissionModes.includes("full")) {
    return "full";
  }
  return permissionModes[0] ?? DEFAULT_PERMISSION_MODE;
}

export function resolveCreateThreadExecutionDefaults(
  registry: ProviderRegistryService,
  args: ResolveCreateThreadExecutionDefaultsArgs,
): CreateThreadExecutionDefaultsResolved {
  const isProductDefault =
    args.requestedProviderId === undefined &&
    args.storedDefaults?.providerId === undefined;
  const defaultCandidates = isProductDefault
    ? listDefaultProviderIdCandidates(registry)
    : [];
  const providerId =
    args.requestedProviderId ??
    args.storedDefaults?.providerId ??
    requireDefaultProviderId(registry);
  const registration = registry.get(providerId);
  if (registration !== null && !registration.info.available) {
    throw new ApiError(
      409,
      "provider_unavailable",
      `${registration.info.displayName} is unavailable because its provider plugin failed to load.`,
    );
  }

  const storedDefaults =
    args.storedDefaults?.providerId === providerId ? args.storedDefaults : null;
  return {
    executionDefaults: storedDefaults,
    providerId,
    providerFallbackCandidates: defaultCandidates.filter(
      (id) => id !== providerId,
    ),
  };
}

/** A level that is not passed in explicitly, like the model's own default or a
 *  saved one, can be one the provider rejects, like opencode's "none" (#2239).
 *  Moves it to the nearest level both the model and the provider accept, and
 *  keeps it when they share none. */
export function supportedReasoningLevel(
  registry: ProviderRegistryService,
  args: { level: ReasoningLevel; model: AvailableModel; providerId: string },
): ReasoningLevel {
  const providerLevels = getSupportedReasoningLevelsForProvider(
    registry,
    args.providerId,
  );
  if (providerLevels.length === 0 || providerLevels.includes(args.level)) {
    return args.level;
  }
  const shared = args.model.supportedReasoningEfforts
    .map((effort) => effort.reasoningEffort)
    .filter((level) => providerLevels.includes(level));
  return shared.length > 0
    ? reconcileReasoningLevel(args.level, shared)
    : args.level;
}

export function buildProviderThreadExecutionDefaults(
  registry: ProviderRegistryService,
  args: {
    model: AvailableModel;
    providerId: string;
  },
): ProjectExecutionDefaults {
  return {
    providerId: args.providerId,
    model: args.model.model,
    reasoningLevel: defaultReasoningLevel(args.model),
    permissionMode: resolveSupportedPermissionMode(registry, {
      providerId: args.providerId,
      preferredPermissionMode: DEFAULT_PERMISSION_MODE,
    }),
    serviceTier: DEFAULT_SERVICE_TIER,
  };
}

function requireDefaultEnvironmentProvider(id: string): string {
  if (getEnvironmentProvider(id) === undefined) {
    throw new ApiError(
      409,
      "environment_provider_rejected",
      `The default environment provider "${id}" is unavailable. Enable its plugin or explicitly choose another environment.`,
    );
  }
  return id;
}

async function inspectHostProjectCheckout(
  deps: WorkSessionDeps,
  args: {
    checkoutInspectionCache?: CheckoutInspectionCache;
    hostId: string;
    projectId: string;
  },
): Promise<{
  availability: GitCheckoutAvailability;
  source: LocalPathProjectSource;
} | null> {
  const source = getCachedProjectSourceByHost(deps.db, {
    ...(args.checkoutInspectionCache !== undefined
      ? { cache: args.checkoutInspectionCache }
      : {}),
    hostId: args.hostId,
    projectId: args.projectId,
  });
  if (source === null || !isLocalPathProjectSource(source)) return null;
  const availability = await resolveGitCheckoutAvailability(deps, {
    ...(args.checkoutInspectionCache !== undefined
      ? { cache: args.checkoutInspectionCache }
      : {}),
    hostId: args.hostId,
    path: source.path,
  });
  return { availability, source };
}

async function hasUsableGitCheckout(
  deps: WorkSessionDeps,
  args: {
    checkoutInspectionCache?: CheckoutInspectionCache;
    hostId: string;
    projectId: string;
  },
): Promise<boolean> {
  const inspected = await inspectHostProjectCheckout(deps, args);
  return inspected === null || inspected.availability.status === "available";
}

function requireConnectedCreateHostId(
  deps: WorkSessionDeps,
  refusal: HostNotConnectedStep | undefined,
): string {
  const hostId = requirePrimaryHostId(deps);
  requireConnectedHostSession(deps, hostId, refusal);
  return hostId;
}

export async function resolveProjectDefaultThreadEnvironment(
  deps: WorkSessionDeps,
  args: {
    checkoutInspectionCache?: CheckoutInspectionCache;
    hostRefusal?: HostNotConnectedStep;
    projectId: string;
  },
): Promise<ResolvedCreateThreadEnvironment> {
  if (args.projectId === PERSONAL_PROJECT_ID) {
    return {
      type: "provider",
      environmentProviderId: requireDefaultEnvironmentProvider(
        DEFAULT_ENVIRONMENT_PROVIDER_ID.personalWorkspace,
      ),
      machine: {
        type: "existing",
        hostId: requireConnectedCreateHostId(deps, args.hostRefusal),
      },
      inputs: null,
    };
  }

  const hostId = requireConnectedCreateHostId(deps, args.hostRefusal);
  const source = resolveProjectWorkspaceTarget(deps, {
    hostId,
    projectId: args.projectId,
  });
  const checkout = await callHostRetryableOnlineRpc(deps, {
    hostId,
    timeoutMs: COMMAND_TIMEOUT_MS,
    command: {
      type: "host.inspect_git_source",
      path: source.path,
      remoteRefresh: "background",
    },
  });
  args.checkoutInspectionCache?.gitCheckoutAvailability.set(
    gitCheckoutAvailabilityKey(hostId, source.path),
    Promise.resolve(classifyGitCheckoutAvailability(source.path, checkout)),
  );
  const baseBranch = resolveDefaultWorktreeBaseBranch(checkout);
  if (baseBranch === null) {
    return {
      type: "provider",
      environmentProviderId: requireDefaultEnvironmentProvider(
        DEFAULT_ENVIRONMENT_PROVIDER_ID.projectCheckout,
      ),
      machine: { type: "existing", hostId },
      inputs: checkoutProviderInputs(source.path, undefined),
    };
  }

  return {
    type: "provider",
    environmentProviderId: requireDefaultEnvironmentProvider(
      DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree,
    ),
    machine: { type: "existing", hostId },
    inputs: worktreeProviderInputs({ kind: "named", name: baseBranch }),
  };
}

export async function resolveCreateThreadEnvironment(
  deps: WorkSessionDeps,
  args: ResolveCreateThreadEnvironmentArgs,
): Promise<ResolvedCreateThreadEnvironment> {
  const parentThread = args.parentThread;
  const hasLiveParent = isLiveParentThread({ parentThread });
  if (
    hasLiveParent &&
    parentThread?.projectId === PERSONAL_PROJECT_ID &&
    args.projectId === PERSONAL_PROJECT_ID &&
    isPersonalWorkspaceEnvironment(args.requestedEnvironment)
  ) {
    if (!parentThread.environmentId) {
      throw new Error("Personal parent thread is missing an environment");
    }
    const requested = args.requestedEnvironment;
    const hostId =
      requested.type === "host"
        ? requested.hostId
        : requested.type === "provider" && requested.machine?.type === "existing"
          ? requested.machine.hostId
          : undefined;
    const parentEnvironment =
      hostId === undefined
        ? null
        : getEnvironment(deps.db, parentThread.environmentId);
    if (parentEnvironment === null || parentEnvironment.hostId === hostId) {
      return { type: "reuse", environmentId: parentThread.environmentId };
    }
  }
  if (
    hasLiveParent &&
    parentThread?.projectId === args.projectId &&
    args.projectId !== PERSONAL_PROJECT_ID &&
    args.requestedEnvironment.type === "project-default"
  ) {
    if (!parentThread.environmentId) {
      throw new Error("Parent thread is missing an environment");
    }
    const parentEnvironment = getEnvironment(
      deps.db,
      parentThread.environmentId,
    );
    if (parentEnvironment === null) {
      throw new Error("Parent thread environment is missing");
    }
    if (
      !(await hasUsableGitCheckout(deps, {
        ...(args.checkoutInspectionCache !== undefined
          ? { checkoutInspectionCache: args.checkoutInspectionCache }
          : {}),
        hostId: parentEnvironment.hostId,
        projectId: args.projectId,
      }))
    ) {
      return { type: "reuse", environmentId: parentEnvironment.id };
    }
    return {
      type: "provider",
      environmentProviderId: requireDefaultEnvironmentProvider(
        DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree,
      ),
      machine: { type: "existing", hostId: parentEnvironment.hostId },
      inputs: worktreeProviderInputs({ kind: "default" }),
    };
  }
  const environment =
    args.requestedEnvironment.type === "project-default"
      ? await resolveProjectDefaultThreadEnvironment(deps, {
          ...(args.checkoutInspectionCache !== undefined
            ? { checkoutInspectionCache: args.checkoutInspectionCache }
            : {}),
          ...(args.hostRefusal !== undefined
            ? { hostRefusal: args.hostRefusal }
            : {}),
          projectId: args.projectId,
        })
      : args.requestedEnvironment;

  if (
    args.projectId === PERSONAL_PROJECT_ID &&
    isImplicitHostDefaultEnvironment(environment)
  ) {
    return {
      type: "provider",
      environmentProviderId: requireDefaultEnvironmentProvider(
        DEFAULT_ENVIRONMENT_PROVIDER_ID.personalWorkspace,
      ),
      machine: {
        type: "existing",
        hostId: requireHostEnvironmentId(environment),
      },
      inputs: null,
    };
  }

  if (hasLiveParent && isImplicitHostDefaultEnvironment(environment)) {
    const hostId = requireHostEnvironmentId(environment);
    await args.readyHost?.(hostId);
    const inspected = await inspectHostProjectCheckout(deps, {
      ...(args.checkoutInspectionCache !== undefined
        ? { checkoutInspectionCache: args.checkoutInspectionCache }
        : {}),
      hostId,
      projectId: args.projectId,
    });
    if (inspected !== null && inspected.availability.status !== "available") {
      // An explicit machine that is the parent's own host keeps #822 reuse
      // whenever git-worktree is unavailable; another host only falls back to
      // its registered folder when it is a plain directory or unborn repo (#2704).
      const parentEnvironment =
        parentThread?.projectId === args.projectId && parentThread.environmentId
          ? getEnvironment(deps.db, parentThread.environmentId)
          : null;
      if (parentEnvironment?.hostId === hostId) {
        return { type: "reuse", environmentId: parentEnvironment.id };
      }
      if (
        inspected.availability.reason === "non_git_directory" ||
        inspected.availability.reason === "unborn"
      ) {
        return {
          type: "provider",
          environmentProviderId: requireDefaultEnvironmentProvider(
            DEFAULT_ENVIRONMENT_PROVIDER_ID.projectCheckout,
          ),
          machine: { type: "existing", hostId },
          inputs: checkoutProviderInputs(inspected.source.path, undefined),
        };
      }
    }
    return {
      type: "provider",
      environmentProviderId: requireDefaultEnvironmentProvider(
        DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree,
      ),
      machine: { type: "existing", hostId },
      inputs: worktreeProviderInputs({ kind: "default" }),
    };
  }
  if (
    hasLiveParent &&
    environment.type === "provider" &&
    environment.environmentProviderId ===
      DEFAULT_ENVIRONMENT_PROVIDER_ID.projectCheckout &&
    args.requestedEnvironment.type === "project-default" &&
    environment.machine?.type === "existing" &&
    (await hasUsableGitCheckout(deps, {
      ...(args.checkoutInspectionCache !== undefined
        ? { checkoutInspectionCache: args.checkoutInspectionCache }
        : {}),
      hostId: environment.machine.hostId,
      projectId: args.projectId,
    }))
  ) {
    return {
      type: "provider",
      environmentProviderId: requireDefaultEnvironmentProvider(
        DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree,
      ),
      machine: environment.machine,
      inputs: worktreeProviderInputs({ kind: "default" }),
    };
  }

  return environment;
}

export function resolveThreadDefaultPermissionMode(
  registry: ProviderRegistryService,
  args: ResolveThreadDefaultPermissionModeArgs,
): PermissionMode {
  return resolveSupportedPermissionMode(registry, {
    providerId: args.thread.providerId,
    preferredPermissionMode: DEFAULT_PERMISSION_MODE,
  });
}

export function resolveThreadExecutionPermissionMode(
  registry: ProviderRegistryService,
  args: ResolveThreadExecutionPermissionModeArgs,
): PermissionMode {
  const permissionMode = resolvePreferredThreadExecutionPermissionMode(
    registry,
    args,
  );
  if (
    !isManagedChildThread(args) ||
    args.parentThreadExecutionPermissionMode === undefined
  ) {
    return permissionMode;
  }

  const ceiling = normalizeRecordedPermissionMode(
    args.parentThreadExecutionPermissionMode,
  );
  const supported = registry.getSupportedPermissionModes(
    args.thread.providerId,
  );
  return (
    clampPermissionModeToCeiling({
      ceiling,
      permissionMode,
      ...(supported ? { permissionModes: supported } : {}),
    }) ?? ceiling
  );
}

function resolvePreferredThreadExecutionPermissionMode(
  registry: ProviderRegistryService,
  args: ResolveThreadExecutionPermissionModeArgs,
): PermissionMode {
  if (args.requestedPermissionMode) {
    return args.requestedPermissionMode;
  }
  if (args.lastExecutionPermissionMode) {
    return narrowToSupportedPermissionMode(
      registry,
      args,
      normalizeRecordedPermissionMode(args.lastExecutionPermissionMode),
    );
  }

  if (
    isManagedChildThread(args) &&
    args.parentThreadExecutionPermissionMode !== undefined
  ) {
    return resolveSupportedPermissionMode(registry, {
      providerId: args.thread.providerId,
      preferredPermissionMode: normalizeRecordedPermissionMode(
        args.parentThreadExecutionPermissionMode,
      ),
    });
  }

  const defaultPermissionMode = resolveThreadDefaultPermissionMode(registry, {
    thread: args.thread,
  });
  return narrowToSupportedPermissionMode(
    registry,
    args,
    args.projectExecutionPermissionMode ?? defaultPermissionMode,
  );
}

/** A saved mode the thread's agent doesn't offer, like Auto after a switch to Antigravity (#4368): the widest mode it
 *  offers that is no wider. It never widens: with none, the mode stays and the send refuses it. Nor does it run a
 *  thread still in Plan mode, or one that can't tell, without Plan: no other agent keeps it, and edits would run
 *  before the plan is approved. */
function narrowToSupportedPermissionMode(
  registry: ProviderRegistryService,
  args: ResolveThreadExecutionPermissionModeArgs,
  permissionMode: PermissionMode,
): PermissionMode {
  const supported = registry.getSupportedPermissionModes(
    args.thread.providerId,
  );
  if (
    !supported ||
    supported.includes(permissionMode) ||
    args.isInPlanMode?.() !== false
  ) {
    return permissionMode;
  }
  const ceilingRank = permissionModeRank(permissionMode);
  const narrowed = supported
    .filter((mode) => permissionModeRank(mode) <= ceilingRank)
    .sort(
      (left, right) => permissionModeRank(right) - permissionModeRank(left),
    )[0];
  return narrowed ?? permissionMode;
}

function normalizeRecordedPermissionMode(
  permissionMode: RecordedPermissionMode,
): PermissionMode {
  switch (permissionMode) {
    case "accept-edits":
    case "auto":
    case "full":
      return permissionMode;
    case "workspace-write":
    case "readonly":
      return "accept-edits";
  }
}
