import { moveProjectToTopOfSectionOrder } from "@cloudroom/client-core";
import {
  PERSONAL_PROJECT_ID,
  type SidebarChronologicalSort,
  type SidebarOrganizationMode,
} from "@cloudroom/domain";
import { atom } from "jotai";
import type { ReactNode } from "react";
import { createBooleanPreferenceAtom } from "@/lib/browser-storage";
import { createSyncedPreferenceAtom } from "@/lib/ui-preferences/synced-preference-atom";

export type {
  CollapsibleSidebarSectionId,
  SidebarSectionId,
} from "@cloudroom/client-core";
export type { SidebarChronologicalSort, SidebarOrganizationMode };

export interface SidebarProjectRevealRequest {
  id: number;
  projectId: string;
}

export type SidebarProjectRevealState =
  | { status: "idle" }
  | { status: "waiting-expand" }
  | { status: "skip"; id: number }
  | { status: "ready"; id: number; projectId: string };

const SYNCED_ATOMS = {
  collapsedProjects: createSyncedPreferenceAtom("sidebar.collapsedProjects"),
  collapsedThreads: createSyncedPreferenceAtom("sidebar.collapsedThreads"),
  collapseChildThreads: createSyncedPreferenceAtom(
    "sidebar.collapseChildThreads",
  ),
  showSubagentBar: createSyncedPreferenceAtom("appearance.showSubagentBar"),
  expandedThreads: createSyncedPreferenceAtom("sidebar.expandedThreads"),
  collapsedSections: createSyncedPreferenceAtom("sidebar.collapsedSections"),
  sectionOrder: createSyncedPreferenceAtom("sidebar.sectionOrder"),
  manualSectionOrder: createSyncedPreferenceAtom("sidebar.manualSectionOrder"),
  machineSectionOrder: createSyncedPreferenceAtom(
    "sidebar.machineSectionOrder",
  ),
  harnessSectionOrder: createSyncedPreferenceAtom(
    "sidebar.harnessSectionOrder",
  ),
  organizationMode: createSyncedPreferenceAtom("sidebar.organizationMode"),
  autoLiftActiveProjects: createSyncedPreferenceAtom(
    "sidebar.autoLiftActiveProjects",
  ),
  chronologicalSort: createSyncedPreferenceAtom("sidebar.chronologicalSort"),
  sortDirection: createSyncedPreferenceAtom("sidebar.sortDirection"),
  sectionSorts: createSyncedPreferenceAtom("sidebar.sectionSorts"),
  collapsedThreadSections: createSyncedPreferenceAtom(
    "sidebar.collapsedThreadSections",
  ),
  collapsedMachines: createSyncedPreferenceAtom("sidebar.collapsedMachines"),
  collapsedHarnesses: createSyncedPreferenceAtom("sidebar.collapsedHarnesses"),
} as const;

export const collapsedProjectIdsAtom = SYNCED_ATOMS.collapsedProjects;
export const collapsedThreadIdsAtom = SYNCED_ATOMS.collapsedThreads;
export const collapseChildThreadsAtom = SYNCED_ATOMS.collapseChildThreads;
export const showSubagentBarAtom = SYNCED_ATOMS.showSubagentBar;
export const expandedThreadIdsAtom = SYNCED_ATOMS.expandedThreads;
export const collapsedSidebarSectionIdsAtom = SYNCED_ATOMS.collapsedSections;
export const sidebarSectionOrderAtom = SYNCED_ATOMS.sectionOrder;
export const sidebarManualSectionOrderAtom = SYNCED_ATOMS.manualSectionOrder;
export const sidebarMachineSectionOrderAtom = SYNCED_ATOMS.machineSectionOrder;
export const sidebarHarnessSectionOrderAtom = SYNCED_ATOMS.harnessSectionOrder;
export const sidebarOrganizationModeAtom = SYNCED_ATOMS.organizationMode;
export const autoLiftActiveProjectsAtom = SYNCED_ATOMS.autoLiftActiveProjects;
export const sidebarChronologicalSortAtom = SYNCED_ATOMS.chronologicalSort;
export const sidebarSortDirectionAtom = SYNCED_ATOMS.sortDirection;
export const sidebarSectionSortsAtom = SYNCED_ATOMS.sectionSorts;
export const sidebarCollapsedThreadSectionsAtom =
  SYNCED_ATOMS.collapsedThreadSections;
export const sidebarCollapsedMachinesAtom = SYNCED_ATOMS.collapsedMachines;
export const sidebarCollapsedHarnessesAtom = SYNCED_ATOMS.collapsedHarnesses;

/** Draws a project's faded chats under its threads (GhostChats.tsx, loaded on demand). Always null for active users, so their list pays nothing. */
export const ghostRowsAtom = atom<{
  rows: (projectId: string | undefined) => ReactNode;
} | null>(null);

/** Device-local preference for showing the loop infinity mark on loop-created threads. */
export const showLoopMarkAtom = createBooleanPreferenceAtom(
  "room.sidebar.loopMark",
  true,
);

/** Device-local preference for showing the footer Archived link. */
export const showSidebarArchivedAtom = createBooleanPreferenceAtom(
  "room.sidebar.archived",
  true,
);

export const revealedSelectedThreadKeyAtom = atom<string | null>(null);

export const liftActiveProjectAtom = atom(
  null,
  (get, set, resolveProjectId: () => string | undefined) => {
    const autoLiftEnabled = get(autoLiftActiveProjectsAtom);
    const orgMode = get(sidebarOrganizationModeAtom);
    if (!autoLiftEnabled || orgMode !== "project") {
      return;
    }

    const projectId = resolveProjectId();
    if (!projectId || projectId === PERSONAL_PROJECT_ID) {
      return;
    }

    const existingOrder = get(sidebarSectionOrderAtom);
    const reordered = moveProjectToTopOfSectionOrder(existingOrder, projectId);
    if (reordered !== existingOrder) {
      set(sidebarSectionOrderAtom, reordered);
    }
  },
);

const revealRequestCounterAtom = atom(0);

export const sidebarProjectRevealRequestAtom =
  atom<SidebarProjectRevealRequest | null>(null);

export const requestSidebarProjectRevealAtom = atom(
  null,
  (get, set, projectId: string) => {
    const nextId = get(revealRequestCounterAtom) + 1;
    set(revealRequestCounterAtom, nextId);
    set(sidebarProjectRevealRequestAtom, { id: nextId, projectId });
  },
);

const REVEAL_IDLE: SidebarProjectRevealState = Object.freeze({
  status: "idle",
});

const REVEAL_WAITING_EXPAND: SidebarProjectRevealState = Object.freeze({
  status: "waiting-expand",
});

export const sidebarProjectRevealStateAtom = atom<SidebarProjectRevealState>(
  (get) => {
    const pending = get(sidebarProjectRevealRequestAtom);
    if (!pending) {
      return REVEAL_IDLE;
    }
    if (get(sidebarOrganizationModeAtom) !== "project") {
      return { status: "skip", id: pending.id };
    }
    const targetCollapsed =
      pending.projectId === PERSONAL_PROJECT_ID
        ? get(collapsedSidebarSectionIdsAtom).includes("threads")
        : get(collapsedProjectIdsAtom).includes(pending.projectId);
    if (targetCollapsed) {
      return REVEAL_WAITING_EXPAND;
    }
    return { status: "ready", id: pending.id, projectId: pending.projectId };
  },
);
