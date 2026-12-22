import type { ProjectResponse } from "@cloudroom/server-contract";
import { memo } from "react";
import {
  ProjectRow,
  type ProjectRowProps,
  type ProjectThreadListState,
} from "./ProjectRow";
import { useSidebarSortable } from "./sortableMotion";

export interface ProjectListRowModel {
  project: ProjectResponse;
  threadListState: ProjectThreadListState;
  isLocalPathInvalid: boolean;
}

interface SortableProjectRowProps extends ProjectRowProps {
  reorderDisabled: boolean;
  sortableId: string;
}

export const SortableProjectRow = memo(function SortableProjectRow(
  props: SortableProjectRowProps,
) {
  const { project, reorderDisabled, sortableId, ...rowProps } = props;
  const sortable = useSidebarSortable({
    id: sortableId,
    disabled: reorderDisabled,
  });

  return (
    <ProjectRow
      {...rowProps}
      project={project}
      projectDragBindings={sortable.dragBindings}
      projectRowRef={sortable.setNodeRef}
      projectRowStyle={sortable.style}
    />
  );
});
