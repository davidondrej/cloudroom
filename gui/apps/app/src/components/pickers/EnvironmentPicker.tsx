import { EnvironmentProviderIcon } from "@/components/plugin/EnvironmentProviderIcon";
import { useRef, useState } from "react";
import type { Host, ProjectSource } from "@cloudroom/domain";
import type { SystemEnvironmentProvider } from "@cloudroom/server-contract";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { findLocalPathProjectSourceForHost } from "@cloudroom/domain";
import { pluginIconName } from "@/components/plugin/PluginIcon";
import { Button } from "@cloudroom/shared-ui/button";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@cloudroom/shared-ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@cloudroom/shared-ui/popover";
import { FLOATING_DRAWER_CLASS_NAME } from "@cloudroom/shared-ui/responsive-overlay";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import {
  COARSE_POINTER_COMPACT_ICON_SIZE_CLASS,
  COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS,
  COARSE_POINTER_DOT_SIZE_CLASS,
  COARSE_POINTER_ICON_SIZE_CLASS,
} from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { LIST_HOVER_TRANSITION } from "@cloudroom/shared-ui/motion";
import { MachineStatusDot } from "@/components/machines/MachineStatusDot";
import {
  CLOUDROOM_CLOUD_PRIMARY,
  cloudroomEnvironmentPresentation,
} from "@/lib/cloudroom-environment-label";
import { REUSE_ENVIRONMENT_ICON_NAME } from "@/lib/environment-workspace-display";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  OPTION_BASE_CLASS_NAME,
  OPTION_INTERACTIVE_CLASS_NAME,
  OPTION_MUTED_CLASS_NAME,
  OPTION_TRIGGER_CONTENT_CLASS_NAME,
  PICKER_CHECK_CLASS_NAME,
  PICKER_SURFACE_CLASS_NAME,
} from "@cloudroom/shared-ui/option-display";
import {
  encodeProviderValue,
  parseEnvironmentValue,
  type ParsedEnvironmentValue,
} from "./environment-picker-value";
import { formatHostUpdateStatus } from "@/lib/host-update-status";
import { formatRelativeTime } from "@/lib/relative-time";
import { selectHosts } from "@/hooks/queries/host-queries";
import { providerInputsControlRequired } from "./environment-provider-inputs";
import { PickerLoadingRows } from "./PickerLoadingRows";
import { MachineIcon } from "@/components/machines/MachineLabel";
import { searchPickerOptions } from "./picker-search";
import { useResetPickerScroll } from "./useResetPickerScroll";

interface SelectedEnvironment {
  modeLabel: string;
  compactModeLabel: string;
  icon: IconName;
  usePlaceIcon?: boolean;
}

const MACHINE_BADGE_CLASS_NAME =
  "shrink-0 rounded-sm border border-border bg-muted/40 px-1.5 py-0.5 text-2xs leading-none text-subtle-foreground";
const MACHINE_CONTEXTUAL_MENU_MIN_OPTIONS = 3;
const MACHINE_TARGET_CONTENT_CLASS_NAME =
  "grid min-w-0 flex-1 grid-cols-[0.375rem_0.875rem_minmax(0,1fr)] gap-x-2 max-md:pointer-coarse:grid-cols-[0.5rem_1.25rem_minmax(0,1fr)]";
const COMPACT_SHEET_PADDING_CLASS_NAME =
  "px-3.5 pt-0 pb-[max(1.5rem,env(safe-area-inset-bottom))]";
const DISABLED_NOTICE_CLASS_NAME =
  "whitespace-normal break-words text-xs text-muted-foreground";

function searchMachineHosts(
  hosts: readonly Host[],
  query: string,
): readonly Host[] {
  return searchPickerOptions({
    options: hosts,
    query,
    getLabel: (host) => host.name,
    getAliases: (host) => [host.id],
  });
}

function formatHostSecondaryMeta(
  host: Host,
  now: number,
): { label: string; isWarning: boolean } | null {
  const updateStatus = formatHostUpdateStatus(host);
  if (updateStatus !== null) {
    return { label: updateStatus, isWarning: true };
  }
  if (host.status !== "connected" && host.lastSeenAt !== null) {
    return {
      label: `last seen ${formatRelativeTime({ timestamp: host.lastSeenAt, now })}`,
      isWarning: false,
    };
  }
  return null;
}

function orderLocalHostFirst(
  hosts: readonly Host[],
  localDaemonHostId: string | null,
): Host[] {
  return [...hosts].sort(
    (left, right) =>
      Number(left.id !== localDaemonHostId) -
      Number(right.id !== localDaemonHostId),
  );
}

type CloudEnvironmentChoice = { id: string; name: string };

const cloudLabel = (environment: CloudEnvironmentChoice | null | undefined) =>
  environment
    ? `${CLOUDROOM_CLOUD_PRIMARY} · ${environment.name}`
    : CLOUDROOM_CLOUD_PRIMARY;

export interface EnvironmentPickerMachines {
  hosts: readonly Host[];
  localDaemonHostId: string | null;
  primaryHostId: string | null;
}

export interface EnvironmentPickerUIProps {
  value: string;
  sources: readonly ProjectSource[];
  host: Host | null;
  isLocal: boolean;
  muted?: boolean;
  disabled?: boolean;
  isLoading?: boolean;
  className?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  defaultOpen?: boolean;
  modal?: boolean;
  machines?: EnvironmentPickerMachines | null;
  cloud?: {
    selected: boolean;
    unavailableReason: string | null;
    note?: string;
    /** Named Cloud environments, one row each. Most accounts have none and see only "Cloud". */
    environments?: readonly CloudEnvironmentChoice[];
    /** The one the thread starts in. Null or missing is Default, shown as plain "Cloud". */
    environment?: CloudEnvironmentChoice | null;
    /** Null picks Default. The typed `/cloud` command passes nothing, which keeps the environment. */
    onSelect: (environmentId?: string | null) => void;
    vps?: {
      selected: boolean;
      busy: boolean;
      description: string;
      onSelect: () => void;
    };
    onAddMachine?: () => void;
  };
  onRequestMachineSetup?: (host: Host) => void;
  providers?: readonly SystemEnvironmentProvider[];
  projectless?: boolean;
  providersByHostId?: ReadonlyMap<
    string,
    readonly SystemEnvironmentProvider[] | undefined
  >;
  selectedProviderHostId?: string | null;
  inputsControlProviderIds?: ReadonlySet<string>;
  multiMachinePickerEnabled?: boolean;
  onSelectProvider?: (
    provider: SystemEnvironmentProvider,
    hostId: string | null,
  ) => void;
  onSelectHost?: (hostId: string) => void;
}

export const PROVIDER_INPUTS_CONTROL_MISSING_REASON =
  "Needs its plugin's control";

const NO_INPUTS_CONTROL_PROVIDER_IDS: ReadonlySet<string> = new Set();

interface SelectionScope {
  value: string;
  selectedProviderHostId: string | null;
  providersByHostId: EnvironmentPickerUIProps["providersByHostId"];
  inputsControlProviderIds: ReadonlySet<string>;
  compact: boolean;
  onSelectProvider:
    | ((provider: SystemEnvironmentProvider, hostId: string | null) => void)
    | undefined;
}

function machineOptionLabel(
  providerId: string,
  projectless: boolean,
): string | null {
  if (providerId === "git-worktree") return "Worktree";
  return providerId === "project-checkout" || projectless ? "Primary" : null;
}

function localPresentation(providerId: string, projectless: boolean) {
  return (
    cloudroomEnvironmentPresentation(providerId, "local") ??
    (projectless ? { label: "Local", icon: "Laptop" as const } : null)
  );
}

function providerValueSelected(
  value: string,
  provider: SystemEnvironmentProvider,
): boolean {
  return value === encodeProviderValue(provider.id);
}

function resolveProviderMeta(
  provider: SystemEnvironmentProvider,
  inputsControlProviderIds: ReadonlySet<string>,
  showDescription = true,
) {
  const disabledReason =
    provider.availability?.status === "unavailable"
      ? provider.availability.message
      : !inputsControlProviderIds.has(provider.id) &&
          providerInputsControlRequired(provider)
        ? PROVIDER_INPUTS_CONTROL_MISSING_REASON
        : null;
  return {
    disabled: disabledReason !== null,
    description: !showDescription
      ? undefined
      : provider.availability?.status === "setup-required"
        ? provider.availability.message
        : (disabledReason ?? undefined),
  };
}

function scopedProviders(
  providers: readonly SystemEnvironmentProvider[],
  hostId: string | null,
  scope: SelectionScope,
): readonly SystemEnvironmentProvider[] {
  let hostProviders = providers;
  if (hostId !== null && scope.providersByHostId !== undefined) {
    const resolvedById = new Map(
      (scope.providersByHostId.get(hostId) ?? []).map((p) => [p.id, p]),
    );
    hostProviders = providers.flatMap((p) => {
      const resolved = resolvedById.get(p.id);
      return resolved === undefined ? [] : [resolved];
    });
  }
  return hostProviders.filter(
    (provider) =>
      provider.availability?.status !== "unavailable" ||
      (providerValueSelected(scope.value, provider) &&
        scope.selectedProviderHostId === hostId),
  );
}

function resolveSelectedEnvironment(args: {
  cloud: EnvironmentPickerUIProps["cloud"];
  projectless: boolean;
  parsed: ParsedEnvironmentValue;
  selectedProvider: SystemEnvironmentProvider | undefined;
  selectedMachineName: string | null;
  selectedProviderHostId: string | null;
  localDaemonHostId: string | null;
  availableHost: Host | null;
  hostUnavailableReason: string | null;
}): SelectedEnvironment {
  const {
    cloud,
    projectless,
    parsed,
    selectedProvider,
    selectedMachineName,
    selectedProviderHostId,
    localDaemonHostId,
    availableHost,
    hostUnavailableReason,
  } = args;

  if (cloud?.selected) {
    return {
      modeLabel: cloudLabel(cloud.environment),
      compactModeLabel: cloud.environment?.name ?? CLOUDROOM_CLOUD_PRIMARY,
      icon: "Cloud",
      usePlaceIcon: true,
    };
  }
  if (cloud?.vps?.selected) {
    return {
      modeLabel: "VPS",
      compactModeLabel: "VPS",
      icon: "Server",
      usePlaceIcon: true,
    };
  }
  if (cloud && selectedProvider) {
    if (
      selectedMachineName !== null &&
      selectedProviderHostId !== localDaemonHostId
    ) {
      return {
        modeLabel:
          selectedProvider.id === "git-worktree"
            ? `${selectedMachineName} · Worktree`
            : selectedMachineName,
        compactModeLabel: selectedMachineName,
        icon: "Laptop",
        usePlaceIcon: true,
      };
    }
    const presentation = localPresentation(selectedProvider.id, projectless);
    if (presentation !== null) {
      return {
        modeLabel: presentation.label,
        compactModeLabel: presentation.label,
        icon: presentation.icon,
        usePlaceIcon: true,
      };
    }
    return {
      modeLabel: `Local · ${selectedProvider.displayName}`,
      compactModeLabel: selectedProvider.displayName,
      icon: "Laptop",
      usePlaceIcon: true,
    };
  }
  if (
    selectedProvider !== undefined &&
    (selectedProvider.machineProviderId || hostUnavailableReason === null)
  ) {
    const showsHost =
      !selectedProvider.machineProviderId && selectedMachineName !== null;
    return {
      modeLabel: showsHost
        ? `${selectedMachineName} · ${selectedProvider.displayName}`
        : selectedProvider.displayName,
      compactModeLabel: selectedProvider.displayName,
      icon: pluginIconName(selectedProvider.icon),
    };
  }
  if (hostUnavailableReason !== null) {
    return {
      modeLabel: selectedMachineName
        ? `${selectedMachineName} · ${hostUnavailableReason}`
        : hostUnavailableReason,
      compactModeLabel: availableHost ? "Offline" : "No host",
      icon: "AlertTriangle",
    };
  }
  if (parsed?.type === "reuse") {
    return {
      modeLabel: "Reuse",
      compactModeLabel: "Reuse",
      icon: REUSE_ENVIRONMENT_ICON_NAME,
    };
  }
  return {
    modeLabel: "Environment",
    compactModeLabel: "Env",
    icon: "Laptop",
  };
}

export function EnvironmentPickerUI({
  value,
  sources,
  host,
  isLocal,
  muted,
  disabled = false,
  isLoading = false,
  className,
  open,
  onOpenChange,
  defaultOpen,
  modal = false,
  machines,
  cloud,
  onRequestMachineSetup,
  providers = [],
  projectless = false,
  providersByHostId,
  selectedProviderHostId = null,
  inputsControlProviderIds = NO_INPUTS_CONTROL_PROVIDER_IDS,
  multiMachinePickerEnabled = false,
  onSelectProvider,
  onSelectHost,
}: EnvironmentPickerUIProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(
    defaultOpen ?? false,
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [previewHostId, setPreviewHostId] = useState<string | null>(null);
  const [openedAt, setOpenedAt] = useState<number | null>(null);
  const commandRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listRef = useResetPickerScroll<HTMLDivElement>(searchQuery);
  const isCompactViewport = useIsCompactViewport();

  const localDaemonHostId = machines?.localDaemonHostId ?? null;
  const primaryHostId = machines?.primaryHostId ?? null;
  const orderedHosts = machines
    ? orderLocalHostFirst(
        selectHosts(machines.hosts, "persistent"),
        localDaemonHostId,
      )
    : [];
  const hasMultipleMachines = orderedHosts.length > 1;
  const availableHost = host?.type === "ephemeral" ? null : host;
  const hostId = availableHost?.id ?? null;
  const showSearch =
    cloud === undefined &&
    multiMachinePickerEnabled &&
    orderedHosts.length >= MACHINE_CONTEXTUAL_MENU_MIN_OPTIONS;
  const hostUnavailableReason = !availableHost
    ? "No host connected"
    : availableHost.status !== "connected"
      ? "Host is offline"
      : null;

  const parsed = parseEnvironmentValue(value);
  const selectedProvider =
    parsed?.type === "provider"
      ? providers.find((p) => p.id === parsed.environmentProviderId)
      : undefined;
  const selectedMachineName =
    hasMultipleMachines &&
    parsed?.type === "provider" &&
    selectedProviderHostId !== null
      ? (orderedHosts.find((item) => item.id === selectedProviderHostId)
          ?.name ?? null)
      : null;

  const environmentProviders = providers.filter(
    (p) => !p.machineProviderId && p.requires.projectless === projectless,
  );
  const hostlessProviders = providers.filter(
    (p) =>
      Boolean(p.machineProviderId) && p.requires.projectless === projectless,
  );
  const selected = resolveSelectedEnvironment({
    cloud,
    projectless,
    parsed,
    selectedProvider,
    selectedMachineName,
    selectedProviderHostId,
    localDaemonHostId,
    availableHost,
    hostUnavailableReason,
  });

  const pickerOpen = open ?? uncontrolledOpen;
  const closeMenu = () => {
    setUncontrolledOpen(false);
    onOpenChange?.(false);
    setSearchQuery("");
    setPreviewHostId(null);
    setOpenedAt(null);
  };
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) return closeMenu();
    setUncontrolledOpen(true);
    onOpenChange?.(true);
    setSearchQuery("");
    setPreviewHostId(null);
    setOpenedAt(Date.now());
  };

  const selectProvider = onSelectProvider
    ? (provider: SystemEnvironmentProvider, providerHostId: string | null) => {
        onSelectProvider(provider, providerHostId);
        closeMenu();
      }
    : undefined;
  const requestMachineSetup = onRequestMachineSetup
    ? (machineHost: Host) => {
        onRequestMachineSetup(machineHost);
        closeMenu();
      }
    : undefined;

  const scope: SelectionScope = {
    value: cloud?.selected || cloud?.vps?.selected ? "" : value,
    selectedProviderHostId,
    providersByHostId,
    inputsControlProviderIds,
    compact: isCompactViewport,
    onSelectProvider: selectProvider,
  };
  const separator = (
    <CommandSeparator
      className={isCompactViewport ? "mx-4 my-2 shrink-0" : "mx-0 shrink-0 bg-accent"}
    />
  );

  const renderProviderRow = (
    provider: SystemEnvironmentProvider,
    targetHostId: string | null,
    isSelected: boolean,
    alignIconWithMachine = false,
  ) => {
    const meta = resolveProviderMeta(provider, inputsControlProviderIds);
    return (
      <EnvironmentMenuItem
        key={provider.id}
        value={`provider:${targetHostId ?? "any"}:${provider.id}`}
        provider={provider}
        label={provider.displayName}
        description={meta.description}
        icon={pluginIconName(provider.icon)}
        selected={isSelected}
        disabled={meta.disabled}
        alignIconWithMachine={alignIconWithMachine}
        compact={isCompactViewport}
        onSelect={() => selectProvider?.(provider, targetHostId)}
      />
    );
  };

  let menuContent;
  if (cloud) {
    const cloudMachineProviders = environmentProviders.filter(
      (p) => machineOptionLabel(p.id, projectless) !== null,
    );
    menuContent = (
      <>
        {hasMultipleMachines ? (
          orderedHosts.map((machineHost) => (
            <MachineSection
              key={machineHost.id}
              host={machineHost}
              isThisMachine={machineHost.id === localDaemonHostId}
              source={
                findLocalPathProjectSourceForHost(sources, machineHost.id) ??
                null
              }
              openedAt={openedAt}
              providers={cloudMachineProviders}
              providerLabel={(p) =>
                machineOptionLabel(p.id, projectless) ?? p.displayName
              }
              scope={scope}
              onRequestMachineSetup={requestMachineSetup}
            />
          ))
        ) : (
          <CommandGroup>
            {hostUnavailableReason !== null ? (
              <CommandItem
                value="host-unavailable"
                disabled
                className={DISABLED_NOTICE_CLASS_NAME}
              >
                {hostUnavailableReason}
              </CommandItem>
            ) : selectProvider !== undefined && hostId !== null ? (
              scopedProviders(environmentProviders, hostId, { ...scope, value })
                .flatMap((provider) => {
                  const presentation = localPresentation(
                    provider.id,
                    projectless,
                  );
                  return presentation === null
                    ? []
                    : [{ provider, presentation }];
                })
                .sort(
                  (left, right) =>
                    Number(left.provider.id !== "project-checkout") -
                    Number(right.provider.id !== "project-checkout"),
                )
                .map(({ provider, presentation }) => {
                  const meta = resolveProviderMeta(
                    provider,
                    inputsControlProviderIds,
                  );
                  return (
                    <EnvironmentMenuItem
                      key={provider.id}
                      value={`provider:${hostId}:${provider.id}`}
                      label={presentation.label}
                      description={meta.description}
                      icon={presentation.icon}
                      selected={
                        providerValueSelected(scope.value, provider) &&
                        selectedProviderHostId === hostId
                      }
                      disabled={meta.disabled}
                      compact={isCompactViewport}
                      onSelect={() => selectProvider(provider, hostId)}
                    />
                  );
                })
            ) : null}
          </CommandGroup>
        )}
        {separator}
        <CommandGroup>
          {[null, ...(cloud.environments ?? [])].map((environment) => (
            <EnvironmentMenuItem
              key={environment?.id ?? "default"}
              value={`cloud:${environment?.id ?? "primary-checkout"}`}
              label={cloudLabel(environment)}
              icon="Cloud"
              selected={
                cloud.selected && cloud.environment?.id === environment?.id
              }
              description={
                environment ? undefined : (cloud.unavailableReason ?? cloud.note)
              }
              disabled={cloud.unavailableReason !== null}
              compact={isCompactViewport}
              onSelect={() => {
                cloud.onSelect(environment?.id ?? null);
                closeMenu();
              }}
            />
          ))}
          {cloud.vps ? (
            <EnvironmentMenuItem
              value="cloud:vps"
              label="VPS"
              icon="Server"
              selected={cloud.vps.selected}
              description={cloud.vps.description}
              compact={isCompactViewport}
              onSelect={() => {
                cloud.vps?.onSelect();
                closeMenu();
              }}
            />
          ) : null}
          {cloud.onAddMachine ? (
            <EnvironmentMenuItem
              value="cloud:add-machine"
              label="Add machine"
              icon="Plus"
              selected={false}
              muted
              compact={isCompactViewport}
              onSelect={() => {
                closeMenu();
                cloud.onAddMachine?.();
              }}
            />
          ) : null}
        </CommandGroup>
      </>
    );
  } else if (hasMultipleMachines && showSearch) {
    const filteredHosts = searchMachineHosts(orderedHosts, searchQuery);
    const selectedHostId =
      parsed?.type === "provider" ? selectedProviderHostId : hostId;
    const hasSelectedHostless = hostlessProviders.some((p) =>
      providerValueSelected(scope.value, p),
    );
    const activeHost =
      orderedHosts.find((item) => item.id === previewHostId) ??
      orderedHosts.find((item) => item.id === selectedHostId) ??
      (hasSelectedHostless
        ? undefined
        : (orderedHosts.find((item) => item.id === localDaemonHostId) ??
          orderedHosts.find((item) => item.id === primaryHostId) ??
          orderedHosts[0]));

    menuContent = (
      <>
        <div
          ref={listRef}
          data-machine-picker-list=""
          className="max-h-48 min-h-0 flex-1 overflow-y-auto overscroll-contain"
        >
          <CommandGroup heading="Machines">
            {filteredHosts.map((machineHost) => {
              const active = machineHost.id === activeHost?.id;
              return (
                <CommandItem
                  key={machineHost.id}
                  value={`machine:${machineHost.id}`}
                  aria-label={machineHost.name}
                  aria-current={active ? "true" : undefined}
                  onSelect={() => {
                    setPreviewHostId(machineHost.id);
                    onSelectHost?.(machineHost.id);
                  }}
                  className={cn(
                    "flex min-h-7 items-center gap-3 rounded-md py-1 text-xs max-md:py-2",
                    LIST_HOVER_TRANSITION,
                    active && "font-medium text-foreground",
                  )}
                >
                  <span
                    data-machine-target-content=""
                    className={cn(
                      MACHINE_TARGET_CONTENT_CLASS_NAME,
                      "items-center",
                    )}
                  >
                    <MachineStatusDot
                      connected={machineHost.status === "connected"}
                      className={COARSE_POINTER_DOT_SIZE_CLASS}
                    />
                    <span
                      data-machine-target-icon=""
                      className={COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS}
                    >
                      <MachineIcon host={machineHost} className="!size-full" />
                    </span>
                    <span className="min-w-0 truncate text-xs">
                      {machineHost.name}
                    </span>
                  </span>
                  {machineHost.id === localDaemonHostId ? (
                    <span className={MACHINE_BADGE_CLASS_NAME}>
                      this machine
                    </span>
                  ) : null}
                  <Icon
                    name="Check"
                    className={cn(
                      COARSE_POINTER_ICON_SIZE_CLASS,
                      PICKER_CHECK_CLASS_NAME,
                      "shrink-0",
                      active ? "opacity-100" : "opacity-0",
                    )}
                  />
                </CommandItem>
              );
            })}
            {filteredHosts.length === 0 ? (
              <div className="px-2 py-[0.3125rem] text-xs text-muted-foreground max-md:py-2">
                No machines found
              </div>
            ) : null}
            {selectProvider
              ? hostlessProviders.map((provider) =>
                  renderProviderRow(
                    provider,
                    null,
                    activeHost === undefined &&
                      providerValueSelected(scope.value, provider),
                    true,
                  ),
                )
              : null}
          </CommandGroup>
        </div>
        {activeHost ? (
          <>
            {separator}
            <div className="shrink-0">
              <MachineSection
                host={activeHost}
                isThisMachine={activeHost.id === localDaemonHostId}
                source={
                  findLocalPathProjectSourceForHost(sources, activeHost.id) ??
                  null
                }
                openedAt={openedAt}
                providers={environmentProviders}
                contextual
                scope={scope}
                onRequestMachineSetup={requestMachineSetup}
              />
            </div>
          </>
        ) : null}
      </>
    );
  } else {
    const hostlessSection =
      selectProvider !== undefined && hostlessProviders.length > 0 ? (
        <>
          {environmentProviders.length > 0 ? separator : null}
          <CommandGroup className="shrink-0">
            {hostlessProviders.map((provider) =>
              renderProviderRow(
                provider,
                null,
                providerValueSelected(scope.value, provider),
              ),
            )}
          </CommandGroup>
        </>
      ) : null;

    menuContent = hasMultipleMachines ? (
      <>
        {orderedHosts.map((machineHost) => (
          <MachineSection
            key={machineHost.id}
            host={machineHost}
            isThisMachine={machineHost.id === localDaemonHostId}
            source={
              findLocalPathProjectSourceForHost(sources, machineHost.id) ?? null
            }
            openedAt={openedAt}
            providers={environmentProviders}
            scope={scope}
            onRequestMachineSetup={requestMachineSetup}
          />
        ))}
        {hostlessSection}
      </>
    ) : (
      <>
        <CommandGroup
          heading={isLocal ? undefined : (availableHost?.name ?? undefined)}
        >
          {hostUnavailableReason !== null ? (
            <CommandItem
              value="host-unavailable"
              disabled
              className={DISABLED_NOTICE_CLASS_NAME}
            >
              {hostUnavailableReason}
            </CommandItem>
          ) : selectProvider !== undefined && hostId !== null ? (
            scopedProviders(environmentProviders, hostId, scope).map(
              (provider) =>
                renderProviderRow(
                  provider,
                  hostId,
                  providerValueSelected(scope.value, provider) &&
                    selectedProviderHostId === hostId,
                ),
            )
          ) : null}
        </CommandGroup>
        {hostlessSection}
      </>
    );
  }

  return (
    <Popover open={pickerOpen} onOpenChange={handleOpenChange} modal={modal}>
      <PopoverTrigger asChild disabled={disabled}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label="Environment"
          aria-busy={isLoading}
          disabled={disabled}
          data-promptbox-shrinkable-control=""
          className={cn(
            OPTION_BASE_CLASS_NAME,
            !disabled && OPTION_INTERACTIVE_CLASS_NAME,
            !disabled && LIST_HOVER_TRANSITION,
            muted && OPTION_MUTED_CLASS_NAME,
            disabled && "cursor-default disabled:opacity-100",
            className,
          )}
        >
          <span className={OPTION_TRIGGER_CONTENT_CLASS_NAME}>
            {cloud?.selected ||
            selected.usePlaceIcon ||
            selectedProvider === undefined ? (
              <Icon
                name={isLoading ? "Spinner" : selected.icon}
                className={cn(
                  COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS,
                  isLoading && "animate-spin",
                  !isLoading && selected.icon === "Cloud" && "cloud-icon",
                )}
              />
            ) : (
              <EnvironmentProviderIcon
                provider={selectedProvider}
                className={COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS}
              />
            )}
            {isLoading ? (
              <>
                <span className="sr-only">Loading environments</span>
                <Skeleton
                  aria-hidden
                  data-environment-loading-placeholder="trigger"
                  className="h-3 w-20 shrink-0 rounded-sm"
                />
              </>
            ) : (
              <>
                <span
                  className={cn(
                    "min-w-0 truncate",
                    cloud?.selected && "max-w-48",
                  )}
                  data-promptbox-full-label=""
                >
                  {selected.modeLabel}
                </span>
                <span
                  className="min-w-0 truncate"
                  data-promptbox-compact-label=""
                  data-promptbox-hide-tiny=""
                >
                  {selected.compactModeLabel}
                </span>
              </>
            )}
          </span>
          {disabled ? null : (
            <Icon
              name="ChevronDown"
              className={cn(
                "shrink-0 text-muted-foreground",
                COARSE_POINTER_COMPACT_ICON_SIZE_CLASS,
              )}
            />
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        aria-label="Environment"
        mobileTitle="Environment"
        mobileClassName={FLOATING_DRAWER_CLASS_NAME}
        autoFocusRef={
          isLoading ? undefined : showSearch ? searchInputRef : commandRef
        }
        className={cn(
          "flex max-h-[min(var(--radix-popover-content-available-height),calc(100dvh-0.5rem))] w-[18.75rem] flex-col overflow-hidden p-0 max-md:min-h-0 max-md:w-full max-md:flex-1",
          PICKER_SURFACE_CLASS_NAME,
          isLoading && "min-w-52",
          isCompactViewport && COMPACT_SHEET_PADDING_CLASS_NAME,
        )}
      >
        {isCompactViewport && !isLoading ? (
          <div className="shrink-0 px-4 pt-1 pb-2 text-sm text-subtle-foreground">
            Environment
          </div>
        ) : null}
        {isLoading ? (
          <PickerLoadingRows
            label="Loading environments"
            rowDataAttribute="data-environment-loading-row"
          />
        ) : (
          <Command
            ref={commandRef}
            label="Search machines"
            shouldFilter={false}
            className="min-h-0 md:bg-transparent [&_[cmdk-input-wrapper]]:border-accent"
          >
            {showSearch ? (
              <CommandInput
                ref={searchInputRef}
                aria-label="Search machines"
                placeholder="Search machines"
                value={searchQuery}
                onValueChange={setSearchQuery}
                className="h-9 text-xs caret-primary placeholder:text-muted-foreground/50"
              />
            ) : null}
            <CommandList
              ref={showSearch ? undefined : listRef}
              className={cn(
                "min-h-0 max-h-none flex-1 overscroll-contain",
                showSearch && "flex flex-col overflow-hidden",
              )}
            >
              {menuContent}
            </CommandList>
          </Command>
        )}
      </PopoverContent>
    </Popover>
  );
}

function MachineSection({
  host,
  isThisMachine,
  source,
  openedAt,
  providers,
  providerLabel,
  contextual = false,
  scope,
  onRequestMachineSetup,
}: {
  host: Host;
  isThisMachine: boolean;
  source: ProjectSource | null;
  openedAt: number | null;
  providers: readonly SystemEnvironmentProvider[];
  providerLabel?: (provider: SystemEnvironmentProvider) => string;
  contextual?: boolean;
  scope: SelectionScope;
  onRequestMachineSetup: ((host: Host) => void) | undefined;
}) {
  const [mountedAt] = useState(() => Date.now());
  const connected = host.status === "connected";
  const selectable = connected && host.lifecycle.phase === "active";
  const meta = formatHostSecondaryMeta(host, openedAt ?? mountedAt);
  const hostProviders = scopedProviders(providers, host.id, scope);

  return (
    <CommandGroup
      heading={
        <span className="flex items-center gap-1.5">
          {contextual ? null : <MachineStatusDot connected={connected} />}
          <span className="min-w-0 truncate">
            {contextual ? `On ${host.name}` : host.name}
          </span>
          {!contextual && isThisMachine ? (
            <span className={MACHINE_BADGE_CLASS_NAME}>this machine</span>
          ) : null}
          {meta ? (
            <span
              className={cn(
                "ml-auto shrink-0 pl-2 text-2xs",
                meta.isWarning && "text-warning-foreground",
              )}
            >
              {meta.label}
            </span>
          ) : null}
        </span>
      }
    >
      {scope.onSelectProvider !== undefined
        ? hostProviders.map((provider) => {
            const providerMeta = resolveProviderMeta(
              provider,
              scope.inputsControlProviderIds,
              connected,
            );
            return (
              <EnvironmentMenuItem
                key={provider.id}
                value={`provider:${host.id}:${provider.id}`}
                provider={provider}
                label={providerLabel?.(provider) ?? provider.displayName}
                description={providerMeta.description}
                icon={pluginIconName(provider.icon)}
                selected={
                  providerValueSelected(scope.value, provider) &&
                  scope.selectedProviderHostId === host.id
                }
                disabled={!selectable || providerMeta.disabled}
                compact={scope.compact}
                onSelect={() => scope.onSelectProvider?.(provider, host.id)}
              />
            );
          })
        : null}
      {source === null && onRequestMachineSetup && connected ? (
        <EnvironmentMenuItem
          value={`setup:${host.id}`}
          label={`Set up on ${host.name}…`}
          icon="Plus"
          selected={false}
          compact={scope.compact}
          onSelect={() => onRequestMachineSetup(host)}
        />
      ) : source === null && hostProviders.length === 0 ? (
        <CommandItem
          value={`not-set-up:${host.id}`}
          disabled
          className={DISABLED_NOTICE_CLASS_NAME}
        >
          Not set up for this project
        </CommandItem>
      ) : null}
    </CommandGroup>
  );
}

function EnvironmentMenuItem({
  value,
  provider,
  label,
  description,
  icon,
  selected,
  onSelect,
  disabled,
  alignIconWithMachine = false,
  muted = false,
  compact,
}: {
  value: string;
  provider?: SystemEnvironmentProvider;
  label: string;
  description?: string;
  icon: IconName;
  selected: boolean;
  onSelect: () => void;
  disabled?: boolean;
  alignIconWithMachine?: boolean;
  muted?: boolean;
  compact: boolean;
}) {
  const iconSizeClass = compact
    ? "shrink-0"
    : COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS;
  const menuIcon =
    provider === undefined ? (
      <Icon
        name={icon}
        className={cn(
          alignIconWithMachine ? "!size-full" : iconSizeClass,
          icon === "Cloud"
            ? "cloud-icon"
            : !alignIconWithMachine && "text-muted-foreground",
        )}
      />
    ) : (
      <EnvironmentProviderIcon
        provider={provider}
        className={cn(
          !alignIconWithMachine && "text-muted-foreground",
          alignIconWithMachine ? "!size-full !min-h-0 !min-w-0" : iconSizeClass,
        )}
      />
    );

  return (
    <CommandItem
      value={value}
      disabled={disabled}
      aria-current={selected ? "true" : undefined}
      onSelect={() => {
        if (!disabled) onSelect();
      }}
      className={cn(
        "flex items-start justify-between gap-3 whitespace-normal",
        compact
          ? "min-h-[54px] items-center rounded-[18px] px-4 py-2.5 [&>[data-icon-root]]:!size-5"
          : cn("min-h-7 rounded-md py-1.5 text-xs max-md:py-2", selected && "font-medium"),
        compact && !alignIconWithMachine && "[&_[data-icon-root]]:!size-[22px]",
        compact &&
          (selected
            ? "bg-composer font-medium shadow-message data-[selected=true]:bg-composer"
            : "data-[selected=true]:bg-transparent"),
        muted && (compact ? "text-subtle-foreground" : "text-muted-foreground/70"),
        LIST_HOVER_TRANSITION,
      )}
    >
      <span
        data-machine-target-content={alignIconWithMachine ? "" : undefined}
        className={cn(
          alignIconWithMachine
            ? MACHINE_TARGET_CONTENT_CLASS_NAME
            : "flex min-w-0 flex-1 gap-2",
          compact ? "items-center gap-3.5" : "items-start",
        )}
      >
        {alignIconWithMachine ? (
          <>
            <span
              aria-hidden
              data-machine-status-spacer=""
              className={COARSE_POINTER_DOT_SIZE_CLASS}
            />
            <span
              data-machine-target-icon=""
              className={cn(
                "mt-px text-muted-foreground max-md:pointer-coarse:mt-0",
                COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS,
              )}
            >
              {menuIcon}
            </span>
          </>
        ) : compact ? (
          menuIcon
        ) : (
          // One text line tall, so any icon size centers on the first line.
          <span className="flex h-4 shrink-0 items-center">{menuIcon}</span>
        )}
        <span className="flex min-w-0 flex-col">
          <span
            className={cn(
              "whitespace-normal break-words",
              compact ? "text-[17px] leading-snug" : "text-xs",
            )}
          >
            {label}
          </span>
          {description ? (
            <span
              className={cn(
                "mt-0.5 whitespace-normal break-words leading-snug text-muted-foreground",
                compact ? "text-sm font-normal" : "text-xs",
              )}
            >
              {description}
            </span>
          ) : null}
        </span>
      </span>
      <Icon
        name="Check"
        className={cn(
          COARSE_POINTER_ICON_SIZE_CLASS,
          !compact && PICKER_CHECK_CLASS_NAME,
          !compact && "mt-px",
          "shrink-0",
          selected ? "opacity-100" : "opacity-0",
        )}
      />
    </CommandItem>
  );
}
