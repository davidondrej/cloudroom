import type { ReactNode } from "react";
import type { SidebarOrganizationMode } from "../sidebarCollapsedAtoms";
import type { GroupedSidebarMode } from "./EntityBoard";

export type { GroupedSidebarMode, SidebarModeCommonProps } from "./EntityBoard";
export { GroupedModeSections } from "./GroupedModeView";
export { ProjectModeSections } from "./ProjectModeView";
export { SectionModeSections } from "./SectionModeView";

export interface ActiveSidebarModeSectionsProps {
  mode: SidebarOrganizationMode;
  renderChronological: () => ReactNode;
  renderGrouped: (mode: GroupedSidebarMode) => ReactNode;
  renderProject: () => ReactNode;
}

export function ActiveSidebarModeSections({
  mode,
  renderChronological,
  renderGrouped,
  renderProject,
}: ActiveSidebarModeSectionsProps) {
  if (mode === "chronological") return renderChronological();
  if (mode === "project") return renderProject();
  return renderGrouped(mode);
}
