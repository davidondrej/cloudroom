import { existsSync } from "node:fs";
import { readdir, rm, rmdir } from "node:fs/promises";
import {
  environmentHasLiveThreads,
  environmentHasRestorableThreads,
  findEnvironmentSharingPath,
  getEnvironment,
  type EnvironmentRow,
} from "@cloudroom/db";
import { withHostCleanup } from "../hosts/cleanup-context.js";
import { errorMessage } from "../lib/error-log-fields.js";
import {
  getEnvironmentProvider,
  invokeEnvironmentProvider,
  type PluginEnvironmentProviderRecord,
} from "../plugins/plugin-environment-provider-registry.js";
import {
  environmentOpsForDb,
  environmentRemoveResultSchema,
  hasActiveTurnInEnvironment,
  isLocalManagedWorktree,
  isWorktreeInActiveUse,
  noopProgressReporter,
  REMOVE_RETRY_MS,
  shouldRunLifecycleHooks,
  WORK_RECHECK_MS,
  worktreeNotesDir,
  writeEnvironmentFields,
  type EnvironmentEngineDeps,
} from "./engine-state.js";
import { runEnvironmentHook } from "./environment-hooks.js";
import { toEnvironmentResponse } from "./environment-response.js";
import { applyLoggedEnvironmentLifecycleEvent } from "./lifecycle-outcome.js";
import {
  hasUnmergedPaths,
  markRemovalStarted,
  ownIgnoredDir,
  savedBeforeRemoval,
  saveWorktreeWork,
  undoWorktreeSave,
  UNMERGED_REASON,
} from "./worktree-work.js";

const KEPT_REASON = "Its work could not be saved automatically";

export type QuietTeardownMode = number | "finish";

interface SnapshotPrepOutcome {
  folderIsEmpty: boolean;
  shouldProceed: boolean;
  savedBranch: string | null;
}

async function checkDirEmpty(dirPath: string): Promise<boolean> {
  try {
    return (await readdir(dirPath)).length === 0;
  } catch {
    return false;
  }
}

async function deleteFileBestEffort(targetPath: string): Promise<void> {
  await rm(targetPath, { force: true }).catch(() => undefined);
}

function markTeardownFailed(
  deps: EnvironmentEngineDeps,
  envId: string,
  reason: string,
): void {
  writeEnvironmentFields(deps, envId, {
    retireAt: Date.now() + REMOVE_RETRY_MS,
    teardownMessage: reason,
    teardownStatus: "failed",
  });
}

class EnvironmentTeardownTask {
  private readonly notesPath: string;
  private readonly markerPath: string;

  constructor(
    private readonly deps: EnvironmentEngineDeps,
    private readonly env: EnvironmentRow,
    private readonly providerRecord: PluginEnvironmentProviderRecord,
    private readonly attempt: number,
    private readonly signal: AbortSignal,
    private readonly quietMode: QuietTeardownMode | undefined,
  ) {
    this.notesPath = worktreeNotesDir(deps, env.id);
    // Holds the saved HEAD while the folder is being removed, so a retry after
    // a cut-off removal doesn't commit the files it already deleted (#1068).
    this.markerPath = `${this.notesPath}.removing`;
  }

  async execute(): Promise<void> {
    // Automatic local removals save the worktree's work to its branch after the
    // teardown hook, right before the folder is deleted. While an archived Local
    // thread can still come back, the environment is parked instead of
    // destroyed: the row stays and the folder is rebuilt on demand. Unarchive
    // waits for teardown to end and stays refused if it failed, unless only the
    // empty folder is left (`parkEmptiedWorktree`); the live-thread check is a
    // last guard. A quiet worktree is parked under its open threads.
    const ops = environmentOpsForDb(this.deps.db);
    const localManaged = isLocalManagedWorktree(this.deps, this.env);
    const autoMode =
      localManaged &&
      (this.quietMode !== undefined || !ops.explicitRemovals.has(this.env.id));
    const parkInsteadOfDestroy =
      autoMode &&
      (this.quietMode !== undefined ||
        environmentHasRestorableThreads(this.deps.db, this.env.id));

    await withHostCleanup(this.deps, this.env.hostId, async () => {
      try {
        // Last guards, before the hook and again before the folder goes (#1284):
        // never remove a folder a live thread or another environment still uses.
        if (await this.abortIfInUse()) {
          return;
        }

        // A conflict keeps the folder before the hook tears anything down (#5194).
        if (autoMode && (await hasUnmergedPaths(this.env.path!))) {
          await this.keepFolder(`${KEPT_REASON}: ${UNMERGED_REASON}`);
          return;
        }

        await this.invokeTeardownHook();

        const snap: SnapshotPrepOutcome = autoMode
          ? await this.snapshotWorktree(parkInsteadOfDestroy)
          : { folderIsEmpty: false, savedBranch: null, shouldProceed: true };
        if (!snap.shouldProceed) {
          return;
        }

        // The folder stays, so its work is uncommitted again, as it was.
        const undoSave =
          snap.savedBranch !== null
            ? () =>
                undoWorktreeSave(
                  this.env.path!,
                  this.notesPath,
                  snap.savedBranch!,
                )
            : undefined;
        if (await this.abortIfInUse(undoSave)) {
          return;
        }

        if (autoMode && existsSync(this.env.path!)) {
          await markRemovalStarted(this.env.path!, this.markerPath).catch(
            () => undefined,
          );
        }

        const removed = await this.deleteWorkspaceFolder(snap.folderIsEmpty);
        if (!removed) {
          return;
        }

        await this.recordCompletion(localManaged, parkInsteadOfDestroy);
      } catch (caught) {
        markTeardownFailed(this.deps, this.env.id, errorMessage(caught));
      }
    });
  }

  private async findConflict(): Promise<{
    busy: boolean;
    detail: string;
  } | null> {
    let busy: boolean;
    if (this.quietMode === undefined) {
      busy = environmentHasLiveThreads(this.deps.db, this.env.id);
    } else if (this.quietMode === "finish") {
      busy = hasActiveTurnInEnvironment(this.deps, this.env.id);
    } else {
      busy = await isWorktreeInActiveUse(this.deps, this.env, this.quietMode);
    }

    if (busy) {
      return {
        busy: true,
        detail:
          this.quietMode === undefined
            ? "A live thread uses it"
            : "It is in use",
      };
    }

    if (this.env.providerOwnsPath && this.env.path !== null) {
      const sharing = findEnvironmentSharingPath(this.deps.db, {
        ...this.env,
        path: this.env.path,
      });
      if (sharing !== null) {
        return {
          busy: false,
          detail: `Environment ${sharing.id} uses the same folder`,
        };
      }
    }
    return null;
  }

  private async abortIfInUse(onKeep?: () => Promise<void>): Promise<boolean> {
    const conflict = await this.findConflict();
    if (conflict === null) {
      return false;
    }

    const ops = environmentOpsForDb(this.deps.db);
    this.deps.logger.warn(
      { environmentId: this.env.id, reason: conflict.detail },
      "Environment removal refused",
    );
    ops.explicitRemovals.delete(this.env.id);

    // Part of the folder may be gone, so it isn't handed back: the sweep
    // finishes the park once the turn ends (#3623).
    if (conflict.busy && this.quietMode === "finish") {
      markTeardownFailed(this.deps, this.env.id, conflict.detail);
      return true;
    }

    const retryAt = conflict.busy ? null : Date.now() + WORK_RECHECK_MS;
    if (retryAt !== null) {
      ops.deferredRemovals.set(this.env.id, retryAt);
    }
    // Before `keep` hands the folder back, so nothing runs in it meanwhile.
    await onKeep?.().catch(() => undefined);
    await deleteFileBestEffort(this.markerPath);
    // A kept folder that waits for its recheck says why (#3991).
    writeEnvironmentFields(this.deps, this.env.id, {
      retireAt: retryAt,
      status: "ready",
      teardownMessage: retryAt === null ? null : conflict.detail,
      teardownStatus: null,
    });
    return true;
  }

  private async invokeTeardownHook(): Promise<void> {
    // A quiet park has no teardown script to run: `isWorktreeInActiveUse` keeps those.
    if (
      this.quietMode !== undefined ||
      !shouldRunLifecycleHooks(this.env) ||
      this.env.hostId === null ||
      this.env.path === null
    ) {
      return;
    }
    await runEnvironmentHook(this.deps, {
      environmentId: this.env.id,
      hostId: this.env.hostId,
      id: `environment:${this.env.id}:${this.env.environmentProviderInstanceKey}:teardown`,
      kind: "teardown",
      path: this.env.path,
      report: {
        log: (text) =>
          this.deps.logger.warn(
            { environmentId: this.env.id, text },
            "Environment teardown hook",
          ),
        step: () => undefined,
      },
      signal: this.signal,
    });
  }

  private async snapshotWorktree(
    willPark: boolean,
  ): Promise<SnapshotPrepOutcome> {
    const dir = this.env.path!;
    const priorSaved = await savedBeforeRemoval(
      dir,
      this.markerPath,
      this.notesPath,
    );
    // A removal that a handle on the folder cut off (Windows) leaves it
    // empty: nothing is left to save, so it is removed below (#3333).
    const folderIsEmpty = await checkDirEmpty(dir);

    if (priorSaved) {
      writeEnvironmentFields(this.deps, this.env.id, {
        branchName: priorSaved,
      });
      return { folderIsEmpty, savedBranch: null, shouldProceed: true };
    }
    if (!existsSync(dir) || folderIsEmpty) {
      return { folderIsEmpty, savedBranch: null, shouldProceed: true };
    }

    let keptReason = KEPT_REASON;
    const handleMassDelete = (deletedFiles: number) => {
      keptReason = `Its changes delete ${deletedFiles} tracked files, too many to save automatically`;
      this.deps.logger.warn(
        { deletedFiles, environmentId: this.env.id, folder: dir },
        "Worktree kept: its changes delete too many tracked files to save automatically",
      );
    };
    // A thread that can come back keeps its folder rather than lose its
    // own ignored files; a deleted thread's go with it (#3706).
    const handleLargeIgnored = willPark
      ? (entry: unknown) => {
          keptReason =
            "Its own ignored files are over 200 MB, too big to save automatically. Deleting the thread removes them";
          this.deps.logger.warn(
            { entry, environmentId: this.env.id, folder: dir },
            "Worktree kept: its own ignored files are over 200 MB, too big to save automatically",
          );
        }
      : undefined;

    const branch = await saveWorktreeWork(
      dir,
      this.notesPath,
      `cloudroom/saved-${this.env.id}`,
      handleMassDelete,
      handleLargeIgnored,
      (errInfo) => {
        if (errInfo.reason !== null) {
          keptReason = `${KEPT_REASON}: ${errInfo.reason}`;
        }
        this.deps.logger.warn(
          {
            environmentId: this.env.id,
            errorMessage: errInfo.message,
            folder: dir,
            ...(errInfo.code === null ? {} : { errorCode: errInfo.code }),
          },
          "Worktree kept: could not save work automatically",
        );
      },
    );

    if (branch === null) {
      await this.keepFolder(keptReason);
      return { folderIsEmpty: false, savedBranch: null, shouldProceed: false };
    }

    // Recorded before the folder goes. A retry after a cut-off removal
    // reuses it above; the mass-deletion check keeps other half-deleted folders.
    writeEnvironmentFields(this.deps, this.env.id, { branchName: branch });
    return { folderIsEmpty: false, savedBranch: branch, shouldProceed: true };
  }

  private async keepFolder(reason: string): Promise<void> {
    // Open threads clear a recheck time, so a quiet park sets none.
    const recheckAt =
      this.quietMode === undefined ? Date.now() + WORK_RECHECK_MS : null;
    await deleteFileBestEffort(this.markerPath);
    // A kept folder that waits for its recheck says why (#3991).
    writeEnvironmentFields(this.deps, this.env.id, {
      retireAt: recheckAt,
      status: "ready",
      teardownMessage: recheckAt === null ? null : reason,
      teardownStatus: null,
    });
  }

  private async deleteWorkspaceFolder(
    folderIsEmpty: boolean,
  ): Promise<boolean> {
    // Never recursive: a file written since is kept (ENOTEMPTY), and the
    // next retry saves it. A busy folder (EBUSY) is retried too. Once it is
    // gone, the provider's recursive removal is skipped, so a folder
    // recreated since is never deleted.
    if (folderIsEmpty) {
      await rmdir(this.env.path!).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") {
          throw err;
        }
      });
      return true;
    }

    const call = await invokeEnvironmentProvider(
      this.providerRecord,
      "environment remove",
      () =>
        this.providerRecord.provider.remove({
          attempt: this.attempt,
          environment:
            this.env.ownerThreadId !== null
              ? null
              : toEnvironmentResponse(this.env),
          hostId: this.env.hostId,
          path: this.env.path,
          pathKey: this.env.environmentProviderInstanceKey ?? this.env.id,
          report: noopProgressReporter(),
          resource: this.env.resource,
          signal: this.signal,
        }),
    );

    if (!call.ok) {
      throw new Error(call.error);
    }
    if (call.value === null) {
      throw new Error("The environment provider became unavailable.");
    }

    const outcome = environmentRemoveResultSchema.parse(call.value);
    if (outcome.status === "failed") {
      this.deps.logger.warn(
        { environmentId: this.env.id, reason: outcome.message },
        "Environment removal failed",
      );
      markTeardownFailed(this.deps, this.env.id, outcome.message);
      return false;
    }
    return true;
  }

  private async recordCompletion(
    localManaged: boolean,
    parked: boolean,
  ): Promise<void> {
    environmentOpsForDb(this.deps.db).explicitRemovals.delete(this.env.id);
    await deleteFileBestEffort(this.markerPath);

    if (parked) {
      writeEnvironmentFields(this.deps, this.env.id, {
        parkedAt: Date.now(),
        retireAt: null,
        status: "ready",
        teardownMessage: null,
        teardownStatus: null,
      });
      return;
    }

    writeEnvironmentFields(this.deps, this.env.id, {
      claimPath: null,
      parkedAt: null,
      resource: null,
      retireAt: null,
      teardownMessage: null,
      teardownStatus: "removed",
    });
    applyLoggedEnvironmentLifecycleEvent(this.deps, {
      environmentId: this.env.id,
      event: { type: "destroy.recorded" },
    });

    if (localManaged) {
      const cleanupPaths = [this.notesPath, ownIgnoredDir(this.notesPath)];
      await Promise.all(
        cleanupPaths.map((dir) =>
          rm(dir, { force: true, recursive: true }).catch(() => undefined),
        ),
      );
    }
  }
}

export async function runVerifiedEnvironmentTeardown(args: {
  attempt: number;
  deps: EnvironmentEngineDeps;
  environmentId: string;
  quietMode?: QuietTeardownMode;
  signal: AbortSignal;
}): Promise<void> {
  const row = getEnvironment(args.deps.db, args.environmentId);
  if (
    row === null ||
    row.environmentProviderId === null ||
    row.teardownStatus !== "running"
  ) {
    return;
  }
  const providerRecord = getEnvironmentProvider(row.environmentProviderId);
  if (
    providerRecord === undefined ||
    providerRecord.pluginId !== row.environmentProviderPluginId
  ) {
    throw new Error(
      `Environment provider "${row.environmentProviderId}" is unavailable or belongs to another plugin`,
    );
  }
  await new EnvironmentTeardownTask(
    args.deps,
    row,
    providerRecord,
    args.attempt,
    args.signal,
    args.quietMode,
  ).execute();
}
