import { useId, useState } from "react";
import { Link } from "react-router";
import { Icon } from "@cloudroom/shared-ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@cloudroom/shared-ui/popover";
import type { ThreadContextWindowUsage } from "@cloudroom/server-contract";
import {
  CODEX_CONTEXT_WINDOW_DEFAULT,
  CODEX_CONTEXT_WINDOW_PRESETS,
  CODEX_CONTEXT_WINDOW_USABLE_RATIO,
} from "@cloudroom/domain";
import { useHoverPopover } from "../../ui/hooks/use-hover-popover.js";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { getSettingsRoutePath } from "@cloudroom/client-core";
import {
  calculateContextWindowUsagePercent,
  estimateContextTurnsLeft,
  formatCompactTokenCount,
  lastTurnContextTokens,
} from "./thread-context-window-usage.js";

import {
  CATEGORY_COLORS,
  ContextWindowReveal,
  ThreadContextWindowDetails,
} from "./ThreadContextWindowDetails.js";

/** Quick switch for the global Codex context window from Settings → Limits. */
export interface CodexWindowControl {
  /** Raw window override, or null for each model's default. */
  value: number | null;
  /** Says which threads the choice reaches, and when. */
  hint: string;
  disabled?: boolean;
  onChange: (next: number | null) => void;
}

/** The two ways out of a full context. A missing handler hides its button. */
export interface ThreadContextWindowActions {
  /** Codex threads only. */
  codexWindow?: CodexWindowControl | undefined;
  onCompact?: (() => void) | undefined;
  onFreshThread?: (() => void) | undefined;
  pending?: "compact" | "fresh" | null;
  /** The agent is mid-turn: a fresh thread waits for it, compaction queues behind it. */
  working?: boolean;
}

interface ThreadContextWindowCardProps {
  usage: ThreadContextWindowUsage;
  note?: string | undefined;
  actions?: ThreadContextWindowActions | undefined;
  className?: string;
}

interface ThreadContextWindowIndicatorProps {
  usage: ThreadContextWindowUsage;
  note?: string | undefined;
  actions?: ThreadContextWindowActions | undefined;
  defaultOpen?: boolean;
}

const DOT_COUNT = 100;

/** Amber from 75%, red from 90%. Below that the meter stays neutral. */
function warningToneClass(usedPercent: number): string | null {
  if (usedPercent >= 90) return "text-destructive";
  if (usedPercent >= 75) return "text-warning-text";
  return null;
}

function turnsLeftLabel(usage: ThreadContextWindowUsage): string {
  if (usage.usedTokens >= usage.modelContextWindow) return "Context is full";
  const turns = estimateContextTurnsLeft(usage);
  if (turns === null) {
    return `${formatCompactTokenCount(usage.modelContextWindow - usage.usedTokens)} left`;
  }
  if (turns < 1) return "less than 1 turn left";
  return `about ${turns} ${turns === 1 ? "turn" : "turns"} left`;
}

function ContextWindowAction({
  icon,
  label,
  description,
  pendingLabel,
  pending,
  disabled,
  onClick,
  onPreviewChange,
}: {
  icon: "CircleArrowShrink" | "MessageSquarePlus";
  label: string;
  description: string;
  pendingLabel: string;
  pending: boolean;
  disabled: boolean;
  onClick: () => void;
  onPreviewChange: (active: boolean) => void;
}) {
  const interactive = !disabled && !pending;
  return (
    <button
      type="button"
      disabled={!interactive}
      aria-busy={pending}
      onClick={() => {
        onPreviewChange(false);
        onClick();
      }}
      onMouseEnter={() => {
        if (interactive) onPreviewChange(true);
      }}
      onMouseLeave={() => onPreviewChange(false)}
      onFocus={() => {
        if (interactive) onPreviewChange(true);
      }}
      onBlur={() => onPreviewChange(false)}
      className="group flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors duration-200 ease-out hover:bg-state-hover focus-visible:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent motion-reduce:transition-none"
    >
      <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-foreground/[0.06] text-foreground transition-colors duration-200 ease-out group-hover:bg-foreground/[0.11] group-focus-visible:bg-foreground/[0.11] group-disabled:bg-foreground/[0.06] motion-reduce:transition-none">
        <Icon
          name={pending ? "Spinner" : icon}
          className={cn("size-3.5", pending && "animate-spin")}
          aria-hidden
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-xs font-medium text-foreground">
          {pending ? pendingLabel : label}
        </span>
        <span className="block text-[11px] leading-snug text-muted-foreground">
          {description}
        </span>
      </span>
      <Icon
        name="ChevronRight"
        className="size-3.5 shrink-0 text-muted-foreground/70 transition-[transform,color] duration-200 ease-out group-hover:translate-x-0.5 group-hover:text-foreground group-focus-visible:translate-x-0.5 group-focus-visible:text-foreground group-disabled:translate-x-0 group-disabled:text-muted-foreground/50 motion-reduce:transition-none"
        aria-hidden
      />
    </button>
  );
}

export function ThreadContextWindowCard({
  usage,
  note,
  actions,
  className,
}: ThreadContextWindowCardProps) {
  const details = usage.snapshot?.categories.length
    ? usage.snapshot
    : undefined;
  const [detailsExpanded, setDetailsExpanded] = useState(false);
  const [hoveredAction, setHoveredAction] = useState<
    "compact" | "fresh" | null
  >(null);
  const detailsId = useId();
  const usedPercent = calculateContextWindowUsagePercent(usage);
  const usedDots = Math.min(Math.max(usedPercent, 0), DOT_COUNT);
  const toneClass = warningToneClass(usedPercent);
  const lastTurnDots = Math.min(
    usedDots,
    Math.round(
      (lastTurnContextTokens(usage) / usage.modelContextWindow) * DOT_COUNT,
    ),
  );
  const autoCompactAtTokens = usage.snapshot?.autoCompactAtTokens ?? null;
  const autoCompactPercent =
    autoCompactAtTokens !== null && usage.modelContextWindow > 0
      ? Math.min(
          Math.max(
            Math.round((autoCompactAtTokens / usage.modelContextWindow) * 100),
            1,
          ),
          DOT_COUNT,
        )
      : null;
  const autoCompactDot =
    autoCompactPercent !== null
      ? Math.min(Math.max(autoCompactPercent - 1, 0), DOT_COUNT - 1)
      : null;
  const detailsOpen = details !== undefined && detailsExpanded;
  const usedCategories = detailsOpen
    ? details.categories.filter((category) => category.kind === "used")
    : [];
  // One dot is 1% of the window: it takes the colour of the category at its middle.
  const categoryColor = (dot: number) => {
    const tokens = ((dot + 0.5) / DOT_COUNT) * usage.modelContextWindow;
    let end = 0;
    const index = usedCategories.findIndex((category) => {
      end += category.tokens;
      return tokens <= end;
    });
    return CATEGORY_COLORS[
      (index === -1 ? usedCategories.length - 1 : index) %
        CATEGORY_COLORS.length
    ];
  };
  const tokensLabel = `${formatCompactTokenCount(usage.usedTokens)} / ${formatCompactTokenCount(usage.modelContextWindow)}`;
  const pending = actions?.pending ?? null;
  const hasActions =
    actions?.onCompact !== undefined || actions?.onFreshThread !== undefined;
  const compactTargetDots = Math.min(
    20,
    Math.max(1, Math.floor(usedDots * 0.35)),
  );
  const codexWindow = actions?.codexWindow;
  const codexWindowValue = codexWindow?.value ?? null;
  const codexWindowLabel =
    codexWindowValue === null
      ? "Default"
      : formatCompactTokenCount(
          codexWindowValue * CODEX_CONTEXT_WINDOW_USABLE_RATIO,
        );
  const codexWindowOptions: { raw: number | null; label: string }[] = [
    { raw: null, label: "Default" },
    ...CODEX_CONTEXT_WINDOW_PRESETS,
  ];
  // A custom size from Settings is its own choice, unless it reads the same
  // as a preset: "828k" typed there saves 871,579, not the 872,000 preset.
  if (!codexWindowOptions.some((option) => option.label === codexWindowLabel)) {
    codexWindowOptions.push({ raw: codexWindowValue, label: codexWindowLabel });
  }
  const previewAction =
    detailsOpen || pending !== null || usedDots === 0
      ? null
      : hoveredAction === "compact" && usedDots <= compactTargetDots
        ? null
        : hoveredAction === "fresh" && actions?.working === true
          ? null
          : hoveredAction;

  return (
    <div
      className={cn(
        "@container/context-window w-85 rounded-xl border border-foreground/[0.09] bg-popover p-4 text-popover-foreground shadow-menu",
        className,
      )}
    >
      <div className="flex items-baseline justify-between gap-2">
        <div className="flex items-baseline gap-2">
          <span
            className={cn(
              "text-3xl font-semibold leading-none tracking-tight tabular-nums transition-colors duration-200 motion-reduce:transition-none",
              previewAction !== null
                ? "text-muted-foreground/60"
                : (toneClass ?? "text-foreground"),
            )}
          >
            {usedPercent}%
          </span>
          {previewAction !== null ? (
            <span className="text-sm font-medium tabular-nums text-foreground">
              {previewAction === "compact" ? `→ ~${compactTargetDots}%` : "→ 0%"}
            </span>
          ) : (
            <span className="text-xs text-muted-foreground">
              {usage.estimated ? "context used, estimated" : "context used"}
            </span>
          )}
        </div>
        {details ? (
          <button
            type="button"
            className="-mr-1 flex cursor-pointer items-center gap-1 rounded-xs px-1 text-xs tabular-nums text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={detailsOpen ? "Hide details" : "Show details"}
            aria-expanded={detailsOpen}
            aria-controls={detailsId}
            onClick={() => setDetailsExpanded((value) => !value)}
          >
            {tokensLabel}
            <svg
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1"
              aria-hidden="true"
              data-icon-root=""
              className={cn(
                "size-3 transition-transform duration-200 ease-out motion-reduce:transition-none",
                detailsOpen && "rotate-180",
              )}
            >
              <path d="m4 6 4 4 4-4" />
            </svg>
          </button>
        ) : (
          <span className="text-xs tabular-nums text-muted-foreground">
            {tokensLabel}
          </span>
        )}
      </div>
      <div
        aria-hidden="true"
        className={cn(
          "mt-3.5 grid grid-flow-col grid-cols-[repeat(20,12px)] grid-rows-5 justify-between gap-y-[calc((100cqw-240px)/19)]",
          toneClass,
        )}
      >
        {Array.from({ length: DOT_COUNT }, (_, dot) => {
          const isFilled = dot < usedDots;
          const trimmedByPreview =
            previewAction !== null &&
            isFilled &&
            (previewAction === "fresh" || dot >= compactTargetDots);
          const keptByCompactPreview =
            previewAction === "compact" && isFilled && dot < compactTargetDots;
          const delayMs =
            previewAction !== null && isFilled
              ? Math.min(
                  220,
                  Math.max(
                    0,
                    Math.round(
                      (usedDots - 1 - dot) *
                        (previewAction === "fresh" ? 2.5 : 3.5),
                    ),
                  ),
                )
              : 0;
          // Used space is a dot; free space, and what a preview frees, is a pip.
          const isPip = isFilled
            ? trimmedByPreview
            : dot !== autoCompactDot || detailsOpen;
          return (
            <span
              key={dot}
              className={cn(
                "aspect-square rounded-full transition-[scale,background-color] duration-200 ease-out motion-reduce:transition-none",
                isPip ? "scale-25" : "scale-[0.6667]",
                !isFilled
                  ? isPip
                    ? "bg-foreground/30"
                    : "bg-transparent ring-[1.5px] ring-inset ring-foreground/45"
                  : detailsOpen
                    ? null
                    : trimmedByPreview
                      ? "bg-foreground/30"
                      : keptByCompactPreview
                        ? "bg-foreground/80"
                        : dot >= usedDots - lastTurnDots
                          ? "bg-foreground"
                          : toneClass
                            ? "bg-current"
                            : "bg-foreground/50",
              )}
              style={
                detailsOpen && isFilled
                  ? { backgroundColor: categoryColor(dot) }
                  : delayMs > 0
                    ? { transitionDelay: `${delayMs}ms` }
                    : undefined
              }
            />
          );
        })}
      </div>
      {details ? (
        <div className="-mx-2">
          <ContextWindowReveal id={detailsId} open={detailsOpen}>
            <ThreadContextWindowDetails
              details={details}
              capacity={usage.modelContextWindow}
            />
          </ContextWindowReveal>
        </div>
      ) : null}
      {detailsOpen ? null : (
        <div className="mt-3 flex items-center justify-between gap-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">
            {lastTurnDots > 0 ? (
              <>
                <span
                  aria-hidden="true"
                  className="size-1.5 rounded-full bg-foreground"
                />
                last turn
              </>
            ) : null}
          </span>
          <span className={cn("tabular-nums", toneClass)}>
            {turnsLeftLabel(usage)}
          </span>
        </div>
      )}
      {!detailsOpen && usage.compactions ? (
        <p className="mt-1.5 text-xs text-muted-foreground">
          Compacted {usage.compactions}{" "}
          {usage.compactions === 1 ? "time" : "times"}
        </p>
      ) : null}
      {detailsOpen ||
      autoCompactPercent === null ||
      autoCompactAtTokens === null ? null : (
        <Link
          to={getSettingsRoutePath("limits")}
          state={{
            settingsTarget: "Auto-compact",
            // The Auto-compact settings show this number next to "Harness default".
            autoCompactAt: {
              percent: autoCompactPercent,
              tokens: autoCompactAtTokens,
            },
          }}
          className="mt-2.5 flex items-center justify-between gap-2 rounded-lg bg-foreground/[0.06] px-2.5 py-2 text-xs transition-colors duration-200 ease-out hover:bg-foreground/10 focus-visible:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
        >
          <span className="flex items-center gap-1.5 text-foreground">
            <Icon
              name="Settings"
              className="size-3.5 text-muted-foreground"
              aria-hidden
            />
            <span>
              Auto-compacts at{" "}
              <span className="font-medium tabular-nums">
                {autoCompactPercent}% (
                {formatCompactTokenCount(autoCompactAtTokens)})
              </span>
            </span>
          </span>
          <span className="flex items-center gap-0.5 text-muted-foreground">
            Change
            <Icon name="ChevronRight" className="size-3" aria-hidden />
          </span>
        </Link>
      )}
      {note ? (
        <p className="mt-2 text-xs text-muted-foreground">{note}</p>
      ) : null}
      {codexWindow && !detailsOpen ? (
        <div className="mt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="whitespace-nowrap text-xs font-medium text-foreground">
              Codex window
            </span>
            <div
              role="radiogroup"
              aria-label="Codex context window"
              className="inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-foreground/[0.05] p-0.5"
            >
              {codexWindowOptions.map((option) => {
                const active = option.label === codexWindowLabel;
                return (
                  <button
                    key={option.label}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    disabled={codexWindow.disabled}
                    onClick={() => {
                      if (!active) codexWindow.onChange(option.raw);
                    }}
                    className={cn(
                      "h-7 cursor-pointer rounded-md px-2 text-xs tabular-nums transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default motion-reduce:transition-none",
                      active
                        ? "bg-foreground/[0.14] font-medium text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>
          <p className="mt-1.5 text-[11px] leading-snug text-muted-foreground">
            {codexWindow.hint}
            {codexWindow.value !== null &&
            codexWindow.value > CODEX_CONTEXT_WINDOW_DEFAULT ? (
              <span className="text-warning-text">
                {" "}
                API keys bill 2x above 272k.
              </span>
            ) : null}
          </p>
        </div>
      ) : null}
      {hasActions ? (
        <div
          onMouseLeave={() => setHoveredAction(null)}
          className="-mx-4 -mb-2 mt-3.5 space-y-0.5 border-t border-foreground/[0.08] px-2 pt-2"
        >
          {actions.onCompact ? (
            <ContextWindowAction
              icon="CircleArrowShrink"
              label="Compact"
              description={
                actions.working
                  ? "Queues behind this turn and summarizes older turns"
                  : "Summarizes older turns in this thread"
              }
              pendingLabel="Compacting…"
              pending={pending === "compact"}
              disabled={pending !== null}
              onClick={actions.onCompact}
              onPreviewChange={(active) =>
                setHoveredAction((current) =>
                  active ? "compact" : current === "compact" ? null : current,
                )
              }
            />
          ) : null}
          {actions.onFreshThread ? (
            <ContextWindowAction
              icon="MessageSquarePlus"
              label="Fresh thread"
              description={
                actions.working
                  ? "Waits for this turn to finish"
                  : "New thread with handoff; archives this one"
              }
              pendingLabel="Starting…"
              pending={pending === "fresh"}
              disabled={pending !== null || actions.working === true}
              onClick={actions.onFreshThread}
              onPreviewChange={(active) =>
                setHoveredAction((current) =>
                  active ? "fresh" : current === "fresh" ? null : current,
                )
              }
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function ThreadContextWindowIndicator({
  usage,
  note,
  actions,
  defaultOpen,
}: ThreadContextWindowIndicatorProps) {
  const {
    open: hoverOpen,
    triggerHoverProps,
    contentHoverProps,
    handleOpenChange,
  } = useHoverPopover({ openDelayMs: 150, closeDelayMs: 200 });
  const [pinned, setPinned] = useState(false);
  const open = defaultOpen || hoverOpen || pinned;

  const usedPercent = calculateContextWindowUsagePercent(usage);
  const strokeWidth = 2.7;
  const radius = 8 - strokeWidth / 2;
  const circumference = 2 * Math.PI * radius;
  const arcLength = (usedPercent / 100) * circumference;
  // Round caps add half a stroke at each end. Short arcs become a single dot.
  const capLength = Math.min(arcLength, strokeWidth);

  const toneClass =
    warningToneClass(usedPercent) ?? "text-muted-foreground/[0.91]";
  const compactions = usage.compactions ?? 0;

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) setPinned(false);
        handleOpenChange(nextOpen);
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          {...triggerHoverProps}
          onClick={(event) => {
            event.preventDefault();
            // A second click closes it, even while the pointer still hovers.
            if (!pinned) {
              setPinned(true);
              return;
            }
            setPinned(false);
            handleOpenChange(false);
          }}
          className={cn(
            "group -m-1 inline-flex h-8 min-w-8 cursor-pointer items-center justify-center gap-1 rounded-full border-4 border-transparent bg-clip-padding transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            compactions > 0 && "px-1",
          )}
          aria-label={`Context window ${usedPercent}% used${compactions > 0 ? `, compacted ${compactions} times` : ""}`}
        >
          <svg
            viewBox="0 0 16 16"
            fill="none"
            strokeWidth={strokeWidth}
            className={cn("size-4", toneClass)}
            aria-hidden="true"
          >
            <circle
              cx="8"
              cy="8"
              r={radius}
              className="stroke-muted-foreground/35"
            />
            {usedPercent > 0 && (
              <circle
                cx="8"
                cy="8"
                r={radius}
                stroke="currentColor"
                strokeLinecap="round"
                strokeDasharray={
                  usedPercent === 100
                    ? undefined
                    : `${arcLength - capLength} ${circumference}`
                }
                strokeDashoffset={-capLength / 2}
                transform="rotate(-90 8 8)"
              />
            )}
          </svg>
          {compactions > 0 ? (
            <span className="text-xs tabular-nums text-muted-foreground opacity-40 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 group-data-[state=open]:opacity-100 motion-reduce:transition-none">
              {compactions}
            </span>
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        {...contentHoverProps}
        mobileTitle={usage.estimated ? "Estimated context" : "Context window"}
        className="w-auto border-0 bg-transparent p-0 shadow-none max-md:p-0"
      >
        <ThreadContextWindowCard
          usage={usage}
          note={note}
          actions={actions}
          className="max-md:w-full max-md:rounded-none max-md:border-0 max-md:bg-transparent max-md:px-4 max-md:pt-2 max-md:pb-[max(1rem,env(safe-area-inset-bottom))] max-md:shadow-none"
        />
      </PopoverContent>
    </Popover>
  );
}
