import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  authorText,
  catalogPluginRows,
  describedPlugin,
  listedPluginSource,
  type InstalledPlugin,
} from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@cloudroom/shared-ui/dialog";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Input } from "@cloudroom/shared-ui/input";
import { appToast } from "@/components/ui/app-toast.js";
import {
  PluginPrint,
  PluginPrintDialog,
} from "@/components/plugin/PluginPrint";
import { pluginToast } from "@/components/plugin/PluginNotificationDescription";
import { pluginAdminErrorMessage } from "@/lib/plugin-admin-error";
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
import { cardArt } from "./PluginsFeatured";
import { FullTrustWarning } from "./plugin-ui";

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

export function AddPluginDialog({
  open,
  onOpenChange,
  onInstalled,
  initial = null,
}: AddPluginDialogProps) {
  const content = open ? (
    <AddPluginDialogContent
      initial={initial}
      onOpenChange={onOpenChange}
      onInstalled={onInstalled}
    />
  ) : null;
  return initial === null ? (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">{content}</DialogContent>
    </Dialog>
  ) : (
    <PluginPrintDialog
      open={open}
      onOpenChange={onOpenChange}
      testId="install-plugin-print"
    >
      {content}
    </PluginPrintDialog>
  );
}

function buildRequest(
  initial: AddPluginInitial | null,
  sourceText: string,
):
  | { kind: "catalog"; entryId: string; marketplace: string }
  | { kind: "direct"; source: string }
  | null {
  if (initial !== null) {
    return {
      kind: "catalog",
      entryId: initial.entryId,
      marketplace: initial.marketplace,
    };
  }
  const trimmed = sourceText.trim();
  return trimmed.length === 0 ? null : { kind: "direct", source: trimmed };
}

function AddPluginDialogContent({
  initial,
  onOpenChange,
  onInstalled,
}: {
  initial: AddPluginInitial | null;
  onOpenChange: (open: boolean) => void;
  onInstalled?: (plugin: InstalledPlugin) => void;
}) {
  const queryClient = useQueryClient();
  const [sourceText, setSourceText] = useState("");
  const request = buildRequest(initial, sourceText);
  // Only bundled plugins are reviewed. Every listed one shows its author and exact source, and installs pinned to it.
  const listed = initial !== null && !initial.source.startsWith("builtin:");
  const planQuery = useCatalogInstallPlan(
    listed && initial !== null
      ? { entryId: initial.entryId, marketplace: initial.marketplace }
      : null,
  );
  const plan = planQuery.data;

  const install = useMutation({
    meta: { showErrorToast: false },
    mutationFn: (body: NonNullable<typeof request>) =>
      body.kind === "catalog"
        ? installCatalogPlugin(fetch, {
            entryId: body.entryId,
            marketplace: body.marketplace,
            ...(plan?.kind === "marketplace" && !plan.official
              ? { confirmedSource: plan.resolvedSource }
              : {}),
          })
        : installPlugin(fetch, body.source),
    onSuccess: (plugin) => {
      applyInstalledPlugin({ queryClient, plugin });
      invalidatePluginList({ queryClient });
      invalidatePluginCatalogSearch({ queryClient });
      pluginToast.success("Plugin installed", plugin, "installed");
      onOpenChange(false);
      onInstalled?.(plugin);
    },
    onError: (error) => {
      const detail = pluginAdminErrorMessage(error);
      // The listed source may have moved: show what it resolves to now, and let the person click Install again.
      if (listed) void planQuery.refetch();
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

  if (initial !== null) {
    const listing = plan?.kind === "marketplace" ? plan : null;
    const author =
      initial.author?.name ?? (listed ? "an unknown author" : "Cloudroom");
    const by = `by ${authorText(author, 40)}`;
    const unresolved = planQuery.error
      ? pluginAdminErrorMessage(planQuery.error)
      : listing?.resolvedSource.unresolvedReason;
    return (
      <PluginPrint
        plugin={describedPlugin(
          {
            name: initial.displayName,
            description: initial.description,
            icon: initial.icon,
            // Only a one-color icon can be printed.
            iconUrl: initial.iconTinted ? initial.iconUrl : null,
          },
          listing !== null
            ? listedPluginSource(listing)
            : listed && planQuery.isFetching
              ? `${by} · checking the version…`
              : by,
          listed ? false : null,
        )}
        // Another marketplace can use the ID of one of our plugins, but not its drawing.
        art={listed ? null : cardArt(initial.pluginId)}
        verb="Install"
        pendingVerb="Installing"
        pending={install.isPending}
        blocked={listed && (planQuery.isFetching || plan === undefined)}
        declineLabel="Cancel"
        error={
          install.error !== null
            ? pluginAdminErrorMessage(install.error)
            : unresolved === undefined
              ? null
              : `Could not find the version to install: ${unresolved}`
        }
        details={
          listed
            ? listing === null
              ? [{ label: "source", value: initial.source }]
              : catalogPluginRows(listing)
            : catalogPluginRows({ kind: "bundled", ...initial })
        }
        onApprove={() => {
          if (request !== null) install.mutate(request);
        }}
        onDecline={() => onOpenChange(false)}
      />
    );
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>Add plugin</DialogTitle>
        <DialogDescription>
          Install from npm, a Git repository, or a local path.
        </DialogDescription>
      </DialogHeader>
      <div className="space-y-3">
        <div>
          <Input
            value={sourceText}
            autoFocus
            placeholder="https://github.com/owner/room-plugin-name"
            aria-label="Plugin source"
            className="h-8 font-mono text-xs"
            onChange={(event) => setSourceText(event.target.value)}
          />
          <p className="mt-1.5 text-2xs text-subtle-foreground">
            GitHub repository URL · npm:package[@version] · ./local/path
          </p>
        </div>

        {install.isError ? (
          <p
            role="alert"
            className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-xs text-warning-text"
          >
            {pluginAdminErrorMessage(install.error)}
          </p>
        ) : null}

        {install.isPending ? (
          <div
            className="h-0.5 overflow-hidden rounded-full bg-border"
            role="progressbar"
            aria-label="Installing plugin"
          >
            <div className="h-full w-1/3 animate-indeterminate-progress rounded-full bg-muted-foreground" />
          </div>
        ) : (
          <FullTrustWarning />
        )}
      </div>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          onClick={() => onOpenChange(false)}
        >
          Cancel
        </Button>
        <Button
          type="button"
          disabled={request === null || install.isPending}
          aria-busy={install.isPending}
          onClick={() => {
            if (request !== null) install.mutate(request);
          }}
        >
          {install.isPending ? (
            <>
              <Icon name="Spinner" className="animate-spin" />
              Installing plugin…
            </>
          ) : (
            "Install plugin"
          )}
        </Button>
      </DialogFooter>
    </>
  );
}
