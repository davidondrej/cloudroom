import { REGISTRY_ENTRY_BATCH_LIMIT } from "@cloudroom/server-contract";
import type { SkillSummary } from "@cloudroom/server-contract";
import type {
  RegistryRanking,
  RegistrySkill,
  RegistrySkillDetail,
  RegistrySkillsPage,
} from "@cloudroom/server-contract";
import { RESOURCE_GRID_PAGE_SIZE } from "@cloudroom/shared-ui/resource-pagination";
import { sdk } from "@/lib/sdk";

export type { RegistryRanking, RegistrySkill, RegistrySkillDetail };

export const REGISTRY_PAGE_SIZE = RESOURCE_GRID_PAGE_SIZE;

export async function fetchRegistrySkills(args: {
  query: string;
  page: number;
  perPage?: number;
  signal?: AbortSignal;
}): Promise<RegistrySkillsPage> {
  return sdk.skills.registry.search({
    query: args.query,
    page: args.page,
    perPage: args.perPage ?? REGISTRY_PAGE_SIZE,
    signal: args.signal,
  });
}

export async function fetchRegistrySkillDetail(args: {
  source: string;
  skillId: string;
  signal?: AbortSignal;
}): Promise<RegistrySkillDetail> {
  return sdk.skills.registry.detail({
    source: args.source,
    skillId: args.skillId,
    signal: args.signal,
  });
}

export async function fetchRegistrySkillEntry(
  id: string,
  signal?: AbortSignal,
): Promise<RegistrySkill> {
  return sdk.skills.registry.get({ registrySkillId: id, signal });
}

export async function fetchRegistrySkillEntries(
  ids: readonly string[],
  signal?: AbortSignal,
): Promise<RegistrySkill[]> {
  const chunks: string[][] = [];
  for (let start = 0; start < ids.length; start += REGISTRY_ENTRY_BATCH_LIMIT) {
    chunks.push(ids.slice(start, start + REGISTRY_ENTRY_BATCH_LIMIT));
  }
  const responses = await Promise.all(
    chunks.map((chunk) =>
      sdk.skills.registry.entries({ registrySkillIds: chunk, signal }),
    ),
  );
  return responses.flatMap((response) => response.entries);
}

export async function installRegistrySkill(
  registrySkillId: string,
): Promise<{ ok: true; filePath: string; cloudSkippedOwner?: string }> {
  return sdk.skills.registry.install({ registrySkillId });
}

export async function fetchRegistryRepositoryStars(
  source: string,
  signal?: AbortSignal,
): Promise<number> {
  return (await sdk.skills.registry.repositoryStars({ source, signal })).stars;
}

const USER_OR_BUILTIN_SKILL_SCOPES = new Set<SkillSummary["scope"]>([
  "room-user",
  "room-builtin",
  "provider-user",
  "shared-user",
]);

export function resolveInstalledRegistrySkill(
  registrySkill: RegistrySkill,
  installedSkills: readonly SkillSummary[],
): SkillSummary | null {
  return (
    installedSkills.find((installedSkill) => {
      return (
        installedSkill.scope === "room-user" &&
        installedSkill.provider === null &&
        installedSkill.manageable &&
        installedSkill.registrySkillId === registrySkill.id
      );
    }) ?? null
  );
}

export function isRegistrySkillAdded(
  registrySkill: RegistrySkill,
  installedSkills: readonly SkillSummary[],
): boolean {
  if (resolveInstalledRegistrySkill(registrySkill, installedSkills) !== null) {
    return true;
  }
  return installedSkills.some(
    (skill) =>
      skill.registrySkillId === null &&
      USER_OR_BUILTIN_SKILL_SCOPES.has(skill.scope) &&
      skill.name === registrySkill.skillId,
  );
}

export function formatRegistrySource(source: string): string {
  const githubPrefix = "github.com/";
  return source.startsWith(githubPrefix)
    ? source.slice(githubPrefix.length)
    : source;
}

export function registryRepositoryKey(source: string): string {
  const githubUrlPrefix = "https://github.com/";
  const githubHostPrefix = "github.com/";
  const normalized = source.startsWith(githubUrlPrefix)
    ? source.slice(githubUrlPrefix.length)
    : source.startsWith(githubHostPrefix)
      ? source.slice(githubHostPrefix.length)
      : source;
  return normalized.toLowerCase();
}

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
export type RegistryBrowseSort = "trending" | "stars";

const CATEGORY_RULES: readonly [RegistrySkillTag, RegExp][] = [
  ["Browser", /\b(browser|playwright|puppeteer|chromium|scrape|scraping|crawl)\b/i],
  ["Video", /\b(video|remotion|image|avatar|audio|thumbnail|photo|veo|flux|seedream|kling)\b/i],
  ["Database", /\b(postgres|postgresql|supabase|sql|prisma|drizzle|database|sqlite|clickhouse)\b/i],
  ["Design", /\b(design|ui|ux|figma|tailwind|css|frontend|mobile-app|animation|layout)\b/i],
  ["Review", /\b(review|audit|security|malware|test|lint|debug|incident|vulnerability)\b/i],
  ["Research", /\b(research|deepapi|search|plan|4x4|decision|scrape|dossier)\b/i],
];

export function inferRegistrySkillCategory(
  skill: Pick<RegistrySkill, "skillId" | "name" | "summary" | "topic">,
): RegistrySkillTag {
  const haystack = [skill.topic, skill.skillId, skill.name, skill.summary]
    .filter(Boolean)
    .join(" ");
  for (const [category, pattern] of CATEGORY_RULES) {
    if (pattern.test(haystack)) return category;
  }
  return "Coding";
}

export function sortRegistrySkills(
  skills: readonly RegistrySkill[],
  sort: RegistryBrowseSort,
): RegistrySkill[] {
  if (sort === "trending") return [...skills];
  return [...skills].sort(
    (left, right) =>
      (right.stars ?? -1) - (left.stars ?? -1) ||
      right.installs - left.installs ||
      left.name.localeCompare(right.name),
  );
}

export function formatInstallCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}K`;
  return String(count);
}
