import type { ReactNode } from "react";
import {
  PROMPT_STACK_CARD_ROW_HEIGHT,
  PromptStackCard,
  PromptStackCardChevron,
} from "@/components/promptbox/banner/PromptStackCard";
import {
  activityIconClass,
  activityRowClass,
  activityTextClass,
} from "@cloudroom/shared-ui/activity-row-styles";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import { Shine } from "@cloudroom/shared-ui/shine";

const HEADER_GROUP_CLASS = activityRowClass(
  "active",
  "flex w-full items-stretch rounded-none px-0 py-0",
);
const HEADER_BUTTON_CLASS =
  "flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-none bg-transparent px-3 py-1.5 text-xs text-foreground transition-colors hover:bg-background/80";
const DISMISS_BUTTON_CLASS =
  "flex min-h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-none border-l border-border/35 bg-transparent text-muted-foreground transition-colors hover:text-foreground disabled:cursor-wait disabled:text-muted-foreground/60";

interface CollapsibleActiveStackCardProps {
  cardAriaLabel: string;
  controlsAriaLabel: string;
  toggleId: string;
  bodyId: string;
  toggleAriaLabel: string;
  iconName: IconName;
  title: string;
  isExpanded: boolean;
  onToggle: () => void;
  /** An optional header button before Dismiss, such as Pause or Resume. */
  action?: {
    ariaLabel: string;
    iconName: IconName;
    isPending: boolean;
    onClick: () => void;
  } | null;
  dismiss: {
    ariaLabel: string;
    isPending: boolean;
    onDismiss: () => void;
  } | null;
  children: ReactNode;
}

export function CollapsibleActiveStackCard({
  cardAriaLabel,
  controlsAriaLabel,
  toggleId,
  bodyId,
  toggleAriaLabel,
  iconName,
  title,
  isExpanded,
  onToggle,
  action = null,
  dismiss,
  children,
}: CollapsibleActiveStackCardProps) {
  return (
    <PromptStackCard
      ariaLabel={cardAriaLabel}
      className="overflow-hidden"
      style={{ minHeight: PROMPT_STACK_CARD_ROW_HEIGHT }}
    >
      <div
        role="group"
        aria-label={controlsAriaLabel}
        className={HEADER_GROUP_CLASS}
      >
        <button
          type="button"
          id={toggleId}
          aria-expanded={isExpanded}
          aria-controls={bodyId}
          aria-label={toggleAriaLabel}
          onClick={onToggle}
          className={HEADER_BUTTON_CLASS}
        >
          <Shine active>
            <Icon
              name={iconName}
              className={activityIconClass("active", "size-3.5 shrink-0")}
              aria-hidden="true"
            />
          </Shine>
          <span
            className={activityTextClass(
              "active",
              "min-w-0 flex-1 truncate text-left",
            )}
          >
            <Shine active>{title}</Shine>
          </span>
          <Shine active>
            <PromptStackCardChevron
              isExpanded={isExpanded}
              className={activityIconClass("active")}
            />
          </Shine>
        </button>
        {action ? (
          <button
            type="button"
            aria-label={action.ariaLabel}
            onClick={action.onClick}
            disabled={action.isPending}
            className={DISMISS_BUTTON_CLASS}
          >
            <Icon
              name={action.isPending ? "Loading" : action.iconName}
              className={cn("size-3.5", action.isPending && "animate-spin")}
              aria-hidden="true"
            />
          </button>
        ) : null}
        {dismiss ? (
          <button
            type="button"
            aria-label={dismiss.ariaLabel}
            onClick={dismiss.onDismiss}
            disabled={dismiss.isPending}
            className={DISMISS_BUTTON_CLASS}
          >
            <Icon
              name={dismiss.isPending ? "Loading" : "X"}
              className={cn("size-3.5", dismiss.isPending && "animate-spin")}
              aria-hidden="true"
            />
          </button>
        ) : null}
      </div>
      <section
        id={bodyId}
        role="region"
        aria-labelledby={toggleId}
        aria-hidden={!isExpanded}
        className={cn(
          "grid overflow-hidden transition-[grid-template-rows,opacity,border-color] duration-200 ease-out",
          isExpanded
            ? "grid-rows-[1fr] border-t border-border opacity-100"
            : "pointer-events-none grid-rows-[0fr] opacity-0",
        )}
      >
        <div className="overflow-hidden bg-popover">{children}</div>
      </section>
    </PromptStackCard>
  );
}
