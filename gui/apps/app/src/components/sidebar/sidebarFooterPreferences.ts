import { useAtom } from "jotai";
import {
  usePluginSlots,
  type PluginSidebarFooterItemSlot,
} from "@/lib/plugin-slots";
import { arrangeByStoredOrder, reorderStoredOrder } from "@/lib/stored-order";
import { createSyncedPreferenceAtom } from "@/lib/ui-preferences/synced-preference-atom";

export type BuiltinFooterId = "settings" | "report-bug";

export type FooterItem =
  | {
      kind: "builtin";
      id: BuiltinFooterId;
      key: string;
      label: string;
      icon: string;
    }
  | {
      kind: "plugin";
      slot: PluginSidebarFooterItemSlot;
      key: string;
      label: string;
      icon: string;
    };

export const SIDEBAR_FOOTER_MORE_ID = "sidebar-footer-more";

export const sidebarFooterOrderAtom = createSyncedPreferenceAtom(
  "sidebar.footerOrder",
);

export const sidebarFooterHiddenAtom = createSyncedPreferenceAtom(
  "sidebar.hiddenFooterItems",
);

const LEADING_BUILTIN_ITEMS: readonly FooterItem[] = [
  {
    kind: "builtin",
    id: "settings",
    key: "builtin:settings",
    label: "Settings",
    icon: "Settings",
  },
];

const TRAILING_BUILTIN_ITEMS: readonly FooterItem[] = [
  {
    kind: "builtin",
    id: "report-bug",
    key: "builtin:report-bug",
    label: "Report a bug",
    icon: "Bug",
  },
];

export function footerPreferenceKey(descriptor: {
  pluginId: string;
  id: string;
}): string {
  const encodedPlugin = encodeURIComponent(descriptor.pluginId);
  const encodedSlot = encodeURIComponent(descriptor.id);
  return `plugin:${encodedPlugin}/${encodedSlot}`;
}

function buildFooterCatalog(
  pluginSlots: readonly PluginSidebarFooterItemSlot[],
): FooterItem[] {
  const pluginEntries: FooterItem[] = pluginSlots.map((slot) => ({
    kind: "plugin",
    slot,
    key: footerPreferenceKey(slot),
    label: slot.label,
    icon: slot.icon,
  }));
  return [
    ...LEADING_BUILTIN_ITEMS,
    ...pluginEntries,
    ...TRAILING_BUILTIN_ITEMS,
  ];
}

function toggleHiddenKey(
  currentHidden: readonly string[],
  targetKey: string,
  shouldShow: boolean,
): string[] {
  if (shouldShow) {
    return currentHidden.filter((entry) => entry !== targetKey);
  }
  return currentHidden.includes(targetKey)
    ? [...currentHidden]
    : [...currentHidden, targetKey];
}

export function useSidebarFooterPreferences() {
  const { sidebarFooterItems } = usePluginSlots();
  const [storedOrder, persistOrder] = useAtom(sidebarFooterOrderAtom);
  const [hiddenKeys, persistHidden] = useAtom(sidebarFooterHiddenAtom);

  const catalog = buildFooterCatalog(sidebarFooterItems);
  const { ordered, normalizedOrder } = arrangeByStoredOrder({
    items: catalog,
    storedOrder,
    getId: (entry) => entry.key,
  });

  const setVisible = (key: string, visible: boolean) => {
    persistHidden((prev) => toggleHiddenKey(prev, key, visible));
  };

  const move = (activeId: string, overId: string) => {
    const updatedOrder = reorderStoredOrder({
      activeId,
      overId,
      order: normalizedOrder,
      visibleIds: ordered.map((entry) => entry.key),
    });
    if (updatedOrder) {
      persistOrder(updatedOrder);
    }
  };

  return {
    items: ordered,
    hidden: hiddenKeys,
    setVisible,
    move,
  };
}
