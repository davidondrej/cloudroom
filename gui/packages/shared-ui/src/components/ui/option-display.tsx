import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

export const OPTION_BASE_CLASS_NAME =
  "h-8 w-fit max-w-full min-w-0 items-center justify-start gap-1 px-1 text-xs leading-tight";
export const OPTION_INTERACTIVE_CLASS_NAME =
  "border-none bg-transparent shadow-none";
export const OPTION_CONTENT_CLASS_NAME = "flex min-w-0 items-center gap-1.5";
export const OPTION_TRIGGER_CONTENT_CLASS_NAME = "contents";
export const OPTION_MENU_CONTENT_CLASS_NAME =
  "max-h-[min(var(--radix-dropdown-menu-content-available-height),calc(100dvh-0.5rem))] w-max min-w-0 max-w-96 overflow-auto overflow-x-hidden overscroll-contain";
export const OPTION_MUTED_CLASS_NAME =
  "text-muted-foreground hover:text-muted-foreground";
/** Desktop menu of the Project, Environment, and Branch pickers: gray lines, not the theme's accent-tinted border, and a slightly lifted surface in dark mode. */
export const PICKER_SURFACE_CLASS_NAME =
  "[--picker-surface:var(--popover)] dark:[--picker-surface:color-mix(in_oklch,var(--ink)_4%,var(--canvas))] md:rounded-xl md:border-muted md:bg-[var(--picker-surface)] md:shadow-xl";
/** The check on the chosen row of those menus. */
export const PICKER_CHECK_CLASS_NAME =
  "md:size-3.5! md:text-primary-text md:[&_*]:stroke-2";

export interface OptionDisplayProps {
  label: string;
  value: ReactNode;
  leading?: ReactNode;
  compactValue?: ReactNode;
  className?: string;
  tooltip?: ReactNode;
}

export function OptionDisplay({
  label,
  value,
  leading,
  compactValue,
  className,
  tooltip,
}: OptionDisplayProps) {
  const defaultTitle =
    typeof value === "string" ? `${label}: ${value}` : undefined;

  const display = (
    <div
      data-option-display=""
      title={tooltip ? undefined : defaultTitle}
      tabIndex={tooltip ? 0 : undefined}
      className={cn(
        "inline-flex",
        OPTION_BASE_CLASS_NAME,
        tooltip &&
          "rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        OPTION_MUTED_CLASS_NAME,
        className,
      )}
    >
      <span className={OPTION_CONTENT_CLASS_NAME}>
        {leading}
        <span className="sr-only">{label}: </span>
        <span className="min-w-0 truncate" data-promptbox-full-label="">
          {value}
        </span>
        {compactValue ? (
          <span className="min-w-0 truncate" data-promptbox-compact-label="">
            {compactValue}
          </span>
        ) : null}
      </span>
    </div>
  );

  if (!tooltip) {
    return display;
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>{display}</TooltipTrigger>
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  );
}
