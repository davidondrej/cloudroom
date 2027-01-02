import { DSH } from "@cloudroom/domain";
import { useQuery } from "@tanstack/react-query";
import { cloudModelOptions } from "@/cloud/cloud-api";
import { macIsOff } from "@/cloud/cloud-mode";
import { isPhoneApp } from "@/cloud/phone-relay";
import { useClaudeConnection } from "@/components/ClaudeConnection";
import {
  cloudCanRunHarness,
  cloudHarness,
  useCloudroomAccount,
  useCloudroomConnection,
  useLockedModels,
} from "@/hooks/queries/cloudroom-queries";
import { sdk } from "@/lib/net/sdk";
import {
  antigravityCloudModels,
  antigravityCloudState,
  useAntigravityCloud,
} from "@/lib/antigravity-cloud";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  AvailableModel,
  PermissionMode,
  ProviderComposerAction,
  ProviderInfo,
  ProviderModelCatalogScope,
  ReasoningLevel,
  ServiceTier,
} from "@cloudroom/domain";
import {
  NEVER_STOP_DEFAULT_MODEL,
  currentModel,
  followModel,
  reasoningLevelSchema,
} from "@cloudroom/domain";
import type {
  CreateExecutionInputSources,
  ExecutionInputFieldSource,
  ExistingThreadExecutionInputSources,
  SystemExecutionOptionsModelLoadError,
  SystemExecutionOptionsQuery,
} from "@cloudroom/server-contract";
import {
  PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID,
  GIT_WORKTREE_ENVIRONMENT_PROVIDER_ID,
} from "@cloudroom/client-core";
import type { PickerOption } from "@/components/pickers/OptionPicker";
import type { ModelPickerOption } from "@/components/pickers/model-picker-option";
import type { ProviderPickerOption } from "@/components/pickers/model-brand-prefix";
import {
  encodeProviderValue,
  parseEnvironmentValue,
} from "@/components/pickers/environment-picker-value";
import { notOffered } from "@/lib/native-app";
import {
  PERMISSION_MODE_OPTIONS,
  fastServiceTierLabel,
} from "@/lib/composer/labels";
import { useRootComposeReuseEnvironment } from "@/lib/composer/new-thread";
import { getProviderIconInfo } from "@/lib/display/provider-icons";
import {
  permissionModeRank,
  providerModelCatalogDependsOnWorkspace,
} from "@cloudroom/domain";
import { selectPrimaryHost, useHosts } from "./queries/host-queries";
import {
  useKnownProviderModelCatalogScope,
  useSystemProviderStates,
  useSystemConfig,
  usePickerExecutionOptions,
  type ExecutionOptionsRouting,
} from "./queries/system-queries";
import {
  usePromptBoxEnvironmentPreference,
  usePromptBoxModelPreference,
  usePromptBoxNewestAtPick,
  usePromptBoxPermissionModePreference,
  usePromptBoxProviderPreference,
  usePromptBoxReasoningLevelPreference,
  usePromptBoxServiceTierPreference,
  useSetPromptBoxProviderModelReasoningPreference,
} from "./thread-creation-options/persisted-selection-fields";
import {
  buildExecutionInputSources,
  formatModelLabel,
  getInitialThreadPromptSelections,
  resolvePermissionModeSelection,
  syncUntouchedThreadPromptSelections,
  type ScopedExecutionInputSources,
  type ThreadPromptField,
  type ThreadPromptSelections,
  type UseComponentLocalCreationOptions,
  type UseNewThreadCreationOptions,
  type UsePromptModelReasoningOptions,
  updateThreadPromptSelections,
} from "./thread-creation-options/selection-state";
import {
  resolveModelCatalogSelection,
  resolveModelReasoningLevel,
} from "./thread-creation-options/model-catalog-selection";

export { formatModelLabel, resolvePermissionModeSelection };

const EMPTY_PROVIDERS: ProviderInfo[] = [];
const EMPTY_COMPOSER_ACTIONS: ProviderComposerAction[] = [];
const NO_HIDDEN_PROVIDER_IDS: readonly string[] = [];

const DEFAULT_SUPPORTED_PERMISSION_MODES: readonly PermissionMode[] = ["full"];

const PERMISSION_CEILING_REASON =
  "Above the selected machine's permission limit. Change it in Settings → Machines.";

type StringSelectionSetter = (value: string) => void;
type ServiceTierSelectionSetter = (value: ServiceTier | undefined) => void;
type ReasoningLevelSelectionSetter = (value: ReasoningLevel) => void;
type PermissionModeSelectionSetter = (value: PermissionMode) => void;
type ClearSelectionHandler = () => void;

interface ModelReasoningSelection {
  model: string;
  reasoningLevel?: ReasoningLevel;
  serviceTier?: ServiceTier;
}

// Omitting reasoningLevel keeps that provider's last-selected level.
interface ProviderModelReasoningSelection
  extends Omit<ModelReasoningSelection, "reasoningLevel"> {
  providerId: string;
  reasoningLevel?: ReasoningLevel;
}

type ProviderModelReasoningSelectionSetter = (
  selection: ProviderModelReasoningSelection,
) => void;

interface UseThreadCreationOptionsResult<TExecutionInputSources> {
  executionOptionsRouting: ExecutionOptionsRouting;
  selectedProviderId: string;
  selectedProviderInfo: ProviderInfo | undefined;
  setSelectedProviderId: StringSelectionSetter;
  setProviderModelReasoning: ProviderModelReasoningSelectionSetter;
  providers: readonly ProviderInfo[];
  providerOptions: ProviderPickerOption[];
  hasMultipleProviders: boolean;
  selectedProviderDisplayName: string;
  selectedProviderComposerActions: readonly ProviderComposerAction[];
  selectedModel: string;
  setSelectedModel: StringSelectionSetter;
  serviceTier: ServiceTier | undefined;
  setServiceTier: ServiceTierSelectionSetter;
  reasoningLevel: ReasoningLevel;
  /** The pick is the self-hosted Core's own Pi model with an untouched effort: start without one. */
  reasoningLevelIsModelDefault: boolean;
  setReasoningLevel: ReasoningLevelSelectionSetter;
  permissionMode: PermissionMode;
  setPermissionMode: PermissionModeSelectionSetter;
  environmentSelectionValue: string;
  setEnvironmentSelectionValue: StringSelectionSetter;
  clearReuseEnvironment: ClearSelectionHandler;
  activeModel: AvailableModel | undefined;
  catalogModels: readonly AvailableModel[];
  modelOptions: ModelPickerOption[];
  moreModelOptions: ModelPickerOption[];
  isLoadingModels: boolean;
  modelLoadFailed: boolean;
  modelLoadError: SystemExecutionOptionsModelLoadError | null;
  modelCatalogIsVerified: boolean;
  reasoningOptions: PickerOption<ReasoningLevel>[];
  permissionModeOptions: PickerOption<PermissionMode>[];
  supportsPermissionModeSelection: boolean;
  permissionModeIsVerified: boolean;
  supportsServiceTier: boolean;
  /** The selected model offers Ultra Fast on this machine. */
  supportsUltraFast: boolean;
  serviceTierSupportByProvider: Record<string, boolean>;
  serviceTierFastLabel: string;
  executionInputSources: TExecutionInputSources;
  /** The user picked an access mode, unlike a source forced explicit by another field (#2166). */
  permissionModePicked: boolean;
}

interface ResolveThreadCreationProviderRoutingArgs {
  environmentId?: string;
  environmentHostId?: string;
  environmentSelectionValue: string;
  modelCatalogScope?: ProviderModelCatalogScope;
  scope: "component-local" | "new-thread";
}

function resolveThreadCreationProviderRouting({
  environmentId,
  environmentHostId,
  environmentSelectionValue,
  modelCatalogScope,
  scope,
}: ResolveThreadCreationProviderRoutingArgs): SystemExecutionOptionsQuery {
  if (scope === "component-local") {
    if (environmentId === undefined) {
      return {};
    }
    if (
      environmentHostId !== undefined &&
      !providerModelCatalogDependsOnWorkspace(modelCatalogScope)
    ) {
      return { hostId: environmentHostId };
    }
    return { environmentId };
  }
  const parsed = parseEnvironmentValue(environmentSelectionValue);
  if (parsed?.type === "reuse" && parsed.environmentId !== null) {
    return { environmentId: parsed.environmentId };
  }
  return {};
}

const NO_MODEL_LOAD_ERROR: SystemExecutionOptionsModelLoadError | null = null;

type InitialReadyProviderResolution =
  | { status: "unresolved" }
  | { status: "resolved"; target: "cloud" | "local"; providerId: string | null };

const DEFINITELY_NOT_READY_STATUSES = new Set([
  "not_installed",
  "unauthenticated",
  "expired",
]);

/** Fallback order when no provider is saved (ADR 20261219-112000):
 *  Claude (if ready) -> Codex (if ready) -> Cloudroom Agent (only when Claude is definitely not ready).
 *  Unknown or missing Claude status never falls back to Cloudroom Agent. */
export function selectPreferredReadyProvider({
  providers,
  visibleProvider,
}: {
  providers: readonly { providerId: string; status: string }[];
  visibleProvider: (id: string | null | undefined) => string;
}): string | undefined {
  const ready = providers.filter(
    (provider) =>
      provider.status === "ready" &&
      provider.providerId !== "uncensored" &&
      visibleProvider(provider.providerId) !== "",
  );
  if (ready.some((provider) => provider.providerId === "claude-code")) {
    return "claude-code";
  }
  const claude = providers.find((provider) => provider.providerId === "claude-code");
  if (claude !== undefined && !DEFINITELY_NOT_READY_STATUSES.has(claude.status)) {
    return undefined;
  }
  if (ready.some((provider) => provider.providerId === "codex")) {
    return "codex";
  }
  if (
    claude !== undefined &&
    visibleProvider("cloudroom-agent") !== "" &&
    providers.some((provider) => provider.providerId === "cloudroom-agent")
  ) {
    return "cloudroom-agent";
  }
  return ready[0]?.providerId;
}

const LEGACY_MANAGED_WORKTREE_VALUE = /^host:[^:]+:worktree$/;
const LEGACY_HOST_LOCAL_VALUE = /^host:[^:]+:local$/;

function migrateLegacyStoredEnvironmentValue(stored: string): string {
  if (LEGACY_MANAGED_WORKTREE_VALUE.test(stored)) {
    return encodeProviderValue(GIT_WORKTREE_ENVIRONMENT_PROVIDER_ID);
  }
  if (LEGACY_HOST_LOCAL_VALUE.test(stored)) {
    return encodeProviderValue(PROJECT_CHECKOUT_ENVIRONMENT_PROVIDER_ID);
  }
  return stored;
}

export function sanitizeStoredEnvironmentValue(stored: string): string {
  if (!stored) return "";
  const migrated = migrateLegacyStoredEnvironmentValue(stored);
  const parsed = parseEnvironmentValue(migrated);
  if (parsed?.type === "reuse") return "";
  return migrated;
}

const EMPTY_THREAD_CREATION_OPTIONS: UsePromptModelReasoningOptions = {};

export function useThreadCreationOptions(
  options: UseComponentLocalCreationOptions,
): UseThreadCreationOptionsResult<ExistingThreadExecutionInputSources>;
export function useThreadCreationOptions(
  options?: UseNewThreadCreationOptions,
): UseThreadCreationOptionsResult<CreateExecutionInputSources>;
export function useThreadCreationOptions(
  options: UsePromptModelReasoningOptions,
): UseThreadCreationOptionsResult<ScopedExecutionInputSources>;
export function useThreadCreationOptions(
  options?: UsePromptModelReasoningOptions,
): UseThreadCreationOptionsResult<ScopedExecutionInputSources> {
  const {
    enabled = true,
    environmentId,
    environmentHostId,
    initialEnvironmentSelectionValue,
    initialModel,
    initialProviderId,
    initialPermissionMode,
    initialReasoningLevel,
    initialServiceTier,
    preferReadyProviderWhenUnset = false,
    preferenceProjectId,
    resolveProviderRouting,
    resetKey,
    scope = "new-thread",
  } = options ?? EMPTY_THREAD_CREATION_OPTIONS;
  const { setValue: setStoredProviderId, value: storedProviderId } =
    usePromptBoxProviderPreference();
  const setStoredProviderModelReasoning =
    useSetPromptBoxProviderModelReasoningPreference();
  const { setValue: setStoredPermissionMode, value: storedPermissionMode } =
    usePromptBoxPermissionModePreference();
  const {
    setValue: setStoredEnvironmentSelectionValue,
    value: storedEnvironmentSelectionValue,
  } = usePromptBoxEnvironmentPreference(preferenceProjectId);
  const [rootComposeReuseValue, setRootComposeReuseValue] =
    useRootComposeReuseEnvironment();
  const [threadSelections, setThreadSelections] =
    useState<ThreadPromptSelections>(() =>
      getInitialThreadPromptSelections({
        initialEnvironmentSelectionValue,
        initialModel,
        initialProviderId,
        initialPermissionMode,
        initialReasoningLevel,
        initialServiceTier,
      }),
    );
  const [initialReadyProvider, setInitialReadyProvider] =
    useState<InitialReadyProviderResolution>({ status: "unresolved" });
  const localProviderSelectionsRef = useRef<
    Map<string, ModelReasoningSelection>
  >(new Map());
  const [localProvidersUsingDefaults, setLocalProvidersUsingDefaults] =
    useState<ReadonlySet<string>>(() => new Set());
  const touchedThreadFieldsRef = useRef<Set<ThreadPromptField>>(new Set());
  const [touchedThreadFields, setTouchedThreadFields] = useState<
    ReadonlySet<ThreadPromptField>
  >(() => new Set());
  const [threadResetKey, setThreadResetKey] = useState<
    string | number | null | undefined
  >(resetKey);
  const threadResetKeyRef = useRef<string | number | null | undefined>(
    resetKey,
  );
  const markTouchedFields = useCallback((...fields: ThreadPromptField[]) => {
    let changed = false;
    for (const field of fields) {
      if (!touchedThreadFieldsRef.current.has(field)) {
        touchedThreadFieldsRef.current.add(field);
        changed = true;
      }
    }
    if (changed) {
      setTouchedThreadFields(new Set(touchedThreadFieldsRef.current));
    }
  }, []);
  const prevNextThreadSelectionsRef = useRef<ThreadPromptSelections | null>(
    null,
  );
  const usesLocalThreadSelections = scope !== "new-thread";
  const usesStoredCreateSelections = scope === "new-thread";
  const nextThreadSelections = useMemo(
    () =>
      getInitialThreadPromptSelections({
        initialEnvironmentSelectionValue,
        initialModel,
        initialProviderId,
        initialPermissionMode,
        initialReasoningLevel,
        initialServiceTier,
      }),
    [
      initialEnvironmentSelectionValue,
      initialModel,
      initialProviderId,
      initialPermissionMode,
      initialReasoningLevel,
      initialServiceTier,
    ],
  );
  const renderedThreadSelections = useMemo(() => {
    if (!usesLocalThreadSelections) {
      return nextThreadSelections;
    }
    if (threadResetKey !== resetKey) {
      return nextThreadSelections;
    }
    return syncUntouchedThreadPromptSelections({
      currentSelections: threadSelections,
      nextSelections: nextThreadSelections,
      touchedFields: touchedThreadFields,
    });
  }, [
    nextThreadSelections,
    resetKey,
    threadResetKey,
    threadSelections,
    touchedThreadFields,
    usesLocalThreadSelections,
  ]);

  const systemConfig = useSystemConfig();
  const hiddenProviderIds = usesStoredCreateSelections
    ? (systemConfig.data?.generalSettings.hiddenProviderIds ?? NO_HIDDEN_PROVIDER_IDS)
    : NO_HIDDEN_PROVIDER_IDS;
  const visibleProvider = (id: string | null | undefined) =>
    id && !notOffered(id) && !hiddenProviderIds.includes(id) && (!macIsOff() || cloudCanRunHarness(id)) ? id : "";
  const savedDefaultProviderId = usesStoredCreateSelections
    ? visibleProvider(systemConfig.data?.generalSettings.defaultProviderId)
    : "";
  const selectedProviderIdBeforeReadyFallback = usesStoredCreateSelections
    ? visibleProvider(storedProviderId) ||
      visibleProvider(renderedThreadSelections.selectedProviderId) ||
      savedDefaultProviderId
    : renderedThreadSelections.selectedProviderId;
  const rawPermissionMode = usesStoredCreateSelections
    ? storedPermissionMode || renderedThreadSelections.permissionMode
    : renderedThreadSelections.permissionMode;
  const rawEnvironmentSelectionValue =
    scope === "new-thread"
      ? (rootComposeReuseValue ??
        sanitizeStoredEnvironmentValue(storedEnvironmentSelectionValue))
      : renderedThreadSelections.environmentSelectionValue;

  const knownModelCatalogScope = useKnownProviderModelCatalogScope(
    selectedProviderIdBeforeReadyFallback,
  );
  const executionOptionsQueryEnabled = enabled;
  const cloudTarget = options?.cloud === true;
  const computerRouting = resolveProviderRouting
    ? resolveProviderRouting(
        rawEnvironmentSelectionValue,
        selectedProviderIdBeforeReadyFallback,
      )
    : resolveThreadCreationProviderRouting({
        environmentId,
        environmentHostId,
        environmentSelectionValue: rawEnvironmentSelectionValue,
        ...(knownModelCatalogScope === undefined
          ? {}
          : { modelCatalogScope: knownModelCatalogScope }),
        scope,
      });
  const phoneCloud = cloudTarget && isPhoneApp();
  const executionOptionsRouting: ExecutionOptionsRouting = cloudTarget
    ? { ...computerRouting, cloud: true }
    : computerRouting;
  const providerStatesRouting = executionOptionsRouting.environmentId
    ? { environmentId: executionOptionsRouting.environmentId }
    : executionOptionsRouting.hostId
      ? { hostId: executionOptionsRouting.hostId }
      : {};
  const canResolveReadyProvider =
    executionOptionsQueryEnabled &&
    scope === "new-thread" &&
    preferReadyProviderWhenUnset &&
    selectedProviderIdBeforeReadyFallback.length === 0;
  const readyTarget = cloudTarget ? "cloud" : "local";
  const hasLatchedReadyProvider =
    initialReadyProvider.status === "resolved" &&
    initialReadyProvider.target === readyTarget;
  const shouldResolveReadyProvider =
    canResolveReadyProvider && !hasLatchedReadyProvider;
  const shouldResolveLocalReady = shouldResolveReadyProvider && !cloudTarget;
  const shouldResolveCloudReady = shouldResolveReadyProvider && cloudTarget;
  const providerStatesQuery = useSystemProviderStates({
    enabled: shouldResolveLocalReady,
    ...providerStatesRouting,
    poll: false,
  });
  const cloudAccountForReady = useCloudroomAccount(shouldResolveCloudReady);
  const cloudAccountId = cloudAccountForReady.data?.account?.id;
  const cloudSignedIn = Boolean(
    cloudAccountForReady.data?.ready &&
      (cloudAccountId || cloudAccountForReady.data?.selfHosted),
  );
  const cloudClaudeReadyQuery = useClaudeConnection(
    { target: "cloud" },
    shouldResolveCloudReady && cloudSignedIn,
    true,
  );
  const cloudClaudeState = cloudClaudeReadyQuery.data?.state;
  const cloudClaudeDefinitelyNotReady =
    cloudClaudeState === "missing" || cloudClaudeState === "expired";
  const cloudCodexReadyQuery = useQuery({
    queryKey: ["cloudroom-codex-auth", cloudAccountId],
    enabled:
      shouldResolveCloudReady &&
      cloudSignedIn &&
      cloudClaudeReadyQuery.isSuccess &&
      cloudClaudeDefinitelyNotReady,
    queryFn: ({ signal }) => sdk.cloudroom.codexAuth(signal),
    retry: false,
  });
  // Uncensored writes a placeholder token so its Pi bridge boots before sign-in;
  // never auto-select it without passing UncensoredGateDialog.
  // Claude (ready) -> Codex (ready) -> Cloudroom Agent (ADR 20261219-112000).
  const localQueriedReadyProviderId = shouldResolveLocalReady
    ? selectPreferredReadyProvider({
        providers: providerStatesQuery.data?.providers ?? [],
        visibleProvider,
      })
    : undefined;
  const cloudReadySettled =
    shouldResolveCloudReady &&
    cloudAccountForReady.isSuccess &&
    (!cloudSignedIn ||
      cloudClaudeState === "connected" ||
      (cloudClaudeDefinitelyNotReady && cloudCodexReadyQuery.isSuccess));
  const cloudQueriedReadyProviderId = cloudReadySettled
    ? cloudClaudeState === "connected" &&
      visibleProvider("claude-code") !== ""
      ? "claude-code"
      : cloudCodexReadyQuery.data?.state === "connected" &&
          visibleProvider("codex") !== ""
        ? "codex"
        : visibleProvider("cloudroom-agent") || undefined
    : undefined;
  const queriedReadyProviderId = cloudTarget
    ? cloudQueriedReadyProviderId
    : localQueriedReadyProviderId;
  // Only latch once readiness returned a definite provider choice; never lock onto unknown/empty/disconnected probes.
  const readyQuerySucceeded = cloudTarget
    ? cloudReadySettled && cloudQueriedReadyProviderId !== undefined
    : shouldResolveLocalReady &&
      providerStatesQuery.isSuccess &&
      localQueriedReadyProviderId !== undefined;
  const readyProviderId = hasLatchedReadyProvider
    ? (initialReadyProvider.providerId ?? undefined)
    : queriedReadyProviderId;
  useEffect(() => {
    if (!shouldResolveReadyProvider || !readyQuerySucceeded) {
      return;
    }
    setInitialReadyProvider((current) =>
      current.status === "resolved" && current.target === readyTarget
        ? current
        : {
            status: "resolved",
            target: readyTarget,
            providerId: queriedReadyProviderId ?? null,
          },
    );
  }, [
    queriedReadyProviderId,
    readyQuerySucceeded,
    readyTarget,
    shouldResolveReadyProvider,
  ]);
  const rawSelectedProviderId =
    selectedProviderIdBeforeReadyFallback || readyProviderId || "";
  const executionOptionsProviderId = rawSelectedProviderId || undefined;
  const cloudCatalogProviderId =
    cloudTarget &&
    (rawSelectedProviderId === "acp-antigravity" ||
      rawSelectedProviderId === "acp-hermes-agent" ||
      rawSelectedProviderId === "pi")
      ? rawSelectedProviderId
      : undefined;
  const cloudStatus = useCloudroomConnection(
    executionOptionsQueryEnabled && cloudCatalogProviderId !== undefined,
  );
  const cloudProfile = cloudHarness(cloudStatus.data, cloudCatalogProviderId);
  const agySelected = !!cloudProfile && cloudCatalogProviderId === "acp-antigravity";
  const executionOptionsQuery = usePickerExecutionOptions({
    enabled: executionOptionsQueryEnabled,
    ...executionOptionsRouting,
    // Hermes keeps its id: the Mac lists an uninstalled Hermes only when asked for it by name.
    providerId: agySelected ? undefined : executionOptionsProviderId,
  });
  const hostsQuery = useHosts({ enabled: executionOptionsQueryEnabled });
  const listedProviders = executionOptionsQuery.data?.providers ?? EMPTY_PROVIDERS;
  // A computer leaves out the harnesses the user removed; Cloud doesn't know them.
  const providers = useMemo(() => {
    const removed = phoneCloud ? systemConfig.data?.generalSettings.hiddenProviderIds : undefined;
    return removed?.length ? listedProviders.filter(({ id }) => id === rawSelectedProviderId || !removed.includes(id)) : listedProviders;
  }, [listedProviders, phoneCloud, rawSelectedProviderId, systemConfig.data]);
  // Managed sandboxes bundle Hermes. Keep the local catalog when installed, including local-only models.
  const hermesSelected = cloudCatalogProviderId === "acp-hermes-agent";
  const hermesProfile = cloudHarness(cloudStatus.data, "acp-hermes-agent");
  const localError = executionOptionsQuery.data?.modelLoadError;
  const hermesMissing = localError?.providerId === "acp-hermes-agent" && localError.code === "missing_executable";
  const preferLocalHermes = hermesSelected && !cloudStatus.data?.selfHosted && !hermesMissing;
  const hermesModels = useMemo(() => {
    if (!cloudTarget || preferLocalHermes) return;
    if (hermesProfile?.models?.length) return cloudModelOptions(hermesProfile.models, "medium");
    // Before the first sandbox reports its catalog, Core can run its configured default.
    const levels = hermesProfile?.reasoning_levels;
    return cloudModelOptions([{ model: "default", reasoning_levels: levels?.length ? levels : ["medium"] }], "medium");
  }, [cloudTarget, preferLocalHermes, hermesProfile]);
  const selfHostedModels = cloudStatus.data?.selfHosted ? cloudProfile?.models : undefined;
  const agyAuth = useAntigravityCloud(agySelected && !selfHostedModels);
  const agyCloudState =
    agySelected && !selfHostedModels
      ? antigravityCloudState(cloudStatus, agyAuth)
      : null;
  const cloudModels = useMemo(() => {
    if (cloudTarget && rawSelectedProviderId === DSH.providerId) return DSH.cloudModels;
    if (!agySelected) return hermesSelected ? hermesModels : undefined;
    if (selfHostedModels) return cloudModelOptions(selfHostedModels);
    const saved = antigravityCloudModels(agyAuth.data?.catalog ?? "");
    // Core asks the signed-in CLI for models released since this login's last refresh.
    return agyAuth.data?.connected ? cloudModelOptions(cloudProfile?.models ?? [], "high", saved) : saved;
  }, [agySelected, agyAuth.data, cloudProfile, hermesModels, hermesSelected, selfHostedModels, rawSelectedProviderId, cloudTarget]);
  const isLoadingModels = cloudModels
    ? agySelected && (agyAuth.isLoading || agyCloudState === "checking")
    : (cloudCatalogProviderId === "pi" && cloudStatus.isPending) ||
      (executionOptionsQueryEnabled && executionOptionsQuery.isLoading);
  const agyCloudFailed = agySelected && (agyAuth.isError || agyCloudState === "unavailable");
  const modelLoadError = cloudModels
    ? agyCloudFailed && cloudCatalogProviderId
      ? { providerId: cloudCatalogProviderId, code: "failed" as const }
      : null
    : localError ?? NO_MODEL_LOAD_ERROR;
  const modelLoadFailed = modelLoadError !== null || (!cloudModels && executionOptionsQuery.isError);
  const modelCatalogIsVerified = cloudModels
    ? !agySelected || selfHostedModels !== undefined || agyAuth.data !== undefined
    : executionOptionsQuery.isVerified && modelLoadError === null;
  const hasMultipleProviders = providers.length >= 2;

  const effectiveProviderId = useMemo(() => {
    if (
      rawSelectedProviderId &&
      providers.some((provider) => provider.id === rawSelectedProviderId)
    ) {
      return rawSelectedProviderId;
    }
    return (
      providers.find((provider) => provider.id !== "uncensored")?.id ??
      providers[0]?.id ??
      ""
    );
  }, [providers, rawSelectedProviderId]);

  // A self-hosted Core runs its configured Pi provider and model, so it comes first. The PC's Pi models stay listed:
  // copying logins (ADR 0130) can make them work there too. Without the PC's levels for it, the Core's Pi levels are
  // offered, and an untouched effort starts on the model's own default: no one level works for every Pi model.
  const piCoreModel =
    cloudCatalogProviderId === "pi" &&
    effectiveProviderId === "pi" &&
    cloudStatus.data?.selfHosted === true &&
    cloudProfile?.provider &&
    cloudProfile.model
      ? `${cloudProfile.provider}/${cloudProfile.model}`
      : undefined;
  const pcModels = executionOptionsQuery.data?.models;
  const piCoreLevels =
    cloudProfile?.reasoning_levels.filter(
      (level) => reasoningLevelSchema.safeParse(level).success,
    ).join(",") || "none";
  const piCoreOnly =
    !!piCoreModel && !pcModels?.some((model) => model.model === piCoreModel);
  const hostModels = useMemo(() => {
    if (!piCoreModel || !pcModels) return pcModels;
    const own =
      pcModels.find((model) => model.model === piCoreModel) ??
      antigravityCloudModels(
        `${piCoreModel}\t${piCoreModel}\t${piCoreLevels}\tnone`,
        "medium",
      )[0];
    const rest = pcModels
      .filter((model) => model.model !== piCoreModel)
      .map((model) => ({ ...model, isDefault: false }));
    return own ? [{ ...own, isDefault: true }, ...rest] : pcModels;
  }, [pcModels, piCoreLevels, piCoreModel]);
  // A pick of the Core-only model and its effort live here, not in the Pi preferences Local threads share.
  const [corePicked, setCorePicked] = useState(false);
  const [coreReasoning, setCoreReasoning] = useState<ReasoningLevel>();
  const { setValue: setStoredSelectedModel, value: storedSelectedModel } =
    usePromptBoxModelPreference(effectiveProviderId);
  const { setValue: setNewestAtPick, value: newestAtPick } =
    usePromptBoxNewestAtPick(effectiveProviderId);
  const { setValue: setStoredReasoningLevel, value: storedReasoningLevel } =
    usePromptBoxReasoningLevelPreference(effectiveProviderId);
  const { setValue: setStoredServiceTier, value: storedServiceTier } =
    usePromptBoxServiceTierPreference(effectiveProviderId);
  const effectiveProviderMatchesInitialProvider =
    effectiveProviderId.length > 0 &&
    effectiveProviderId === renderedThreadSelections.selectedProviderId;
  const lockedModels = useLockedModels();
  const pickedModel = usesStoredCreateSelections
    ? (corePicked && piCoreOnly && piCoreModel) ||
      storedSelectedModel ||
      (effectiveProviderMatchesInitialProvider
        ? renderedThreadSelections.selectedModel
        : "")
    : renderedThreadSelections.selectedModel;
  // A new thread starts on the newest version of the last pick, never on one this account can't use. Going back to an
  // older version sticks until the next one comes out.
  const newest = followModel(
    pickedModel,
    (cloudModels ?? hostModels ?? []).map(({ model }) => model),
    true,
  );
  useEffect(() => {
    if (usesStoredCreateSelections && modelCatalogIsVerified && newestAtPick === "?")
      setNewestAtPick(newest);
  }, [modelCatalogIsVerified, newest, newestAtPick, setNewestAtPick, usesStoredCreateSelections]);
  const keepsPick =
    newestAtPick === "?" ||
    (newestAtPick !== "" && followModel(newestAtPick, [newest], true) === newestAtPick);
  const startModel = keepsPick ? currentModel(pickedModel) : newest;
  const rawSelectedModel = !usesStoredCreateSelections
    ? pickedModel
    : lockedModels.includes(startModel)
      ? NEVER_STOP_DEFAULT_MODEL
      : startModel;
  const rawServiceTier = usesStoredCreateSelections
    ? storedServiceTier ||
      (effectiveProviderMatchesInitialProvider
        ? renderedThreadSelections.serviceTier
        : undefined)
    : renderedThreadSelections.serviceTier;
  const preferredReasoningLevel: ReasoningLevel | undefined =
    usesStoredCreateSelections
      ? piCoreOnly && (!rawSelectedModel || rawSelectedModel === piCoreModel)
        ? coreReasoning
        : storedReasoningLevel ||
        (effectiveProviderMatchesInitialProvider
          ? initialReasoningLevel
          : undefined)
      : localProvidersUsingDefaults.has(effectiveProviderId)
        ? undefined
        : renderedThreadSelections.reasoningLevel;

  const selectedProviderInfo = useMemo(
    () => providers.find((p) => p.id === effectiveProviderId),
    [effectiveProviderId, providers],
  );

  const agyCloudSignedOut = agyCloudState === "signed_out";
  const providerOptions = useMemo(
    (): ProviderPickerOption[] =>
      providers.map((p) => {
        // Cloud Antigravity signs in via Cloud Google/API-key flow, never the local CLI (`agy acp --login`).
        const cloudAgy = cloudTarget && p.id === "acp-antigravity";
        return {
          value: p.id,
          label: p.displayName,
          icon: getProviderIconInfo("agent", p.id, p)?.icon,
          ...(p.strings?.brandPrefix === undefined
            ? {}
            : { brandPrefix: p.strings.brandPrefix }),
          ...(p.strings?.planModeCopy === undefined
            ? {}
            : { planModeCopy: p.strings.planModeCopy }),
          ...(p.strings?.installUrl === undefined
            ? {}
            : { installUrl: p.strings.installUrl }),
          ...(cloudAgy || p.strings?.signInCommand === undefined
            ? {}
            : { signInCommand: p.strings.signInCommand }),
          ...(cloudAgy || p.strings?.signInHint === undefined
            ? {}
            : { signInHint: p.strings.signInHint }),
          ...(cloudAgy && agyCloudSignedOut ? { cloudSignIn: true } : {}),
          ...(p.id === DSH.providerId && cloudTarget ? { cloudFallbackModels: DSH.cloudModels } : {}),
          ...(p.id === "acp-hermes-agent" && hermesModels
            ? { cloudFallbackModels: hermesModels }
            : {}),
        };
      }),
    [agyCloudSignedOut, cloudTarget, providers, hermesModels],
  );

  const activeProviderCapabilities = selectedProviderInfo?.capabilities;
  const selectedProviderComposerActions =
    selectedProviderInfo?.composerActions ?? EMPTY_COMPOSER_ACTIONS;

  const supportsServiceTier =
    activeProviderCapabilities?.supportsServiceTier ?? false;
  const permissionModes: readonly PermissionMode[] =
    activeProviderCapabilities?.permissionModes ??
    DEFAULT_SUPPORTED_PERMISSION_MODES;
  const supportsPermissionModeSelection = permissionModes.length > 1;
  const routedHostCeiling = useMemo(() => {
    const hosts = hostsQuery.data;
    if (!hosts) return null;
    const routedHostId =
      executionOptionsRouting.hostId ??
      selectPrimaryHost(hosts, systemConfig.data?.primaryHostId ?? null)?.id ??
      null;
    if (routedHostId === null) return null;
    return (
      hosts.find((host) => host.id === routedHostId)?.maxPermissionMode ?? null
    );
  }, [
    executionOptionsRouting.hostId,
    hostsQuery.data,
    systemConfig.data?.primaryHostId,
  ]);
  const permissionCeiling: PermissionMode =
    executionOptionsQuery.permissionCeiling ?? routedHostCeiling ?? "full";
  const allowedPermissionModes = useMemo(
    () =>
      permissionModes.filter(
        (mode) =>
          permissionModeRank(mode) <= permissionModeRank(permissionCeiling),
      ),
    [permissionCeiling, permissionModes],
  );
  const permissionModeOptions = useMemo(
    () =>
      PERMISSION_MODE_OPTIONS.filter((option) =>
        permissionModes.includes(option.value),
      ).map((option) =>
        permissionModeRank(option.value) > permissionModeRank(permissionCeiling)
          ? {
              ...option,
              disabled: true,
              disabledReason: PERMISSION_CEILING_REASON,
            }
          : option,
      ),
    [permissionCeiling, permissionModes],
  );

  const serviceTierSupportByProvider = useMemo(() => {
    const supportByProvider: Record<string, boolean> = {};
    for (const provider of providers) {
      supportByProvider[provider.id] =
        provider.capabilities.supportsServiceTier;
    }
    return supportByProvider;
  }, [providers]);
  const serviceTierFastLabel = fastServiceTierLabel(selectedProviderInfo);

  const catalogModels = useMemo(
    () => [
      ...(cloudModels ?? hostModels ?? []),
      ...(cloudModels ? [] : (executionOptionsQuery.data?.selectedOnlyModels ?? [])),
    ],
    [cloudModels, hostModels, executionOptionsQuery.data?.selectedOnlyModels],
  );

  const {
    selectedModel,
    activeModel,
    modelOptions,
    moreModelOptions,
    reasoningLevel,
    reasoningOptions,
  } = useMemo(
    () =>
      resolveModelCatalogSelection({
        models: cloudModels ?? hostModels ?? [],
        selectedOnlyModels:
          cloudModels ? [] : executionOptionsQuery.data?.selectedOnlyModels ?? [],
        selectedModel: rawSelectedModel,
        preferredReasoningLevel,
        provider: selectedProviderInfo,
        includeUnlisted: modelCatalogIsVerified,
        formatModelLabel,
      }),
    [
      cloudModels,
      hostModels,
      executionOptionsQuery.data?.selectedOnlyModels,
      modelCatalogIsVerified,
      preferredReasoningLevel,
      rawSelectedModel,
      selectedProviderInfo,
    ],
  );
  // The Core-only Pi model is never saved as the Pi model or effort Local threads remember.
  const coreOnlySelected = piCoreOnly && selectedModel === piCoreModel;
  // Pi picks its own effort when none is sent: `none` (Pi's `off`) fails on reasoning-only models.
  const reasoningLevelIsModelDefault =
    usesStoredCreateSelections && coreOnlySelected && coreReasoning === undefined;
  const supportsUltraFast =
    supportsServiceTier &&
    activeModel?.serviceTiers?.includes("ultrafast") === true;
  // Ultra Fast is per model: a model without it runs at standard speed.
  const serviceTier = useMemo(() => {
    if (!supportsServiceTier) return undefined;
    return rawServiceTier === "ultrafast" && !supportsUltraFast
      ? "default"
      : rawServiceTier;
  }, [rawServiceTier, supportsServiceTier, supportsUltraFast]);

  const permissionMode = resolvePermissionModeSelection({
    rawPermissionMode,
    permissionModes:
      allowedPermissionModes.length > 0
        ? allowedPermissionModes
        : permissionModes,
  });
  const environmentSelectionValue = rawEnvironmentSelectionValue;
  const touchedFieldsPendingReset =
    usesLocalThreadSelections && threadResetKey !== resetKey;
  const effectiveInitialProviderSource: ExecutionInputFieldSource | undefined =
    canResolveReadyProvider &&
    readyProviderId !== undefined &&
    effectiveProviderId === readyProviderId
      ? "client-preference"
      : undefined;
  // The server must run what the composer shows for a model that moved up by itself, not the project's last settings.
  const hasMoved = rawSelectedModel !== pickedModel;
  const executionInputSources = useMemo(
    () =>
      buildExecutionInputSources({
        effectiveValues: {
          selectedProviderId: effectiveProviderId,
          selectedModel,
          serviceTier,
          reasoningLevel,
          permissionMode,
        },
        initialProviderSource: effectiveInitialProviderSource,
        scope,
        storedValues: {
          selectedProviderId: storedProviderId,
          selectedModel: hasMoved ? rawSelectedModel : storedSelectedModel,
          serviceTier: hasMoved ? (serviceTier ?? "") : storedServiceTier,
          reasoningLevel: hasMoved ? reasoningLevel : storedReasoningLevel,
          permissionMode: storedPermissionMode,
        },
        touchedFields: touchedFieldsPendingReset
          ? new Set<ThreadPromptField>()
          : touchedThreadFields,
      }),
    [
      effectiveProviderId,
      effectiveInitialProviderSource,
      hasMoved,
      permissionMode,
      rawSelectedModel,
      reasoningLevel,
      scope,
      selectedModel,
      serviceTier,
      storedPermissionMode,
      storedProviderId,
      storedReasoningLevel,
      storedSelectedModel,
      storedServiceTier,
      touchedFieldsPendingReset,
      touchedThreadFields,
    ],
  );

  const permissionModePicked = useMemo(
    () =>
      !touchedFieldsPendingReset &&
      touchedThreadFields.has("permissionMode"),
    [touchedFieldsPendingReset, touchedThreadFields],
  );

  useLayoutEffect(() => {
    if (!usesLocalThreadSelections) return;
    if (threadResetKeyRef.current !== resetKey) {
      threadResetKeyRef.current = resetKey;
      setThreadResetKey(resetKey);
      prevNextThreadSelectionsRef.current = nextThreadSelections;
      touchedThreadFieldsRef.current = new Set();
      setTouchedThreadFields((current) =>
        current.size === 0 ? current : new Set(),
      );
      localProviderSelectionsRef.current = new Map();
      setLocalProvidersUsingDefaults(new Set());
      setThreadSelections(nextThreadSelections);
      return;
    }
    const prev = prevNextThreadSelectionsRef.current;
    prevNextThreadSelectionsRef.current = nextThreadSelections;
    let touchedChanged = false;
    // A confirmed server-side change (e.g. Director modal, CLI, or another device) overrides prior composer picks.
    if (prev !== null) {
      if (
        prev.selectedProviderId &&
        nextThreadSelections.selectedProviderId &&
        prev.selectedProviderId !== nextThreadSelections.selectedProviderId
      ) {
        touchedChanged =
          touchedThreadFieldsRef.current.delete("selectedProviderId") ||
          touchedChanged;
        touchedChanged =
          touchedThreadFieldsRef.current.delete("selectedModel") ||
          touchedChanged;
        touchedChanged =
          touchedThreadFieldsRef.current.delete("reasoningLevel") ||
          touchedChanged;
        localProviderSelectionsRef.current.delete(
          nextThreadSelections.selectedProviderId,
        );
        setLocalProvidersUsingDefaults((current) => {
          if (!current.has(nextThreadSelections.selectedProviderId)) {
            return current;
          }
          const next = new Set(current);
          next.delete(nextThreadSelections.selectedProviderId);
          return next;
        });
      }
      if (
        prev.selectedModel &&
        nextThreadSelections.selectedModel &&
        prev.selectedModel !== nextThreadSelections.selectedModel
      ) {
        touchedChanged =
          touchedThreadFieldsRef.current.delete("selectedModel") ||
          touchedChanged;
      }
      if (
        prev.reasoningLevel &&
        nextThreadSelections.reasoningLevel &&
        prev.reasoningLevel !== nextThreadSelections.reasoningLevel
      ) {
        touchedChanged =
          touchedThreadFieldsRef.current.delete("reasoningLevel") ||
          touchedChanged;
      }
    }
    if (touchedChanged) {
      setTouchedThreadFields(new Set(touchedThreadFieldsRef.current));
    }
    setThreadSelections((currentSelections) =>
      syncUntouchedThreadPromptSelections({
        currentSelections,
        nextSelections: nextThreadSelections,
        touchedFields: touchedThreadFieldsRef.current,
      }),
    );
  }, [nextThreadSelections, resetKey, usesLocalThreadSelections]);

  const setSelectedProviderId = useCallback(
    (value: string) => {
      if (usesStoredCreateSelections) {
        markTouchedFields("selectedProviderId");
        if (effectiveProviderId.length > 0 && !coreOnlySelected) {
          setStoredSelectedModel(selectedModel);
          if (preferredReasoningLevel !== undefined)
            setStoredReasoningLevel(reasoningLevel);
        }
        setStoredProviderId(value);
        return;
      }
      if (value !== effectiveProviderId) {
        markTouchedFields(
          "selectedProviderId",
          "selectedModel",
          "reasoningLevel",
          "serviceTier",
        );
      } else {
        markTouchedFields(
          "selectedProviderId",
          "selectedModel",
          "reasoningLevel",
        );
      }
      if (effectiveProviderId.length > 0) {
        localProviderSelectionsRef.current.set(effectiveProviderId, {
          model: selectedModel,
          reasoningLevel,
          serviceTier: rawServiceTier,
        });
      }
      const rememberedSelection = localProviderSelectionsRef.current.get(value);
      setLocalProvidersUsingDefaults((current) => {
        const next = new Set(current);
        if (rememberedSelection) {
          next.delete(value);
        } else {
          next.add(value);
        }
        return next;
      });
      setThreadSelections((currentSelections) => ({
        ...currentSelections,
        selectedProviderId: value,
        selectedModel: rememberedSelection?.model ?? "",
        serviceTier:
          value === effectiveProviderId
            ? rawServiceTier
            : rememberedSelection?.serviceTier ?? "default",
        reasoningLevel:
          rememberedSelection?.reasoningLevel ??
          currentSelections.reasoningLevel,
      }));
    },
    [
      preferredReasoningLevel,
      effectiveProviderId,
      coreOnlySelected,
      reasoningLevel,
      selectedModel,
      setStoredReasoningLevel,
      setStoredSelectedModel,
      setStoredProviderId,
      markTouchedFields,
      rawServiceTier,
      usesStoredCreateSelections,
    ],
  );

  const setProviderModelReasoning = useCallback(
    ({
      providerId,
      model,
      reasoningLevel: nextReasoningLevel,
      serviceTier: nextServiceTier,
    }: ProviderModelReasoningSelection) => {
      const fields: ThreadPromptField[] = [
        "selectedProviderId",
        "selectedModel",
      ];
      if (
        nextReasoningLevel !== undefined ||
        providerId !== effectiveProviderId
      ) {
        fields.push("reasoningLevel");
      }
      if (
        nextServiceTier !== undefined ||
        (!usesStoredCreateSelections && effectiveProviderId !== providerId)
      ) {
        fields.push("serviceTier");
      }
      markTouchedFields(...fields);
      if (usesStoredCreateSelections) {
        if (
          effectiveProviderId.length > 0 &&
          effectiveProviderId !== providerId &&
          !coreOnlySelected
        ) {
          setStoredSelectedModel(selectedModel);
          if (preferredReasoningLevel !== undefined)
            setStoredReasoningLevel(reasoningLevel);
        }
        const toCore =
          providerId === effectiveProviderId && piCoreOnly && model === piCoreModel;
        setCorePicked(toCore);
        setCoreReasoning(toCore ? nextReasoningLevel : undefined);
        if (!toCore)
          setStoredProviderModelReasoning({
            providerId,
            model,
            reasoningLevel: nextReasoningLevel,
            serviceTier: nextServiceTier,
          });
        setStoredProviderId(providerId);
        return;
      }
      if (
        effectiveProviderId.length > 0 &&
        effectiveProviderId !== providerId
      ) {
        localProviderSelectionsRef.current.set(effectiveProviderId, {
          model: selectedModel,
          reasoningLevel,
          serviceTier: rawServiceTier,
        });
      }
      const rememberedSelection =
        localProviderSelectionsRef.current.get(providerId);
      const nextTier =
        nextServiceTier ??
        (providerId === effectiveProviderId
          ? rawServiceTier
          : rememberedSelection?.serviceTier ?? "default");
      const resolvedReasoningLevel =
        nextReasoningLevel ??
        (providerId === effectiveProviderId
          ? preferredReasoningLevel === undefined
            ? undefined
            : reasoningLevel
          : rememberedSelection?.reasoningLevel ?? reasoningLevel);
      localProviderSelectionsRef.current.set(providerId, {
        model,
        reasoningLevel: resolvedReasoningLevel,
        serviceTier: nextTier,
      });
      setLocalProvidersUsingDefaults((current) => {
        if (resolvedReasoningLevel === undefined) return current;
        if (!current.has(providerId)) return current;
        const next = new Set(current);
        next.delete(providerId);
        return next;
      });
      setThreadSelections((currentSelections) => ({
        ...currentSelections,
        selectedProviderId: providerId,
        selectedModel: model,
        reasoningLevel: resolvedReasoningLevel,
        serviceTier: nextTier,
      }));
    },
    [
      preferredReasoningLevel,
      effectiveProviderId,
      coreOnlySelected,
      piCoreModel,
      piCoreOnly,
      reasoningLevel,
      selectedModel,
      setStoredProviderId,
      setStoredProviderModelReasoning,
      setStoredReasoningLevel,
      setStoredSelectedModel,
      markTouchedFields,
      rawServiceTier,
      usesStoredCreateSelections,
    ],
  );

  const setSelectedModel = useCallback(
    (value: string) => {
      markTouchedFields("selectedModel");
      const nextModel =
        (cloudModels ?? hostModels)?.find(
          (model) => model.model === value,
        ) ??
        executionOptionsQuery.data?.selectedOnlyModels.find(
          (model) => model.model === value,
        );
      // Nothing picked yet: keep it unset so the new model's default applies (#656).
      const nextReasoningLevel =
        preferredReasoningLevel === undefined
          ? undefined
          : resolveModelReasoningLevel(nextModel, reasoningLevel, selectedProviderInfo);
      if (usesStoredCreateSelections) {
        setCorePicked(piCoreOnly && value === piCoreModel);
        setCoreReasoning(undefined);
        if (piCoreOnly && value === piCoreModel) return;
        setStoredProviderModelReasoning({
          providerId: effectiveProviderId,
          model: value,
          reasoningLevel: nextReasoningLevel,
        });
        return;
      }
      setLocalProvidersUsingDefaults((current) => {
        if (nextReasoningLevel === undefined) return current;
        if (!current.has(effectiveProviderId)) return current;
        const next = new Set(current);
        next.delete(effectiveProviderId);
        return next;
      });
      localProviderSelectionsRef.current.set(effectiveProviderId, {
        model: value,
        reasoningLevel: nextReasoningLevel,
        serviceTier: rawServiceTier,
      });
      setThreadSelections((currentSelections) => ({
        ...currentSelections,
        selectedModel: value,
        reasoningLevel: nextReasoningLevel,
      }));
    },
    [
      effectiveProviderId,
      cloudModels,
      hostModels,
      executionOptionsQuery.data?.selectedOnlyModels,
      piCoreModel,
      piCoreOnly,
      preferredReasoningLevel,
      reasoningLevel,
      selectedProviderInfo,
      markTouchedFields,
      rawServiceTier,
      setStoredProviderModelReasoning,
      usesStoredCreateSelections,
    ],
  );
  const setServiceTier = useCallback(
    (value: ServiceTier | undefined) => {
      markTouchedFields("serviceTier");
      if (usesStoredCreateSelections) {
        setStoredServiceTier(value ?? "");
        return;
      }
      setThreadSelections((currentSelections) =>
        updateThreadPromptSelections({
          currentSelections,
          field: "serviceTier",
          value,
        }),
      );
    },
    [markTouchedFields, setStoredServiceTier, usesStoredCreateSelections],
  );
  const setReasoningLevel = useCallback(
    (value: ReasoningLevel) => {
      markTouchedFields("reasoningLevel");
      if (usesStoredCreateSelections) {
        if (coreOnlySelected) setCoreReasoning(value);
        else setStoredReasoningLevel(value);
        return;
      }
      setLocalProvidersUsingDefaults((current) => {
        if (!current.has(effectiveProviderId)) return current;
        const next = new Set(current);
        next.delete(effectiveProviderId);
        return next;
      });
      localProviderSelectionsRef.current.set(effectiveProviderId, {
        model: selectedModel,
        reasoningLevel: value,
        serviceTier: rawServiceTier,
      });
      setThreadSelections((currentSelections) =>
        updateThreadPromptSelections({
          currentSelections,
          field: "reasoningLevel",
          value,
        }),
      );
    },
    [
      coreOnlySelected,
      effectiveProviderId,
      markTouchedFields,
      selectedModel,
      setStoredReasoningLevel,
      rawServiceTier,
      usesStoredCreateSelections,
    ],
  );
  const setPermissionMode = useCallback(
    (value: PermissionMode) => {
      markTouchedFields("permissionMode");
      if (usesStoredCreateSelections) {
        setStoredPermissionMode(value);
        return;
      }
      setThreadSelections((currentSelections) =>
        updateThreadPromptSelections({
          currentSelections,
          field: "permissionMode",
          value,
        }),
      );
    },
    [markTouchedFields, setStoredPermissionMode, usesStoredCreateSelections],
  );
  const setEnvironmentSelectionValue = useCallback(
    (value: string) => {
      if (scope === "new-thread") {
        const parsed = parseEnvironmentValue(value);
        if (parsed?.type === "reuse") {
          setRootComposeReuseValue(value);
          return;
        }
        setRootComposeReuseValue(null);
        setStoredEnvironmentSelectionValue(value);
        return;
      }
      markTouchedFields("environmentSelectionValue");
      setThreadSelections((currentSelections) =>
        updateThreadPromptSelections({
          currentSelections,
          field: "environmentSelectionValue",
          value,
        }),
      );
    },
    [
      markTouchedFields,
      scope,
      setRootComposeReuseValue,
      setStoredEnvironmentSelectionValue,
    ],
  );
  const clearReuseEnvironment = useCallback(() => {
    if (scope !== "new-thread") return;
    setRootComposeReuseValue(null);
  }, [scope, setRootComposeReuseValue]);

  return {
    executionOptionsRouting,
    selectedProviderId: effectiveProviderId,
    selectedProviderInfo,
    setSelectedProviderId,
    setProviderModelReasoning,
    providers,
    providerOptions,
    hasMultipleProviders,
    selectedProviderDisplayName:
      selectedProviderInfo?.displayName ?? effectiveProviderId,
    selectedProviderComposerActions,
    selectedModel,
    setSelectedModel,
    serviceTier,
    setServiceTier,
    reasoningLevel,
    reasoningLevelIsModelDefault,
    setReasoningLevel,
    permissionMode,
    setPermissionMode,
    environmentSelectionValue,
    setEnvironmentSelectionValue,
    clearReuseEnvironment,
    activeModel,
    catalogModels,
    modelOptions,
    moreModelOptions,
    isLoadingModels,
    modelLoadFailed,
    modelLoadError,
    modelCatalogIsVerified,
    reasoningOptions,
    permissionModeOptions,
    supportsPermissionModeSelection,
    permissionModeIsVerified: executionOptionsQuery.isVerified,
    supportsServiceTier,
    supportsUltraFast,
    serviceTierSupportByProvider,
    serviceTierFastLabel,
    executionInputSources,
    permissionModePicked,
  };
}
