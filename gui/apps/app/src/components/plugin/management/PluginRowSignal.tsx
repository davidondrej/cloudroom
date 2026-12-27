import type { ReactNode } from "react";
import { UPDATE_ACTION_ICON } from "@cloudroom/domain/update-state";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import type { PluginRowSignal } from "./plugin-status";
import { isReadablePluginVersion, UPDATE_ICON_STYLE } from "./plugin-ui";

const TONE_COLOR_CLASSES: Record<"error" | "warning" | "muted", string> = {
  error: "text-destructive hover:text-destructive",
  warning: "text-warning-text hover:text-warning-text",
  muted: "text-muted-foreground hover:text-muted-foreground",
};

const NOOP = (): void => {};

export function PluginSignalLogo({
  children,
  signal,
  onStatusClick,
}: {
  children: ReactNode;
  signal: Extract<PluginRowSignal, { kind: "status" }> | null;
  onStatusClick: () => void;
}) {
  return (
    <span className="relative flex size-6 items-center justify-center">
      {children}
      {signal ? (
        <span className="absolute -bottom-1 -right-1">
          <PluginRowSignalView
            signal={signal}
            statusPresentation="badge"
            onUpdateClick={NOOP}
            onStatusClick={onStatusClick}
          />
        </span>
      ) : null}
    </span>
  );
}

export function PluginRowSignalView({
  signal,
  onUpdateClick,
  onStatusClick,
  statusPresentation = "standalone",
}: {
  signal: PluginRowSignal;
  onUpdateClick: () => void;
  onStatusClick: () => void;
  statusPresentation?: "standalone" | "badge";
}) {
  const isUpdate = signal.kind === "update";
  const isBadge = !isUpdate && statusPresentation === "badge";
  const accessibleText = isUpdate
    ? isReadablePluginVersion(signal.version)
      ? `Update to ${signal.version}`
      : "Update available"
    : signal.detail !== null
      ? `${signal.label}: ${signal.detail}`
      : signal.label;

  return (
    <TooltipProvider delayDuration={250}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className={
              isUpdate
                ? "size-7 shrink-0 rounded-full"
                : cn(
                    "shrink-0 rounded-full",
                    isBadge
                      ? "size-4 bg-card ring-2 ring-card hover:bg-card"
                      : "size-7",
                    TONE_COLOR_CLASSES[signal.tone],
                  )
            }
            style={isUpdate ? UPDATE_ICON_STYLE : undefined}
            aria-label={accessibleText}
            onClick={isUpdate ? onUpdateClick : onStatusClick}
          >
            <Icon
              name={isUpdate ? UPDATE_ACTION_ICON : signal.icon}
              className={isBadge ? "size-3.5" : "size-4"}
              aria-hidden
            />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{accessibleText}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
