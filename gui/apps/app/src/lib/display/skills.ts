import {
  REGISTRY_ENTRY_BATCH_LIMIT,
  type RegistrySkill,
  type SkillSummary,
} from "@cloudroom/server-contract";
import { RESOURCE_GRID_PAGE_SIZE } from "@cloudroom/shared-ui/resource-pagination";
import { sdk } from "@/lib/net/sdk";

export const REGISTRY_PAGE_SIZE = RESOURCE_GRID_PAGE_SIZE;

export type RegistryBrowseSort = "trending" | "stars";

export const REGISTRY_SKILL_CATEGORIES = [
  "All",
  "Design",
  "Coding",
  "Browser",
  "Database",
  "Video",
  "Review",
  "Research",
] as const;
export type RegistrySkillCategory = (typeof REGISTRY_SKILL_CATEGORIES)[number];
export type RegistrySkillTag = Exclude<RegistrySkillCategory, "All">;

/** The first match wins. Anything else is Coding. */
const CATEGORY_WORDS: [RegistrySkillTag, string][] = [
  ["Browser", "browser|playwright|puppeteer|chromium|scrape|scraping|crawl"],
  [
    "Video",
    "video|remotion|image|avatar|audio|thumbnail|photo|veo|flux|seedream|kling",
  ],
  [
    "Database",
    "postgres|postgresql|supabase|sql|prisma|drizzle|database|sqlite|clickhouse",
  ],
  [
    "Design",
    "design|ui|ux|figma|tailwind|css|frontend|mobile-app|animation|layout",
  ],
  [
    "Review",
    "review|audit|security|malware|test|lint|debug|incident|vulnerability",
  ],
  ["Research", "research|deepapi|search|plan|4x4|decision|scrape|dossier"],
];
const CATEGORY_RULES = CATEGORY_WORDS.map(
  ([tag, words]) => [tag, new RegExp(`\\b(?:${words})\\b`, "i")] as const,
);

const registry = () => sdk.skills.registry;

export const fetchRegistrySkills = ({
  perPage = REGISTRY_PAGE_SIZE,
  ...search
}: {
  query: string;
  page: number;
  perPage?: number;
  signal?: AbortSignal;
}) => registry().search({ ...search, perPage });

export const fetchRegistrySkillDetail = (args: {
  source: string;
  skillId: string;
  signal?: AbortSignal;
}) => registry().detail(args);

export const fetchRegistrySkillEntry = (
  registrySkillId: string,
  signal?: AbortSignal,
) => registry().get({ registrySkillId, signal });

/** The server takes a limited number of ids at once. */
export async function fetchRegistrySkillEntries(
  ids: readonly string[],
  signal?: AbortSignal,
): Promise<RegistrySkill[]> {
  const batchCount = Math.ceil(ids.length / REGISTRY_ENTRY_BATCH_LIMIT);
  const batches = Array.from({ length: batchCount }, (_, index) => {
    const start = index * REGISTRY_ENTRY_BATCH_LIMIT;
    const registrySkillIds = ids.slice(
      start,
      start + REGISTRY_ENTRY_BATCH_LIMIT,
    );
    return registry().entries({ registrySkillIds, signal });
  });
  return (await Promise.all(batches)).flatMap(({ entries }) => entries);
}

export const installRegistrySkill = (registrySkillId: string) =>
  registry().install({ registrySkillId });

export async function fetchRegistryRepositoryStars(
  source: string,
  signal?: AbortSignal,
): Promise<number> {
  return (await registry().repositoryStars({ source, signal })).stars;
}

/** Our own copy of this registry skill, the one we can update or remove. */
export const resolveInstalledRegistrySkill = (
  registrySkill: RegistrySkill,
  installedSkills: readonly SkillSummary[],
): SkillSummary | null =>
  installedSkills.find(
    (skill) =>
      skill.scope === "room-user" &&
      skill.provider === null &&
      skill.manageable &&
      skill.registrySkillId === registrySkill.id,
  ) ?? null;

const USER_OR_BUILTIN_SCOPES: readonly SkillSummary["scope"][] = [
  "room-user",
  "room-builtin",
  "provider-user",
  "shared-user",
];

/** Also true for a skill of the same name that came from somewhere else. */
export const isRegistrySkillAdded = (
  registrySkill: RegistrySkill,
  installedSkills: readonly SkillSummary[],
): boolean =>
  resolveInstalledRegistrySkill(registrySkill, installedSkills) !== null ||
  installedSkills.some(
    ({ name, registrySkillId, scope }) =>
      registrySkillId === null &&
      name === registrySkill.skillId &&
      USER_OR_BUILTIN_SCOPES.includes(scope),
  );

export const formatRegistrySource = (source: string): string =>
  source.replace(/^github\.com\//u, "");

export const registryRepositoryKey = (source: string): string =>
  source.replace(/^(?:https:\/\/)?github\.com\//u, "").toLowerCase();

export function inferRegistrySkillCategory(
  skill: Pick<RegistrySkill, "skillId" | "name" | "summary" | "topic">,
): RegistrySkillTag {
  const text = [skill.topic, skill.skillId, skill.name, skill.summary].join(
    " ",
  );
  return CATEGORY_RULES.find(([, words]) => words.test(text))?.[0] ?? "Coding";
}

export function sortRegistrySkills(
  skills: readonly RegistrySkill[],
  sort: RegistryBrowseSort,
): RegistrySkill[] {
  if (sort === "trending") return [...skills];
  return [...skills].sort(
    (a, b) =>
      (b.stars ?? -1) - (a.stars ?? -1) ||
      b.installs - a.installs ||
      a.name.localeCompare(b.name),
  );
}

/** 1.2M, 3.4K or 999. */
export const formatInstallCount = (count: number): string => {
  const [size, unit] =
    count >= 1_000_000 ? [1_000_000, "M"] : count >= 1000 ? [1000, "K"] : [];
  return size ? `${(count / size).toFixed(1)}${unit}` : String(count);
};
