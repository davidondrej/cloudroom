import type { IconName } from "@cloudroom/shared-ui/icon";
import {
  SETTINGS_ROUTE_PATH,
  getPluginConfigurationRoutePath,
  getSettingsRoutePath,
} from "@/lib/route-paths";
import type { PluginSettingsEntry } from "./plugin-settings-entries";

export const SETTINGS_NAV_SECTIONS = [
  { icon: "UserRound", id: "account", label: "Account" },
  { icon: "ChartColumn", id: "analytics", label: "Analytics" },
  { icon: "Star", id: "leaderboard", label: "Leaderboard" },
  { icon: "Link", id: "referrals", label: "Referrals" },
  { icon: "Settings", id: "general", label: "General" },
  { icon: "Star", id: "defaults", label: "Defaults" },
  { icon: "SlidersHorizontal", id: "limits", label: "Limits" },
  { icon: "Cloud", id: "cloud-environment", label: "Cloud environment" },
  { icon: "Clock", id: "auto-delete", label: "Auto-delete" },
  { icon: "MessageSquare", id: "thread-access", label: "Thread access" },
  { icon: "Bot", id: "providers", label: "Harness" },
  { icon: "Download", id: "import", label: "Import chats" },
  { icon: "FolderOpen", id: "export", label: "Export chats" },
  { icon: "Palette", id: "appearance", label: "Appearance" },
  { icon: "SlidersHorizontal", id: "keyboard", label: "Keyboard" },
  { icon: "Browser", id: "browser", label: "Browser" },
  { icon: "File", id: "files", label: "Files" },
  { icon: "FileText", id: "changelog", label: "Changelog" },
  { icon: "FolderGit", id: "projects", label: "Projects" },
  { icon: "Laptop", id: "machines", label: "Machines" },
  { icon: "ElectricPlugs", id: "plugins", label: "Installed plugins" },
  { icon: "Puzzle", id: "marketplaces", label: "Plugin marketplaces" },
  { icon: "Bot", id: "system-prompt", label: "System prompt" },
  { icon: "Edit", id: "feature-prompts", label: "Feature prompts" },
  { icon: "Archive", id: "archived", label: "Archived threads" },
] as const satisfies readonly {
  icon: IconName;
  id: string;
  label: string;
}[];

export type SettingsNavSection = (typeof SETTINGS_NAV_SECTIONS)[number];

export type SettingsSectionId = SettingsNavSection["id"];

export function isSettingsSectionId(value: string): value is SettingsSectionId {
  return SETTINGS_NAV_SECTIONS.some((section) => section.id === value);
}

export function getSettingsSectionRoutePath(
  sectionId: SettingsSectionId,
): string {
  return sectionId === "general"
    ? SETTINGS_ROUTE_PATH
    : getSettingsRoutePath(sectionId);
}

type SettingsGroupMember =
  | { kind: "section"; id: SettingsSectionId; label?: string }
  | { kind: "plugin"; id: string; label: string };

export interface SettingsNavGroup {
  icon: IconName;
  id: string;
  label: string;
  members: readonly SettingsGroupMember[];
}

export interface SettingsNavLink {
  active: boolean;
  key: string;
  label: string;
  to: string;
}

interface SettingsNavLinkState {
  activePluginId: string | null;
  activeSection: SettingsSectionId | null;
  pluginEntries: readonly PluginSettingsEntry[];
  sections: readonly SettingsNavSection[];
}

const section = (id: SettingsSectionId, label?: string): SettingsGroupMember =>
  ({ kind: "section", id, label });
const plugin = (id: string, label: string): SettingsGroupMember =>
  ({ kind: "plugin", id, label });

export const SETTINGS_NAV_GROUPS: readonly SettingsNavGroup[] = [
  {
    icon: "UserRound",
    id: "account",
    label: "Account",
    members: [section("account"), section("analytics"), section("leaderboard"), section("referrals")],
  },
  {
    icon: "Settings",
    id: "general",
    label: "General",
    members: [
      section("general"),
      section("browser"),
      section("files"),
      plugin("push-notifications", "Notifications"),
      plugin("keep-awake", "Keep Awake"),
      section("changelog"),
    ],
  },
  {
    icon: "Bot",
    id: "agents",
    label: "Agents",
    members: [
      plugin("accounts", "Accounts"),
      section("providers"),
      section("defaults"),
      section("limits"),
    ],
  },
  {
    icon: "Edit",
    id: "instructions",
    label: "Prompts",
    members: [
      plugin("custom-instructions", "Custom instructions"),
      section("system-prompt"),
      section("feature-prompts"),
      plugin("cloudroom-guide", "Cloudroom guide"),
    ],
  },
  {
    icon: "Cloud",
    id: "cloud",
    label: "Cloud",
    members: [section("cloud-environment"), plugin("repo-sync", "RepoSync"), section("auto-delete"), section("thread-access")],
  },
  {
    icon: "Laptop",
    id: "machines",
    label: "Machines",
    members: [section("machines"), plugin("connect", "Cloudroom Connect")],
  },
  {
    icon: "FolderGit",
    id: "projects",
    label: "Projects",
    members: [section("projects"), section("import"), section("export"), section("archived")],
  },
  {
    icon: "Palette",
    id: "appearance",
    label: "Appearance",
    members: [section("appearance")],
  },
  {
    icon: "SlidersHorizontal",
    id: "keyboard",
    label: "Keyboard",
    members: [section("keyboard")],
  },
  {
    icon: "ElectricPlugs",
    id: "plugins",
    label: "Plugins",
    members: [
      section("plugins", "Installed"),
      section("marketplaces", "Marketplaces"),
    ],
  },
];

/** Plugins with their settings right on the General page, under this title. Their own address opens it there. */
export const GENERAL_PAGE_PLUGINS: ReadonlyMap<string, string> = new Map([
  ["streamer-mode", "Streamer mode"],
]);

/** The Settings group a plugin's settings open in, like General for Notifications. */
export function pluginSettingsGroup(
  pluginId: string,
): SettingsNavGroup | undefined {
  return SETTINGS_NAV_GROUPS.find((group) =>
    GENERAL_PAGE_PLUGINS.has(pluginId)
      ? group.id === "general"
      : group.members.some(
          (member) => member.kind === "plugin" && member.id === pluginId,
        ),
  );
}

export function pluginHasSettingsTab(pluginId: string): boolean {
  return pluginSettingsGroup(pluginId) !== undefined;
}

export function findSettingsNavGroup(
  activeSection: SettingsSectionId | null,
  activePluginId: string | null,
): SettingsNavGroup {
  const group = SETTINGS_NAV_GROUPS.find((candidate) =>
    candidate.members.some((member) =>
      activePluginId !== null
        ? member.kind === "plugin" && member.id === activePluginId
        : member.kind === "section" && member.id === activeSection,
    ),
  );
  return (
    group ?? SETTINGS_NAV_GROUPS.find((candidate) => candidate.id === "general")!
  );
}

export function getSettingsGroupLinks(
  group: SettingsNavGroup,
  state: SettingsNavLinkState,
): SettingsNavLink[] {
  return group.members.flatMap((member): SettingsNavLink[] => {
    if (member.kind === "section") {
      const available = state.sections.find((entry) => entry.id === member.id);
      return available
        ? [
            {
              active:
                state.activePluginId === null &&
                state.activeSection === member.id,
              key: member.id,
              label: member.label ?? available.label,
              to: getSettingsSectionRoutePath(member.id),
            },
          ]
        : [];
    }
    // A plugin that is off has no tab, except while its own page is open.
    return state.activePluginId === member.id ||
      state.pluginEntries.some((entry) => entry.id === member.id)
      ? [
          {
            active: state.activePluginId === member.id,
            key: member.id,
            label: member.label,
            to: getPluginConfigurationRoutePath({ pluginId: member.id }),
          },
        ]
      : [];
  });
}
