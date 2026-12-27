import {
  getInstalledPlugin,
  getPluginArtifact,
  getPluginStateSnapshot,
  listIncompletePluginRollbackSnapshots,
  markInstalledPluginChanged,
  setInstalledPluginLastFailure,
  setPluginStateSnapshotRollbackPending,
  setPluginStateSnapshotStatus,
  upsertInstalledPlugin,
  type InstalledPluginRow,
  type PluginExactResolution,
  type PluginSourceIntent,
  type PluginStateSnapshotRow,
} from "@cloudroom/db";
import { PLUGIN_SDK_VERSION } from "@cloudroom/domain";
import type { PluginManifest } from "./manifest.js";
import {
  garbageCollectPluginArtifacts,
  pluginArtifactStorageRoot,
} from "./plugin-artifact-gc.js";
import type { PluginRegistration } from "./plugin-registration.js";
import type { PluginRuntime } from "./plugin-runtime.js";
import type { PluginServiceDeps } from "./plugin-service-internal.js";
import {
  createPluginStateSnapshotOnDisk,
  readPluginSnapshotRegistration,
  restorePluginHostStateSnapshot,
  restorePluginStateSnapshot,
} from "./plugin-state-snapshot.js";

export class PluginActivationRolledBackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PluginActivationRolledBackError";
  }
}

interface PluginActivationContext {
  deps: PluginServiceDeps;
  runtime: PluginRuntime;
  registration: Pick<
    PluginRegistration,
    | "emptyPluginUpdateState"
    | "provenanceForRow"
    | "registrationMatchesForActivation"
    | "restoreRegistration"
    | "sourceFingerprint"
  >;
  now: () => number;
  artifactRetentionMs: number;
  stabilizationWindowMs: number;
  scheduleStabilizationWindow: (
    durationMs: number,
    onElapsed: () => void,
  ) => () => void;
  syncCliSkill: () => Promise<void>;
  notifyPluginsChanged: () => void;
}

export interface ActivateManagedUpdateArgs {
  row: InstalledPluginRow;
  rootDir: string;
  manifest: PluginManifest;
  source: string;
  sourceIntent: PluginSourceIntent;
  exactResolution: PluginExactResolution;
  artifactId: string;
  beforePersist?: () => Promise<void>;
}

function readRollbackMetadata(snapshot: PluginStateSnapshotRow) {
  if (
    snapshot.rollbackCandidateVersion === null ||
    snapshot.rollbackSourceFingerprint === null ||
    snapshot.rollbackRoomVersion === null ||
    snapshot.rollbackSdkVersion === null ||
    snapshot.rollbackDetail === null
  ) {
    throw new Error(
      `plugin rollback snapshot ${snapshot.id} is missing rollback metadata`,
    );
  }
  return {
    candidateVersion: snapshot.rollbackCandidateVersion,
    sourceFingerprint: snapshot.rollbackSourceFingerprint,
    roomVersion: snapshot.rollbackRoomVersion,
    sdkVersion: snapshot.rollbackSdkVersion,
    detail: snapshot.rollbackDetail,
  };
}

function candidateVersionForUpdate(args: ActivateManagedUpdateArgs): string {
  if (args.exactResolution.kind === "npm") return args.exactResolution.version;
  if (args.exactResolution.kind === "git") return args.exactResolution.commit;
  return args.manifest.version;
}

async function waitForStabilization(
  ctx: PluginActivationContext,
  pluginId: string,
): Promise<string | null> {
  if (ctx.stabilizationWindowMs <= 0) return null;
  const { store } = ctx.runtime;
  return new Promise<string | null>((resolveFailure) => {
    let settled = false;
    let cancelWindow = () => {};
    let unsubscribe = () => {};
    const finish = (detail: string | null) => {
      if (settled) return;
      settled = true;
      cancelWindow();
      unsubscribe();
      resolveFailure(detail);
    };
    unsubscribe = store.subscribeStatus(pluginId, (status, detail) => {
      if (status === "error") finish(detail ?? "plugin entered error status");
    });
    cancelWindow = ctx.scheduleStabilizationWindow(
      ctx.stabilizationWindowMs,
      () => finish(null),
    );
    const current = store.getStatus(pluginId);
    if (current?.status === "error") {
      finish(current.detail ?? "plugin entered error status");
    }
  });
}

async function recoverRollbackWithinLifecycle(
  ctx: PluginActivationContext,
  snapshotId: string,
): Promise<void> {
  const { deps, now, runtime, registration } = ctx;
  const snapshot = getPluginStateSnapshot(deps.db, snapshotId);
  if (snapshot === undefined) {
    throw new Error(`plugin rollback snapshot disappeared: ${snapshotId}`);
  }
  const rollback = readRollbackMetadata(snapshot);
  const previousRegistration = await readPluginSnapshotRegistration({
    db: deps.db,
    snapshotId,
  });
  if (previousRegistration.id !== snapshot.pluginId) {
    throw new Error(
      `plugin rollback snapshot ${snapshot.id} registration id does not match`,
    );
  }
  await runtime.disposeOne(snapshot.pluginId);
  await restorePluginStateSnapshot({
    db: deps.db,
    dataDir: deps.dataDir,
    snapshotId,
    now: now(),
  });
  await deps.afterPluginRollbackStateRestored?.({
    pluginId: snapshot.pluginId,
    snapshotId,
  });
  registration.restoreRegistration(previousRegistration);
  if (
    !setInstalledPluginLastFailure(deps.db, snapshot.pluginId, {
      version: rollback.candidateVersion,
      detail: rollback.detail,
      at: now(),
    })
  ) {
    throw new Error(
      `plugin "${snapshot.pluginId}" disappeared during rollback`,
    );
  }
  await runtime.loadOne(snapshot.pluginId);
  const current = runtime.store.getStatus(snapshot.pluginId);
  if (current?.status === "error") {
    throw new Error(
      `plugin "${snapshot.pluginId}" failed to reload during rollback: ${current.detail ?? "unknown error"}`,
    );
  }
  await restorePluginHostStateSnapshot({ db: deps.db, snapshotId });
  if (!setPluginStateSnapshotStatus(deps.db, snapshotId, "restored", now())) {
    throw new Error(`plugin rollback snapshot disappeared: ${snapshotId}`);
  }
}

async function activateUpdateWithinLifecycle(
  ctx: PluginActivationContext,
  args: ActivateManagedUpdateArgs,
): Promise<void> {
  const { deps, now, runtime, registration } = ctx;
  const { store } = runtime;
  const pluginId = args.row.id;
  const provenance = registration.provenanceForRow(args.row);
  const candidateVersion = candidateVersionForUpdate(args);

  const beforeDispose = getInstalledPlugin(deps.db, pluginId);
  if (
    beforeDispose === undefined ||
    !registration.registrationMatchesForActivation(beforeDispose, args.row)
  ) {
    throw new Error(`plugin "${pluginId}" registration changed during update`);
  }
  await runtime.disposeOne(pluginId);

  const snapshotNow = now();
  let snapshot: Awaited<ReturnType<typeof createPluginStateSnapshotOnDisk>>;
  try {
    snapshot = await createPluginStateSnapshotOnDisk({
      db: deps.db,
      dataDir: deps.dataDir,
      pluginId,
      fromArtifactId: args.row.activeArtifactId,
      toArtifactId: args.artifactId,
      now: snapshotNow,
      retainedUntil: snapshotNow + ctx.artifactRetentionMs,
      previousRegistration: args.row,
    });
  } catch (error) {
    await runtime.loadOne(pluginId);
    throw error;
  }

  let pointerWritten = false;
  try {
    await args.beforePersist?.();
    const beforeWrite = getInstalledPlugin(deps.db, pluginId);
    if (
      beforeWrite === undefined ||
      !registration.registrationMatchesForActivation(beforeWrite, args.row)
    ) {
      throw new Error(
        `plugin "${pluginId}" registration changed during activation`,
      );
    }
    upsertInstalledPlugin(deps.db, {
      id: pluginId,
      source: args.source,
      provenance,
      sourceIntent: args.sourceIntent,
      exactResolution: args.exactResolution,
      updateState: registration.emptyPluginUpdateState(),
      activeArtifactId: args.artifactId,
      rootDir: args.rootDir,
      version: args.manifest.version,
      enabled: args.row.enabled,
    });
    markInstalledPluginChanged(deps.db, pluginId);
    pointerWritten = true;
    store.setFlag(pluginId, "stabilizing", true);
    await runtime.loadOne(pluginId);
    const immediate = store.getStatus(pluginId);
    if (immediate?.status === "error") {
      throw new Error(immediate.detail ?? "plugin failed to load");
    }
    const failure = await waitForStabilization(ctx, pluginId);
    if (failure !== null) throw new Error(failure);
  } catch (error) {
    // Clear stabilizing before rollback reloads the old version so a crash in the restored version restarts normally.
    store.setFlag(pluginId, "stabilizing", false);
    if (!pointerWritten) {
      await runtime.loadOne(pluginId);
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    if (
      !setPluginStateSnapshotRollbackPending(deps.db, snapshot.id, {
        candidateVersion,
        sourceFingerprint: registration.sourceFingerprint(args.row),
        roomVersion: deps.appVersion,
        sdkVersion: PLUGIN_SDK_VERSION,
        detail,
        updatedAt: now(),
      })
    ) {
      throw new Error(
        `plugin rollback snapshot ${snapshot.id} could not be marked pending`,
      );
    }
    await recoverRollbackWithinLifecycle(ctx, snapshot.id);
    throw new PluginActivationRolledBackError(
      `activation of ${args.manifest.version} failed and was rolled back: ${detail}; run apply update again to retry explicitly`,
    );
  } finally {
    store.setFlag(pluginId, "stabilizing", false);
  }
}

export function createPluginActivation(ctx: PluginActivationContext) {
  return {
    async activateManagedUpdate(
      args: ActivateManagedUpdateArgs,
    ): Promise<void> {
      await ctx.runtime.locks.withLifecycle(args.row.id, () =>
        activateUpdateWithinLifecycle(ctx, args),
      );
      await ctx.syncCliSkill();
      ctx.notifyPluginsChanged();
    },

    async recoverIncompletePluginRollbacks(): Promise<void> {
      for (const snapshot of listIncompletePluginRollbackSnapshots(
        ctx.deps.db,
      )) {
        const artifact = getPluginArtifact(ctx.deps.db, snapshot.toArtifactId);
        const lockKey =
          (artifact === undefined
            ? null
            : pluginArtifactStorageRoot(artifact)) ?? snapshot.snapshotPath;
        await ctx.runtime.locks.withArtifact(lockKey, () =>
          ctx.runtime.locks.withLifecycle(snapshot.pluginId, () =>
            recoverRollbackWithinLifecycle(ctx, snapshot.id),
          ),
        );
      }
    },

    async runArtifactGc(): Promise<void> {
      await garbageCollectPluginArtifacts({
        db: ctx.deps.db,
        dataDir: ctx.deps.dataDir,
        now: ctx.now(),
        retentionMs: ctx.artifactRetentionMs,
        warn: (message) => ctx.deps.logger.warn(message),
      });
    },
  };
}
