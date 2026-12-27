import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { eq } from "drizzle-orm";
import {
  environmentHasLiveThreads,
  environments,
  getEnvironment,
  getThread,
  type DbConnection,
  type DbTransaction,
  type EnvironmentRow,
} from "@cloudroom/db";
import { canonicalizeHostPath, type PromptInput } from "@cloudroom/domain";
import { ApiError } from "../../errors.js";
import { errorMessage } from "../lib/error-log-fields.js";
import { getHostPathFlavorForHost } from "../lib/host-path.js";
import { getEnvironmentProvider } from "../plugins/plugin-environment-provider-registry.js";
import { resolveRestoreOperationContext } from "../threads/thread-environment-placement.js";
import {
  allWorktreeThreadsDeleted,
  buildRetireAtPatch,
  environmentOpsForDb,
  invokeEnvironmentProviderCreate,
  isLocalManagedWorktree,
  noopProgressReporter,
  resolveRetireGraceMs,
  TELEPORTED_WORKTREE_RETENTION_MS,
  WORK_RECHECK_MS,
  worktreeNotesDir,
  writeEnvironmentFields,
  type EnvironmentEngineDeps,
} from "./engine-state.js";
import { DEFAULT_ENVIRONMENT_PROVIDER_ID } from "./environment-provider-ids.js";
import {
  toEnvironmentResponse,
  worktreeRestores,
} from "./environment-response.js";
import { restoreWorktreeWork } from "./worktree-work.js";

export const WORKTREE_CHECKOUT_MISSING = "worktree_checkout_missing";

const WORKTREE_USE_STAMP_INTERVAL_MS = 60 * 60_000;
const QUIET_PARK_SETTLE_WAIT_MS = 30_000;
const QUIET_PARK_POLL_MS = 250;

// Worktrees rebuilt since their thread's last message. Lost on a restart, which only costs the note.
const rebuiltWorktreeIds = new Set<string>();

/** The note telling the agent its folder was rebuilt without what a tool installs or builds, or null. `worktreeRebuiltNoteSent` clears it. */
export function worktreeRebuiltNote(environmentId: string): PromptInput | null {
  if (!rebuiltWorktreeIds.has(environmentId)) {
    return null;
  }
  return {
    type: "text",
    text: "[Worktree rebuilt]\nCloudroom removed this thread's worktree folder while it was unused, to free disk space, and has just rebuilt it at the same path. Committed and uncommitted work is back. Installed dependencies and build output (such as node_modules or a Rust target folder) are gone: reinstall or rebuild them before you rely on them.",
    mentions: [],
    visibility: "agent-only",
  };
}

export function worktreeRebuiltNoteSent(environmentId: string): void {
  rebuiltWorktreeIds.delete(environmentId);
}

/**
 * Records a use of a Local worktree in its row's `updatedAt`, at most once an
 * hour: a worktree used since the cutoff is never quietly parked.
 */
function touchLocalWorktreeUsage(
  deps: Pick<EnvironmentEngineDeps, "config" | "db" | "hub">,
  row: EnvironmentRow,
): void {
  if (
    row.updatedAt > Date.now() - WORKTREE_USE_STAMP_INTERVAL_MS ||
    !isLocalManagedWorktree(deps, row)
  ) {
    return;
  }
  writeEnvironmentFields(deps, row.id, {});
}

/** True while no removal has started on this parked worktree, so a rebuild may save or clear its error in `teardownMessage`. */
function restoreStillOwnsErrorField(
  deps: Pick<EnvironmentEngineDeps, "db">,
  environmentId: string,
): boolean {
  const current = getEnvironment(deps.db, environmentId);
  return current?.parkedAt != null && current.teardownStatus === null;
}

/**
 * A quiet park of an open thread's worktree that failed or was cut off. The
 * lifecycle sweep (every 10 s) settles it: this makes it due now and waits.
 * True when it is still unsettled after `QUIET_PARK_SETTLE_WAIT_MS`.
 */
async function waitForUnsettledQuietPark(
  deps: Pick<EnvironmentEngineDeps, "config" | "db" | "hub">,
  environmentId: string,
): Promise<boolean> {
  const isUnsettled = () => {
    const current = getEnvironment(deps.db, environmentId);
    return (
      current !== null &&
      current.parkedAt === null &&
      current.teardownStatus !== null &&
      current.teardownStatus !== "removed" &&
      isLocalManagedWorktree(deps, current) &&
      environmentHasLiveThreads(deps.db, environmentId)
    );
  };

  if (!isUnsettled()) {
    return false;
  }
  writeEnvironmentFields(deps, environmentId, { retireAt: Date.now() });
  const deadline = Date.now() + QUIET_PARK_SETTLE_WAIT_MS;
  while (isUnsettled() && Date.now() < deadline) {
    await sleep(QUIET_PARK_POLL_MS);
  }
  return isUnsettled();
}

/**
 * Parks a Local worktree whose automatic removal failed with its folder
 * already empty: nothing is left to save. Windows can hold an empty folder
 * (EBUSY) for as long as Explorer or an indexer has it open, so its thread
 * comes back now and the rebuild checks out into the folder (#3483).
 * Takes the row the caller just read; true when it parked.
 */
export async function parkEmptiedWorktree(
  deps: Pick<EnvironmentEngineDeps, "config" | "db" | "hub">,
  row: EnvironmentRow,
): Promise<boolean> {
  const environmentId = row.id;
  const registry = environmentOpsForDb(deps.db);
  const canParkFailed = (
    candidate: EnvironmentRow | null,
  ): candidate is EnvironmentRow =>
    candidate !== null &&
    candidate.teardownStatus === "failed" &&
    isLocalManagedWorktree(deps, candidate) &&
    !registry.explicitRemovals.has(environmentId);

  if (!canParkFailed(row) || row.path === null) {
    return false;
  }

  const isEmpty = await readdir(row.path).then(
    (entries) => entries.length === 0,
    () => false,
  );
  if (!isEmpty) {
    return false;
  }

  // As a finished park does: the saved HEAD would make the next removal skip saving.
  await rm(`${worktreeNotesDir(deps, environmentId)}.removing`, {
    force: true,
  }).catch(() => {});

  // A retry may have started meanwhile.
  if (!canParkFailed(getEnvironment(deps.db, environmentId))) {
    return false;
  }

  writeEnvironmentFields(deps, environmentId, {
    status: "ready",
    teardownStatus: null,
    teardownMessage: null,
    retireAt: null,
    parkedAt: Date.now(),
  });
  return true;
}

async function rebuildParkedFolder(
  deps: Pick<EnvironmentEngineDeps, "config" | "db" | "hub">,
  thread: NonNullable<ReturnType<typeof getThread>>,
  row: EnvironmentRow,
): Promise<void> {
  const record =
    row.environmentProviderId !== null
      ? getEnvironmentProvider(row.environmentProviderId)
      : undefined;
  if (record === undefined || row.path === null) {
    throw new Error("The worktree provider is unavailable.");
  }
  if (row.teardownStatus !== null) {
    throw new Error("It is being removed. Try again in a moment.");
  }

  const context = await resolveRestoreOperationContext(
    deps,
    thread,
    row,
    record,
  );
  const created = await invokeEnvironmentProviderCreate(record, {
    thread: context.thread,
    project: context.project,
    host: context.host,
    projectCheckout: context.projectCheckout,
    gitRemote: context.gitRemote,
    inputs: context.inputs,
    suggestedBranchName: context.suggestedBranchName,
    pathKey: row.environmentProviderInstanceKey ?? row.id,
    attempt: row.attempt,
    rebuild: true,
    experimental_claimPath: async () => true,
    previous: {
      environment: toEnvironmentResponse(row),
      resource: row.resource,
    },
    report: noopProgressReporter(),
    signal: new AbortController().signal,
  });

  if (created.status === "failed") {
    throw new Error(created.message);
  }
  const flavor = getHostPathFlavorForHost(deps, row.hostId);
  if (canonicalizeHostPath(created.path, flavor) !== row.path) {
    throw new Error(
      `The worktree came back at ${created.path} instead of ${row.path}.`,
    );
  }

  await restoreWorktreeWork(row.path, worktreeNotesDir(deps, row.id));
  writeEnvironmentFields(deps, row.id, {
    parkedAt: null,
    ...(restoreStillOwnsErrorField(deps, row.id)
      ? { teardownMessage: null }
      : {}),
  });
  rebuiltWorktreeIds.add(row.id);
}

/** Rebuilds a parked worktree for this thread at its old path, on the branch that holds its saved work. Does nothing if it isn't parked. */
export async function restoreParkedWorktree(
  deps: Pick<EnvironmentEngineDeps, "config" | "db" | "hub">,
  threadId: string,
  environmentId: string,
): Promise<void> {
  const initialRow = getEnvironment(deps.db, environmentId);
  if (initialRow !== null) {
    touchLocalWorktreeUsage(deps, initialRow);
  }

  // A park under way would delete the folder under the caller's turn: let it
  // end, then rebuild what it parked.
  const activeOp = environmentOpsForDb(deps.db).get(environmentId);
  if (activeOp?.kind === "remove") {
    await activeOp.done.catch(() => undefined);
  }

  if (await waitForUnsettledQuietPark(deps, environmentId)) {
    throw new ApiError(
      409,
      "environment_removing",
      "This thread's worktree is being parked to free disk space. Try again in a minute.",
    );
  }

  const row = getEnvironment(deps.db, environmentId);
  if (row === null || row.parkedAt === null) {
    return;
  }
  const thread = getThread(deps.db, threadId);
  if (thread === null) {
    return;
  }

  const existingRestore = worktreeRestores.get(row.id);
  if (existingRestore !== undefined) {
    return existingRestore;
  }

  const restoreTask = rebuildParkedFolder(deps, thread, row)
    .finally(() => {
      worktreeRestores.delete(row.id);
    })
    .catch((err: unknown) => {
      // Ends in a period: callers add how to retry.
      const reason = errorMessage(err)
        .trimEnd()
        .replace(/(?<![.!?])$/u, ".");
      const message = `Cloudroom couldn't bring back this thread's worktree: ${reason}`;
      // Saved on the environment: it reports "parked" with this error (#2815).
      if (restoreStillOwnsErrorField(deps, row.id)) {
        writeEnvironmentFields(deps, row.id, { teardownMessage: message });
      }
      throw new ApiError(409, "worktree_restore_failed", message);
    });

  worktreeRestores.set(row.id, restoreTask);
  // It reports "restoring" until the rebuild writes its result.
  deps.hub.notifyEnvironment(row.id, ["metadata-changed"]);
  return restoreTask;
}

/** What to tell the user when an open Local worktree's folder lost its `.git` (#2876): the agent would work in a folder Git can't read. The folder is left as it is. */
export function lostWorktreeCheckout(
  deps: Pick<EnvironmentEngineDeps, "config">,
  row: EnvironmentRow,
): string | null {
  if (
    row.status !== "ready" ||
    row.teardownStatus !== null ||
    row.parkedAt !== null ||
    !isLocalManagedWorktree(deps, row) ||
    existsSync(path.join(row.path!, ".git"))
  ) {
    return null;
  }

  const recoveryHint =
    row.branchName === null
      ? "Look for its work on the project's branches, then start a new thread."
      : `Its committed work is on branch ${row.branchName}: start a new thread on that branch to continue.`;
  return `This thread's worktree at ${row.path} is no longer a Git checkout, so Cloudroom won't run the agent there. The folder was left as it is. ${recoveryHint}`;
}

export function assertWorktreeCheckout(
  deps: Pick<EnvironmentEngineDeps, "config">,
  row: EnvironmentRow,
): void {
  const message = lostWorktreeCheckout(deps, row);
  if (message !== null) {
    throw new ApiError(409, WORKTREE_CHECKOUT_MISSING, message);
  }
}

export function refreshProviderRetirement(
  deps: {
    config: EnvironmentEngineDeps["config"];
    db: DbConnection | DbTransaction;
    hub: Pick<EnvironmentEngineDeps["hub"], "notifyEnvironment">;
  },
  environmentId: string,
): void {
  const row = getEnvironment(deps.db, environmentId);
  if (
    row === null ||
    row.environmentProviderId === null ||
    row.teardownStatus !== null
  ) {
    return;
  }

  const record = getEnvironmentProvider(row.environmentProviderId);
  if (record === undefined) {
    return;
  }

  let nextRetireAt: number | null;
  if (environmentHasLiveThreads(deps.db, environmentId)) {
    nextRetireAt = null;
  } else if (
    record.provider.id === DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree
  ) {
    // The sweep times worktree removal, but one whose threads were all deleted
    // is due now: the sweep skips it until its time (#3706).
    const now = Date.now();
    nextRetireAt =
      row.retireAt !== null &&
      row.retireAt > now &&
      // Not a teleported worktree's 2 days: its thread lives on in Cloud.
      row.retireAt <= now + WORK_RECHECK_MS &&
      allWorktreeThreadsDeleted(deps, row)
        ? now
        : row.retireAt;
  } else {
    const graceMs = resolveRetireGraceMs(deps, record.provider, row);
    nextRetireAt =
      graceMs === null ? null : (row.retireAt ?? Date.now() + graceMs);
  }

  if (row.retireAt === nextRetireAt) {
    return;
  }

  deps.db
    .update(environments)
    .set(buildRetireAtPatch(row, nextRetireAt))
    .where(eq(environments.id, environmentId))
    .run();
  deps.hub.notifyEnvironment(environmentId, ["metadata-changed"]);
}

/** A thread moved to Cloud: its old worktree or personal workspace goes in 2 days, unless another open thread uses it. */
export function startTeleportedWorktreeWait(
  deps: Parameters<typeof writeEnvironmentFields>[0],
  environmentId: string,
): void {
  const row = getEnvironment(deps.db, environmentId);
  if (
    row === null ||
    (row.environmentProviderId !==
      DEFAULT_ENVIRONMENT_PROVIDER_ID.gitWorktree &&
      row.environmentProviderId !==
        DEFAULT_ENVIRONMENT_PROVIDER_ID.personalWorkspace) ||
    row.teardownStatus !== null ||
    environmentHasLiveThreads(deps.db, environmentId)
  ) {
    return;
  }
  const retireAt = Date.now() + TELEPORTED_WORKTREE_RETENTION_MS;
  writeEnvironmentFields(deps, environmentId, buildRetireAtPatch(row, retireAt));
}
