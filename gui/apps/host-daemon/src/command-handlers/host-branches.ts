import path from "node:path";
import type {
  GitBranchRefClassification,
  WorkspaceGitOperation,
} from "@cloudroom/domain";
import type { HostDaemonOnlineRpcResult } from "@cloudroom/host-daemon-contract";
import {
  detectGitRepoKind,
  detectLinkedWorktree,
  fetchRemoteBranches,
  getCheckoutRef,
  getGitCommonDir,
  inspectGitRepoKind,
  listBranchRefsWithDefaults,
  readDefaultBranchRefs,
  readWorkspaceGitState,
  withGitRefMutationLock,
  type GitProcessOptions,
} from "@cloudroom/host-workspace";
import { repoConfigSafety } from "room-environment-provider-host/git";
import {
  CommandDispatchError,
  type CommandDispatchOptions,
  type CommandOf,
} from "../command-dispatch-support.js";
import { userExecutableProcessOptions } from "../user-executable-env.js";

const REMOTE_SYNC_COOLDOWN_MS = 30_000;
const REMOTE_SYNC_BUDGET_MS = 5_000;
const NO_ACTIVE_GIT_OP: WorkspaceGitOperation = { kind: "none" };

type FetchSlot = {
  completedAtMs: number;
  inFlight: Promise<void> | null;
  needsInteractiveRetry: boolean;
};

class RemoteBranchFetchCoalescer {
  private readonly slots = new Map<string, FetchSlot>();

  async sync(
    cwd: string,
    gitOpts: GitProcessOptions,
    blocking: boolean,
  ): Promise<void> {
    const commonDir = await getGitCommonDir(cwd, gitOpts);

    for (let pass = 0; pass < 2; pass += 1) {
      const active = this.slots.get(commonDir)?.inFlight;
      if (!active) break;
      await active;
      if (pass === 1) return;
    }

    const latest = this.slots.get(commonDir);
    const isFresh =
      latest !== undefined &&
      Date.now() - latest.completedAtMs < REMOTE_SYNC_COOLDOWN_MS;
    if (isFresh && !(blocking && latest.needsInteractiveRetry)) {
      return;
    }

    const expiresAt = Date.now() + REMOTE_SYNC_BUDGET_MS;
    const task = this.executeLockedFetch(
      commonDir,
      cwd,
      gitOpts,
      blocking,
      expiresAt,
    );
    this.slots.set(commonDir, {
      completedAtMs: Date.now(),
      inFlight: task,
      needsInteractiveRetry: false,
    });
    await task;
  }

  private async executeLockedFetch(
    commonDir: string,
    cwd: string,
    gitOpts: GitProcessOptions,
    blocking: boolean,
    expiresAt: number,
  ): Promise<void> {
    let needsInteractiveRetry = false;
    try {
      const outcome = await withGitRefMutationLock(
        commonDir,
        () =>
          fetchRemoteBranches(cwd, {
            ...gitOpts,
            interactive: blocking,
            timeoutMs: Math.max(1, expiresAt - Date.now()),
          }),
        { timeoutMs: REMOTE_SYNC_BUDGET_MS },
      );
      needsInteractiveRetry = !blocking && outcome.status === "failed";
    } catch {
      needsInteractiveRetry = false;
    } finally {
      this.slots.set(commonDir, {
        completedAtMs: Date.now(),
        inFlight: null,
        needsInteractiveRetry,
      });
    }
  }
}

const remoteFetchCoalescer = new RemoteBranchFetchCoalescer();

function requireAbsoluteRepoPath(candidate: string): void {
  if (!path.isAbsolute(candidate)) {
    throw new CommandDispatchError("invalid_path", "Path must be absolute");
  }
}

function buildBranchPage(args: {
  all: readonly string[];
  preferred: string | undefined;
  query: string | undefined;
  limit: number;
}): { items: string[]; truncated: boolean } {
  const ordered =
    args.preferred && args.all.includes(args.preferred)
      ? [args.preferred, ...args.all.filter((b) => b !== args.preferred)]
      : [...args.all];
  const term = args.query?.trim().toLowerCase() ?? "";
  const filtered =
    term.length === 0
      ? ordered
      : ordered.filter((name) => name.toLowerCase().includes(term));
  return {
    items: filtered.slice(0, args.limit),
    truncated: filtered.length > args.limit,
  };
}

function resolveSelectedBranchKind(
  selected: string | undefined,
  locals: readonly string[],
  remotes: readonly string[],
): GitBranchRefClassification | null {
  if (!selected) return null;
  const kind = locals.includes(selected)
    ? "local"
    : remotes.includes(selected)
      ? "remote"
      : "missing";
  return { kind, name: selected };
}

/**
 * Repos with custom git smudge/clean filters run read-only status checks with
 * filters disabled, so files that require those filters can show as changed.
 * The picker then leaves the call to the switch the user starts, which runs them (#3721).
 */
async function repoDisablesReadonlyFilters(cwd: string): Promise<boolean> {
  try {
    return (await repoConfigSafety(cwd, { env: process.env })).filtersOff;
  } catch {
    return false;
  }
}

export async function listHostBranchOptions(
  command: CommandOf<"host.list_branch_options">,
  options?: Pick<CommandDispatchOptions, "runtimeManager">,
): Promise<HostDaemonOnlineRpcResult<"host.list_branch_options">> {
  requireAbsoluteRepoPath(command.path);
  const gitOpts = userExecutableProcessOptions(
    options?.runtimeManager.getShellEnv() ?? {},
  );

  if ((await detectGitRepoKind(command.path, gitOpts)) === "none") {
    return {
      branches: [],
      branchesTruncated: false,
      remoteBranches: [],
      remoteBranchesTruncated: false,
      selectedBranch: resolveSelectedBranchKind(command.selectedBranch, [], []),
    };
  }

  if (command.remoteRefresh === "background") {
    void remoteFetchCoalescer
      .sync(command.path, gitOpts, false)
      .catch(() => undefined);
  }

  const catalog = await listBranchRefsWithDefaults(command.path, gitOpts);
  const locals = buildBranchPage({
    all: catalog.branches,
    limit: command.limit,
    preferred: catalog.defaultBranch,
    query: command.query,
  });
  const remotes = buildBranchPage({
    all: catalog.remoteBranches,
    limit: command.limit,
    preferred: catalog.originDefaultBranch,
    query: command.query,
  });

  return {
    branches: locals.items,
    branchesTruncated: locals.truncated,
    remoteBranches: remotes.items,
    remoteBranchesTruncated: remotes.truncated,
    selectedBranch: resolveSelectedBranchKind(
      command.selectedBranch,
      catalog.branches,
      catalog.remoteBranches,
    ),
  };
}

export async function inspectHostGitSource(
  command: CommandOf<"host.inspect_git_source">,
  options?: Pick<CommandDispatchOptions, "runtimeManager">,
): Promise<HostDaemonOnlineRpcResult<"host.inspect_git_source">> {
  requireAbsoluteRepoPath(command.path);
  const gitOpts = userExecutableProcessOptions(
    options?.runtimeManager.getShellEnv() ?? {},
  );
  const inspection = await inspectGitRepoKind(command.path, gitOpts);
  if (inspection.kind === "none") {
    return {
      checkout: { kind: "unknown", reason: inspection.reason },
      defaultBranch: null,
      defaultBranchRelation: null,
      hasUncommittedChanges: false,
      isWorktree: false,
      operation: NO_ACTIVE_GIT_OP,
      originDefaultBranch: null,
    };
  }

  const refreshPromise = remoteFetchCoalescer.sync(
    command.path,
    gitOpts,
    command.remoteRefresh === "blocking",
  );
  if (command.remoteRefresh === "blocking") {
    await refreshPromise;
  } else {
    void refreshPromise.catch(() => undefined);
  }

  const hasWorkTree = inspection.kind === "work-tree";
  const [checkout, branchDefaults, status, linkedWorktree] = await Promise.all([
    getCheckoutRef(command.path, gitOpts),
    readDefaultBranchRefs(command.path, gitOpts),
    hasWorkTree
      ? readWorkspaceGitState(command.path, gitOpts)
      : Promise.resolve({
          hasUncommittedChanges: false,
          operation: NO_ACTIVE_GIT_OP,
        }),
    hasWorkTree
      ? detectLinkedWorktree(command.path, gitOpts)
      : Promise.resolve(false),
  ]);

  const dirty =
    status.hasUncommittedChanges &&
    !(await repoDisablesReadonlyFilters(command.path));

  return {
    checkout,
    defaultBranch: branchDefaults.defaultBranch ?? null,
    defaultBranchRelation: branchDefaults.defaultBranchRelation ?? null,
    hasUncommittedChanges: dirty,
    isWorktree: linkedWorktree,
    operation: status.operation,
    originDefaultBranch: branchDefaults.originDefaultBranch ?? null,
  };
}
