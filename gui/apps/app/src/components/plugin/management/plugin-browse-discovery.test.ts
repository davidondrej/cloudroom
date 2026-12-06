import { describe, expect, it } from "vitest";
import type { PluginCatalogSearchEntry } from "@/hooks/queries/plugin-catalog-queries";
import { makePluginListItem } from "@/test/fixtures/plugins";
import {
  filterPluginRows,
  groupPluginRows,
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

  it("groups by catalog category order, then uncategorized, then local", () => {
    expect(
      groupPluginRows(rows).map((group) => [
        group.label,
        group.rows.map((row) => row.pluginId),
      ]),
    ).toEqual([
      ["Themes & Appearance", ["theme"]],
      ["Code & Reviews", ["github"]],
      ["More plugins", ["loose"]],
      ["Your plugins", ["my-tool"]],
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
});
