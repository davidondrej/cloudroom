import type { CollapsedChildActivity } from "@cloudroom/client-core";
import { memo, type ReactNode } from "react";
import type { ConsumeDragClickSuppression } from "@/components/ui/use-drag-click-suppression";
import type { ThreadSplitIndicatorTarget } from "./paneContentSplitIndicator";
import type {
  CollapsibleSidebarSectionId,
  SidebarSectionId,
} from "./sidebarCollapsedAtoms";
import { useSidebarSortable } from "./sortableMotion";
import {
  TopLevelSidebarSection,
  type TopLevelSidebarSectionProps,
} from "./TopLevelSidebarSection";

export interface BuiltInSidebarSectionOptions {
  activity?: CollapsedChildActivity;
  actions?: ReactNode;
  actionsOpen?: boolean;
  collapsedThreads?: readonly ThreadSplitIndicatorTarget[];
  collapsedNavigation?: TopLevelSidebarSectionProps["collapsedNavigation"];
  content: ReactNode;
  isDropTargetActive?: boolean;
  label: string;
}

export type BuiltInSidebarSectionOptionsById = Record<
  CollapsibleSidebarSectionId,
  BuiltInSidebarSectionOptions
>;

interface SortableSectionProps extends TopLevelSidebarSectionProps {
  disabled: boolean;
  id: SidebarSectionId;
}

interface RenderBuiltInSectionInput {
  collapsedSectionIds: ReadonlySet<CollapsibleSidebarSectionId>;
  consumeClickSuppression?: ConsumeDragClickSuppression;
  disabled: boolean;
  onToggleCollapsed: (id: CollapsibleSidebarSectionId) => void;
  sectionId: SidebarSectionId;
  sections: BuiltInSidebarSectionOptionsById;
  showPinnedSection: boolean;
}

export const SortableSidebarSection = memo(function SortableSidebarSection(
  props: SortableSectionProps,
) {
  const { id, disabled, ...sectionProps } = props;
  const sortable = useSidebarSortable({ id, disabled });

  return (
    <TopLevelSidebarSection
      {...sectionProps}
      dragBindings={sortable.dragBindings}
      sectionRef={sortable.setNodeRef}
      sectionStyle={sortable.style}
    />
  );
});

function isCollapsibleBuiltInSection(
  sectionId: SidebarSectionId,
): sectionId is CollapsibleSidebarSectionId {
  return sectionId === "pinned" || sectionId === "threads";
}

export function renderBuiltInSidebarSection(
  input: RenderBuiltInSectionInput,
): ReactNode | undefined {
  const {
    collapsedSectionIds,
    consumeClickSuppression,
    disabled,
    onToggleCollapsed,
    sectionId,
    sections,
    showPinnedSection,
  } = input;

  if (!isCollapsibleBuiltInSection(sectionId)) {
    return undefined;
  }
  if (sectionId === "pinned" && !showPinnedSection) {
    return undefined;
  }

  const descriptor = sections[sectionId];
  const collapsed = collapsedSectionIds.has(sectionId);

  return (
    <SortableSidebarSection
      key={sectionId}
      id={sectionId}
      sectionId={sectionId}
      label={descriptor.label}
      disabled={disabled}
      actions={descriptor.actions}
      actionsOpen={descriptor.actionsOpen}
      collapsedActivity={descriptor.activity}
      collapsedThreads={descriptor.collapsedThreads}
      collapsedNavigation={descriptor.collapsedNavigation}
      actionsMobileAlways
      collapseControl={{
        isCollapsed: collapsed,
        onToggleCollapsed: () => onToggleCollapsed(sectionId),
      }}
      consumeClickSuppression={consumeClickSuppression}
      isDropTargetActive={descriptor.isDropTargetActive}
    >
      {descriptor.content}
    </SortableSidebarSection>
  );
}
