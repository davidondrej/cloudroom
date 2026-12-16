import type { ReactNode } from "react";
import { Button } from "@cloudroom/shared-ui/button";
import { COARSE_POINTER_ICON_SIZE_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { Icon } from "@cloudroom/shared-ui/icon";
import { cn } from "@cloudroom/shared-ui/lib/utils";

export const SETTINGS_DROPDOWN_TRIGGER_CLASS =
  "h-7 w-full justify-between border-border/60 bg-card px-2 text-xs sm:w-44";

export const SETTINGS_DROPDOWN_CONTENT_CLASS =
  "min-w-[var(--radix-dropdown-menu-trigger-width)]";

export interface SettingsDropdownOption<
  T extends string | null = string | null,
> {
  value: T;
  label: string;
  description?: string;
  leading?: ReactNode;
}

interface SettingsDropdownProps<T extends string | null> {
  label: string;
  options: readonly SettingsDropdownOption<T>[];
  selected: T | null | undefined;
  triggerLabel?: string;
  triggerLeading?: ReactNode;
  triggerClassName?: string;
  contentClassName?: string;
  mobileTitle?: string;
  disabled?: boolean;
  emptyMessage?: string | null;
  onSelect: (value: T) => void;
}

export function SettingsDropdown<T extends string | null>({
  label,
  options,
  selected,
  triggerLabel,
  triggerLeading,
  triggerClassName = SETTINGS_DROPDOWN_TRIGGER_CLASS,
  contentClassName = SETTINGS_DROPDOWN_CONTENT_CLASS,
  mobileTitle,
  disabled,
  emptyMessage,
  onSelect,
}: SettingsDropdownProps<T>) {
  const resolvedTriggerLabel =
    triggerLabel ??
    options.find((option) => option.value === selected)?.label ??
    "";

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className={triggerClassName}
          aria-label={label}
          {...(disabled !== undefined ? { disabled } : {})}
        >
          {triggerLeading !== undefined && triggerLeading !== null ? (
            <span className="flex min-w-0 items-center gap-2">
              {triggerLeading}
              <span className="min-w-0 truncate">{resolvedTriggerLabel}</span>
            </span>
          ) : (
            <span className="min-w-0 truncate">{resolvedTriggerLabel}</span>
          )}
          <Icon name="ChevronDown" className="size-3.5 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className={contentClassName}
        {...(mobileTitle !== undefined ? { mobileTitle } : {})}
      >
        {emptyMessage ? (
          <div
            role="note"
            className="px-2 py-[0.3125rem] text-xs leading-snug text-foreground"
          >
            {emptyMessage}
          </div>
        ) : (
          options.map((option) => (
            <DropdownMenuItem
              key={option.value ?? "none"}
              className={option.description ? "items-start" : undefined}
              onSelect={() => onSelect(option.value)}
            >
              {option.leading}
              {option.description ? (
                <span className="min-w-0">
                  <span className="block">{option.label}</span>
                  <span className="block text-2xs leading-snug text-subtle-foreground">
                    {option.description}
                  </span>
                </span>
              ) : (
                <span className="min-w-0 truncate">{option.label}</span>
              )}
              <Icon
                name="Check"
                className={cn(
                  "ml-auto",
                  selected !== option.value && "opacity-0",
                  COARSE_POINTER_ICON_SIZE_CLASS,
                )}
              />
            </DropdownMenuItem>
          ))
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
