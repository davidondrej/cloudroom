import { useState } from "react";
import {
  authorText,
  catalogPluginRows,
  describedPlugin,
  listedPluginSource,
  type InstalledPlugin,
} from "@cloudroom/server-contract";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { appToast } from "@/components/ui/app-toast.js";
import {
  applyInstalledPlugin,
  invalidatePluginCatalogSearch,
  invalidatePluginList,
} from "@/hooks/cache-owners/plugin-cache-owner";
import {
  installCatalogPlugin,
  installPlugin,
  useCatalogInstallPlan,
  type PluginCatalogSearchEntry,
} from "@/hooks/queries/plugin-catalog-queries";
import { pluginAdminErrorMessage } from "@/lib/plugin-admin-error";
import { pluginToast } from "../PluginNotificationDescription";
import { pluginPrint, Print, PrintDialog, PrintField } from "../PluginPrint";
import { cardArt } from "./PluginsFeatured";

/** The catalog plugin to install. */
export type AddPluginInitial = Pick<
  PluginCatalogSearchEntry,
  | "entryId"
  | "marketplace"
  | "pluginId"
  | "displayName"
  | "description"
  | "author"
  | "icon"
  | "iconUrl"
  | "iconTinted"
  | "source"
>;

interface AddPluginDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInstalled?: (plugin: InstalledPlugin) => void;
  /** Without one, the popup asks for a source. */
  initial?: AddPluginInitial | null;
}

type InstallTarget =
  | { kind: "catalog"; entryId: string; marketplace: string }
  | { kind: "direct"; source: string };

function resolveInstallTarget(
  initial: AddPluginInitial | null,
  rawSource: string,
): InstallTarget | null {
  if (initial !== null) {
    return {
      kind: "catalog",
      entryId: initial.entryId,
      marketplace: initial.marketplace,
    };
  }
  const cleanSource = rawSource.trim();
  return cleanSource.length > 0
    ? { kind: "direct", source: cleanSource }
    : null;
}

function AddPluginDialogBody({
  initial,
  onOpenChange,
  onInstalled,
}: {
  initial: AddPluginInitial | null;
  onOpenChange: (open: boolean) => void;
  onInstalled?: (plugin: InstalledPlugin) => void;
}) {
  const queryClient = useQueryClient();
  const [sourceInput, setSourceInput] = useState("");
  const target = resolveInstallTarget(initial, sourceInput);

  // Only bundled plugins are reviewed. Every listed one shows its author and exact source, and installs pinned to it.
  const isExternalListing =
    initial !== null && !initial.source.startsWith("builtin:");
  const planQuery = useCatalogInstallPlan(
    isExternalListing && initial !== null
      ? { entryId: initial.entryId, marketplace: initial.marketplace }
      : null,
  );
  const installPlan = planQuery.data;

  const installMutation = useMutation({
    meta: { showErrorToast: false },
    mutationFn: (req: InstallTarget) => {
      if (req.kind === "direct") {
        return installPlugin(fetch, req.source);
      }
      const needsConfirmedSource =
        installPlan?.kind === "marketplace" && !installPlan.official;
      return installCatalogPlugin(fetch, {
        entryId: req.entryId,
        marketplace: req.marketplace,
        ...(needsConfirmedSource
          ? { confirmedSource: installPlan.resolvedSource }
          : {}),
      });
    },
    onSuccess: (installed) => {
      applyInstalledPlugin({ queryClient, plugin: installed });
      invalidatePluginList({ queryClient });
      invalidatePluginCatalogSearch({ queryClient });
      pluginToast.success("Plugin installed", installed, "installed");
      onOpenChange(false);
      onInstalled?.(installed);
    },
    onError: (failure) => {
      const detail = pluginAdminErrorMessage(failure);
      // The listed source may have moved: show what it resolves to now, and let the person click Install again.
      if (isExternalListing) void planQuery.refetch();
      if (initial === null) {
        appToast.error("Plugin installation failed", { description: detail });
        return;
      }
      pluginToast.error(
        "Plugin installation failed",
        { id: initial.pluginId, name: initial.displayName },
        "catalog",
        detail,
      );
    },
  });

  const installError =
    installMutation.error === null
      ? null
      : pluginAdminErrorMessage(installMutation.error);
  const buttons = {
    action: installMutation.isPending ? "Installing plugin" : "Install plugin",
    pending: installMutation.isPending ? "Installing…" : null,
    decline: { label: "Cancel", onClick: () => onOpenChange(false) },
  };
  const startInstall = () => {
    if (target !== null) installMutation.mutate(target);
  };

  if (initial === null) {
    return (
      <Print
        {...buttons}
        source="GitHub, npm or a folder"
        name="From a link"
        what="Paste where the plugin lives."
        facts={["Not reviewed.", "Full access to your computer."]}
        icon="Link"
        error={installError}
        approve={{
          label: "Install",
          blocked: target === null,
          onClick: startInstall,
        }}
      >
        <PrintField
          value={sourceInput}
          autoFocus
          disabled={installMutation.isPending}
          placeholder="https://github.com/owner/room-plugin-name"
          aria-label="Plugin source"
          onChange={(event) => setSourceInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.nativeEvent.isComposing)
              startInstall();
          }}
        />
      </Print>
    );
  }

  const marketplacePlan =
    installPlan?.kind === "marketplace" ? installPlan : null;
  const authorLabel =
    initial.author?.name ??
    (isExternalListing ? "an unknown author" : "Cloudroom");
  const byline = `by ${authorText(authorLabel, 40)}`;
  const subtitle =
    marketplacePlan !== null
      ? listedPluginSource(marketplacePlan)
      : isExternalListing && planQuery.isFetching
        ? `${byline} · checking the version…`
        : byline;

  const unresolvedReason = planQuery.error
    ? pluginAdminErrorMessage(planQuery.error)
    : marketplacePlan?.resolvedSource.unresolvedReason;

  const detailRows = isExternalListing
    ? marketplacePlan === null
      ? [{ label: "source", value: initial.source }]
      : catalogPluginRows(marketplacePlan)
    : catalogPluginRows({ kind: "bundled", ...initial });

  return (
    <Print
      {...buttons}
      {...pluginPrint(
        describedPlugin(
          {
            name: initial.displayName,
            description: initial.description,
            icon: initial.icon,
            // Only a one-color icon can be printed.
            iconUrl: initial.iconTinted ? initial.iconUrl : null,
          },
          subtitle,
          isExternalListing ? false : null,
        ),
      )}
      // Another marketplace can use the ID of one of our plugins, but not its drawing.
      art={isExternalListing ? null : cardArt(initial.pluginId)}
      error={
        installError ??
        (unresolvedReason === undefined
          ? null
          : `Could not find the version to install: ${unresolvedReason}`)
      }
      details={detailRows}
      approve={{
        label: "Install",
        blocked:
          isExternalListing &&
          (planQuery.isFetching || installPlan === undefined),
        onClick: startInstall,
      }}
    />
  );
}

export function AddPluginDialog({
  open,
  onOpenChange,
  onInstalled,
  initial = null,
}: AddPluginDialogProps) {
  return (
    <PrintDialog
      open={open}
      onOpenChange={onOpenChange}
      testId="install-plugin-print"
    >
      {open ? (
        <AddPluginDialogBody
          initial={initial}
          onOpenChange={onOpenChange}
          onInstalled={onInstalled}
        />
      ) : null}
    </PrintDialog>
  );
}
