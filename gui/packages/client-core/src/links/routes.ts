import { PERSONAL_PROJECT_ID } from "@cloudroom/domain";

// Only the paths several places need. Pages that moved: `lib/links/routes` in the app.
export const APP_ROOT_ROUTE_PATH = "/";

export const SETTINGS_ROUTE_PATH = "/settings";
const SETTINGS_MACHINES = `${SETTINGS_ROUTE_PATH}/machines`;
const SETTINGS_PROJECTS = `${SETTINGS_ROUTE_PATH}/projects`;
export const SETTINGS_PLUGINS_ROUTE_PATH = `${SETTINGS_ROUTE_PATH}/plugins`;
export const SETTINGS_SECTION_ROUTE_PATH = `${SETTINGS_ROUTE_PATH}/:section`;
export const SETTINGS_MACHINE_ROUTE_PATH = `${SETTINGS_MACHINES}/:hostId`;
export const SETTINGS_PROJECT_ROUTE_PATH = `${SETTINGS_PROJECTS}/:projectId`;
export const SETTINGS_PLUGIN_ROUTE_PATH = `${SETTINGS_PLUGINS_ROUTE_PATH}/:pluginId`;

export const SKILLS_ROUTE_PATH = "/skills";
const SKILLS_LIBRARY = `${SKILLS_ROUTE_PATH}/library`;
export const SKILL_DETAIL_ROUTE_PATH = `${SKILLS_LIBRARY}/:skillId`;
export const REGISTRY_SKILLS_ROUTE_PATH = `${SKILLS_ROUTE_PATH}/registry`;
export const REGISTRY_SKILL_DETAIL_ROUTE_PATH = `${REGISTRY_SKILLS_ROUTE_PATH}/:registrySkillId`;

export const PLUGINS_ROUTE_PATH = "/plugins";
export const PLUGIN_DETAIL_ROUTE_PATH = `${PLUGINS_ROUTE_PATH}/:pluginId`;
export const PLUGIN_PANEL_ROUTE_PATH = `${PLUGIN_DETAIL_ROUTE_PATH}/:panelPath/*`;

// Automations are a panel of their own plugin.
export const AUTOMATIONS_PLUGIN_ID = "automations";
export const AUTOMATIONS_PLUGIN_PANEL_PATH = "automations";
export const AUTOMATIONS_ROUTE_PATH = `${PLUGINS_ROUTE_PATH}/${AUTOMATIONS_PLUGIN_ID}/${AUTOMATIONS_PLUGIN_PANEL_PATH}`;
export const AUTOMATIONS_BROWSE_ROUTE_PATH = `${AUTOMATIONS_ROUTE_PATH}/browse`;
export const AUTOMATION_DETAIL_ROUTE_PATH = `${AUTOMATIONS_ROUTE_PATH}/:projectId/:automationId`;
export const AUTOMATION_EDIT_ROUTE_PATH = `${AUTOMATION_DETAIL_ROUTE_PATH}/edit`;

export const LEGACY_PROJECT_COMPOSE_ROUTE_PATH = "/projects/:projectId";
export const LEGACY_PROJECT_SETTINGS_ROUTE_PATH = `${LEGACY_PROJECT_COMPOSE_ROUTE_PATH}/settings`;

export interface ThreadRoutePathArgs {
  projectId: string;
  threadId: string;
}

const encodedPath = (base: string, ...segments: string[]) =>
  [base, ...segments.map(encodeURIComponent)].join("/");

export const stripRoutePathSuffix = (path: string): string =>
  path.replace(/[?#].*$/su, "");

/** The personal project never shows up in a URL. */
export const isProjectlessProjectId = (
  projectId: string | null | undefined,
): boolean => projectId === PERSONAL_PROJECT_ID;

export const getRootComposeRoutePath = (): string => APP_ROOT_ROUTE_PATH;

const projectPath = (projectId: string): string => `/projects/${projectId}`;

export const getProjectComposeRoutePath = (projectId: string): string =>
  isProjectlessProjectId(projectId)
    ? getRootComposeRoutePath()
    : projectPath(projectId);

// Project and thread ids are not encoded here, unlike in the paths below.
export function getThreadRoutePath(args: ThreadRoutePathArgs): string {
  const project = isProjectlessProjectId(args.projectId)
    ? ""
    : projectPath(args.projectId);
  return `${project}/threads/${args.threadId}`;
}

export const getSettingsRoutePath = (section?: string): string =>
  section === undefined
    ? SETTINGS_ROUTE_PATH
    : encodedPath(SETTINGS_ROUTE_PATH, section);

export const getSettingsMachineRoutePath = (hostId: string): string =>
  encodedPath(SETTINGS_MACHINES, hostId);

export const getSettingsProjectRoutePath = (projectId: string): string =>
  encodedPath(SETTINGS_PROJECTS, projectId);

export const getSkillsRoutePath = (): string => SKILLS_ROUTE_PATH;

export const getSkillDetailRoutePath = (args: { skillId: string }): string =>
  encodedPath(SKILLS_LIBRARY, args.skillId);

export const getRegistrySkillsRoutePath = (): string =>
  REGISTRY_SKILLS_ROUTE_PATH;

export const getRegistrySkillDetailRoutePath = (args: {
  registrySkillId: string;
}): string => encodedPath(REGISTRY_SKILLS_ROUTE_PATH, args.registrySkillId);

export const getPluginsRoutePath = (): string => PLUGINS_ROUTE_PATH;

/** A plugin's listing. Installed plugins redirect to their configuration. */
export const getPluginDetailRoutePath = (args: { pluginId: string }): string =>
  encodedPath(PLUGINS_ROUTE_PATH, args.pluginId);

export const getPluginConfigurationRoutePath = (args: {
  pluginId: string;
}): string => encodedPath(SETTINGS_PLUGINS_ROUTE_PATH, args.pluginId);

export const getPluginPanelRoutePath = (args: {
  pluginId: string;
  path: string;
  subPath?: string;
}): string =>
  encodedPath(
    PLUGINS_ROUTE_PATH,
    args.pluginId,
    args.path,
    ...(args.subPath ?? "").split("/").filter(Boolean),
  );
