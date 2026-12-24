import { arrangeByStoredOrder } from "@/lib/settings/user-order";

interface NavPanelRef {
  pluginId: string;
  id: string;
}

export const BUILT_IN_SIDEBAR_NAVIGATION_PLUGIN_ID = "__room__";

const RETIRED_BUILTIN_PREFIX = "__bb__/";

export const BUILT_IN_SIDEBAR_NAVIGATION_KEYS = {
  newThread: `${BUILT_IN_SIDEBAR_NAVIGATION_PLUGIN_ID}/new-thread`,
  searchThreads: `${BUILT_IN_SIDEBAR_NAVIGATION_PLUGIN_ID}/search-threads`,
  extensions: `${BUILT_IN_SIDEBAR_NAVIGATION_PLUGIN_ID}/extensions`,
  skills: `${BUILT_IN_SIDEBAR_NAVIGATION_PLUGIN_ID}/skills`,
  automations: `${BUILT_IN_SIDEBAR_NAVIGATION_PLUGIN_ID}/automations`,
} as const;

export const DEFAULT_HIDDEN_SIDEBAR_NAVIGATION_KEYS: readonly string[] = [];

export const DEFAULT_BUILT_IN_SIDEBAR_NAVIGATION_ORDER = [
  BUILT_IN_SIDEBAR_NAVIGATION_KEYS.newThread,
  BUILT_IN_SIDEBAR_NAVIGATION_KEYS.searchThreads,
  BUILT_IN_SIDEBAR_NAVIGATION_KEYS.extensions,
  BUILT_IN_SIDEBAR_NAVIGATION_KEYS.skills,
  BUILT_IN_SIDEBAR_NAVIGATION_KEYS.automations,
] as const;

export function normalizeBuiltInSidebarNavigationKey(rawKey: string): string {
  if (!rawKey.startsWith(RETIRED_BUILTIN_PREFIX)) return rawKey;
  const suffix = rawKey.slice(RETIRED_BUILTIN_PREFIX.length);
  return `${BUILT_IN_SIDEBAR_NAVIGATION_PLUGIN_ID}/${suffix}`;
}

export function getPluginNavPanelKey(panel: NavPanelRef): string {
  return `${panel.pluginId}/${panel.id}`;
}

function insertAfterKey(
  items: readonly string[],
  anchor: string,
  insertion: string,
): string[] {
  const copy = [...items];
  const anchorPos = copy.indexOf(anchor);
  if (anchorPos !== -1 && !copy.includes(insertion)) {
    copy.splice(anchorPos + 1, 0, insertion);
  }
  return copy;
}

export function seedSkillsNavigationPreference(
  order: readonly string[],
  visibleKeys: readonly string[] | null,
): { order: string[]; visibleKeys: string[] | null } {
  const { extensions, skills } = BUILT_IN_SIDEBAR_NAVIGATION_KEYS;
  const shouldSeed = order.includes(extensions) && !order.includes(skills);
  if (!shouldSeed) {
    return {
      order: [...order],
      visibleKeys: visibleKeys === null ? null : [...visibleKeys],
    };
  }

  return {
    order: insertAfterKey(order, extensions, skills),
    visibleKeys:
      visibleKeys === null
        ? null
        : insertAfterKey(visibleKeys, extensions, skills),
  };
}

function dedupeNonEmptyKeys(
  rawKeys: readonly string[],
  normalize: boolean,
): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const entry of rawKeys) {
    if (entry.length === 0) continue;
    const key = normalize ? normalizeBuiltInSidebarNavigationKey(entry) : entry;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(key);
  }
  return output;
}

export function arrangePluginNavPanels<TPanel extends NavPanelRef>(args: {
  panels: readonly TPanel[];
  storedOrder: readonly string[];
}): { ordered: TPanel[]; normalizedOrder: string[] } {
  const normalizedStored = args.storedOrder.map(
    normalizeBuiltInSidebarNavigationKey,
  );
  return arrangeByStoredOrder({
    items: args.panels,
    getId: getPluginNavPanelKey,
    storedOrder: normalizedStored,
  });
}

export function arrangePluginNavPanelPreferences<
  TPanel extends NavPanelRef,
>(args: {
  panels: readonly TPanel[];
  storedOrder: readonly string[];
  storedVisibleKeys: readonly string[] | null;
  defaultHiddenKeys: readonly string[];
}): {
  ordered: TPanel[];
  normalizedOrder: string[];
  visible: TPanel[];
  visibleKeys: string[];
  normalizedVisibleKeys: string[] | null;
} {
  const arranged = arrangePluginNavPanels({
    panels: args.panels,
    storedOrder: args.storedOrder,
  });
  const normalizedVisibleKeys =
    args.storedVisibleKeys === null
      ? null
      : dedupeNonEmptyKeys(args.storedVisibleKeys, true);

  const hiddenByDefault = new Set(args.defaultHiddenKeys);
  const activeKeySet = new Set(
    normalizedVisibleKeys ??
      arranged.ordered
        .map(getPluginNavPanelKey)
        .filter((key) => !hiddenByDefault.has(key)),
  );

  const visible: TPanel[] = [];
  const visibleKeys: string[] = [];
  for (const panel of arranged.ordered) {
    const key = getPluginNavPanelKey(panel);
    if (!activeKeySet.has(key)) continue;
    visible.push(panel);
    visibleKeys.push(key);
  }

  return {
    ordered: arranged.ordered,
    normalizedOrder: arranged.normalizedOrder,
    visible,
    visibleKeys,
    normalizedVisibleKeys,
  };
}

export function togglePluginNavPanelVisibility(
  visibleKeys: readonly string[],
  targetKey: string,
  shouldBeVisible: boolean,
): string[] {
  const cleaned = dedupeNonEmptyKeys(visibleKeys, false);
  if (shouldBeVisible) {
    return cleaned.includes(targetKey) ? cleaned : [...cleaned, targetKey];
  }
  return cleaned.filter((candidate) => candidate !== targetKey);
}
