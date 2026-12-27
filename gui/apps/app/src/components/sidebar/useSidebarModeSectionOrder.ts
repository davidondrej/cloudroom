import {
  normalizeSidebarSectionOrder,
  type LegacySidebarEntityAnchor,
} from "@cloudroom/client-core";
import { useAtom } from "jotai";
import { useCallback, useMemo } from "react";
import {
  sidebarHarnessSectionOrderAtom,
  sidebarMachineSectionOrderAtom,
  sidebarManualSectionOrderAtom,
  sidebarSectionOrderAtom,
  type SidebarOrganizationMode,
  type SidebarSectionId,
} from "./sidebarCollapsedAtoms";

interface ModeOrderPolicy {
  preferenceAtom: typeof sidebarSectionOrderAtom;
  legacyAnchor: LegacySidebarEntityAnchor;
}

function getModeOrderPolicy(mode: SidebarOrganizationMode): ModeOrderPolicy {
  switch (mode) {
    case "project":
      return {
        preferenceAtom: sidebarSectionOrderAtom,
        legacyAnchor: "projects",
      };
    case "chronological":
      return {
        preferenceAtom: sidebarManualSectionOrderAtom,
        legacyAnchor: "sections",
      };
    case "machine":
      return {
        preferenceAtom: sidebarMachineSectionOrderAtom,
        legacyAnchor: "machines",
      };
    case "harness":
      return {
        preferenceAtom: sidebarHarnessSectionOrderAtom,
        legacyAnchor: "harnesses",
      };
  }
}

interface SidebarModeSectionOrderInput {
  entitySectionIds: readonly SidebarSectionId[];
  hasThreadsSection?: boolean;
  mode: SidebarOrganizationMode;
  showPinnedSection: boolean;
}

interface SidebarModeSectionOrderOutput {
  onOrderChange: (order: SidebarSectionId[]) => void;
  order: SidebarSectionId[];
  persistedOrder: SidebarSectionId[];
}

export function useSidebarModeSectionOrder(
  input: SidebarModeSectionOrderInput,
): SidebarModeSectionOrderOutput {
  const { entitySectionIds, hasThreadsSection, mode, showPinnedSection } =
    input;
  const policy = getModeOrderPolicy(mode);
  const [storedOrder, writeOrder] = useAtom(policy.preferenceAtom);

  const persistedOrder = useMemo(() => {
    const baseArgs = {
      storedOrder,
      entitySectionIds,
      legacyEntityAnchor: policy.legacyAnchor,
      hasPinnedSection: true,
    };
    return normalizeSidebarSectionOrder(
      hasThreadsSection === undefined
        ? baseArgs
        : { ...baseArgs, hasThreadsSection },
    );
  }, [entitySectionIds, hasThreadsSection, policy.legacyAnchor, storedOrder]);

  const visibleOrder = useMemo(
    () =>
      showPinnedSection
        ? persistedOrder
        : persistedOrder.filter((id) => id !== "pinned"),
    [persistedOrder, showPinnedSection],
  );

  const onOrderChange = useCallback(
    (next: SidebarSectionId[]) => {
      writeOrder(next);
    },
    [writeOrder],
  );

  return {
    onOrderChange,
    order: visibleOrder,
    persistedOrder,
  };
}
