import type {
  SystemExecutionOptionsModelLoadErrorCode,
  SystemExecutionOptionsModelLoadError,
  SystemExecutionOptionsQuery,
  SystemExecutionOptionsResponse,
  SystemInstallableProvidersQuery,
  SystemRestartModelDiscoveryRequest,
  SystemProvidersQuery,
} from "@cloudroom/server-contract";
import { type CustomProviderModel } from "@cloudroom/config/app-managed-config";
import {
  MODEL_LEVELS,
  newestModel,
  reasoningEffortsForLevels,
  type AvailableModel,
  type ProviderInfo,
} from "@cloudroom/domain";
import { getAppSettings, getProjectSourceByHost } from "@cloudroom/db";
import type { LoggedWorkSessionDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import {
  callHostRetryableOnlineRpc,
  hostUnavailableReason,
} from "../hosts/online-rpc.js";
import { isPublicModel } from "./telemetry.js";
import { getHostPermissionCeiling } from "../hosts/permission-ceiling.js";
import {
  requireConnectedHostSession,
  requireEnvironment,
} from "../lib/entity-lookup.js";
import { expectedFallbackErrorLogFields } from "../lib/error-log-fields.js";
import { isSuspendedHostUnavailableError } from "../lib/lifecycle-api-errors.js";
import {
  createProviderListingBudget,
  type ProviderListingBudget,
} from "../providers/native-roots.js";
import {
  toProviderModelCatalogFailureCode,
  type ProviderModelCatalogAccess,
} from "../providers/provider-model-catalog-store.js";
import type {
  ProviderHealthCacheKey,
  ProviderRegistryService,
} from "../providers/provider-registry.js";
import { getSupportedReasoningLevelsForProvider } from "../threads/thread-reasoning-policy.js";
import { resolveSystemLookupHostId } from "./host-lookup.js";
import { resolveBridgeLaunchForProviderId } from "./provider-bridge-launch.js";
import { isCloudroomLowMemoryMode } from "./low-memory-mode.js";
import { mapProviderMaintenanceRequests } from "./provider-maintenance-concurrency.js";

type SystemExecutionOptionsRequest = SystemExecutionOptionsQuery;

interface BuildModelLoadErrorArgs {
  error: ApiError;
  provider: ProviderInfo;
}

interface ResolveSystemProviderModelsArgs {
  cwd?: string;
  hostId: string;
  providerId: string;
  /** A listing older than a minute that lacks it is refreshed first, as PATCH's check does. */
  requiredModel?: string;
}

type ModelListResult = Pick<
  SystemExecutionOptionsResponse,
  "modelLoadError" | "models" | "selectedOnlyModels"
>;

function unavailableProviderModelResult(providerId: string): ModelListResult {
  return {
    models: [],
    selectedOnlyModels: [],
    modelLoadError: { providerId, code: "provider_unavailable" },
  };
}

interface AppendCustomModelsArgs {
  customModels: CustomProviderModel[];
  models: AvailableModel[];
  providerId: string;
  selectedOnlyModels: AvailableModel[];
}

type AppendCustomModelsResult = Pick<
  SystemExecutionOptionsResponse,
  "models" | "selectedOnlyModels"
>;

type ProviderCapabilityFilter =
  | NonNullable<SystemProvidersQuery["capability"]>
  | "installation";
type ListSystemProviderInfosRequest = Omit<
  SystemProvidersQuery,
  "capability"
> & {
  capability?: ProviderCapabilityFilter;
};

interface ResolveSystemProviderInfosPlanResult {
  hostId: string | null;
  hostLookupError: ApiError | null;
  providersPromise: Promise<ProviderInfo[]>;
}

function providerMatchesCapability(
  provider: ProviderInfo,
  capability: ProviderCapabilityFilter | undefined,
): boolean {
  switch (capability) {
    case "installation":
      return provider.maintenance.installation;
    case "usage":
      return provider.maintenance.usage;
    case undefined:
      return true;
  }
}

function listConfiguredSystemProviderInfos(
  deps: Pick<LoggedWorkSessionDeps, "providerRegistry">,
  capability?: ProviderCapabilityFilter,
): ProviderInfo[] {
  return deps.providerRegistry
    .list()
    .filter(
      (entry) =>
        entry.visibility === "always" &&
        providerMatchesCapability(entry.info, capability),
    )
    .map((entry) => entry.info);
}

function includeRequestedRegisteredProvider(
  deps: Pick<LoggedWorkSessionDeps, "providerRegistry">,
  providers: ProviderInfo[],
  providerId: string | undefined,
): ProviderInfo[] {
  if (
    providerId === undefined ||
    providers.some((provider) => provider.id === providerId)
  ) {
    return providers;
  }
  const registration = deps.providerRegistry.get(providerId);
  return registration === null ? providers : [...providers, registration.info];
}

function canOmitProviderDiscoveryForError(error: unknown): error is ApiError {
  return (
    error instanceof ApiError && (error.status === 502 || error.status === 504)
  );
}

async function listInstalledPluginProviderInfos(
  deps: LoggedWorkSessionDeps,
  hostId: string,
  capability?: ProviderCapabilityFilter,
): Promise<ProviderInfo[]> {
  const registrations = deps.providerRegistry
    .list()
    .filter(
      (registration) =>
        registration.visibility === "installed" &&
        providerMatchesCapability(registration.info, capability),
    );
  // Low-memory npx mode lists plugin providers without a cold health fan-out.
  // A provider selected later is still probed by its own request.
  if (isCloudroomLowMemoryMode()) {
    const states = await Promise.all(
      registrations.map(async (registration) => ({
        registration,
        installed: await deps.providerRegistry.lookupInstalled({
          hostId,
          providerId: registration.info.id,
        }),
      })),
    );
    return states
      .filter((state) => state.installed !== false)
      .map((state) => state.registration.info);
  }
  const budget = createProviderListingBudget();
  const results = await mapProviderMaintenanceRequests(
    registrations,
    async (registration) => {
      const bridgeLaunch = resolveBridgeLaunchForProviderId(
        deps,
        registration.info.id,
      );
      if (bridgeLaunch === null) return null;
      const cacheKey: ProviderHealthCacheKey = {
        hostId,
        providerId: registration.info.id,
      };
      const probe = async (probeBudget: ProviderListingBudget) => {
        const result = await callHostRetryableOnlineRpc(deps, {
          hostId,
          timeoutMs: probeBudget.remainingMs(),
          command: {
            type: "provider.health",
            providerId: registration.info.id,
            bridgeLaunch,
          },
        });
        return result.supported && result.health.status !== "not_installed";
      };
      const cached = deps.providerRegistry.lookupInstalled(cacheKey);
      try {
        const installed = cached ?? probe(budget);
        if (cached === undefined) {
          deps.providerRegistry.rememberInstalled(cacheKey, installed);
        } else {
          void deps.providerRegistry.revalidateInstalled(cacheKey, () =>
            probe(createProviderListingBudget()),
          );
        }
        return (await installed) ? registration.info : null;
      } catch (error) {
        deps.providerRegistry.forgetInstalledKey(cacheKey);
        if (!canOmitProviderDiscoveryForError(error)) {
          throw error;
        }
        if (!isSuspendedHostUnavailableError(error)) {
          deps.logger.warn(
            {
              ...expectedFallbackErrorLogFields(error),
              hostId,
              providerId: registration.info.id,
            },
            "Failed to resolve installed-only provider status",
          );
        }
        return null;
      }
    },
  );
  return results.filter(
    (provider): provider is ProviderInfo => provider !== null,
  );
}

export async function listSystemProviderInfosForHost(
  deps: LoggedWorkSessionDeps,
  hostId: string,
  capability?: ProviderCapabilityFilter,
): Promise<ProviderInfo[]> {
  const configured = listConfiguredSystemProviderInfos(deps, capability);
  const installed = await listInstalledPluginProviderInfos(
    deps,
    hostId,
    capability,
  );
  const visibleIds = new Set([
    ...configured.map((provider) => provider.id),
    ...installed.map((provider) => provider.id),
  ]);
  return deps.providerRegistry
    .list()
    .filter((registration) => visibleIds.has(registration.info.id))
    .map((registration) => registration.info);
}

/** Validation for one named provider only needs its host and registry info, not every installed plugin's health probe. */
function resolveSingleProviderValidationPlan(
  deps: LoggedWorkSessionDeps,
  query: ListSystemProviderInfosRequest,
): ResolveSystemProviderInfosPlanResult {
  try {
    const hostId = resolveSystemLookupHostId(deps, query);
    requireConnectedHostSession(deps, hostId);
    return {
      hostId,
      hostLookupError: null,
      providersPromise: Promise.resolve(
        includeRequestedRegisteredProvider(deps, [], query.providerId),
      ),
    };
  } catch (error) {
    if (!canOmitProviderDiscoveryForError(error)) {
      throw error;
    }
    if (!isSuspendedHostUnavailableError(error)) {
      deps.logger.warn(
        expectedFallbackErrorLogFields(error),
        "Failed to resolve host for provider discovery",
      );
    }
    return {
      hostId: null,
      hostLookupError: error,
      providersPromise: Promise.resolve(
        includeRequestedRegisteredProvider(deps, [], query.providerId),
      ),
    };
  }
}

function resolveSystemProviderInfosPlan(
  deps: LoggedWorkSessionDeps,
  query: ListSystemProviderInfosRequest = {},
): ResolveSystemProviderInfosPlanResult {
  try {
    const hostId = resolveSystemLookupHostId(deps, query);
    requireConnectedHostSession(deps, hostId);
    return {
      hostId,
      hostLookupError: null,
      providersPromise: listSystemProviderInfosForHost(
        deps,
        hostId,
        query.capability,
      ),
    };
  } catch (error) {
    if (!canOmitProviderDiscoveryForError(error)) {
      throw error;
    }
    if (!isSuspendedHostUnavailableError(error)) {
      deps.logger.warn(
        expectedFallbackErrorLogFields(error),
        "Failed to resolve host for provider discovery",
      );
    }
    return {
      hostId: null,
      hostLookupError: error,
      providersPromise: Promise.resolve(
        listConfiguredSystemProviderInfos(deps, query.capability),
      ),
    };
  }
}

export async function listSystemProviderInfos(
  deps: LoggedWorkSessionDeps,
  query: ListSystemProviderInfosRequest = {},
): Promise<ProviderInfo[]> {
  // One provider's name and icon: no install check, no settings read.
  if (query.providerId !== undefined) {
    await deps.providerRegistry.whenProviderRegistered(query.providerId);
    const one = deps.providerRegistry.get(query.providerId)?.info;
    return one ? [one] : [];
  }
  await deps.providerRegistry.whenRegistrationsSettled();
  return await resolveSystemProviderInfosPlan(deps, query).providersPromise;
}

export async function listInstallableProviderInfos(
  deps: LoggedWorkSessionDeps,
  query: SystemInstallableProvidersQuery = {},
): Promise<ProviderInfo[]> {
  await deps.providerRegistry.whenRegistrationsSettled();
  const plan = resolveSystemProviderInfosPlan(deps, query);
  if (plan.hostId === null) return [];
  const visibleIds = new Set(
    (await plan.providersPromise).map((provider) => provider.id),
  );
  return deps.providerRegistry
    .list()
    .filter(
      (registration) =>
        registration.visibility === "installed" &&
        registration.info.maintenance.installation &&
        !visibleIds.has(registration.info.id),
    )
    .map((registration) => registration.info);
}

export async function resolveSystemProviderModels(
  deps: LoggedWorkSessionDeps,
  args: ResolveSystemProviderModelsArgs,
): Promise<ModelListResult> {
  await deps.providerRegistry.whenProviderRegistered(args.providerId);
  const provider = includeRequestedRegisteredProvider(
    deps,
    listConfiguredSystemProviderInfos(deps),
    args.providerId,
  ).find((entry) => entry.id === args.providerId);
  if (provider === undefined) {
    throw new ApiError(
      400,
      "invalid_request",
      `Unsupported provider ${args.providerId}`,
    );
  }

  const result = await loadSystemProviderModels(deps, {
    cwd: args.cwd ?? null,
    hostId: args.hostId,
    provider,
    access: {
      kind: "validation",
      requiredModel: args.requiredModel ?? null,
      ...(args.requiredModel ? { failOnUnverifiedRefresh: true } : {}),
    },
  });
  // No built-in fallback (Codex): a failed or slow listing reuses what this host listed last,
  // even before an app update changed the catalog's fingerprint (#1399).
  const code = result.modelLoadError?.code;
  const { models, selectedOnlyModels } = appendCustomModels(
    deps.providerRegistry,
    {
      customModels: deps.config.customModels,
      models:
        result.models.length === 0 && (code === "timeout" || code === "failed")
          ? deps.lifecycleDedupers.providerModelCatalogs.lastListedModels(
              deps,
              { cwd: args.cwd ?? null, hostId: args.hostId, provider },
            )
          : result.models,
      providerId: provider.id,
      selectedOnlyModels: result.selectedOnlyModels,
    },
  );
  return {
    models,
    selectedOnlyModels,
    modelLoadError: result.modelLoadError,
  };
}

/** Streamer mode shows only models the public knows, so never an early-access one: its Claude family must be known,
 *  and no newer than the newest Cloudroom knows. */
function isShownWhileStreaming({ model }: AvailableModel): boolean {
  if (!model.startsWith("claude-")) return isPublicModel(model);
  const id = model.replace(/\[1m\]$/u, "");
  return MODEL_LEVELS.some(
    ({ claude, claudeModel }) =>
      newestModel([id], claude) !== null &&
      newestModel([claudeModel, id], claude) === claudeModel,
  );
}

function buildCustomModel(
  registry: ProviderRegistryService,
  customModel: CustomProviderModel,
): AvailableModel {
  return {
    id: customModel.model,
    model: customModel.model,
    displayName: customModel.displayName ?? customModel.model,
    description: "Custom model from config.json",
    supportedReasoningEfforts: reasoningEffortsForLevels(
      getSupportedReasoningLevelsForProvider(registry, customModel.providerId),
    ),
    defaultReasoningEffort: "medium",
    isDefault: false,
  };
}

export function appendCustomModels(
  registry: ProviderRegistryService,
  {
    customModels,
    models,
    providerId,
    selectedOnlyModels,
  }: AppendCustomModelsArgs,
): AppendCustomModelsResult {
  const providerCustomModels = customModels.filter(
    (customModel) => customModel.providerId === providerId,
  );
  if (providerCustomModels.length === 0) {
    return { models, selectedOnlyModels };
  }

  const seenModelIds = new Set(models.map((model) => model.model));
  const promotedModelIds = new Set<string>();
  const appendedModels: AvailableModel[] = [];

  for (const customModel of providerCustomModels) {
    if (seenModelIds.has(customModel.model)) {
      continue;
    }
    seenModelIds.add(customModel.model);
    const selectedOnlyMatch = selectedOnlyModels.find(
      (model) => model.model === customModel.model,
    );
    if (selectedOnlyMatch !== undefined) {
      promotedModelIds.add(selectedOnlyMatch.model);
      appendedModels.push(selectedOnlyMatch);
      continue;
    }
    appendedModels.push(buildCustomModel(registry, customModel));
  }

  return {
    models: [...models, ...appendedModels],
    selectedOnlyModels:
      promotedModelIds.size === 0
        ? selectedOnlyModels
        : selectedOnlyModels.filter(
            (model) => !promotedModelIds.has(model.model),
          ),
  };
}

export function resolveSystemExecutionOptions(
  deps: LoggedWorkSessionDeps,
  query: SystemExecutionOptionsRequest,
): Promise<SystemExecutionOptionsResponse> {
  return resolveExecutionOptions(deps, query, { kind: "picker" });
}

export async function restartSystemModelDiscovery(
  deps: LoggedWorkSessionDeps,
  query: SystemRestartModelDiscoveryRequest,
): Promise<SystemExecutionOptionsResponse> {
  await deps.providerRegistry.whenProviderRegistered(query.providerId);
  if (!deps.providerRegistry.get(query.providerId)?.modelDiscoveryRestart) {
    throw new ApiError(
      400,
      "invalid_request",
      "This provider does not support restarting model discovery.",
    );
  }
  const hostId = resolveSystemLookupHostId(deps, query);
  requireConnectedHostSession(deps, hostId);
  return resolveExecutionOptions(deps, query, { kind: "restart" });
}

export function resolveSystemExecutionOptionsForValidation(
  deps: LoggedWorkSessionDeps,
  query: SystemExecutionOptionsRequest,
  requiredModel: string | null,
): Promise<SystemExecutionOptionsResponse> {
  return resolveExecutionOptions(deps, query, {
    kind: "validation",
    requiredModel,
  });
}

async function resolveExecutionOptions(
  deps: LoggedWorkSessionDeps,
  query: SystemExecutionOptionsRequest,
  access: ProviderModelCatalogAccess,
): Promise<SystemExecutionOptionsResponse> {
  // Streamer mode hides models from lists people see. A check must still accept them.
  const streaming =
    access.kind !== "validation" && getAppSettings(deps.db).streamerMode;
  if (query.providerId === undefined) {
    await deps.providerRegistry.whenRegistrationsSettled();
  } else {
    await deps.providerRegistry.whenProviderRegistered(query.providerId);
  }
  const environmentCwd =
    query.environmentId === undefined
      ? undefined
      : (requireEnvironment(deps.db, query.environmentId).path ?? undefined);
  const skipInstalledProviderProbes =
    access.kind === "validation" && query.providerId !== undefined;
  const { hostId, hostLookupError, providersPromise } =
    skipInstalledProviderProbes
      ? resolveSingleProviderValidationPlan(deps, query)
      : resolveSystemProviderInfosPlan(deps, query);
  // A project's new thread lists where thread create checks its model (#1236).
  const cwd =
    environmentCwd ??
    (query.projectId === undefined || hostId === null
      ? undefined
      : projectCheckoutPathOnHost(deps, query.projectId, hostId));
  // Validation tells an offline host apart from a failed discovery (#1291).
  if (access.kind === "validation" && hostLookupError !== null) {
    throw hostLookupError;
  }
  const configuredRequestedProvider = query.providerId
    ? includeRequestedRegisteredProvider(
        deps,
        listConfiguredSystemProviderInfos(deps),
        query.providerId,
      ).find((provider) => provider.id === query.providerId)
    : undefined;
  const earlyModelResultPromise =
    hostId !== null && configuredRequestedProvider
      ? loadSystemProviderModels(deps, {
          cwd: cwd ?? null,
          hostId,
          provider: configuredRequestedProvider,
          access,
        })
      : null;
  let providers: ProviderInfo[];
  try {
    providers = await providersPromise;
  } catch (error) {
    await earlyModelResultPromise?.catch(() => undefined);
    throw error;
  }
  if (access.kind === "picker") {
    const hidden = getAppSettings(deps.db).hiddenProviderIds;
    providers = providers.filter((provider) => !hidden.includes(provider.id));
  }
  providers = includeRequestedRegisteredProvider(
    deps,
    providers,
    query.providerId,
  );
  const requestedProvider = query.providerId
    ? providers.find((provider) => provider.id === query.providerId)
    : undefined;
  const modelsProvider =
    earlyModelResultPromise !== null
      ? configuredRequestedProvider
      : // Match the composer's default: Uncensored is never picked without its gate.
        (requestedProvider ?? defaultModelsProvider(providers));

  const permissionCeiling = getHostPermissionCeiling(deps, hostId);

  if (!modelsProvider) {
    return {
      providers,
      permissionCeiling,
      models: [],
      selectedOnlyModels: [],
      modelLoadError: null,
    };
  }

  if (!modelsProvider.available) {
    return {
      providers,
      permissionCeiling,
      ...unavailableProviderModelResult(modelsProvider.id),
    };
  }

  if (hostId === null) {
    const { models, selectedOnlyModels } = appendCustomModels(
      deps.providerRegistry,
      {
        customModels: streaming ? [] : deps.config.customModels,
        models: [],
        providerId: modelsProvider.id,
        selectedOnlyModels: [],
      },
    );
    return {
      providers,
      permissionCeiling,
      models,
      selectedOnlyModels,
      modelLoadError:
        hostLookupError === null
          ? null
          : buildModelLoadError({
              error: hostLookupError,
              provider: modelsProvider,
            }),
    };
  }

  const modelResult =
    earlyModelResultPromise !== null
      ? await earlyModelResultPromise
      : await loadSystemProviderModels(deps, {
          cwd: cwd ?? null,
          hostId,
          provider: modelsProvider,
          access,
        });

  // A host that dropped mid-listing is offline, not a failed or slow discovery (#1291).
  if (
    access.kind === "validation" &&
    (modelResult.modelLoadError?.code === "failed" ||
      modelResult.modelLoadError?.code === "timeout")
  ) {
    requireConnectedHostSession(deps, hostId);
  }

  const { models, selectedOnlyModels } = appendCustomModels(
    deps.providerRegistry,
    {
      customModels: streaming ? [] : deps.config.customModels,
      models: modelResult.models,
      providerId: modelsProvider.id,
      selectedOnlyModels: modelResult.selectedOnlyModels,
    },
  );

  return {
    providers,
    permissionCeiling,
    models: streaming ? models.filter(isShownWhileStreaming) : models,
    selectedOnlyModels: streaming
      ? selectedOnlyModels.filter(isShownWhileStreaming)
      : selectedOnlyModels,
    modelLoadError: modelResult.modelLoadError,
  };
}

/** The project's checkout on the host: a new thread there starts in it, or in a worktree of it. */
export function projectCheckoutPathOnHost(
  deps: Pick<LoggedWorkSessionDeps, "db">,
  projectId: string,
  hostId: string,
): string | undefined {
  const source = getProjectSourceByHost(deps.db, projectId, hostId);
  return source?.type === "local_path" ? source.path : undefined;
}

async function loadSystemProviderModels(
  deps: LoggedWorkSessionDeps,
  args: {
    cwd: string | null;
    hostId: string;
    provider: ProviderInfo;
    access: ProviderModelCatalogAccess;
  },
): Promise<ModelListResult> {
  if (!args.provider.available) {
    return unavailableProviderModelResult(args.provider.id);
  }
  const result = await deps.lifecycleDedupers.providerModelCatalogs.read(
    deps,
    args,
  );
  if (result.kind === "catalog") {
    return {
      models: result.models,
      selectedOnlyModels: result.selectedOnlyModels,
      modelLoadError: null,
    };
  }
  return {
    models: listFallbackModelsForLoadError(deps, {
      code: result.code,
      providerId: args.provider.id,
    }),
    selectedOnlyModels: [],
    modelLoadError: {
      providerId: args.provider.id,
      code: result.code,
      ...((result.code === "timeout" || result.code === "failed") &&
      result.hostUnavailable === undefined &&
      deps.providerRegistry.get(args.provider.id)?.modelDiscoveryRestart
        ? { canRestart: true }
        : {}),
      ...(result.updateHint === undefined
        ? {}
        : { updateHint: result.updateHint }),
      ...(result.detail === undefined ? {} : { detail: result.detail }),
      ...(result.hostUnavailable === undefined
        ? {}
        : { hostUnavailable: result.hostUnavailable }),
    },
  };
}

function listFallbackModelsForLoadError(
  deps: Pick<LoggedWorkSessionDeps, "providerRegistry">,
  {
    code,
    providerId,
  }: {
    code: SystemExecutionOptionsModelLoadErrorCode;
    providerId: string;
  },
): AvailableModel[] {
  if (code !== "timeout" && code !== "failed") {
    return [];
  }
  const fallback = deps.providerRegistry.get(providerId)?.fallbackModels ?? [];
  return fallback.map((model) => ({
    ...model,
    supportedReasoningEfforts: model.supportedReasoningEfforts.map(
      (effort) => ({ ...effort }),
    ),
  }));
}

/** A provider CLI that is missing (#907) or signed out (#1160) on the host; retrying can't fix it. */
export function providerSetupError(
  deps: Pick<LoggedWorkSessionDeps, "providerRegistry">,
  error: SystemExecutionOptionsModelLoadError,
): ApiError | null {
  const info = deps.providerRegistry.get(error.providerId)?.info;
  const name = info?.displayName ?? error.providerId;
  const options = { details: error, retryable: false };
  if (error.code === "missing_executable") {
    const installUrl = info?.strings?.installUrl;
    return new ApiError(
      409,
      "provider_cli_missing",
      `${name} can't start on this host: its CLI, or a file it needs, is missing. Reinstall ${name}${installUrl ? ` (${installUrl})` : ""}, then try again.`,
      options,
    );
  }
  if (error.code === "auth_required") {
    return new ApiError(
      409,
      "provider_auth_required",
      `${name} is not signed in on this host. ${info?.strings?.signInHint ?? `Sign in to ${name} on the machine.`} Then try again.`,
      options,
    );
  }
  return null;
}

function buildModelLoadError({
  error,
  provider,
}: BuildModelLoadErrorArgs): SystemExecutionOptionsModelLoadError {
  // An offline or suspended machine says so, not that its CLI failed (#3519).
  const hostUnavailable = hostUnavailableReason(error);
  return {
    providerId: provider.id,
    code: toProviderModelCatalogFailureCode(error),
    ...(hostUnavailable === null ? {} : { hostUnavailable }),
  };
}

function defaultModelsProvider<T extends { id: string }>(providers: T[]): T | undefined {
  return providers.find((provider) => provider.id !== "uncensored") ?? providers[0];
}
