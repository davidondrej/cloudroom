export const CLOUDROOM_COMMUNITY_PUBLISHER = "Cloudroom Community";

/** 0 = Cloudroom official / built-in / local, 1 = Cloudroom Community, 2 = third-party compatible. */
export type PluginSearchTier = 0 | 1 | 2;

export interface PluginSearchable {
  title: string;
  pluginId: string;
  entryId?: string | null;
  description?: string | null;
  tags?: readonly string[];
  category?: string | null;
  author?: string | null;
  publisherLabel?: string | null;
  tier: PluginSearchTier;
  installs?: number | null;
}

export interface PluginSearchMatch<T> {
  item: T;
  tier: PluginSearchTier;
  score: number;
  /** True when the query matched the plugin's title or ID, not only metadata or description. */
  strong: boolean;
}

/** Splits camelCase, punctuation, and whitespace into lowercase words: "RepoSync" -> ["repo", "sync"]. */
function splitWords(value: string): string[] {
  return value
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

interface NameField {
  words: string[];
  compact: string;
}

function buildNameFields(item: PluginSearchable): NameField[] {
  const seen = new Set<string>();
  const fields: NameField[] = [];
  for (const raw of [item.title, item.pluginId, item.entryId]) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    const words = splitWords(raw);
    if (words.length > 0) fields.push({ words, compact: words.join("") });
  }
  return fields;
}

function scoreNameToken(token: string, names: readonly NameField[]): number {
  let best = 0;
  for (const { words, compact } of names) {
    if (words[0] === token) best = Math.max(best, 650);
    else if (words.includes(token)) best = Math.max(best, 600);
    else if (words[0]?.startsWith(token) || compact.startsWith(token)) {
      best = Math.max(best, 550);
    } else if (words.some((w) => w.startsWith(token))) {
      best = Math.max(best, 500);
    }
  }
  return best;
}

function scoreWordList(
  token: string,
  words: readonly string[],
  exactScore: number,
  prefixScore: number,
): number {
  let best = 0;
  for (const word of words) {
    if (word === token) return exactScore;
    if (word.startsWith(token)) best = prefixScore;
  }
  return best;
}

export function scorePluginSearch(
  item: PluginSearchable,
  query: string,
): { score: number; strong: boolean } | null {
  const queryWords = splitWords(query);
  if (queryWords.length === 0) return null;
  const compactQuery = queryWords.join("");

  const names = buildNameFields(item);
  let fullBonus = 0;
  for (const { compact } of names) {
    if (compact === compactQuery) fullBonus = Math.max(fullBonus, 400);
    else if (compact.startsWith(compactQuery)) {
      fullBonus = Math.max(fullBonus, 200);
    }
  }

  let metaWords: string[] | null = null;
  let descWords: string[] | null = null;
  let total = fullBonus;
  let strong = fullBonus > 0;

  for (const token of queryWords) {
    const nameScore = scoreNameToken(token, names);
    if (nameScore > 0) {
      total += nameScore;
      strong = true;
      continue;
    }
    metaWords ??= [
      ...(item.tags ?? []),
      item.category,
      item.author,
      item.publisherLabel,
    ].flatMap((part) => (part ? splitWords(part) : []));
    const metaScore = scoreWordList(token, metaWords, 200, 150);
    if (metaScore > 0) {
      total += metaScore;
      continue;
    }
    descWords ??= item.description ? splitWords(item.description) : [];
    const descScore = scoreWordList(token, descWords, 100, 40);
    if (descScore === 0) return null;
    total += descScore;
  }

  return { score: total, strong };
}

export function rankPluginSearch<T>(
  items: readonly T[],
  query: string,
  toSearchable: (item: T) => PluginSearchable,
): PluginSearchMatch<T>[] {
  const matches: Array<
    PluginSearchMatch<T> & { installs: number; title: string }
  > = [];
  for (const item of items) {
    const searchable = toSearchable(item);
    const hit = scorePluginSearch(searchable, query);
    if (hit === null) continue;
    matches.push({
      item,
      tier: searchable.tier,
      score: hit.score,
      strong: hit.strong,
      installs: searchable.installs ?? -1,
      title: searchable.title,
    });
  }
  matches.sort(
    (a, b) =>
      (a.tier === 2 ? 1 : 0) - (b.tier === 2 ? 1 : 0) ||
      Number(b.strong) - Number(a.strong) ||
      a.tier - b.tier ||
      b.score - a.score ||
      b.installs - a.installs ||
      a.title.localeCompare(b.title),
  );
  return matches;
}
