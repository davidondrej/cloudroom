import { getProjectSourceByHost, type DbConnection } from "@cloudroom/db";
import {
  GIT_LAUNCH_FAILED_REASON,
  isLocalPathProjectSource,
  PERSONAL_PROJECT_ID,
  PLAIN_NON_GIT_DIRECTORY_REASON,
  type GitSourceInspection,
  type ProjectSource,
} from "@cloudroom/domain";
import type {
  PluginEnvironmentProviderAvailability,
  PluginEnvironmentProviderAvailabilityContext,
} from "@cloudroom/plugin-sdk/environment-provider";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import type { WorkSessionDeps } from "../../types.js";
import { callHostRetryableOnlineRpc } from "../hosts/online-rpc.js";
import {
  getNonDestroyedHostWithStatus,
  listPublicHostsWithStatus,
  requirePublicProject,
} from "../lib/entity-lookup.js";
import { runtimeErrorLogFields } from "../lib/error-log-fields.js";
import {
  acceptsEmptyInputs,
  parseProviderAvailabilityInvocation,
} from "../lib/provider-availability.js";
import {
  environmentProviderDecisionTimeoutMs,
  invokeEnvironmentProvider,
  type PluginEnvironmentProviderRecord,
} from "../plugins/plugin-environment-provider-registry.js";
import { resolveDefaultWorktreeBaseBranch } from "../projects/worktree-base-branch.js";
import { decideWithinBox } from "../threads/dispatch-hooks.js";

export type GitCheckoutUnavailableReason =
  | "invalid"
  | "non_git_directory"
  | "unborn";

export type GitCheckoutAvailability =
  | { status: "available" }
  | {
      message: string;
      reason: GitCheckoutUnavailableReason;
      status: "unavailable";
    };

export type EnvironmentProviderAvailabilityResolution =
  | { availability: PluginEnvironmentProviderAvailability; ok: true }
  | { message: string; ok: false };

export interface CheckoutInspectionCache {
  gitCheckoutAvailability: Map<string, Promise<GitCheckoutAvailability>>;
  projectSources: Map<string, ProjectSource | null>;
}

interface ProbeOutcome {
  availability: GitCheckoutAvailability;
  shouldCache: boolean;
}

const activeProbesByDb = new WeakMap<
  object,
  Map<string, Promise<ProbeOutcome>>
>();

function activeProbesFor(db: object): Map<string, Promise<ProbeOutcome>> {
  let table = activeProbesByDb.get(db);
  if (!table) {
    table = new Map();
    activeProbesByDb.set(db, table);
  }
  return table;
}

export function createCheckoutInspectionCache(): CheckoutInspectionCache {
  return {
    gitCheckoutAvailability: new Map(),
    projectSources: new Map(),
  };
}

export function gitCheckoutAvailabilityKey(
  hostId: string,
  checkoutPath: string,
): string {
  return JSON.stringify([hostId, checkoutPath]);
}

export function getCachedProjectSourceByHost(
  db: DbConnection,
  query: {
    cache?: CheckoutInspectionCache;
    hostId: string;
    projectId: string;
  },
): ProjectSource | null {
  const memo = query.cache?.projectSources;
  if (!memo) {
    return getProjectSourceByHost(db, query.projectId, query.hostId);
  }
  const cacheKey = `${query.projectId}\u0000${query.hostId}`;
  if (!memo.has(cacheKey)) {
    memo.set(
      cacheKey,
      getProjectSourceByHost(db, query.projectId, query.hostId),
    );
  }
  return memo.get(cacheKey) ?? null;
}

export function environmentProviderAcceptsEmptyInputs(
  providerRec: PluginEnvironmentProviderRecord,
): Promise<boolean> {
  const desc = `"${providerRec.provider.id}" environment provider empty inputs`;
  return acceptsEmptyInputs(providerRec.provider, (runValidation) =>
    invokeEnvironmentProvider(providerRec, desc, runValidation),
  );
}

export function environmentProviderMatchesContext(
  sessionDeps: WorkSessionDeps,
  providerRec: PluginEnvironmentProviderRecord,
  query: { hostId?: string; projectId: string },
): boolean {
  const project = requirePublicProject(sessionDeps.db, query.projectId);
  const { requires } = providerRec.provider;
  if (requires.projectless !== (project.id === PERSONAL_PROJECT_ID)) {
    return false;
  }
  if (requires.gitRemote && project.gitRemoteUrl === null) {
    return false;
  }

  const hosts =
    query.hostId !== undefined
      ? [getNonDestroyedHostWithStatus(sessionDeps, query.hostId)].filter(
          (row) => row !== null,
        )
      : listPublicHostsWithStatus(sessionDeps);

  const requiresCheckout = requires.projectCheckout || requires.gitCheckout;
  return hosts.some((host) => {
    if (!requiresCheckout || project.gitRemoteUrl !== null) {
      // A project with a Git remote is cloned onto the machine on first use.
      return true;
    }
    const src = getProjectSourceByHost(sessionDeps.db, project.id, host.id);
    return src !== null && isLocalPathProjectSource(src);
  });
}

export async function resolvePluginEnvironmentProviderAvailability(
  providerRec: PluginEnvironmentProviderRecord,
  ctx: PluginEnvironmentProviderAvailabilityContext,
): Promise<EnvironmentProviderAvailabilityResolution> {
  const probe = providerRec.provider.availability;
  if (!probe) {
    return { availability: { status: "available" }, ok: true };
  }
  const desc = `"${providerRec.provider.id}" environment provider availability`;
  const budgetMs = environmentProviderDecisionTimeoutMs();
  const call = await invokeEnvironmentProvider(providerRec, desc, () =>
    decideWithinBox(() => Promise.resolve(probe(ctx)), budgetMs),
  );
  return parseProviderAvailabilityInvocation(providerRec.pluginId, call);
}

export function classifyGitCheckoutAvailability(
  folderPath: string,
  inspected: GitSourceInspection,
): GitCheckoutAvailability {
  const { checkout } = inspected;
  const usable =
    resolveDefaultWorktreeBaseBranch(inspected) !== null ||
    (checkout.kind !== "unknown" && checkout.kind !== "unborn");
  if (usable) {
    return { status: "available" };
  }
  if (checkout.kind === "unborn") {
    return {
      message: `The project folder ${folderPath} has no commits to branch from. Make a first commit, or run it as a Cloud thread.`,
      reason: "unborn",
      status: "unavailable",
    };
  }
  if (checkout.reason.startsWith(GIT_LAUNCH_FAILED_REASON)) {
    // The folder may be fine; the host could not run Git at all (#2972).
    return {
      message: `Cloudroom could not check ${folderPath} because ${checkout.reason}. Restart Cloudroom and try again, or run it as a Cloud thread.`,
      reason: "invalid",
      status: "unavailable",
    };
  }
  const reason: GitCheckoutUnavailableReason =
    checkout.reason === PLAIN_NON_GIT_DIRECTORY_REASON
      ? "non_git_directory"
      : "invalid";
  return {
    message: `The project folder ${folderPath} is missing or git can't read it (${checkout.reason}). Change the folder in project settings, or run it as a Cloud thread.`,
    reason,
    status: "unavailable",
  };
}

async function runHostGitInspection(
  sessionDeps: WorkSessionDeps,
  hostId: string,
  folderPath: string,
): Promise<ProbeOutcome> {
  try {
    const inspected = await callHostRetryableOnlineRpc(sessionDeps, {
      command: {
        path: folderPath,
        remoteRefresh: "background",
        type: "host.inspect_git_source",
      },
      hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    return {
      availability: classifyGitCheckoutAvailability(folderPath, inspected),
      shouldCache: true,
    };
  } catch (err) {
    sessionDeps.logger.warn(
      { hostId, ...runtimeErrorLogFields(sessionDeps.config, err) },
      "Could not inspect the project checkout; allowing the environment",
    );
    return { availability: { status: "available" }, shouldCache: false };
  }
}

export async function resolveGitCheckoutAvailability(
  sessionDeps: WorkSessionDeps,
  req: {
    cache?: CheckoutInspectionCache;
    hostId: string;
    path: string;
  },
): Promise<GitCheckoutAvailability> {
  const key = gitCheckoutAvailabilityKey(req.hostId, req.path);
  const memoized = req.cache?.gitCheckoutAvailability.get(key);
  if (memoized) {
    return memoized;
  }

  const probes = activeProbesFor(sessionDeps.db);
  let active = probes.get(key);
  if (!active) {
    active = runHostGitInspection(sessionDeps, req.hostId, req.path).finally(
      () => {
        if (probes.get(key) === active) {
          probes.delete(key);
        }
      },
    );
    probes.set(key, active);
  }

  const outcome = await active;
  if (outcome.shouldCache && req.cache) {
    req.cache.gitCheckoutAvailability.set(
      key,
      Promise.resolve(outcome.availability),
    );
  }
  return outcome.availability;
}
