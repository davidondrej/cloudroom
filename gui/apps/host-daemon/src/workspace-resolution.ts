import type {
  HostDaemonInjectedSkillSource,
  WorkspaceContext,
  WorkspaceResolutionFailure,
  WorkspaceResolutionFailureCode,
} from "@cloudroom/host-daemon-contract";
import { workspaceResolutionFailureCodeSchema } from "@cloudroom/host-daemon-contract";
import { WorkspaceError } from "@cloudroom/host-workspace";
import {
  CommandDispatchError,
  ExpectedCommandDispatchError,
  requireWorkspaceEnvironment,
} from "./command-dispatch-support.js";
import type { RuntimeEntry, RuntimeManager } from "./runtime-manager.js";

const KNOWN_FAILURE_CODES = new Set<string>(
  workspaceResolutionFailureCodeSchema.options,
);

export interface ResolveWorkspaceForCommandArgs {
  readonly environmentId: string;
  readonly workspaceContext: WorkspaceContext;
  readonly runtimeManager: RuntimeManager;
  readonly injectedSkillSources?: readonly HostDaemonInjectedSkillSource[];
  readonly providerId?: string;
  readonly targetThreadId?: string;
  readonly requireGit?: boolean;
}

export type WorkspaceResolutionOutcome =
  | { readonly ok: true; readonly entry: RuntimeEntry }
  | { readonly ok: false; readonly failure: WorkspaceResolutionFailure };

function toKnownFailureCode(code: string): WorkspaceResolutionFailureCode {
  if (KNOWN_FAILURE_CODES.has(code)) {
    return code as WorkspaceResolutionFailureCode;
  }
  return "unknown";
}

function readErrnoCode(thrown: unknown): string | undefined {
  if (!(thrown instanceof Error)) {
    return undefined;
  }
  const code = (thrown as NodeJS.ErrnoException).code;
  return typeof code === "string" ? code : undefined;
}

export function workspaceResolutionFailureFromError(args: {
  error: unknown;
  workspacePath: string;
}): WorkspaceResolutionFailure {
  const { error, workspacePath } = args;
  if (
    error instanceof WorkspaceError ||
    error instanceof CommandDispatchError
  ) {
    return {
      code: toKnownFailureCode(error.code),
      message: error.message,
      workspacePath,
    };
  }

  const errno = readErrnoCode(error);
  if (errno === "EACCES" || errno === "EPERM") {
    return {
      code: "permission_denied",
      message: (error as Error).message,
      workspacePath,
    };
  }

  if (error instanceof Error && error.message.trim().length > 0) {
    return {
      code: "unknown",
      message: error.message,
      workspacePath,
    };
  }

  return {
    code: "unknown",
    message: "Unknown workspace resolution failure",
    workspacePath,
  };
}

export async function resolveWorkspaceForCommand(
  args: ResolveWorkspaceForCommandArgs,
): Promise<WorkspaceResolutionOutcome> {
  const workspacePath = args.workspaceContext.workspacePath;
  try {
    const entry = await requireWorkspaceEnvironment(
      {
        environmentId: args.environmentId,
        workspaceContext: args.workspaceContext,
        ...(args.injectedSkillSources !== undefined
          ? { injectedSkillSources: args.injectedSkillSources }
          : {}),
        ...(args.targetThreadId !== undefined
          ? { targetThreadId: args.targetThreadId }
          : {}),
        ...(args.providerId !== undefined
          ? { providerId: args.providerId }
          : {}),
      },
      args.runtimeManager,
    );

    if (args.requireGit === true && !entry.workspace.isGitRepo) {
      const refreshed = await args.runtimeManager.refreshEnvironmentWorkspace({
        environmentId: args.environmentId,
        provision: { path: workspacePath },
        workspacePath,
      });
      if (!refreshed.isGitRepo) {
        return {
          ok: false,
          failure: {
            code: "not_git_repo",
            message: `Path is not a git repository: ${entry.workspace.path}`,
            workspacePath: entry.workspace.path,
          },
        };
      }
    }

    return { ok: true, entry };
  } catch (error) {
    return {
      ok: false,
      failure: workspaceResolutionFailureFromError({ error, workspacePath }),
    };
  }
}

export async function requireResolvedWorkspaceForCommand(
  args: ResolveWorkspaceForCommandArgs,
): Promise<RuntimeEntry> {
  const outcome = await resolveWorkspaceForCommand(args);
  if (outcome.ok) {
    return outcome.entry;
  }
  throw new ExpectedCommandDispatchError(
    outcome.failure.code,
    outcome.failure.message,
  );
}
