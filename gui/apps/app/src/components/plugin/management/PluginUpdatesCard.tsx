import { useState, type ReactNode } from "react";
import { UPDATE_ACTION_ICON } from "@cloudroom/domain/update-state";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { invalidatePluginList } from "@/hooks/cache-owners/plugin-cache-owner";
import { applyPluginUpdate } from "@/hooks/queries/plugin-catalog-queries";
import type { PluginListItem } from "@/hooks/queries/plugin-settings-queries";
import { pluginAdminErrorMessage } from "@/lib/plugin-admin-error";
import { pluginToast } from "../PluginNotificationDescription";
import { DetailsDisclosure, displayPluginVersion } from "./plugin-ui";
import { UpdatePluginDialog } from "./UpdatePluginDialog";

export function pluginHasUpdateSurfaces(plugin: PluginListItem): boolean {
  return (
    !plugin.source.startsWith("builtin:") &&
    (plugin.provenance === "direct" || plugin.provenance === "catalog")
  );
}

function formatSentence(text: string): string {
  const trimmed = text.trim();
  const titled = trimmed.slice(0, 1).toUpperCase() + trimmed.slice(1);
  return /[.!?]$/u.test(titled) ? titled : `${titled}.`;
}

function useRetryPluginUpdate(plugin: PluginListItem) {
  const queryClient = useQueryClient();
  return useMutation({
    meta: { showErrorToast: false },
    mutationFn: () => applyPluginUpdate(fetch, plugin.id),
    onSuccess: (result) => {
      invalidatePluginList({ queryClient });
      if (result.outcome === "rolled-back") {
        const fallback = `${displayPluginVersion(plugin.version)} was restored.`;
        pluginToast.error(
          "Plugin update failed",
          plugin,
          "installed",
          result.detail ?? fallback,
        );
      } else if (result.applied) {
        const detail =
          result.to === null
            ? undefined
            : `Now running ${displayPluginVersion(result.to.display)}.`;
        pluginToast.success("Plugin updated", plugin, "installed", detail);
      } else {
        pluginToast.message("Plugin is up to date", plugin, "installed");
      }
    },
    onError: (err) => {
      pluginToast.error(
        "Plugin update failed",
        plugin,
        "installed",
        pluginAdminErrorMessage(err),
      );
    },
  });
}

function StatusRow({
  ariaLabel,
  icon,
  iconToneClass,
  children,
}: {
  ariaLabel: string;
  icon: IconName;
  iconToneClass: string;
  children: ReactNode;
}) {
  return (
    <div
      role="status"
      aria-label={ariaLabel}
      className="flex min-w-0 items-start gap-2.5"
    >
      <Icon
        name={icon}
        className={cn("mt-0.5 size-4 shrink-0", iconToneClass)}
        aria-hidden
      />
      <div className="min-w-0">{children}</div>
    </div>
  );
}

export function PluginDetailReleaseControl({
  plugin,
}: {
  plugin: PluginListItem;
}) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const retry = useRetryPluginUpdate(plugin);
  const availableVersion = plugin.updateState.availableVersion;

  if (!pluginHasUpdateSurfaces(plugin) || availableVersion === null) {
    return null;
  }

  const targetLabel = displayPluginVersion(availableVersion);
  const isRetry = plugin.updateState.lastFailure !== null;

  return (
    <>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-6 px-2 text-xs"
        disabled={isRetry ? retry.isPending : false}
        aria-busy={isRetry ? retry.isPending : undefined}
        aria-label={
          isRetry
            ? `Retry update to ${targetLabel}`
            : `Update ${plugin.name ?? plugin.id} to ${targetLabel}`
        }
        onClick={isRetry ? () => retry.mutate() : () => setDialogOpen(true)}
      >
        <Icon
          name={
            isRetry
              ? retry.isPending
                ? "Spinner"
                : "RotateCcw"
              : UPDATE_ACTION_ICON
          }
          className={cn(
            "size-3.5",
            isRetry && retry.isPending && "animate-spin",
          )}
          aria-hidden
        />
        {isRetry ? "Retry" : "Update"}
      </Button>
      {!isRetry ? (
        <UpdatePluginDialog
          plugin={plugin}
          open={dialogOpen}
          onOpenChange={setDialogOpen}
        />
      ) : null}
    </>
  );
}

export function PluginDetailReleaseStatus({
  plugin,
}: {
  plugin: PluginListItem;
}) {
  if (!pluginHasUpdateSurfaces(plugin)) return null;

  const {
    availableVersion,
    blockedReasons,
    blockedVersion,
    detail,
    lastFailure,
    outcome,
  } = plugin.updateState;

  if (lastFailure !== null) {
    return (
      <StatusRow
        ariaLabel="Update failed"
        icon="CircleX"
        iconToneClass="text-destructive"
      >
        <p className="text-xs leading-relaxed text-muted-foreground">
          Cloudroom couldn&rsquo;t activate{" "}
          {displayPluginVersion(lastFailure.version)}. It restored{" "}
          {displayPluginVersion(plugin.version)} and its data.
        </p>
      </StatusRow>
    );
  }

  if (outcome === "unavailable" && detail !== null) {
    return (
      <StatusRow
        ariaLabel="Update needs attention"
        icon="AlertTriangle"
        iconToneClass="text-warning"
      >
        <p className="text-xs leading-relaxed text-muted-foreground">
          {detail}
        </p>
      </StatusRow>
    );
  }

  if (availableVersion !== null) {
    return (
      <div role="status" className="flex min-w-0 items-baseline gap-2">
        <span className="font-mono text-xs text-foreground">
          {displayPluginVersion(availableVersion)}
        </span>
        <span className="text-xs text-muted-foreground">Available</span>
      </div>
    );
  }

  if (blockedVersion === null) return null;

  const [firstReason, ...extraReasons] = blockedReasons;
  const headline =
    firstReason !== undefined
      ? formatSentence(firstReason)
      : `${displayPluginVersion(blockedVersion)} isn’t compatible with this Cloudroom version.`;

  return (
    <StatusRow
      ariaLabel="Update blocked"
      icon="AlertTriangle"
      iconToneClass="text-warning"
    >
      <p className="text-xs leading-relaxed text-muted-foreground">
        {headline} {displayPluginVersion(plugin.version)} remains installed.
        Keep using it and check again when a compatible plugin version is
        available.
      </p>
      {extraReasons.length > 0 ? (
        <div className="mt-1.5">
          <DetailsDisclosure summary="Other requirements">
            <ul className="space-y-1 text-foreground">
              {extraReasons.map((reason) => (
                <li key={reason}>{formatSentence(reason)}</li>
              ))}
            </ul>
          </DetailsDisclosure>
        </div>
      ) : null}
    </StatusRow>
  );
}
