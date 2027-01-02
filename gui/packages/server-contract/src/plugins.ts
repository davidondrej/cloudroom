import {
  pluginCatalogCategoryIdSchema,
  pluginMarketplaceCollectionIdSchema,
  pluginMarketplaceCollectionPluginIdSchema,
  jsonValueSchema,
} from "@cloudroom/domain";
import { count, flag, nonEmpty, num, text } from "@cloudroom/domain/shapes";
import { z } from "zod";

const ok = z.literal(true);
const orNull = text.nullable();
const maybe = text.optional();
const maybeFlag = flag.optional();
const maybeNum = num.optional();
const jsonValues = z.record(text, jsonValueSchema);

const updateOutcome = z.enum([
  "current",
  "update-available",
  "pinned",
  "incompatible",
  "unavailable",
]);
const versionLabel = z.object({ version: text, display: text });

export const pluginUpdateCheckEntrySchema = z.object({
  id: text,
  outcome: updateOutcome,
  devMode: ok.optional(),
  installed: versionLabel,
  candidate: versionLabel.optional(),
  blocked: z.object({ version: text, reasons: z.array(text) }).optional(),
  detail: maybe,
});
export type PluginUpdateCheckEntry = z.infer<
  typeof pluginUpdateCheckEntrySchema
>;
export const pluginUpdateCheckRequestSchema = z.strictObject({
  id: nonEmpty.optional(),
});
export const pluginUpdateCheckResponseSchema = z.object({
  results: z.array(pluginUpdateCheckEntrySchema),
});

export const pluginApplyUpdateRequestSchema = z.strictObject({});
export const pluginApplyUpdateResultSchema = z.object({
  applied: flag,
  from: versionLabel,
  to: versionLabel.optional(),
  outcome: z.enum(["current", "updated", "rolled-back"]),
  detail: maybe,
});
export type PluginApplyUpdateResult = z.infer<
  typeof pluginApplyUpdateResultSchema
>;

export const pluginSourceDetailSchema = z.object({
  requested: text,
  resolved: text,
  subdirectory: maybe,
  range: maybe,
  tagPrefix: maybe,
  resolvedTag: maybe,
  integrity: maybe,
  registry: maybe,
  engines: z.object({
    room: maybe,
    roomPluginSdk: maybe,
    bb: maybe,
    bbPluginSdk: maybe,
  }),
  installedAt: maybeNum,
  history: z.array(z.object({ version: text, activatedAt: num })),
});
export type PluginSourceDetail = z.infer<typeof pluginSourceDetailSchema>;

const category = {
  categoryId: pluginCatalogCategoryIdSchema.optional(),
  category: maybe,
};
const dates = {
  publishedAt: text.datetime({ offset: true }).optional(),
  updatedAt: text.datetime({ offset: true }).optional(),
};
const memberships = z.array(
  z.object({ id: pluginMarketplaceCollectionIdSchema, rank: count }),
);

export const installedPluginSchema = z.object({
  id: text,
  source: text,
  rootDir: text,
  version: text,
  provenance: z.enum(["builtin", "direct", "catalog"]),
  isOrphanedBuiltin: flag,
  catalogEntryId: maybe,
  catalogMarketplaceName: maybe,
  publisherLabel: orNull.default(null),
  sourceDisplay: text,
  updateState: z.object({
    outcome: updateOutcome.optional(),
    detail: maybe,
    availableVersion: maybe,
    blockedVersion: maybe,
    blockedReasons: z.array(text).optional(),
    lastCheckAt: maybeNum,
    lastFailure: z.object({ version: text, at: num, detail: text }).optional(),
  }),
  enabled: flag,
  /** When the user last installed, updated, toggled, or reconfigured it. Older servers omit it. */
  changedAt: maybeNum,
  alwaysEnabled: flag.default(false),
  /** Whether a preinstalled plugin starts enabled. Older servers omit it. */
  defaultEnabled: maybeFlag,
  /** Whether it ever ran on this computer. Only sent for Director. */
  ranBefore: maybeFlag,
  description: orNull,
  name: orNull,
  ...category,
  screenshots: z.array(text),
  collections: memberships,
  ...dates,
  icon: orNull,
  iconUrl: orNull,
  status: z.enum([
    "starting",
    "running",
    "error",
    "incompatible",
    "missing",
    "disabled",
    "degraded",
    "needs-configuration",
  ]),
  statusDetail: orNull,
  handlerStats: z.object({
    count: num,
    totalMs: num,
    maxMs: num,
    errorCount: num,
  }),
  services: z.array(
    z.object({ name: text, state: z.enum(["running", "backoff", "stopped"]) }),
  ),
  schedules: z.array(
    z.object({
      name: text,
      cron: text,
      nextRunAt: num,
      lastRunAt: num.nullable(),
      lastStatus: z.enum(["running", "ok", "error"]).nullable(),
      lastError: orNull,
    }),
  ),
  cliCommand: z.object({ name: text, summary: text }).nullable(),
  capabilities: z
    .array(
      z.object({
        kind: z.enum(["skill", "theme", "agent-tool", "thread-integration"]),
        id: text,
        label: text,
        detail: orNull,
      }),
    )
    .default([]),
  hasSettings: flag,
  app: z.object({
    hasApp: flag,
    bundle: z
      .object({
        jsUrl: text,
        cssUrl: orNull,
        jsBytes: count,
        hash: text,
        sdkMajor: num,
        sdkVersion: text,
        compatible: flag,
      })
      .nullable(),
  }),
  logoUrl: orNull,
  logoDarkUrl: orNull,
  providerIds: z.array(text),
  icons: z.record(text, text),
});
export type InstalledPlugin = z.infer<typeof installedPluginSchema>;
export type PluginRuntimeStatus = InstalledPlugin["status"];
export type PluginHandlerStats = InstalledPlugin["handlerStats"];
export type PluginCapabilitySummary = InstalledPlugin["capabilities"];
export type PluginCapability = PluginCapabilitySummary[number];

export const pluginListResponseSchema = z.object({
  plugins: z.array(installedPluginSchema),
});
export type PluginListResponse = z.infer<typeof pluginListResponseSchema>;
export type PluginReloadResponse = { ok: true } & PluginListResponse;

export const pluginRemoveResponseSchema = z.object({ ok });
export type PluginRemoveResponse = z.infer<typeof pluginRemoveResponseSchema>;

const sourceSelection = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("root") }),
  z.strictObject({ kind: z.literal("subdirectory"), path: nonEmpty }),
  z.strictObject({ kind: z.literal("entry"), name: nonEmpty }),
]);
export type PluginSourceSelection = z.infer<typeof sourceSelection>;
export const ROOT_PLUGIN_SOURCE_SELECTION: PluginSourceSelection = {
  kind: "root",
};

export const pluginInstallRequestSchema = z.strictObject({
  source: nonEmpty,
  selection: sourceSelection.default(ROOT_PLUGIN_SOURCE_SELECTION),
});

const base = { label: nonEmpty, description: nonEmpty.optional() };

export const pluginSettingDescriptorSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...base,
    type: z.literal("string"),
    secret: ok.optional(),
    experimental_multiline: maybeFlag,
    default: maybe,
  }),
  z.strictObject({ ...base, type: z.literal("boolean"), default: maybeFlag }),
  z.strictObject({ ...base, type: z.literal("number"), default: maybeNum }),
  z.strictObject({
    ...base,
    type: z.literal("select"),
    options: z.array(nonEmpty).min(1),
    experimental_optionLabels: z.record(nonEmpty, nonEmpty).optional(),
    default: maybe,
  }),
  z.strictObject({ ...base, type: z.literal("project"), default: maybe }),
]);
export type PluginSettingDescriptor = z.infer<
  typeof pluginSettingDescriptorSchema
>;

export const pluginSettingsResponseSchema = z.object({
  ok,
  schema: z.record(text, pluginSettingDescriptorSchema),
  values: jsonValues,
});
export type PluginSettingsResponse = z.infer<
  typeof pluginSettingsResponseSchema
>;
export const pluginSettingsUpdateRequestSchema = z.strictObject({
  values: jsonValues,
});

export const pluginSafeModeRequestSchema = z.strictObject({ enabled: flag });
export const pluginSafeModeResponseSchema = z.object({ enabled: flag });
export type PluginSafeModeResponse = z.infer<
  typeof pluginSafeModeResponseSchema
>;
export const pluginSafeModeUpdateResponseSchema = z.object({
  enabled: flag,
  problems: z.array(text),
});
export type PluginSafeModeUpdateResponse = z.infer<
  typeof pluginSafeModeUpdateResponseSchema
>;

export const pluginTokenRequestSchema = z.strictObject({
  rotate: flag.optional().default(false),
});
export const pluginTokenResponseSchema = z.object({ ok, token: text });
export type PluginTokenResponse = z.infer<typeof pluginTokenResponseSchema>;

export const pluginCatalogStatusSchema = z.object({
  pluginCount: num,
  includedPluginCount: num,
  optionalPluginCount: num,
});
export type PluginCatalogStatus = z.infer<typeof pluginCatalogStatusSchema>;
export const pluginCatalogStatusResponseSchema = z.object({
  catalog: pluginCatalogStatusSchema,
});

const author = z.object({
  name: text,
  github: orNull.default(null),
  url: orNull,
});
export type PluginCatalogAuthor = z.infer<typeof author>;

const compatibility = { compatible: flag, incompatibleReason: orNull };

export const pluginCatalogSearchResultSchema = z.object({
  entryId: text,
  pluginId: text,
  displayName: text,
  description: text,
  icon: orNull,
  iconUrl: orNull,
  iconTinted: flag.default(false),
  ...category,
  tags: z.array(text).default([]),
  screenshots: z.array(text).default([]),
  overview: maybe,
  collections: memberships.default([]),
  ...dates,
  source: text,
  repositoryUrl: orNull.default(null),
  marketplace: text,
  marketplaceDisplayName: text,
  publisherKey: text,
  publisherLabel: text,
  official: flag,
  author: author.nullable(),
  installed: flag,
  installs: count.nullable().default(null),
  ...compatibility,
});
export type PluginCatalogSearchResult = z.infer<
  typeof pluginCatalogSearchResultSchema
>;
export type PluginCatalogCollectionMembership =
  PluginCatalogSearchResult["collections"][number];

export const pluginCatalogSearchResponseSchema = z.object({
  results: z.array(pluginCatalogSearchResultSchema),
  collections: z.array(
    z.object({
      id: pluginMarketplaceCollectionIdSchema,
      displayName: text,
      pluginIds: z.array(pluginMarketplaceCollectionPluginIdSchema),
    }),
  ),
});
export type PluginCatalogSearchResponse = z.infer<
  typeof pluginCatalogSearchResponseSchema
>;
export type PluginCatalogCollection =
  PluginCatalogSearchResponse["collections"][number];

const resolvedSource = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("npm"),
    package: text,
    range: maybe,
    tag: maybe,
    registry: maybe,
    resolvedVersion: maybe,
    resolvedIntegrity: maybe,
    unresolvedReason: maybe,
  }),
  z.strictObject({
    kind: z.literal("git"),
    url: text,
    subdir: maybe,
    ref: maybe,
    range: maybe,
    tagPrefix: maybe,
    resolvedTag: maybe,
    resolvedCommit: maybe,
    unresolvedReason: maybe,
  }),
]);
export type PluginCatalogResolvedSource = z.infer<typeof resolvedSource>;

export const pluginMarketplaceNameSchema = nonEmpty
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/u);

export const pluginCatalogInstallRequestSchema = z.strictObject({
  entryId: nonEmpty,
  marketplace: pluginMarketplaceNameSchema.optional(),
  confirmedSource: resolvedSource.optional(),
});

const planned = { entryId: text, pluginId: text, displayName: text };

export const pluginCatalogInstallPlanResponseSchema = z.object({
  plan: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("bundled"),
      ...planned,
      source: text,
      ...compatibility,
    }),
    z.object({
      kind: z.literal("marketplace"),
      ...planned,
      marketplace: text,
      marketplaceDisplayName: text,
      official: flag,
      author,
      source: text,
      resolvedSource,
      ...compatibility,
    }),
  ]),
});
export type PluginCatalogInstallPlan = z.infer<
  typeof pluginCatalogInstallPlanResponseSchema
>["plan"];

const marketplace = z.object({
  name: text,
  displayName: text,
  description: orNull,
  official: flag,
  sourceKind: z.enum(["https", "git", "path"]),
  source: text,
  resolvedCommit: orNull,
  entryCount: num,
  lastRefreshAt: num.nullable(),
  lastAttemptAt: num.nullable(),
  lastError: orNull,
});
export type PluginMarketplace = z.infer<typeof marketplace>;

export const pluginMarketplaceListResponseSchema = z.object({
  marketplaces: z.array(marketplace),
});
export const pluginMarketplaceAddRequestSchema = z.strictObject({
  source: nonEmpty,
});
export const pluginMarketplaceMutationResponseSchema = z.object({
  ok,
  marketplace,
});
export const pluginMarketplaceRemoveResponseSchema = z.object({
  ok,
  convertedPluginIds: z.array(text),
});
export const pluginMarketplaceRefreshRequestSchema = z.strictObject({
  name: pluginMarketplaceNameSchema.optional(),
});
export const pluginMarketplaceRefreshResponseSchema = z.object({
  results: z.array(
    z.object({ name: text, ok: flag, error: orNull, marketplace }),
  ),
});
export type PluginMarketplaceRefreshResult = z.infer<
  typeof pluginMarketplaceRefreshResponseSchema
>["results"][number];

export const pluginRpcDiscoveryQuerySchema = z.object({
  pluginId: nonEmpty.optional(),
  method: nonEmpty.optional(),
});
export type PluginRpcDiscoveryQuery = z.infer<
  typeof pluginRpcDiscoveryQuerySchema
>;
export const pluginRpcDiscoveryResponseSchema = z.array(
  z.object({
    pluginId: nonEmpty,
    displayName: nonEmpty,
    method: nonEmpty,
    registrationDescription: orNull,
    methodDescription: orNull,
    inputSchema: jsonValues,
    outputSchema: jsonValues,
  }),
);
export type PublishedPluginRpcMethod = z.infer<
  typeof pluginRpcDiscoveryResponseSchema
>[number];

export const CURATED_PLUGIN_MARKETPLACE_NAME = "bb-community";

export interface DetailRow {
  label: string;
  value: string;
}
type Pairs = Array<[label: string, value: string | undefined | null]>;

/** What the popup says first about a plugin. The name, description and icon are its author's own words. */
export interface DescribedPlugin {
  name: string;
  what: string | null;
  icon: string | null;
  iconUrl: string | null;
  source: string;
  /**
   * null: nothing to add, because the user already installed it, or `source`
   * already says it is Cloudroom's own. A local folder says false, so its own
   * description can't claim a review.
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

/** The rows that have a value. */
export const detailRows = (pairs: Pairs): DetailRow[] =>
  pairs.flatMap(([label, value]) => (value ? [{ label, value }] : []));

/** An author's text on one line, without hidden characters or ones that reorder it. */
export function authorText(value: string, max: number): string {
  const chars = [
    ...value
      .replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\s]+/gu, " ")
      .trim(),
  ];
  if (chars.length <= max) return chars.join("");
  return `${chars
    .slice(0, max - 1)
    .join("")
    .trimEnd()}…`;
}

export function describedPlugin(
  words: PluginWords,
  source: string,
  reviewed: boolean | null,
): DescribedPlugin {
  const description = authorText(words.description ?? "", 400);
  const [firstSentence] = /^.+?\.(?=\s|$)/u.exec(description) ?? [description];
  return {
    name: authorText(words.name, 60) || "Unnamed plugin",
    // The popup has room for one sentence.
    what: firstSentence || null,
    icon: words.icon ?? null,
    iconUrl: words.iconUrl ?? null,
    source,
    reviewed,
  };
}

export const shortVersion = (version: string): string =>
  /^[0-9a-f]{12,}$/iu.test(version) ? version.slice(0, 7) : version;

type ListedPlan = Extract<PluginCatalogInstallPlan, { kind: "marketplace" }>;
type BundledPlan = Extract<PluginCatalogInstallPlan, { kind: "bundled" }>;

/** A listing's author, exact version, and marketplace when it isn't ours. */
export function listedPluginSource(plan: ListedPlan): string {
  const { resolvedSource: source } = plan;
  const version =
    source.kind === "git" ? source.resolvedCommit : source.resolvedVersion;
  const parts = [`by ${authorText(plan.author.name, 40)}`];
  if (version !== undefined) parts.push(shortVersion(version));
  if (plan.marketplace !== CURATED_PLUGIN_MARKETPLACE_NAME)
    parts.push(authorText(plan.marketplaceDisplayName, 40));
  return parts.join(" · ");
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

/** Only bundled plugins are reviewed: anyone can publish to Cloudroom's own catalog. */
export function catalogPluginRows(
  plan:
    | Pick<BundledPlan, "kind" | "displayName" | "entryId" | "source">
    | ListedPlan,
): DetailRow[] {
  const entry: Pairs = [
    ["plugin", plan.displayName],
    ["catalog entry", plan.entryId],
  ];
  if (plan.kind === "bundled")
    return detailRows([
      ...entry,
      ["marketplace", "bundled with Cloudroom"],
      ["reviewed", "by Cloudroom"],
      ["source", plan.source],
    ]);
  const lister =
    plan.marketplace === CURATED_PLUGIN_MARKETPLACE_NAME
      ? "anyone can list a plugin in this catalog"
      : "a third-party marketplace";
  return detailRows([
    ...entry,
    ["marketplace", `${plan.marketplaceDisplayName} (${plan.marketplace})`],
    ["reviewed", `no: ${lister}`],
    ["author", plan.author.name],
    ...sourcePairs(plan.resolvedSource),
  ]);
}
