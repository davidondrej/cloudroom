import {
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  BRANCH_PICKER_CONTENT_CLASS_NAME,
  BranchPickerRow,
  BranchPickerSearch,
  BranchPickerSectionHeader,
} from "@cloudroom/shared-ui/branch-picker-primitives";
import { Button } from "@cloudroom/shared-ui/button";
import { Icon } from "@cloudroom/shared-ui/icon";
import { LIST_HOVER_TRANSITION } from "@cloudroom/shared-ui/motion";
import { MenuHoverProvider } from "@cloudroom/shared-ui/menu-item-hover";
import {
  COARSE_POINTER_COMPACT_ICON_SIZE_CLASS,
  COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS,
} from "@cloudroom/shared-ui/coarse-pointer-sizing";
import { blurActiveKeyboardInputWithin } from "@cloudroom/shared-ui/overlay-trigger";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@cloudroom/shared-ui/popover";
import {
  OPTION_BASE_CLASS_NAME,
  OPTION_INTERACTIVE_CLASS_NAME,
  OPTION_MUTED_CLASS_NAME,
  OPTION_TRIGGER_CONTENT_CLASS_NAME,
} from "@cloudroom/shared-ui/option-display";
import { cn } from "@cloudroom/shared-ui/lib/utils";
import type { GitBranchRefClassification } from "@cloudroom/domain";
import { searchPickerOptions } from "./picker-search";
import { useResetPickerScroll } from "./useResetPickerScroll";

const EMPTY_BRANCH_OPTIONS: readonly string[] = [];
const BRANCH_FROM_PREFIX = "Branch from:";
const BRANCH_SEARCH_DEBOUNCE_MS = 120;

export interface MergeBaseBranchCandidateGroups {
  options: readonly string[];
  remoteOptions: readonly string[];
}

export function getMergeBaseBranchCandidateGroups({
  mergeBaseBranch,
  mergeBaseBranchRef,
  mergeBaseBranchOptions,
  remoteMergeBaseBranchOptions,
}: {
  mergeBaseBranch?: string;
  mergeBaseBranchRef?: GitBranchRefClassification | null;
  mergeBaseBranchOptions?: readonly string[];
  remoteMergeBaseBranchOptions?: readonly string[];
}): MergeBaseBranchCandidateGroups {
  const options = mergeBaseBranchOptions ?? [];
  const remoteOptions = remoteMergeBaseBranchOptions ?? [];
  if (
    !mergeBaseBranch ||
    options.includes(mergeBaseBranch) ||
    remoteOptions.includes(mergeBaseBranch)
  ) {
    return { options, remoteOptions };
  }
  const kind =
    mergeBaseBranchRef?.name === mergeBaseBranch
      ? mergeBaseBranchRef.kind
      : undefined;
  if (kind === "remote") {
    return { options, remoteOptions: [mergeBaseBranch, ...remoteOptions] };
  }
  if (kind === "missing") return { options, remoteOptions };
  return { options: [mergeBaseBranch, ...options], remoteOptions };
}

export function buildBranchPickerOptionGroups({
  options,
  remoteOptions,
}: {
  options: readonly string[];
  remoteOptions: readonly string[];
}): { local: string[]; remote: string[] } {
  const local = [...options];
  const localSet = new Set(local);
  return {
    local,
    remote: remoteOptions.filter((branch) => !localSet.has(branch)),
  };
}

export function orderBranchPickerOptions({
  options,
  selectedValue,
}: {
  options: readonly string[];
  selectedValue: string | null;
}): string[] {
  const unique = [...new Set(options.filter(Boolean))];
  const index = selectedValue ? unique.indexOf(selectedValue) : -1;
  if (index <= 0) return unique;
  return [
    selectedValue!,
    ...unique.slice(0, index),
    ...unique.slice(index + 1),
  ];
}

function BranchPickerText({
  label,
  emphasizePlainLabel = false,
  className,
  compactAffixesInPromptbox = false,
  wrap = false,
}: {
  label: string;
  emphasizePlainLabel?: boolean;
  className?: string;
  compactAffixesInPromptbox?: boolean;
  wrap?: boolean;
}) {
  const valueClassName = wrap
    ? "min-w-0 whitespace-normal break-words"
    : "min-w-0 truncate";
  const prefix = `${BRANCH_FROM_PREFIX} `;
  if (!label.startsWith(prefix)) {
    return (
      <span
        className={cn(
          valueClassName,
          emphasizePlainLabel && "font-medium text-foreground",
          className,
        )}
      >
        {label}
      </span>
    );
  }
  return (
    <span
      className={cn(
        "flex min-w-0 items-baseline gap-1",
        wrap && "flex-wrap",
        className,
      )}
    >
      <span
        {...(compactAffixesInPromptbox
          ? { "data-promptbox-hide-compact": "" }
          : undefined)}
        className="shrink-0 text-muted-foreground"
      >
        {BRANCH_FROM_PREFIX}
      </span>
      <span className={cn(valueClassName, "font-medium text-foreground")}>
        {label.slice(prefix.length)}
      </span>
    </span>
  );
}

export interface BranchPickerProps {
  value: string | null;
  options: readonly string[];
  remoteOptions?: readonly string[];
  loading?: boolean;
  disabled?: boolean;
  placeholder?: string;
  triggerLabel?: string;
  triggerTitle?: string;
  emphasizeTriggerValue?: boolean;
  menuKind?: "base";
  onChange: (branch: string) => void;
  onSearchQueryChange?: (query: string) => void;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  variant?: "default" | "minimal" | "option";
  muted?: boolean;
  defaultOpen?: boolean;
  modal?: boolean;
  popoverAlign?: "start" | "end";
}

export function BranchPicker({
  value,
  options,
  remoteOptions = EMPTY_BRANCH_OPTIONS,
  loading = false,
  disabled,
  placeholder,
  triggerLabel: triggerLabelOverride,
  triggerTitle,
  emphasizeTriggerValue = true,
  menuKind,
  onChange,
  onSearchQueryChange,
  onOpenChange,
  className,
  variant = "default",
  muted,
  defaultOpen = false,
  modal = true,
  popoverAlign = "start",
}: BranchPickerProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const optionsScrollRef = useResetPickerScroll<HTMLDivElement>(query);
  const inputRef = useRef<HTMLInputElement>(null);
  const onSearchQueryChangeRef = useRef(onSearchQueryChange);
  const lastEmittedQueryRef = useRef("");

  useLayoutEffect(() => {
    onSearchQueryChangeRef.current = onSearchQueryChange;
  }, [onSearchQueryChange]);

  const normalizedQuery = deferredQuery.trim().toLowerCase();
  const emitSearchQuery = (nextQuery: string) => {
    if (lastEmittedQueryRef.current === nextQuery) return;
    lastEmittedQueryRef.current = nextQuery;
    onSearchQueryChangeRef.current?.(nextQuery);
  };

  useEffect(() => {
    if (!open || normalizedQuery.length === 0) {
      if (lastEmittedQueryRef.current !== "") {
        lastEmittedQueryRef.current = "";
        onSearchQueryChangeRef.current?.("");
      }
      return;
    }
    const timeoutId = window.setTimeout(() => {
      if (lastEmittedQueryRef.current !== normalizedQuery) {
        lastEmittedQueryRef.current = normalizedQuery;
        onSearchQueryChangeRef.current?.(normalizedQuery);
      }
    }, BRANCH_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timeoutId);
  }, [normalizedQuery, open]);

  useEffect(
    () => () => {
      if (lastEmittedQueryRef.current !== "") {
        lastEmittedQueryRef.current = "";
        onSearchQueryChangeRef.current?.("");
      }
    },
    [],
  );

  const { local, remote } = buildBranchPickerOptionGroups({
    options,
    remoteOptions,
  });
  const filteredBranchOptions = orderBranchPickerOptions({
    options: searchPickerOptions({
      options: [...local, ...remote],
      query: deferredQuery,
      getLabel: (branch) => branch,
    }),
    selectedValue: normalizedQuery.length > 0 ? null : value,
  });
  const enterSelection =
    value !== null && filteredBranchOptions.includes(value)
      ? value
      : filteredBranchOptions[0];
  const isBaseMenu = menuKind === "base";
  const triggerLabel =
    triggerLabelOverride ??
    value ??
    (loading ? "Loading branches..." : (placeholder ?? "Select branch"));

  const updateOpen = (nextOpen: boolean) => {
    if (!nextOpen) {
      blurActiveKeyboardInputWithin(inputRef.current);
      setQuery("");
      emitSearchQuery("");
    }
    setOpen(nextOpen);
    onOpenChange?.(nextOpen);
  };
  const selectBranchAndClose = (branch: string) => {
    onChange(branch);
    updateOpen(false);
  };

  return (
    <Popover modal={modal} open={open} onOpenChange={updateOpen}>
      <PopoverTrigger asChild disabled={disabled}>
        <Button
          type="button"
          variant={variant === "default" ? "outline" : "ghost"}
          size="sm"
          disabled={disabled}
          aria-label="Branch"
          role="combobox"
          aria-expanded={open}
          className={cn(
            LIST_HOVER_TRANSITION,
            variant === "default" &&
              "h-8 w-full min-w-0 justify-between rounded-md border-border bg-background px-2.5 text-sm font-normal shadow-none hover:bg-state-hover",
            variant === "minimal" &&
              "-mx-1 h-5 w-auto min-w-0 justify-between gap-1 rounded-sm px-1 text-xs font-normal shadow-none hover:bg-state-hover data-[state=open]:bg-state-hover",
            variant === "minimal" &&
              muted &&
              "text-muted-foreground hover:text-foreground",
            variant === "option" &&
              cn(OPTION_BASE_CLASS_NAME, OPTION_INTERACTIVE_CLASS_NAME),
            variant === "option" && muted && OPTION_MUTED_CLASS_NAME,
            className,
          )}
        >
          <span
            className={
              variant === "option"
                ? OPTION_TRIGGER_CONTENT_CLASS_NAME
                : "flex min-w-0 items-center overflow-hidden"
            }
            title={triggerTitle ?? triggerLabel}
          >
            {variant === "option" ? (
              <Icon
                name="GitMerge"
                className={COARSE_POINTER_COMPACT_ICON_SIZE_SHRINK_CLASS}
              />
            ) : null}
            <BranchPickerText
              label={triggerLabel}
              emphasizePlainLabel={
                emphasizeTriggerValue &&
                triggerLabelOverride === undefined &&
                value !== null
              }
              className={
                variant === "option" ? "truncate" : "truncate text-left"
              }
              compactAffixesInPromptbox
            />
          </span>
          <Icon
            name="ChevronDown"
            className={cn(
              "shrink-0 text-muted-foreground",
              variant === "default" && "size-4",
              variant === "minimal" && "size-3",
              variant === "option" && COARSE_POINTER_COMPACT_ICON_SIZE_CLASS,
            )}
          />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align={popoverAlign}
        sideOffset={6}
        collisionPadding={16}
        mobileTitle={isBaseMenu ? BRANCH_FROM_PREFIX : "Branch"}
        autoFocusRef={inputRef}
        className={cn(BRANCH_PICKER_CONTENT_CLASS_NAME, "md:min-w-40")}
      >
        <MenuHoverProvider>
          <BranchPickerSearch
            inputRef={inputRef}
            query={query}
            enterSelection={enterSelection}
            onEnterSelection={selectBranchAndClose}
            onQueryChange={setQuery}
          />
          <div
            ref={optionsScrollRef}
            className="min-h-0 max-h-[60vh] overflow-y-auto overscroll-contain px-1 pb-1 pt-0 md:max-h-80"
            onWheel={(event) => event.stopPropagation()}
          >
            <BranchPickerSectionHeader
              label={isBaseMenu ? BRANCH_FROM_PREFIX : "Branches"}
            />
            {filteredBranchOptions.map((branch) => (
              <BranchPickerRow
                key={branch}
                icon="GitMerge"
                selected={branch === value}
                title={branch}
                onSelect={() => selectBranchAndClose(branch)}
              >
                <BranchPickerText label={branch} className="flex-1" wrap />
              </BranchPickerRow>
            ))}
            {filteredBranchOptions.length === 0 ? (
              <p className="px-2 py-3 text-center text-xs text-muted-foreground">
                {loading ? "Loading branches..." : "No branches found."}
              </p>
            ) : null}
          </div>
        </MenuHoverProvider>
      </PopoverContent>
    </Popover>
  );
}
