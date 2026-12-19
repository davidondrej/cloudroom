// What a popup says before it installs or updates a plugin. The server fills it in for what an agent asks for, and the
// app for what a person clicks, so both popups use the same words and the same full account.
import {
  CURATED_PLUGIN_MARKETPLACE_NAME,
  type PluginCatalogInstallPlan,
  type PluginCatalogResolvedSource,
} from "./api/plugins.js";

export interface DetailRow {
  label: string;
  value: string;
}

/**
 * What the popup says first about a plugin. The name, description and icon are its author's own words.
 * The rest is worked out here, and the rows stay the full account.
 */
export interface DescribedPlugin {
  name: string;
  what: string | null;
  icon: string | null;
  iconUrl: string | null;
  source: string;
  /**
   * null: nothing to add, because the user already installed it, or `source` already says it is Cloudroom's own.
   * A local folder says false, so its own description can't claim a review.
   */
  reviewed: boolean | null;
}

/** What a plugin says about itself. */
export interface PluginWords {
  name: string;
  description?: string | null;
  icon?: string | null;
  iconUrl?: string | null;
}

type Pairs = Array<[label: string, value: string | undefined | null]>;
type BundledPlan = Extract<PluginCatalogInstallPlan, { kind: "bundled" }>;
type ListedPlan = Extract<PluginCatalogInstallPlan, { kind: "marketplace" }>;

/** The rows that have a value. */
export const detailRows = (pairs: Pairs): DetailRow[] =>
  pairs.flatMap(([label, value]) => (value ? [{ label, value }] : []));

/** An author's text on one line, without hidden characters or ones that reorder it. */
export function authorText(value: string, max: number): string {
  const text = [
    ...value
      .replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\s]+/gu, " ")
      .trim(),
  ];
  return text.length > max
    ? `${text
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : text.join("");
}

export function describedPlugin(
  words: PluginWords,
  source: string,
  reviewed: boolean | null,
): DescribedPlugin {
  const description = authorText(words.description ?? "", 400);
  return {
    name: authorText(words.name, 60) || "Unnamed plugin",
    // The popup has room for one sentence.
    what: (/^.+?\.(?=\s|$)/u.exec(description)?.[0] ?? description) || null,
    icon: words.icon ?? null,
    iconUrl: words.iconUrl ?? null,
    source,
    reviewed,
  };
}

export const shortVersion = (version: string): string =>
  /^[0-9a-f]{12,}$/iu.test(version) ? version.slice(0, 7) : version;

/** Where a marketplace listing comes from: its author, the exact version, and the marketplace when it isn't ours. */
export function listedPluginSource(plan: ListedPlan): string {
  const { resolvedSource } = plan;
  const version =
    resolvedSource.kind === "git"
      ? resolvedSource.resolvedCommit
      : resolvedSource.resolvedVersion;
  return [
    `by ${authorText(plan.author.name, 40)}`,
    ...(version === undefined ? [] : [shortVersion(version)]),
    ...(plan.marketplace === CURATED_PLUGIN_MARKETPLACE_NAME
      ? []
      : [authorText(plan.marketplaceDisplayName, 40)]),
  ].join(" · ");
}

const sourcePairs = (source: PluginCatalogResolvedSource): Pairs =>
  source.kind === "npm"
    ? [
        ["npm package", source.package],
        ["version", source.resolvedVersion ?? source.range ?? source.tag],
        ["registry", source.registry],
        ["not resolved", source.unresolvedReason],
      ]
    : [
        ["repository", source.url],
        ["subdirectory", source.subdir],
        ["ref", source.ref ?? source.range],
        ["tag", source.resolvedTag],
        ["commit", source.resolvedCommit],
        ["not resolved", source.unresolvedReason],
      ];

/** The full account of a catalog plugin. Only bundled plugins are reviewed: anyone can publish to Cloudroom's own
 *  catalog (room-cli plugin publish). */
export const catalogPluginRows = (
  plan:
    | Pick<BundledPlan, "kind" | "displayName" | "entryId" | "source">
    | ListedPlan,
): DetailRow[] =>
  detailRows([
    ["plugin", plan.displayName],
    ["catalog entry", plan.entryId],
    ...(plan.kind === "bundled"
      ? ([
          ["marketplace", "bundled with Cloudroom"],
          ["reviewed", "by Cloudroom"],
          ["source", plan.source],
        ] satisfies Pairs)
      : ([
          [
            "marketplace",
            `${plan.marketplaceDisplayName} (${plan.marketplace})`,
          ],
          [
            "reviewed",
            plan.marketplace === CURATED_PLUGIN_MARKETPLACE_NAME
              ? "no: anyone can list a plugin in this catalog"
              : "no: a third-party marketplace",
          ],
          ["author", plan.author.name],
          ...sourcePairs(plan.resolvedSource),
        ] satisfies Pairs)),
  ]);
