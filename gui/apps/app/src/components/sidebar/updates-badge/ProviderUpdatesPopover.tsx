import { useState } from "react";
import { useNavigate } from "react-router";
import type { ProviderInfo } from "@cloudroom/domain";
import { installPercent } from "@cloudroom/domain/install-progress";
import type { ProviderCliKey } from "@cloudroom/host-daemon-contract";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@cloudroom/shared-ui/popover";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import {
  hasProviderCliAction,
  useProviderCliInstallRunner,
} from "@/components/provider-cli/provider-cli-install";
import {
  providerCliJobKey,
  type ProviderCliRunningJob,
} from "@/components/provider-cli/provider-cli-install-store";
import { useSecondTick } from "@/hooks/useSecondTick";
import { formatElapsed } from "@/lib/display/download";
import { getSettingsRoutePath } from "@cloudroom/client-core";
import {
  formatReadableList,
  isBrokenCliInstall,
  ProviderGlyph,
  restoreFocusOnlyForKeyboard,
  UPDATE_BADGE_CHIP_CLASS,
  type ProviderUpdateRowItem,
} from "./shared";
import { UpdateProgressBar } from "./update-download";

interface ProviderUpdatesPopoverProps {
  entries: readonly ProviderUpdateRowItem[];
  uniqueProviders: readonly { provider: ProviderCliKey; displayName: string }[];
  providers: ProviderInfo[] | undefined;
  onNavigate?: () => void;
}

function summarizeProviderAriaLabel(
  entries: readonly ProviderUpdateRowItem[],
): string {
  const outdatedNames = [
    ...new Set(
      entries
        .filter(({ issue }) => !isBrokenCliInstall(issue))
        .map(({ issue }) => issue.status.displayName),
    ),
  ];
  const brokenNames = [
    ...new Set(
      entries
        .filter(({ issue }) => isBrokenCliInstall(issue))
        .map(({ issue }) => issue.status.displayName),
    ),
  ];

  const clauses: string[] = [];
  if (outdatedNames.length > 0) {
    clauses.push(
      `${formatReadableList(outdatedNames)} ${outdatedNames.length === 1 ? "update" : "updates"} available`,
    );
  }
  if (brokenNames.length > 0) {
    clauses.push(
      `${formatReadableList(brokenNames)} ${brokenNames.length === 1 ? "needs" : "need"} a reinstall`,
    );
  }
  return clauses.join("; ");
}

// Harness updaters report no progress, so the percent is an estimate from the time, like a first install.
function RunningPercent({ startedAt }: ProviderCliRunningJob) {
  return (
    <span className="text-sm font-medium tabular-nums">
      ~{installPercent(startedAt, useSecondTick())}%
    </span>
  );
}

function RunningBar({
  label,
  job: { action, startedAt },
}: {
  label: string;
  job: ProviderCliRunningJob;
}) {
  const now = useSecondTick();
  return (
    <UpdateProgressBar
      label={label}
      percent={installPercent(startedAt, now)}
      status={action === "install" ? "Installing…" : "Updating…"}
      detail={formatElapsed(now - startedAt)}
      tickMs={1_000}
    />
  );
}

export function ProviderUpdatesPopover({
  entries,
  uniqueProviders,
  providers,
  onNavigate,
}: ProviderUpdatesPopoverProps) {
  const navigate = useNavigate();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const {
    busyJobKeys,
    failuresByJobKey,
    queuedJobKeys,
    runningJob,
    runningJobKey,
    startInstall,
  } = useProviderCliInstallRunner();

  const isEntryBusy = (item: ProviderUpdateRowItem) =>
    busyJobKeys.has(providerCliJobKey(item.hostId, item.issue.provider));

  // Spins until the status refetch after an update lands, not just while the command runs.
  const anyRunning = entries.some(isEntryBusy);
  const runnableEntries = entries.filter(
    (item) => hasProviderCliAction(item.issue) && !isEntryBusy(item),
  );
  const hasMultipleHosts = new Set(entries.map((item) => item.hostId)).size > 1;
  const chipLabel = summarizeProviderAriaLabel(entries);

  const runSingleUpdate = (item: ProviderUpdateRowItem) => {
    setPopoverOpen(false);
    if (hasProviderCliAction(item.issue)) {
      startInstall({ hostId: item.hostId, issue: item.issue });
    }
  };

  const runAllUpdates = () => {
    for (const item of runnableEntries) {
      runSingleUpdate(item);
    }
  };

  const openProviderSettings = () => {
    setPopoverOpen(false);
    onNavigate?.();
    void navigate(getSettingsRoutePath("providers"));
  };

  return (
    <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type="button"
              aria-label={chipLabel}
              data-testid="sidebar-updates-badge-providers"
              className={cn(
                UPDATE_BADGE_CHIP_CLASS,
                "data-[state=open]:bg-sidebar-accent",
              )}
            >
              <Icon
                name={anyRunning ? "Loading" : "Download"}
                className={cn(
                  "size-3 text-muted-foreground",
                  anyRunning && "animate-spin",
                )}
              />
              <span className="flex items-center gap-1">
                {uniqueProviders.map((item) => (
                  <ProviderGlyph
                    key={item.provider}
                    providerId={item.provider}
                    providers={providers}
                    className="size-3"
                  />
                ))}
              </span>
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side="top">{chipLabel}</TooltipContent>
      </Tooltip>
      <PopoverContent
        side="top"
        align="start"
        sideOffset={6}
        mobileTitle="Provider updates"
        aria-label="Provider updates"
        className="w-72 p-0"
        onCloseAutoFocus={restoreFocusOnlyForKeyboard}
      >
        <p className="px-3 pt-3 pb-1 text-sm font-medium">Provider updates</p>
        <ul className="px-1 pb-1">
          {entries.map((item) => {
            const { issue } = item;
            const jobKey = providerCliJobKey(item.hostId, issue.provider);
            const broken = isBrokenCliInstall(issue);
            const busy = isEntryBusy(item);
            const running = runningJobKey === jobKey ? runningJob : null;
            const queued = queuedJobKeys.has(jobKey);
            const failed =
              issue.status.autoUpdateState === "failed" ||
              failuresByJobKey.get(jobKey)?.issueFingerprint ===
                issue.fingerprint;

            return (
              <li
                key={jobKey}
                data-testid="sidebar-provider-update-row"
                className="flex flex-col gap-1 rounded-md px-2 py-2"
              >
                <div className="flex items-center gap-2.5">
                  <ProviderGlyph
                    providerId={issue.provider}
                    providers={providers}
                    className="size-4"
                  />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-sm">
                      {issue.status.displayName}
                      {hasMultipleHosts ? (
                        <span className="text-muted-foreground">
                          {" "}
                          · {item.hostName}
                        </span>
                      ) : null}
                    </span>
                    <span className="truncate text-2xs text-muted-foreground">
                      {broken
                        ? "Install is broken"
                        : (issue.status.currentVersion ?? "unknown")}
                      {!broken && issue.status.latestVersion !== null ? (
                        <>
                          <span className="px-1">→</span>
                          <span className="font-semibold text-version-upgrade">
                            {issue.status.latestVersion}
                          </span>
                        </>
                      ) : null}
                    </span>
                  </span>
                  {running ? (
                    <RunningPercent {...running} />
                  ) : queued ? (
                    <span className="text-2xs text-muted-foreground">
                      Queued
                    </span>
                  ) : busy ? (
                    <Icon
                      name="Loading"
                      aria-label={`Updating ${issue.status.displayName}`}
                      className="size-4 animate-spin text-muted-foreground"
                    />
                  ) : hasProviderCliAction(issue) ? (
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-6 px-2 text-xs"
                      onClick={() => runSingleUpdate(item)}
                    >
                      {failed
                        ? "Retry"
                        : broken
                          ? "Reinstall"
                          : issue.action.label}
                    </Button>
                  ) : (
                    <span className="text-2xs text-muted-foreground">
                      Update manually
                    </span>
                  )}
                </div>
                {running ? (
                  <RunningBar
                    label={`${issue.status.displayName} update`}
                    job={running}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
        <div className="flex items-center justify-between border-t px-2 py-2">
          <Button
            size="sm"
            variant="ghost"
            className="h-7 gap-1.5 px-2 text-xs text-muted-foreground"
            onClick={openProviderSettings}
          >
            <Icon name="Settings" className="size-3.5" />
            Settings
          </Button>
          {runnableEntries.length > 1 ? (
            <Button
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={runAllUpdates}
            >
              Update all
            </Button>
          ) : null}
        </div>
      </PopoverContent>
    </Popover>
  );
}
