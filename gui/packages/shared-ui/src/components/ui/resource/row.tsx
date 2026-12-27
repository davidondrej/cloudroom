import type { ReactNode } from "react";
import { cn } from "../../../lib/utils";
import { Button } from "../button";
import { COARSE_POINTER_HOVER_REVEAL_VISIBLE_CLASS } from "../coarse-pointer-visibility";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../dropdown-menu";
import { EmptyStatePanel } from "../empty-state";
import { Icon, type IconName } from "../icon";
import { Skeleton } from "../skeleton";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../tooltip";

export function targetsResourceAction(target: EventTarget): boolean {
  return (
    typeof target === "object" &&
    target !== null &&
    "closest" in target &&
    typeof target.closest === "function" &&
    (target as Element).closest("a, button, [data-row-action]") !== null
  );
}

function isTargetWithinRow(
  row: HTMLElement,
  target: EventTarget | null,
): boolean {
  try {
    return target !== null && row.contains(target as Node);
  } catch {
    return false;
  }
}

export type ResourceOverflowMenuItem =
  | {
      kind?: "item";
      label: string;
      icon?: IconName;
      tone?: "default" | "destructive";
      disabled?: boolean;
      disabledReason?: string;
      onSelect: () => void;
    }
  | { kind: "separator" };

function ActionTooltip(props: {
  content: ReactNode;
  side?: "top" | "right" | "bottom" | "left";
  children: ReactNode;
}) {
  return (
    <TooltipProvider delayDuration={250}>
      <Tooltip>
        <TooltipTrigger asChild>{props.children}</TooltipTrigger>
        <TooltipContent side={props.side}>{props.content}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function ResourceOverflowMenu({
  label,
  disabled = false,
  items,
}: {
  label: string;
  disabled?: boolean;
  items: readonly ResourceOverflowMenuItem[];
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-7 p-0 text-muted-foreground hover:text-foreground"
          aria-label={label}
          disabled={disabled}
        >
          <Icon name="MoreHorizontal" className="size-4" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-max min-w-32 max-w-72"
        mobileTitle={label}
      >
        {items.map((item, index) => {
          if (item.kind === "separator") {
            return <DropdownMenuSeparator key={`separator-${index}`} />;
          }
          const isDisabled = Boolean(item.disabled);
          const softDisabled = isDisabled && item.disabledReason !== undefined;
          const entry = (
            <DropdownMenuItem
              key={softDisabled ? undefined : item.label}
              variant={item.tone === "destructive" ? "destructive" : "default"}
              disabled={isDisabled && !softDisabled}
              aria-disabled={isDisabled || undefined}
              className={cn(
                isDisabled && "text-muted-foreground",
                softDisabled && "cursor-not-allowed focus:bg-transparent",
              )}
              onSelect={(event) => {
                if (isDisabled) {
                  event.preventDefault();
                  return;
                }
                item.onSelect();
              }}
            >
              {item.icon ? (
                <Icon
                  name={item.icon}
                  className={cn("size-4 shrink-0", isDisabled && "opacity-50")}
                  aria-hidden
                />
              ) : null}
              <span className="min-w-0 truncate">{item.label}</span>
            </DropdownMenuItem>
          );
          return softDisabled ? (
            <ActionTooltip
              key={item.label}
              side="left"
              content={item.disabledReason}
            >
              {entry}
            </ActionTooltip>
          ) : (
            entry
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ResourceActionButton({
  label,
  tooltipLabel,
  icon,
  loading = false,
  disabled = false,
  disabledReason,
  className,
  onClick,
}: {
  label: string;
  tooltipLabel?: string;
  icon: IconName;
  loading?: boolean;
  disabled?: boolean;
  disabledReason?: ReactNode;
  className?: string;
  onClick: () => void;
}) {
  const softDisabled = disabled && disabledReason !== undefined;
  return (
    <ActionTooltip
      content={
        disabled && disabledReason ? disabledReason : (tooltipLabel ?? label)
      }
    >
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className={cn(
          "size-6 p-0 text-muted-foreground hover:text-foreground",
          softDisabled &&
            "cursor-not-allowed opacity-50 hover:bg-transparent hover:text-muted-foreground",
          className,
        )}
        aria-label={label}
        aria-busy={loading}
        aria-disabled={disabled || undefined}
        disabled={disabled && !softDisabled}
        onClick={(event) => {
          if (disabled) {
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          onClick();
        }}
      >
        <Icon
          name={loading ? "Loading" : icon}
          className={cn("size-4", loading && "animate-spin")}
          aria-hidden
        />
      </Button>
    </ActionTooltip>
  );
}

export function ResourceRow({
  leading,
  title,
  titleMeta,
  description,
  state,
  muted = false,
  persistentActions,
  trailingMeta,
  actions,
  trailingVisual,
  actionsVisibility = "hover",
  className,
  openLabel,
  onOpen,
}: {
  leading?: ReactNode;
  title: ReactNode;
  titleMeta?: ReactNode;
  description?: ReactNode;
  state?: ReactNode;
  muted?: boolean;
  persistentActions?: ReactNode;
  trailingMeta?: ReactNode;
  actions?: ReactNode;
  trailingVisual?: ReactNode;
  actionsVisibility?: "hover" | "always";
  className?: string;
  openLabel?: string;
  onOpen: () => void;
}) {
  const hasLeading = leading != null && leading !== false;
  return (
    <div
      data-resource-row
      className={cn(
        "group grid min-w-0 cursor-pointer items-center gap-3 bg-transparent py-3 text-left focus-visible:outline-none",
        hasLeading
          ? "grid-cols-[1.5rem_minmax(0,1fr)_auto]"
          : "grid-cols-[minmax(0,1fr)_auto]",
        muted && "opacity-60",
        className,
      )}
      onClick={(event) => {
        if (
          !isTargetWithinRow(event.currentTarget, event.target) ||
          targetsResourceAction(event.target)
        ) {
          return;
        }
        onOpen();
      }}
    >
      {hasLeading && (
        <span className="flex size-6 shrink-0 items-center justify-center">
          {leading}
        </span>
      )}
      <span className="min-w-0">
        <button
          type="button"
          aria-label={openLabel}
          onClick={onOpen}
          className="block w-full min-w-0 cursor-pointer rounded-sm text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="min-w-0 truncate text-sm font-medium text-foreground">
              {title}
            </span>
            {titleMeta ? (
              <span className="min-w-0 truncate text-xs font-normal text-muted-foreground">
                {titleMeta}
              </span>
            ) : null}
            {state}
          </span>
        </button>
        {description ? (
          <span className="mt-0.5 block truncate text-xs leading-snug text-muted-foreground">
            {description}
          </span>
        ) : null}
      </span>
      {trailingMeta || persistentActions || actions || trailingVisual ? (
        <span className="flex shrink-0 items-center gap-1">
          {trailingMeta ? (
            <span className="flex shrink-0 items-center">{trailingMeta}</span>
          ) : null}
          {actions ? (
            <span
              data-row-action
              className={cn(
                "flex shrink-0 cursor-default items-center gap-0.5 transition-opacity",
                actionsVisibility === "hover" &&
                  "opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100",
              )}
            >
              {actions}
            </span>
          ) : null}
          {persistentActions ? (
            <span
              data-row-action
              className="flex shrink-0 cursor-default items-center gap-0.5"
            >
              {persistentActions}
            </span>
          ) : null}
          {trailingVisual ? (
            <span className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md">
              {trailingVisual}
            </span>
          ) : null}
        </span>
      ) : null}
    </div>
  );
}

export function ResourceRowDetailChevron() {
  return (
    <Icon
      name="ChevronRight"
      className={cn(
        "size-3.5 text-subtle-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100",
        COARSE_POINTER_HOVER_REVEAL_VISIBLE_CLASS,
      )}
      aria-hidden
    />
  );
}

export function ResourceListPanel({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-resource-list-panel
      className={cn(
        "overflow-hidden rounded-lg border border-border bg-card px-4 py-1",
        className,
      )}
    >
      <div className="cursor-default divide-y divide-border">{children}</div>
    </div>
  );
}

export function ResourceListState({
  state,
  message,
  onRetry,
  loadingRows = 4,
  layout = "list",
  maxWidthClassName = "max-w-3xl",
}: {
  state: "loading" | "empty" | "error";
  message: string;
  onRetry?: () => void;
  loadingRows?: number;
  layout?: "list" | "detail";
  maxWidthClassName?: string;
}) {
  const content =
    state === "loading" ? (
      <ResourceListPanel>
        <span role="status" className="sr-only">
          {message}
        </span>
        <div aria-hidden="true">
          {Array.from({ length: loadingRows }, (_, index) => (
            <div
              key={index}
              className="grid grid-cols-[1.5rem_minmax(0,1fr)] items-center gap-3 py-3"
            >
              <Skeleton className="size-6 rounded-sm" />
              <div className="space-y-1.5">
                <Skeleton className="h-3.5 w-36" />
                <Skeleton className="h-3 w-56 max-w-full" />
              </div>
            </div>
          ))}
        </div>
      </ResourceListPanel>
    ) : (
      <EmptyStatePanel
        role={state === "error" ? "alert" : "status"}
        className="py-6"
      >
        <div className="flex flex-col items-center gap-2">
          <span>{message}</span>
          {state === "error" && onRetry ? (
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              Retry
            </Button>
          ) : null}
        </div>
      </EmptyStatePanel>
    );

  return layout === "detail" ? (
    <div
      data-resource-detail-state
      className={cn("mx-auto w-full", maxWidthClassName)}
    >
      {content}
    </div>
  ) : (
    content
  );
}
