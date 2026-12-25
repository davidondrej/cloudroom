import { z } from "zod";
import { pluginIdSchema } from "./plugins.js";
import { nonEmpty, text } from "./shapes.js";

export const MARKETPLACE_OVERVIEW_MAX_CHARS = 4000;

export const PLUGIN_CATALOG_CATEGORIES = [
  {
    id: "themes-and-appearance",
    displayName: "Themes & Appearance",
    description: "Personalize how Cloudroom looks and feels.",
  },
  {
    id: "thread-management",
    displayName: "Thread Management",
    description: "Find, identify, organize, or archive threads.",
  },
  {
    id: "thread-content",
    displayName: "Thread Content",
    description: "Change what people see or do inside an open thread.",
  },
  {
    id: "memory-and-context",
    displayName: "Memory & Context",
    description:
      "Control durable knowledge or standing context available to agents.",
  },
  {
    id: "security",
    displayName: "Security",
    description: "Protect credentials or prevent unsafe code.",
  },
  {
    id: "agents-and-providers",
    displayName: "Agents & Providers",
    description:
      "Add, choose, configure, route, or coordinate who runs a thread.",
  },
  {
    id: "environments",
    displayName: "Environments",
    description: "Create and manage the places where threads run.",
  },
  {
    id: "token-usage-and-limits",
    displayName: "Token Usage & Limits",
    description:
      "Understand or control token, context-window, and provider-quota use.",
  },
  {
    id: "notifications",
    displayName: "Notifications",
    description: "Know when work finished, failed, or needs attention.",
  },
  {
    id: "code-and-reviews",
    displayName: "Code & Reviews",
    description:
      "Work with repositories, builds, changes, pull requests, issues, and reviews.",
  },
  {
    id: "file-viewers-and-editors",
    displayName: "File Viewers & Editors",
    description: "Browse, open, preview, or edit files and document vaults.",
  },
  {
    id: "cloud-and-remote",
    displayName: "Cloud & Remote",
    description:
      "Run Cloudroom work in cloud environments or access Cloudroom from elsewhere.",
  },
  {
    id: "command-line",
    displayName: "Command Line",
    description: "Work with shells and command-line programs inside Cloudroom.",
  },
  {
    id: "utilities",
    displayName: "Utilities",
    description: "Inspect or control the computers Cloudroom runs on.",
  },
  {
    id: "plugin-development",
    displayName: "Plugin Development",
    description:
      "Understand, inspect, build, or debug Cloudroom and its plugin surfaces.",
  },
  {
    id: "tasks-and-workflows",
    displayName: "Tasks & Workflows",
    description: "Plan, track, route, schedule, or automate work.",
  },
] as const;

export function pluginCatalogCategory(categoryId: string) {
  return PLUGIN_CATALOG_CATEGORIES.find(({ id }) => id === categoryId);
}

export const pluginCatalogCategoryIdSchema = pluginIdSchema;
export const pluginMarketplaceCollectionIdSchema = pluginIdSchema;
export const pluginMarketplaceCollectionPluginIdSchema = pluginIdSchema;

export const pluginMarketplaceCategorySchema = z.object({
  id: pluginCatalogCategoryIdSchema,
  displayName: nonEmpty,
  description: nonEmpty,
});
export type PluginMarketplaceCategory = z.infer<
  typeof pluginMarketplaceCategorySchema
>;

export const pluginMarketplaceCollectionSchema = z.object({
  id: pluginMarketplaceCollectionIdSchema,
  displayName: nonEmpty,
  pluginIds: z
    .array(pluginMarketplaceCollectionPluginIdSchema)
    .superRefine((ids, context) => {
      ids.forEach((id, index) => {
        if (ids.indexOf(id) === index) return;
        context.addIssue({
          code: "custom",
          path: [index],
          message: `duplicate plugin id "${id}"`,
        });
      });
    }),
});
export type PluginMarketplaceCollection = z.infer<
  typeof pluginMarketplaceCollectionSchema
>;

const TIME = /^(\d\d):(\d\d):(\d\d(?:\.\d+)?)(?:z|([+-])(\d\d)(?::?(\d\d))?)$/i;

/** The JSON Schema "date-time" rule as ajv, which checks the published schema, applies it. */
function isDateTime(value: string): boolean {
  const [date, time = "", ...rest] = value.split(/[Tt\s]/);
  const [, hour, minute, second, sign, offsetHour = 0, offsetMinute = 0] =
    TIME.exec(time) ?? [];
  if (rest.length > 0 || hour === undefined) return false;
  if (!z.iso.date().safeParse(date).success) return false;
  if (Number(offsetHour) > 23 || Number(offsetMinute) > 59) return false;
  if (Number(hour) < 24 && Number(minute) < 60 && Number(second) < 60) {
    return true;
  }
  // A leap second is the last one of a UTC day.
  const direction = sign === "-" ? 1 : -1;
  const utcMinute = Number(minute) + direction * Number(offsetMinute);
  const borrowed = utcMinute < 0 ? 1 : 0;
  const utcHour = Number(hour) + direction * Number(offsetHour) - borrowed;
  return (
    Number(second) < 61 &&
    [59, -1].includes(utcMinute) &&
    [23, -1].includes(utcHour)
  );
}

const dateTime = text.refine(isDateTime);
const httpsUrl = text.regex(/^[Hh][Tt][Tt][Pp][Ss]:\/\//u);

const gitSource = {
  url: httpsUrl,
  subdir: text
    .regex(
      /^(?![A-Za-z]:)(?!\/)(?!(?:[^/]+\/)*(?:\.|\.\.|\.git)(?:\/|$))[^/\\]+(?:\/[^/\\]+)*$/u,
    )
    .optional(),
};

const npmSource = z
  .strictObject({
    package: text.regex(
      /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u,
      "must be an unambiguous npm package name",
    ),
    range: nonEmpty.optional(),
    tag: text.regex(/^[A-Za-z][A-Za-z0-9._-]*$/u).optional(),
    registry: httpsUrl.optional(),
  })
  .refine(
    ({ range, tag }) => range === undefined || tag === undefined,
    "range and tag are mutually exclusive",
  );

export const marketplaceEntryV2Schema = z.object({
  id: pluginIdSchema,
  displayName: nonEmpty,
  description: nonEmpty,
  icon: z.union([
    text.regex(/^[A-Za-z][A-Za-z0-9]*$/u),
    z.object({
      url: nonEmpty.regex(
        /^(?!http:)(?:[Hh][Tt][Tt][Pp][Ss]:\/\/)?[^\s]+\.(?:[Ss][Vv][Gg]|[Pp][Nn][Gg]|[Ww][Ee][Bb][Pp])$/u,
        "must be an https URL or relative .svg, .png, or .webp asset",
      ),
    }),
  ]),
  category: pluginCatalogCategoryIdSchema.optional(),
  screenshots: z
    .array(
      nonEmpty.regex(
        /^(?:[Hh][Tt][Tt][Pp][Ss]:\/\/[^\s]+\.(?:[Pp][Nn][Gg]|[Jj][Pp][Ee]?[Gg]|[Ww][Ee][Bb][Pp])|\.\/screenshots\/[a-z0-9][a-z0-9-]*\/[A-Za-z0-9][A-Za-z0-9._-]*\.(?:[Pp][Nn][Gg]|[Jj][Pp][Ee]?[Gg]|[Ww][Ee][Bb][Pp]))$/u,
        "must be an https URL or relative .png, .jpg, .jpeg, or .webp asset",
      ),
    )
    .max(6)
    .optional(),
  overview: nonEmpty.optional(),
  publishedAt: dateTime.optional(),
  updatedAt: dateTime.optional(),
  tags: z
    .array(text.max(32).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u))
    .max(10)
    .optional(),
  minPluginSdk: nonEmpty.optional(),
  author: z.object({
    name: nonEmpty,
    github: text.regex(/^[A-Za-z0-9](?:-?[A-Za-z0-9]){0,38}$/u).optional(),
    url: httpsUrl.optional(),
  }),
  source: z.union([
    z.strictObject({ npm: npmSource }),
    z.union([
      z.strictObject({
        git: z.strictObject({
          ...gitSource,
          ref: text.regex(
            /^(?!-)(?![\s\S]*\.\.)(?![\s\S]*@)(?![\s\S]*:)[\s\S]+$/u,
            "git ref must round-trip through install syntax",
          ),
        }),
      }),
      z.strictObject({
        git: z.strictObject({
          ...gitSource,
          range: nonEmpty,
          tagPrefix: text
            .max(128)
            .regex(
              /^(?!.*\.\.)(?!.*\/\/)(?!.*\/\.)(?![^/]*\.lock(?:\/|$))(?!.*\/[^/]*\.lock(?:\/|$))(?!.*\.$)[A-Za-z0-9][A-Za-z0-9._/-]*$/u,
            )
            .optional(),
        }),
      }),
    ]),
    z.strictObject({ bundled: z.strictObject({ plugin: pluginIdSchema }) }),
  ]),
});
export type MarketplaceEntryV2 = z.infer<typeof marketplaceEntryV2Schema>;
