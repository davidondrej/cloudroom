import { randomUUID } from "node:crypto";
import { getProjectSourceByHost } from "@cloudroom/db";
import { stripGitUrlCredentials } from "@cloudroom/domain";
import type { PluginEnvironmentProviderProgress } from "@cloudroom/plugin-sdk/environment-provider";
import { COMMAND_TIMEOUT_MS } from "../../constants.js";
import { ApiError } from "../../errors.js";
import type { CommandResultSideEffectsDeps } from "../../internal/command-result-side-effects.js";
import { cloneTarget } from "../cloudroom/local-repos.js";
import { registerEnvironmentProgressReport } from "../environments/environment-hooks.js";
import { resolveHostEnvironment } from "../hosts/host-environment.js";
import { runLiveHostCommand } from "../hosts/live-command.js";
import { callHostRetryableOnlineRpcForWork } from "../hosts/online-rpc.js";
import { readPrimaryHostIdFromDataDir } from "../hosts/primary-host.js";
import { createCloneProgressReporter } from "./clone-progress.js";
import {
  pendingSourceRegistryForDb,
  registerProjectSourceOnHost,
  type RegisteredProjectSource,
} from "./project-source-store.js";

export {
  fillProjectGitRemote,
  hasPendingProjectSourceSetupOnHost,
  inspectProjectGitRemoteBestEffort,
  projectSourceHostConflict,
  registerProjectSourceOnHost,
} from "./project-source-store.js";

const CLONE_BUDGET_MS = 20 * 60 * 1_000;

interface CloneOptions {
  hostId: string;
  ownsPath?: boolean;
  projectId: string;
  projectName: string;
  remoteUrl: string | null;
  report?: PluginEnvironmentProviderProgress;
  targetPath?: string;
}

interface EnsureOptions {
  hostId: string;
  projectId: string;
  projectName: string;
  remoteUrl: string | null;
  report?: PluginEnvironmentProviderProgress;
}

class HostProjectSourceProvisioner {
  constructor(private readonly deps: CommandResultSideEffectsDeps) {}

  async cloneAndRegister(opts: CloneOptions): Promise<RegisteredProjectSource> {
    if (!opts.remoteUrl) {
      throw new ApiError(
        400,
        "missing_git_remote",
        "A remoteUrl is required because this project has no git remote anchor",
      );
    }

    const contributedEnv = await resolveHostEnvironment(this.deps, {
      hostId: opts.hostId,
      projectId: opts.projectId,
    });
    const operationId = `project-clone-${randomUUID()}`;
    const progressAdapter = opts.report
      ? createCloneProgressReporter(opts.report)
      : null;
    const unregister = progressAdapter
      ? registerEnvironmentProgressReport(this.deps, {
          hostId: opts.hostId,
          operationId,
          report: progressAdapter.report,
        })
      : null;

    try {
      const result = await runLiveHostCommand(this.deps, {
        hostId: opts.hostId,
        timeoutMs: CLONE_BUDGET_MS,
        command: {
          contributedEnv,
          operationId,
          projectSlug: opts.projectName,
          remoteUrl: opts.remoteUrl,
          type: "project.clone",
          ...(opts.targetPath !== undefined
            ? { targetPath: opts.targetPath }
            : {}),
        },
      });
      return registerProjectSourceOnHost(this.deps, {
        gitRemoteUrl: result.gitRemoteUrl,
        hostId: opts.hostId,
        ownsPath: opts.ownsPath ?? true,
        path: result.path,
        projectId: opts.projectId,
      });
    } finally {
      unregister?.();
      progressAdapter?.dispose();
    }
  }

  async ensure(opts: EnsureOptions): Promise<RegisteredProjectSource> {
    const existing = getProjectSourceByHost(
      this.deps.db,
      opts.projectId,
      opts.hostId,
    );
    if (existing !== null) {
      return existing;
    }
    if (opts.remoteUrl === null) {
      throw new ApiError(
        400,
        "missing_git_remote",
        "This project needs a Git remote to set up its checkout on a new machine",
      );
    }

    // On this Mac the clone lands next to the user's other repos, and stays theirs: Cloudroom never deletes it.
    const primaryHostId = readPrimaryHostIdFromDataDir({
      dataDir: this.deps.config.dataDir,
    });
    if (primaryHostId === opts.hostId) {
      return this.cloneAndRegister({
        ...opts,
        ownsPath: false,
        targetPath: await cloneTarget(opts.projectName),
      });
    }

    return this.attachOrCloneRemote(opts, opts.remoteUrl);
  }

  private async attachOrCloneRemote(
    opts: EnsureOptions,
    remoteUrl: string,
  ): Promise<RegisteredProjectSource> {
    const { path: defaultPath } = await callHostRetryableOnlineRpcForWork(
      this.deps,
      {
        hostId: opts.hostId,
        timeoutMs: COMMAND_TIMEOUT_MS,
        command: {
          projectSlug: `project-${opts.projectId}`,
          type: "project.clone_default_path",
        },
      },
    );

    const { existence } = await callHostRetryableOnlineRpcForWork(this.deps, {
      hostId: opts.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
      command: { paths: [defaultPath], type: "host.paths_exist" },
    });

    const present = existence[defaultPath];
    if (present === false) {
      return this.cloneAndRegister({
        ...opts,
        remoteUrl,
        targetPath: defaultPath,
      });
    }
    if (present !== true) {
      throw new ApiError(
        502,
        "invalid_host_response",
        "The machine did not report whether the project setup target exists",
      );
    }

    const inspection = await callHostRetryableOnlineRpcForWork(this.deps, {
      hostId: opts.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
      command: { path: defaultPath, type: "project.inspect" },
    });

    // The machine reports its remote without a username or token (#2190).
    const sameRemote =
      inspection.path === defaultPath &&
      inspection.gitRemoteUrl !== null &&
      stripGitUrlCredentials(inspection.gitRemoteUrl) ===
        stripGitUrlCredentials(remoteUrl);
    if (!sameRemote) {
      throw new ApiError(
        409,
        "project_source_target_conflict",
        "The project setup target does not match this project's Git remote",
      );
    }

    return registerProjectSourceOnHost(this.deps, {
      gitRemoteUrl: inspection.gitRemoteUrl,
      hostId: opts.hostId,
      path: inspection.path,
      projectId: opts.projectId,
    });
  }
}

export function cloneProjectSourceOnHost(
  deps: CommandResultSideEffectsDeps,
  args: CloneOptions,
): Promise<RegisteredProjectSource> {
  return new HostProjectSourceProvisioner(deps).cloneAndRegister(args);
}

export function ensureProjectSourceOnHost(
  deps: CommandResultSideEffectsDeps,
  args: EnsureOptions,
): Promise<RegisteredProjectSource> {
  return pendingSourceRegistryForDb(deps.db).deduplicate(
    args.projectId,
    args.hostId,
    () => new HostProjectSourceProvisioner(deps).ensure(args),
  );
}

/** A Local thread in a project that is only on GitHub clones it onto the machine first. */
export async function ensureProjectCheckoutForThread(
  deps: CommandResultSideEffectsDeps,
  args: {
    hostId: string;
    project: { gitRemoteUrl: string | null; id: string; name: string };
  },
): Promise<void> {
  if (
    args.project.gitRemoteUrl === null ||
    getProjectSourceByHost(deps.db, args.project.id, args.hostId) !== null
  ) {
    return;
  }
  await ensureProjectSourceOnHost(deps, {
    hostId: args.hostId,
    projectId: args.project.id,
    projectName: args.project.name,
    remoteUrl: args.project.gitRemoteUrl,
  });
}
