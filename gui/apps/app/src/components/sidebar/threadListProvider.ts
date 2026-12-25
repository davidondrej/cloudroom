import { useAtomValue } from "jotai";
import { resolvePreferredReplacement } from "@/lib/plugins/resolvers";
import type { ResolvedReplacement } from "@/lib/plugins/resolvers";
import { usePluginSlots, type PluginThreadListSlot } from "@/lib/plugins/slots";
import { createSyncedPreferenceAtom } from "@/lib/settings/synced";

export const threadListProviderAtom = createSyncedPreferenceAtom(
  "sidebar.threadListProvider",
);

export function useThreadListReplacement(): ResolvedReplacement<PluginThreadListSlot> {
  const slots = usePluginSlots();
  const selectedProvider = useAtomValue(threadListProviderAtom);
  return resolvePreferredReplacement(slots.threadLists, selectedProvider);
}
