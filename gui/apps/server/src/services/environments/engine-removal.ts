import { existsSync } from "node:fs";
import { and, eq } from "drizzle-orm";
import {
  environmentHasLiveThreads,
  environmentHasRestorableThreads,
  environments,
  getEnvironment,
  getPreparingEnvironment,
  getThread,
  listProviderLifecycleEnvironments,
  releaseFinishedEnvironmentPreparationOwners,
  updatePreparingEnvironment,
  type EnvironmentRow,
} from "@cloudroom/db";
import { errorMessage } from "../lib/error-log-fields.js";
import {
  getEnvironmentProvider,
  listEnvironmentProviders,
} from "../plugins/plugin-environment-provider-registry.js";
import { withEnvironmentCleanupSlot } from "./cleanup-concurrency.js";
import {
  buildRetireAtPatch,
  environmentOpsForDb,
  isKeptPersonalWorkspace,
  isLocalManagedWorktree,
  resolveRetireGraceMs,
  worktreeNotesDir,
  writeEnvironmentFields,
  type EnvironmentEngineDeps,
} from "./engine-state.js";
import { runVerifiedEnvironmentTeardown } from "./engine-teardown-runner.js";
import { applyLoggedEnvironmentLifecycleEvent } from "./lifecycle-outcome.js";
import { undoWorktreeSave } from "./worktree-work.js";

class EnvironmentRemovalCoordinator {
  constructor(private readonly deps: EnvironmentEngineDeps) {}

  requestRemoval(envId: string, mode: boolean | "retry"): boolean {
    const env = getEnvironment(this.deps.db, envId);
    if (env === null || environmentHasLiveThreads(this.deps.db, envId)) {
      return false;
    }

    const ops = environmentOpsForDb(this.deps.db);
    const nowMs = Date.now();
    const blockedUntil = ops.deferredRemovals.get(envId);
    if (blockedUntil !== undefined && blockedUntil > nowMs) {
      return true;
    }
    ops.deferredRemovals.delete(envId);

    if (mode) {
      ops.explicitRemovals.add(envId);
    }

    if (env.ownerThreadId !== null && env.teardownStatus === null) {
      const owner = getThread(this.deps.db, env.ownerThreadId);
      if (
        owner !== null &&
        owner.status === "starting" &&
        owner.archivedAt === null &&
        owner.deletedAt === null
      ) {
        return false;
      }
      updatePreparingEnvironment(this.deps.db, {
        ...env,
        retireAt: nowMs,
        teardownStatus: "running",
      });
    }

    if (env.status === "destroyed") {
      return true;
    }
    if (env.environmentProviderId === null) {
      return applyLoggedEnvironmentLifecycleEvent(this.deps, {
        environmentId: envId,
        event: { type: "destroy.recorded" },
      }).applied;
    }

    if (
      mode === "retry" &&
      env.teardownStatus === "failed" &&
      env.retireAt !== null &&
      env.retireAt > nowMs
    ) {
      writeEnvironmentFields(this.deps, envId, { retireAt: nowMs });
    }

    if (env.teardownStatus === null) {
      this.deps.db
        .update(environments)
        .set({
          retireAt: nowMs,
          // Drops a failed rebuild's saved error: the removal owns this field now.
          teardownMessage: null,
          teardownStatus: "running",
        })
        .where(eq(environments.id, envId))
        .run();
      this.deps.hub.notifyEnvironment(envId, ["metadata-changed"]);
    }
    return true;
  }

  private async resumeInterruptedQuietPark(
    env: EnvironmentRow,
    nowMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    // A quiet park that failed, or that a restart cut off. Its threads are
    // open, so nothing else retries it: finish it if the folder is already
    // partly gone (its work is saved), and leave an untouched folder alone.
    if (
      !isLocalManagedWorktree(this.deps, env) ||
      env.path === null ||
      (env.retireAt !== null && env.retireAt > nowMs)
    ) {
      return;
    }

    const notesPath = worktreeNotesDir(this.deps, env.id);
    const removalStarted =
      existsSync(`${notesPath}.removing`) || !existsSync(env.path);
    if (!removalStarted) {
      await undoWorktreeSave(env.path, notesPath, env.branchName).catch(
        () => undefined,
      );
      writeEnvironmentFields(this.deps, env.id, {
        retireAt: null,
        status: "ready",
        teardownMessage: null,
        teardownStatus: null,
      });
      return;
    }

    const attempt = env.teardownAttempt + 1;
    writeEnvironmentFields(this.deps, env.id, {
      teardownAttempt: attempt,
      teardownMessage: null,
      teardownStatus: "running",
    });
    await runVerifiedEnvironmentTeardown({
      attempt,
      deps: this.deps,
      environmentId: env.id,
      quietMode: "finish",
      signal,
    });
  }

  private async sweepOne(envId: string, signal: AbortSignal): Promise<void> {
    let env = getEnvironment(this.deps.db, envId);
    if (
      env === null ||
      env.environmentProviderId === null ||
      env.teardownStatus === "removed"
    ) {
      return;
    }

    const abortedPrep =
      env.ownerThreadId !== null && env.teardownStatus !== null;
    const hasLive = environmentHasLiveThreads(this.deps.db, envId);

    // A cancelled hold on a reused checkout that archived chats still use is handed back, never removed (#3496).
    if (
      abortedPrep &&
      (hasLive || environmentHasRestorableThreads(this.deps.db, envId))
    ) {
      writeEnvironmentFields(this.deps, envId, {
        claimPath: null,
        ownerThreadId: null,
        retireAt: null,
        teardownStatus: null,
      });
      return;
    }
    if (!abortedPrep && env.ownerThreadId !== null) {
      return;
    }

    const providerRecord = getEnvironmentProvider(env.environmentProviderId);
    if (providerRecord === undefined) {
      return;
    }

    const nowMs = Date.now();
    if (hasLive) {
      if (env.teardownStatus !== null) {
        await this.resumeInterruptedQuietPark(env, nowMs, signal);
      } else if (env.retireAt !== null) {
        writeEnvironmentFields(this.deps, envId, { retireAt: null });
      }
      return;
    }

    if (
      env.parkedAt !== null &&
      env.teardownStatus === null &&
      environmentHasRestorableThreads(this.deps.db, envId)
    ) {
      return;
    }

    if (providerRecord.pluginId !== env.environmentProviderPluginId) {
      const blockedNotice =
        "The environment provider belongs to a different plugin or has no recorded owner. Automatic removal is blocked.";
      if (env.teardownMessage !== blockedNotice) {
        writeEnvironmentFields(this.deps, envId, {
          teardownMessage: blockedNotice,
          teardownStatus: "failed",
        });
      }
      return;
    }

    // A removal an older version set when its last thread was archived (#5382).
    // Its archived thread keeps the folder.
    if (
      env.retireAt !== null &&
      env.teardownStatus === null &&
      env.status !== "destroyed" &&
      isKeptPersonalWorkspace(this.deps, env)
    ) {
      writeEnvironmentFields(this.deps, envId, { retireAt: null });
      return;
    }

    if (env.retireAt === null) {
      const graceMs = resolveRetireGraceMs(
        this.deps,
        providerRecord.provider,
        env,
      );
      if (!abortedPrep && graceMs === null && env.status !== "destroyed") {
        return;
      }
      const nextRetireAt =
        env.status === "destroyed" || abortedPrep
          ? nowMs
          : nowMs + (graceMs ?? 0);
      writeEnvironmentFields(
        this.deps,
        envId,
        buildRetireAtPatch(env, nextRetireAt),
      );
      env = { ...env, retireAt: nextRetireAt };
    }

    if (env.retireAt !== null && env.retireAt > nowMs) {
      return;
    }

    if (!this.requestRemoval(envId, false)) {
      return;
    }

    // Setup runs inside `environment.attach`, never as a hook operation, so asking the daemon to cancel a setup hook
    // always got "unknown" and blocked cleanup forever (#2216). removeEnvironment waits for an attach the engine tracks;
    // a worktree move's own attach can still be running if its thread is archived or deleted during setup.
    env = getEnvironment(this.deps.db, envId);
    if (env === null || env.teardownStatus === "removed") {
      return;
    }
    if (
      env.teardownStatus === "failed" &&
      env.retireAt !== null &&
      env.retireAt > nowMs
    ) {
      return;
    }

    const attempt =
      env.teardownStatus === "running" && env.teardownAttempt > 0
        ? env.teardownAttempt
        : env.teardownAttempt + 1;
    writeEnvironmentFields(this.deps, envId, {
      status: env.status === "destroyed" ? "destroyed" : "error",
      teardownAttempt: attempt,
      teardownMessage: null,
      teardownStatus: "running",
    });
    await runVerifiedEnvironmentTeardown({
      attempt,
      deps: this.deps,
      environmentId: envId,
      signal,
    });
  }

  async removeTracked(envId: string): Promise<void> {
    const ops = environmentOpsForDb(this.deps.db);
    const current = ops.get(envId);
    if (current !== undefined) {
      const row = getEnvironment(this.deps.db, envId);
      if (current.kind === "create" && row?.teardownStatus === "running") {
        current.controller.abort();
      }
      await current.done;
      if (current.kind === "remove") {
        return;
      }
    }

    const op = ops.runOrJoin({
      environmentId: envId,
      kind: "remove",
      run: (signal) => {
        const row = getEnvironment(this.deps.db, envId);
        if (row === null) {
          return Promise.resolve();
        }
        return withEnvironmentCleanupSlot(this.deps.db, row.hostId, () =>
          this.sweepOne(envId, signal),
        );
      },
    });
    await op.done;
  }

  async parkQuiet(envId: string, quietSince: number): Promise<boolean> {
    const ops = environmentOpsForDb(this.deps.db);
    const hostId = getEnvironment(this.deps.db, envId)?.hostId;
    if (hostId === undefined || ops.has(envId)) {
      return false;
    }

    const op = ops.runOrJoin({
      environmentId: envId,
      kind: "remove",
      run: (signal) =>
        withEnvironmentCleanupSlot(this.deps.db, hostId, async () => {
          const env = getEnvironment(this.deps.db, envId);
          if (
            env === null ||
            env.teardownStatus !== null ||
            env.parkedAt !== null ||
            env.updatedAt > quietSince ||
            !isLocalManagedWorktree(this.deps, env)
          ) {
            return;
          }
          const attempt = env.teardownAttempt + 1;
          writeEnvironmentFields(this.deps, envId, {
            teardownAttempt: attempt,
            teardownMessage: null,
            teardownStatus: "running",
          });
          await runVerifiedEnvironmentTeardown({
            attempt,
            deps: this.deps,
            environmentId: envId,
            quietMode: quietSince,
            signal,
          });
        }),
    });
    await op.done;
    return getEnvironment(this.deps.db, envId)?.parkedAt != null;
  }
}

export function requestEnvironmentRemoval(
  deps: EnvironmentEngineDeps,
  envId: string,
  explicit: boolean | "retry" = true,
): boolean {
  return new EnvironmentRemovalCoordinator(deps).requestRemoval(
    envId,
    explicit,
  );
}

export function removeTrackedEnvironment(
  deps: EnvironmentEngineDeps,
  envId: string,
): Promise<void> {
  return new EnvironmentRemovalCoordinator(deps).removeTracked(envId);
}

/**
 * Parks a Local worktree that open threads hold but nobody used since
 * `quietSince`: its work is saved and its folder removed, and the next message
 * to a thread rebuilds it. True when it parked; false when it is in use, can't
 * be saved, or its removal failed (the lifecycle sweep retries that).
 */
export function parkQuietWorktree(
  deps: EnvironmentEngineDeps,
  envId: string,
  quietSince: number,
): Promise<boolean> {
  return new EnvironmentRemovalCoordinator(deps).parkQuiet(envId, quietSince);
}

export async function cancelProviderEnvironmentCreation(
  deps: EnvironmentEngineDeps,
  threadId: string,
  sweepEnvironment: (
    sweepDeps: EnvironmentEngineDeps,
    envId: string,
  ) => Promise<void>,
): Promise<void> {
  const preparing = getPreparingEnvironment(deps.db, threadId);
  if (preparing === null) {
    return;
  }

  // A reused checkout other threads still need: hand it back, as an attach would, and never remove it (#3496).
  if (
    preparing.teardownStatus === null &&
    (environmentHasLiveThreads(deps.db, preparing.id) ||
      environmentHasRestorableThreads(deps.db, preparing.id))
  ) {
    deps.db
      .update(environments)
      .set({ claimPath: null, ownerThreadId: null, retireAt: null })
      .where(
        and(
          eq(environments.id, preparing.id),
          eq(environments.ownerThreadId, threadId),
          eq(environments.attempt, preparing.attempt),
        ),
      )
      .run();
    return;
  }

  if (preparing.teardownStatus === "removed") {
    if (preparing.status !== "destroyed") {
      writeEnvironmentFields(deps, preparing.id, { status: "destroyed" });
    }
    return;
  }

  if (preparing.teardownStatus === null) {
    updatePreparingEnvironment(deps.db, {
      ...preparing,
      retireAt: Date.now(),
      teardownStatus: "running",
    });
  }

  await sweepEnvironment(deps, preparing.id);
  let remaining = getPreparingEnvironment(deps.db, threadId);
  if (remaining !== null && remaining.id !== preparing.id) {
    await sweepEnvironment(deps, remaining.id);
    remaining = getPreparingEnvironment(deps.db, threadId);
  }
  if (remaining !== null && remaining.teardownStatus !== "removed") {
    throw new Error(
      remaining.teardownMessage ?? "Environment cleanup could not complete",
    );
  }
}

export async function sweepAllProviderLifecycles(
  deps: EnvironmentEngineDeps,
  sweepEnvironment: (
    sweepDeps: EnvironmentEngineDeps,
    envId: string,
  ) => Promise<void>,
): Promise<void> {
  const nowMs = Date.now();
  const pending: Promise<void>[] = [];

  for (const record of listEnvironmentProviders()) {
    const rows = listProviderLifecycleEnvironments(deps.db, record.provider.id);
    for (const row of rows) {
      // Waiting for its time, like a kept worktree's hourly recheck, it costs
      // no reads until then. Unarchive, attach and delete move that time (#3706).
      if (
        row.teardownStatus === null &&
        row.retireAt !== null &&
        row.retireAt > nowMs
      ) {
        continue;
      }
      pending.push(
        sweepEnvironment(deps, row.id).catch((err: unknown) => {
          deps.logger.warn(
            { environmentId: row.id, error: errorMessage(err) },
            "Environment removal will retry",
          );
        }),
      );
    }
  }

  await Promise.all(pending);
  releaseFinishedEnvironmentPreparationOwners(deps.db);
}
