import { useEffect, useRef } from "react";
import { useAtom, useAtomValue, useSetAtom, useStore } from "jotai";
import { PERSONAL_PROJECT_ID, type ThreadListEntry } from "@cloudroom/domain";
import { resolveSidebarProjectId } from "@cloudroom/client-core";
import { haveSameOrder } from "@/lib/settings/user-order";
import {
  collapsedProjectIdsAtom,
  collapsedSidebarSectionIdsAtom,
  revealedSelectedThreadKeyAtom,
  sidebarChronologicalSortAtom,
  sidebarCollapsedHarnessesAtom,
  sidebarCollapsedMachinesAtom,
  sidebarCollapsedThreadSectionsAtom,
  sidebarProjectRevealRequestAtom,
  type CollapsibleSidebarSectionId,
  type SidebarOrganizationMode,
} from "../sidebarCollapsedAtoms";
import {
  getSelectedThreadSidebarExpansion,
  stripIdFromList,
} from "./comparators";

function collectAncestorThreadIds(
  startThread: ThreadListEntry,
  threadById: ReadonlyMap<string, ThreadListEntry>,
): string[] {
  const ancestorIds: string[] = [];
  let cursor: ThreadListEntry | undefined = startThread;
  let guard = threadById.size;

  while (cursor && guard > 0) {
    const parentId = cursor.parentThreadId;
    if (parentId === null) {
      break;
    }
    const parent = threadById.get(parentId);
    if (!parent) {
      break;
    }
    ancestorIds.push(parent.id);
    cursor = parent;
    guard -= 1;
  }

  return ancestorIds;
}

export function useNormalizeLegacyPreferences(
  rawCollapsedSections: readonly CollapsibleSidebarSectionId[],
  sanitizedCollapsedSections: readonly CollapsibleSidebarSectionId[],
  setCollapsedSections: (next: CollapsibleSidebarSectionId[]) => void,
): void {
  const [sortMode, setSortMode] = useAtom(sidebarChronologicalSortAtom);

  useEffect(() => {
    if (!haveSameOrder(rawCollapsedSections, sanitizedCollapsedSections)) {
      setCollapsedSections([...sanitizedCollapsedSections]);
    }
  }, [rawCollapsedSections, sanitizedCollapsedSections, setCollapsedSections]);

  useEffect(() => {
    if (sortMode === "none") {
      setSortMode("updated");
    }
  }, [setSortMode, sortMode]);
}

interface RevealSelectedThreadOptions {
  selectedThreadId: string | undefined;
  organizationMode: SidebarOrganizationMode;
  uiPreferencesReady: boolean;
  isPlaceholderNavigation: boolean;
  threadById: ReadonlyMap<string, ThreadListEntry>;
  effectivePinnedThreadIds: ReadonlySet<string>;
  expandThreads: (ids: string[]) => void;
}

export function useRevealSelectedThreadEffect({
  selectedThreadId,
  organizationMode,
  uiPreferencesReady,
  isPlaceholderNavigation,
  threadById,
  effectivePinnedThreadIds,
  expandThreads,
}: RevealSelectedThreadOptions): void {
  const store = useStore();
  const setCollapsedProjects = useSetAtom(collapsedProjectIdsAtom);
  const setCollapsedMachines = useSetAtom(sidebarCollapsedMachinesAtom);
  const setCollapsedHarnesses = useSetAtom(sidebarCollapsedHarnessesAtom);
  const setCollapsedThreadSections = useSetAtom(
    sidebarCollapsedThreadSectionsAtom,
  );
  const setCollapsedSidebarSections = useSetAtom(
    collapsedSidebarSectionIdsAtom,
  );

  useEffect(() => {
    if (!selectedThreadId || !uiPreferencesReady || isPlaceholderNavigation) {
      return;
    }

    const revealKey = `${organizationMode}:${selectedThreadId}`;
    if (store.get(revealedSelectedThreadKeyAtom) === revealKey) {
      return;
    }

    const selectedThread = threadById.get(selectedThreadId);
    if (!selectedThread || selectedThread.visibility === "hidden") {
      return;
    }

    store.set(revealedSelectedThreadKeyAtom, revealKey);
    const ancestorIds = collectAncestorThreadIds(selectedThread, threadById);
    expandThreads(ancestorIds);
    const rootThread =
      ancestorIds.length > 0
        ? (threadById.get(ancestorIds[ancestorIds.length - 1]!) ??
          selectedThread)
        : selectedThread;

    const target = getSelectedThreadSidebarExpansion({
      organizationMode,
      isPinned: effectivePinnedThreadIds.has(selectedThreadId),
      selectedThread,
      sidebarProjectId: resolveSidebarProjectId(selectedThread, threadById),
      sidebarSectionId: rootThread.sectionId,
    });

    if (target.machineKey) {
      const id = target.machineKey;
      setCollapsedMachines((prev) => stripIdFromList(prev, id));
    }
    if (target.harnessKey) {
      const id = target.harnessKey;
      setCollapsedHarnesses((prev) => stripIdFromList(prev, id));
    }
    if (target.sectionKey) {
      const id = target.sectionKey;
      setCollapsedThreadSections((prev) => stripIdFromList(prev, id));
    }
    if (target.projectId) {
      const id = target.projectId;
      setCollapsedProjects((prev) => stripIdFromList(prev, id));
    }
    if (target.sidebarSectionId) {
      const id = target.sidebarSectionId;
      setCollapsedSidebarSections((prev) => stripIdFromList(prev, id));
    }
  }, [
    effectivePinnedThreadIds,
    expandThreads,
    isPlaceholderNavigation,
    organizationMode,
    selectedThreadId,
    setCollapsedHarnesses,
    setCollapsedMachines,
    setCollapsedProjects,
    setCollapsedSidebarSections,
    setCollapsedThreadSections,
    store,
    threadById,
    uiPreferencesReady,
  ]);
}

interface RevealRequestedProjectOptions {
  organizationMode: SidebarOrganizationMode;
  uiPreferencesReady: boolean;
  isPlaceholderNavigation: boolean;
}

export function useRevealRequestedProjectEffect({
  organizationMode,
  uiPreferencesReady,
  isPlaceholderNavigation,
}: RevealRequestedProjectOptions): void {
  const request = useAtomValue(sidebarProjectRevealRequestAtom);
  const setCollapsedProjects = useSetAtom(collapsedProjectIdsAtom);
  const setCollapsedSidebarSections = useSetAtom(
    collapsedSidebarSectionIdsAtom,
  );
  const lastHandledIdRef = useRef<number | null>(null);

  useEffect(() => {
    if (
      request === null ||
      lastHandledIdRef.current === request.id ||
      !uiPreferencesReady ||
      isPlaceholderNavigation
    ) {
      return;
    }

    lastHandledIdRef.current = request.id;
    if (organizationMode !== "project") {
      return;
    }

    if (request.projectId === PERSONAL_PROJECT_ID) {
      setCollapsedSidebarSections((prev) => stripIdFromList(prev, "threads"));
      return;
    }
    setCollapsedProjects((prev) => stripIdFromList(prev, request.projectId));
  }, [
    isPlaceholderNavigation,
    organizationMode,
    request,
    setCollapsedProjects,
    setCollapsedSidebarSections,
    uiPreferencesReady,
  ]);
}
