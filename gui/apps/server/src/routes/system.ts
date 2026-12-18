import {
  machineEnvironmentView,
  replaceMachineEnvironment,
} from "../services/machines/environment-settings.js";
import { getGateAuthKind } from "../request-context.js";
import { scopeMachineSystemLookupQuery } from "../machine-access-guard.js";
import { serverAccessStatus } from "../services/machines/server-access.js";
import { readSkillUsage } from "../services/system/skill-usage.js";
import { readUsageAnalytics } from "../services/system/usage-analytics.js";
import {
  getAppSettings,
  getAppKeybindingOverrides,
  getExperiments,
  getInstalledPlugin,
  getStoredFaviconColor,
  getStoredThemeId,
  hasActiveThreadAttention,
  setAppSettings,
  setAppKeybindingOverrides,
  setExperiments,
  setStoredAppearance,
} from "@cloudroom/db";
import {
  applyAppKeybindingOverrides,
  appSettingsSchema,
  customThemeNameSchema,
  isBuiltInThemeId,
  PERSONAL_PROJECT_ID,
  resolveCodeTheme,
  type AppKeybindingOverrides,
  type AppTheme,
  type CompletedTurnDisplay,
} from "@cloudroom/domain";
import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
  type SystemEnvironmentProvider,
} from "@cloudroom/server-contract";
import type { Hono } from "hono";
import {
  hashedAssetCacheControl,
  pluginImageResponse,
} from "./plugin-image-response.js";
import { effectivePort } from "../browser-request-guard.js";
import {
  getEnvironmentProvider,
  listEnvironmentCompositions,
  listEnvironmentProviders,
} from "../services/plugins/plugin-environment-provider-registry.js";
import {
  getMachineProvider,
  listMachineProviders,
} from "../services/plugins/plugin-machine-provider-registry.js";
import type { ServerAppDeps, ServerRuntimeConfig } from "../types.js";
import { STREAMER_MODE_PLUGIN } from "../services/plugins/builtin-registry.js";
import type { PluginService } from "../services/plugins/plugin-service.js";
import { ApiError } from "../errors.js";
import { worktreeDiskStatus } from "../services/environments/worktree-storage.js";
import {
  resolveVoiceTranscriptionEnabled,
  transcribeVoiceInput,
} from "../services/ai/voice-transcription.js";
import {
  getVoiceTranscriptionJob,
  startVoiceTranscriptionJob,
} from "../services/ai/voice-transcription-jobs.js";
import {
  listInstallableProviderInfos,
  listSystemProviderInfos,
  resolveSystemExecutionOptions,
  restartSystemModelDiscovery,
} from "../services/system/execution-options.js";
import { getProviderStates } from "../services/system/provider-states.js";
import {
  forgetProviderChecks,
  runProviderAutoUpdates,
} from "../services/system/provider-auto-update.js";
import { getProviderUsageLimits } from "../services/system/usage-limits.js";
import {
  listCustomThemeNames,
  readCustomThemeCss,
  resolveAppTheme,
  resolveCustomThemeCssPath,
  resolveThemeRootPath,
} from "../services/system/custom-themes.js";
import {
  installGlobalCliSkills,
  listInstallableMachineIds,
  readGlobalCliSkillStatus,
} from "../services/skills/global-skill-install.js";
import { invalidateCommandCatalog } from "../services/skills/skill-catalog.js";
import { DEFAULT_APP_KEYBINDINGS } from "../services/system/app-keybindings.js";
import { resolvePrimaryHostId } from "../services/hosts/primary-host.js";
import {
  environmentProviderMatchesContext,
  environmentProviderAcceptsEmptyInputs,
} from "../services/environments/provider-availability.js";
import { environmentProviderMachineAvailability } from "../services/environments/provider-machine-availability.js";
import { machineProviderAcceptsEmptyInputs } from "../services/machines/provider-availability.js";
import { requirePublicProject } from "../services/lib/entity-lookup.js";
import { clearUnsentMinutes } from "../services/cloudroom/time-in-app.js";
import { clearUnsentCrashes } from "../services/cloudroom/setup-telemetry.js";
import { setMacCommandReview } from "../services/cloudroom/previews.js";

const LEADING_ENVIRONMENT_PROVIDER_IDS: readonly string[] = [
  "project-checkout",
  "git-worktree",
];

interface SystemConfigRequest {
  url: string;
  header(name: string): string | undefined;
}

function firstForwardedValue(value: string | undefined): string | undefined {
  return value?.split(",", 1)[0]?.trim() || undefined;
}

function providerLogoUrl(
  kind: "environment" | "machine",
  id: string,
  hash: string,
): string {
  return `/api/v1/system/providers/${encodeURIComponent(`${kind}:${id}`)}/logo?h=${hash}`;
}

function resolveSystemServerUrl(
  request: SystemConfigRequest,
  config: Pick<
    ServerRuntimeConfig,
    "appUrl" | "devAppPort" | "isDevelopment" | "serverPort"
  >,
): string {
  if (config.appUrl !== undefined) return config.appUrl.replace(/\/+$/u, "");

  const requestUrl = new URL(request.url);
  const forwardedHost = firstForwardedValue(request.header("x-forwarded-host"));
  if (forwardedHost === undefined) return requestUrl.origin;

  const forwardedProtocol =
    firstForwardedValue(request.header("x-forwarded-proto")) ??
    requestUrl.protocol.replace(/:$/u, "");
  const forwardedUrl = new URL(`${forwardedProtocol}://${forwardedHost}`);
  if (
    config.isDevelopment &&
    config.devAppPort !== undefined &&
    effectivePort(forwardedUrl) === config.devAppPort
  ) {
    forwardedUrl.port = String(config.serverPort);
  }
  return forwardedUrl.origin;
}

export function registerSystemRoutes(
  app: Hono,
  deps: ServerAppDeps,
  pluginService: PluginService,
): void {
  const { get, post, put } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (msg) => new ApiError(400, "invalid_request", msg),
  });
  const routes = publicApiRoutes.system;

  const themeRoot = resolveThemeRootPath(deps.config.dataDir);

  get(routes.attention, (context) =>
    context.json({ hasAttention: hasActiveThreadAttention(deps.db) }),
  );

  function readAppKeybindingOverrides(): AppKeybindingOverrides {
    try {
      return getAppKeybindingOverrides(deps.db);
    } catch (error) {
      deps.logger.error(
        { err: error },
        "Stored keyboard shortcut overrides are invalid; using defaults",
      );
      return [];
    }
  }

  async function resolveSelectedTheme(
    themeId: string,
    faviconColor: AppTheme["faviconColor"],
  ): Promise<AppTheme> {
    const pluginCss = await pluginService.readThemeCss(themeId);
    if (pluginCss !== null) {
      return {
        themeId,
        customCss: pluginCss,
        faviconColor,
        resolvedCodeTheme: resolveCodeTheme(
          pluginService.readThemeCodeTheme(themeId),
          themeId,
        ),
      };
    }
    return resolveAppTheme(themeRoot, themeId, faviconColor);
  }

  async function buildSystemConfigResponse(serverUrl: string) {
    const keybindingOverrides = readAppKeybindingOverrides();
    const primaryHostId = resolvePrimaryHostId(deps);
    const localHelperPorts = [
      ...new Set([
        deps.config.hostDaemonPort,
        ...deps.hub.listDaemonLocalApiPorts(),
      ]),
    ];
    return {
      generalSettings: compatibleGeneralSettings(),
      serverAccess: await serverAccessStatus(deps),
      keybindings: applyAppKeybindingOverrides(
        DEFAULT_APP_KEYBINDINGS,
        keybindingOverrides,
      ),
      defaultKeybindings: DEFAULT_APP_KEYBINDINGS,
      keybindingOverrides,
      experiments: getExperiments(deps.db),
      appearance: await resolveSelectedTheme(
        getStoredThemeId(deps.db),
        getStoredFaviconColor(deps.db),
      ),
      customThemes: listCustomThemeNames(themeRoot),
      pluginThemes: pluginService.listThemes(),
      featureFlags: deps.config.featureFlags,
      hostDaemonPort: deps.config.hostDaemonPort,
      localHelperPorts,
      serverUrl,
      primaryHostId,
      primaryHostPlatform:
        primaryHostId === null
          ? null
          : deps.hub.getDaemonPlatformForHost(primaryHostId),
      telemetryAllowed: deps.config.telemetryAllowed !== false,
      voiceTranscriptionEnabled: resolveVoiceTranscriptionEnabled(deps),
      aiServices: {
        inference: deps.config.inferenceModel,
        inferenceFallback: deps.config.inferenceFallbackModel,
        transcription: deps.config.transcriptionModel,
        services: deps.aiServices.list().map((service) => ({
          id: service.id,
          displayName: service.displayName,
          kinds: [...(service.kinds ?? [])],
          pluginId: service.pluginId,
        })),
      },
      dataDir: deps.config.dataDir,
    };
  }

  get(routes.config, async (context) => {
    const serverUrl = resolveSystemServerUrl(context.req, deps.config);
    return context.json(await buildSystemConfigResponse(serverUrl));
  });

  function compatibleGeneralSettings() {
    const settings = getAppSettings(deps.db);
    return {
      ...settings,
      showUnhandledProviderEvents: settings.showDiagnosticEvents,
      // Retired; older apps and CLIs still require these when they read settings.
      providerCompletedTurnDisplay: {} as Record<string, CompletedTurnDisplay>,
      providerOrder: [] as string[],
    };
  }
  get(routes.machineEnvironment, async (context) =>
    context.json(await machineEnvironmentView(deps.db, deps.config.dataDir)),
  );
  put(routes.replaceMachineEnvironment, async (context, payload) => {
    if (getGateAuthKind(context) === "machine")
      throw new ApiError(
        403,
        "forbidden",
        "Machine credentials cannot change global environment settings",
      );
    await replaceMachineEnvironment(deps.db, deps.config.dataDir, payload);
    deps.lifecycleDedupers.providerModelCatalogs.markAllStale();
    deps.hub.notifySystem(["config-changed"]);
    return context.json(
      await machineEnvironmentView(deps.db, deps.config.dataDir),
    );
  });

  put(routes.generalSettings, async (context, payload) => {
    if (getGateAuthKind(context) === "machine")
      throw new ApiError(
        403,
        "forbidden",
        "Machine credentials cannot change general settings",
      );
    const {
      showUnhandledProviderEvents,
      providerCompletedTurnDisplay: _retiredProviderCompletedTurnDisplay,
      providerOrder: _retiredProviderOrder,
      ...settings
    } = payload;
    const current = getAppSettings(deps.db);
    const diagnosticValue =
      "showDiagnosticEvents" in settings
        ? settings.showDiagnosticEvents
        : undefined;
    const updatedSettings = appSettingsSchema.parse({
      ...settings,
      collapseFinishedTurns:
        settings.collapseFinishedTurns ?? current.collapseFinishedTurns,
      telemetryEnabled: settings.telemetryEnabled ?? current.telemetryEnabled,
      commandGuardEnabled: settings.commandGuardEnabled ?? current.commandGuardEnabled,
      systemPromptEnabled: settings.systemPromptEnabled ?? current.systemPromptEnabled,
      bugReportsEnabled: settings.bugReportsEnabled ?? current.bugReportsEnabled,
      macCommandReviewEnabled: settings.macCommandReviewEnabled ?? current.macCommandReviewEnabled,
      agentQuestionsEnabled: settings.agentQuestionsEnabled ?? current.agentQuestionsEnabled,
      stripAiCoAuthorsEnabled: settings.stripAiCoAuthorsEnabled ?? current.stripAiCoAuthorsEnabled,
      tipsEnabled: settings.tipsEnabled ?? current.tipsEnabled,
      codexContextWindow:
        settings.codexContextWindow !== undefined
          ? settings.codexContextWindow
          : current.codexContextWindow,
      providerAutoUpdate: settings.providerAutoUpdate ?? current.providerAutoUpdate,
      hiddenProviderIds: settings.hiddenProviderIds ?? current.hiddenProviderIds,
      customProviderOrder: settings.customProviderOrder ?? current.customProviderOrder,
      showDiagnosticEvents:
        diagnosticValue === undefined ||
        (showUnhandledProviderEvents !== undefined &&
          diagnosticValue === current.showDiagnosticEvents)
          ? showUnhandledProviderEvents
          : diagnosticValue,
    });
    // A phone over Connect may turn these on, never off (#3550).
    if (
      getGateAuthKind(context) !== null &&
      ((current.commandGuardEnabled && !updatedSettings.commandGuardEnabled) ||
        (current.macCommandReviewEnabled && !updatedSettings.macCommandReviewEnabled))
    )
      throw new ApiError(
        403,
        "forbidden",
        "Turn off Command Guard or Mac command review on the computer, not remotely",
      );
    if (updatedSettings.streamerMode && !getInstalledPlugin(deps.db, STREAMER_MODE_PLUGIN)?.enabled) {
      await pluginService.installOfficialPlugin(STREAMER_MODE_PLUGIN);
    }
    if (updatedSettings.macCommandReviewEnabled !== current.macCommandReviewEnabled) {
      await setMacCommandReview(deps, updatedSettings.macCommandReviewEnabled);
    }
    if (getGateAuthKind(context) !== null) {
      // A desktop save may have turned them on during the await; never write off over it.
      const latest = getAppSettings(deps.db);
      updatedSettings.commandGuardEnabled ||= latest.commandGuardEnabled;
      updatedSettings.macCommandReviewEnabled ||= latest.macCommandReviewEnabled;
    }
    setAppSettings(deps.db, updatedSettings);
    deps.telemetry.setEnabled(updatedSettings.telemetryEnabled);
    if (!updatedSettings.telemetryEnabled) {
      void clearUnsentMinutes(deps).catch(() => {});
    }
    if (!updatedSettings.telemetryEnabled || !current.telemetryEnabled) {
      // Drop queued crashes recorded while telemetry was off (both when opting out and before turning back on).
      void clearUnsentCrashes(deps.config.dataDir).catch(() => {});
    }
    deps.hub.notifySystem(["config-changed"]);
    if (current.providerAutoUpdate.some((id) => !updatedSettings.providerAutoUpdate.includes(id))) {
      for (const hostId of deps.hub.listConnectedHostIds()) {
        deps.hub.notifyHost(hostId, ["provider-cli-status-changed"]);
      }
    }
    const enabled = updatedSettings.providerAutoUpdate.filter(
      (provider) => !current.providerAutoUpdate.includes(provider),
    );
    if (enabled.length) {
      forgetProviderChecks(deps, enabled);
      void runProviderAutoUpdates(deps);
    }
    return context.json(compatibleGeneralSettings());
  });

  put(routes.keyboardSettings, (context, payload) => {
    setAppKeybindingOverrides(deps.db, payload);
    deps.hub.notifySystem(["config-changed"]);
    return context.json(getAppKeybindingOverrides(deps.db));
  });

  put(routes.experiments, (context, payload) => {
    setExperiments(deps.db, payload);
    deps.hub.notifySystem(["config-changed"]);
    return context.json(getExperiments(deps.db));
  });

  async function requireKnownTheme(themeId: string): Promise<void> {
    if (isBuiltInThemeId(themeId)) return;
    if ((await pluginService.readThemeCss(themeId)) !== null) return;
    if (!customThemeNameSchema.safeParse(themeId).success) {
      throw new ApiError(
        400,
        "invalid_request",
        `Invalid theme id '${themeId}'.`,
      );
    }
    if (readCustomThemeCss(themeRoot, themeId) === null) {
      throw new ApiError(
        404,
        "theme_not_found",
        `Custom theme '${themeId}' not found. Create ${resolveCustomThemeCssPath(themeRoot, themeId)} first.`,
      );
    }
  }

  put(routes.appearance, async (context, payload) => {
    const { themeId, faviconColor } = payload;
    await requireKnownTheme(themeId);
    setStoredAppearance(deps.db, { themeId, faviconColor });
    deps.hub.notifySystem(["config-changed"]);
    return context.json(await resolveSelectedTheme(themeId, faviconColor));
  });

  get(routes.resolveTheme, async (context) => {
    const themeId = context.req.param("id");
    await requireKnownTheme(themeId);
    return context.json(
      await resolveSelectedTheme(themeId, getStoredFaviconColor(deps.db)),
    );
  });

  get(routes.themes, async (context) =>
    context.json({
      dir: themeRoot,
      custom: listCustomThemeNames(themeRoot),
      plugins: pluginService.listThemes(),
      active: await resolveSelectedTheme(
        getStoredThemeId(deps.db),
        getStoredFaviconColor(deps.db),
      ),
    }),
  );

  post(routes.reloadConfig, async (context) => {
    try {
      await deps.roomAppManagedConfig.reload({ notify: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ApiError(422, "invalid_config", message);
    }
    return context.json({ ok: true });
  });

  get(routes.skillUsage, async (context, query) =>
    context.json(await readSkillUsage(deps, query)),
  );
  get(routes.usageAnalytics, async (context, query) =>
    context.json(await readUsageAnalytics(deps, query)),
  );
  get(routes.worktreeStorage, (context, query) =>
    context.json(
      worktreeDiskStatus(deps, {
        includeUsage: query?.includeUsage !== undefined,
      }),
    ),
  );
  get(routes.cliSkillsStatus, async (context, query) =>
    context.json(
      await readGlobalCliSkillStatus(deps, {
        hostIds:
          query.hostIds === undefined
            ? listInstallableMachineIds(deps)
            : query.hostIds.split(",").filter((hostId) => hostId.length > 0),
      }),
    ),
  );

  post(routes.installCliSkills, async (context, body) => {
    const result = await installGlobalCliSkills(deps, { hostIds: body.hostIds });
    invalidateCommandCatalog();
    return context.json(result);
  });

  get(routes.environmentProviders, async (context, query) => {
    const project =
      query.projectId === undefined
        ? null
        : requirePublicProject(deps.db, query.projectId);
    return context.json({
      providers: (
        await Promise.all(
          listEnvironmentProviders()
            .filter(
              (record) =>
                project === null ||
                record.provider.requires.projectless ===
                  (project.id === PERSONAL_PROJECT_ID),
            )
            .sort((left, right) => {
              const leftIndex = LEADING_ENVIRONMENT_PROVIDER_IDS.indexOf(
                left.provider.id,
              );
              const rightIndex = LEADING_ENVIRONMENT_PROVIDER_IDS.indexOf(
                right.provider.id,
              );
              if (leftIndex !== -1 || rightIndex !== -1) {
                if (leftIndex === -1) return 1;
                if (rightIndex === -1) return -1;
                return leftIndex - rightIndex;
              }
              return (
                left.provider.displayName.localeCompare(
                  right.provider.displayName,
                ) || left.provider.id.localeCompare(right.provider.id)
              );
            })
            .map(async (record): Promise<SystemEnvironmentProvider | null> => {
              if (
                query.projectId !== undefined &&
                !environmentProviderMatchesContext(deps, record, {
                  projectId: query.projectId,
                  ...(query.hostId === undefined
                    ? {}
                    : { hostId: query.hostId }),
                })
              ) {
                return null;
              }
              const machineAvailability =
                query.projectId === undefined
                  ? {}
                  : environmentProviderMachineAvailability(deps, record, {
                      projectId: query.projectId,
                      ...(query.hostId === undefined
                        ? {}
                        : { hostId: query.hostId }),
                    });
              return {
                machineProviderId: null,
                id: record.provider.id,
                displayName: record.provider.displayName,
                description: record.provider.description,
                icon: record.provider.icon,
                logoUrl:
                  record.icon === undefined
                    ? null
                    : providerLogoUrl(
                        "environment",
                        record.provider.id,
                        record.icon.hash,
                      ),
                pluginId: record.pluginId,
                requires: record.provider.requires,
                inputs: record.provider.inputsJsonSchema,
                acceptsEmptyInputs:
                  await environmentProviderAcceptsEmptyInputs(record),
                availability:
                  query.hostId === undefined
                    ? null
                    : (machineAvailability[query.hostId] ?? null),
                machineAvailability,
              };
            }),
        )
      )
        .filter((provider) => provider !== null)
        .concat(
          query.hostId !== undefined
            ? []
            : (
                await Promise.all(
                  listEnvironmentCompositions().map(
                    async ({ pluginId, composition, icon }) => {
                      const record = getEnvironmentProvider(
                        composition.environmentProviderId,
                      );
                      const machine = getMachineProvider(
                        composition.machineProviderId,
                      );
                      if (!record || !machine) return null;
                      if (
                        project !== null &&
                        (record.provider.requires.projectCheckout ||
                          record.provider.requires.gitRemote) &&
                        project.gitRemoteUrl === null
                      )
                        return null;
                      if (
                        project !== null &&
                        record.provider.requires.projectless !==
                          (project.id === PERSONAL_PROJECT_ID)
                      )
                        return null;
                      return {
                        id: composition.id,
                        displayName: composition.displayName,
                        description: composition.description,
                        icon: composition.icon ?? "FolderUnknown",
                        logoUrl:
                          icon === undefined
                            ? null
                            : providerLogoUrl(
                                "environment",
                                composition.id,
                                icon.hash,
                              ),
                        pluginId,
                        machineProviderId: composition.machineProviderId,
                        environmentProviderId:
                          composition.environmentProviderId,
                        requires: record.provider.requires,
                        inputs: record.provider.inputsJsonSchema,
                        acceptsEmptyInputs:
                          await environmentProviderAcceptsEmptyInputs(record),
                        machineInputs: machine.provider.inputsJsonSchema,
                        machineAcceptsEmptyInputs:
                          await machineProviderAcceptsEmptyInputs(machine),
                        machineProviderPluginId: machine.pluginId,
                        availability: null,
                        machineAvailability: {},
                      };
                    },
                  ),
                )
              ).filter((provider) => provider !== null),
        ),
    });
  });

  get(routes.machineProviders, async (context) => {
    return context.json({
      providers: await Promise.all(
        listMachineProviders().map(async (record) => ({
          id: record.provider.id,
          displayName: record.provider.displayName,
          description: record.provider.description,
          icon: record.provider.icon,
          logoUrl:
            record.icon === undefined
              ? null
              : providerLogoUrl(
                  "machine",
                  record.provider.id,
                  record.icon.hash,
                ),
          pluginId: record.pluginId,
          inputs: record.provider.inputsJsonSchema,
          acceptsEmptyInputs: await machineProviderAcceptsEmptyInputs(record),
          supportsSuspend: record.provider.suspend !== null,
        })),
      ),
    });
  });

  get(routes.providers, async (context, query) =>
    context.json(
      await listSystemProviderInfos(
        deps,
        scopeMachineSystemLookupQuery(deps, context, query),
      ),
    ),
  );

  get(routes.installableProviders, async (context, query) =>
    context.json(await listInstallableProviderInfos(deps, query)),
  );

  get(routes.providerLogo, async (context) => {
    const providerId = context.req.param("id");
    const lookup = () =>
      providerId.startsWith("environment:")
        ? (getEnvironmentProvider(providerId.slice("environment:".length)) ??
          listEnvironmentCompositions().find(
            (record) =>
              record.composition.id === providerId.slice("environment:".length),
          ))
        : providerId.startsWith("machine:")
          ? getMachineProvider(providerId.slice("machine:".length))
          : deps.providerRegistry.get(providerId);
    let registration = lookup();
    if (registration == null) {
      if (
        providerId.startsWith("environment:") ||
        providerId.startsWith("machine:")
      ) {
        await deps.providerRegistry.whenRegistrationsSettled();
      } else {
        await deps.providerRegistry.whenProviderRegistered(providerId);
      }
      registration = lookup();
    }
    if (registration?.icon !== undefined) {
      return pluginImageResponse(
        context,
        registration.icon,
        hashedAssetCacheControl(context.req.query("h"), registration.icon.hash),
      );
    }
    throw new ApiError(
      404,
      "provider_logo_not_found",
      `Provider '${providerId}' has no logo.`,
    );
  });

  get(routes.providerStates, async (context, query) =>
    context.json(await getProviderStates(deps, query)),
  );

  get(routes.usageLimits, async (context, query) =>
    context.json(await getProviderUsageLimits(deps, query, pluginService)),
  );

  get(routes.executionOptions, async (context, query) =>
    context.json(
      await resolveSystemExecutionOptions(
        deps,
        scopeMachineSystemLookupQuery(deps, context, query),
        { omitProviderLoginEnv: getGateAuthKind(context) === "machine" },
      ),
    ),
  );

  post(routes.restartModelDiscovery, async (context, body) =>
    context.json(await restartSystemModelDiscovery(deps, body)),
  );

  async function readVoiceForm(context: {
    req: { formData(): Promise<FormData> };
  }): Promise<{ file: File; prompt?: string; clientId?: string }> {
    const formData = await context.req.formData();
    const file = formData.get("file");
    if (!(file instanceof File)) {
      throw new ApiError(400, "invalid_request", "Audio file is required");
    }
    const rawPrompt = formData.get("prompt");
    const rawClientId = formData.get("clientId");
    return {
      file,
      prompt: typeof rawPrompt === "string" ? rawPrompt : undefined,
      clientId: typeof rawClientId === "string" ? rawClientId : undefined,
    };
  }

  post(routes.voiceTranscription, async (context) => {
    const form = await readVoiceForm(context);
    return context.json(
      await transcribeVoiceInput(deps, {
        ...form,
        relayed: getGateAuthKind(context) !== null,
      }),
    );
  });

  post(routes.startVoiceTranscriptionJob, async (context) => {
    const form = await readVoiceForm(context);
    return context.json(startVoiceTranscriptionJob(deps, form), 202);
  });

  get(routes.voiceTranscriptionJob, (context) =>
    context.json(getVoiceTranscriptionJob(deps, context.req.param("id"))),
  );

  get(routes.version, async (context, query) =>
    context.json(
      await deps.appVersion.getSystemVersion({
        forceRefresh: query.force === "true",
      }),
    ),
  );
}
