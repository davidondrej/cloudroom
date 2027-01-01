import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ThreadResponse } from "@cloudroom/server-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@cloudroom/shared-ui/popover";
import { Switch } from "@cloudroom/shared-ui/switch";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  CLOUDROOM_AGENT_ID,
  CLOUDROOM_DEFAULT_MODEL,
  cloudroomModelLabel,
  splitCloudroomModels,
} from "@/components/thread/timeline/plan-limit-agents";
import {
  LogoIcon,
  scheduleRetry,
  useAgentOf,
} from "@/components/thread/timeline/PlanLimitRow";
import { useUpdateGeneralSettings } from "@/hooks/mutations/settings-mutations";
import { useUpdateThread } from "@/hooks/mutations/thread-state-mutations";
import { useLockedModels } from "@/hooks/queries/cloudroom-queries";
import {
  useSystemConfig,
  useSystemExecutionOptions,
} from "@/hooks/queries/system-queries";
import { sdk } from "@/lib/net/sdk";

function formatReturnClock(atMs: number | null): string | null {
  if (atMs === null || !Number.isFinite(atMs)) return null;
  const date = new Date(atMs);
  const today = date.toDateString() === new Date().toDateString();
  return date.toLocaleString([], {
    ...(today ? {} : { weekday: "short" as const }),
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Compact header pill + popover for Never Stop (Design 4). Shown only while enabled or actively bridged. */
export function NeverStopHeaderPill({
  thread,
  className,
}: {
  thread: ThreadResponse;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [pausing, setPausing] = useState(false);
  const queryClient = useQueryClient();
  const generalSettings = useSystemConfig().data?.generalSettings;
  const updateSettings = useUpdateGeneralSettings();
  const updateThread = useUpdateThread({
    threadId: thread.id,
    errorMessage: "Couldn't update Never Stop model.",
  });
  const agentOf = useAgentOf();
  const lockedModels = useLockedModels();

  const bridge = thread.neverStopBridge ?? null;
  const enabled = generalSettings?.neverStopEnabled === true;
  const autoReturn = generalSettings?.neverStopAutoReturn ?? true;
  const selectedModel =
    bridge?.toModel ??
    generalSettings?.neverStopModel ??
    CLOUDROOM_DEFAULT_MODEL;

  const catalog = useSystemExecutionOptions({
    ...(thread.environmentId ? { environmentId: thread.environmentId } : {}),
    providerId: CLOUDROOM_AGENT_ID,
    enabled: open && (enabled || bridge !== null),
  });

  if (!enabled && !bridge) return null;

  const isCloud = thread.executionTarget === "cloud";
  const allModels = (catalog.data?.models ?? []).filter(
    (entry) => (!isCloud || !entry.localOnly) && !lockedModels.includes(entry.model),
  );
  const { fast: fastModels, frontier: frontierModels } =
    splitCloudroomModels(allModels);

  const activeLabel = cloudroomModelLabel(selectedModel);
  const fromAgent = bridge ? agentOf(bridge.fromProvider) : null;
  const cloudroomLogo = agentOf(CLOUDROOM_AGENT_ID);
  const returnsAt =
    bridge && autoReturn ? formatReturnClock(bridge.resetsAtMs) : null;

  const pickModel = (model: string) => {
    if (bridge) {
      if (model !== bridge.toModel) {
        updateThread.mutate(
          { id: thread.id, model, neverStop: { keepBridge: true } },
          {
            onSuccess: () =>
              void queryClient.invalidateQueries({
                queryKey: ["cloudroom-thread", thread.id],
              }),
          },
        );
      }
      return;
    }
    if (generalSettings && model !== generalSettings.neverStopModel) {
      updateSettings.mutate({ ...generalSettings, neverStopModel: model });
    }
  };

  const handlePauseAndWait = async () => {
    if (!bridge || !bridge.fromModel || pausing) return;
    setPausing(true);
    try {
      if (thread.status === "active" || thread.status === "starting") {
        await sdk.threads.stop({ threadId: thread.id }).catch(() => {});
      }
      await updateThread.mutateAsync({
        id: thread.id,
        providerId: bridge.fromProvider,
        model: bridge.fromModel,
        ...(bridge.fromReasoning
          ? { reasoningLevel: bridge.fromReasoning }
          : {}),
        resend: false,
      });
      if (
        bridge.resetsAtMs !== null &&
        bridge.resetsAtMs > Date.now() &&
        thread.projectId
      ) {
        await scheduleRetry({
          projectId: thread.projectId,
          threadId: thread.id,
          providerId: bridge.fromProvider,
          model: bridge.fromModel,
          reasoningLevel: bridge.fromReasoning,
          permissionMode: null,
          runAt: bridge.resetsAtMs,
        }).catch(() => {});
      }
      await queryClient.invalidateQueries({
        queryKey: ["cloudroom-thread", thread.id],
      });
      setOpen(false);
    } finally {
      setPausing(false);
    }
  };

  const renderModelRow = (entry: (typeof allModels)[number]) => {
    const active = entry.model === selectedModel;
    return (
      <button
        key={entry.model}
        type="button"
        disabled={updateThread.isPending}
        onClick={() => pickModel(entry.model)}
        className={cn(
          "flex items-center justify-between rounded px-2 py-1 text-left text-xs transition-colors",
          active
            ? "bg-foreground/10 font-medium text-foreground"
            : "text-muted-foreground hover:bg-state-hover hover:text-foreground",
        )}
      >
        <span className="truncate">
          {cloudroomModelLabel(entry.model, entry.displayName)}
        </span>
        <span className="flex items-center gap-1.5 text-[11px] text-subtle-foreground">
          {entry.model === CLOUDROOM_DEFAULT_MODEL ? "Default" : null}
          {active ? <Icon name="Check" className="size-3.5" aria-hidden /> : null}
        </span>
      </button>
    );
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant={bridge ? "outline" : "ghost"}
          size="sm"
          className={cn(
            "h-7 gap-1.5 rounded-full px-2.5 text-xs font-normal",
            bridge
              ? "border-border/70 bg-surface-recessed text-foreground"
              : "text-muted-foreground hover:text-foreground",
            className,
          )}
        >
          <span
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              bridge ? "bg-success" : "bg-muted-foreground/60",
            )}
            aria-hidden
          />
          {bridge ? `Bridged · ${activeLabel}` : "Never Stop"}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72 p-3">
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
              <LogoIcon logo={cloudroomLogo} className="size-3.5" />
              <span>Never Stop</span>
            </div>
            <span className="text-[11px] text-muted-foreground">
              {bridge ? "Bridged" : "Ready"}
            </span>
          </div>

          {bridge && fromAgent ? (
            <div className="rounded-md bg-surface-recessed px-2.5 py-2 text-xs text-muted-foreground">
              <div className="flex items-center justify-between gap-2 text-foreground">
                <span className="flex items-center gap-1.5 font-medium">
                  <LogoIcon logo={fromAgent} className="size-3.5" />
                  {fromAgent.name} paused
                </span>
                {returnsAt ? (
                  <span className="text-[11px] text-muted-foreground">
                    Returns {returnsAt}
                  </span>
                ) : null}
              </div>
              <p className="mt-0.5 text-[11px]">
                Running on {activeLabel} (Cloudroom).
              </p>
            </div>
          ) : null}

          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-muted-foreground">
              Cloudroom Agent · Fast &amp; low credit
            </span>
            <div className="flex max-h-44 flex-col gap-0.5 overflow-y-auto">
              {fastModels.map(renderModelRow)}
              {frontierModels.length > 0 ? (
                <>
                  <div className="my-1 h-px bg-border/60" />
                  <span className="px-2 py-0.5 text-[11px] text-subtle-foreground">
                    API-rate models · uses more credits
                  </span>
                  {frontierModels.map(renderModelRow)}
                </>
              ) : null}
            </div>
          </div>

          {generalSettings ? (
            <div className="flex flex-col gap-2 border-t border-border/60 pt-2.5">
              <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
                <span className="text-foreground">
                  Auto-continue on plan limits
                </span>
                <Switch
                  checked={enabled}
                  disabled={updateSettings.isPending}
                  onCheckedChange={(checked) =>
                    updateSettings.mutate({
                      ...generalSettings,
                      neverStopEnabled: checked,
                    })
                  }
                />
              </label>
              <label className="flex cursor-pointer items-center justify-between gap-2 text-xs">
                <span className="text-foreground">
                  Auto-return when limit resets
                </span>
                <Switch
                  checked={autoReturn}
                  disabled={updateSettings.isPending}
                  onCheckedChange={(checked) =>
                    updateSettings.mutate({
                      ...generalSettings,
                      neverStopAutoReturn: checked,
                    })
                  }
                />
              </label>
            </div>
          ) : null}

          {bridge && bridge.fromModel ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="w-full"
              disabled={pausing || updateThread.isPending}
              onClick={() => void handlePauseAndWait()}
            >
              {pausing ? (
                <Icon
                  name="Spinner"
                  className="size-3.5 animate-spin"
                  aria-hidden
                />
              ) : (
                <Icon name="Clock" className="size-3.5" aria-hidden />
              )}
              Pause &amp; wait for {fromAgent?.name ?? "limit reset"}
            </Button>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
