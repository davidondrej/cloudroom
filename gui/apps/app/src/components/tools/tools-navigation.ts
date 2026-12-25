import { matchPath } from "react-router";
import {
  AUTOMATIONS_BROWSE_ROUTE_PATH,
  AUTOMATIONS_ROUTE_PATH,
  AUTOMATION_DETAIL_ROUTE_PATH,
  AUTOMATION_EDIT_ROUTE_PATH,
  PLUGIN_DETAIL_ROUTE_PATH,
  REGISTRY_SKILLS_ROUTE_PATH,
  REGISTRY_SKILL_DETAIL_ROUTE_PATH,
  SETTINGS_PLUGINS_ROUTE_PATH,
  SKILL_DETAIL_ROUTE_PATH,
  getPluginsRoutePath,
  getRegistrySkillsRoutePath,
  getSkillsRoutePath,
} from "@cloudroom/client-core";
import { isPluginsRoutePath, isSkillsRoutePath } from "@/lib/links/routes";

export const TOOLS_PAGE_BAND_CLASSES = "mx-auto w-full max-w-5xl px-4 md:px-5";

interface Breadcrumb {
  label: string;
  to?: string;
}

type WorkspaceHeaderMeta =
  | { kind: "section-title"; title: string }
  | { kind: "breadcrumbs"; breadcrumbs: Breadcrumb[] };

const PLUGINS_ROOT = getPluginsRoutePath();
const SKILLS_ROOT = getSkillsRoutePath();
const SKILLS_LIBRARY_PATH = `${SKILLS_ROOT}?view=library`;

const LOOP_INDEX_PATHS = new Set<string>([
  AUTOMATIONS_ROUTE_PATH,
  AUTOMATIONS_BROWSE_ROUTE_PATH,
  `${AUTOMATIONS_ROUTE_PATH}/review`,
]);

function leafLabelFromParam(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  let text = raw;
  try {
    text = decodeURIComponent(raw);
  } catch {
    // Keep raw segment if percent-encoding is invalid.
  }
  return text.split("/").filter(Boolean).at(-1) ?? fallback;
}

export function getToolsOwnedCollectionRoutePath(
  id: "skills" | "plugins",
): string {
  return id === "plugins" ? SETTINGS_PLUGINS_ROUTE_PATH : SKILLS_LIBRARY_PATH;
}

export function resolveAutomationBreadcrumbs(
  pathname: string,
  resourceLabel?: string | null,
): Breadcrumb[] | null {
  if (LOOP_INDEX_PATHS.has(pathname)) return [{ label: "Loops" }];
  const match =
    matchPath(AUTOMATION_DETAIL_ROUTE_PATH, pathname) ??
    matchPath(AUTOMATION_EDIT_ROUTE_PATH, pathname);
  if (!match) return null;
  return [
    { label: "Loops", to: AUTOMATIONS_ROUTE_PATH },
    {
      label:
        resourceLabel ?? leafLabelFromParam(match.params.automationId, "Loop"),
    },
  ];
}

export function resolveToolsBreadcrumbs(
  pathname: string,
  search = "",
  resourceLabel?: string | null,
): Breadcrumb[] | null {
  const view = new URLSearchParams(search).get("view");

  if (pathname === PLUGINS_ROOT) {
    const tab =
      view === "create"
        ? "Create a plugin"
        : view === "installed"
          ? "Installed"
          : "Browse";
    return [{ label: "Plugins", to: PLUGINS_ROOT }, { label: tab }];
  }
  if (pathname === SKILLS_ROOT) {
    return [
      { label: "Skills", to: SKILLS_ROOT },
      { label: view === "library" ? "My skills" : "Browse" },
    ];
  }
  if (pathname === REGISTRY_SKILLS_ROUTE_PATH) {
    return [{ label: "Skills", to: SKILLS_ROOT }, { label: "Browse" }];
  }

  const registryMatch = matchPath(REGISTRY_SKILL_DETAIL_ROUTE_PATH, pathname);
  if (registryMatch) {
    return [
      { label: "Skills", to: SKILLS_ROOT },
      { label: "Browse", to: getRegistrySkillsRoutePath() },
      {
        label:
          resourceLabel ??
          leafLabelFromParam(registryMatch.params.registrySkillId, "Skill"),
      },
    ];
  }

  const skillMatch = matchPath(SKILL_DETAIL_ROUTE_PATH, pathname);
  if (skillMatch) {
    return [
      { label: "Skills", to: SKILLS_ROOT },
      { label: "My skills", to: SKILLS_LIBRARY_PATH },
      {
        label:
          resourceLabel ??
          leafLabelFromParam(skillMatch.params.skillId, "Skill"),
      },
    ];
  }

  const pluginMatch = matchPath(PLUGIN_DETAIL_ROUTE_PATH, pathname);
  if (pluginMatch) {
    const parent: Breadcrumb =
      view === "installed"
        ? { label: "Installed", to: SETTINGS_PLUGINS_ROUTE_PATH }
        : { label: "Browse", to: PLUGINS_ROOT };
    return [
      { label: "Plugins", to: PLUGINS_ROOT },
      parent,
      {
        label:
          resourceLabel ??
          leafLabelFromParam(pluginMatch.params.pluginId, "Plugin"),
      },
    ];
  }

  return null;
}

export function resolvePluginsWorkspaceHeaderMeta(
  pathname: string,
  search = "",
): WorkspaceHeaderMeta | null {
  if (!isPluginsRoutePath(pathname)) return null;
  if (
    pathname === PLUGINS_ROOT &&
    new URLSearchParams(search).get("view") === "create"
  ) {
    return {
      kind: "breadcrumbs",
      breadcrumbs: [
        { label: "Plugins", to: PLUGINS_ROOT },
        { label: "Create a plugin" },
      ],
    };
  }
  return { kind: "section-title", title: "Plugins" };
}

export function resolveSkillsWorkspaceHeaderMeta(
  pathname: string,
): WorkspaceHeaderMeta | null {
  return isSkillsRoutePath(pathname)
    ? { kind: "section-title", title: "Skills" }
    : null;
}
