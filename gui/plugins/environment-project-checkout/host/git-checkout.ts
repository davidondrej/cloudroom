import { access } from "node:fs/promises";
import { join } from "node:path";
import { runGit, WorkspaceError } from "room-environment-provider-host/git";
import { tryWithCheckoutMutationLock } from "room-environment-provider-host/locks";
import {
  emitStep,
  throwIfProvisionAborted,
  type ProgressCallback,
} from "room-environment-provider-host/transcript";
import type {
  CheckoutBranch,
  CheckoutInspection,
  GitCheckoutRef,
  WorkspaceGitOperation,
} from "../contract.js";
import {
  evaluateSwitchPolicy,
  type SwitchPolicyDecision,
} from "../switch-policy.js";

const HEADS_PREFIX = "refs/heads/";
const OID_HEADER = "# branch.oid ";

type ActiveOperationKind = Exclude<WorkspaceGitOperation["kind"], "none">;
type StepPhase = "waiting" | "ready" | "running" | "done" | "failed";
type ExistingBranchLocation = "local" | "origin" | "missing";

const OPERATION_MARKERS: ReadonlyArray<
  readonly [ActiveOperationKind, readonly string[]]
> = [
  ["rebase", ["rebase-merge", "rebase-apply"]],
  ["merge", ["MERGE_HEAD"]],
  ["cherry-pick", ["CHERRY_PICK_HEAD"]],
  ["revert", ["REVERT_HEAD"]],
];

const STEP_VERBS: Record<CheckoutBranch["kind"], Record<StepPhase, string>> = {
  new: {
    waiting: "Waiting to create",
    ready: "Ready to create",
    running: "Creating",
    done: "Created",
    failed: "Failed to create",
  },
  existing: {
    waiting: "Waiting to switch to",
    ready: "Ready to switch to",
    running: "Switching to",
    done: "Switched to",
    failed: "Failed to switch to",
  },
};

const stepText = (branch: CheckoutBranch, phase: StepPhase) =>
  `${STEP_VERBS[branch.kind][phase]} branch ${branch.name}`;

const signalOpt = (signal: AbortSignal | undefined) =>
  signal === undefined ? {} : { signal };

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function probeWorkTree(
  cwd: string,
  signal?: AbortSignal,
): Promise<{ isGitRepo: false } | { isGitRepo: true; gitDir: string }> {
  const res = await runGit(
    ["rev-parse", "--is-inside-work-tree", "--absolute-git-dir"],
    { cwd, allowFailure: true, ...signalOpt(signal) },
  );
  if (res.exitCode !== 0) return { isGitRepo: false };
  const [insideWorkTree, gitDir] = res.stdout
    .replace(/\r?\n$/u, "")
    .split(/\r?\n/u);
  return insideWorkTree === "true" && gitDir
    ? { isGitRepo: true, gitDir }
    : { isGitRepo: false };
}

async function detectOperationKind(
  gitDir: string,
): Promise<ActiveOperationKind | null> {
  for (const [kind, markers] of OPERATION_MARKERS) {
    for (const marker of markers) {
      if (await exists(join(gitDir, marker))) return kind;
    }
  }
  return null;
}

/** Reads HEAD by full ref (`refs/heads/<name>`) so same-name tags never produce `heads/<name>`. */
async function readSymbolicBranch(
  cwd: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const res = await runGit(["symbolic-ref", "--quiet", "HEAD"], {
    cwd,
    allowFailure: true,
    ...signalOpt(signal),
  });
  if (res.exitCode !== 0) return null;
  const fullRef = res.stdout.replace(/\r?\n$/u, "");
  if (!fullRef.startsWith(HEADS_PREFIX)) return null;
  const name = fullRef.slice(HEADS_PREFIX.length);
  return name.length > 0 ? name : null;
}

async function readStatusSnapshot(
  cwd: string,
  trustCheckoutConfig: boolean,
  signal?: AbortSignal,
): Promise<{
  headSha: string | null;
  hasConflicts: boolean;
  hasUncommittedChanges: boolean;
}> {
  // `--untracked-files=no` (#92) keeps untracked files from blocking branch switches.
  const res = await runGit(
    [
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "--branch",
      "--no-ahead-behind",
      "--untracked-files=no",
      ...(trustCheckoutConfig ? [] : ["--ignore-submodules=dirty"]),
    ],
    { cwd, trustCheckoutConfig, ...signalOpt(signal) },
  );
  let headSha: string | null = null;
  let hasConflicts = false;
  let hasUncommittedChanges = false;
  for (const line of res.stdout.split(/\r?\n/u)) {
    if (!line) continue;
    if (line.startsWith("#")) {
      if (line.startsWith(OID_HEADER)) {
        const oid = line.slice(OID_HEADER.length).trim();
        headSha = oid && oid !== "(initial)" ? oid : null;
      }
      continue;
    }
    hasUncommittedChanges = true;
    if (line.startsWith("u ")) hasConflicts = true;
  }
  return { headSha, hasConflicts, hasUncommittedChanges };
}

function toCheckoutRef(
  symbolicBranch: string | null,
  headSha: string | null,
): GitCheckoutRef {
  if (symbolicBranch !== null) {
    return headSha === null
      ? { kind: "unborn", branchName: symbolicBranch }
      : { kind: "branch", branchName: symbolicBranch, headSha };
  }
  return headSha !== null
    ? { kind: "detached", headSha }
    : {
        kind: "unknown",
        reason: "HEAD is not symbolic and no commit is checked out",
      };
}

const toOperation = (
  active: ActiveOperationKind | null,
  hasConflicts: boolean,
): WorkspaceGitOperation =>
  active === null ? { kind: "none" } : { kind: active, hasConflicts };

async function verifyRef(
  cwd: string,
  fullRef: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const res = await runGit(["show-ref", "--verify", "--quiet", "--", fullRef], {
    cwd,
    allowFailure: true,
    ...signalOpt(signal),
  });
  return res.exitCode === 0;
}

async function resolveExistingBranch(
  cwd: string,
  name: string,
  signal?: AbortSignal,
): Promise<ExistingBranchLocation> {
  if (await verifyRef(cwd, `${HEADS_PREFIX}${name}`, signal)) return "local";
  if (await verifyRef(cwd, `refs/remotes/origin/${name}`, signal)) {
    return "origin";
  }
  return "missing";
}

function blockerToError(
  decision: Exclude<
    SwitchPolicyDecision,
    { kind: "ready" | "already-current" }
  >,
  cwd: string,
): WorkspaceError {
  switch (decision.kind) {
    case "conflicts":
      return new WorkspaceError(
        "checkout_conflicts",
        `Cannot checkout branch while ${decision.operation} has unresolved conflicts`,
      );
    case "in-progress-operation":
      return new WorkspaceError(
        "checkout_in_progress_operation",
        `Cannot checkout branch while ${decision.operation} is in progress`,
      );
    case "detached":
      return new WorkspaceError(
        "checkout_detached",
        "Cannot checkout branch while the workspace is on a detached HEAD",
      );
    case "unborn":
      return new WorkspaceError(
        "checkout_unborn",
        "Cannot checkout branch before the current branch has an initial commit",
      );
    case "unknown-head":
      return new WorkspaceError(
        "checkout_unknown",
        `Cannot inspect current checkout: ${decision.reason ?? "unknown"}`,
      );
    case "missing-branch":
      return new WorkspaceError(
        "checkout_missing_branch",
        `Cannot checkout missing branch ${decision.branchName}`,
      );
    case "dirty":
      return new WorkspaceError(
        "checkout_dirty",
        "Cannot checkout branch while the workspace has uncommitted changes",
      );
    case "not-git":
    case "checking":
      return new WorkspaceError(
        "not_git_repo",
        `Cannot checkout branch on non-git workspace: ${cwd}`,
      );
  }
}

async function inspectWorkTree(
  cwd: string,
  gitDir: string,
  options: {
    activeOp?: ActiveOperationKind | null;
    symbolicBranch?: string | null;
    trustCheckoutConfig: boolean;
    signal?: AbortSignal | undefined;
  },
): Promise<Extract<CheckoutInspection, { isGitRepo: true }>> {
  const activeOp =
    options.activeOp !== undefined
      ? options.activeOp
      : await detectOperationKind(gitDir);
  const [symbolicBranch, status] = await Promise.all([
    options.symbolicBranch !== undefined
      ? Promise.resolve(options.symbolicBranch)
      : readSymbolicBranch(cwd, options.signal),
    readStatusSnapshot(
      cwd,
      options.trustCheckoutConfig && activeOp === null,
      options.signal,
    ),
  ]);
  return {
    isGitRepo: true,
    checkout: toCheckoutRef(symbolicBranch, status.headSha),
    hasUncommittedChanges: status.hasUncommittedChanges,
    operation: toOperation(activeOp, status.hasConflicts),
  };
}

async function planBranchSwitch(
  cwd: string,
  gitDir: string,
  branch: CheckoutBranch,
  signal?: AbortSignal,
): Promise<
  { kind: "already-current" } | { kind: "switch"; gitArgs: string[] }
> {
  throwIfProvisionAborted(signal);
  const [activeOp, symbolicBranch] = await Promise.all([
    detectOperationKind(gitDir),
    readSymbolicBranch(cwd, signal),
  ]);

  const initial = evaluateSwitchPolicy({
    repoState: "git",
    head:
      symbolicBranch === null
        ? { kind: "unknown" }
        : { kind: "branch", branchName: symbolicBranch },
    operation: toOperation(activeOp, false),
    dirty: null,
    targetBranchName: branch.name,
  });
  if (initial.kind === "already-current") return { kind: "already-current" };

  // Refuse active operations and non-symbolic HEAD using untrusted status only (#3721).
  if (initial.kind !== "ready") {
    const inspected = await inspectWorkTree(cwd, gitDir, {
      activeOp,
      symbolicBranch,
      trustCheckoutConfig: false,
      signal,
    });
    const decision = evaluateSwitchPolicy({
      repoState: "git",
      head: inspected.checkout,
      operation: inspected.operation,
      dirty: inspected.hasUncommittedChanges,
      targetBranchName: branch.name,
    });
    if (decision.kind !== "ready" && decision.kind !== "already-current") {
      throw blockerToError(decision, cwd);
    }
  }

  let location: ExistingBranchLocation | null = null;
  if (branch.kind === "existing") {
    location = await resolveExistingBranch(cwd, branch.name, signal);
    if (location === "missing") {
      const headRes = await runGit(
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        {
          cwd,
          allowFailure: true,
          ...signalOpt(signal),
        },
      );
      const headSha =
        headRes.exitCode === 0 ? headRes.stdout.trim() || null : null;
      const decision = evaluateSwitchPolicy({
        repoState: "git",
        head: toCheckoutRef(symbolicBranch, headSha),
        operation: { kind: "none" },
        dirty: null,
        targetBranchName: branch.name,
        targetBranchExists: false,
      });
      if (decision.kind !== "ready" && decision.kind !== "already-current") {
        throw blockerToError(decision, cwd);
      }
    }
  }

  // User-initiated switch: one trusted inspection pass confirms commits exist and tree is clean (#3721).
  const inspected = await inspectWorkTree(cwd, gitDir, {
    activeOp: null,
    symbolicBranch,
    trustCheckoutConfig: true,
    signal,
  });
  const decision = evaluateSwitchPolicy({
    repoState: "git",
    head: inspected.checkout,
    operation: inspected.operation,
    dirty: inspected.hasUncommittedChanges,
    targetBranchName: branch.name,
    ...(location !== null
      ? { targetBranchExists: location !== "missing" }
      : {}),
  });
  if (decision.kind === "already-current") return { kind: "already-current" };
  if (decision.kind !== "ready") throw blockerToError(decision, cwd);

  const gitArgs =
    branch.kind === "new"
      ? ["switch", "-C", branch.name, "--end-of-options", branch.baseBranch]
      : location === "origin"
        ? [
            "switch",
            "-c",
            branch.name,
            "--track",
            "--end-of-options",
            `refs/remotes/origin/${branch.name}`,
          ]
        : ["switch", "--end-of-options", branch.name];
  return { kind: "switch", gitArgs };
}

export async function inspectCheckout(args: {
  path: string;
  signal?: AbortSignal | undefined;
}): Promise<CheckoutInspection> {
  if (!(await exists(args.path))) return { isGitRepo: false };
  const probe = await probeWorkTree(args.path, args.signal);
  if (!probe.isGitRepo) return { isGitRepo: false };
  return inspectWorkTree(args.path, probe.gitDir, {
    trustCheckoutConfig: true,
    signal: args.signal,
  });
}

export async function attachCheckout(args: {
  path: string;
  branch: CheckoutBranch | null;
  onProgress?: ProgressCallback | undefined;
  signal?: AbortSignal | undefined;
}): Promise<{ path: string; branchName: string | null }> {
  const { path: cwd, branch, onProgress, signal } = args;
  throwIfProvisionAborted(signal);
  if (!(await exists(cwd))) {
    throw new WorkspaceError(
      "path_not_found",
      `Workspace path does not exist: ${cwd}`,
    );
  }

  const probe = await probeWorkTree(cwd, signal);
  if (branch === null) {
    return {
      path: cwd,
      branchName: probe.isGitRepo
        ? await readSymbolicBranch(cwd, signal)
        : null,
    };
  }
  if (!probe.isGitRepo) {
    throw new WorkspaceError(
      "not_git_repo",
      `Cannot checkout branch on non-git workspace: ${cwd}`,
    );
  }

  const waitStart = Date.now();
  emitStep({
    onProgress,
    key: "git-checkout-waiting",
    text: stepText(branch, "waiting"),
    status: "started",
    startedAt: waitStart,
  });

  let activeStart = waitStart;
  let waitingDone = false;
  let alreadyCurrent = false;

  try {
    const locked = await tryWithCheckoutMutationLock(
      cwd,
      async () => {
        throwIfProvisionAborted(signal);
        const acquiredAt = Date.now();
        emitStep({
          onProgress,
          key: "git-checkout-waiting",
          text: stepText(branch, "ready"),
          status: "completed",
          startedAt: waitStart,
          metadata: { durationMs: acquiredAt - waitStart },
        });
        waitingDone = true;
        activeStart = acquiredAt;

        const plan = await planBranchSwitch(cwd, probe.gitDir, branch, signal);
        if (plan.kind === "already-current") {
          alreadyCurrent = true;
          return;
        }
        emitStep({
          onProgress,
          key: "git-checkout-started",
          text: stepText(branch, "running"),
          status: "started",
          startedAt: activeStart,
        });
        await runGit(plan.gitArgs, { cwd, hooks: true, ...signalOpt(signal) });
      },
      signal,
    );
    if (locked === null) {
      throw new WorkspaceError(
        "not_git_repo",
        `Cannot checkout branch on non-git workspace: ${cwd}`,
      );
    }
    waitingDone = true;
    emitStep({
      onProgress,
      key: "git-checkout-completed",
      text: alreadyCurrent
        ? `Already on branch ${branch.name}`
        : stepText(branch, "done"),
      status: "completed",
      startedAt: activeStart,
      metadata: { durationMs: Date.now() - activeStart },
    });
    return { path: cwd, branchName: branch.name };
  } catch (error) {
    const failedAt = Date.now();
    if (!waitingDone) {
      emitStep({
        onProgress,
        key: "git-checkout-waiting",
        text: `Failed ${stepText(branch, "waiting").toLowerCase()}`,
        status: "failed",
        startedAt: waitStart,
        metadata: { durationMs: failedAt - waitStart },
      });
    }
    emitStep({
      onProgress,
      key: "git-checkout-failed",
      text: stepText(branch, "failed"),
      status: "failed",
      startedAt: activeStart,
      metadata: { durationMs: failedAt - activeStart },
    });
    throw error;
  }
}
