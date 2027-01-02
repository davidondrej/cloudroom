import { Icon } from "@cloudroom/shared-ui/icon";
import { COARSE_POINTER_TEXT_SM_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { LIST_HOVER_TRANSITION } from "@cloudroom/shared-ui/motion";
import type { ReactNode } from "react";
import { CONTEXT_SELECTION_SURFACE_CLASS } from "./context-selection";
import { TruncateMiddle } from "./truncate-middle";
import { TruncateStart } from "./truncate-start";

const TAB_PILL_AFFORDANCE_BUTTON_BASE_CLASS =
  "inline-flex size-4 shrink-0 items-center justify-center rounded-sm hover:bg-muted-foreground/15 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none max-md:pointer-coarse:size-5";
const TAB_PILL_AFFORDANCE_ICON_CLASS = "size-3.5 max-md:pointer-coarse:size-5";
const TAB_PILL_CLOSE_BUTTON_CLASS = `pointer-events-none absolute left-1.5 top-1/2 z-10 -translate-y-1/2 ${TAB_PILL_AFFORDANCE_BUTTON_BASE_CLASS} opacity-0 hover:opacity-100 group-hover/tab-pill:pointer-events-auto group-hover/tab-pill:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 disabled:opacity-30 max-md:pointer-coarse:pointer-events-auto max-md:pointer-coarse:opacity-100`;
const TAB_PILL_LARGE_COARSE_POINTER_CLOSE_BUTTON_CLASS =
  "max-md:pointer-coarse:min-h-9 max-md:pointer-coarse:min-w-9";
const TAB_PILL_LEADING_VISUAL_CLASS =
  "pointer-events-none absolute left-1.5 top-1/2 inline-flex size-4 -translate-y-1/2 items-center justify-center [&_[data-icon-root]]:size-3.5 max-md:pointer-coarse:size-5 max-md:pointer-coarse:[&_[data-icon-root]]:size-5";

interface TabPillCloseAction {
  onClose: () => void;
  closeLabel: string;
}

interface TabPillProps {
  label: string;
  ariaLabel?: string;
  ariaKeyshortcuts?: string;
  iconOnly?: boolean;
  leadingVisual?: ReactNode;
  secondaryLabel?: string | null;
  title: string;
  isActive: boolean;
  onSelect: () => void;
  /** Cuts a long name at its start, not in its middle. Next to similar files, its end is what tells it apart. */
  keepsEnd?: boolean;
  closeAction: TabPillCloseAction | null;
  enlargeCloseTargetOnCoarsePointer?: boolean;
}

export function TabPill({
  label,
  ariaLabel,
  ariaKeyshortcuts,
  iconOnly = false,
  leadingVisual,
  secondaryLabel = null,
  title,
  isActive,
  onSelect,
  keepsEnd = false,
  closeAction,
  enlargeCloseTargetOnCoarsePointer = false,
}: TabPillProps) {
  return (
    <div
      onAuxClick={(event) => {
        if (event.button !== 1 || closeAction === null) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        closeAction.onClose();
      }}
      title={iconOnly ? undefined : title}
      className={cn(
        `group/tab-pill relative flex h-7 min-w-0 items-center rounded-md ${LIST_HOVER_TRANSITION} max-md:pointer-coarse:h-9`,
        COARSE_POINTER_TEXT_SM_CLASS,
        isActive
          ? cn(CONTEXT_SELECTION_SURFACE_CLASS, "text-foreground")
          : "text-muted-foreground hover:bg-state-hover",
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-label={
          ariaLabel ?? (secondaryLabel ? `${label} ${secondaryLabel}` : label)
        }
        aria-keyshortcuts={ariaKeyshortcuts}
        aria-pressed={isActive}
        className={cn(
          "flex h-full min-w-0 items-center rounded-md focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
          iconOnly
            ? "w-7 max-md:pointer-coarse:w-8"
            : "flex-1 pl-7 pr-2 max-md:pointer-coarse:pl-8",
          !iconOnly &&
            closeAction !== null &&
            enlargeCloseTargetOnCoarsePointer
            ? "max-md:pointer-coarse:pl-10"
            : null,
        )}
      >
        {iconOnly ? (
          <span className="sr-only">{label}</span>
        ) : (
          <>
            {keepsEnd ? (
              <TruncateStart className="min-w-0">{label}</TruncateStart>
            ) : (
              <TruncateMiddle>{label}</TruncateMiddle>
            )}
            {secondaryLabel ? (
              <span className="ml-1 shrink-0 text-muted-foreground">
                {secondaryLabel}
              </span>
            ) : null}
          </>
        )}
      </button>
      {leadingVisual ? (
        <span
          className={cn(
            TAB_PILL_LEADING_VISUAL_CLASS,
            closeAction
              ? "group-hover/tab-pill:opacity-0 tab-pill-close-focus-visible:opacity-0 max-md:pointer-coarse:opacity-0"
              : null,
          )}
        >
          {leadingVisual}
        </span>
      ) : null}
      {closeAction ? (
        <TabCloseButton
          {...closeAction}
          className={
            enlargeCloseTargetOnCoarsePointer
              ? TAB_PILL_LARGE_COARSE_POINTER_CLOSE_BUTTON_CLASS
              : undefined
          }
        />
      ) : null}
    </div>
  );
}

/** An X at the left edge of a `group/tab-pill`. It shows under the mouse, in place of the icon. */
export function TabCloseButton({
  onClose,
  closeLabel,
  className,
}: TabPillCloseAction & { className?: string }) {
  return (
    <button
      type="button"
      onMouseDown={(event) => event.stopPropagation()}
      onTouchStart={(event) => event.stopPropagation()}
      onClick={onClose}
      aria-label={closeLabel}
      data-tab-pill-close
      className={cn(TAB_PILL_CLOSE_BUTTON_CLASS, className)}
    >
      <Icon name="X" className={TAB_PILL_AFFORDANCE_ICON_CLASS} />
    </button>
  );
}
