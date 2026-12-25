import type { PluginNavPanelRegistration } from "@cloudroom/plugin-sdk";
import {
  PLUGIN_SLOT_ID_PATTERN,
  requireComponent,
  requireNonEmptyString,
  requireSlotId,
  requireUniqueId,
} from "../composer-customization-validation.js";
import type { AppCollectorState } from "./state.js";

type NavPanelFixedTab = NonNullable<
  PluginNavPanelRegistration["fixedTabs"]
>[number];

const ALLOWED_NAV_PANEL_KEYS: ReadonlySet<string> = new Set(
  Object.keys({
    id: true,
    title: true,
    icon: true,
    path: true,
    component: true,
    fixedTabs: true,
    experimental_sidebarAccessory: true,
    experimental_sidebarLabel: true,
    headerContent: true,
  } satisfies Record<keyof PluginNavPanelRegistration, true>),
);

const RENAMED_NAV_PANEL_KEYS: ReadonlyMap<string, string> = new Map([
  ["experimental_fixedTabs", "fixedTabs"],
]);

function checkStaleNavPanelKeys(scope: string, registration: object): void {
  for (const key of Object.keys(registration)) {
    if (ALLOWED_NAV_PANEL_KEYS.has(key)) continue;
    const renamed = RENAMED_NAV_PANEL_KEYS.get(key);
    if (renamed !== undefined) {
      throw new Error(
        `${scope}: "${key}" was renamed to "${renamed}" in SDK 0.4.16`,
      );
    }
    if (key.startsWith("experimental_")) {
      throw new Error(`${scope}: unknown field "${key}"`);
    }
  }
}

function normalizeFixedTab(
  tabScope: string,
  panelId: string,
  rawTab: unknown,
  seenTabIds: Set<string>,
): NavPanelFixedTab {
  const tab = rawTab as Record<string, unknown> | null;
  const id = requireSlotId(tabScope, tab?.id);
  requireUniqueId(tabScope, seenTabIds, id);

  const layout = tab?.layout;
  if (layout !== undefined && layout !== "padded" && layout !== "flush") {
    throw new Error(
      `${tabScope}: "layout" must be "padded" or "flush" when set`,
    );
  }
  const tabPanelId = requireNonEmptyString(tabScope, "panelId", tab?.panelId);
  if (tabPanelId !== panelId) {
    throw new Error(
      `${tabScope}: "panelId" must match its containing navPanel id ${JSON.stringify(panelId)}`,
    );
  }
  const target = tab?.experimental_target;
  if (
    target !== undefined &&
    (typeof target !== "object" ||
      target === null ||
      typeof Reflect.get(target, "validate") !== "function")
  ) {
    throw new Error(
      `${tabScope}: "experimental_target.validate" must be a function when set`,
    );
  }

  return {
    id,
    panelId: tabPanelId,
    title: requireNonEmptyString(tabScope, "title", tab?.title),
    icon: requireNonEmptyString(tabScope, "icon", tab?.icon),
    component: requireComponent<NavPanelFixedTab["component"]>(
      tabScope,
      tab?.component,
    ),
    ...(layout === undefined ? {} : { layout }),
    ...(target === undefined
      ? {}
      : {
          experimental_target:
            target as NavPanelFixedTab["experimental_target"],
        }),
  };
}

function parseNavPanelFixedTabs(
  scope: string,
  panelId: string,
  rawTabs: unknown,
): NavPanelFixedTab[] {
  if (rawTabs === undefined) return [];
  if (!Array.isArray(rawTabs)) {
    throw new Error(`${scope}: "fixedTabs" must be an array when set`);
  }
  const seenTabIds = new Set<string>();
  return rawTabs.map((entry, idx) =>
    normalizeFixedTab(`${scope}.fixedTabs[${idx}]`, panelId, entry, seenTabIds),
  );
}

export function registerNavPanel(
  state: AppCollectorState,
  registration: PluginNavPanelRegistration,
): void {
  const scope = "slots.navPanel";
  const id = requireSlotId(scope, registration?.id);
  requireUniqueId(scope, state.seenIds.navPanel, id);
  checkStaleNavPanelKeys(scope, registration);

  const path = requireNonEmptyString(scope, "path", registration.path);
  if (!PLUGIN_SLOT_ID_PATTERN.test(path)) {
    throw new Error(
      `${scope}: "path" must match ${String(PLUGIN_SLOT_ID_PATTERN)} (it becomes a URL segment), got ${JSON.stringify(path)}`,
    );
  }

  for (const field of [
    "headerContent",
    "experimental_sidebarAccessory",
    "experimental_sidebarLabel",
  ] as const) {
    if (
      registration[field] !== undefined &&
      typeof registration[field] !== "function"
    ) {
      throw new Error(
        `${scope}: "${field}" must be a React component function when set`,
      );
    }
  }

  const fixedTabs = parseNavPanelFixedTabs(scope, id, registration.fixedTabs);

  state.collected.navPanels.push({
    id,
    title: requireNonEmptyString(scope, "title", registration.title),
    icon: requireNonEmptyString(scope, "icon", registration.icon),
    path,
    component: requireComponent(scope, registration.component),
    ...(fixedTabs.length > 0 ? { fixedTabs } : {}),
    ...(registration.experimental_sidebarAccessory !== undefined
      ? {
          experimental_sidebarAccessory:
            registration.experimental_sidebarAccessory,
        }
      : {}),
    ...(registration.experimental_sidebarLabel !== undefined
      ? { experimental_sidebarLabel: registration.experimental_sidebarLabel }
      : {}),
    ...(registration.headerContent !== undefined
      ? { headerContent: registration.headerContent }
      : {}),
  });
}
