import { useAtomValue } from "jotai";
import { resolvePreferredReplacement } from "@/lib/plugins/resolvers";
import type { ResolvedReplacement } from "@/lib/plugins/resolvers";
import {
  usePluginSlots,
  type ExperimentalSidebarNavigationSlot,
} from "@/lib/plugins/slots";
import { createSyncedPreferenceAtom } from "@/lib/settings/synced";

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
