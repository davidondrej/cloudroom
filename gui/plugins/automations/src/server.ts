import type { RoomPluginApi } from "@cloudroom/plugin-sdk";
import { registerAutomationCli } from "./cli.js";
import {
  isReviewThread,
  listUnmigratedScriptAutomations,
  migrations,
  releaseSignInHolds,
  setAutomationScriptSource,
} from "./data.js";
import { isModelUnavailableError } from "./fallback.js";
import { pollWebhooks } from "./hooks.js";
import { ingestLegacyImport } from "./legacy-import.js";
import { withMyTime } from "./my-time.js";
import { pluginDataDirFromDb } from "./path.js";
import { publishAutomationChange, REVIEW_SIGNAL_PROJECT } from "./realtime.js";
import { backfillCloudRuns, recordCloudRun } from "./review.js";
import { automationRpcContract, createRpcHandlers } from "./rpc.js";
import type { TrackScan } from "./rpc-types.js";
import {
  closeAutomationRunForSettledThread,
  disableAutomationsForDeletedThreadEvent,
  errorMessage,
  failedOnSignIn,
  reconcileArchivePausedAutomations,
  reconcileRunningAutomationRuns,
  resumeAutomationsForUnarchivedThread,
  unpinEarlierSinglePinRuns,
} from "./run.js";
import { createAutomationScheduler } from "./scheduler.js";
import { migrateDiskScriptsToDb } from "./script-files.js";
import {
  cleanupStaleRunScripts,
  stopOrphanedRunScripts,
  createScriptRunScope,
} from "./script-runner.js";
import { createAutomationService } from "./service.js";
import { createTemplatesCatalog } from "./templates-catalog.js";

function resolveServerUrl(): string {
  return process.env.ROOM_SERVER_URL?.trim() || "http://127.0.0.1:39886";
}

export default async function plugin(api: RoomPluginApi) {
  const db = api.storage.database();
  const room = withMyTime(api, db);
  room.storage.migrate(db, migrations);
  const pluginDataDir = pluginDataDirFromDb(db);
  await ingestLegacyImport({ bb: room, db, pluginDataDir });
  await migrateDiskScriptsToDb({
    listUnmigrated: () => listUnmigratedScriptAutomations(db),
    saveScript: (entry) => setAutomationScriptSource(db, entry),
    pluginDataDir,
    log: room.log,
  });
  const orphans = await stopOrphanedRunScripts(pluginDataDir);
  if (orphans > 0) {
    room.log.warn(
      `Stopped ${orphans} loop script(s) still running from before the restart`,
    );
  }
  await cleanupStaleRunScripts(pluginDataDir);

  const scriptRuns = createScriptRunScope();
  room.onDispose(async () => {
    const left = await scriptRuns.stop();
    if (left > 0) {
      room.log.warn(`${left} loop script(s) still running after SIGKILL`);
    }
  });

  const scheduler = createAutomationScheduler({
    room,
    db,
    pluginDataDir,
    serverUrl: resolveServerUrl(),
    scriptRuns,
    onStartup: async () => {
      await reconcileRunningAutomationRuns(room, db);
      await reconcileArchivePausedAutomations(room, db);
      void backfillCloudRuns(room, db).catch((error: unknown) =>
        room.log.warn(`Loop review backfill failed: ${errorMessage(error)}`),
      );
    },
  });

  const service = createAutomationService({
    bb: room,
    db,
    pluginDataDir,
    serverUrl: resolveServerUrl(),
    scriptRuns,
    onScheduleChange: () => scheduler.nudge(),
  });

  const catalog = createTemplatesCatalog({ kv: room.storage.kv });
  const trackScan: TrackScan = (action, properties = {}) =>
    room.experimental_telemetry.capture("workflow_scan", {
      action,
      ...properties,
    });
  room.rpc.register(
    automationRpcContract,
    createRpcHandlers(
      service,
      room.sdk,
      db,
      trackScan,
      { kv: room.storage.kv, pluginId: room.pluginId },
      {
        sdk: room.sdk,
        service,
        catalog,
        track: (action, properties = {}) =>
          room.experimental_telemetry.capture("plan_loops", {
            action,
            ...properties,
          }),
      },
      catalog,
    ),
  );
  registerAutomationCli({ bb: room, service, trackScan, catalog });

  const reviewChanged = (threadId: string) => {
    if (isReviewThread(db, threadId)) {
      publishAutomationChange(
        room,
        REVIEW_SIGNAL_PROJECT,
        "automation-runs-changed",
      );
    }
  };
  room.events.on("thread.created", ({ thread }) => {
    if (recordCloudRun(db, thread)) reviewChanged(thread.id);
  });
  room.events.on("thread.idle", async ({ thread }) => {
    const settled = await closeAutomationRunForSettledThread(room, db, {
      threadId: thread.id,
      threadCreatedAt: thread.createdAt,
      threadArchivedAt: thread.archivedAt,
      executionTarget: thread.executionTarget,
      status: "idle",
    });
    if (settled) await unpinEarlierSinglePinRuns(room, db, thread);
    reviewChanged(thread.id);
    // A Local turn of this agent worked, so its login does: loops waiting for it go on (#609).
    let released: string[] = [];
    if (thread.executionTarget !== "cloud") {
      released = releaseSignInHolds(db, thread.providerId, Date.now());
      for (const projectId of released)
        publishAutomationChange(room, projectId, "automations-changed");
    }
    if (settled || released.length > 0) scheduler.nudge();
  });
  room.events.on("thread.failed", async ({ thread, error, errorInfo }) => {
    const signIn = failedOnSignIn(thread, error, errorInfo);
    const settled = await closeAutomationRunForSettledThread(room, db, {
      threadId: thread.id,
      status: "failed",
      error,
      rateLimited: errorInfo?.category === "rate-limit",
      ...(signIn ? { signIn: thread.providerId } : {}),
      refused: errorInfo?.category === "policy",
      modelUnavailable: isModelUnavailableError(error, errorInfo),
      provider: thread.providerId,
    });
    if (settled) await unpinEarlierSinglePinRuns(room, db, thread);
    reviewChanged(thread.id);
    if (settled) scheduler.nudge();
  });
  room.events.on("thread.archived", ({ thread }) => reviewChanged(thread.id));
  room.events.on("thread.unarchived", ({ thread }) => {
    reviewChanged(thread.id);
    if (resumeAutomationsForUnarchivedThread(room, db, thread.id)) {
      scheduler.nudge();
    }
  });

  room.events.on("thread.deleted", ({ thread }) => {
    disableAutomationsForDeletedThreadEvent(room, db, thread.id);
  });

  room.background.service("automation-sweep", {
    start: (signal) => scheduler.start(signal),
  });

  // Local webhook loops get their events from the website (ADR 0262).
  room.background.service("automation-webhooks", {
    start: (signal) => pollWebhooks(room, db, service, signal),
  });
}
