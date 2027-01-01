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
  providerModelCatalogDependsOnWorkspace,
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
  ProviderInstalledProbeResult,
  ProviderRegistryService,
} from "../providers/provider-registry.js";
import { getSupportedReasoningLevelsForProvider } from "../threads/thread-reasoning-policy.js";
import { resolveSystemLookupHostId } from "./host-lookup.js";
import { resolveBridgeLaunchForProviderId } from "./provider-bridge-launch.js";
import { mapProviderMaintenanceRequests } from "./provider-maintenance-concurrency.js";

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

async function probeInstalledPluginProviders(
  deps: LoggedWorkSessionDeps,
  hostId: string,
  capability?: ProviderCapabilityFilter,
): Promise<
  Array<{
    provider: ProviderInfo;
    result: ProviderInstalledProbeResult;
  }>
> {
  const registrations = deps.providerRegistry
    .list()
    .filter(
      (registration) =>
        registration.visibility === "installed" &&
        providerMatchesCapability(registration.info, capability),
    );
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
      const probe = async (
        probeBudget: ProviderListingBudget,
      ): Promise<ProviderInstalledProbeResult> => {
        const result = await callHostRetryableOnlineRpc(deps, {
          hostId,
          timeoutMs: probeBudget.remainingMs(),
          command: {
            type: "provider.health",
            providerId: registration.info.id,
            bridgeLaunch,
          },
        });
        return result.supported
          ? {
              installed: result.health.status !== "not_installed",
              canInstall: result.health.canInstall,
            }
          : { installed: false, canInstall: false };
      };
      const cached = deps.providerRegistry.lookupInstalled(cacheKey);
      try {
        const probePromise = cached ?? probe(budget);
        if (cached === undefined) {
          deps.providerRegistry.rememberInstalled(cacheKey, probePromise);
        } else {
          void deps.providerRegistry.revalidateInstalled(cacheKey, () =>
            probe(createProviderListingBudget()),
          );
        }
        const result = await probePromise;
        if (deps.providerRegistry.get(registration.info.id) !== registration) {
          return null;
        }
        return { provider: registration.info, result };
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
    (
      entry,
    ): entry is {
      provider: ProviderInfo;
      result: ProviderInstalledProbeResult;
    } => entry !== null,
  );
}

async function listInstalledPluginProviderInfos(
  deps: LoggedWorkSessionDeps,
  hostId: string,
  capability?: ProviderCapabilityFilter,
): Promise<ProviderInfo[]> {
  const entries = await probeInstalledPluginProviders(deps, hostId, capability);
  return entries
    .filter(({ result }) => result.installed)
    .map(({ provider }) => provider);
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

function resolveDiscoveryHost(
  deps: LoggedWorkSessionDeps,
  query: ListSystemProviderInfosRequest,
):
  | { hostId: string; hostLookupError: null }
  | { hostId: null; hostLookupError: ApiError } {
  try {
    const hostId = resolveSystemLookupHostId(deps, query);
    requireConnectedHostSession(deps, hostId);
    return { hostId, hostLookupError: null };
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
    return { hostId: null, hostLookupError: error };
  }
}

/** Validation for one named provider only needs its host and registry info, not every installed plugin's health probe. */
function resolveSingleProviderValidationPlan(
  deps: LoggedWorkSessionDeps,
  query: ListSystemProviderInfosRequest,
): ResolveSystemProviderInfosPlanResult {
  const { hostId, hostLookupError } = resolveDiscoveryHost(deps, query);
  return {
    hostId,
    hostLookupError,
    providersPromise: Promise.resolve(
      includeRequestedRegisteredProvider(deps, [], query.providerId),
    ),
  };
}

function resolveSystemProviderInfosPlan(
  deps: LoggedWorkSessionDeps,
  query: ListSystemProviderInfosRequest = {},
): ResolveSystemProviderInfosPlanResult {
  const { hostId, hostLookupError } = resolveDiscoveryHost(deps, query);
  return {
    hostId,
    hostLookupError,
    providersPromise:
      hostId === null
        ? Promise.resolve(
            listConfiguredSystemProviderInfos(deps, query.capability),
          )
        : listSystemProviderInfosForHost(deps, hostId, query.capability),
  };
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
  const { hostId } = resolveDiscoveryHost(deps, query);
  if (hostId === null) {
    return [];
  }
  const entries = await probeInstalledPluginProviders(
    deps,
    hostId,
    "installation",
  );
  return entries
    .filter(({ result }) => !result.installed && result.canInstall)
    .map(({ provider }) => provider);
}

function appendConfiguredCustomModels(
  deps: Pick<LoggedWorkSessionDeps, "config" | "providerRegistry">,
  providerId: string,
  models: AvailableModel[],
  selectedOnlyModels: AvailableModel[],
): Pick<SystemExecutionOptionsResponse, "models" | "selectedOnlyModels"> {
  return appendCustomModels(deps.providerRegistry, {
    customModels: deps.config.customModels,
    models,
    providerId,
    selectedOnlyModels,
  });
}

export async function resolveSystemProviderModels(
  deps: LoggedWorkSessionDeps,
  args: {
    cwd?: string;
    hostId: string;
    providerId: string;
    /** A listing older than a minute that lacks it is refreshed first, as PATCH's check does. */
    requiredModel?: string;
    /** The thread's own agent works in `cwd` (see `wouldRunFolderCode`). A create leaves it out. */
    agentRunsHere?: boolean;
  },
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
      ...(args.agentRunsHere ? { agentRunsHere: true } : {}),
    },
  });
  // No built-in fallback (Codex): a failed or slow listing reuses what this host listed last,
  // even before an app update changed the catalog's fingerprint (#1399).
  const code = result.modelLoadError?.code;
  const baseModels =
    result.models.length === 0 && (code === "timeout" || code === "failed")
      ? deps.lifecycleDedupers.providerModelCatalogs.lastListedModels(deps, {
          cwd: args.cwd ?? null,
          hostId: args.hostId,
          provider,
        })
      : result.models;
  return {
    ...appendConfiguredCustomModels(
      deps,
      provider.id,
      baseModels,
      result.selectedOnlyModels,
    ),
    modelLoadError: result.modelLoadError,
  };
}

function buildCustomModel(
  registry: ProviderRegistryService,
  customModel: CustomProviderModel,
): AvailableModel {
  return {
    id: customModel.model,
    model: customModel.model,
    displayName: customModel.displayName ?? customModel.model,
    private: true,
    description: "Custom model from config.json",
    supportedReasoningEfforts: reasoningEffortsForLevels(
      // Only offer Persistent when the model itself advertises it.
      getSupportedReasoningLevelsForProvider(
        registry,
        customModel.providerId,
      ).filter((level) => level !== "persistent"),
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
  }: {
    customModels: CustomProviderModel[];
    models: AvailableModel[];
    providerId: string;
    selectedOnlyModels: AvailableModel[];
  },
): Pick<SystemExecutionOptionsResponse, "models" | "selectedOnlyModels"> {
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
  query: SystemExecutionOptionsQuery,
  options?: { omitProviderLoginEnv?: boolean },
): Promise<SystemExecutionOptionsResponse> {
  return resolveExecutionOptions(deps, query, {
    kind: "picker",
    ...(options?.omitProviderLoginEnv ? { omitProviderLoginEnv: true } : {}),
  });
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
  query: SystemExecutionOptionsQuery,
  requiredModel: string | null,
  agentRunsHere = false,
): Promise<SystemExecutionOptionsResponse> {
  return resolveExecutionOptions(deps, query, {
    kind: "validation",
    requiredModel,
    ...(agentRunsHere ? { agentRunsHere: true } : {}),
  });
}

async function resolveExecutionOptions(
  deps: LoggedWorkSessionDeps,
  query: SystemExecutionOptionsQuery,
  access: ProviderModelCatalogAccess,
): Promise<SystemExecutionOptionsResponse> {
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
  const omitProviderLoginEnv =
    access.kind === "picker" && access.omitProviderLoginEnv === true;
  const hiddenProviderIds =
    access.kind === "picker" ? getAppSettings(deps.db).hiddenProviderIds : [];
  const requestedRegistration = query.providerId
    ? deps.providerRegistry.get(query.providerId)
    : null;
  const canStartEarlyModelLoad =
    hostId !== null &&
    requestedRegistration !== null &&
    requestedRegistration.info.available &&
    (access.kind !== "picker" ||
      (requestedRegistration.visibility === "always" &&
        !hiddenProviderIds.includes(requestedRegistration.info.id)));
  const configuredRequestedProvider = canStartEarlyModelLoad
    ? requestedRegistration.info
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
    providers = providers.filter(
      (provider) => !hiddenProviderIds.includes(provider.id),
    );
  }
  if (!omitProviderLoginEnv) {
    providers = includeRequestedRegisteredProvider(
      deps,
      providers,
      query.providerId,
    );
  }
  const requestedProvider = query.providerId
    ? providers.find((provider) => provider.id === query.providerId)
    : undefined;
  const modelsProvider =
    earlyModelResultPromise !== null
      ? configuredRequestedProvider
      : omitProviderLoginEnv && query.providerId !== undefined
        ? requestedProvider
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
    return {
      providers,
      permissionCeiling,
      ...appendConfiguredCustomModels(deps, modelsProvider.id, [], []),
      modelLoadError:
        hostLookupError === null
          ? null
          : buildModelLoadError(hostLookupError, modelsProvider),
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

  return {
    providers,
    permissionCeiling,
    ...appendConfiguredCustomModels(
      deps,
      modelsProvider.id,
      modelResult.models,
      modelResult.selectedOnlyModels,
    ),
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

interface ModelListRequest {
  cwd: string | null;
  hostId: string;
  provider: ProviderInfo;
  access: ProviderModelCatalogAccess;
}

/**
 * A per-folder list starts the agent in the folder, where it loads the folder's own config. So Cloudroom lists a
 * folder only for a thread of that agent working there: a model change, a switch after its access check, or a model
 * the agent refused. A create, the picker and `provider models` use that folder's stored list, else the machine-wide
 * one, and Restart lists machine-wide. An agent that asks before it loads a folder's code (Pi) lists any folder.
 */
function wouldRunFolderCode(args: ModelListRequest): args is ModelListRequest & { cwd: string } {
  const { access, provider } = args;
  return (
    args.cwd !== null &&
    !(access.kind === "validation" && access.agentRunsHere === true) &&
    providerModelCatalogDependsOnWorkspace(provider.capabilities.modelCatalogScope) &&
    provider.capabilities.modelCatalogAsksFolderTrust !== true
  );
}

function readModelList(deps: LoggedWorkSessionDeps, args: ModelListRequest) {
  const catalogs = deps.lifecycleDedupers.providerModelCatalogs;
  if (!wouldRunFolderCode(args)) return catalogs.read(deps, args);
  const machineWide = () => catalogs.read(deps, { ...args, cwd: null });
  // A machine's own lookup (no login) never gets the owner's stored list.
  if (
    args.access.kind === "restart" ||
    (args.access.kind === "picker" && args.access.omitProviderLoginEnv === true)
  ) {
    return machineWide();
  }
  return catalogs
    .storedList(deps, { hostId: args.hostId, provider: args.provider, cwd: args.cwd })
    .then((stored) => stored ?? machineWide());
}

async function loadSystemProviderModels(
  deps: LoggedWorkSessionDeps,
  args: ModelListRequest,
): Promise<ModelListResult> {
  if (!args.provider.available) {
    return unavailableProviderModelResult(args.provider.id);
  }
  const result = await readModelList(deps, args);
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

function buildModelLoadError(
  error: ApiError,
  provider: ProviderInfo,
): SystemExecutionOptionsModelLoadError {
  // An offline or suspended machine says so, not that its CLI failed (#3519).
  const hostUnavailable = hostUnavailableReason(error);
  return {
    providerId: provider.id,
    code: toProviderModelCatalogFailureCode(error),
    ...(hostUnavailable === null ? {} : { hostUnavailable }),
  };
}

function defaultModelsProvider<T extends { id: string }>(
  providers: T[],
): T | undefined {
  return (
    providers.find((provider) => provider.id !== "uncensored") ?? providers[0]
  );
}
