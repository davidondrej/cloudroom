import { useSyncExternalStore, type ReactNode } from "react";
import {
  ResourceActivitySection,
  ResourceDetailPage,
  ResourceDetailReleaseSection,
  ResourceDetailStack,
  ResourceInstallControl,
  ResourceOverflowMenu,
  type ResourceOverflowMenuItem,
} from "@cloudroom/shared-ui/resource-list";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import { formatHomePathForDisplay } from "@cloudroom/shared-ui/lib/utils";
import { Icon } from "@cloudroom/shared-ui/icon";
import { PluginSettingsContent } from "@/components/plugin/PluginSettings";
import { CheckPluginUpdatesButton } from "@/components/plugin/management/CheckPluginUpdatesButton";
import {
  PluginDetailReleaseControl,
  PluginDetailReleaseStatus,
  pluginHasUpdateSurfaces,
} from "@/components/plugin/management/PluginUpdatesCard";
import {
  CatalogEntryIconChip,
  formatAbsoluteDate,
  pluginInstallCountPresentation,
} from "@/components/plugin/management/plugin-ui";
import {
  PluginMarketplaceCategoryPill,
  PluginMarketplaceHeaderMetadata,
  PluginMarketplaceListingSections,
  PluginMoreFromAuthorSection,
} from "@/components/plugin/management/PluginMarketplaceListing";
import {
  pluginRuntimeStatusPresentation,
  type PluginRuntimeStatusPresentation,
} from "@/components/plugin/management/plugin-status";
import { PluginAuthorLink } from "@/components/plugin/management/PluginAuthorLink";
import { cardArt } from "@/components/plugin/management/PluginsFeatured";
import { pluginImprovedByCloudroom } from "@/components/plugin/management/plugin-marketplace-author";
import {
  DetailBanner,
  DetailFieldRow,
  DetailTable,
  PluginHealthBanner,
  PluginIncludes,
  PluginSchedules,
  PluginServices,
} from "@/components/tools/PluginCapabilities";
import {
  usePluginSource,
  type PluginCatalogSearchEntry,
} from "@/hooks/queries/plugin-catalog-queries";
import type { PluginListItem } from "@/hooks/queries/plugin-settings-queries";
import {
  getPluginFrontendDiagnostics,
  subscribePluginFrontendDiagnostics,
  type PluginFrontendDiagnostic,
} from "@/lib/plugins/loader";
import { useClipboardCopy } from "@/lib/composer/clipboard";

export function pluginIsLocalSource(plugin: PluginListItem): boolean {
  return plugin.source.startsWith("path:");
}

export function pluginRemovalLabel(plugin: PluginListItem): string {
  return pluginIsLocalSource(plugin) ? "Remove from Cloudroom" : "Uninstall";
}

export function pluginRemovalPrint(plugin: PluginListItem, removing: boolean) {
  const local = pluginIsLocalSource(plugin);
  const bundled = plugin.source.startsWith("builtin:");
  return {
    source: bundled ? "by Cloudroom" : plugin.sourceDisplay,
    action: local
      ? removing
        ? "Removing plugin"
        : "Remove plugin"
      : removing
        ? "Uninstalling plugin"
        : "Uninstall plugin",
    name: plugin.name ?? plugin.id,
    what: local
      ? "Deletes its settings, secrets and schedules. Its folder stays on your disk."
      : "Deletes its files, settings, secrets and schedules.",
    facts: local
      ? [
          "Moved the folder? Install the new one instead. That keeps its settings.",
        ]
      : [],
    icon: plugin.icon,
    iconUrl: plugin.compactIconUrl,
    art: bundled ? cardArt(plugin.id) : null,
    removes: true,
    pending: removing ? (local ? "Removing…" : "Uninstalling…") : null,
  };
}

function PluginPath({ path }: { path: string }) {
  const { copied, copy } = useClipboardCopy({
    text: path,
    errorMessage: "Failed to copy path.",
  });

  return (
    <TooltipProvider delayDuration={250}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={`Copy plugin path: ${path}`}
            onClick={() => void copy()}
            className="group -ml-1.5 mt-0.5 inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md px-1.5 py-0.5 text-xs text-subtle-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <span className="min-w-0 truncate text-left font-mono">
              {formatHomePathForDisplay(path)}
            </span>
            <Icon
              name={copied ? "Check" : "Copy"}
              className="size-3 shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
              aria-hidden
            />
          </button>
        </TooltipTrigger>
        <TooltipContent>{copied ? "Copied" : "Copy path"}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function CatalogPluginDetail({
  entry,
  onInstall,
  catalogEntries,
  onOpenPlugin,
}: {
  entry: PluginCatalogSearchEntry;
  onInstall: (entry: PluginCatalogSearchEntry) => void;
  catalogEntries: readonly PluginCatalogSearchEntry[];
  onOpenPlugin: (pluginId: string, marketplace?: string) => void;
}) {
  const count = pluginInstallCountPresentation(entry.installs);
  return (
    <ResourceDetailPage
      maxWidthClassName="max-w-5xl"
      leading={<CatalogEntryIconChip entry={entry} />}
      leadingClassName="size-10"
      title={entry.displayName}
      titleMeta={<PluginMarketplaceCategoryPill entry={entry} />}
      metadata={<PluginMarketplaceHeaderMetadata entry={entry} />}
      actions={
        <ResourceInstallControl
          accessibleLabel={`Install ${entry.displayName}`}
          disabled={!entry.compatible}
          count={count}
          onAction={() => onInstall(entry)}
        />
      }
    >
      <ResourceDetailStack>
        <PluginMarketplaceListingSections entry={entry} />
        <PluginMoreFromAuthorSection
          entry={entry}
          catalogEntries={catalogEntries}
          onOpenPlugin={onOpenPlugin}
        />
      </ResourceDetailStack>
    </ResourceDetailPage>
  );
}

export function CatalogPluginDetailBanner({
  entry,
}: {
  entry: PluginCatalogSearchEntry;
}) {
  if (entry.incompatibleReason === null) return null;
  return (
    <DetailBanner
      tone="warning"
      icon="AlertTriangle"
      title="Update Cloudroom to install this plugin"
      detail={entry.incompatibleReason}
    />
  );
}

function pluginHealthBannerState(
  plugin: PluginListItem,
  frontendDiagnostic: PluginFrontendDiagnostic | undefined,
): {
  plugin: PluginListItem;
  runtimeStatus: PluginRuntimeStatusPresentation;
} | null {
  if (!plugin.enabled) return null;
  const runtimeStatus = pluginRuntimeStatusPresentation(plugin);
  if (runtimeStatus !== null) return { plugin, runtimeStatus };

  if (pluginFrontendDiagnosticRequiresFailureBanner(frontendDiagnostic)) {
    const failedPlugin: PluginListItem = {
      ...plugin,
      status: "error",
      statusDetail: null,
    };
    const failedStatus = pluginRuntimeStatusPresentation(failedPlugin);
    return failedStatus === null
      ? null
      : { plugin: failedPlugin, runtimeStatus: failedStatus };
  }
  return null;
}

export function pluginFrontendDiagnosticRequiresFailureBanner(
  diagnostic: PluginFrontendDiagnostic | undefined,
): boolean {
  return diagnostic?.status === "failed";
}

export function pluginFrontendShortcutWarnings(
  plugin: PluginListItem,
  diagnostic: PluginFrontendDiagnostic | undefined,
): readonly string[] {
  return plugin.enabled && diagnostic?.status === "active"
    ? diagnostic.shortcutWarnings
    : [];
}

export function PluginDetailBanners({ plugin }: { plugin: PluginListItem }) {
  const frontendDiagnostics = useSyncExternalStore(
    subscribePluginFrontendDiagnostics,
    getPluginFrontendDiagnostics,
    getPluginFrontendDiagnostics,
  );
  const frontendDiagnostic = frontendDiagnostics.get(plugin.id);
  const banner = pluginHealthBannerState(plugin, frontendDiagnostic);
  const shortcutWarnings = pluginFrontendShortcutWarnings(
    plugin,
    frontendDiagnostic,
  );
  if (banner === null && shortcutWarnings.length === 0) return null;
  return (
    <>
      {banner === null ? null : (
        <PluginHealthBanner
          plugin={banner.plugin}
          runtimeStatus={banner.runtimeStatus}
        />
      )}
      {shortcutWarnings.length === 0 ? null : (
        <DetailBanner
          tone="warning"
          icon="AlertTriangle"
          title={
            shortcutWarnings.length === 1
              ? "Default shortcut ignored"
              : "Default shortcuts ignored"
          }
          detail={shortcutWarnings.join(" ")}
        />
      )}
    </>
  );
}

export function PluginDetail({
  plugin,
  pending,
  openSourceDisabled,
  onEdit,
  onOpenSource,
  onDelete,
  catalogEntry,
  catalogEntries,
  onOpenPlugin,
  settings,
}: {
  /** Extra settings the app adds for this plugin, drawn under the plugin's own. */
  settings?: ReactNode;
  plugin: PluginListItem;
  pending: boolean;
  openSourceDisabled: boolean;
  onEdit: (plugin: PluginListItem) => void;
  onOpenSource: (plugin: PluginListItem) => void;
  onDelete: (plugin: PluginListItem) => void;
  catalogEntry?: PluginCatalogSearchEntry;
  catalogEntries: readonly PluginCatalogSearchEntry[];
  onOpenPlugin: (pluginId: string, marketplace?: string) => void;
}) {
  const sourceQuery = usePluginSource(plugin.id, {
    enabled: pluginHasUpdateSurfaces(plugin),
  });
  const hasUpdateManagement = pluginHasUpdateSurfaces(plugin);
  const canEditSource = pluginIsLocalSource(plugin);
  const updatesWithRoom = plugin.source.startsWith("builtin:");
  const installedAt = sourceQuery.data?.installedAt ?? null;
  const installedValue = updatesWithRoom
    ? "Updates with Cloudroom"
    : installedAt !== null
      ? formatAbsoluteDate(installedAt)
      : hasUpdateManagement && sourceQuery.isPending
        ? "Loading…"
        : "Install date unavailable";
  const hasReleaseControl =
    hasUpdateManagement && plugin.updateState.availableVersion !== null;
  const hasReleaseUpdate =
    hasUpdateManagement &&
    (plugin.updateState.availableVersion !== null ||
      plugin.updateState.blockedVersion !== null ||
      plugin.updateState.lastFailure !== null);
  const pluginName = plugin.name ?? plugin.id;
  const overflowItems: ResourceOverflowMenuItem[] = [
    ...(canEditSource
      ? [
          {
            label: "Edit",
            icon: "Edit" as const,
            disabled: pending,
            onSelect: () => onEdit(plugin),
          },
          {
            label: "Open source",
            icon: "ExternalLink" as const,
            disabled: pending || openSourceDisabled,
            disabledReason: openSourceDisabled
              ? "No editor configured"
              : undefined,
            onSelect: () => onOpenSource(plugin),
          },
        ]
      : []),
    {
      label: pluginRemovalLabel(plugin),
      icon: "Trash2" as const,
      tone: "destructive" as const,
      disabled: pending || plugin.provenance === "builtin",
      disabledReason: plugin.alwaysEnabled
        ? "Built into Cloudroom; always on."
        : plugin.provenance === "builtin"
          ? "Included with Cloudroom; disable this plugin instead."
          : undefined,
      onSelect: () => onDelete(plugin),
    },
  ];
  const releaseAndCapabilities = (
    <>
      <ResourceDetailReleaseSection
        label="Release"
        actions={
          hasReleaseControl ? (
            <PluginDetailReleaseControl plugin={plugin} />
          ) : hasUpdateManagement ? (
            <CheckPluginUpdatesButton
              pluginId={plugin.id}
              appearance="inline"
            />
          ) : undefined
        }
      >
        <DetailTable>
          <DetailFieldRow label={updatesWithRoom ? "Delivery" : "Installed"}>
            {installedValue}
          </DetailFieldRow>
          <DetailFieldRow label="Version">
            <span className="font-mono text-xs">{plugin.version}</span>
          </DetailFieldRow>
          {hasReleaseUpdate ? (
            <DetailFieldRow label="Update" stackOnNarrow>
              <PluginDetailReleaseStatus plugin={plugin} />
            </DetailFieldRow>
          ) : null}
          {plugin.publisherLabel !== null ? (
            <DetailFieldRow label="Publisher">
              {plugin.publisherLabel}
            </DetailFieldRow>
          ) : null}
          {catalogEntry !== undefined &&
          catalogEntry.author !== null &&
          !pluginImprovedByCloudroom(catalogEntry) ? (
            <DetailFieldRow label="Author">
              <PluginAuthorLink
                entry={catalogEntry}
                className="rounded-sm underline underline-offset-2 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              >
                {catalogEntry.author.name}
              </PluginAuthorLink>
            </DetailFieldRow>
          ) : null}
          <DetailFieldRow label="Location">
            <PluginPath path={plugin.rootDir} />
          </DetailFieldRow>
        </DetailTable>
      </ResourceDetailReleaseSection>
      <PluginIncludes plugin={plugin} />
      {plugin.services.length > 0 ? (
        <ResourceActivitySection label="Background services">
          <PluginServices plugin={plugin} />
        </ResourceActivitySection>
      ) : null}
      {plugin.schedules.length > 0 ? (
        <ResourceActivitySection label="Scheduled jobs">
          <PluginSchedules plugin={plugin} />
        </ResourceActivitySection>
      ) : null}
    </>
  );
  return (
    <PluginSettingsContent
      plugin={plugin}
      headerActions={
        <ResourceOverflowMenu
          label={`${pluginName} actions`}
          items={overflowItems}
        />
      }
      detailSections={
        <>
          {catalogEntry === undefined ? null : (
            <>
              <PluginMarketplaceListingSections
                entry={catalogEntry}
                lead={false}
              />
              <PluginMoreFromAuthorSection
                entry={catalogEntry}
                catalogEntries={catalogEntries}
                onOpenPlugin={onOpenPlugin}
              />
            </>
          )}
          {releaseAndCapabilities}
        </>
      }
    >
      {settings}
    </PluginSettingsContent>
  );
}
