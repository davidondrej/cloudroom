import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEventHandler,
  type ReactElement,
  type ReactNode,
} from "react";
import type { SystemExecutionOptionsModelLoadError } from "@cloudroom/server-contract";
import { DSH, type ModelInfo, type ReasoningLevel, type ServiceTier } from "@cloudroom/domain";
import { useQueryClient } from "@tanstack/react-query";
import { useAtomValue } from "jotai";
import { useInRouterContext, useNavigate } from "react-router";
import { formatModelId } from "@/cloud/cloud-api";
import { isPhoneRelay } from "@/cloud/phone-relay";
import { getSettingsRoutePath } from "@cloudroom/client-core";
import {
  stripModelBrandPrefix,
  type ProviderPickerOption,
} from "./model-brand-prefix";
import { MAX_MOVED_UP, modelPicksAtom, mostUsedModels } from "@/lib/model-usage";
import { fastServiceTierLabel } from "@/lib/composer/labels";
import { showUltraEffortsAtom, withoutHiddenUltraEfforts } from "@/lib/ultra-efforts";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { COARSE_POINTER_ICON_SIZE_SHRINK_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@cloudroom/shared-ui/popover";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@cloudroom/shared-ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import { LIST_HOVER_TRANSITION } from "@cloudroom/shared-ui/motion";
import {
  MENU_ITEM_LAST_HOVERED_CLASS,
  MenuHoverProvider,
  useMenuItemHover,
} from "@cloudroom/shared-ui/menu-item-hover";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  prefetchSystemExecutionOptions,
  usePickerExecutionOptions,
  useSystemConfig,
  type ExecutionOptionsRouting,
} from "@/hooks/queries/system-queries";
import {
  resolveModelCatalogSelection,
  resolveModelReasoningLevel,
} from "@/hooks/thread-creation-options/model-catalog-selection";
import { useLockedModels } from "@/hooks/queries/cloudroom-queries";
import { isLiteWindow } from "@/hooks/useLiteMode";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { FLOATING_DRAWER_CLASS_NAME } from "@cloudroom/shared-ui/responsive-overlay";
import {
  OPTION_BASE_CLASS_NAME,
  OPTION_INTERACTIVE_CLASS_NAME,
  OPTION_MUTED_CLASS_NAME,
  OPTION_TRIGGER_CONTENT_CLASS_NAME,
} from "@cloudroom/shared-ui/option-display";
import { Shine } from "@cloudroom/shared-ui/shine";
import { type PickerOption } from "./OptionPicker";
import { ModelPickerHarnessStrip, useEdgeFade } from "./ModelPickerHarnessStrip";
import {
  UncensoredGateDialog,
  checkLockedModel,
  checkUncensoredGate,
  type UncensoredGateState,
} from "./UncensoredGateDialog";
import { ModelInfoHoverTrigger } from "./ModelInfoHoverCard";
import { PickerLoadingRows } from "./PickerLoadingRows";
import {
  HermesStarting,
  MissingModelsNote,
  ModelUnavailable,
  refreshLoginModels,
  useRoutedHostId,
} from "./ModelUnavailable";
import { HermesAccounts, hermesLogo } from "./HermesAccounts";
import { isLocalCapableProvider, LocalModelInstaller } from "./LocalModelInstaller";
import {
  AntigravityCloudDialog,
  type AntigravityCloudDialogMode,
} from "@/components/AntigravityCloudLogin";
import { useProviderLogin } from "@/components/settings/ProviderLoginButton";
import { appToast } from "@/components/ui/app-toast";
import { sdk } from "@/lib/net/sdk";
import { isLocalModel, type ModelPickerOption } from "./model-picker-option";
import { searchPickerOptions } from "./picker-search";
import { useResetPickerScroll } from "./useResetPickerScroll";
import { formatModelLoadErrorText } from "./model-load-error-message";
import {
  useAppCommandContext,
  useAppCommandHandler,
  useAppCommandShortcut,
  useIndexedAppCommandHandlers,
} from "@/components/commands/AppCommandProvider";
import {
  AppCommandShortcutHint,
  AppCommandShortcutPill,
} from "@/components/commands/AppCommandShortcutHint";
import {
  isEditableKeyboardTarget,
  type AppShortcutPresentation,
} from "@/lib/settings/shortcuts";
import { useOptionalPaneContext } from "@/views/thread-detail/PaneContext";
import {
  ownsModelPickerCycleChord,
  resolveModelPickerToggle,
  type ModelPickerScope,
} from "./modelPickerToggle";
import {
  cycleReasoningValue,
  nextCycleValue,
  previousCycleValue,
} from "./modelPickerCycle";

interface ModelLabelParts {
  base: string;
  tag: string | null;
}

interface ResolvedProviderPreview {
  providerId: string;
  model: string;
  reasoningLevel: ReasoningLevel;
  supportsServiceTier: boolean;
}

export interface ModelReasoningPickerSelection {
  providerId: string;
  model: string;
  /** Preview-calculated effort for optimistic UI; kept separate from an explicit user choice. */
  previewReasoningLevel?: ReasoningLevel;
  /** Explicit user effort choice (or explicit null reset); omitted when the user only picked a model. */
  reasoningLevel?: ReasoningLevel | null;
}

const FAILED_TO_LOAD_MODELS_LABEL = "Failed to load models";
const EMPTY_MODEL_OPTIONS: readonly ModelPickerOption[] = [];
const preserveModelLabel = (displayName: string): string => displayName;
const MODEL_CYCLE_COMMANDS = [
  "modelPicker.cycleModel",
  "modelPicker.cycleModelBackward",
] as const;
const PROVIDER_CYCLE_COMMANDS = [
  "modelPicker.cycleProvider",
  "modelPicker.cycleProviderBackward",
] as const;
const REASONING_CYCLE_COMMANDS = [
  "modelPicker.cycleReasoning",
  "modelPicker.cycleReasoningBackward",
] as const;

const MODEL_SEARCH_MIN_OPTIONS = 5;
const FIVE_MODEL_ROWS =
  "max-h-[calc(5*var(--model-row-height))] [&>button]:h-(--model-row-height) [&>button]:shrink-0";
// The chat input's own surface: no outline, a soft shadow.
const QUIET_SURFACE_CLASS_NAME = "rounded-xl border-0 bg-composer shadow-message";

const COMPACT_SHEET_PADDING_CLASS_NAME =
  "px-3.5 pt-0 pb-[max(1.5rem,env(safe-area-inset-bottom))]";
const COMPACT_ROW_CLASS_NAME = "min-h-[42px] rounded-[15px] px-3.5";
const COMPACT_SELECTED_ROW_CLASS_NAME = "bg-composer font-medium shadow-message";

function splitModelLabelTag(label: string): ModelLabelParts {
  const match = label.match(/^(.*\S)\s*\(([^()]+)\)$/u);
  if (match) {
    return { base: match[1], tag: match[2] };
  }
  const suffixMatch = label.match(/^(.*\S)\s+(Abliterated|Uncensored)$/u);
  if (suffixMatch) {
    return { base: suffixMatch[1], tag: suffixMatch[2] };
  }
  return { base: label, tag: null };
}

type ModelNavRow =
  | { kind: "model"; option: ModelPickerOption }
  | { kind: "more-toggle" };

const FLASH_1214 = "uncensored/deepseek-v4-1-flash-1214-uncensored";
const GLM_5_4 = "uncensored/glm-5-4-uncensored";
const GLM_5_4_NEW_UNTIL = Date.parse("2027-01-02T21:00:00Z");

function modelNewUntil(option: ModelPickerOption): number | null {
  const parsed = option.modelInfo?.newUntil ? Date.parse(option.modelInfo.newUntil) : Number.NaN;
  if (Number.isFinite(parsed)) return parsed;
  return option.value === GLM_5_4 ? GLM_5_4_NEW_UNTIL : null;
}

function isSelfhostedUncensoredModel(option: ModelPickerOption): boolean {
  return Boolean(option.modelInfo?.selfhosted) || option.value === FLASH_1214;
}

/**
 * Uncensored picker order (David, 2026-12-27):
 * 1. Self-hosted models (our own inference, e.g. DeepSeek 1214) stay on top.
 * 2. One slot for the user's #1 most-used remaining model (defaults to the first non-NEW catalog model, Kimi).
 * 3. Active NEW models (e.g. GLM 5.4 while `newUntil` is active), for both new and existing users.
 * 4. Remaining most-used models, then the rest of the catalog so unused models drift down once NEW ends.
 */
export function buildUncensoredModelNavRows({
  modelOptions,
  moreModelOptions,
  showMoreModels,
  mostUsed = [],
  now = Date.now(),
}: {
  modelOptions: readonly ModelPickerOption[];
  moreModelOptions: readonly ModelPickerOption[];
  showMoreModels: boolean;
  mostUsed?: readonly string[];
  now?: number;
}): ModelNavRow[] {
  const all = [...modelOptions, ...moreModelOptions];
  const isNew = (option: ModelPickerOption) => {
    const until = modelNewUntil(option);
    return until !== null && now < until;
  };
  const own = modelOptions.filter((option) => option.value === "");
  const selfhosted = all.filter(
    (option) => option.value !== "" && isSelfhostedUncensoredModel(option),
  );
  const taken = new Set<ModelPickerOption>([...own, ...selfhosted]);
  const findAvailable = (id: string) =>
    all.find((option) => option.value === id && !taken.has(option));

  const second =
    mostUsed
      .map(findAvailable)
      .find((option): option is ModelPickerOption => Boolean(option)) ??
    modelOptions.find((option) => !taken.has(option) && !isNew(option));
  if (second) taken.add(second);

  const fresh = all.filter((option) => !taken.has(option) && isNew(option));
  for (const option of fresh) taken.add(option);

  const otherMostUsed: ModelPickerOption[] = [];
  for (const id of mostUsed) {
    const found = findAvailable(id);
    if (!found) continue;
    taken.add(found);
    otherMostUsed.push(found);
  }

  const toRow = (option: ModelPickerOption): ModelNavRow => ({
    kind: "model",
    option,
  });
  const rows = [
    ...own,
    ...selfhosted,
    ...(second ? [second] : []),
    ...fresh,
    ...otherMostUsed,
    ...modelOptions.filter((option) => !taken.has(option)),
  ].map(toRow);
  const more = moreModelOptions.filter((option) => !taken.has(option));
  if (more.length === 0) return rows;

  rows.push({ kind: "more-toggle" });
  if (showMoreModels) rows.push(...more.map(toRow));
  return rows;
}

export function buildModelNavRows({
  modelOptions,
  moreModelOptions,
  isSearching,
  showMoreModels,
  mostUsed = [],
}: {
  modelOptions: readonly ModelPickerOption[];
  moreModelOptions: readonly ModelPickerOption[];
  isSearching: boolean;
  showMoreModels: boolean;
  /** Model ids the user picks most, in order: the first few it offers are listed first, even from More models. */
  mostUsed?: readonly string[];
}): ModelNavRow[] {
  const toRow = (option: ModelPickerOption): ModelNavRow => ({
    kind: "model",
    option,
  });
  // A row without a model id, like "All models", is the caller's own: it stays first.
  const isOwn = (option: ModelPickerOption) => option.value === "";
  // Search keeps its own ranking.
  const top = isSearching
    ? []
    : mostUsed
        .flatMap(
          (id) =>
            [...modelOptions, ...moreModelOptions].find((o) => o.value === id) ??
            [],
        )
        .slice(0, MAX_MOVED_UP);
  // Local models come next: among hundreds of models they are otherwise hard to find.
  const isLocal = (option: ModelPickerOption) =>
    isLocalModel(option) && !top.includes(option);
  const isRest = (option: ModelPickerOption) =>
    !isLocalModel(option) && !isOwn(option) && !top.includes(option);
  const rows = [
    ...modelOptions.filter(isOwn),
    ...top,
    ...modelOptions.filter(isLocal),
    ...moreModelOptions.filter(isLocal),
    ...modelOptions.filter(isRest),
  ].map(toRow);
  const more = moreModelOptions.filter(isRest);
  if (isSearching) return [...rows, ...more.map(toRow)];
  if (more.length === 0) return rows;

  rows.push({ kind: "more-toggle" });
  if (showMoreModels) rows.push(...more.map(toRow));
  return rows;
}

interface ModelReasoningPickerProps {
  providerRouting?: ExecutionOptionsRouting;
  providerOptions: readonly ProviderPickerOption[];
  selectedProviderId: string;
  onSelectedProviderChange?: (value: string) => void;
  onProviderPreviewResolved?: (value: ResolvedProviderPreview) => void;
  requireVerifiedProviderPreview?: boolean;
  hasMultipleProviders: boolean;
  modelValue: string | null;
  /** Additional choices for a harness, including targets available without a local model catalog. */
  extendModelOptions?: (
    providerId: string,
    models: readonly ModelPickerOption[],
    moreModels: readonly ModelPickerOption[],
  ) => readonly ModelPickerOption[];
  modelOptions: readonly ModelPickerOption[];
  moreModelOptions?: readonly ModelPickerOption[];
  modelIsLoading?: boolean;
  modelLoadFailed?: boolean;
  modelLoadError?: SystemExecutionOptionsModelLoadError | null;
  onModelChange: (value: string) => void;
  formatModelLabel?: (displayName: string) => string;
  reasoningValue: ReasoningLevel;
  reasoningOptions: readonly PickerOption<ReasoningLevel>[];
  onReasoningChange: (value: ReasoningLevel) => void;
  serviceTier: ServiceTier | undefined;
  onServiceTierChange: (tier: ServiceTier) => void;
  showServiceTiers: boolean;
  /** The selected model also offers Ultra Fast. */
  showUltraFast?: boolean;
  commandShortcutsEnabled?: boolean;
  serviceTierSupportByProvider?: Record<string, boolean>;
  className?: string;
  fastModeLabel?: string;
  muted?: boolean;
  modal?: boolean;
  align?: "start" | "center" | "end";
  disabled?: boolean;
  /** True while the thread is switching to another harness or starting a new Cloud session. */
  switching?: boolean;
  /** When set, switching to another harness is disabled with this reason (e.g. thread busy). */
  providerSwitchDisabledReason?: string | undefined;
  /** When set, picking a different model on the current harness is disabled with this reason. */
  modelSwitchDisabledReason?: string | undefined;
  lockModelSelection?: boolean;
  /**
   * An existing thread's picker: every model pick, on any provider tab, reports the provider too.
   * Picking another provider switches the thread's harness in place (ADR 0211).
   */
  onSelectModel?: (selection: ModelReasoningPickerSelection) => void;
  /** A caller's own choice after the harnesses (Loops: Jev, which runs no agent). Picking it closes the picker. */
  extraChoice?: ExtraChoice;
  /** Hide local-only models and local downloads (used on Cloud threads). */
  hideLocalOnly?: boolean;
  /** Drops the effort's hover arrows and the room they and the longest level keep. */
  hideEffortSteps?: boolean;
  /** The caller's own button opens the picker, with no model and effort split (the plan-limit card). */
  customTrigger?: ReactElement;
}

interface ExtraChoice {
  label: string;
  icon: ComponentType<{ className?: string }>;
  onSelect: () => void;
}

export function ModelReasoningPicker({
  providerOptions,
  providerRouting,
  selectedProviderId,
  onSelectedProviderChange,
  onProviderPreviewResolved,
  requireVerifiedProviderPreview = false,
  hasMultipleProviders,
  modelValue,
  extendModelOptions,
  modelOptions,
  moreModelOptions = [],
  modelIsLoading = false,
  modelLoadFailed = false,
  modelLoadError,
  onModelChange,
  formatModelLabel,
  reasoningValue,
  reasoningOptions: allReasoningOptions,
  onReasoningChange,
  serviceTier,
  onServiceTierChange,
  showServiceTiers,
  showUltraFast = false,
  commandShortcutsEnabled = true,
  serviceTierSupportByProvider,
  className,
  fastModeLabel,
  muted,
  modal = true,
  align = "start",
  disabled,
  switching = false,
  providerSwitchDisabledReason,
  modelSwitchDisabledReason,
  lockModelSelection = false,
  onSelectModel,
  extraChoice,
  hideLocalOnly = false,
  hideEffortSteps = false,
  customTrigger,
}: ModelReasoningPickerProps) {
  const showUltraEfforts = useAtomValue(showUltraEffortsAtom);
  const reasoningOptions = useMemo(
    () => withoutHiddenUltraEfforts(allReasoningOptions, reasoningValue, showUltraEfforts),
    [allReasoningOptions, reasoningValue, showUltraEfforts],
  );
  const isCompactViewport = useIsCompactViewport();
  const inRouter = useInRouterContext();
  const [open, setOpen] = useState(false);
  const [effortOpen, setEffortOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const registeredToggleShortcut = useAppCommandShortcut("modelPicker.toggle");
  const toggleShortcut = commandShortcutsEnabled
    ? registeredToggleShortcut
    : null;
  const registeredReasoningShortcut = useAppCommandShortcut(
    "modelPicker.cycleReasoning",
  );
  const reasoningShortcut = commandShortcutsEnabled
    ? registeredReasoningShortcut
    : null;
  const registeredReasoningBackwardShortcut = useAppCommandShortcut(
    "modelPicker.cycleReasoningBackward",
  );
  const reasoningBackwardShortcut = commandShortcutsEnabled
    ? registeredReasoningBackwardShortcut
    : null;
  const [searchQuery, setSearchQuery] = useState("");
  const listRef = useResetPickerScroll<HTMLDivElement>(searchQuery);
  const listFade = useEdgeFade(listRef, "y");
  const [activeIndex, setActiveIndex] = useState(-1);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const activeHarnessRef = useRef<HTMLButtonElement>(null);
  const isSearching = searchQuery.trim().length > 0;
  const navId = useId();
  const listboxId = `${navId}-listbox`;
  const optionDomId = (index: number) => `${navId}-opt-${index}`;

  const [previewProviderId, setPreviewProviderId] = useState<string | null>(
    null,
  );
  const [showMoreModels, setShowMoreModels] = useState(false);
  const [showLocalInstaller, setShowLocalInstaller] = useState(false);
  const [trackedSelectedProviderId, setTrackedSelectedProviderId] =
    useState(selectedProviderId);

  if (trackedSelectedProviderId !== selectedProviderId) {
    setTrackedSelectedProviderId(selectedProviderId);
    setPreviewProviderId(null);
    setShowMoreModels(false);
    setShowLocalInstaller(false);
    setSearchQuery("");
    setActiveIndex(-1);
  }

  const activeProviderId = previewProviderId ?? selectedProviderId;

  const selectedProvider = providerOptions.find(
    (p) => p.value === selectedProviderId,
  );
  const ProviderIcon = selectedProvider?.icon;
  const visibleModelOptions = useMemo(
    () => (hideLocalOnly ? modelOptions.filter((option) => !option.localOnly) : modelOptions),
    [hideLocalOnly, modelOptions],
  );
  const visibleMoreModelOptions = useMemo(
    () => (hideLocalOnly ? moreModelOptions.filter((option) => !option.localOnly) : moreModelOptions),
    [hideLocalOnly, moreModelOptions],
  );
  const selectedOptions =
    extendModelOptions?.(selectedProviderId, visibleModelOptions, visibleMoreModelOptions) ?? visibleModelOptions;
  const selectedModelOption =
    selectedOptions.find((m) => m.value === modelValue) ??
    modelOptions.find((m) => m.value === modelValue);
  const selectedModelLabel = selectedModelOption?.label ?? (modelValue ? formatModelId(modelValue) : "");
  const hasSelectedModel = selectedModelLabel.trim().length > 0;
  const selectedProviderLabel = selectedProvider?.label ?? selectedProviderId;
  const selectedModelLoadErrorMatches =
    modelLoadError?.providerId === selectedProviderId;
  const selectedModelLoadFailed =
    modelLoadFailed || selectedModelLoadErrorMatches;
  const canSwitchProviders =
    hasMultipleProviders &&
    (onSelectedProviderChange !== undefined || onSelectModel !== undefined) &&
    providerOptions.length > 1;
  const queryClient = useQueryClient();
  // Signs in on the machine that checks models (in a Cloud thread, this Mac),
  // then reloads them. It lives here because the popover closes for its drawer.
  const loginProviderId = useRef<string | null>(null);
  const loginHostId = useRoutedHostId(providerRouting, open);
  const providerLogin = useProviderLogin(
    loginHostId,
    (silent) => {
      if (loginProviderId.current === null) return;
      if (loginProviderId.current === "pi" && !silent) {
        setPreviewProviderId("pi");
        setOpen(true);
      }
      return refreshLoginModels(
        queryClient,
        loginProviderId.current,
        providerRouting,
        hideLocalOnly,
      );
    },
  );
  // Each machine reports its own login command, as in Settings: Pi's runs the
  // bundled Pi when `pi` isn't on PATH. The static one is only a fallback.
  // Only the latest lookup may start a login, and none after unmount.
  const signInLookup = useRef<AbortController | null>(null);
  const startLogin = useRef(providerLogin.start);
  useEffect(() => {
    startLogin.current = providerLogin.start;
  });
  useEffect(() => () => signInLookup.current?.abort(), []);
  const signIn = useCallback((providerId: string, fallback: string, label: string) => {
    setOpen(false);
    loginProviderId.current = providerId;
    signInLookup.current?.abort();
    signInLookup.current = null;
    const hostId = loginHostId;
    if (hostId === null) return startLogin.current(providerId, fallback, label);
    const lookup = new AbortController();
    signInLookup.current = lookup;
    void sdk.system
      .providerStates({ hostId, providerId, signal: lookup.signal })
      .then(
        ({ providers }) => providers.find((p) => p.providerId === providerId),
        () => undefined,
      )
      .then((state) => {
        if (lookup.signal.aborted || signInLookup.current !== lookup) return;
        signInLookup.current = null;
        if (state?.status === "not_installed") {
          appToast.error(`Install ${label} first, then sign in.`);
        } else {
          startLogin.current(providerId, state?.loginCommand ?? fallback, label, hostId, state?.loginOptions);
        }
      });
  }, [loginHostId, setOpen]);
  const prefetchRoutingEnvironmentId = providerRouting?.environmentId;
  const prefetchRoutingHostId = providerRouting?.hostId;
  const prefetchRoutingProjectId = providerRouting?.projectId;
  const prefetchRoutingCloud = providerRouting?.cloud;
  const siblingIdsKey = providerOptions
    .map((option) => option.value)
    .filter((id) => id !== selectedProviderId)
    .join("\0");
  useEffect(() => {
    if (!open || !canSwitchProviders || siblingIdsKey.length === 0 || isLiteWindow()) {
      return;
    }
    prefetchSystemExecutionOptions(queryClient, {
      routing: {
        environmentId: prefetchRoutingEnvironmentId,
        hostId: prefetchRoutingHostId,
        projectId: prefetchRoutingProjectId,
        cloud: prefetchRoutingCloud,
      },
      providerIds: siblingIdsKey.split("\0"),
    });
  }, [
    canSwitchProviders,
    open,
    prefetchRoutingCloud,
    prefetchRoutingEnvironmentId,
    prefetchRoutingHostId,
    prefetchRoutingProjectId,
    queryClient,
    siblingIdsKey,
  ]);
  const hasAlternateSelectionPath =
    selectedOptions.length > 0 ||
    (selectedModelLoadErrorMatches && canSwitchProviders);
  const selectedModelLoadErrorText =
    selectedModelLoadErrorMatches && modelLoadError
      ? formatModelLoadErrorText({
          error: modelLoadError,
          providerLabel: selectedProviderLabel,
        })
      : "Could not load models.";
  const triggerModelLabel = modelIsLoading
    ? "Loading models..."
    : hasSelectedModel
      ? stripModelBrandPrefix(selectedModelLabel, selectedProvider?.brandPrefix)
      : selectedModelLoadFailed
        ? hasAlternateSelectionPath
          ? "Select model"
          : FAILED_TO_LOAD_MODELS_LABEL
        : selectedOptions.length === 0
          ? canSwitchProviders
            ? "Select model"
            : selectedProvider?.signInCommand || selectedProvider?.cloudSignIn
              ? `Sign in to ${selectedProviderLabel}`
              : "No models available"
          : "Select model";
  const triggerModelValueIsDestructive =
    triggerModelLabel === FAILED_TO_LOAD_MODELS_LABEL;
  const { base: triggerModelBase, tag: triggerModelTag } =
    splitModelLabelTag(triggerModelLabel);

  const effectiveDisabled = Boolean(disabled || switching);
  const selectedReasoningOption = reasoningOptions.find(
    (r) => r.value === reasoningValue,
  );
  const reasoningLabel = selectedReasoningOption?.label ?? "Effort";
  const showEffortControl =
    !switching &&
    hasSelectedModel &&
    !modelIsLoading &&
    reasoningOptions.length > 1;
  if (open && effectiveDisabled) {
    setOpen(false);
  }
  if (effortOpen && (!showEffortControl || effectiveDisabled)) {
    setEffortOpen(false);
  }
  if (previewProviderId !== null && providerSwitchDisabledReason) {
    setPreviewProviderId(null);
    setShowMoreModels(false);
    setShowLocalInstaller(false);
    setSearchQuery("");
    setActiveIndex(-1);
  }
  if (showLocalInstaller && modelSwitchDisabledReason) {
    setShowLocalInstaller(false);
  }

  const isPreviewing =
    previewProviderId !== null && previewProviderId !== selectedProviderId;
  const previewQuery = usePickerExecutionOptions({
    enabled: isPreviewing,
    ...providerRouting,
    providerId: isPreviewing ? previewProviderId : undefined,
  });
  const activeProvider = providerOptions.find((p) => p.value === activeProviderId);
  const previewError = previewQuery.data?.modelLoadError;
  const cloudModels = !isPreviewing || activeProviderId === DSH.providerId ||
    (previewError?.providerId === activeProviderId && previewError.code === "missing_executable")
    ? activeProvider?.cloudFallbackModels
    : undefined;
  const previewCatalogIsVerified =
    isPreviewing &&
    previewQuery.isVerified &&
    (previewError === null || cloudModels !== undefined);
  const previewSelectionBlocked =
    requireVerifiedProviderPreview && isPreviewing && !previewCatalogIsVerified;

  const previewProvider = useMemo(
    () =>
      isPreviewing
        ? previewQuery.data?.providers.find(
            (provider) => provider.id === previewProviderId,
          )
        : undefined,
    [isPreviewing, previewProviderId, previewQuery.data?.providers],
  );
  const previewSelection = useMemo(
    () =>
      isPreviewing
        ? resolveModelCatalogSelection({
            models: cloudModels ?? (hideLocalOnly
              ? (previewQuery.data?.models ?? []).filter((model) => !model.localOnly)
              : previewQuery.data?.models ?? []),
            selectedOnlyModels: hideLocalOnly
              ? (previewQuery.data?.selectedOnlyModels ?? []).filter((model) => !model.localOnly)
              : (previewQuery.data?.selectedOnlyModels ?? []),
            selectedModel: "",
            preferredReasoningLevel: reasoningValue,
            provider: previewProvider,
            formatModelLabel: formatModelLabel ?? preserveModelLabel,
          })
        : null,
    [
      formatModelLabel,
      cloudModels,
      hideLocalOnly,
      isPreviewing,
      previewProvider,
      previewQuery.data?.models,
      previewQuery.data?.selectedOnlyModels,
      reasoningValue,
    ],
  );
  const previewMoreModelOptions =
    previewSelection?.moreModelOptions ?? visibleMoreModelOptions;
  useEffect(() => {
    if (
      !previewCatalogIsVerified ||
      !previewProviderId ||
      !previewSelection?.selectedModel
    ) {
      return;
    }
    const provider = previewQuery.data?.providers.find(
      (candidate) => candidate.id === previewProviderId,
    );
    onProviderPreviewResolved?.({
      providerId: previewProviderId,
      model: previewSelection.selectedModel,
      reasoningLevel: previewSelection.reasoningLevel,
      supportsServiceTier: provider?.capabilities.supportsServiceTier ?? false,
    });
  }, [
    onProviderPreviewResolved,
    previewCatalogIsVerified,
    previewProviderId,
    previewQuery.data?.providers,
    previewSelection,
  ]);
  const activeModelLoadError = cloudModels ? null : (isPreviewing ? previewError : modelLoadError) ?? null;
  const activeProviderLabel = activeProvider?.label ?? activeProviderId;
  const activeModelLoadErrorMatches =
    activeModelLoadError?.providerId === activeProviderId;
  const activeModelLoadFailed = isPreviewing
    ? previewQuery.isError || activeModelLoadErrorMatches
    : modelLoadFailed || activeModelLoadErrorMatches;
  const canRestartModelDiscovery =
    activeModelLoadErrorMatches && activeModelLoadError?.canRestart === true;
  const baseOptions = canRestartModelDiscovery
    ? EMPTY_MODEL_OPTIONS
    : previewSelection?.modelOptions ?? visibleModelOptions;
  const activeModelOptions = isPreviewing || canRestartModelDiscovery
    ? extendModelOptions?.(activeProviderId, baseOptions, previewMoreModelOptions) ?? baseOptions
    : selectedOptions;
  const activeModelIsLoading =
    (isPreviewing ? !cloudModels && previewQuery.isLoading : modelIsLoading) &&
    !(extendModelOptions && activeModelOptions.length > 0);
  const activeMoreModelOptions =
    previewSelectionBlocked || canRestartModelDiscovery
      ? EMPTY_MODEL_OPTIONS
      : previewMoreModelOptions;
  const hasActiveModelOptions = activeModelOptions.length > 0 ||
    (activeProviderId === "pi" && activeMoreModelOptions.length > 0);
  const checkingPi = activeProviderId === "pi" && providerLogin.checkingPi;
  const allowLocalDownloads = !hideLocalOnly && !cloudModels && isLocalCapableProvider(activeProviderId);
  const isHermes = activeProviderId === "acp-hermes-agent";
  const hermesDefaultOnly =
    isHermes &&
    activeModelOptions.length === 1 &&
    activeMoreModelOptions.length === 0 &&
    activeModelOptions[0]?.value === "acp-default" &&
    activeModelOptions[0]?.label === "Agent default";
  const isShowingModelError =
    !activeModelIsLoading && !hasActiveModelOptions && activeModelLoadFailed;
  const showProviderTabs =
    // A caller's extra choice lives in the strip, so it shows even with one harness.
    canSwitchProviders || extraChoice !== undefined;

  const activeBrandPrefix = activeProvider?.brandPrefix;
  const filteredModelOptions = useMemo(() => {
    if (!isSearching) {
      return activeModelOptions;
    }
    return searchPickerOptions({
      options: [...activeModelOptions, ...activeMoreModelOptions],
      query: searchQuery,
      getLabel: (option) =>
        stripModelBrandPrefix(option.label, activeBrandPrefix),
      getAliases: (option) =>
        [option.routeProviderId, option.modelInfo?.creator, option.value].filter(
          (part): part is string => Boolean(part),
        ),
    });
  }, [
    activeBrandPrefix,
    activeModelOptions,
    activeMoreModelOptions,
    isSearching,
    searchQuery,
  ]);
  const filteredMoreModelOptions = isSearching
    ? EMPTY_MODEL_OPTIONS
    : activeMoreModelOptions;

  const uncensored = activeProviderId === "uncensored";
  const cloudroom = activeProviderId === "cloudroom-agent";
  const modelPicks = useAtomValue(modelPicksAtom)[activeProviderId];
  const lockedModels = useLockedModels();
  const mostUsed = useMemo(
    () => mostUsedModels(modelPicks).filter((id) => !lockedModels.includes(id)),
    [modelPicks, lockedModels],
  );
  // In Cloudroom's own list, the models Free can use come first, then a line, then the locked ones.
  const splitsLocked = cloudroom && !isSearching && lockedModels.length > 0;
  const [badgeNow, setBadgeNow] = useState(Date.now);
  const nextBadgeExpiry = useMemo(() => {
    if (!open) return null;
    let earliest: number | null = null;
    for (const option of [...filteredModelOptions, ...filteredMoreModelOptions]) {
      const until = modelNewUntil(option);
      if (until !== null && until > badgeNow && (earliest === null || until < earliest)) {
        earliest = until;
      }
    }
    return earliest;
  }, [open, filteredModelOptions, filteredMoreModelOptions, badgeNow]);
  useEffect(() => {
    if (nextBadgeExpiry === null) return;
    const delay = Math.min(Math.max(0, nextBadgeExpiry - Date.now()), 2_147_483_647);
    const timer = setTimeout(() => setBadgeNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [nextBadgeExpiry]);
  const navRows = useMemo(() => {
    if (uncensored && !isSearching) {
      return buildUncensoredModelNavRows({
        modelOptions: filteredModelOptions,
        moreModelOptions: filteredMoreModelOptions,
        showMoreModels,
        mostUsed,
        now: badgeNow,
      });
    }
    const rows = buildModelNavRows({
      modelOptions: filteredModelOptions,
      moreModelOptions: filteredMoreModelOptions,
      isSearching,
      showMoreModels,
      mostUsed,
    });
    if (!cloudroom || isSearching) return rows;
    // Cloudroom's locked models go last.
    const rank = (row: ModelNavRow) => {
      if (row.kind === "more-toggle") return 0;
      if (!row.option.value) return -1;
      return lockedModels.includes(row.option.value) ? 1 : 0;
    };
    return rows.sort((a, b) => rank(a) - rank(b));
  }, [
    uncensored,
    cloudroom,
    badgeNow,
    mostUsed,
    filteredModelOptions,
    filteredMoreModelOptions,
    isSearching,
    showMoreModels,
    lockedModels,
  ]);

  const highlightedIndex =
    activeIndex >= 0 && activeIndex < navRows.length ? activeIndex : -1;

  const effectiveShowServiceTiers =
    showServiceTiers &&
    !isPreviewing &&
    hasActiveModelOptions &&
    (!serviceTierSupportByProvider ||
      serviceTierSupportByProvider[activeProviderId] === true);
  const effectiveFastModeLabel = isPreviewing
    ? fastServiceTierLabel(previewProvider)
    : (fastModeLabel ?? "Fast");
  // An Ultra Fast choice the selected model lacks runs, and shows, as standard.
  const activeTier: ServiceTier =
    serviceTier === "fast" || (serviceTier === "ultrafast" && showUltraFast)
      ? serviceTier
      : "default";
  // One bolt per step above standard, here and on the trigger.
  const speedTiers: { id: ServiceTier; label: string; bolts: number }[] = [
    { id: "default", label: "Standard", bolts: 0 },
    { id: "fast", label: effectiveFastModeLabel, bolts: 1 },
    ...(showUltraFast
      ? [{ id: "ultrafast" as const, label: "Ultra Fast", bolts: 2 }]
      : []),
  ];
  const selectedSpeedTier =
    hasSelectedModel && modelOptions.length > 0 && activeTier !== "default"
      ? speedTiers.find((tier) => tier.id === activeTier)
      : undefined;

  const resetBrowseState = useCallback(() => {
    setPreviewProviderId(null);
    setShowMoreModels(false);
    setShowLocalInstaller(false);
    setSearchQuery("");
    setActiveIndex(-1);
  }, []);
  const handleMobileContentAnimationEnd = useCallback(
    (isOpen: boolean) => {
      if (!isOpen) {
        resetBrowseState();
      }
    },
    [resetBrowseState],
  );

  const [uncensoredGate, setUncensoredGate] = useState<UncensoredGateState | null>(null);
  const [agyCloudMode, setAgyCloudMode] = useState<AntigravityCloudDialogMode | null>(null);
  const uncensoredReqRef = useRef(0);
  const uncensoredReadyRef = useRef(false);
  const pendingUncensoredModelRef = useRef<
    (ModelReasoningPickerSelection & { close: boolean }) | null
  >(null);
  useEffect(
    () => () => {
      uncensoredReqRef.current += 1;
      pendingUncensoredModelRef.current = null;
    },
    [],
  );

  const commitModelSelect = useCallback(
    (selection: ModelReasoningPickerSelection & { close: boolean }) => {
      if (selection.close) setOpen(false);
      if (onSelectModel) {
        // Same provider: send no level, so an unpicked one stays unset (#656).
        // Another provider: keep preview effort separate from explicit choices so Local switches reconcile on the server.
        onSelectModel({
          providerId: selection.providerId,
          model: selection.model,
          ...(selection.previewReasoningLevel !== undefined
            ? { previewReasoningLevel: selection.previewReasoningLevel }
            : {}),
          ...(selection.reasoningLevel !== undefined
            ? { reasoningLevel: selection.reasoningLevel }
            : {}),
        });
      } else {
        onModelChange(selection.model);
      }
      setPreviewProviderId(null);
    },
    [onModelChange, onSelectModel],
  );

  const activeModelSwitchDisabledReason = isPreviewing
    ? providerSwitchDisabledReason
    : modelSwitchDisabledReason;
  // Hermes signs in on the computer the server runs on, in its browser. The plan-limit card (`customTrigger`) takes only
  // the models it listed itself.
  const primaryHostId = useSystemConfig({ enabled: open && isHermes }).data?.primaryHostId;
  const showHermesAccounts =
    isHermes && allowLocalDownloads && loginHostId === primaryHostId && !isPhoneRelay() && !customTrigger &&
    hasActiveModelOptions && !activeModelIsLoading && !isSearching && !showLocalInstaller &&
    !lockModelSelection && !activeModelSwitchDisabledReason;

  const handleModelSelect = useCallback(
    (model: string, close = true) => {
      if (
        previewSelectionBlocked ||
        lockModelSelection ||
        (activeModelSwitchDisabledReason &&
          (isPreviewing || model !== modelValue))
      ) {
        return;
      }
      if (activeProvider?.signInCommand &&
          activeModelOptions.some((option) => option.value === model && option.modelInfo?.requiresSignIn)) {
        signIn(activeProviderId, activeProvider.signInCommand, activeProviderLabel);
        return;
      }
      const selection: ModelReasoningPickerSelection & { close: boolean } = {
        providerId: activeProviderId,
        model,
        close,
        ...(isPreviewing
          ? {
              previewReasoningLevel: resolveModelReasoningLevel(
                [
                  ...(previewQuery.data?.models ?? []),
                  ...(previewQuery.data?.selectedOnlyModels ?? []),
                ].find((candidate) => candidate.model === model) ??
                  previewSelection?.activeModel,
                reasoningValue,
                previewProvider,
              ),
            }
          : {}),
      };
      const locked = lockedModels.includes(model);
      if (
        !locked &&
        (activeProviderId !== "uncensored" || uncensoredReadyRef.current)
      ) {
        commitModelSelect(selection);
        return;
      }
      const reqId = ++uncensoredReqRef.current;
      void (locked ? checkLockedModel(model) : checkUncensoredGate()).then((result) => {
        if (uncensoredReqRef.current !== reqId) return;
        if (result === "ready") {
          if (!locked) uncensoredReadyRef.current = true;
          commitModelSelect(selection);
        } else {
          pendingUncensoredModelRef.current = selection;
          setOpen(false);
          setUncensoredGate(result);
        }
      });
    },
    [
      activeModelSwitchDisabledReason,
      activeModelOptions,
      activeProvider?.signInCommand,
      activeProviderId,
      activeProviderLabel,
      signIn,
      commitModelSelect,
      isPreviewing,
      lockModelSelection,
      lockedModels,
      modelValue,
      previewProvider,
      previewQuery.data,
      previewSelection,
      previewSelectionBlocked,
      reasoningValue,
    ],
  );

  const applyProviderSelect = useCallback(
    (providerId: string, forcePreview = false) => {
      onSelectedProviderChange?.(providerId);
      const nextPreviewProviderId =
        (open || forcePreview) && providerId !== selectedProviderId ? providerId : null;
      setPreviewProviderId(nextPreviewProviderId);
      setShowLocalInstaller(false);
      setSearchQuery("");
      setActiveIndex(-1);
    },
    [onSelectedProviderChange, open, selectedProviderId],
  );
  const handleProviderSelect = useCallback(
    (providerId: string) => {
      if (providerSwitchDisabledReason && providerId !== selectedProviderId) {
        return;
      }
      const alreadyActive = providerId === activeProviderId;
      if (
        alreadyActive &&
        (providerId !== "uncensored" || uncensoredReadyRef.current)
      ) {
        return;
      }
      const reqId = ++uncensoredReqRef.current;
      pendingUncensoredModelRef.current = null;
      if (providerId !== "uncensored") {
        applyProviderSelect(providerId);
        return;
      }
      void checkUncensoredGate().then((result) => {
        if (uncensoredReqRef.current !== reqId) return;
        if (result === "ready") {
          uncensoredReadyRef.current = true;
          if (!alreadyActive) applyProviderSelect(providerId);
        } else {
          setOpen(false);
          setUncensoredGate(result);
        }
      });
    },
    [
      activeProviderId,
      applyProviderSelect,
      providerSwitchDisabledReason,
      selectedProviderId,
    ],
  );

  const handleReasoningSelect = useCallback(
    (level: ReasoningLevel) => {
      onReasoningChange(level);
      setPreviewProviderId(null);
    },
    [onReasoningChange],
  );

  const paneContext = useOptionalPaneContext();
  const isFocusedPane = paneContext?.isFocused ?? true;
  const isSplitPane = paneContext?.isSplitPane ?? false;
  const resolveCommandScope = useCallback(
    (target: EventTarget | null): ModelPickerScope => {
      const pickerComposer =
        triggerRef.current?.closest("[data-app-composer]") ?? null;
      const caretComposer =
        target instanceof HTMLElement
          ? target.closest("[data-app-composer]")
          : null;
      const pickerPane =
        triggerRef.current?.closest("[data-split-pane-id]") ?? null;
      const caretPane = caretComposer?.closest("[data-split-pane-id]") ?? null;
      return {
        disabled: effectiveDisabled,
        isFocusedPane,
        isSplitPane,
        isPrimaryComposer:
          pickerComposer?.getAttribute("data-app-composer-role") !==
          "secondary",
        caretInThisComposer:
          caretComposer !== null && caretComposer === pickerComposer,
        caretInOtherComposerOfPane:
          caretComposer !== null &&
          caretComposer !== pickerComposer &&
          pickerPane !== null &&
          caretPane === pickerPane,
        editableOutsideComposer:
          caretComposer === null && isEditableKeyboardTarget(target),
      };
    },
    [effectiveDisabled, isFocusedPane, isSplitPane],
  );
  const anyMenuOpen = open || effortOpen;
  useAppCommandContext(
    "modelPickerOpen",
    commandShortcutsEnabled && anyMenuOpen && !effectiveDisabled,
  );
  const ownsCycleChord = (target: EventTarget | null): boolean =>
    commandShortcutsEnabled &&
    ownsModelPickerCycleChord({
      open: anyMenuOpen,
      ...resolveCommandScope(target),
    });
  useAppCommandHandler(
    "modelPicker.toggle",
    ({ target }) => {
      if (!commandShortcutsEnabled) return false;
      const action = resolveModelPickerToggle({
        open,
        ...resolveCommandScope(target),
      });
      if (action === "ignore") return false;
      setOpen(action === "open");
      return true;
    },
    50,
    commandShortcutsEnabled,
  );
  useIndexedAppCommandHandlers(
    MODEL_CYCLE_COMMANDS,
    (index, { target }) => {
      if (!ownsCycleChord(target)) return false;
      if (lockModelSelection || modelSwitchDisabledReason) return true;
      const cycleOptions = modelOptions.filter(
        ({ value }) => value === modelValue || !lockedModels.includes(value),
      );
      const next =
        index === 0
          ? nextCycleValue(cycleOptions, modelValue ?? "")
          : previousCycleValue(cycleOptions, modelValue ?? "");
      if (next !== null) {
        onModelChange(next);
        setPreviewProviderId(null);
      }
      return true;
    },
    50,
    commandShortcutsEnabled,
  );
  useIndexedAppCommandHandlers(
    PROVIDER_CYCLE_COMMANDS,
    (index, { target }) => {
      if (!ownsCycleChord(target)) return false;
      if (lockModelSelection || providerSwitchDisabledReason) return true;
      if (canSwitchProviders && onSelectedProviderChange !== undefined) {
        const cycleOptions =
          uncensoredReadyRef.current || selectedProviderId === "uncensored"
            ? providerOptions
            : providerOptions.filter((option) => option.value !== "uncensored");
        const next =
          index === 0
            ? nextCycleValue(cycleOptions, selectedProviderId)
            : previousCycleValue(cycleOptions, selectedProviderId);
        if (next !== null) {
          handleProviderSelect(next);
        }
      }
      return true;
    },
    50,
    commandShortcutsEnabled,
  );
  useIndexedAppCommandHandlers(
    REASONING_CYCLE_COMMANDS,
    (index, { target }) => {
      if (!ownsCycleChord(target)) return false;
      const next = cycleReasoningValue(
        reasoningOptions,
        reasoningValue,
        index === 0 ? "forward" : "backward",
      );
      if (next !== null) {
        onReasoningChange(next);
        setPreviewProviderId(null);
      }
      return true;
    },
    50,
    commandShortcutsEnabled,
  );
  const reasoningIndex = reasoningOptions.findIndex(
    (option) => option.value === reasoningValue,
  );
  const reasoningStepTarget = (delta: 1 | -1) =>
    reasoningIndex < 0 ? undefined : reasoningOptions[reasoningIndex + delta];
  const stepReasoning = (delta: 1 | -1) => {
    const next = reasoningStepTarget(delta);
    if (next) handleReasoningSelect(next.value);
  };
  const handleReasoningArrowKeyDown: KeyboardEventHandler<HTMLElement> = (
    event,
  ) => {
    if (
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      effectiveDisabled ||
      !showEffortControl ||
      isPreviewing ||
      (event.key !== "ArrowLeft" && event.key !== "ArrowRight")
    ) {
      return;
    }
    if (
      isEditableKeyboardTarget(event.target) &&
      (event.target !== searchInputRef.current || searchQuery.length > 0)
    ) {
      return;
    }
    if (reasoningIndex < 0) return;
    event.preventDefault();
    event.stopPropagation();
    stepReasoning(event.key === "ArrowRight" ? 1 : -1);
  };

  const handleQueryChange = useCallback((value: string) => {
    setSearchQuery(value);
    setActiveIndex(-1);
  }, []);

  const handleSearchKeyDown = useCallback<
    KeyboardEventHandler<HTMLInputElement>
  >(
    (event) => {
      const total = navRows.length;

      if (event.key === "ArrowDown") {
        event.preventDefault();
        if (total === 0) return;
        setActiveIndex((current) => {
          const from = current >= total ? -1 : current;
          return from >= total - 1 ? 0 : from + 1;
        });
        return;
      }

      if (event.key === "ArrowUp") {
        event.preventDefault();
        if (total === 0) return;
        setActiveIndex((current) => {
          const from = current >= total ? -1 : current;
          return from <= 0 ? total - 1 : from - 1;
        });
        return;
      }

      if (event.key === "Enter") {
        if (highlightedIndex < 0) return;
        const row = navRows[highlightedIndex];
        if (!row) return;
        event.preventDefault();
        if (row.kind === "model") {
          handleModelSelect(row.option.value);
        } else {
          setShowMoreModels((current) => !current);
        }
      }
    },
    [navRows, highlightedIndex, handleModelSelect],
  );

  useEffect(() => {
    if (highlightedIndex < 0) return;
    const el = document.getElementById(`${navId}-opt-${highlightedIndex}`);
    el?.scrollIntoView({ block: "nearest" });
  }, [highlightedIndex, navId]);

  const TriggerIcon =
    hasSelectedModel || modelIsLoading ? ProviderIcon : undefined;
  const triggerTitleModelLabel = modelIsLoading
    ? "Loading models..."
    : selectedModelLoadFailed
      ? selectedModelLoadErrorText
      : triggerModelLabel;
  const triggerTitle = switching
    ? `Switching to ${selectedProviderLabel}: ${triggerTitleModelLabel}…`
    : [
        `${selectedProviderLabel}: ${triggerTitleModelLabel}`,
        selectedSpeedTier ? ` (${selectedSpeedTier.label} mode)` : "",
      ].join("");
  const halfClassName = cn(
    OPTION_BASE_CLASS_NAME,
    OPTION_INTERACTIVE_CLASS_NAME,
    LIST_HOVER_TRANSITION,
    "h-full rounded-none px-2 first:rounded-l-lg last:rounded-r-lg",
    muted && OPTION_MUTED_CLASS_NAME,
    muted && "font-normal",
    effectiveDisabled && "cursor-default disabled:opacity-100",
  );
  const chevronColorClassName = muted
    ? "text-subtle-foreground/75"
    : "text-muted-foreground";
  const chevron = effectiveDisabled ? null : (
    <Icon
      name="ChevronDown"
      className={cn("size-3.5 shrink-0", chevronColorClassName)}
    />
  );
  const showReasoningStepper =
    !hideEffortSteps &&
    !effectiveDisabled &&
    !isPreviewing &&
    reasoningOptions.length > 1;
  // Every level shares one grid cell so the label keeps the widest level's
  // width and the step buttons stay put between clicks.
  const reasoningLabels = showReasoningStepper
    ? [...new Set([reasoningLabel, ...reasoningOptions.map((o) => o.label)])]
    : [reasoningLabel];
  const trigger = (
    <Button
      ref={triggerRef}
      type="button"
      variant="ghost"
      size="sm"
      aria-label={
        switching
          ? hasSelectedModel
            ? `Switching to ${triggerModelBase}`
            : "Switching agent"
          : toggleShortcut
            ? `Provider and model (${toggleShortcut.label})`
            : "Provider and model"
      }
      aria-busy={switching || undefined}
      data-switching={switching ? "true" : undefined}
      aria-keyshortcuts={toggleShortcut?.ariaKeyshortcuts}
      disabled={effectiveDisabled}
      onKeyDown={handleReasoningArrowKeyDown}
      className={cn(halfClassName, "min-w-0 shrink")}
    >
      <span className={OPTION_TRIGGER_CONTENT_CLASS_NAME} title={triggerTitle}>
        {switching ? (
          <>
            <Icon
              name="Spinner"
              className="size-3.5 shrink-0 animate-spin text-muted-foreground"
              aria-hidden
            />
            <span className="min-w-0 truncate">
              <Shine active>
                {hasSelectedModel
                  ? `Switching to ${triggerModelBase}…`
                  : "Switching agent…"}
              </Shine>
            </span>
          </>
        ) : modelIsLoading ? (
          <>
            {TriggerIcon ? (
              <TriggerIcon className="size-4 shrink-0" />
            ) : (
              <Icon
                name="Spinner"
                className="size-3.5 shrink-0 animate-spin text-muted-foreground"
                aria-hidden
              />
            )}
            <span className="sr-only">Loading models</span>
            <Skeleton
              aria-hidden
              data-model-loading-placeholder="trigger-model"
              className="h-3 w-10 shrink-0 rounded-sm"
            />
            <Skeleton
              aria-hidden
              data-model-loading-placeholder="trigger-reasoning"
              className="h-3 w-8 shrink-0 rounded-sm"
            />
          </>
        ) : selectedSpeedTier ? (
          <SpeedBolts
            count={selectedSpeedTier.bolts}
            className="size-3.5 text-subtle-foreground"
          />
        ) : TriggerIcon ? (
          <TriggerIcon className="size-4 shrink-0" />
        ) : null}
        {switching || modelIsLoading ? null : (
          <>
            <span
              className={cn(
                "min-w-0 truncate",
                triggerModelValueIsDestructive && "text-destructive-text",
              )}
            >
              {triggerModelBase}
            </span>
            {/* A phone has no room for both, and the model's name matters more. */}
            {triggerModelTag && !isCompactViewport ? (
              <span className="shrink-0 text-subtle-foreground">
                {triggerModelTag}
              </span>
            ) : null}
          </>
        )}
      </span>
      {showEffortControl ? null : chevron}
      <AppCommandShortcutHint
        shortcut={effectiveDisabled ? null : toggleShortcut}
        className="ml-1"
      />
    </Button>
  );

  const effortTrigger = (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-label={`Reasoning effort: ${reasoningLabel}`}
      aria-keyshortcuts={reasoningShortcut?.ariaKeyshortcuts}
      disabled={effectiveDisabled}
      onKeyDown={handleReasoningArrowKeyDown}
      className={cn(halfClassName, "min-w-0 shrink-[0.001] rounded-r-lg")}
    >
      <span
        className={cn(
          "grid min-w-0 text-left",
          reasoningValue === "persistent"
            ? PERSISTENT_EFFORT_CLASS_NAME
            : "text-subtle-foreground",
        )}
        title={`Reasoning effort: ${reasoningLabel}`}
      >
        {reasoningLabels.map((label) => (
          <span
            key={label}
            aria-hidden={label === reasoningLabel ? undefined : true}
            className={cn(
              "col-start-1 row-start-1 min-w-0 truncate",
              label !== reasoningLabel && "invisible pointer-coarse:hidden",
            )}
          >
            {label}
          </span>
        ))}
      </span>
    </Button>
  );

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    if (!nextOpen) uncensoredReqRef.current += 1;
    setOpen(nextOpen);
  }, []);

  const uncensoredDialog = (
    <UncensoredGateDialog
      gate={uncensoredGate}
      inRouter={inRouter}
      onClose={() => {
        pendingUncensoredModelRef.current = null;
        setUncensoredGate(null);
      }}
      onGateChange={setUncensoredGate}
      onConfirmed={() => {
        if (uncensoredGate?.kind !== "locked_model") uncensoredReadyRef.current = true;
        setUncensoredGate(null);
        const pending = pendingUncensoredModelRef.current;
        pendingUncensoredModelRef.current = null;
        if (pending) {
          commitModelSelect(pending);
          return;
        }
        setOpen(true);
        if (selectedProviderId !== "uncensored") {
          applyProviderSelect("uncensored", true);
        }
      }}
    />
  );

  const antigravityCloudDialog =
    agyCloudMode === null ? null : (
      <AntigravityCloudDialog
        mode={agyCloudMode}
        onClose={() => setAgyCloudMode(null)}
        onConnected={() => setOpen(true)}
      />
    );

  const renderSplit = (modelPart: ReactNode) => (
    <div
      className={cn(
        "group/model-effort inline-flex h-8 min-w-0 max-w-full items-center rounded-lg",
        className,
      )}
    >
      {modelPart}
      {providerLogin.drawer}
      {uncensoredDialog}
      {antigravityCloudDialog}
      {showEffortControl ? (
        <>
          <span aria-hidden className="h-4 w-px shrink-0 bg-foreground/10" />
          {effectiveDisabled ? (
            effortTrigger
          ) : (
            <ReasoningEffortMenu
              open={effortOpen}
              onOpenChange={setEffortOpen}
              modal={modal}
              align={align}
              value={reasoningValue}
              options={reasoningOptions}
              shortcut={reasoningShortcut}
              onSelect={handleReasoningSelect}
            >
              {effortTrigger}
            </ReasoningEffortMenu>
          )}
          {showReasoningStepper ? (
            <ReasoningStepButtons
              colorClassName={chevronColorClassName}
              canLower={reasoningStepTarget(-1) !== undefined}
              canRaise={reasoningStepTarget(1) !== undefined}
              lowerShortcut={reasoningBackwardShortcut}
              raiseShortcut={reasoningShortcut}
              onStep={stepReasoning}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );

  if (effectiveDisabled) {
    return renderSplit(trigger);
  }

  const showSearchInput =
    !lockModelSelection &&
    hasActiveModelOptions &&
    !activeModelIsLoading &&
    !isShowingModelError &&
    activeModelOptions.length + activeMoreModelOptions.length >
      MODEL_SEARCH_MIN_OPTIONS;

  const popover = (
    <Popover open={open} onOpenChange={handleOpenChange} modal={modal}>
      <PopoverTrigger asChild>{customTrigger ?? trigger}</PopoverTrigger>
      <PopoverContent
        align={align}
        sideOffset={isCompactViewport ? undefined : 6}
        mobileTitle="Model"
        mobileClassName={cn(FLOATING_DRAWER_CLASS_NAME, "border-foreground/10 bg-composer")}
        onKeyDown={handleReasoningArrowKeyDown}
        onMobileContentAnimationEnd={handleMobileContentAnimationEnd}
        autoFocusRef={
          showSearchInput ? searchInputRef : showProviderTabs ? activeHarnessRef : undefined
        }
        className={cn(
          "group/model-picker flex min-h-0 flex-col",
          isCompactViewport
            ? cn(
                "w-[19rem] overflow-y-hidden [--model-row-height:42px]",
                COMPACT_SHEET_PADDING_CLASS_NAME,
              )
            : cn(
                "max-h-[min(var(--radix-popover-content-available-height),calc(100dvh-0.5rem))] w-80 max-w-[calc(100vw-1rem)] overflow-hidden p-0 [--model-row-height:1.75rem]",
                uncensored && "w-96",
                QUIET_SURFACE_CLASS_NAME,
                // Opening upward, a fixed height keeps the harness row still.
                !lockModelSelection && "data-[side=top]:h-[16.5rem]",
              ),
        )}
      >
        <ResetBrowseStateOnContentUnmount onReset={resetBrowseState} />
        <div className="flex min-h-0 flex-1 flex-col">
          {showProviderTabs ? (
            <ModelPickerHarnessStrip
              options={providerOptions}
              activeId={activeProviderId}
              activeButtonRef={activeHarnessRef}
              onSelect={handleProviderSelect}
              disabledOtherReason={providerSwitchDisabledReason}
            >
              {extraChoice ? (
                <ExtraChoiceButton choice={extraChoice} onClose={() => setOpen(false)} />
              ) : null}
              {inRouter && <ConnectHarnessButton onClose={() => setOpen(false)} />}
            </ModelPickerHarnessStrip>
          ) : null}

          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {showSearchInput ? (
              <ModelSearchInput
                inputRef={searchInputRef}
                query={searchQuery}
                onQueryChange={handleQueryChange}
                onKeyDown={handleSearchKeyDown}
                listboxId={listboxId}
                activeOptionId={
                  highlightedIndex >= 0
                    ? optionDomId(highlightedIndex)
                    : undefined
                }
              />
            ) : null}

            {!lockModelSelection && activeModelSwitchDisabledReason ? (
              <div
                role="status"
                className="shrink-0 px-3 py-1.5 text-[11px] text-subtle-foreground"
              >
                {activeModelSwitchDisabledReason}
              </div>
            ) : null}

            <MenuHoverProvider>
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                {showHermesAccounts ? (
                  <p className="shrink-0 px-3.5 pb-0.5 pt-1.5 text-[11px] text-subtle-foreground group-data-[side=top]/model-picker:hidden">
                    Pick any model. Sign in only if it needs it.
                  </p>
                ) : null}
                {lockModelSelection ? (
                  <div className="flex h-10 shrink-0 items-center gap-2 px-3 text-xs">
                    {TriggerIcon ? (
                      <TriggerIcon className="size-4 shrink-0" />
                    ) : null}
                    <span className="min-w-0 truncate font-medium">
                      {triggerModelBase}
                      {triggerModelTag ? (
                        <span className="ml-1.5 inline-block font-normal text-subtle-foreground">
                          {triggerModelTag}
                        </span>
                      ) : null}
                    </span>
                    <span className="ml-auto flex shrink-0 items-center gap-1.5 text-subtle-foreground">
                      Fixed in this thread
                      <Icon name="Lock" className="size-3" aria-hidden />
                    </span>
                  </div>
                ) : (
                  <div
                    ref={listRef}
                    key={activeProviderId || "no-provider"}
                    role={showSearchInput ? "listbox" : undefined}
                    id={showSearchInput ? listboxId : undefined}
                    aria-label={showSearchInput ? "Models" : undefined}
                    onScroll={isCompactViewport ? undefined : listFade.measure}
                    style={isCompactViewport ? undefined : listFade.style}
                    className={cn(
                      "peer/models flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain [scrollbar-width:thin] empty:hidden",
                      isCompactViewport
                        ? cn(
                            "my-1 px-0",
                            hasActiveModelOptions && !activeModelIsLoading && FIVE_MODEL_ROWS,
                          )
                        : cn(
                            "px-1.5 pb-1.5 group-data-[side=top]/model-picker:max-h-none",
                            !showSearchInput &&
                              (!showProviderTabs
                                ? "pt-1.5"
                                : hasActiveModelOptions && !activeModelIsLoading
                                  ? "pt-1"
                                  : undefined),
                            // Opening upward, the height is fixed: the accounts below scroll before this list shrinks away.
                            showHermesAccounts && !hermesDefaultOnly &&
                              "group-data-[side=top]/model-picker:min-h-[calc(3*var(--model-row-height))]",
                            // Five rows plus the bottom padding, and the line above locked models, then scroll.
                            hasActiveModelOptions &&
                              !activeModelIsLoading &&
                              (splitsLocked
                                ? "max-h-[calc(5*var(--model-row-height)+0.875rem)] [&>button]:h-(--model-row-height) [&>button]:shrink-0"
                                : "max-h-[calc(5*var(--model-row-height)+0.5rem)] [&>button]:h-(--model-row-height) [&>button]:shrink-0"),
                          ),
                    )}
                  >
                    {checkingPi ? (
                      <div role="status" className="flex min-h-40 flex-col items-center justify-center gap-3 text-sm font-medium">
                        <Icon name="Spinner" className="size-5 animate-spin text-primary" />
                        Checking Pi models…
                      </div>
                    ) : activeModelIsLoading && isHermes ? (
                      <HermesStarting />
                    ) : activeModelIsLoading ? (
                      <PickerLoadingRows
                        label="Loading models"
                        rowDataAttribute="data-model-loading-row"
                      />
                    ) : allowLocalDownloads && (showLocalInstaller || (hermesDefaultOnly && !isSearching && !showHermesAccounts)) ? (
                      <LocalModelInstaller
                        providerId={activeProviderId}
                        providerLabel={activeProviderLabel}
                        {...(providerRouting ? { routing: providerRouting } : {})}
                        onDownloaded={(modelId) => {
                          setShowLocalInstaller(false);
                          handleModelSelect(modelId);
                        }}
                        {...(showLocalInstaller
                          ? { onBack: () => setShowLocalInstaller(false) }
                          : activeProvider?.signInCommand
                            ? {
                                onSignIn: () =>
                                  signIn(
                                    activeProviderId,
                                    activeProvider.signInCommand!,
                                    activeProviderLabel,
                                  ),
                              }
                            : {})}
                      />
                    ) : hermesDefaultOnly && showHermesAccounts ? null : hasActiveModelOptions ? (
                      <>
                        {navRows.map((row, index) => {
                          const active = highlightedIndex === index;
                          const domId = optionDomId(index);
                          if (row.kind === "more-toggle") {
                            return (
                              <MoreModelsToggleRow
                                key="more-toggle"
                                id={domId}
                                isActive={active}
                                expanded={showMoreModels}
                                onToggle={() =>
                                  setShowMoreModels((current) => !current)
                                }
                              />
                            );
                          }
                          const option = row.option;
                          const next = navRows[index + 1];
                          const local = isLocalModel(option);
                          const endsLocalModels =
                            local &&
                            !mostUsed.includes(option.value) &&
                            next !== undefined &&
                            !(next.kind === "model" && isLocalModel(next.option));
                          const locked = lockedModels.includes(option.value);
                          const endsFreeModels =
                            splitsLocked && !locked &&
                            next?.kind === "model" && lockedModels.includes(next.option.value);
                          const isSelected =
                            !isPreviewing && option.value === modelValue;
                          const modelRowDisabled =
                            previewSelectionBlocked ||
                            (Boolean(activeModelSwitchDisabledReason) &&
                              !isSelected);
                          const newUntil = modelNewUntil(option);
                          const badge = option.value === FLASH_1214
                            ? "BEST"
                            : newUntil !== null && badgeNow < newUntil
                              ? "NEW"
                              : null;
                          return (
                            <Fragment key={option.value}>
                              <MenuRowButton
                                id={domId}
                                role={showSearchInput ? "option" : undefined}
                                isActive={active}
                                logo={isHermes ? hermesLogo(option.value) : undefined}
                                label={stripModelBrandPrefix(
                                  option.label,
                                  activeBrandPrefix,
                                )}
                                lab={cloudroom ? option.modelInfo?.creator : undefined}
                                emphasizeLabel={cloudroom}
                                qualifier={option.routeProviderId}
                                parameterCount={uncensored ? undefined : option.parameterCount}
                                badge={badge}
                                modelInfo={
                                  cloudroom && option.modelInfo?.zeroDataRetention !== false
                                    ? undefined
                                    : option.modelInfo
                                }
                                local={local}
                                selected={isSelected}
                                locked={locked}
                                disabled={modelRowDisabled}
                                disabledTitle={
                                  modelRowDisabled
                                    ? activeModelSwitchDisabledReason
                                    : undefined
                                }
                                onClick={() => handleModelSelect(option.value)}
                              />
                              {endsLocalModels || endsFreeModels ? (
                                <div
                                  aria-hidden
                                  className="mx-2 my-1 h-px shrink-0 bg-foreground/[0.08]"
                                />
                              ) : null}
                            </Fragment>
                          );
                        })}
                        {isSearching && navRows.length === 0 ? (
                          <div
                            className={cn(
                              "px-2 text-xs",
                              isCompactViewport
                                ? "py-2 text-muted-foreground"
                                : "py-1.5 text-subtle-foreground",
                            )}
                          >
                            No models match your search
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <ModelUnavailable
                        key={`${activeProviderId}:${providerRouting?.environmentId ?? providerRouting?.hostId ?? "primary"}`}
                        providerId={activeProviderId}
                        providerLabel={activeProviderLabel}
                        {...(activeProvider?.icon === undefined
                          ? {}
                          : { providerIcon: activeProvider.icon })}
                        routing={providerRouting}
                        error={
                          activeModelLoadErrorMatches
                            ? activeModelLoadError
                            : null
                        }
                        failed={activeModelLoadFailed}
                        {...(activeProvider?.installUrl === undefined
                          ? {}
                          : { installUrl: activeProvider.installUrl })}
                        {...(activeProvider?.signInCommand === undefined
                          ? {}
                          : {
                              signInCommand: activeProvider.signInCommand,
                              onSignIn: () =>
                                signIn(
                                  activeProviderId,
                                  activeProvider.signInCommand!,
                                  activeProviderLabel,
                                ),
                            })}
                        {...(activeProvider?.signInHint === undefined
                          ? {}
                          : { signInHint: activeProvider.signInHint })}
                        {...(activeProvider?.cloudSignIn
                          ? {
                              onAntigravityCloudSignIn: (mode) => {
                                setOpen(false);
                                setAgyCloudMode(mode);
                              },
                            }
                          : {})}
                        hideLocalOnly={hideLocalOnly}
                        {...(allowLocalDownloads && !activeModelSwitchDisabledReason
                          ? { onShowLocalModels: () => setShowLocalInstaller(true) }
                          : {})}
                        onDownloaded={(modelId) => handleModelSelect(modelId)}
                      />
                    )}
                  </div>
                )}

                {showHermesAccounts ? (
                  <HermesAccounts
                    listed={activeModelOptions.map((option) => option.value)}
                    routing={providerRouting}
                    onPick={handleModelSelect}
                  />
                ) : null}

                {allowLocalDownloads &&
                !lockModelSelection &&
                !activeModelSwitchDisabledReason &&
                !activeModelIsLoading &&
                hasActiveModelOptions &&
                !showLocalInstaller &&
                (!hermesDefaultOnly || showHermesAccounts) ? (
                  <button
                    type="button"
                    onClick={() => setShowLocalInstaller(true)}
                    className="flex shrink-0 items-center gap-1.5 border-t border-foreground/[0.07] px-3 py-2 text-left text-xs text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground"
                  >
                    <Icon name="Download" className="size-3.5 shrink-0" aria-hidden />
                    <span>Download local model…</span>
                  </button>
                ) : null}

                {lockModelSelection || activeModelIsLoading ? null : (
                  <MissingModelsNote
                    providerId={activeProviderId}
                    providerLabel={activeProviderLabel}
                    routing={providerRouting}
                    modelIds={[...activeModelOptions, ...activeMoreModelOptions].map(
                      (option) => option.value,
                    )}
                  />
                )}

                {effectiveShowServiceTiers ? (
                  <>
                    <div className="h-px shrink-0 bg-foreground/[0.07]" />
                    <div className="shrink-0 p-1.5">
                      <ToggleGroup
                        type="single"
                        aria-label="Speed"
                        value={activeTier}
                        onValueChange={(next) => {
                          if (next !== "") onServiceTierChange(next as ServiceTier);
                        }}
                        className="w-full gap-0.5 rounded-md bg-foreground/5 p-0.5"
                      >
                        {speedTiers.map((tier) => (
                          <ToggleGroupItem
                            key={tier.id}
                            value={tier.id}
                            className={cn(
                              LIST_HOVER_TRANSITION,
                              "min-w-0 grow gap-1 rounded-sm px-2 text-xs font-normal text-muted-foreground shadow-none hover:bg-state-hover hover:text-foreground data-[state=on]:bg-background data-[state=on]:font-medium data-[state=on]:text-foreground data-[state=on]:shadow-message dark:data-[state=on]:bg-surface-recessed",
                              isCompactViewport ? "h-9" : "h-7",
                            )}
                          >
                            <SpeedBolts count={tier.bolts} className="size-3" />
                            <span className="truncate">{tier.label}</span>
                          </ToggleGroupItem>
                        ))}
                      </ToggleGroup>
                    </div>
                  </>
                ) : null}
              </div>
            </MenuHoverProvider>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
  return customTrigger ? (
    <>
      {popover}
      {providerLogin.drawer}
      {uncensoredDialog}
      {antigravityCloudDialog}
    </>
  ) : (
    renderSplit(popover)
  );
}

/** One bolt for Fast, two for Ultra Fast. */
function SpeedBolts({ count, className }: { count: number; className: string }) {
  if (count === 0) return null;
  return (
    <span className="flex shrink-0 items-center -space-x-1.5">
      {Array.from({ length: count }, (_, index) => (
        <Icon
          key={index}
          name="Zap"
          className={cn("shrink-0 fill-current", className)}
        />
      ))}
    </span>
  );
}

function MoreModelsToggleRow({
  expanded,
  onToggle,
  isActive,
  id,
}: {
  expanded: boolean;
  onToggle: () => void;
  isActive?: boolean;
  id?: string;
}) {
  const { hoverProps } = useMenuItemHover();
  const isCompactViewport = useIsCompactViewport();
  return (
    <button
      type="button"
      id={id}
      onClick={onToggle}
      aria-expanded={expanded}
      className={cn(
        "relative flex w-full cursor-default select-none items-center gap-1 px-2 text-xs outline-none hover:bg-state-hover hover:text-foreground",
        LIST_HOVER_TRANSITION,
        MENU_ITEM_LAST_HOVERED_CLASS,
        isActive && "bg-state-active text-foreground",
        isCompactViewport
          ? cn(COMPACT_ROW_CLASS_NAME, "text-muted-foreground")
          : "rounded-lg text-subtle-foreground",
      )}
      {...hoverProps}
    >
      <span>{expanded ? "Fewer models" : "More models"}</span>
      <Icon
        name={expanded ? "ChevronUp" : "ChevronDown"}
        className="size-3.5 shrink-0"
      />
    </button>
  );
}

function ResetBrowseStateOnContentUnmount({
  onReset,
}: {
  onReset: () => void;
}) {
  useEffect(() => onReset, [onReset]);
  return null;
}

function MenuRowButton({
  logo: RowLogo,
  label,
  lab,
  emphasizeLabel = false,
  badge,
  qualifier,
  parameterCount,
  modelInfo,
  selected,
  disabled = false,
  disabledTitle,
  onClick,
  isActive,
  id,
  role,
  local = false,
  locked = false,
}: {
  logo?: ComponentType<{ className?: string }> | undefined;
  label: string;
  /** Lowercase lab shown faintly after the model name (Cloudroom Design #3). */
  lab?: string;
  emphasizeLabel?: boolean;
  badge: "BEST" | "NEW" | null;
  qualifier?: string;
  parameterCount?: string;
  modelInfo?: ModelInfo;
  /** A model on this computer: marked green so it stands out. */
  local?: boolean;
  /** Needs a plan or credits: dimmed, with a lock. A click offers both. */
  locked?: boolean;
  selected: boolean;
  disabled?: boolean;
  disabledTitle?: string | undefined;
  onClick: () => void;
  isActive?: boolean;
  id?: string;
  role?: React.AriaRole;
}) {
  const { hoverProps } = useMenuItemHover();
  const isCompactViewport = useIsCompactViewport();
  const { base, tag } = splitModelLabelTag(label);
  const checkIcon = locked ? (
    <Icon
      name="SquareLock02"
      className="size-3.5 shrink-0 text-muted-foreground"
      aria-label="Locked"
    />
  ) : (
    <Icon
      name="Check"
      className={cn(
        COARSE_POINTER_ICON_SIZE_SHRINK_CLASS,
        isCompactViewport ? "text-muted-foreground" : "text-foreground",
        selected ? "opacity-100" : "opacity-0",
      )}
    />
  );
  return (
    <button
      type="button"
      id={id}
      role={role}
      disabled={disabled}
      title={disabled ? disabledTitle : undefined}
      aria-selected={role === "option" ? Boolean(isActive) : undefined}
      onClick={onClick}
      className={cn(
        "group/row relative flex w-full cursor-default select-none items-center justify-between gap-3 px-2 text-xs outline-none hover:bg-state-hover hover:text-foreground",
        LIST_HOVER_TRANSITION,
        MENU_ITEM_LAST_HOVERED_CLASS,
        isActive && "bg-state-active text-foreground",
        disabled && "cursor-not-allowed opacity-60",
        isCompactViewport
          ? cn(
              COMPACT_ROW_CLASS_NAME,
              emphasizeLabel && "font-medium text-foreground",
              selected && "bg-foreground/5 font-medium",
            )
          : cn(
              "rounded-lg",
              emphasizeLabel
                ? "font-medium text-foreground"
                : selected
                  ? "text-foreground"
                  : "text-muted-foreground",
            ),
      )}
      {...hoverProps}
    >
      <span
        className="flex min-w-0 items-center gap-1.5"
        title={
          (disabled ? disabledTitle : undefined) ??
          [label, lab, qualifier, parameterCount].filter(Boolean).join(" · ")
        }
      >
        {RowLogo ? <RowLogo className="mr-0.5 size-3.5 shrink-0" /> : null}
        <span className={cn("truncate", locked && "opacity-55")}>
          {local ? (
            <span
              aria-hidden
              className="mr-2 inline-block size-1.5 rounded-full bg-success align-middle"
            />
          ) : null}
          {base}
          {lab ? (
            <span className="ml-1.5 inline-block font-normal text-subtle-foreground/65">
              {lab}
            </span>
          ) : null}
          {tag && !(badge && isCompactViewport) ? (
            // A box of its own, so Streamer mode doesn't read the name and the tag as one word.
            <span className="ml-1.5 inline-block text-subtle-foreground">{tag}</span>
          ) : null}
          {local ? (
            <span className="ml-1.5 inline-block text-diff-added">Local</span>
          ) : qualifier && !label.toLowerCase().startsWith(`${qualifier.toLowerCase()} `) ? (
            <span className="ml-1.5 inline-block text-subtle-foreground">{qualifier}</span>
          ) : null}
        </span>
        {badge ? (
          <span
            className={cn(
              "shrink-0 rounded px-1.5 text-[9px] font-bold leading-[15px] tracking-wide",
              badge === "BEST"
                ? "bg-[#4e9eff]/17 text-blue-700 dark:text-[#80bcff]"
                : "bg-success/15 text-success",
            )}
          >
            {badge}
          </span>
        ) : null}
      </span>
      {parameterCount || modelInfo ? (
        <span className="flex shrink-0 items-center gap-1.5">
          {parameterCount ? (
            <span className="tabular-nums text-[11px] text-subtle-foreground/80">
              {parameterCount}
            </span>
          ) : null}
          {modelInfo ? (
            <ModelInfoHoverTrigger
              title={base}
              info={modelInfo}
              compact={isCompactViewport}
            />
          ) : null}
          {checkIcon}
        </span>
      ) : (
        checkIcon
      )}
    </button>
  );
}

// Persistent is a separate mode that can run for hours, so it stands out while selected.
const PERSISTENT_EFFORT_CLASS_NAME =
  "font-medium text-[light-dark(oklch(0.52_0.22_300),oklch(0.79_0.14_304))]";

function ReasoningEffortMenu({
  open,
  onOpenChange,
  modal,
  align,
  value,
  options,
  shortcut,
  onSelect,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  modal: boolean;
  align: "start" | "center" | "end";
  value: ReasoningLevel;
  options: readonly PickerOption<ReasoningLevel>[];
  shortcut: AppShortcutPresentation | null;
  onSelect: (value: ReasoningLevel) => void;
  children: ReactNode;
}) {
  const isCompactViewport = useIsCompactViewport();
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange} modal={modal}>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        mobileTitle="Effort"
        mobileClassName={FLOATING_DRAWER_CLASS_NAME}
        sideOffset={isCompactViewport ? undefined : 6}
        className={cn(
          "min-w-36",
          isCompactViewport
            ? COMPACT_SHEET_PADDING_CLASS_NAME
            : cn("p-1.5", QUIET_SURFACE_CLASS_NAME),
        )}
      >
        <DropdownMenuLabel className="font-normal text-subtle-foreground">
          Effort
        </DropdownMenuLabel>
        {options.map((option) => {
          const selected = option.value === value;
          const persistentClassName =
            selected &&
            option.value === "persistent" &&
            PERSISTENT_EFFORT_CLASS_NAME;
          return (
            <DropdownMenuItem
              key={option.value}
              role="menuitemradio"
              aria-checked={selected}
              onSelect={() => onSelect(option.value)}
              className={cn(
                isCompactViewport
                  ? cn(
                      COMPACT_ROW_CLASS_NAME,
                      selected && COMPACT_SELECTED_ROW_CLASS_NAME,
                    )
                  : cn(
                      "justify-between gap-3 rounded-lg py-1.5",
                      selected ? "text-foreground" : "text-muted-foreground",
                    ),
              )}
            >
              <span className={cn(persistentClassName)}>{option.label}</span>
              {isCompactViewport ? null : (
                <Icon
                  name="Check"
                  className={cn(
                    "size-3.5 shrink-0",
                    persistentClassName || "text-foreground",
                    selected ? "opacity-100" : "opacity-0",
                  )}
                />
              )}
            </DropdownMenuItem>
          );
        })}
        {shortcut ? (
          <>
            <DropdownMenuSeparator
              className={isCompactViewport ? undefined : "bg-foreground/[0.07]"}
            />
            <div className="flex items-center gap-2 px-2 py-1 text-xs text-subtle-foreground">
              Cycle
              <AppCommandShortcutPill shortcut={shortcut} ariaHidden={false} />
            </div>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// Hidden until the model picker is hovered; no layout shift because the
// buttons keep their space. Keyboard uses ←/→, touch uses the effort menu.
function ReasoningStepButtons({
  colorClassName,
  canLower,
  canRaise,
  lowerShortcut,
  raiseShortcut,
  onStep,
}: {
  colorClassName: string;
  canLower: boolean;
  canRaise: boolean;
  lowerShortcut: AppShortcutPresentation | null;
  raiseShortcut: AppShortcutPresentation | null;
  onStep: (delta: 1 | -1) => void;
}) {
  const steps = [
    {
      delta: -1,
      verb: "Lower",
      icon: "ChevronDown",
      enabled: canLower,
      shortcut: lowerShortcut,
    },
    {
      delta: 1,
      verb: "Raise",
      icon: "ChevronUp",
      enabled: canRaise,
      shortcut: raiseShortcut,
    },
  ] as const;
  return (
    <TooltipProvider delayDuration={300}>
      <span className="flex shrink-0 items-center pr-1 opacity-0 transition-opacity duration-100 group-hover/model-effort:opacity-100 motion-reduce:transition-none pointer-coarse:hidden">
        {steps.map((step) => (
          <Tooltip key={step.verb}>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                tabIndex={-1}
                aria-label={`${step.verb} reasoning effort`}
                aria-keyshortcuts={step.shortcut?.ariaKeyshortcuts}
                disabled={!step.enabled}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onStep(step.delta)}
                className={cn("h-6 w-5.5 px-0", colorClassName)}
              >
                <Icon name={step.icon} className="size-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">
              {step.shortcut
                ? `${step.verb} effort (${step.shortcut.label})`
                : `${step.verb} effort`}
            </TooltipContent>
          </Tooltip>
        ))}
      </span>
    </TooltipProvider>
  );
}

/** Looks like a harness tab that is not open: its logo, and its name on hover. */
function ExtraChoiceButton({
  choice,
  onClose,
}: {
  choice: ExtraChoice;
  onClose: () => void;
}) {
  const Logo = choice.icon;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={choice.label}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            onClose();
            choice.onSelect();
          }}
          className="flex h-7 shrink-0 items-center rounded-lg px-1.5 text-subtle-foreground outline-none hover:bg-state-hover hover:text-foreground focus-visible:bg-state-hover focus-visible:text-foreground pointer-coarse:h-10 pointer-coarse:px-2.5"
        >
          <Logo className="size-4 shrink-0 pointer-coarse:size-5" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">{choice.label}</TooltipContent>
    </Tooltip>
  );
}

function ConnectHarnessButton({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label="Connect agent"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            onClose();
            void navigate(getSettingsRoutePath("providers"));
          }}
          className="group/connect flex h-8 w-7 shrink-0 items-center justify-center text-subtle-foreground hover:text-foreground focus-visible:text-foreground focus-visible:outline-none pointer-coarse:size-10"
        >
          <span className="flex size-5 items-center justify-center rounded-md bg-foreground/5 group-hover/connect:bg-foreground/10 group-focus-visible/connect:bg-foreground/10 pointer-coarse:size-7">
            <Icon name="Plus" className="size-3" aria-hidden />
          </span>
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">Connect agent</TooltipContent>
    </Tooltip>
  );
}

interface ModelSearchInputProps {
  inputRef: React.RefObject<HTMLInputElement | null>;
  query: string;
  onQueryChange: (query: string) => void;
  onKeyDown: KeyboardEventHandler<HTMLInputElement>;
  listboxId: string;
  activeOptionId: string | undefined;
}

function ModelSearchInput({
  inputRef,
  query,
  onQueryChange,
  onKeyDown,
  listboxId,
  activeOptionId,
}: ModelSearchInputProps) {
  const isCompactViewport = useIsCompactViewport();
  const input = (
    <Input
      ref={inputRef}
      value={query}
      onChange={(event) => onQueryChange(event.target.value)}
      onKeyDown={onKeyDown}
      placeholder="Search models"
      aria-label="Search models"
      role="combobox"
      aria-expanded
      aria-controls={listboxId}
      aria-autocomplete="list"
      aria-activedescendant={activeOptionId}
      className={
        isCompactViewport
          ? "h-10 rounded-full border-transparent bg-surface-recessed pl-10 pr-4 text-xs text-foreground shadow-none placeholder:text-subtle-foreground focus-visible:ring-0"
          : "h-7 min-w-0 flex-1 rounded-none border-0 bg-transparent px-0 text-xs text-foreground shadow-none placeholder:text-subtle-foreground focus-visible:ring-0 dark:bg-transparent"
      }
    />
  );
  if (!isCompactViewport) {
    return (
      <label className="flex h-8 shrink-0 items-center gap-2 px-3">
        <Icon name="Search" className="size-3.5 shrink-0 text-subtle-foreground" />
        {input}
      </label>
    );
  }
  return (
    <div className="shrink-0 pt-2.5">
      <div className="relative">
        <Icon
          name="Search"
          className="pointer-events-none absolute left-4 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
        />
        {input}
      </div>
    </div>
  );
}
