import type { SidebarSectionId } from "@cloudroom/client-core";
import { Button } from "@cloudroom/shared-ui/button";
import { COARSE_POINTER_ICON_SIZE_CLASS } from "@cloudroom/shared-ui/coarse-pointer-sizing";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@cloudroom/shared-ui/dropdown-menu";
import { useIsCompactViewport } from "@cloudroom/shared-ui/hooks/use-compact-viewport";
import { Icon, type IconName } from "@cloudroom/shared-ui/icon";
import { useAtom, useSetAtom } from "jotai";
import { createContext, useContext, useState, type ReactNode } from "react";
import {
  sidebarOrganizationModeAtom,
  sidebarSectionSortsAtom,
  type SidebarOrganizationMode,
} from "../sidebarCollapsedAtoms";
import { SIDEBAR_CONTROL_BUTTON_CLASS } from "../sidebarRowClasses";
import {
  SidebarControlButton,
  SidebarRowControls,
} from "../SidebarRowControls";
import { useSidebarSectionSort } from "../sidebarSectionSort";

type SubmenuKind = "organize" | "sort";

interface HeaderActionsValue {
  onNewProject?: () => void;
  isCreatingProject?: boolean;
}

const HeaderActionsCtx = createContext<HeaderActionsValue>({});
export const SidebarHeaderActionsProvider = HeaderActionsCtx.Provider;

interface RadioChoiceDescriptor {
  key: string;
  label: string;
  checked: boolean;
  ariaLabel?: string;
  srSuffix?: string;
  indicatorIcon?: IconName;
  keepOpenOnSelect?: boolean;
  onChoose: () => void;
}

function RadioChoiceGroup({
  groupLabel,
  choices,
}: {
  groupLabel: string;
  choices: readonly RadioChoiceDescriptor[];
}) {
  return (
    <DropdownMenuGroup aria-label={groupLabel}>
      {choices.map((choice) => (
        <DropdownMenuItem
          key={choice.key}
          role="menuitemradio"
          aria-checked={choice.checked}
          aria-label={choice.ariaLabel}
          onSelect={(event) => {
            if (choice.keepOpenOnSelect) {
              event.preventDefault();
            }
            choice.onChoose();
          }}
        >
          {choice.label}
          {choice.srSuffix ? (
            <span className="sr-only">{choice.srSuffix}</span>
          ) : null}
          <span className="ml-auto inline-flex size-4 shrink-0 items-center justify-center">
            {choice.checked && choice.indicatorIcon ? (
              <Icon name={choice.indicatorIcon} className="size-4" />
            ) : null}
          </span>
        </DropdownMenuItem>
      ))}
    </DropdownMenuGroup>
  );
}

const MODE_LABELS: ReadonlyArray<readonly [SidebarOrganizationMode, string]> = [
  ["project", "By project"],
  ["machine", "By machine"],
  ["harness", "By harness"],
  ["chronological", "Custom"],
];

const SORT_FIELD_SPECS = [
  { id: "manual", label: "Drag order", natural: "ascending" as const },
  { id: "updated", label: "Updated at", natural: "descending" as const },
  { id: "created", label: "Created at", natural: "descending" as const },
  { id: "alpha", label: "Alphabetical", natural: "ascending" as const },
] as const;

function SubmenuBody({
  kind,
  sectionId,
}: {
  kind: SubmenuKind;
  sectionId: SidebarSectionId;
}) {
  const [orgMode, setOrgMode] = useAtom(sidebarOrganizationModeAtom);
  const updateSorts = useSetAtom(sidebarSectionSortsAtom);
  const activeSort = useSidebarSectionSort()(sectionId);

  if (kind === "organize") {
    const choices: RadioChoiceDescriptor[] = MODE_LABELS.map(
      ([mode, label]) => ({
        key: mode,
        label,
        checked: orgMode === mode,
        indicatorIcon: "Check",
        onChoose: () => setOrgMode(mode),
      }),
    );
    return <RadioChoiceGroup groupLabel="Organize" choices={choices} />;
  }

  // Only Pinned has a saved drag order.
  const applicableFields =
    sectionId === "pinned" ? SORT_FIELD_SPECS : SORT_FIELD_SPECS.slice(1);

  const sortChoices: RadioChoiceDescriptor[] = applicableFields.map((field) => {
    const isSelected = activeSort.sort === field.id;
    const reversible = isSelected && field.id !== "manual";
    const currentDir = isSelected ? activeSort.direction : field.natural;
    const nextDir = reversible
      ? currentDir === "ascending"
        ? "descending"
        : "ascending"
      : field.natural;

    const icon: IconName =
      field.id === "manual"
        ? "Check"
        : currentDir === "ascending"
          ? "ArrowUp"
          : "ArrowDown";

    return {
      key: field.id,
      label: field.label,
      checked: isSelected,
      ariaLabel: reversible
        ? `${field.label}, ${currentDir}. Sort ${nextDir}`
        : field.label,
      srSuffix: reversible ? `, ${currentDir}. Sort ${nextDir}` : undefined,
      indicatorIcon: icon,
      keepOpenOnSelect: true,
      onChoose: () =>
        updateSorts((prev) => ({
          ...prev,
          [sectionId]: { sort: field.id, direction: nextDir },
        })),
    };
  });

  return <RadioChoiceGroup groupLabel="Sort by" choices={sortChoices} />;
}

const SUBMENU_METADATA: Record<SubmenuKind, { label: string; icon: IconName }> =
  {
    organize: { label: "Organize", icon: "Layers" },
    sort: { label: "Sort by", icon: "Sort" },
  };

const SUBMENU_ORDER: readonly SubmenuKind[] = ["organize", "sort"];

export function SidebarHeaderControls({
  label,
  sectionId,
  onNewThread,
  showNewThread = true,
  children,
  open,
  onOpenChange,
}: {
  label: string;
  sectionId: SidebarSectionId;
  onNewThread?: () => void;
  showNewThread?: boolean;
  children?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const { onNewProject, isCreatingProject } = useContext(HeaderActionsCtx);
  const compact = useIsCompactViewport();
  const [drillPage, setDrillPage] = useState<SubmenuKind | null>(null);

  const toggleOpen = (next: boolean) => {
    if (!next) setDrillPage(null);
    onOpenChange?.(next);
  };

  const sheetTitle = drillPage
    ? SUBMENU_METADATA[drillPage].label
    : `${label} actions`;

  const renderRootMenuItems = () => (
    <>
      <DropdownMenuItem
        disabled={!onNewProject || isCreatingProject}
        onSelect={onNewProject}
      >
        <Icon name="FolderPlus" />
        New project
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      {SUBMENU_ORDER.map((kind) => {
        const meta = SUBMENU_METADATA[kind];
        if (compact) {
          return (
            <DropdownMenuItem
              key={kind}
              onSelect={(event) => {
                event.preventDefault();
                setDrillPage(kind);
              }}
            >
              <Icon name={meta.icon} />
              {meta.label}
              <Icon name="ChevronRight" className="ml-auto" />
            </DropdownMenuItem>
          );
        }
        return (
          <DropdownMenuSub key={kind}>
            <DropdownMenuSubTrigger>
              <Icon name={meta.icon} />
              {meta.label}
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent className="min-w-32">
                <SubmenuBody kind={kind} sectionId={sectionId} />
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>
        );
      })}
      {children ? (
        <>
          <DropdownMenuSeparator />
          {children}
        </>
      ) : null}
    </>
  );

  return (
    <SidebarRowControls
      primaryAction={
        showNewThread ? (
          <SidebarControlButton
            label={`New thread in ${label}`}
            icon="MessageSquarePlus"
            onClick={() => onNewThread?.()}
            disabled={!onNewThread}
          />
        ) : null
      }
    >
      <DropdownMenu open={open} onOpenChange={toggleOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`${label} actions`}
            className={SIDEBAR_CONTROL_BUTTON_CLASS}
          >
            <Icon
              name="MoreHorizontal"
              className={COARSE_POINTER_ICON_SIZE_CLASS}
            />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" mobileTitle={sheetTitle}>
          {compact && drillPage ? (
            <>
              <DropdownMenuItem
                onSelect={(event) => {
                  event.preventDefault();
                  setDrillPage(null);
                }}
              >
                <Icon name="ChevronLeft" />
                Back
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <SubmenuBody kind={drillPage} sectionId={sectionId} />
            </>
          ) : (
            renderRootMenuItems()
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarRowControls>
  );
}

export function SidebarSectionMenuItems({
  onRename,
  onRemove,
}: {
  onRename?: () => void;
  onRemove?: () => void;
}) {
  return (
    <>
      {onRename ? (
        <DropdownMenuItem onSelect={onRename}>
          <Icon name="Edit" />
          Rename
        </DropdownMenuItem>
      ) : null}
      {onRemove ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={onRemove}>
            <Icon name="Trash2" />
            Remove
          </DropdownMenuItem>
        </>
      ) : null}
    </>
  );
}
