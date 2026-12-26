import {
  getThreadListIndicatorLabel,
  resolveThreadListIndicator,
  type CollapsedChildActivity,
  type ThreadListIndicatorKind,
  type ThreadListIndicatorState,
} from "@cloudroom/client-core";
import {
  isPluginPendingInteraction,
  type PendingInteraction,
} from "@cloudroom/domain";
import type { PluginComposerThreadRowStatus } from "@cloudroom/plugin-sdk";
import {
  COARSE_POINTER_GLYPH_BOX_CLASS,
  COARSE_POINTER_ICON_SIZE_CLASS,
} from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Shine } from "@cloudroom/shared-ui/shine";
import type { CSSProperties } from "react";
import { pluginIconName } from "@/components/plugin/PluginIcon";
import { ProviderIconMark } from "@/components/settings/ProviderIconMark";
import { useSystemProviders } from "@/hooks/queries/system-queries";
import { getProviderIconInfo } from "@/lib/display/provider-icons";
import {
  SIDEBAR_ROW_GLYPH_SLOT_CLASS,
  SIDEBAR_SUCCESS_STATUS_COLOR_CLASS,
  SIDEBAR_SUCCESS_STATUS_DOT_CLASS,
  SIDEBAR_WORKING_STATUS_COLOR_CLASS,
} from "../sidebarRowClasses";

export interface HardwareWaitingDescriptor {
  label: string;
  action: string;
  icon: IconName;
  rowClass: string;
  textClass: string;
  chipClass: string;
}

// The GPU plugin's cards name themselves in the row, by renderer (plugins/gpu/contract.ts): red for a GPU, yellow for a
// bigger sandbox (David, 2026-12-17, design 4). Row colors are opaque, so a pinned row never shows rows scrolling under it.
const GPU_APPROVAL_DESCRIPTORS: Readonly<
  Record<string, HardwareWaitingDescriptor>
> = {
  "gpu-approval": {
    label: "Agent wants a GPU",
    action: "Approve GPU",
    icon: "Cpu",
    rowClass:
      "bg-[color-mix(in_oklab,var(--destructive)_10%,var(--sidebar))] hover:bg-[color-mix(in_oklab,var(--destructive)_15%,var(--sidebar))]",
    textClass: "text-destructive-text",
    chipClass: "border-destructive/55",
  },
  "sandbox-resize-approval": {
    label: "Agent wants a bigger sandbox",
    action: "Approve resize",
    icon: "Server",
    rowClass:
      "bg-[color-mix(in_oklab,var(--attention)_8%,var(--sidebar))] hover:bg-[color-mix(in_oklab,var(--attention)_13%,var(--sidebar))]",
    textClass:
      "text-[color-mix(in_oklab,var(--attention)_62%,black)] dark:text-attention/85",
    chipClass: "border-attention/90 dark:border-attention/45",
  },
  // Silver, like the machine (docs/scopes/sidebar.md, "Waiting rows").
  mac: {
    label: "Agent wants a Mac",
    action: "Approve Mac",
    icon: "AppleLogo",
    rowClass:
      "[--sheen:15%] hover:[--sheen:21%] dark:[--sheen:27%] dark:hover:[--sheen:33%] bg-[linear-gradient(90deg,color-mix(in_oklab,var(--foreground)_var(--sheen),var(--sidebar)),color-mix(in_oklab,var(--foreground)_calc(var(--sheen)/3),var(--sidebar))_55%,var(--sidebar))]",
    textClass: "text-foreground dark:text-white",
    chipClass:
      "border-foreground/25 bg-linear-to-b from-[#fafafb] to-[#c6c7cb] bg-origin-border text-[#111] dark:border-transparent dark:text-[#111]",
  },
};

/** A cloud Mac asks with the GPU card (docs/scopes/cloud-macs.md): only the request says it's a Mac. */
const isMacRequest = (data: unknown) =>
  (data as { gpu?: unknown } | null)?.gpu === "Mac";

export function findHardwareWaitingDescriptor(
  interactions: PendingInteraction[] = [],
): HardwareWaitingDescriptor | null {
  for (const interaction of interactions) {
    if (!isPluginPendingInteraction(interaction)) continue;
    if (interaction.origin.pluginId !== "gpu") continue;
    const match =
      GPU_APPROVAL_DESCRIPTORS[
        isMacRequest(interaction.payload.data)
          ? "mac"
          : interaction.origin.rendererId
      ];
    if (match) return match;
  }
  return null;
}

const SUBAGENT_CUBE_ORDER = [0, 1, 3, 2] as const;

interface ActivityIconDescriptor {
  icon: IconName;
  animate: "shine" | "pulse" | "none";
}

const ACTIVITY_ICON_BY_KIND: Readonly<
  Partial<Record<ThreadListIndicatorKind, ActivityIconDescriptor>>
> = {
  workflow: { icon: "Workflow", animate: "none" },
  "background-agent": { icon: "UserRoundPlus", animate: "none" },
  "background-command": { icon: "Terminal", animate: "pulse" },
  "plan-mode": { icon: "ListTodo", animate: "shine" },
  goal: { icon: "Target", animate: "shine" },
};

const WAITING_ICON_BY_KIND: Readonly<
  Partial<Record<ThreadListIndicatorKind, IconName>>
> = {
  "waiting-for-input": "CircleQuestion",
  "queued-waiting": "Clock",
};

const PLUGIN_OVERRIDDEN_BY_KINDS: ReadonlySet<ThreadListIndicatorKind> =
  new Set(["runtime", "unread-error", "waiting-for-input"]);

function DraftGlyph(props: { isWorking: boolean; hideIdleLabel?: boolean }) {
  const { isWorking, hideIdleLabel = false } = props;
  const label = getThreadListIndicatorLabel(
    isWorking ? "working-draft" : "draft",
  );
  const omitLabel = !isWorking && hideIdleLabel;

  return (
    <Shine active={isWorking}>
      <Icon
        name="Edit"
        className={cn(
          "pointer-events-none shrink-0",
          COARSE_POINTER_ICON_SIZE_CLASS,
          isWorking
            ? SIDEBAR_WORKING_STATUS_COLOR_CLASS
            : "text-muted-foreground",
        )}
        {...(omitLabel
          ? { "aria-hidden": true }
          : { "aria-label": label ?? undefined })}
      />
    </Shine>
  );
}

export function PluginThreadRowStatusIndicator(props: {
  status: PluginComposerThreadRowStatus;
}) {
  const { status } = props;
  const iconName = pluginIconName(status.icon);

  if (status.tone === "running") {
    return (
      <span
        className={cn(
          "inline-flex items-center justify-center motion-safe:animate-pulse",
          COARSE_POINTER_ICON_SIZE_CLASS,
          "text-success motion-safe:[&_.shine]:[--shine-time:1.5s]",
        )}
      >
        <Shine active>
          <Icon
            name={iconName}
            aria-label={status.label}
            className={cn(
              "pointer-events-none shrink-0",
              COARSE_POINTER_ICON_SIZE_CLASS,
            )}
          />
        </Shine>
      </span>
    );
  }

  const toneClass =
    status.tone === "success"
      ? SIDEBAR_SUCCESS_STATUS_COLOR_CLASS
      : status.tone === "error"
        ? "text-destructive"
        : "text-muted-foreground";

  return (
    <Icon
      name={iconName}
      aria-label={status.label}
      className={cn(
        "pointer-events-none shrink-0",
        COARSE_POINTER_ICON_SIZE_CLASS,
        toneClass,
      )}
    />
  );
}

export function ThreadHarnessIcon(props: { providerId: string }) {
  const { data } = useSystemProviders();
  const provider = data?.find((entry) => entry.id === props.providerId) ?? null;
  const info = getProviderIconInfo("agent", props.providerId, provider);
  const Glyph = info.icon;

  return (
    <span
      role="img"
      aria-label={info.ariaLabel}
      className="pointer-events-none flex shrink-0 text-muted-foreground"
    >
      {provider ? (
        <ProviderIconMark
          provider={provider}
          icon={Glyph}
          className="size-3.5"
        />
      ) : (
        <Glyph className="size-3.5" />
      )}
    </span>
  );
}

export interface ThreadStatusGlyphProps extends ThreadListIndicatorState {
  hideIdleDraftLabel?: boolean;
  isComputerUseActive?: boolean;
  lastSenderThreadId?: string | null;
}

export function ThreadStatusGlyph(props: ThreadStatusGlyphProps) {
  const {
    hideIdleDraftLabel = false,
    isComputerUseActive = false,
    lastSenderThreadId = null,
    ...indicatorState
  } = props;

  const kind = resolveThreadListIndicator(indicatorState);
  const accessibleLabel = getThreadListIndicatorLabel(kind) ?? undefined;

  if (kind === "none") return null;

  if (kind === "unread-error" || kind === "queued-failed") {
    return (
      <Icon
        name="CircleX"
        className={cn("text-destructive", COARSE_POINTER_ICON_SIZE_CLASS)}
        aria-label={accessibleLabel}
      />
    );
  }

  const waitingIcon = WAITING_ICON_BY_KIND[kind];
  if (waitingIcon) {
    return (
      <Icon
        name={waitingIcon}
        className={cn(
          "text-muted-foreground/75",
          COARSE_POINTER_ICON_SIZE_CLASS,
        )}
        aria-label={accessibleLabel}
      />
    );
  }

  if (kind === "working-draft") {
    return <DraftGlyph isWorking />;
  }

  if (kind === "draft") {
    return <DraftGlyph isWorking={false} hideIdleLabel={hideIdleDraftLabel} />;
  }

  if (kind === "waiting-on-subagents") {
    return (
      <span role="img" className="flex" aria-label={accessibleLabel}>
        <span className="subagent-grid is-waiting" aria-hidden>
          {SUBAGENT_CUBE_ORDER.map((orderValue, idx) => (
            <i
              key={idx}
              style={{ "--n": orderValue, "--o": "0ms" } as CSSProperties}
            />
          ))}
        </span>
      </span>
    );
  }

  const activitySpec = ACTIVITY_ICON_BY_KIND[kind];
  if (activitySpec) {
    return (
      <Shine active={activitySpec.animate === "shine"}>
        <Icon
          name={activitySpec.icon}
          aria-label={accessibleLabel}
          className={cn(
            activitySpec.animate === "pulse" && "motion-safe:animate-pulse",
            SIDEBAR_WORKING_STATUS_COLOR_CLASS,
            COARSE_POINTER_ICON_SIZE_CLASS,
          )}
        />
      </Shine>
    );
  }

  if (kind === "runtime") {
    return (
      <Icon
        name="Loading"
        aria-label={accessibleLabel}
        className={cn(
          "animate-spin",
          isComputerUseActive
            ? "bb-sidebar-computer-use-spinner"
            : SIDEBAR_WORKING_STATUS_COLOR_CLASS,
          COARSE_POINTER_ICON_SIZE_CLASS,
        )}
      />
    );
  }

  return (
    <span
      data-last-sender-thread-id={lastSenderThreadId ?? undefined}
      className={SIDEBAR_SUCCESS_STATUS_DOT_CLASS}
      aria-label={accessibleLabel}
    />
  );
}

export interface TrailingIndicatorResolution {
  accessibleLabel: string | null;
  indicatorKind: ThreadListIndicatorKind;
  showPluginStatus: boolean;
}

export function resolveThreadTrailingIndicatorStatus(
  state: ThreadListIndicatorState,
  pluginStatus: PluginComposerThreadRowStatus | null,
): TrailingIndicatorResolution {
  const indicatorKind = resolveThreadListIndicator(state);
  const showPluginStatus =
    pluginStatus !== null && !PLUGIN_OVERRIDDEN_BY_KINDS.has(indicatorKind);

  return {
    accessibleLabel: showPluginStatus
      ? pluginStatus.label
      : getThreadListIndicatorLabel(indicatorKind),
    indicatorKind,
    showPluginStatus,
  };
}

export function CollapsedThreadStatusGlyph(props: {
  activity: CollapsedChildActivity;
  pluginStatus?: PluginComposerThreadRowStatus | null;
}) {
  const { activity, pluginStatus = null } = props;
  const indicatorState: ThreadListIndicatorState = {
    hasPendingInteraction: activity.pending,
    hasUnsubmittedDraft: activity.hasUnsubmittedDraft,
    hasUnreadError: activity.unreadError,
    hasUnreadSuccess: activity.unread,
    isBackgroundAgentActive: activity.backgroundAgent,
    isBackgroundCommandActive: activity.backgroundCommand,
    isGoalActive: activity.goal,
    isPlanModeActive: activity.planMode,
    isRuntimeActive: activity.runtimeWorking,
    isWorkflowActive: activity.workflow,
    queuedWork: "none",
  };
  const resolved = resolveThreadTrailingIndicatorStatus(
    indicatorState,
    pluginStatus,
  );

  if (resolved.showPluginStatus && pluginStatus) {
    return <PluginThreadRowStatusIndicator status={pluginStatus} />;
  }
  return <ThreadStatusGlyph {...indicatorState} />;
}

export function ThreadTrailingIndicator(
  props: ThreadStatusGlyphProps & {
    pluginStatus: PluginComposerThreadRowStatus | null;
  },
) {
  const { pluginStatus, ...glyphProps } = props;
  const resolved = resolveThreadTrailingIndicatorStatus(
    glyphProps,
    pluginStatus,
  );
  if (resolved.indicatorKind === "none" && !resolved.showPluginStatus) {
    return null;
  }

  return (
    <span
      data-sidebar-thread-trailing-indicator=""
      className={cn(
        SIDEBAR_ROW_GLYPH_SLOT_CLASS,
        COARSE_POINTER_GLYPH_BOX_CLASS,
      )}
    >
      {resolved.showPluginStatus && pluginStatus ? (
        <PluginThreadRowStatusIndicator status={pluginStatus} />
      ) : (
        <ThreadStatusGlyph {...glyphProps} />
      )}
    </span>
  );
}
