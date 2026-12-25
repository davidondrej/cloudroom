import { cloudroom, configuredWebsite } from "./services/cloudroom/commands.js";
import { cancelClaudeToken } from "./services/cloudroom/claude-token.js";
import { serve } from "@hono/node-server";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ServerConfig } from "@cloudroom/config/server";
import { createCallerProofIssuer } from "@cloudroom/config/caller-proof";
import { HUMAN_CLICK_PUBLIC_KEY_ENV } from "@cloudroom/config/human-click";
import { isLoopbackHostname } from "@cloudroom/config/loopback";
import { moveLegacyUserSkills, resolveUserSkillsRootPath } from "@cloudroom/config/skill-storage-paths";
import { toOptionalString } from "@cloudroom/config/strings";
import { createLogger } from "@cloudroom/logger";
import {
  getAppSettings,
  LiveStreamBuffer,
  registerThreadEventTruncateObserver,
  registerThreadSearchObserver,
} from "@cloudroom/db";
import {
  detectLocalInference,
  shutdownManagedLlamaServer,
} from "@cloudroom/process-utils/local-models";
import { initDb } from "./db.js";
import { createApp } from "./server.js";
import { PendingInteractionLifecycle } from "./services/interactions/pending-interactions.js";
import { createMachineAuthService } from "./services/machine-auth.js";
import { resolveBuiltinSkillsRootPath } from "./services/skills/builtin-skills-copy.js";
import { SkillTreeRegistry } from "./services/skills/injected-skills.js";
import { PluginHostArtifactRegistry } from "./services/plugins/plugin-host-artifact-registry.js";
import { createProviderNativeRootsCache } from "./services/providers/native-roots.js";
import { createAiServiceRegistry } from "./services/ai/ai-service-registry.js";
import { createAppVersionService } from "./services/system/app-version.js";
import { createRoomAppManagedConfigReloader } from "./services/system/app-managed-config.js";
import { startEventLoopStallMonitor } from "./services/system/event-loop-stall-monitor.js";
import { startRunningTurnDeadlinesAfterRestart } from "./internal/session-owner-side-effects.js";
import {
  runPeriodicSweeps,
  runStartupRecoverySweep,
} from "./services/system/periodic-sweeps.js";
import { installProviderModelCatalogPrewarm } from "./services/providers/provider-model-catalog-prewarm.js";
import {
  PROVIDER_AUTO_UPDATE_INTERVAL_MS,
  runProviderAutoUpdates,
} from "./services/system/provider-auto-update.js";
import {
  createProviderRegistryService,
  createProviderUsageReader,
} from "./services/providers/provider-registry.js";
import { installFirstResponseTelemetry } from "./services/system/first-response-telemetry.js";
import { installAgentHoursTelemetry } from "./services/system/agent-hours-telemetry.js";
import { installSkillTelemetry } from "./services/system/skill-telemetry.js";
import { installTokenTelemetry } from "./services/system/token-telemetry.js";
import { startOrgPlugin } from "./services/cloudroom/org-plugin.js";
import { setMacCommandReview } from "./services/cloudroom/previews.js";
import { startSetupTelemetry } from "./services/cloudroom/setup-telemetry.js";
import {
  isThreeLayerStorageEnabled,
  openChatStorage,
  openCompatHistoryStorage,
} from "./services/threads/chat-storage.js";
import { materializeBufferedLiveDeltasInTransaction } from "./services/threads/thread-events.js";
import { installTitleRecheck } from "./services/threads/title-recheck.js";
import { installSoftRefusalCheck } from "./services/threads/soft-refusal.js";
import { installThreadPurpose } from "./services/threads/thread-purpose.js";
import { installProjectSummaries } from "./services/cloudroom/project-nudge.js";
import { installAuthFailureTelemetry } from "./services/system/auth-failure-telemetry.js";
import { installPlanLimitTelemetry } from "./services/system/plan-limit-telemetry.js";
import { createTelemetryPrivacyFilter, createTelemetryService } from "./services/system/telemetry.js";
import { TerminalSessionLifecycle } from "./services/terminals/terminal-session-lifecycle.js";
import { createLifecycleDedupers } from "./lifecycle-dedupers.js";
import type { ServerRuntimeConfig } from "./types.js";
import { NotificationHub } from "./ws/hub.js";
import { WatchInterestCoordinator } from "./ws/watch-interests.js";
import { WorkspaceReadCaches } from "./services/environments/workspace-read-cache.js";
import { HostSharedPortCoordinator } from "./ws/host-shared-ports.js";

interface StartHttpListenerArgs {
  fetch: Parameters<typeof serve>[0]["fetch"];
  serverConfig: Pick<ServerConfig, "ROOM_SERVER_BIND_HOST" | "ROOM_SERVER_PORT">;
}

export function startHttpListener(args: StartHttpListenerArgs) {
  return serve({
    hostname: args.serverConfig.ROOM_SERVER_BIND_HOST,
    port: args.serverConfig.ROOM_SERVER_PORT,
    fetch: args.fetch,
  });
}

export async function runServer(serverConfig: ServerConfig): Promise<void> {
  const logger = createLogger({
    component: "server",
    dataDir: serverConfig.ROOM_DATA_DIR,
  });
  const db = initDb(serverConfig.databasePath, {
    dataDir: serverConfig.ROOM_DATA_DIR,
    logger,
  });
  const threeLayerEnabled = isThreeLayerStorageEnabled();
  const onSearchError = (error: unknown) =>
    logger.warn({ err: error }, "Async search index error");
  const liveStreamBuffer = threeLayerEnabled
    ? new LiveStreamBuffer()
    : undefined;
  const storage = threeLayerEnabled
    ? openChatStorage(serverConfig.ROOM_DATA_DIR, { onSearchError })
    : {
        ...openCompatHistoryStorage(serverConfig.ROOM_DATA_DIR, {
          onSearchError,
        }),
        cloudHistoryCache: undefined,
        searchIndex: undefined,
      };
  const { cloudHistoryCache, historyStore, searchIndex } = storage;
  const stopSearchObserver = registerThreadSearchObserver(db, {
    onDeleteSegment: (threadId, sourceKey) =>
      searchIndex?.enqueueDeleteSegment(threadId, sourceKey),
    onDeleteThread: (threadId) => {
      searchIndex?.enqueueDeleteThread(threadId);
      historyStore.deleteThread(threadId);
      cloudHistoryCache?.delete(threadId);
      liveStreamBuffer?.clearThread(threadId);
    },
    onUpsert: (segments) => searchIndex?.enqueueUpsert(segments),
  });
  const stopTruncateObserver = registerThreadEventTruncateObserver(
    db,
    (threadId, keepThroughSequence) => {
      historyStore.truncateAfter(threadId, keepThroughSequence);
      liveStreamBuffer?.clearThread(threadId);
      searchIndex?.enqueueDeleteThreadAfterSeq(threadId, keepThroughSequence);
    },
  );
  const hub = new NotificationHub();
  const watchInterests = new WatchInterestCoordinator({ db, hub });
  const sharedPorts = new HostSharedPortCoordinator({ db, hub });
  const workspaceReadCaches = new WorkspaceReadCaches({ hub });
  const lifecycleDedupers = createLifecycleDedupers();
  const appUrl = toOptionalString(serverConfig.ROOM_APP_URL);

  const selfDir = dirname(fileURLToPath(import.meta.url));
  const appDir = resolve(selfDir, "../../app");
  // The desktop app packs the web app inside app.asar (fewer files to install); Electron's Node reads it there.
  const unpackedAppDistDir = join(appDir, "dist");
  const appDistDir = existsSync(unpackedAppDistDir)
    ? unpackedAppDistDir
    : unpackedAppDistDir.replace(/app\.asar\.unpacked(?=[\\/])/u, "app.asar");
  const isProduction = process.env.NODE_ENV === "production";
  const staticDir =
    isProduction && existsSync(appDistDir) ? appDistDir : undefined;
  // Read once, then dropped, so no process this server starts inherits it.
  const humanClickPublicKey = process.env[HUMAN_CLICK_PUBLIC_KEY_ENV];
  delete process.env[HUMAN_CLICK_PUBLIC_KEY_ENV];
  const runtimeConfig: ServerRuntimeConfig = {
    appVersion: serverConfig.ROOM_APP_VERSION,
    builtinSkillsRootPath: resolveBuiltinSkillsRootPath(),
    callerAuthMode: serverConfig.ROOM_CALLER_AUTH,
    marketplaceUrl: serverConfig.ROOM_MARKETPLACE_URL,
    customModels: [],
    dataDir: serverConfig.ROOM_DATA_DIR,
    featureFlags: serverConfig.featureFlags,
    hostDaemonPort: serverConfig.ROOM_HOST_DAEMON_PORT,
    humanClickPublicKey,
    inheritedSkillsRootPaths: serverConfig.ROOM_INHERITED_SKILLS_ROOTS,
    inferenceFallbackModel: serverConfig.ROOM_INFERENCE_FALLBACK,
    inferenceModel: serverConfig.ROOM_INFERENCE,
    isDevelopment: !isProduction,
    openAiApiKey: serverConfig.OPENAI_API_KEY,
    serverPort: serverConfig.ROOM_SERVER_PORT,
    sharedSkillRoots: { user: [], project: [] },
    telemetryAllowed: serverConfig.ROOM_TELEMETRY,
    transcriptionModel: serverConfig.ROOM_TRANSCRIPTION,
    userSkillsRootPath: resolveUserSkillsRootPath(homedir()),
  };
  await moveLegacyUserSkills({
    dataDir: runtimeConfig.dataDir,
    userSkillsRootPath: runtimeConfig.userSkillsRootPath,
  }).then(
    ({ moved, skipped }) => {
      if (moved.length > 0 || skipped.length > 0) {
        logger.info({ moved, skipped }, "Moved user skills to ~/.cloudroom/skills");
      }
    },
    (error: unknown) => logger.warn({ error }, "Could not move user skills to ~/.cloudroom/skills"),
  );

  const readProviderUsage = createProviderUsageReader(db);
  const providerRegistry = createProviderRegistryService({
    deferRegistrationsSettled: true,
    readUserProviderPreferences: () => {
      const { defaultProviderId, hiddenProviderIds, customProviderOrder } = getAppSettings(db);
      return { defaultProviderId, hiddenProviderIds, customOrder: customProviderOrder, usage: readProviderUsage() };
    },
  });

  if (appUrl !== undefined) {
    runtimeConfig.appUrl = appUrl;
  }
  if (serverConfig.ROOM_DEV_APP_PORT !== undefined) {
    runtimeConfig.devAppPort = serverConfig.ROOM_DEV_APP_PORT;
  }
  if (serverConfig.ROOM_SERVER_LAUNCH_ID !== undefined) {
    runtimeConfig.launchId = serverConfig.ROOM_SERVER_LAUNCH_ID;
  }
  const terminalSessions = new TerminalSessionLifecycle({
    cloudTerminal: (threadId) =>
      cloudroom({
        config: runtimeConfig,
        db,
        hub,
        providerRegistry,
      }).terminalConnection(threadId),
    config: runtimeConfig,
    db,
    hub,
    logger,
  });
  const roomAppManagedConfig = await createRoomAppManagedConfigReloader({
    config: runtimeConfig,
    hub,
    logger,
  });

  const initialSettings = getAppSettings(db);
  await setMacCommandReview({ config: runtimeConfig }, initialSettings.macCommandReviewEnabled).catch((error) => {
    logger.warn({ err: error }, "Failed to mirror Mac-command review setting");
  });
  const telemetry = await createTelemetryService({
    appSurface: serverConfig.ROOM_APP_SURFACE,
    appVersion: serverConfig.ROOM_APP_VERSION,
    dataDir: serverConfig.ROOM_DATA_DIR,
    desktopVersion: process.env.ROOM_DESKTOP_VERSION,
    enabled: serverConfig.ROOM_TELEMETRY && isProduction,
    telemetryEnabled: initialSettings.telemetryEnabled,
    logger,
  });

  const machineAuth = await createMachineAuthService({
    db,
    logger,
  });
  await machineAuth.ensureReady();
  const skillTreeRegistry = new SkillTreeRegistry();
  const pluginHostArtifacts = new PluginHostArtifactRegistry();
  const providerNativeRoots = createProviderNativeRootsCache();
  const aiServices = createAiServiceRegistry();
  const pendingInteractions = new PendingInteractionLifecycle({
    config: runtimeConfig,
    db,
    hub,
    lifecycleDedupers,
    logger,
    machineAuth,
    providerRegistry,
    pluginHostArtifacts,
    aiServices,
    skillTreeRegistry,
    telemetry,
    terminalSessions,
  });
  pendingInteractions.start();

  const callerProofs = await createCallerProofIssuer({
    dataDir: serverConfig.ROOM_DATA_DIR,
  });
  const appVersion = createAppVersionService({
    config: runtimeConfig,
    desktopVersion: process.env.ROOM_DESKTOP_VERSION,
  });
  const {
    app,
    closeWebSockets,
    injectWebSocket,
    pluginCatalogService,
    pluginService,
  } = createApp(
    {
      appVersion,
      roomAppManagedConfig,
      callerProofs,
      config: runtimeConfig,
      db,
      hub,
      lifecycleDedupers,
      logger,
      machineAuth,
      pendingInteractions,
      providerRegistry,
      pluginHostArtifacts,
      providerNativeRoots,
      aiServices,
      skillTreeRegistry,
      telemetry,
      terminalSessions,
      watchInterests,
      sharedPorts,
      workspaceReadCaches,
      historyStore,
      liveStreamBuffer,
      cloudHistoryCache,
      searchIndex,
    },
    { staticDir },
  );
  const eventLoopStallMonitor = startEventLoopStallMonitor({ logger });
  const cloud = cloudroom({
    db, hub, config: runtimeConfig, providerRegistry, logger, lifecycleDedupers,
    machineAuth, pluginHostArtifacts, aiServices, skillTreeRegistry, telemetry, pendingInteractions,
    historyStore, liveStreamBuffer, cloudHistoryCache, searchIndex,
  });
  cloud.start();
  telemetry.setPlanSource(() => cloud.sandboxes.currentPlan());
  telemetry.setPrivacyFilter(createTelemetryPrivacyFilter({
    db,
    getCustomModels: () => runtimeConfig.customModels,
    providerRegistry,
  }));
  telemetry.setTargetSource(async () => {
    const account = await cloud.sandboxes.account();
    return account
      ? { website: account.website, authorization: `Basic ${Buffer.from(`${account.userId}:${account.token}`).toString("base64")}` }
      : { website: configuredWebsite() };
  });
  const stopFirstResponseTelemetry = installFirstResponseTelemetry({ db, hub, telemetry }, (threadId, at) => cloud.sandboxes.wokeSince(threadId, at), (threadId, at) => cloud.sandboxes.startupSince(threadId, at), (threadId) => cloud.sandboxes.isStartRefused(threadId));
  const stopAuthFailureTelemetry = installAuthFailureTelemetry({ db, logger, telemetry, telemetryAllowed: serverConfig.ROOM_TELEMETRY });
  const stopPlanLimitTelemetry = installPlanLimitTelemetry({ db, telemetry, dataDir: runtimeConfig.dataDir, logger });
  const stopTokenTelemetry = installTokenTelemetry({ db, telemetry, dataDir: runtimeConfig.dataDir, logger });
  const stopSkillTelemetry = installSkillTelemetry({ db, telemetry, dataDir: runtimeConfig.dataDir, logger });
  const stopAgentHoursTelemetry = installAgentHoursTelemetry({ db, telemetry, dataDir: runtimeConfig.dataDir, logger });

  const sweepDeps = {
    config: runtimeConfig,
    db,
    hub,
    lifecycleDedupers,
    logger,
    machineAuth,
    pendingInteractions,
    providerRegistry,
    pluginHostArtifacts,
    aiServices,
    skillTreeRegistry,
    pluginSchedules: pluginService,
    plugins: pluginService,
    telemetry,
    terminalSessions,
    historyStore,
    liveStreamBuffer,
    cloudHistoryCache,
    searchIndex,
  };
  const providerModelCatalogPrewarm = serverConfig.ROOM_PROVIDER_CATALOG_PREWARM
    ? installProviderModelCatalogPrewarm(sweepDeps)
    : { stop() {} };
  if (!serverConfig.ROOM_PROVIDER_CATALOG_PREWARM) {
    logger.info(
      "Provider model catalog prewarm disabled by BB_PROVIDER_CATALOG_PREWARM",
    );
  }
  const stopTitleRecheck = installTitleRecheck(sweepDeps, cloud.sandboxes);
  const stopSoftRefusalCheck = installSoftRefusalCheck(sweepDeps, cloud.sandboxes);
  const stopThreadPurpose = installThreadPurpose(sweepDeps);
  const stopProjectSummaries = installProjectSummaries(sweepDeps);
  await runStartupRecoverySweep(sweepDeps).catch((error) => {
    logger.error({ err: error }, "Startup recovery sweep failed");
  });

  if (!isLoopbackHostname(serverConfig.ROOM_SERVER_BIND_HOST)) {
    logger.warn(
      { bindHost: serverConfig.ROOM_SERVER_BIND_HOST },
      "SECURITY WARNING: The public API is unauthenticated and permits command execution and file reads. Wildcard server binding must only be used behind a trusted network boundary.",
    );
  }

  const server = startHttpListener({
    fetch: app.fetch,
    serverConfig,
  });
  injectWebSocket(server);
  // Daemons can only reconnect once the server listens, so their grace starts then (#1956).
  const rearmDeadlines = () => {
    startRunningTurnDeadlinesAfterRestart(sweepDeps);
    if (searchIndex) {
      void searchIndex.backfillFromDb(db).catch((error: unknown) => {
        logger.warn({ err: error }, "Async search index backfill failed");
      });
    }
  };
  if (server.listening) rearmDeadlines();
  else server.once("listening", rearmDeadlines);

  logger.info(
    {
      bindHost: serverConfig.ROOM_SERVER_BIND_HOST,
      port: serverConfig.ROOM_SERVER_PORT,
      dataDir: serverConfig.ROOM_DATA_DIR,
    },
    "Server listening",
  );
  telemetry.capture({
    name: "app_started",
    properties: {
      // Set by the desktop app when this Mac user can't write Cloudroom.app.
      update_needs_password: process.env.ROOM_DESKTOP_UPDATE_NEEDS_PASSWORD === "1",
    },
  });

  startSetupTelemetry({ telemetry, config: runtimeConfig, logger, db, sandboxes: cloud.sandboxes, telemetryAllowed: serverConfig.ROOM_TELEMETRY });

  pluginService.bindSdk({
    baseUrl: `http://127.0.0.1:${serverConfig.ROOM_SERVER_PORT}`,
    callerToken: callerProofs.issueInternal(),
  });
  void pluginService
    .start()
    .catch((error: unknown) => {
      logger.error({ err: error }, "Plugin startup failed");
    })
    .finally(() => {
      providerRegistry.markRegistrationsSettled();
      pluginService.startPeriodicUpdateChecks();
      startOrgPlugin({ sandboxes: cloud.sandboxes, plugins: pluginService, logger });
    });
  pluginCatalogService.startPeriodicRefresh();

  // Wall time advances during sleep, even on hosts that pause Node's interval timers.
  let nextProviderCheck = Date.now() + PROVIDER_AUTO_UPDATE_INTERVAL_MS;
  const sweepInterval = setInterval(() => {
    void runPeriodicSweeps(sweepDeps);
    if (Date.now() >= nextProviderCheck) {
      nextProviderCheck = Date.now() + PROVIDER_AUTO_UPDATE_INTERVAL_MS;
      void runProviderAutoUpdates(sweepDeps);
  if (!process.env.VITEST && process.env.NODE_ENV !== "test") {
    // Server owns LM Studio fallback symlink sync + managed llama.cpp startup so bridges stay read-only.
    void detectLocalInference({ autoStartManaged: true, syncLmStudioFallbacks: true }).catch(() => {});
  }
    }
  }, 10_000);
  sweepInterval.unref();
  const stopProviderReconnectChecks = sweepDeps.hub.onChangedMessage((message) => {
    if (message.entity === "host" && message.changes.includes("host-connected")) {
      void runProviderAutoUpdates(sweepDeps, message.id);
    }
  });
  void runProviderAutoUpdates(sweepDeps);
  if (!process.env.VITEST && process.env.NODE_ENV !== "test") {
    // Server owns LM Studio fallback symlink sync + managed llama.cpp startup so bridges stay read-only.
    void detectLocalInference({ autoStartManaged: true, syncLmStudioFallbacks: true }).catch(() => {});
  }

  let shutdownPromise: Promise<void> | null = null;
  const runShutdown = (): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownPromise = (async () => {
      // The last events get as long as shutdown takes, and at most 1.5 s.
      telemetry.flushHourly();
      const sendEvents = () => Promise.race([telemetry.flush(), new Promise((resolve) => setTimeout(resolve, 1_500))]);
      let lastEvents = sendEvents();
      providerModelCatalogPrewarm.stop();
      eventLoopStallMonitor.stop();
      cancelClaudeToken();
      cloud.stop();
      stopFirstResponseTelemetry();
      stopAuthFailureTelemetry();
      stopPlanLimitTelemetry();
      stopTokenTelemetry();
      stopSkillTelemetry();
      stopAgentHoursTelemetry();
      stopTitleRecheck();
      stopSoftRefusalCheck();
      stopThreadPurpose();
      stopProjectSummaries();
      clearInterval(sweepInterval);
      stopProviderReconnectChecks();
      stopSearchObserver();
      stopTruncateObserver();
      if (liveStreamBuffer) {
        const bufferedThreadIds = liveStreamBuffer.listThreadIds();
        if (bufferedThreadIds.length > 0) {
          try {
            db.transaction(
              (tx) => {
                for (const threadId of bufferedThreadIds) {
                  materializeBufferedLiveDeltasInTransaction(tx, liveStreamBuffer, {
                    threadId,
                  });
                }
              },
              { behavior: "immediate" },
            );
            for (const threadId of bufferedThreadIds) {
              liveStreamBuffer.clearThread(threadId);
            }
          } catch (error: unknown) {
            logger.warn({ err: error }, "Failed to flush buffered live stream deltas on shutdown");
          }
        }
      }
      await historyStore.flush().catch(() => {});
      await searchIndex?.close().catch(() => {});
      await shutdownManagedLlamaServer().catch(() => {});
      pluginCatalogService.stopPeriodicRefresh();
      await pluginService.stopPeriodicUpdateChecks();
      await pluginService.stop().catch((error: unknown) => {
        logger.warn({ err: error }, "Plugin shutdown failed");
      });
      // Plugins send their last usage counts as they stop, after the first send took the queue.
      lastEvents = lastEvents.then(sendEvents);
      const closeServer = new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
      });
      await closeWebSockets();
      await closeServer;
      await lastEvents;
    })();
    return shutdownPromise;
  };

  process.on("uncaughtException", (error: unknown) => {
    if (pluginService.handleUncaughtException(error)) return;
    const message =
      error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });

  process.once("SIGINT", () => {
    void runShutdown().finally(() => process.exit(0));
  });
  process.once("SIGTERM", () => {
    void runShutdown().finally(() => process.exit(0));
  });
}
