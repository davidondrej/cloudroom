import type { ThreadPullRequest } from "@cloudroom/domain";
import {
  publicApiRoutes,
  typedRoutes,
  type EnvironmentActionRequest,
  type EnvironmentActionResponse,
  type PublicApiSchema,
  type PullRequestMergeMethod,
} from "@cloudroom/server-contract";
import {
  COMMAND_TIMEOUT_MS,
  WORKSPACE_DIFF_MAX_FILES,
} from "../../constants.js";
import { ApiError } from "../../errors.js";
import { generateCommitMessage } from "../../services/ai/commit-message.js";
import { assembleThreadPullRequest } from "../../services/environments/pull-request.js";
import { requireWorkspaceCommandTarget } from "../../services/environments/workspace-command-target.js";
import {
  requireAvailableWorkspaceDiff,
  requireAvailableWorkspaceStatus,
} from "../../services/environments/workspace-rpc-results.js";
import { callEnvironmentWorkspaceStatusForWork } from "../../services/environments/workspace-status.js";
import { runLiveCommandAndWait } from "../../services/hosts/live-command-wait.js";
import { callHostRetryableOnlineRpcForWork } from "../../services/hosts/online-rpc.js";
import { requireReadyEnvironment } from "../../services/lib/entity-lookup.js";
import type { AppDeps } from "../../types.js";

const FALLBACK_AUTOMATED_COMMIT = "cloudroom: automated commit";
const AI_COMMIT_PATCH_CAP = 32_000;
const AI_COMMIT_FILE_LIST_CAP = 4_000;

const REMAPPED_PR_ERROR_CODES: ReadonlySet<string> = new Set([
  "git_host_command_failed",
  "git_host_cli_unavailable",
  "invalid_request",
]);

type ReadyEnvironment = ReturnType<typeof requireReadyEnvironment>;

interface PullRequestTransitionSpec {
  checkAllowed: (
    pr: ThreadPullRequest,
  ) => { code: string; message: string } | null;
  operation:
    | { operation: "draft" }
    | { method: PullRequestMergeMethod; operation: "merge" }
    | { operation: "ready" };
}

async function runPullRequestTransition(
  deps: AppDeps,
  env: ReadyEnvironment,
  spec: PullRequestTransitionSpec,
): Promise<void> {
  if (!env.isGitRepo) {
    throw new ApiError(
      409,
      "invalid_request",
      "Pull request actions require a git environment",
    );
  }
  const target = requireWorkspaceCommandTarget(env);
  const fetched = await callHostRetryableOnlineRpcForWork(deps, {
    command: {
      environmentId: target.environmentId,
      type: "workspace.pull_request",
      workspaceContext: target.workspaceContext,
    },
    hostId: target.hostId,
    timeoutMs: COMMAND_TIMEOUT_MS,
  });
  const pr =
    fetched.outcome === "available"
      ? assembleThreadPullRequest(fetched.pullRequest)
      : null;
  if (!pr) {
    throw new ApiError(
      409,
      "pull_request_unavailable",
      "No pull request found",
    );
  }
  const denial = spec.checkAllowed(pr);
  if (denial) {
    throw new ApiError(409, denial.code, denial.message);
  }

  try {
    await runLiveCommandAndWait(deps, {
      command: {
        ...spec.operation,
        environmentId: target.environmentId,
        type: "workspace.pull_request_action",
        workspaceContext: target.workspaceContext,
      },
      hostId: target.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
  } catch (error) {
    if (
      error instanceof ApiError &&
      REMAPPED_PR_ERROR_CODES.has(error.body.code)
    ) {
      throw new ApiError(409, "pull_request_action_failed", error.body.message);
    }
    throw error;
  }
}

async function executeCommitAction(
  deps: AppDeps,
  env: ReadyEnvironment,
): Promise<EnvironmentActionResponse> {
  const target = requireWorkspaceCommandTarget(env);
  const [rawStatus, rawDiff] = await Promise.all([
    callEnvironmentWorkspaceStatusForWork(deps, { environment: env, target }),
    callHostRetryableOnlineRpcForWork(deps, {
      command: {
        environmentId: target.environmentId,
        maxDiffBytes: AI_COMMIT_PATCH_CAP,
        maxFileListBytes: AI_COMMIT_FILE_LIST_CAP,
        maxUntrackedFiles: WORKSPACE_DIFF_MAX_FILES,
        target: { type: "uncommitted" },
        type: "workspace.diff",
        workspaceContext: target.workspaceContext,
      },
      hostId: target.hostId,
      timeoutMs: COMMAND_TIMEOUT_MS,
    }),
  ]);

  const status = requireAvailableWorkspaceStatus(rawStatus);
  const diff = requireAvailableWorkspaceDiff(rawDiff);
  if (!status.workingTree.hasUncommittedChanges) {
    throw new ApiError(409, "no_changes", "No uncommitted changes to commit");
  }

  const aiSubject = await generateCommitMessage(deps, {
    diffDescription: "uncommitted changes",
    files: diff.files,
    patch: diff.diff,
    shortstat: diff.shortstat,
  });

  const committed = await runLiveCommandAndWait(deps, {
    command: {
      environmentId: target.environmentId,
      message: aiSubject ?? FALLBACK_AUTOMATED_COMMIT,
      type: "workspace.commit",
      workspaceContext: target.workspaceContext,
    },
    hostId: target.hostId,
    timeoutMs: COMMAND_TIMEOUT_MS,
  }).catch((error: unknown) => {
    if (error instanceof ApiError && error.body.code === "no_changes") {
      throw new ApiError(409, "no_changes", "No uncommitted changes to commit");
    }
    throw error;
  });

  return {
    action: "commit",
    commitSha: committed.commitSha,
    commitSubject: committed.commitSubject,
    message: `Created commit ${committed.commitSha}`,
    ok: true,
  };
}

async function dispatchEnvironmentAction(
  deps: AppDeps,
  env: ReadyEnvironment,
  payload: EnvironmentActionRequest,
): Promise<EnvironmentActionResponse> {
  switch (payload.action) {
    case "commit":
      return executeCommitAction(deps, env);
    case "pull_request_ready":
      await runPullRequestTransition(deps, env, {
        checkAllowed: (pr) =>
          pr.state === "draft"
            ? null
            : {
                code: "invalid_request",
                message: "Pull request is not a draft",
              },
        operation: { operation: "ready" },
      });
      return {
        action: "pull_request_ready",
        message: "Pull request marked ready",
        ok: true,
      };
    case "pull_request_draft":
      await runPullRequestTransition(deps, env, {
        checkAllowed: (pr) =>
          pr.state === "open"
            ? null
            : { code: "invalid_request", message: "Pull request is not open" },
        operation: { operation: "draft" },
      });
      return {
        action: "pull_request_draft",
        message: "Pull request converted to draft",
        ok: true,
      };
    case "pull_request_merge":
      await runPullRequestTransition(deps, env, {
        checkAllowed: (pr) =>
          pr.state === "open" && pr.mergeability.state === "mergeable"
            ? null
            : {
                code: "pull_request_not_mergeable",
                message: "Pull request is not currently mergeable",
              },
        operation: { method: payload.options.method, operation: "merge" },
      });
      return {
        action: "pull_request_merge",
        message: "Pull request merge started",
        method: payload.options.method,
        ok: true,
      };
  }
}

export function registerEnvironmentActionRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: AppDeps,
): void {
  router.post(
    publicApiRoutes.environments.actions,
    async (context, payload) => {
      const env = requireReadyEnvironment(deps.db, context.req.param("id"));
      try {
        return context.json(
          await dispatchEnvironmentAction(deps, env, payload),
        );
      } finally {
        deps.workspaceReadCaches.invalidateEnvironment(env.id);
      }
    },
  );
}
