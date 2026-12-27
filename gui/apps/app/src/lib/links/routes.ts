import { matchPath } from "react-router";
import {
  APP_ROOT_ROUTE_PATH,
  AUTOMATION_DETAIL_ROUTE_PATH,
  AUTOMATION_EDIT_ROUTE_PATH,
  AUTOMATIONS_BROWSE_ROUTE_PATH,
  AUTOMATIONS_ROUTE_PATH,
  getSettingsRoutePath,
  LEGACY_PROJECT_COMPOSE_ROUTE_PATH,
  LEGACY_PROJECT_SETTINGS_ROUTE_PATH,
  PLUGIN_DETAIL_ROUTE_PATH,
  PLUGIN_PANEL_ROUTE_PATH,
  PLUGINS_ROUTE_PATH,
  REGISTRY_SKILL_DETAIL_ROUTE_PATH,
  REGISTRY_SKILLS_ROUTE_PATH,
  SETTINGS_PLUGIN_ROUTE_PATH,
  SETTINGS_PROJECT_ROUTE_PATH,
  SETTINGS_ROUTE_PATH,
  SETTINGS_SECTION_ROUTE_PATH,
  SKILL_DETAIL_ROUTE_PATH,
  SKILLS_ROUTE_PATH,
  stripRoutePathSuffix,
} from "@cloudroom/client-core";

export const AUTH_CALLBACK_ROUTE_PATH = "/auth/callback";
export const CLOUD_CREDITS_SETTINGS_PATH = `${getSettingsRoutePath("analytics")}?tab=credits`;

const PLUGIN_PAGES = [PLUGINS_ROUTE_PATH, PLUGIN_DETAIL_ROUTE_PATH];
const SKILL_PAGES = [
  SKILLS_ROUTE_PATH,
  SKILL_DETAIL_ROUTE_PATH,
  REGISTRY_SKILLS_ROUTE_PATH,
  REGISTRY_SKILL_DETAIL_ROUTE_PATH,
];

/** Old address → today's page. The old query meant something else, so it is dropped. */
const REPLACED_PAGES = {
  "/settings/usage": CLOUD_CREDITS_SETTINGS_PATH,
  "/archived": getSettingsRoutePath("archived"),
  "/projects/:projectId/archived": getSettingsRoutePath("archived"),
  "/automations": AUTOMATIONS_ROUTE_PATH,
  "/automations/:projectId/:automationId": AUTOMATION_DETAIL_ROUTE_PATH,
  "/tools/automations": AUTOMATIONS_ROUTE_PATH,
  "/tools/automations/browse": AUTOMATIONS_BROWSE_ROUTE_PATH,
  "/tools/automations/:projectId/:automationId": AUTOMATION_DETAIL_ROUTE_PATH,
  "/tools/automations/:projectId/:automationId/edit":
    AUTOMATION_EDIT_ROUTE_PATH,
};

/** Old address → the same page today, with its query and hash. The first match wins. */
const RENAMED_PAGES = {
  [LEGACY_PROJECT_SETTINGS_ROUTE_PATH]: SETTINGS_PROJECT_ROUTE_PATH,
  "/extensions": PLUGINS_ROUTE_PATH,
  "/extensions/plugins": PLUGINS_ROUTE_PATH,
  "/extensions/plugins/browse": PLUGINS_ROUTE_PATH,
  "/extensions/plugins/:pluginId": PLUGIN_DETAIL_ROUTE_PATH,
  "/extensions/skills": SKILLS_ROUTE_PATH,
  "/extensions/skills/library/:skillId": SKILL_DETAIL_ROUTE_PATH,
  "/extensions/skills/installed/:skillId": SKILL_DETAIL_ROUTE_PATH,
  "/extensions/skills/registry": REGISTRY_SKILLS_ROUTE_PATH,
  "/extensions/skills/registry/:registrySkillId":
    REGISTRY_SKILL_DETAIL_ROUTE_PATH,
  "/tools": PLUGINS_ROUTE_PATH,
  "/tools/plugins/browse": PLUGINS_ROUTE_PATH,
  "/tools/plugins/*": "/plugins/*",
  "/tools/skills/installed/*": "/skills/library/*",
  "/tools/skills/*": "/skills/*",
  "/tools/*": "/extensions/*",
};

/** Machine settings (`/settings/machines/<id>`) are missing: a link there doesn't count as a page yet. */
const LINKABLE_PAGES = [
  APP_ROOT_ROUTE_PATH,
  AUTH_CALLBACK_ROUTE_PATH,
  SETTINGS_ROUTE_PATH,
  SETTINGS_SECTION_ROUTE_PATH,
  SETTINGS_PROJECT_ROUTE_PATH,
  SETTINGS_PLUGIN_ROUTE_PATH,
  ...PLUGIN_PAGES,
  PLUGIN_PANEL_ROUTE_PATH,
  ...SKILL_PAGES,
  "/threads/:threadId",
  LEGACY_PROJECT_COMPOSE_ROUTE_PATH,
  "/projects/:projectId/threads/:threadId",
  ...Object.keys(REPLACED_PAGES),
  ...Object.keys(RENAMED_PAGES),
];

const matchesAny = (pathname: string, patterns: readonly string[]) =>
  patterns.some((pattern) => matchPath(pattern, pathname) !== null);

/** Fills in today's path from the old one. The parts stay encoded as they were. */
function movePath(pages: Record<string, string>, pathname: string) {
  const page = Object.entries(pages).find(([from]) =>
    matchesAny(pathname, [from]),
  );
  if (!page) return null;
  const given = pathname.split("/");
  const from = page[0].split("/");
  return page[1]
    .split("/")
    .flatMap((part) =>
      part === "*"
        ? given.slice(from.length - 1)
        : part.startsWith(":")
          ? (given[from.indexOf(part)] ?? [])
          : part,
    )
    .join("/");
}

/** Where an old address leads now, or null when it isn't one. */
export function resolveMovedPage(old: {
  pathname: string;
  search: string;
  hash: string;
}): string | null {
  const { pathname, search, hash } = old;
  const replacement = movePath(REPLACED_PAGES, pathname);
  if (replacement !== null) {
    const isBrowse =
      replacement === AUTOMATIONS_ROUTE_PATH &&
      new URLSearchParams(search).get("view") === "browse";
    return isBrowse ? AUTOMATIONS_BROWSE_ROUTE_PATH : replacement;
  }
  const renamed = movePath(RENAMED_PAGES, pathname);
  return renamed && `${renamed}${search}${hash}`;
}

export const isPluginsRoutePath = (pathname: string): boolean =>
  matchesAny(pathname, PLUGIN_PAGES);

export const isSkillsRoutePath = (pathname: string): boolean =>
  matchesAny(pathname, SKILL_PAGES);

export const isToolsRoutePath = (pathname: string): boolean =>
  matchesAny(pathname, [...PLUGIN_PAGES, ...SKILL_PAGES, "/extensions/*"]);

export const getPluginPanelRoutePluginId = (pathname: string): string | null =>
  matchPath(PLUGIN_PANEL_ROUTE_PATH, pathname)?.params.pluginId ?? null;

/** True when the app has a page for this path. Its query and hash don't count. */
export const isRoutePath = ({ path }: { path: string }): boolean =>
  matchesAny(stripRoutePathSuffix(path), LINKABLE_PAGES);

/** Turns a link to one of our own pages into a router path. */
export function resolveRouteHref(args: {
  currentOrigin: string;
  href: string;
}): { path: string } | null {
  const { currentOrigin, href } = args;
  const canBeRoute = /^(?:\/(?!\/)|https?:\/\/)/iu.test(href);
  if (!canBeRoute || !URL.canParse(href, currentOrigin)) return null;
  const { origin, pathname, search, hash } = new URL(href, currentOrigin);
  // `https://our.app//evil.com` would become a protocol-relative link.
  if (origin !== currentOrigin || pathname.startsWith("//")) return null;
  return isRoutePath({ path: pathname })
    ? { path: `${pathname}${search}${hash}` }
    : null;
}
