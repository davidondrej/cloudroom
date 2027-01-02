import {
  getAppKeybindingOverrides,
  getAppSettings,
  getExperiments,
  getInstalledPlugin,
  getStoredFaviconColor,
  getStoredThemeId,
  hasActiveThreadAttention,
  setAppKeybindingOverrides,
  setAppSettings,
  setExperiments,
  setStoredAppearance,
} from "@cloudroom/db";
import {
  applyAppKeybindingOverrides,
  appSettingsSchema,
  customThemeNameSchema,
  isBuiltInThemeId,
  resolveCodeTheme,
  type AppKeybindingOverrides,
  type AppTheme,
  type CompletedTurnDisplay,
} from "@cloudroom/domain";
import {
  CLOUDROOM_INFERENCE_PROVIDERS,
  syncAllLocalCloudroomInferenceConfigs,
} from "@cloudroom/process-utils/cloudroom-inference";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@cloudroom/server-contract";
import { effectivePort } from "../../browser-request-guard.js";
import { ApiError } from "../../errors.js";
import { getGateAuthKind } from "../../request-context.js";
import { resolveVoiceTranscriptionEnabled } from "../../services/ai/voice-transcription.js";
import { setMacCommandReview } from "../../services/cloudroom/previews.js";
import { clearUnsentCrashes } from "../../services/cloudroom/setup-telemetry.js";
import { clearUnsentMinutes } from "../../services/cloudroom/time-in-app.js";
import { worktreeDiskStatus } from "../../services/environments/worktree-storage.js";
import {
  readPrimaryHostIdFromDataDir,
  resolvePrimaryHostId,
} from "../../services/hosts/primary-host.js";
import {
  machineEnvironmentView,
  replaceMachineEnvironment,
} from "../../services/machines/environment-settings.js";
import { serverAccessStatus } from "../../services/machines/server-access.js";
import { STREAMER_MODE_PLUGIN } from "../../services/plugins/builtin-registry.js";
import type { PluginService } from "../../services/plugins/plugin-service.js";
import {
  installGlobalCliSkills,
  listInstallableMachineIds,
  readGlobalCliSkillStatus,
} from "../../services/skills/global-skill-install.js";
import { invalidateCommandCatalog } from "../../services/skills/skill-catalog.js";
import { DEFAULT_APP_KEYBINDINGS } from "../../services/system/app-keybindings.js";
import { applyLiteMode } from "../../services/system/lite-mode.js";
import {
  listCustomThemeNames,
  readCustomThemeCss,
  resolveAppTheme,
  resolveCustomThemeCssPath,
  resolveThemeRootPath,
} from "../../services/system/custom-themes.js";
import {
  forgetProviderChecks,
  runProviderAutoUpdates,
} from "../../services/system/provider-auto-update.js";
import { readSkillUsage } from "../../services/system/skill-usage.js";
import { userTimeZone } from "../../services/system/time-zone.js";
import { readUsageAnalytics } from "../../services/system/usage-analytics.js";
import type { ServerAppDeps, ServerRuntimeConfig } from "../../types.js";

function firstCommaToken(headerValue: string | undefined): string | undefined {
  const token = headerValue?.split(",", 1)[0]?.trim();
  return token && token.length > 0 ? token : undefined;
}

function deriveServerOrigin(
  request: { header(name: string): string | undefined; url: string },
  config: Pick<
    ServerRuntimeConfig,
    "appUrl" | "devAppPort" | "isDevelopment" | "serverPort"
  >,
): string {
  if (config.appUrl !== undefined) {
    return config.appUrl.replace(/\/+$/u, "");
  }

  const parsedRequest = new URL(request.url);
  const forwardedHost = firstCommaToken(request.header("x-forwarded-host"));
  if (forwardedHost === undefined) {
    return parsedRequest.origin;
  }

  const protocol =
    firstCommaToken(request.header("x-forwarded-proto")) ??
    parsedRequest.protocol.replace(/:$/u, "");
  const forwarded = new URL(`${protocol}://${forwardedHost}`);
  if (
    config.isDevelopment &&
    config.devAppPort !== undefined &&
    effectivePort(forwarded) === config.devAppPort
  ) {
    forwarded.port = String(config.serverPort);
  }
  return forwarded.origin;
}

function serializeCompatibleSettings(deps: ServerAppDeps) {
  const current = getAppSettings(deps.db);
  return {
    ...current,
    // Kept for older apps/CLIs that still read these retired fields.
    providerCompletedTurnDisplay: {} as Record<string, CompletedTurnDisplay>,
    providerOrder: [] as string[],
    showUnhandledProviderEvents: current.showDiagnosticEvents,
  };
}

export function registerSystemSettingsAndThemeRoutes(
  router: ReturnType<typeof typedRoutes<PublicApiSchema>>,
  deps: ServerAppDeps,
  pluginService: PluginService,
): void {
  const endpoints = publicApiRoutes.system;
  const themesDir = resolveThemeRootPath(deps.config.dataDir);

  const loadKeybindingOverrides = (): AppKeybindingOverrides => {
    try {
      return getAppKeybindingOverrides(deps.db);
    } catch (error) {
      deps.logger.error(
        { err: error },
        "Stored keyboard shortcut overrides are invalid; using defaults",
      );
      return [];
    }
  };

  const resolveThemePayload = async (
    themeId: string,
    faviconColor: AppTheme["faviconColor"],
  ): Promise<AppTheme> => {
    const pluginCss = await pluginService.readThemeCss(themeId);
    if (pluginCss !== null) {
      return {
        customCss: pluginCss,
        faviconColor,
        resolvedCodeTheme: resolveCodeTheme(
          pluginService.readThemeCodeTheme(themeId),
          themeId,
        ),
        themeId,
      };
    }
    return resolveAppTheme(themesDir, themeId, faviconColor);
  };

  const assertThemeExists = async (themeId: string): Promise<void> => {
    if (isBuiltInThemeId(themeId)) {
      return;
    }
    if ((await pluginService.readThemeCss(themeId)) !== null) {
      return;
    }
    if (!customThemeNameSchema.safeParse(themeId).success) {
      throw new ApiError(
        400,
        "invalid_request",
        `Invalid theme id '${themeId}'.`,
      );
    }
    if (readCustomThemeCss(themesDir, themeId) === null) {
      throw new ApiError(
        404,
        "theme_not_found",
        `Custom theme '${themeId}' not found. Create ${resolveCustomThemeCssPath(themesDir, themeId)} first.`,
      );
    }
  };

  router.get(endpoints.attention, (context) =>
    context.json({ hasAttention: hasActiveThreadAttention(deps.db) }),
  );

  router.get(endpoints.config, async (context) => {
    const serverUrl = deriveServerOrigin(context.req, deps.config);
    const keybindingOverrides = loadKeybindingOverrides();
    const primaryHostId = resolvePrimaryHostId(deps);
    const localHelperPorts = [
      ...new Set([
        deps.config.hostDaemonPort,
        ...deps.hub.listDaemonLocalApiPorts(),
      ]),
    ];

    return context.json({
      aiServices: {
        inference: deps.config.inferenceModel,
        inferenceFallback: deps.config.inferenceFallbackModel,
        services: deps.aiServices.list().map((service) => ({
          displayName: service.displayName,
          id: service.id,
          kinds: [...(service.kinds ?? [])],
          pluginId: service.pluginId,
        })),
        transcription: deps.config.transcriptionModel,
      },
      appearance: await resolveThemePayload(
        getStoredThemeId(deps.db),
        getStoredFaviconColor(deps.db),
      ),
      customThemes: listCustomThemeNames(themesDir),
      dataDir: deps.config.dataDir,
      defaultKeybindings: DEFAULT_APP_KEYBINDINGS,
      experiments: getExperiments(deps.db),
      featureFlags: deps.config.featureFlags,
      generalSettings: serializeCompatibleSettings(deps),
      hostDaemonPort: deps.config.hostDaemonPort,
      keybindingOverrides,
      keybindings: applyAppKeybindingOverrides(
        DEFAULT_APP_KEYBINDINGS,
        keybindingOverrides,
      ),
      localHelperPorts,
      pluginThemes: pluginService.listThemes(),
      primaryHostId,
      primaryHostPlatform:
        primaryHostId === null
          ? null
          : deps.hub.getDaemonPlatformForHost(primaryHostId),
      serverAccess: await serverAccessStatus(deps),
      serverUrl,
      telemetryAllowed: deps.config.telemetryAllowed !== false,
      timeZone: userTimeZone(deps.db),
      voiceTranscriptionEnabled: resolveVoiceTranscriptionEnabled(deps),
    });
  });

  router.get(endpoints.machineEnvironment, async (context) =>
    context.json(await machineEnvironmentView(deps.db, deps.config.dataDir)),
  );

  router.put(endpoints.replaceMachineEnvironment, async (context, payload) => {
    if (getGateAuthKind(context) === "machine") {
      throw new ApiError(
        403,
        "forbidden",
        "Machine credentials cannot change global environment settings",
      );
    }
    await replaceMachineEnvironment(deps.db, deps.config.dataDir, payload);
    deps.lifecycleDedupers.providerModelCatalogs.markAllStale();
    deps.hub.notifySystem(["config-changed"]);
    return context.json(
      await machineEnvironmentView(deps.db, deps.config.dataDir),
    );
  });

  router.put(endpoints.generalSettings, async (context, payload) => {
    const gate = getGateAuthKind(context);
    if (gate === "machine") {
      throw new ApiError(
        403,
        "forbidden",
        "Machine credentials cannot change general settings",
      );
    }

    const {
      providerCompletedTurnDisplay: _legacyTurnDisplay,
      providerOrder: _legacyOrder,
      showUnhandledProviderEvents,
      ...incoming
    } = payload;
    const before = getAppSettings(deps.db);
    const incomingDiag =
      "showDiagnosticEvents" in incoming
        ? incoming.showDiagnosticEvents
        : undefined;
    const resolvedDiagnostic =
      incomingDiag === undefined ||
      (showUnhandledProviderEvents !== undefined &&
        incomingDiag === before.showDiagnosticEvents)
        ? showUnhandledProviderEvents
        : incomingDiag;

    const next = appSettingsSchema.parse({
      ...incoming,
      agentQuestionsEnabled:
        incoming.agentQuestionsEnabled ?? before.agentQuestionsEnabled,
      autoSaveUploadsToCloud:
        incoming.autoSaveUploadsToCloud ?? before.autoSaveUploadsToCloud,
      bugReportsEnabled: incoming.bugReportsEnabled ?? before.bugReportsEnabled,
      cloudroomInferenceEnabled:
        incoming.cloudroomInferenceEnabled ?? before.cloudroomInferenceEnabled,
      codexContextWindow:
        incoming.codexContextWindow !== undefined
          ? incoming.codexContextWindow
          : before.codexContextWindow,
      collapseFinishedTurns:
        incoming.collapseFinishedTurns ?? before.collapseFinishedTurns,
      commandGuardEnabled:
        incoming.commandGuardEnabled ?? before.commandGuardEnabled,
      customProviderOrder:
        incoming.customProviderOrder ?? before.customProviderOrder,
      firstMessageFallback:
        incoming.firstMessageFallback ?? before.firstMessageFallback,
      hiddenProviderIds: incoming.hiddenProviderIds ?? before.hiddenProviderIds,
      liteMode: incoming.liteMode ?? before.liteMode,
      macCommandReviewEnabled:
        incoming.macCommandReviewEnabled ?? before.macCommandReviewEnabled,
      neverStopAutoReturn:
        incoming.neverStopAutoReturn ?? before.neverStopAutoReturn,
      neverStopEnabled: incoming.neverStopEnabled ?? before.neverStopEnabled,
      neverStopModel: incoming.neverStopModel ?? before.neverStopModel,
      providerAutoUpdate:
        incoming.providerAutoUpdate ?? before.providerAutoUpdate,
      showDiagnosticEvents: resolvedDiagnostic,
      showThinking: incoming.showThinking ?? before.showThinking,
      stripAiCoAuthorsEnabled:
        incoming.stripAiCoAuthorsEnabled ?? before.stripAiCoAuthorsEnabled,
      systemPromptEnabled:
        incoming.systemPromptEnabled ?? before.systemPromptEnabled,
      telemetryEnabled: incoming.telemetryEnabled ?? before.telemetryEnabled,
      timeZone:
        incoming.timeZone !== undefined ? incoming.timeZone : before.timeZone,
    });

    // Remote Connect sessions may enable safety guards, never disable them (#3550).
    if (
      gate !== null &&
      ((before.commandGuardEnabled && !next.commandGuardEnabled) ||
        (before.macCommandReviewEnabled && !next.macCommandReviewEnabled))
    ) {
      throw new ApiError(
        403,
        "forbidden",
        "Turn off Command Guard or Mac command review on the computer, not remotely",
      );
    }

    if (
      next.streamerMode &&
      !getInstalledPlugin(deps.db, STREAMER_MODE_PLUGIN)?.enabled
    ) {
      await pluginService.installOfficialPlugin(STREAMER_MODE_PLUGIN);
    }
    if (next.macCommandReviewEnabled !== before.macCommandReviewEnabled) {
      await setMacCommandReview(deps, next.macCommandReviewEnabled);
    }

    if (gate !== null) {
      // Preserve safety guards turned on locally during the awaits above.
      const latest = getAppSettings(deps.db);
      next.commandGuardEnabled ||= latest.commandGuardEnabled;
      next.macCommandReviewEnabled ||= latest.macCommandReviewEnabled;
    }

    // Freezes from before the switch must not count for the other mode.
    if (next.liteMode !== before.liteMode) deps.telemetry.flushHourly();
    setAppSettings(deps.db, next);
    applyLiteMode(deps.db);
    if (next.cloudroomInferenceEnabled !== before.cloudroomInferenceEnabled) {
      if (!next.cloudroomInferenceEnabled) {
        await syncAllLocalCloudroomInferenceConfigs(null).catch(() => {});
      }
      const primaryHostId = readPrimaryHostIdFromDataDir({
        dataDir: deps.config.dataDir,
      });
      if (primaryHostId) {
        for (const providerId of CLOUDROOM_INFERENCE_PROVIDERS) {
          deps.lifecycleDedupers.providerModelCatalogs.markProviderStale(
            primaryHostId,
            providerId,
          );
        }
      }
    }
    deps.telemetry.setEnabled(next.telemetryEnabled);
    if (!next.telemetryEnabled) {
      void clearUnsentMinutes(deps).catch(() => {});
    }
    if (!next.telemetryEnabled || !before.telemetryEnabled) {
      void clearUnsentCrashes(deps.config.dataDir).catch(() => {});
    }

    deps.hub.notifySystem(["config-changed"]);

    const disabledAutoUpdate = before.providerAutoUpdate.some(
      (id) => !next.providerAutoUpdate.includes(id),
    );
    if (disabledAutoUpdate) {
      for (const hostId of deps.hub.listConnectedHostIds()) {
        deps.hub.notifyHost(hostId, ["provider-cli-status-changed"]);
      }
    }

    const newlyEnabled = next.providerAutoUpdate.filter(
      (id) => !before.providerAutoUpdate.includes(id),
    );
    if (newlyEnabled.length > 0) {
      forgetProviderChecks(deps, newlyEnabled);
      void runProviderAutoUpdates(deps);
    }

    return context.json(serializeCompatibleSettings(deps));
  });

  router.put(endpoints.keyboardSettings, (context, payload) => {
    setAppKeybindingOverrides(deps.db, payload);
    deps.hub.notifySystem(["config-changed"]);
    return context.json(getAppKeybindingOverrides(deps.db));
  });

  router.put(endpoints.experiments, (context, payload) => {
    setExperiments(deps.db, payload);
    deps.hub.notifySystem(["config-changed"]);
    return context.json(getExperiments(deps.db));
  });

  router.put(endpoints.appearance, async (context, payload) => {
    await assertThemeExists(payload.themeId);
    setStoredAppearance(deps.db, {
      faviconColor: payload.faviconColor,
      themeId: payload.themeId,
    });
    deps.hub.notifySystem(["config-changed"]);
    return context.json(
      await resolveThemePayload(payload.themeId, payload.faviconColor),
    );
  });

  router.get(endpoints.resolveTheme, async (context) => {
    const themeId = context.req.param("id");
    await assertThemeExists(themeId);
    return context.json(
      await resolveThemePayload(themeId, getStoredFaviconColor(deps.db)),
    );
  });

  router.get(endpoints.themes, async (context) =>
    context.json({
      active: await resolveThemePayload(
        getStoredThemeId(deps.db),
        getStoredFaviconColor(deps.db),
      ),
      custom: listCustomThemeNames(themesDir),
      dir: themesDir,
      plugins: pluginService.listThemes(),
    }),
  );

  router.post(endpoints.reloadConfig, async (context) => {
    try {
      await deps.roomAppManagedConfig.reload({ notify: true });
    } catch (error) {
      throw new ApiError(
        422,
        "invalid_config",
        error instanceof Error ? error.message : String(error),
      );
    }
    // Agent CLIs upgraded in a terminal: list models again and recheck versions (#5223).
    deps.lifecycleDedupers.providerModelCatalogs.relistAll();
    for (const hostId of deps.hub.listConnectedHostIds()) {
      deps.hub.notifyHost(hostId, [
        "provider-cli-status-changed",
        "provider-model-catalog-changed",
      ]);
    }
    return context.json({ ok: true });
  });

  router.get(endpoints.skillUsage, async (context, query) =>
    context.json(await readSkillUsage(deps, query)),
  );

  router.get(endpoints.usageAnalytics, async (context, query) =>
    context.json(await readUsageAnalytics(deps, query)),
  );

  router.get(endpoints.worktreeStorage, (context, query) =>
    context.json(
      worktreeDiskStatus(deps, {
        includeUsage: query?.includeUsage !== undefined,
      }),
    ),
  );

  router.get(endpoints.cliSkillsStatus, async (context, query) => {
    const hostIds =
      query.hostIds === undefined
        ? listInstallableMachineIds(deps)
        : query.hostIds.split(",").filter((id) => id.length > 0);
    return context.json(await readGlobalCliSkillStatus(deps, { hostIds }));
  });

  router.post(endpoints.installCliSkills, async (context, payload) => {
    const result = await installGlobalCliSkills(deps, {
      hostIds: payload.hostIds,
    });
    invalidateCommandCatalog();
    return context.json(result);
  });

  router.get(endpoints.version, async (context, query) =>
    context.json(
      await deps.appVersion.getSystemVersion({
        forceRefresh: query.force === "true",
      }),
    ),
  );
}
