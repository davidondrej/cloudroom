import { Fragment, useState, type ReactNode } from "react";
import { cn } from "../../../lib/utils";
import { Button } from "../button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../dropdown-menu";
import { Icon, type IconName } from "../icon";
import { Input } from "../input";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "../tooltip";

const MENU_LABEL_CLASS = "text-xs font-normal text-subtle-foreground";

export interface ResourceOption {
  id: string;
  label: string;
  leading?: ReactNode;
  description?: string;
  disabled?: boolean;
  omitDirection?: boolean;
}

export interface ResourceFilterGroup {
  id: string;
  label: string;
  options: readonly ResourceOption[];
  selectedValues: readonly string[];
  onChange: (values: string[]) => void;
}

export interface ResourceCreateTemplate {
  label: string;
  description: string;
  prompt: string;
  icon?: IconName;
}

export interface ResourceCreateMenuAction {
  label: string;
  icon: IconName;
  onSelect: () => void;
}

export interface ResourceCreateTemplateGroup {
  label: string;
  templates: readonly ResourceCreateTemplate[];
}

export function ResourceToolbar({
  searchValue,
  searchPlaceholder,
  searchLabel,
  onSearchChange,
  onSearchBlur,
  leading,
  controls,
  action,
}: {
  searchValue: string;
  searchPlaceholder: string;
  searchLabel?: string;
  onSearchChange: (value: string) => void;
  onSearchBlur?: () => void;
  leading?: ReactNode;
  controls?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {leading ? (
        <div className="flex shrink-0 items-center">{leading}</div>
      ) : null}
      <div className="relative w-full min-w-0 sm:w-auto sm:flex-1">
        <Icon
          name="Search"
          className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground"
          aria-hidden
        />
        <Input
          value={searchValue}
          onChange={(event) => onSearchChange(event.target.value)}
          onBlur={onSearchBlur}
          placeholder={searchPlaceholder}
          aria-label={searchLabel ?? searchPlaceholder}
          className="h-8 pl-8"
        />
      </div>
      {controls ? (
        <div className="flex shrink-0 items-center gap-1.5">{controls}</div>
      ) : null}
      {action ? (
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {action}
        </div>
      ) : null}
    </div>
  );
}

export function ResourceTabDescription({ children }: { children: ReactNode }) {
  return <p className="text-sm leading-5 text-muted-foreground">{children}</p>;
}

function OptionLabel({
  option,
  compact = false,
}: {
  option: ResourceOption;
  compact?: boolean;
}) {
  return (
    <span
      className={cn("flex min-w-0 items-center gap-2", compact && "md:gap-1.5")}
    >
      {option.leading ? (
        <span
          className="flex size-4 shrink-0 items-center justify-center"
          aria-hidden="true"
        >
          {option.leading}
        </span>
      ) : null}
      <span className="flex min-w-0 flex-col">
        <span
          className="truncate text-xs"
          title={compact ? option.label : undefined}
        >
          {option.label}
        </span>
        {option.description ? (
          <span className="truncate text-2xs text-subtle-foreground">
            {option.description}
          </span>
        ) : null}
      </span>
    </span>
  );
}

function IconMenuShell(props: {
  icon: IconName;
  label: string;
  tooltip?: ReactNode;
  mobileTitle: string;
  active?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  quiet?: boolean;
  contentClassName?: string;
  children: ReactNode;
}) {
  return (
    <DropdownMenu onOpenChange={props.onOpenChange}>
      <TooltipProvider delayDuration={250}>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={props.label}
                className={cn(
                  "size-8 shrink-0 rounded-md p-0 text-muted-foreground",
                  props.quiet
                    ? "border-0 bg-transparent hover:text-foreground"
                    : "border border-input bg-background",
                  (props.open || props.active) &&
                    "bg-state-active text-foreground hover:bg-state-active",
                )}
              >
                <Icon name={props.icon} className="size-4" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {props.tooltip ?? props.label}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <DropdownMenuContent
        align="end"
        mobileTitle={props.mobileTitle}
        className={props.contentClassName}
      >
        {props.children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function CheckboxSection(props: {
  label: string;
  options: readonly ResourceOption[];
  selected: ReadonlySet<string>;
  getSelectedValues: () => readonly string[];
  compact: boolean;
  onToggle: (values: string[]) => void;
}) {
  return (
    <>
      <DropdownMenuLabel
        className={cn(MENU_LABEL_CLASS, props.compact && "md:px-1.5 md:py-1")}
      >
        {props.label}
      </DropdownMenuLabel>
      {props.options.map((option) => (
        <DropdownMenuCheckboxItem
          key={option.id}
          checked={props.selected.has(option.id)}
          disabled={option.disabled}
          className={cn(props.compact && "md:py-1 md:pl-1.5 md:pr-7")}
          onSelect={(event) => event.preventDefault()}
          onCheckedChange={(checked) => {
            if (option.disabled) return;
            const next = new Set(props.getSelectedValues());
            if (checked === true) next.add(option.id);
            else next.delete(option.id);
            props.onToggle([...next]);
          }}
        >
          <OptionLabel option={option} compact={props.compact} />
        </DropdownMenuCheckboxItem>
      ))}
    </>
  );
}

export function ResourceMultiSelectMenu({
  label,
  icon,
  selectedValues,
  options,
  onChange,
  compact = false,
}: {
  label: string;
  icon: IconName;
  selectedValues: readonly string[];
  options: readonly ResourceOption[];
  onChange: (values: string[]) => void;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const selected = new Set(selectedValues);
  const count = options.filter((opt) => selected.has(opt.id)).length;
  const summary = count === 0 ? "All" : `${count} selected`;

  return (
    <IconMenuShell
      icon={icon}
      label={count === 0 ? label : `${label}: ${count} selected`}
      tooltip={`${label}: ${summary}`}
      mobileTitle={label}
      active={count > 0}
      open={open}
      onOpenChange={setOpen}
      contentClassName={compact ? "w-max max-w-64 md:p-0.5" : "min-w-44"}
    >
      <CheckboxSection
        label={label}
        options={options}
        selected={selected}
        getSelectedValues={() => selectedValues}
        compact={compact}
        onToggle={(values) => onChange(values)}
      />
    </IconMenuShell>
  );
}

export function ResourceFilterMenu({
  groups,
  compact = false,
  quiet = false,
}: {
  groups: readonly ResourceFilterGroup[];
  compact?: boolean;
  quiet?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const sections = groups
    .filter((group) => group.options.length > 0)
    .map((group) => {
      const selected = new Set(group.selectedValues);
      const activeLabels = group.options
        .filter((opt) => selected.has(opt.id))
        .map((opt) => opt.label);
      return { group, selected, activeLabels };
    });

  const summary = sections
    .filter((s) => s.activeLabels.length > 0)
    .map((s) => `${s.group.label}: ${s.activeLabels.join(", ")}`)
    .join("; ");
  const hasActive = summary.length > 0;

  return (
    <IconMenuShell
      icon="SlidersHorizontal"
      label={hasActive ? `Filters: ${summary}` : "Filters"}
      tooltip={hasActive ? summary : "Filters: All"}
      mobileTitle="Filters"
      active={hasActive}
      open={open}
      onOpenChange={setOpen}
      quiet={quiet}
      contentClassName={compact ? "w-max max-w-64 md:p-0.5" : "min-w-44"}
    >
      {sections.map(({ group, selected }, idx) => (
        <Fragment key={group.id}>
          {idx > 0 && <DropdownMenuSeparator />}
          <DropdownMenuGroup aria-label={group.label}>
            <CheckboxSection
              label={group.label}
              options={group.options}
              selected={selected}
              getSelectedValues={() => group.selectedValues}
              compact={compact}
              onToggle={(values) => group.onChange(values)}
            />
          </DropdownMenuGroup>
        </Fragment>
      ))}
    </IconMenuShell>
  );
}

export function ResourceSortMenu({
  value,
  direction,
  options,
  onChange,
  onClear,
  placeholderLabel = "Sort",
  compact = false,
  quiet = false,
}: {
  value: string | null;
  direction: "asc" | "desc";
  options: readonly ResourceOption[];
  onChange: (value: string) => void;
  onClear?: () => void;
  placeholderLabel?: string;
  compact?: boolean;
  quiet?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const activeOption = options.find((opt) => opt.id === value);
  const sortLabel =
    activeOption === undefined
      ? `Sort: ${placeholderLabel}`
      : activeOption.omitDirection === true
        ? `Sort: ${activeOption.label}`
        : `Sort: ${activeOption.label}, ${direction === "asc" ? "ascending" : "descending"}`;
  const rowClass = cn(
    "flex items-center justify-between gap-3",
    compact && "md:gap-2 md:px-1.5 md:py-1",
  );

  return (
    <IconMenuShell
      icon="ArrowUpDown"
      label={sortLabel}
      mobileTitle="Sort"
      active={onClear !== undefined && value !== null}
      open={open}
      onOpenChange={setOpen}
      quiet={quiet}
      contentClassName={cn("min-w-40", compact && "md:p-0.5")}
    >
      <DropdownMenuLabel
        className={cn(MENU_LABEL_CLASS, compact && "md:px-1.5 md:py-1")}
      >
        Sort by
      </DropdownMenuLabel>
      {onClear && (
        <DropdownMenuItem
          role="menuitemradio"
          aria-checked={value === null}
          className={rowClass}
          onSelect={(event) => {
            event.preventDefault();
            onClear();
          }}
        >
          {placeholderLabel}
          <Icon
            name="Check"
            aria-hidden
            className={cn(
              "size-4 text-subtle-foreground",
              value === null ? "opacity-100" : "opacity-0",
            )}
          />
        </DropdownMenuItem>
      )}
      {options.map((option) => {
        const isSelected = option.id === value;
        return (
          <DropdownMenuItem
            key={option.id}
            disabled={option.disabled}
            role="menuitemradio"
            aria-checked={isSelected}
            className={rowClass}
            onSelect={(event) => {
              event.preventDefault();
              if (!option.disabled) onChange(option.id);
            }}
          >
            <OptionLabel option={option} compact={compact} />
            <Icon
              name={direction === "asc" ? "ArrowUp" : "ArrowDown"}
              aria-hidden
              className={cn(
                "size-4 text-subtle-foreground",
                option.omitDirection === true
                  ? "hidden"
                  : isSelected
                    ? "opacity-100"
                    : "opacity-0",
              )}
            />
          </DropdownMenuItem>
        );
      })}
    </IconMenuShell>
  );
}

export function ResourceCreateButton({
  label,
  templates,
  templateGroups,
  menuActions = [],
  onCreate,
}: {
  label: string;
  templates: readonly ResourceCreateTemplate[];
  templateGroups?: readonly ResourceCreateTemplateGroup[];
  menuActions?: readonly ResourceCreateMenuAction[];
  onCreate: (prompt?: string) => void;
}) {
  const groups = templateGroups ?? [{ label: "Examples", templates }];

  return (
    <div className="flex shrink-0 items-stretch">
      <Button
        type="button"
        size="sm"
        className="rounded-r-none"
        onClick={() => onCreate()}
      >
        <Icon name="MessageCirclePlus" className="size-4" aria-hidden />
        {label}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            size="sm"
            aria-label={`${label} options`}
            className="rounded-l-none px-1.5"
          >
            <Icon name="ChevronDown" className="size-4" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="min-w-40 w-max"
          mobileTitle="Examples"
        >
          {menuActions.map((action) => (
            <DropdownMenuItem key={action.label} onSelect={action.onSelect}>
              <Icon name={action.icon} className="size-4" aria-hidden />
              {action.label}
            </DropdownMenuItem>
          ))}
          {groups.map((group, index) => (
            <Fragment key={group.label}>
              {(index > 0 || menuActions.length > 0) && (
                <DropdownMenuSeparator />
              )}
              <DropdownMenuLabel className={MENU_LABEL_CLASS}>
                {group.label}
              </DropdownMenuLabel>
              {group.templates.map((template) => (
                <DropdownMenuItem
                  key={template.label}
                  className="py-2"
                  onSelect={() => onCreate(template.prompt)}
                >
                  {template.icon ? (
                    <Icon
                      name={template.icon}
                      className="size-4 shrink-0 text-muted-foreground"
                      aria-hidden
                    />
                  ) : null}
                  <span className="min-w-0 truncate text-sm text-foreground">
                    {template.label}
                  </span>
                  <span className="sr-only">: {template.description}</span>
                </DropdownMenuItem>
              ))}
            </Fragment>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
