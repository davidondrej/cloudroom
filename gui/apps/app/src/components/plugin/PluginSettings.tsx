import type { ReactNode } from "react";
import { RoomHttpError } from "@cloudroom/sdk/browser";
import { Button } from "@cloudroom/shared-ui/button";
import {
  ResourceDetailConfigurationSection,
  ResourceDetailOverviewSection,
  ResourceDetailPanel,
  ResourceDetailStack,
} from "@cloudroom/shared-ui/resource-list";
import { Skeleton } from "@cloudroom/shared-ui/skeleton";
import { Switch } from "@cloudroom/shared-ui/switch";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PluginMachineServerAccessNotice } from "@/components/machines/MachineServerAccessNotice";
import { AgentTip } from "@/components/settings/AgentTip";
import { ScopedInstructionRules } from "@/components/settings/ScopedInstructionRules";
import { appToast } from "@/components/ui/app-toast.js";
import { invalidatePluginList } from "@/hooks/cache-owners/plugin-cache-owner";
import { invalidateMachineProviders } from "@/hooks/cache-owners/system-cache-effects";
import {
  usePluginList,
  usePluginSettingsView,
  type PluginListItem,
} from "@/hooks/queries/plugin-settings-queries";
import { getMutationErrorMessage } from "@/lib/mutation-errors";
import { usePluginSlots } from "@/lib/plugin-slots";
import { PluginIcon } from "./PluginIcon";
import { PluginSettingsSections } from "./PluginSettingsSections";
import { formatPluginError } from "./plugin-runtime-helpers";
import { AutosavingPluginSetting } from "./settings/AutosavingPluginSetting";
import { useSetPluginEnabled } from "./useSetPluginEnabled";

const SPECIAL_PLUGIN_IDS = {
  accounts: "accounts",
  connect: "connect",
  customInstructions: "custom-instructions",
} as const;

const EDITABLE_STATUSES = new Set([
  "degraded",
  "needs-configuration",
  "running",
]);

const RECESSED_SETTINGS_PANEL_CLASS = "border-0 bg-surface-recessed px-3 py-3";
const FETCH_SETTINGS_ERROR_FALLBACK = "Could not load this plugin's settings.";

function isPluginSettingsEditable(plugin: PluginListItem): boolean {
  return plugin.enabled && EDITABLE_STATUSES.has(plugin.status);
}

function useTogglePluginEnabled(pluginId: string) {
  const queryClient = useQueryClient();
  const setPluginEnabled = useSetPluginEnabled();

  return useMutation({
    meta: { showErrorToast: false },
    mutationFn: (enabled: boolean) => setPluginEnabled(pluginId, enabled),
    onError: (failure, enabled) => {
      appToast.error(
        `${enabled ? "Enabling" : "Disabling"} ${pluginId} failed`,
        {
          description: formatPluginError(failure),
        },
      );
    },
    onSettled: async () => {
      await invalidatePluginList({ queryClient });
      await invalidateMachineProviders({ queryClient });
    },
  });
}

function FieldSkeletonRow() {
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex h-5 items-center">
        <Skeleton className="h-3.5 w-40 max-w-[60%]" />
      </div>
      <div className="flex h-4 items-center">
        <Skeleton className="h-3 w-72 max-w-full" />
      </div>
    </div>
  );
}

function SettingsLoadingSkeleton() {
  return (
    <div
      aria-busy="true"
      className="mx-auto w-full max-w-5xl"
      data-testid="plugin-settings-skeleton"
      role="status"
    >
      <span className="sr-only">Loading plugin settings…</span>
      <div aria-hidden>
        <header className="flex items-center justify-between gap-4">
          <div className="flex min-w-0 items-center gap-3">
            <Skeleton className="size-9 shrink-0" />
            <div className="min-w-0">
              <div className="flex h-7 items-center">
                <Skeleton className="h-4 w-44 max-w-full" />
              </div>
              <div className="flex h-4 items-center">
                <Skeleton className="h-3 w-80 max-w-full" />
              </div>
            </div>
          </div>
          <Skeleton className="h-5 w-9 shrink-0 rounded-full" />
        </header>
        <ResourceDetailStack className="mt-6">
          <ResourceDetailConfigurationSection
            label={<Skeleton className="h-3.5 w-24" />}
          >
            <ResourceDetailPanel
              className={RECESSED_SETTINGS_PANEL_CLASS}
              surface="recessed"
            >
              <div className="space-y-4">
                <FieldSkeletonRow />
                <FieldSkeletonRow />
              </div>
            </ResourceDetailPanel>
          </ResourceDetailConfigurationSection>
          <ResourceDetailOverviewSection
            label={<Skeleton className="h-3.5 w-28" />}
          >
            <div className="flex h-5 items-center">
              <Skeleton className="h-3 w-96 max-w-full" />
            </div>
          </ResourceDetailOverviewSection>
        </ResourceDetailStack>
      </div>
    </div>
  );
}

function SettingsErrorBanner({
  error,
  retrying,
  onRetry,
}: {
  error: unknown;
  retrying: boolean;
  onRetry: () => void;
}) {
  const message =
    error instanceof RoomHttpError
      ? getMutationErrorMessage({
          error,
          fallbackMessage: FETCH_SETTINGS_ERROR_FALLBACK,
        }).slice(0, 300)
      : FETCH_SETTINGS_ERROR_FALLBACK;

  return (
    <div className="flex items-center justify-between gap-3" role="alert">
      <p className="min-w-0 break-words text-xs text-destructive">{message}</p>
      <Button disabled={retrying} onClick={onRetry} size="sm" variant="outline">
        Retry
      </Button>
    </div>
  );
}

function PluginSettingsHeader({
  plugin,
  checked,
  togglePending,
  onToggle,
  headerActions,
}: {
  plugin: PluginListItem;
  checked: boolean;
  togglePending: boolean;
  onToggle: (next: boolean) => void;
  headerActions?: ReactNode;
}) {
  return (
    <header className="flex items-center justify-between gap-4">
      <div className="flex min-w-0 items-center gap-3">
        <div className="size-9 shrink-0">
          <PluginIcon
            className="size-full"
            compactIconUrl={plugin.compactIconUrl}
            icon={plugin.icon}
            pluginId={plugin.id}
          />
        </div>
        <div className="min-w-0">
          <h1 className="truncate text-lg font-semibold text-foreground">
            {plugin.name ?? plugin.id}
          </h1>
          {plugin.description ? (
            <p className="text-xs text-subtle-foreground">
              {plugin.description}
            </p>
          ) : null}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {plugin.alwaysEnabled ? (
          <span className="rounded-full bg-surface-recessed px-2.5 py-1 text-xs font-medium text-muted-foreground">
            Built in · Always on
          </span>
        ) : (
          <Switch
            aria-label={`${checked ? "Disable" : "Enable"} ${plugin.id}`}
            checked={checked}
            disabled={togglePending}
            onCheckedChange={onToggle}
          />
        )}
        {headerActions}
      </div>
    </header>
  );
}

function resolveConfigurationSection({
  plugin,
  isEnabled,
  hasAnySettings,
}: {
  plugin: PluginListItem;
  isEnabled: boolean;
  hasAnySettings: boolean;
}): ReactNode {
  const active = isEnabled && plugin.enabled;

  if (plugin.id === SPECIAL_PLUGIN_IDS.customInstructions) {
    if (active) return <PluginSettingsDetail plugin={plugin} />;
    if (!isEnabled) {
      return (
        <p className="text-sm text-subtle-foreground">
          Custom instructions are off. Turn them on to use your saved
          instructions.
        </p>
      );
    }
    return null;
  }

  if (!active) return null;

  if (
    plugin.id === SPECIAL_PLUGIN_IDS.connect &&
    EDITABLE_STATUSES.has(plugin.status)
  ) {
    return <PluginSettingsSections pluginId={plugin.id} />;
  }

  if (!hasAnySettings) return null;

  return (
    <ResourceDetailConfigurationSection label="Configuration">
      <PluginSettingsDetail plugin={plugin} />
    </ResourceDetailConfigurationSection>
  );
}

export function PluginSettingsForm({ pluginId }: { pluginId: string }) {
  const query = usePluginSettingsView(pluginId, { enabled: true });
  const view = query.data;

  if (view === undefined) {
    return query.isError ? (
      <SettingsErrorBanner
        error={query.error}
        onRetry={() => void query.refetch()}
        retrying={query.isFetching}
      />
    ) : (
      <FieldSkeletonRow />
    );
  }

  const fields = Object.entries(view.schema);
  if (fields.length === 0) return null;

  return (
    <div className="space-y-4">
      {fields.map(([settingKey, descriptor]) => (
        <AutosavingPluginSetting
          descriptor={descriptor}
          key={settingKey}
          pluginId={pluginId}
          settingKey={settingKey}
          storedValue={view.values[settingKey]}
          valuesVersion={view.values}
        />
      ))}
    </div>
  );
}

export function PluginSettingsPage({
  children,
  pluginId,
}: {
  children?: ReactNode;
  pluginId: string;
}) {
  const listQuery = usePluginList({ enabled: true });

  if (listQuery.data === undefined) {
    if (listQuery.isError) {
      return (
        <p className="text-sm text-muted-foreground" role="status">
          Could not load plugin settings.
        </p>
      );
    }
    return pluginId === SPECIAL_PLUGIN_IDS.accounts ? null : (
      <SettingsLoadingSkeleton />
    );
  }

  const plugin =
    listQuery.data.plugins.find((entry) => entry.id === pluginId) ?? null;

  if (plugin === null) {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        This plugin is not installed.
      </p>
    );
  }

  return (
    <PluginSettingsContent key={plugin.id} plugin={plugin}>
      {children}
    </PluginSettingsContent>
  );
}

export function PluginSettingsContent({
  children,
  plugin,
  headerActions,
  detailSections,
}: {
  children?: ReactNode;
  plugin: PluginListItem;
  headerActions?: ReactNode;
  detailSections?: ReactNode;
}) {
  const { settingsSections } = usePluginSlots();
  const toggleMutation = useTogglePluginEnabled(plugin.id);

  const isEnabled = toggleMutation.isPending
    ? toggleMutation.variables
    : plugin.enabled;
  const hasAnySettings =
    plugin.hasSettings ||
    settingsSections.some((section) => section.pluginId === plugin.id);

  if (
    plugin.id === SPECIAL_PLUGIN_IDS.accounts &&
    isPluginSettingsEditable(plugin)
  ) {
    return (
      <div className="mx-auto w-full max-w-5xl">
        <PluginSettingsSections pluginId={plugin.id} showHeadings={false} />
      </div>
    );
  }

  const showActiveExtras = isEnabled && plugin.enabled;

  return (
    <div className="mx-auto w-full max-w-5xl">
      <PluginSettingsHeader
        checked={isEnabled}
        headerActions={headerActions}
        onToggle={(next) => toggleMutation.mutate(next)}
        plugin={plugin}
        togglePending={toggleMutation.isPending}
      />
      <ResourceDetailStack className="mt-6">
        {showActiveExtras ? (
          <PluginMachineServerAccessNotice pluginId={plugin.id} />
        ) : null}
        {resolveConfigurationSection({
          hasAnySettings,
          isEnabled,
          plugin,
        })}
        {showActiveExtras ? children : null}
        {detailSections}
      </ResourceDetailStack>
    </div>
  );
}

export function PluginSettingsDetail({ plugin }: { plugin: PluginListItem }) {
  const { settingsSections } = usePluginSlots();
  const hasSlotSections = settingsSections.some(
    (entry) => entry.pluginId === plugin.id,
  );
  const editable = isPluginSettingsEditable(plugin);

  if (!plugin.hasSettings && !hasSlotSections) return null;

  if (plugin.id === SPECIAL_PLUGIN_IDS.customInstructions && editable) {
    return (
      <div className="space-y-6">
        <AgentTip
          prompt="Add to my custom instructions: use pnpm, never npm"
          title="Your agent can change these settings too."
        />
        <PluginSettingsForm pluginId={plugin.id} />
        <ScopedInstructionRules />
      </div>
    );
  }

  const unavailableMessage = plugin.enabled
    ? `Settings are unavailable while the plugin is ${plugin.status}.`
    : "Enable this plugin to edit its settings.";

  return (
    <div className="space-y-6" data-testid={`plugin-detail-${plugin.id}`}>
      {plugin.hasSettings || !editable ? (
        <ResourceDetailPanel
          className={RECESSED_SETTINGS_PANEL_CLASS}
          surface="recessed"
        >
          {editable ? (
            <PluginSettingsForm key={plugin.id} pluginId={plugin.id} />
          ) : (
            <p className="text-xs text-muted-foreground">
              {unavailableMessage}
            </p>
          )}
        </ResourceDetailPanel>
      ) : null}
      {editable ? <PluginSettingsSections pluginId={plugin.id} /> : null}
    </div>
  );
}
