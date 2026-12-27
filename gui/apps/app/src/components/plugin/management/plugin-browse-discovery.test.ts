import { describe, expect, it } from "vitest";
import type { PluginCatalogSearchEntry } from "@/hooks/queries/plugin-catalog-queries";
import { makePluginListItem } from "@/test/fixtures/plugins";
import {
  filterPluginRows,
  groupPluginRows,
  installedPluginSections,
  pluginListRows,
  searchPluginRows,
} from "./plugin-browse-discovery";

function entry(
  id: string,
  overrides: Partial<PluginCatalogSearchEntry> = {},
): PluginCatalogSearchEntry {
  return {
    entryId: id,
    pluginId: id,
    displayName: id,
    description: `${id} description`,
    icon: null,
    iconUrl: null,
    iconTinted: false,
    categoryId: "thread-content",
    category: "Thread Content",
    screenshots: [],
    collections: [],
    source: `builtin:${id}`,
    repositoryUrl: null,
    marketplace: "room-official",
    marketplaceDisplayName: "Cloudroom Official",
    publisherKey: "room-official",
    publisherLabel: "Cloudroom Official",
    official: true,
    author: null,
    installed: false,
    installs: null,
    compatible: true,
    incompatibleReason: null,
    ...overrides,
  };
}

describe("plugin list rows", () => {
  const github = entry("github", {
    categoryId: "code-and-reviews",
    category: "Code & Reviews",
    installed: true,
  });
  const theme = entry("theme", {
    categoryId: "themes-and-appearance",
    category: "Themes & Appearance",
  });
  const loose = entry("loose", { categoryId: undefined, category: undefined });
  const plugins = [
    makePluginListItem({
      id: "github",
      updateState: { availableVersion: "0.3.0" },
    }),
    makePluginListItem({ id: "my-tool", name: "My tool" }),
  ];
  const rows = pluginListRows([github, theme, loose], plugins);

  it("joins catalog entries with installed plugins and keeps local ones", () => {
    expect(
      rows.map((row) => [row.pluginId, row.installed, row.plugin?.id ?? null]),
    ).toEqual([
      ["github", true, "github"],
      ["theme", false, null],
      ["loose", false, null],
      ["my-tool", true, "my-tool"],
    ]);
  });

  it("groups by catalog category order, then uncategorized, preinstalled builtins, and local", () => {
    const withBackupLogin = pluginListRows(
      [github, theme, loose],
      [
        ...plugins,
        makePluginListItem({
          id: "backup-login",
          name: "Backup Login",
          provenance: "builtin",
          enabled: false,
          defaultEnabled: false,
        }),
      ],
    );
    expect(
      groupPluginRows(withBackupLogin).map((group) => [
        group.label,
        group.rows.map((row) => row.pluginId),
      ]),
    ).toEqual([
      ["Themes & Appearance", ["theme"]],
      ["Code & Reviews", ["github"]],
      ["More plugins", ["loose"]],
      ["Preinstalled", ["backup-login"]],
      ["Your plugins", ["my-tool"]],
    ]);
  });

  it("splits installed plugins into user-added/enabled (most recent first) and preinstalled", () => {
    const installedRows = pluginListRows(
      [
        entry("snippets", { installed: true }),
        entry("wallpaper", { installed: true }),
        entry("director", { installed: true }),
        entry("skill-cleanup", { installed: true }),
      ],
      [
        makePluginListItem({
          id: "snippets",
          name: "Snippets",
          provenance: "builtin",
          enabled: true,
          defaultEnabled: true,
          changedAt: 500,
        }),
        makePluginListItem({
          id: "wallpaper",
          name: "Wallpaper",
          provenance: "builtin",
          enabled: false,
          defaultEnabled: true,
          changedAt: 900,
        }),
        makePluginListItem({
          id: "director",
          name: "Director",
          provenance: "builtin",
          enabled: true,
          defaultEnabled: false,
          changedAt: 300,
        }),
        makePluginListItem({
          id: "backup-login",
          name: "Backup Login",
          provenance: "builtin",
          enabled: false,
          defaultEnabled: false,
          changedAt: 400,
        }),
        makePluginListItem({
          id: "skill-cleanup",
          name: "Skill Cleanup",
          provenance: "catalog",
          enabled: true,
          defaultEnabled: false,
          changedAt: 200,
        }),
        makePluginListItem({
          id: "my-tool",
          name: "My tool",
          provenance: "direct",
          enabled: true,
          changedAt: 600,
        }),
      ],
    );

    const sections = installedPluginSections(installedRows);
    expect(sections.user.map((row) => row.pluginId)).toEqual([
      "my-tool",
      "director",
      "skill-cleanup",
    ]);
    expect(sections.preinstalled.map((row) => row.pluginId)).toEqual([
      "snippets",
      "backup-login",
      "wallpaper",
    ]);
  });

  it("filters by installed, updates, and search text", () => {
    const ids = (filtered: typeof rows) => filtered.map((row) => row.pluginId);
    expect(ids(filterPluginRows(rows, "installed", ""))).toEqual([
      "github",
      "my-tool",
    ]);
    expect(ids(filterPluginRows(rows, "updates", ""))).toEqual(["github"]);
    expect(ids(filterPluginRows(rows, "all", "THEMES"))).toEqual(["theme"]);
  });

  it("ranks Cloudroom and camelCase name matches above third-party description matches", () => {
    const repoSync = entry("repo-sync", {
      displayName: "RepoSync",
      description: "Keep repositories in sync across machines.",
      categoryId: "cloud-and-remote",
      category: "Cloud & Remote",
    });
    const cloudroomCommunity = entry("repo-watch", {
      displayName: "Repo Watch",
      description: "Watch repository changes.",
      marketplace: "bb-community",
      marketplaceDisplayName: "Cloudroom Community",
      publisherLabel: "Cloudroom Community",
      official: false,
    });
    const bbNameMatch = entry("mono-repo", {
      displayName: "MonoRepo",
      description: "Monorepo helpers.",
      marketplace: "bb-community",
      marketplaceDisplayName: "BB Community",
      publisherLabel: "BB Community",
      official: false,
    });
    const bbReportsMatch = entry("notify-feed", {
      displayName: "Notify Feed",
      description: "Daily reports for agent runs.",
      marketplace: "bb-community",
      marketplaceDisplayName: "BB Community",
      publisherLabel: "BB Community",
      official: false,
    });
    const bbMidWord = entry("prepopulate", {
      displayName: "Prepopulate",
      description: "Prepopulate prompts automatically.",
      marketplace: "bb-community",
      marketplaceDisplayName: "BB Community",
      publisherLabel: "BB Community",
      official: false,
    });
    const searchRows = pluginListRows(
      [bbMidWord, bbReportsMatch, bbNameMatch, cloudroomCommunity, repoSync],
      [],
    );

    const byRepo = searchPluginRows(searchRows, "all", "repo");
    expect(byRepo.hasStrongCloudroomMatch).toBe(true);
    expect(byRepo.cloudroom.map((row) => row.pluginId)).toEqual([
      "repo-sync",
      "repo-watch",
    ]);
    expect(byRepo.thirdParty.map((row) => row.pluginId)).toEqual([
      "mono-repo",
      "notify-feed",
    ]);

    expect(
      searchPluginRows(searchRows, "all", "repo sync").cloudroom.map(
        (row) => row.pluginId,
      ),
    ).toEqual(["repo-sync"]);
    expect(
      searchPluginRows(searchRows, "all", "reposync").cloudroom.map(
        (row) => row.pluginId,
      ),
    ).toEqual(["repo-sync"]);
  });

  it("handles typos, stop words, suffixes, shorthand, exact community titles, and third-party exact matches", () => {
    const snippets = entry("snippets", {
      displayName: "Snippets",
      description: "Save and expand text snippets.",
    });
    const wallpaper = entry("wallpaper", {
      displayName: "Wallpaper",
      description: "Set a custom background image behind chats.",
    });
    const streamerMode = entry("streamer-mode", {
      displayName: "Streamer mode",
      description: "Hide secrets and API keys on screen.",
    });
    const threadTools = entry("thread-tools", {
      displayName: "Thread Helper",
      description: "Move with arrows in threads.",
    });
    const threadArrows = entry("thread-arrows", {
      displayName: "Thread Arrows",
      description: "Reorder threads in the sidebar.",
      marketplace: "bb-community",
      marketplaceDisplayName: "Cloudroom Community",
      publisherLabel: "Cloudroom Community",
      official: false,
    });
    const thirdPartyGit = entry("git", {
      displayName: "Git",
      description: "Git shortcuts.",
      marketplace: "bb-community",
      marketplaceDisplayName: "BB Community",
      publisherLabel: "BB Community",
      official: false,
    });
    const officialGithub = entry("github", {
      displayName: "GitHub",
      description: "Pull requests and issues.",
    });

    const allRows = pluginListRows(
      [
        snippets,
        wallpaper,
        streamerMode,
        threadTools,
        threadArrows,
        thirdPartyGit,
        officialGithub,
      ],
      [],
    );

    // 1-edit typo tolerance
    expect(
      searchPluginRows(allRows, "all", "snipets").cloudroom.map(
        (row) => row.pluginId,
      ),
    ).toEqual(["snippets"]);
    expect(
      searchPluginRows(allRows, "all", "walpaper").cloudroom.map(
        (row) => row.pluginId,
      ),
    ).toEqual(["wallpaper"]);

    // Stop words + natural language ("my", "plugin")
    expect(
      searchPluginRows(allRows, "all", "hide my secrets plugin").cloudroom.map(
        (row) => row.pluginId,
      ),
    ).toEqual(["streamer-mode"]);

    // Suffix & anchored word shorthand
    expect(
      searchPluginRows(allRows, "all", "paper").cloudroom.map(
        (row) => row.pluginId,
      ),
    ).toEqual(["wallpaper"]);
    expect(
      searchPluginRows(allRows, "all", "snpt").cloudroom.map(
        (row) => row.pluginId,
      ),
    ).toEqual(["snippets"]);

    // Exact Cloudroom Community title beats partial Official match
    expect(
      searchPluginRows(allRows, "all", "thread arrows").cloudroom.map(
        (row) => row.pluginId,
      ),
    ).toEqual(["thread-arrows", "thread-tools"]);

    // Exact third-party title is not auto-folded behind Cloudroom prefix match
    const gitSearch = searchPluginRows(allRows, "all", "git");
    expect(gitSearch.cloudroom.map((row) => row.pluginId)).toEqual(["github"]);
    expect(gitSearch.thirdParty.map((row) => row.pluginId)).toEqual(["git"]);
    expect(gitSearch.hasStrongCloudroomMatch).toBe(false);
  });
});
