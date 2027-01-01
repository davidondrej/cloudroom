import { EXPERIMENT_TAG, type ThreadListEntry } from "@cloudroom/domain";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@cloudroom/shared-ui/tooltip";
import type { ReactNode } from "react";
import type { HarnessIconMode } from "@/components/settings/HarnessIconsSetting";
import {
  ThreadHarnessIcon,
  type HardwareWaitingDescriptor,
} from "./status-glyphs";

// A small glyph after the title (other project); a click opens the row, hovering names it.
export function ThreadTitleMark(props: {
  icon: IconName;
  label: string;
  onClick: () => void;
}) {
  const { icon, label, onClick } = props;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          role="img"
          aria-label={label}
          className="relative top-px z-10 flex shrink-0 items-center text-muted-foreground"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            onClick();
          }}
        >
          <Icon name={icon} className="size-3.5" aria-hidden />
        </span>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}

interface LeadingIconProps {
  thread: ThreadListEntry;
  waiting: HardwareWaitingDescriptor | null;
  teleportDirection: "cloud" | "local" | null;
  computerUseLabel: string | null;
  locked: boolean;
  showCloudIcon: boolean;
  harnessIconMode: HarnessIconMode;
  showLoopMark: boolean;
  onActivateRow: () => void;
}

function renderLocationMark(props: {
  teleportDirection: "cloud" | "local" | null;
  computerUseLabel: string | null;
  locked: boolean;
  showCloudIcon: boolean;
  thread: ThreadListEntry;
  onActivateRow: () => void;
}): ReactNode {
  const {
    teleportDirection,
    computerUseLabel,
    locked,
    showCloudIcon,
    thread,
    onActivateRow,
  } = props;
  const isExperiment = thread.originPluginId === EXPERIMENT_TAG;

  if (teleportDirection) {
    const toCloud = teleportDirection === "cloud";
    return (
      <span
        role="img"
        aria-label={toCloud ? "Teleporting to Cloud" : "Teleporting to Local"}
        className="pointer-events-none size-3.5 shrink-0 overflow-hidden"
      >
        <Icon
          name={toCloud ? "ArrowUp" : "ArrowDown"}
          aria-hidden
          className={cn(
            "size-3.5 text-primary [&_path]:stroke-[1.9]",
            toCloud ? "room-teleport-up" : "room-teleport-down",
          )}
        />
      </span>
    );
  }

  if (computerUseLabel !== null) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            data-sidebar-thread-computer-use-icon=""
            role="img"
            aria-label={computerUseLabel}
            className="pointer-events-auto relative z-10 flex shrink-0 items-center"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onActivateRow();
            }}
          >
            <Icon
              name="Laptop"
              aria-hidden
              className="size-3.5 shrink-0 bb-sidebar-computer-use-laptop"
            />
          </span>
        </TooltipTrigger>
        <TooltipContent side="top">{computerUseLabel}</TooltipContent>
      </Tooltip>
    );
  }

  const iconName: IconName = locked
    ? "Lock"
    : isExperiment
      ? "Beaker"
      : showCloudIcon
        ? "Cloud"
        : "Laptop";
  const colorClass = locked
    ? "text-muted-foreground"
    : showCloudIcon
      ? "cloud-icon-sidebar"
      : "text-muted-foreground opacity-50";

  return (
    <Icon
      name={iconName}
      aria-label={
        isExperiment
          ? "Experiment"
          : thread.executionTarget === "cloud"
            ? "Cloud thread"
            : "Local thread"
      }
      className={cn("pointer-events-none size-3.5 shrink-0", colorClass)}
    />
  );
}

export function ThreadRowLeadingVisual(props: LeadingIconProps) {
  const {
    thread,
    waiting,
    teleportDirection,
    computerUseLabel,
    locked,
    showCloudIcon,
    harnessIconMode,
    showLoopMark,
    onActivateRow,
  } = props;

  if (waiting) {
    return (
      <Icon
        name={waiting.icon}
        aria-hidden
        className={cn(
          "pointer-events-none size-3.5 shrink-0",
          waiting.textClass,
        )}
      />
    );
  }

  const locationNode = renderLocationMark({
    teleportDirection,
    computerUseLabel,
    locked,
    showCloudIcon,
    thread,
    onActivateRow,
  });

  let primaryVisual: ReactNode;
  if (teleportDirection || harnessIconMode === "off") {
    primaryVisual = locationNode;
  } else if (harnessIconMode === "beside") {
    primaryVisual = (
      <>
        {locationNode}
        <ThreadHarnessIcon providerId={thread.providerId} />
      </>
    );
  } else if (computerUseLabel !== null) {
    primaryVisual = locationNode;
  } else if (harnessIconMode === "instead") {
    primaryVisual = <ThreadHarnessIcon providerId={thread.providerId} />;
  } else {
    primaryVisual = (
      <span className="relative flex shrink-0">
        <span className="flex transition-opacity group-hover/thread-row:opacity-0">
          {locationNode}
        </span>
        <span className="absolute inset-0 flex opacity-0 transition-opacity group-hover/thread-row:opacity-100">
          <ThreadHarnessIcon providerId={thread.providerId} />
        </span>
      </span>
    );
  }

  // A thread a loop started: its icon and a small ∞ share one soft tile (David, 2026-12-02, "tile pair").
  if (showLoopMark) {
    return (
      <span className="pointer-events-none relative isolate mr-[3px] flex shrink-0 items-center gap-1">
        {primaryVisual}
        <Icon
          name="Repeat"
          aria-label="Started by a loop"
          className="pointer-events-none size-3 shrink-0 text-muted-foreground"
        />
        <span className="pointer-events-none absolute -inset-[3px] -z-10 rounded-[5px] bg-foreground/[0.12]" />
      </span>
    );
  }

  // The plugin that owns the parent may mark the row: the Director draws its icon beside a thread it started,
  // in a tile like the loop mark (David, 2026-12-03, option B of 5).
  if (thread.parentThreadId !== null) {
    return (
      <span
        data-parent-thread-id={thread.parentThreadId}
        className="pointer-events-none relative isolate flex shrink-0 items-center gap-1"
      >
        {primaryVisual}
      </span>
    );
  }

  return primaryVisual;
}
