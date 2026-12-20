import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { appToast } from "@/components/ui/app-toast";
import { invalidatePluginList } from "@/hooks/cache-owners/plugin-cache-owner";
import {
  checkPluginUpdates,
  type PluginUpdatesEntry,
} from "@/hooks/queries/plugin-catalog-queries";
import { pluginAdminErrorMessage } from "@/lib/plugin-admin-error";

export interface UpdateCheckToastSummary {
  tone: "success" | "message" | "warning";
  title: string;
  description?: string;
}

function sortedIdsForOutcome(
  entries: readonly PluginUpdatesEntry[],
  outcome: PluginUpdatesEntry["outcome"],
): string[] {
  return entries
    .filter((entry) => entry.outcome === outcome)
    .map((entry) => entry.id)
    .sort();
}

export function summarizeUpdateCheck(
  results: readonly PluginUpdatesEntry[],
  scope: { pluginId?: string } = {},
): UpdateCheckToastSummary {
  const readyIds = sortedIdsForOutcome(results, "update-available");
  const failedIds = sortedIdsForOutcome(results, "unavailable");

  let failureNote: string | null = null;
  if (failedIds.length > 0) {
    if (scope.pluginId !== undefined) {
      failureNote = results[0]?.detail ?? "The update check did not complete.";
    } else {
      const noun =
        failedIds.length === 1 ? "1 plugin" : `${failedIds.length} plugins`;
      failureNote = `Could not check ${noun}: ${failedIds.join(", ")}.`;
    }
  }

  if (readyIds.length > 0) {
    const suffix = readyIds.length === 1 ? "" : "s";
    const details = [readyIds.join(", "), failureNote]
      .filter(Boolean)
      .join(" ");
    return {
      tone: failureNote === null ? "success" : "warning",
      title: `${readyIds.length} plugin update${suffix} available`,
      description: details,
    };
  }

  if (failureNote !== null) {
    return {
      tone: "warning",
      title:
        scope.pluginId !== undefined
          ? `Could not check ${scope.pluginId} for updates`
          : "Update check incomplete",
      description: failureNote,
    };
  }

  return {
    tone: "message",
    title:
      scope.pluginId !== undefined
        ? `${scope.pluginId} is up to date`
        : "All plugins are up to date",
  };
}

export function useCheckPluginUpdates(pluginId?: string) {
  const queryClient = useQueryClient();

  return useMutation({
    meta: { showErrorToast: false },
    mutationFn: () =>
      checkPluginUpdates(fetch, pluginId !== undefined ? { id: pluginId } : {}),
    onSuccess: (entries) => {
      const summary = summarizeUpdateCheck(entries, { pluginId });
      appToast[summary.tone](summary.title, {
        description: summary.description,
      });
    },
    onError: (failure) => {
      appToast.error("Checking for plugin updates failed", {
        description: pluginAdminErrorMessage(failure),
      });
    },
    onSettled: () => invalidatePluginList({ queryClient }),
  });
}

export function CheckPluginUpdatesButton({
  pluginId,
  appearance = "toolbar",
}: {
  pluginId?: string;
  appearance?: "toolbar" | "inline";
}) {
  const mutation = useCheckPluginUpdates(pluginId);
  const pending = mutation.isPending;
  const label = pending ? "Checking for updates…" : "Check for updates";
  const isInline = appearance === "inline";

  const triggerButton = (
    <Button
      type="button"
      variant="outline"
      size={isInline ? "sm" : "icon"}
      data-testid="check-plugin-updates"
      className={
        isInline
          ? "h-6 px-2 text-xs"
          : "size-8 shrink-0 rounded-md border border-input bg-background p-0 text-muted-foreground"
      }
      aria-label={label}
      aria-busy={pending}
      disabled={pending}
      onClick={() => mutation.mutate()}
    >
      <Icon
        name={pending ? "Spinner" : "RotateCcw"}
        className={cn(
          isInline ? "size-3.5" : "size-4",
          pending && "animate-spin",
        )}
        aria-hidden
      />
      {isInline ? "Check" : null}
    </Button>
  );

  if (isInline) return triggerButton;

  return (
    <TooltipProvider delayDuration={250}>
      <Tooltip>
        <TooltipTrigger asChild>{triggerButton}</TooltipTrigger>
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
