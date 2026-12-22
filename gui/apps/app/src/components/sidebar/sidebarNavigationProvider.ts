import { useAtomValue } from "jotai";
import { resolvePreferredReplacement } from "@/lib/plugin-replacement-preference";
import type { ResolvedReplacement } from "@/lib/plugin-slot-resolvers";
import {
  usePluginSlots,
  type ExperimentalSidebarNavigationSlot,
} from "@/lib/plugin-slots";
import { createSyncedPreferenceAtom } from "@/lib/ui-preferences/synced-preference-atom";

export const sidebarNavigationProviderAtom = createSyncedPreferenceAtom(
  "sidebar.navigationProvider",
);

export function useSidebarNavigationReplacement(): ResolvedReplacement<ExperimentalSidebarNavigationSlot> {
  const slots = usePluginSlots();
  const selectedProvider = useAtomValue(sidebarNavigationProviderAtom);
  return resolvePreferredReplacement(
    slots.experimentalSidebarNavigations,
    selectedProvider,
  );
}
