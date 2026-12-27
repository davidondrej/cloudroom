import { join } from "node:path";
import {
  MARKETPLACE_OVERVIEW_MAX_CHARS,
  marketplaceEntryV2Schema,
  pluginCatalogCategory,
  pluginMarketplaceCategorySchema,
  pluginMarketplaceCollectionSchema,
  stripGitUrlCredentials,
  type PluginMarketplaceCategory,
  type PluginMarketplaceCollection,
} from "@cloudroom/domain";
import * as semver from "@cloudroom/domain/semver";
import {
  pluginMarketplaceNameSchema,
  ROOT_PLUGIN_SOURCE_SELECTION,
  type PluginSourceSelection,
} from "@cloudroom/server-contract";
import { z } from "zod";
import {
  formatIssues,
  parseJsonDocument,
} from "../plugins/collection-manifest.js";
import {
  gitRangeSourceSpec,
  gitSemverTagName,
  normalizeGitTagPrefix,
  normalizePluginSubdirectory,
  parsePluginSource,
} from "../plugins/install-sources.js";
import { BUNDLED_MARKETPLACE_NAME } from "./bundled-marketplace-paths.js";

export { BUNDLED_MARKETPLACE_NAME } from "./bundled-marketplace-paths.js";

export const CLOUDROOM_MARKETPLACE_V1_SCHEMA_URL =
  "https://www.cloudroom.dev/marketplace/schemas/marketplace.schema.json";
export const CLOUDROOM_MARKETPLACE_V2_SCHEMA_URL =
  "https://www.cloudroom.dev/marketplace/schemas/marketplace-v2.schema.json";
export const MARKETPLACE_V1_SCHEMA_URL =
  "https://getbb.app/schemas/marketplace.schema.json";
export const MARKETPLACE_V2_SCHEMA_URL =
  "https://getbb.app/schemas/marketplace-v2.schema.json";

export const CLOUDROOM_MARKETPLACE_V2_URL =
  "https://marketplace.cloudroom.run/v2/marketplace.json";
export const LEGACY_CLOUDROOM_MARKETPLACE_V2_URL =
  "https://www.cloudroom.dev/marketplace/v2/marketplace.json";
export const CURATED_MARKETPLACE_V1_URL =
  "https://getbb.app/marketplace/v1/marketplace.json";
export const CURATED_MARKETPLACE_V2_URL =
  "https://getbb.app/marketplace/v2/marketplace.json";
export const BUILTIN_PUBLISHER_LABEL = "Cloudroom Official";

const KEBAB_RE = /^[a-z0-9][a-z0-9-]*$/u;
const TAG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const GITHUB_RE = /^[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}$/u;
const HOST_ICON_RE = /^[A-Za-z][A-Za-z0-9]*$/u;
const DIST_TAG_RE = /^[A-Za-z][A-Za-z0-9._-]*$/u;
const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/u;
const ICON_EXTS = [".svg", ".png", ".webp"] as const;
const DUMMY_BASE = "https://marketplace.invalid/";

const checked = (validate: (v: string) => void) =>
  z
    .string()
    .min(1)
    .superRefine((v, ctx) => {
      try {
        validate(v);
      } catch (e) {
        ctx.addIssue({
          code: "custom",
          message: e instanceof Error ? e.message : String(e),
        });
      }
    });

const httpsUrl = z
  .string()
  .min(1)
  .refine((v) => URL.canParse(v) && new URL(v).protocol === "https:", {
    message: "must be an https URL",
  });

const semverRange = z
  .string()
  .min(1)
  .refine((v) => semver.validRange(v) !== null, {
    message: "must be a valid semver range",
  });

const v1IconUrl = checked((v) => {
  if (SCHEME_RE.test(v) && !v.toLowerCase().startsWith("https:")) {
    throw new Error("must be an https URL");
  }
  let path: string;
  try {
    path = new URL(v, `${DUMMY_BASE}base/`).pathname.toLowerCase();
  } catch {
    throw new Error("is not a valid URL");
  }
  if (!ICON_EXTS.some((ext) => path.endsWith(ext))) {
    throw new Error(`must point at a ${ICON_EXTS.join(", ")} file`);
  }
});

const v1GitCommon = {
  url: httpsUrl,
  subdir: checked((v) => void normalizePluginSubdirectory(v)).optional(),
};

const v1SourceSchema = z.union([
  z
    .object({
      npm: z
        .object({
          package: checked((v) => {
            const p = parsePluginSource(`npm:${v}`);
            if (p.kind !== "npm" || p.name !== v || p.spec.length !== 0) {
              throw new Error("package name is ambiguous");
            }
          }),
          range: semverRange.optional(),
          tag: z.string().min(1).regex(DIST_TAG_RE).optional(),
          registry: httpsUrl.optional(),
        })
        .strict()
        .refine((n) => n.range === undefined || n.tag === undefined, {
          message: "range and tag are mutually exclusive",
        }),
    })
    .strict(),
  z
    .object({
      git: z
        .object({
          ...v1GitCommon,
          ref: checked((v) => {
            const p = parsePluginSource(`git:${DUMMY_BASE}plugin.git@${v}`);
            if (
              p.kind !== "git" ||
              p.selector.kind !== "ref" ||
              p.selector.ref !== v
            ) {
              throw new Error("git ref is ambiguous");
            }
          }),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      git: z
        .object({
          ...v1GitCommon,
          range: semverRange,
          tagPrefix: checked((v) => void normalizeGitTagPrefix(v)).optional(),
        })
        .strict(),
    })
    .strict(),
]);

const v1EntrySchema = z
  .object({
    id: z.string().regex(KEBAB_RE),
    displayName: z.string().min(1),
    description: z.string().min(1),
    icon: z.union([
      z.string().regex(HOST_ICON_RE, "must be a host icon name"),
      z.object({ url: v1IconUrl }).strict(),
    ]),
    tags: z.array(z.string().max(32).regex(TAG_RE)).max(10).optional(),
    author: z
      .object({
        name: z.string().min(1),
        github: z.string().regex(GITHUB_RE).optional(),
        url: httpsUrl.optional(),
      })
      .strict(),
    source: v1SourceSchema,
  })
  .strict();

const manifestV1Schema = z
  .object({
    $schema: z
      .union([
        z.literal(CLOUDROOM_MARKETPLACE_V1_SCHEMA_URL),
        z.literal(MARKETPLACE_V1_SCHEMA_URL),
      ])
      .optional(),
    schemaVersion: z.literal(1),
    name: pluginMarketplaceNameSchema,
    displayName: z.string().min(1),
    description: z.string().min(1).optional(),
    plugins: z.array(v1EntrySchema).superRefine((entries, ctx) => {
      const seen = new Set<string>();
      for (const [i, e] of entries.entries()) {
        if (seen.has(e.id)) {
          ctx.addIssue({
            code: "custom",
            path: [i, "id"],
            message: `duplicate plugin id "${e.id}"`,
          });
        }
        seen.add(e.id);
      }
    }),
  })
  .strict();

const manifestV2Schema = z.object({
  $schema: z
    .union([
      z.literal(CLOUDROOM_MARKETPLACE_V2_SCHEMA_URL),
      z.literal(MARKETPLACE_V2_SCHEMA_URL),
    ])
    .optional(),
  schemaVersion: z.literal(2),
  name: z.string().regex(KEBAB_RE),
  displayName: z.string().min(1),
  description: z.string().min(1).optional(),
  categories: z.array(pluginMarketplaceCategorySchema).optional(),
  collections: z.array(pluginMarketplaceCollectionSchema).optional(),
  plugins: z.array(marketplaceEntryV2Schema),
});

export type MarketplaceManifestV1 = z.infer<typeof manifestV1Schema>;
export type MarketplaceManifestV2 = z.infer<typeof manifestV2Schema>;
export type MarketplaceManifest = MarketplaceManifestV1 | MarketplaceManifestV2;
export type MarketplaceEntryV1 = MarketplaceManifestV1["plugins"][number];
export type MarketplaceEntryV2 = MarketplaceManifestV2["plugins"][number];
export type MarketplaceEntry = MarketplaceEntryV1 | MarketplaceEntryV2;
export type BundledMarketplaceEntry = MarketplaceEntryV2 & {
  source: Extract<MarketplaceEntryV2["source"], { bundled: object }>;
};

export interface MarketplaceCollectionMembership {
  id: string;
  rank: number;
}

export type MarketplaceIconBase =
  | { kind: "url"; manifestUrl: string }
  | { kind: "dir"; root: string };

export type MarketplaceIconLocation =
  | { kind: "remote"; url: string }
  | { kind: "local"; path: string; relativePath: string };

export function isBundledMarketplaceEntry(
  entry: MarketplaceEntry,
): entry is BundledMarketplaceEntry {
  return "bundled" in entry.source;
}

interface ManifestIndex {
  categories: ReadonlyMap<string, PluginMarketplaceCategory>;
  memberships: ReadonlyMap<string, readonly MarketplaceCollectionMembership[]>;
  collections: readonly PluginMarketplaceCollection[];
}

const indexCache = new WeakMap<MarketplaceManifest, ManifestIndex>();

function getIndex(manifest: MarketplaceManifest): ManifestIndex {
  const hit = indexCache.get(manifest);
  if (hit) return hit;
  const categories = new Map<string, PluginMarketplaceCategory>();
  const memberships = new Map<string, MarketplaceCollectionMembership[]>();
  const collections: PluginMarketplaceCollection[] = [];
  if (manifest.schemaVersion === 2) {
    for (const c of manifest.categories ?? []) categories.set(c.id, c);
    const ids = new Set(manifest.plugins.map((p) => p.id));
    for (const col of manifest.collections ?? []) {
      const pluginIds = col.pluginIds.filter((id) => ids.has(id));
      pluginIds.forEach((id, rank) => {
        const list = memberships.get(id) ?? [];
        list.push({ id: col.id, rank });
        memberships.set(id, list);
      });
      collections.push({ id: col.id, displayName: col.displayName, pluginIds });
    }
  }
  const built = { categories, memberships, collections };
  indexCache.set(manifest, built);
  return built;
}

export function curatedMarketplaceManifestUrls(configuredUrl: string): {
  primary: string;
  fallback: string | null;
} {
  const href = new URL(configuredUrl).toString();
  return href === CURATED_MARKETPLACE_V1_URL ||
    href === CURATED_MARKETPLACE_V2_URL
    ? {
        primary: CURATED_MARKETPLACE_V2_URL,
        fallback: CURATED_MARKETPLACE_V1_URL,
      }
    : { primary: href, fallback: null };
}

function cleanGitUrl(raw: string): string {
  const stripped = stripGitUrlCredentials(raw);
  if (!URL.canParse(stripped)) return stripped;
  const u = new URL(stripped);
  if (!u.username && !u.password) return stripped;
  u.username = "";
  u.password = "";
  return u.href;
}

function parseManifest(
  input: unknown,
  location: string,
  allowBundled: boolean,
  warn?: (message: string) => void,
): MarketplaceManifest {
  const version =
    typeof input === "object" && input !== null && "schemaVersion" in input
      ? input.schemaVersion
      : undefined;
  if (version !== undefined && version !== 1 && version !== 2) {
    throw new Error(
      `invalid ${location}: unknown schemaVersion ${JSON.stringify(version)}; supported values are 1 and 2`,
    );
  }

  const parsed = (
    version === 2 ? manifestV2Schema : manifestV1Schema
  ).safeParse(input);
  if (!parsed.success) {
    throw new Error(`invalid ${location}: ${formatIssues(parsed.error)}`);
  }

  if (!allowBundled) {
    const forbidden = parsed.data.plugins.find(isBundledMarketplaceEntry);
    if (forbidden) {
      throw new Error(
        `invalid ${location}: bundled source on entry "${forbidden.id}" is reserved for the built-in "${BUNDLED_MARKETPLACE_NAME}" marketplace and is not allowed in fetched or third-party documents`,
      );
    }
  }

  for (const entry of parsed.data.plugins) {
    if ("git" in entry.source) {
      entry.source.git.url = cleanGitUrl(entry.source.git.url);
    }
  }

  if (parsed.data.schemaVersion === 1) return parsed.data;

  const plugins = parsed.data.plugins.filter((entry) => {
    if ("bundled" in entry.source) return true;
    const range =
      "npm" in entry.source
        ? entry.source.npm.range
        : "range" in entry.source.git
          ? entry.source.git.range
          : undefined;
    if (range === undefined || semver.validRange(range) !== null) return true;
    warn?.(
      `marketplace entry "${entry.id}" was skipped because source range ${JSON.stringify(range)} is not valid semver`,
    );
    return false;
  });

  return plugins.length === parsed.data.plugins.length
    ? parsed.data
    : { ...parsed.data, plugins };
}

export const parseMarketplaceManifest = (
  input: unknown,
  location: string,
  warn?: (message: string) => void,
): MarketplaceManifest => parseManifest(input, location, false, warn);

export function parseBundledMarketplaceManifest(
  input: unknown,
  location: string,
): MarketplaceManifestV2 {
  const manifest = parseManifest(input, location, true);
  if (
    manifest.schemaVersion !== 2 ||
    manifest.name !== BUNDLED_MARKETPLACE_NAME
  ) {
    throw new Error(
      `invalid ${location}: the bundled marketplace must be a v2 document named "${BUNDLED_MARKETPLACE_NAME}"`,
    );
  }
  const bad = manifest.plugins.find((e) => !isBundledMarketplaceEntry(e));
  if (bad) {
    throw new Error(
      `invalid ${location}: entry "${bad.id}" in "${BUNDLED_MARKETPLACE_NAME}" must use a bundled source`,
    );
  }
  return manifest;
}

export const parseMarketplaceManifestJson = (
  raw: string,
  location: string,
  warn?: (message: string) => void,
): MarketplaceManifest =>
  parseMarketplaceManifest(parseJsonDocument(raw, location), location, warn);

export const parseBundledMarketplaceManifestJson = (
  raw: string,
  location: string,
): MarketplaceManifestV2 =>
  parseBundledMarketplaceManifest(parseJsonDocument(raw, location), location);

export const parseStoredMarketplaceManifest = (
  row: { name: string; manifestJson: string },
  warn?: (message: string) => void,
): MarketplaceManifest => {
  const loc = `stored "${row.name}" marketplace catalog`;
  return row.name === BUNDLED_MARKETPLACE_NAME
    ? parseBundledMarketplaceManifestJson(row.manifestJson, loc)
    : parseMarketplaceManifestJson(row.manifestJson, loc, warn);
};

export function marketplaceEntryCategory(
  manifest: MarketplaceManifest,
  entry: MarketplaceEntry,
): PluginMarketplaceCategory | undefined {
  if (
    manifest.schemaVersion !== 2 ||
    !("category" in entry) ||
    !entry.category
  ) {
    return undefined;
  }
  return (
    getIndex(manifest).categories.get(entry.category) ??
    pluginCatalogCategory(entry.category)
  );
}

export const marketplaceEntryCollections = (
  manifest: MarketplaceManifest,
  entryId: string,
): MarketplaceCollectionMembership[] => [
  ...(getIndex(manifest).memberships.get(entryId) ?? []),
];

export const marketplaceCollections = (
  manifest: MarketplaceManifest,
): PluginMarketplaceCollection[] => [...getIndex(manifest).collections];

export const entryIconName = (entry: MarketplaceEntry): string | null =>
  typeof entry.icon === "string" ? entry.icon : null;

export const entryIconTinted = (contentType: string): boolean =>
  contentType === "image/svg+xml";

export const marketplaceRowIconBase = (row: {
  sourceKind: string;
  manifestUrl: string;
}): MarketplaceIconBase =>
  row.sourceKind === "https"
    ? { kind: "url", manifestUrl: row.manifestUrl }
    : { kind: "dir", root: row.manifestUrl };

function resolveHttpsUrl(
  declared: string,
  base: MarketplaceIconBase,
  label: string,
): string {
  const url = new URL(
    declared,
    base.kind === "url" ? base.manifestUrl : DUMMY_BASE,
  );
  if (url.protocol !== "https:") {
    throw new Error(
      `${label} URL ${JSON.stringify(declared)} resolves to a non-https URL`,
    );
  }
  return url.toString();
}

export function resolveEntryIcon(
  entry: MarketplaceEntry,
  base: MarketplaceIconBase,
): MarketplaceIconLocation | null {
  if (typeof entry.icon === "string") return null;
  const declared = entry.icon.url;
  if (base.kind === "url" || SCHEME_RE.test(declared)) {
    return { kind: "remote", url: resolveHttpsUrl(declared, base, "icon") };
  }
  const relativePath = normalizePluginSubdirectory(
    decodeURIComponent(new URL(declared, DUMMY_BASE).pathname).replace(
      /^\/+/u,
      "",
    ),
  );
  return {
    kind: "local",
    path: join(base.root, ...relativePath.split("/")),
    relativePath,
  };
}

export function entryMinPluginSdk(entry: MarketplaceEntry): string | undefined {
  return "minPluginSdk" in entry ? entry.minPluginSdk : undefined;
}

export function entryScreenshotUrls(
  entry: MarketplaceEntry,
  base: MarketplaceIconBase,
  warn?: (message: string) => void,
): string[] {
  if (!("screenshots" in entry) || !entry.screenshots) return [];
  const out: string[] = [];
  for (const declared of entry.screenshots) {
    if (!SCHEME_RE.test(declared) && base.kind !== "url") {
      warn?.(
        `marketplace entry "${entry.id}" screenshot ${JSON.stringify(declared)} was skipped because relative screenshots require an https marketplace manifest`,
      );
      continue;
    }
    out.push(resolveHttpsUrl(declared, base, "screenshot"));
  }
  return out;
}

export function entryOverview(
  entry: MarketplaceEntry,
  warn?: (message: string) => void,
): string | undefined {
  if (!("overview" in entry) || entry.overview === undefined) return undefined;
  const chars = [...entry.overview.replace(/\n$/u, "")].length;
  if (chars > MARKETPLACE_OVERVIEW_MAX_CHARS) {
    warn?.(
      `marketplace entry "${entry.id}" overview text was skipped because it has ${chars} characters; the maximum is ${MARKETPLACE_OVERVIEW_MAX_CHARS}`,
    );
    return undefined;
  }
  return entry.overview;
}

const titleCaseTag = (tag: string | undefined): string =>
  tag
    ? tag
        .split("-")
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(" ")
    : "Other";

export function catalogEntryMetadata(args: {
  manifest: MarketplaceManifest;
  entry: MarketplaceEntry;
  base: MarketplaceIconBase;
  warn?: (message: string) => void;
}): {
  categoryId?: string;
  category?: string;
  screenshots: string[];
  publishedAt?: string;
  updatedAt?: string;
} {
  const { manifest, entry } = args;
  const cat = marketplaceEntryCategory(manifest, entry);
  return {
    ...(manifest.schemaVersion === 1
      ? { category: titleCaseTag(entry.tags?.[0]) }
      : cat
        ? { categoryId: cat.id, category: cat.displayName }
        : {}),
    screenshots: entryScreenshotUrls(entry, args.base, args.warn),
    ...("publishedAt" in entry && typeof entry.publishedAt === "string"
      ? { publishedAt: entry.publishedAt }
      : {}),
    ...("updatedAt" in entry && typeof entry.updatedAt === "string"
      ? { updatedAt: entry.updatedAt }
      : {}),
  };
}

export function entryRepositoryUrl(entry: MarketplaceEntry): string | null {
  if ("bundled" in entry.source) return null;
  if ("npm" in entry.source) {
    return entry.source.npm.registry === undefined
      ? `https://www.npmjs.com/package/${entry.source.npm.package}`
      : null;
  }
  const { url, subdir } = entry.source.git;
  const repo = url.replace(/\.git$/u, "");
  if (
    subdir === undefined ||
    !URL.canParse(repo) ||
    new URL(repo).host !== "github.com"
  ) {
    return repo;
  }
  return `${repo}/tree/HEAD/${subdir.split("/").map(encodeURIComponent).join("/")}`;
}

export function entrySourceDisplay(entry: MarketplaceEntry): string {
  if ("bundled" in entry.source) {
    return `builtin:${entry.source.bundled.plugin}`;
  }
  if ("npm" in entry.source) {
    const { package: pkg, range, tag, registry } = entry.source.npm;
    const spec = range ?? tag;
    return `npm:${pkg}${spec ? `@${spec}` : ""}${registry ? ` (registry ${registry})` : ""}`;
  }
  const git = entry.source.git;
  const subdir = git.subdir ? `#${git.subdir}` : "";
  if ("ref" in git) return `git:${git.url}@${git.ref}${subdir}`;
  return `git:${git.url}@${git.range}${subdir} (tags ${gitSemverTagName(git.tagPrefix ?? "", "X.Y.Z")})`;
}

export function resolvedEntrySource(entry: MarketplaceEntry): {
  source: string;
  selection: PluginSourceSelection;
  npmRegistry?: string;
} {
  if ("bundled" in entry.source) {
    return {
      source: `builtin:${entry.source.bundled.plugin}`,
      selection: ROOT_PLUGIN_SOURCE_SELECTION,
    };
  }
  if ("npm" in entry.source) {
    const { package: pkg, range, tag, registry } = entry.source.npm;
    const spec = range ?? tag;
    return {
      source: `npm:${pkg}${spec ? `@${spec}` : ""}`,
      selection: ROOT_PLUGIN_SOURCE_SELECTION,
      ...(registry === undefined ? {} : { npmRegistry: registry }),
    };
  }
  const git = entry.source.git;
  return {
    source:
      "ref" in git
        ? `git:${git.url}@${git.ref}`
        : gitRangeSourceSpec({
            url: git.url,
            range: git.range,
            tagPrefix: git.tagPrefix ?? "",
          }),
    selection:
      git.subdir === undefined
        ? ROOT_PLUGIN_SOURCE_SELECTION
        : { kind: "subdirectory", path: git.subdir },
  };
}
