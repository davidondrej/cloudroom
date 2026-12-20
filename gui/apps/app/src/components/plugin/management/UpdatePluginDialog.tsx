import { useState } from "react";
import { describedPlugin } from "@cloudroom/server-contract";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { invalidatePluginList } from "@/hooks/cache-owners/plugin-cache-owner";
import {
  applyPluginUpdate,
  type PluginUpdateResult,
} from "@/hooks/queries/plugin-catalog-queries";
import type { PluginListItem } from "@/hooks/queries/plugin-settings-queries";
import { pluginAdminErrorMessage } from "@/lib/plugin-admin-error";
import { pluginToast } from "../PluginNotificationDescription";
import { pluginPrint, Print, PrintDialog } from "../PluginPrint";
import { cardArt } from "./PluginsFeatured";
import { displayPluginVersion, formatAbsoluteDate } from "./plugin-ui";

interface UpdateFailureSummary {
  version: string;
  at: number | null;
  detail: string;
}

function UpdateDialogBody({
  plugin,
  onOpenChange,
}: {
  plugin: PluginListItem;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [rollbackResult, setRollbackResult] =
    useState<PluginUpdateResult | null>(null);

  const updateMutation = useMutation({
    meta: { showErrorToast: false },
    mutationFn: () => applyPluginUpdate(fetch, plugin.id),
    onSuccess: (outcome) => {
      invalidatePluginList({ queryClient });
      if (outcome.outcome === "rolled-back") {
        setRollbackResult(outcome);
        return;
      }
      if (outcome.applied) {
        const detail =
          outcome.to !== null
            ? `Now running ${displayPluginVersion(outcome.to.display)}.`
            : undefined;
        pluginToast.success("Plugin updated", plugin, "installed", detail);
      } else {
        pluginToast.message("Plugin is up to date", plugin, "installed");
      }
      onOpenChange(false);
    },
    onError: (failure) => {
      pluginToast.error(
        "Plugin update failed",
        plugin,
        "installed",
        pluginAdminErrorMessage(failure),
      );
    },
  });

  const current = displayPluginVersion(plugin.version);
  const updateState = plugin.updateState;
  const closeDialog = () => onOpenChange(false);

  const activeFailure: UpdateFailureSummary | null =
    rollbackResult !== null
      ? {
          version:
            rollbackResult.to?.display ??
            updateState.availableVersion ??
            "The new version",
          at: null,
          detail: rollbackResult.detail ?? "",
        }
      : updateState.lastFailure;

  const print = (source: string) => ({
    ...pluginPrint(
      describedPlugin(
        {
          ...plugin,
          name: plugin.name ?? plugin.id,
          iconUrl: plugin.compactIconUrl,
        },
        source,
        null,
      ),
    ),
    art: plugin.source.startsWith("builtin:") ? cardArt(plugin.id) : null,
    details: [
      { label: "source", value: plugin.sourceDisplay },
      { label: "installed", value: plugin.version },
    ],
    pending: updateMutation.isPending ? "Updating…" : null,
  });
  const close = (label: string) => ({ label, onClick: closeDialog });

  if (activeFailure !== null) {
    const retryVersion = updateState.availableVersion;
    return (
      <Print
        {...print(
          `${displayPluginVersion(activeFailure.version)} failed${activeFailure.at === null ? "" : ` on ${formatAbsoluteDate(activeFailure.at)}`}`,
        )}
        failed={!updateMutation.isPending}
        action={updateMutation.isPending ? "Updating plugin" : "Update failed"}
        what={`It couldn't start, so ${current} and its data are back.`}
        facts={
          retryVersion === null
            ? ["You can try again when a new version is out."]
            : []
        }
        error={activeFailure.detail.length > 0 ? activeFailure.detail : null}
        approve={
          retryVersion === null
            ? null
            : {
                label:
                  retryVersion === activeFailure.version
                    ? "Try again"
                    : `Try ${displayPluginVersion(retryVersion)}`,
                onClick: () => updateMutation.mutate(),
              }
        }
        decline={close("Close")}
      />
    );
  }

  if (updateState.availableVersion !== null) {
    const next = displayPluginVersion(updateState.availableVersion);
    return (
      <Print
        {...print(`${current} → ${next}`)}
        update
        action={updateMutation.isPending ? "Updating plugin" : "Update plugin"}
        facts={[
          "Your data is saved first.",
          `If it fails, ${current} comes back.`,
        ]}
        approve={{ label: "Update", onClick: () => updateMutation.mutate() }}
        decline={close("Not now")}
      />
    );
  }

  if (updateState.blockedVersion !== null) {
    const blocked = displayPluginVersion(updateState.blockedVersion);
    return (
      <Print
        {...print(`${current} → ${blocked}`)}
        action="Can't update yet"
        what={`${blocked} doesn't run on this Cloudroom. You keep ${current}.`}
        facts={updateState.blockedReasons}
        decline={close("Close")}
      />
    );
  }

  return (
    <Print
      {...print(current)}
      action="Up to date"
      what="You have the newest version."
      facts={[]}
      decline={close("Close")}
    />
  );
}

export function UpdatePluginDialog({
  plugin,
  open,
  onOpenChange,
}: {
  plugin: PluginListItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <PrintDialog
      open={open}
      onOpenChange={onOpenChange}
      testId="update-plugin-print"
    >
      {open ? (
        <UpdateDialogBody plugin={plugin} onOpenChange={onOpenChange} />
      ) : null}
    </PrintDialog>
  );
}
