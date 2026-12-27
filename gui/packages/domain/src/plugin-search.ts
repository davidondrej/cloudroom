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
  /** True when every query token matched the plugin's title or ID cleanly (no typo fallback). */
  strong: boolean;
  /** True when the full query exactly matches the plugin's title or ID. */
  exactTitle: boolean;
}

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "by",
  "can",
  "do",
  "for",
  "from",
  "how",
  "i",
  "in",
  "is",
  "it",
  "my",
  "of",
  "on",
  "or",
  "plugin",
  "plugins",
  "that",
  "the",
  "to",
  "want",
  "when",
  "with",
]);

/** Splits camelCase, punctuation, and whitespace into lowercase words: "RepoSync" -> ["repo", "sync"]. */
function splitWords(value: string): string[] {
  return value
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** True when `a` and `b` differ only by a trailing "s" ("themes" <-> "theme"). */
function isPluralMatch(a: string, b: string): boolean {
  return (
    (a.length >= 4 && a.endsWith("s") && a.slice(0, -1) === b) ||
    (b.length >= 4 && b.endsWith("s") && b.slice(0, -1) === a)
  );
}

/** True when `a` and `b` are equal or differ by one substitution, insertion, deletion, or adjacent swap. */
function withinOneEdit(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return (
    a.slice(i + 1) === b.slice(i + 1) ||
    a.slice(i) === b.slice(i + 1) ||
    a.slice(i + 1) === b.slice(i) ||
    (a[i] === b[i + 1] &&
      a[i + 1] === b[i] &&
      a.slice(i + 2) === b.slice(i + 2))
  );
}

const PURE_DIGITS = /^\d+$/u;

function withinOneEditPrefix(token: string, word: string): boolean {
  if (token.length < 5) return false;
  for (let length = token.length - 1; length <= token.length + 1; length++) {
    if (word.length > length && withinOneEdit(token, word.slice(0, length))) {
      return true;
    }
  }
  return false;
}

/** Ordered subsequence anchored to the start of a single word ("snpt" -> "snippets", not "repo" -> "prepopulate"). */
function isWordShorthand(token: string, word: string): boolean {
  if (token.length < 3 || token.length >= word.length) return false;
  if (word[0] !== token[0] || word.length > token.length * 2 + 2) return false;
  let ti = 1;
  for (let wi = 1; wi < word.length && ti < token.length; wi++) {
    if (word[wi] === token[ti]) ti++;
  }
  return ti === token.length;
}

interface NameField {
  words: string[];
  compact: string;
  acronym: string;
}

function buildNameFields(item: PluginSearchable): NameField[] {
  const seen = new Set<string>();
  const fields: NameField[] = [];
  for (const raw of [item.title, item.pluginId, item.entryId]) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    const words = splitWords(raw);
    if (words.length > 0) {
      fields.push({
        words,
        compact: words.join(""),
        acronym: words.length >= 2 ? words.map((word) => word[0]).join("") : "",
      });
    }
  }
  return fields;
}

interface TokenHit {
  score: number;
  typo: boolean;
}

function scoreNameToken(token: string, names: readonly NameField[]): TokenHit {
  let best = 0;
  let bestTypo = 0;
  const fuzzyAllowed = !PURE_DIGITS.test(token);
  for (const { words, compact, acronym } of names) {
    if (words[0] === token) best = Math.max(best, 650);
    else if (words.includes(token)) best = Math.max(best, 600);
    else if (words[0]?.startsWith(token) || compact.startsWith(token)) {
      best = Math.max(best, 550);
    } else if (
      words.some((w) => w.startsWith(token) || isPluralMatch(token, w))
    ) {
      best = Math.max(best, 500);
    } else if (
      fuzzyAllowed &&
      token.length >= 4 &&
      (compact.endsWith(token) || words.some((w) => w.endsWith(token)))
    ) {
      best = Math.max(best, 420);
    } else if (
      fuzzyAllowed &&
      token.length >= 3 &&
      acronym !== "" &&
      acronym.startsWith(token)
    ) {
      best = Math.max(best, 380);
    } else if (
      fuzzyAllowed &&
      token.length >= 4 &&
      ((compact.length >= 4 && withinOneEdit(token, compact)) ||
        words.some((w) => w.length >= 4 && withinOneEdit(token, w)))
    ) {
      bestTypo = Math.max(bestTypo, 320);
    } else if (
      fuzzyAllowed &&
      token.length >= 5 &&
      (withinOneEditPrefix(token, compact) ||
        words.some((w) => withinOneEditPrefix(token, w)))
    ) {
      bestTypo = Math.max(bestTypo, 260);
    } else if (fuzzyAllowed && words.some((w) => isWordShorthand(token, w))) {
      bestTypo = Math.max(bestTypo, 220);
    }
  }
  if (best > 0) return { score: best, typo: false };
  if (bestTypo > 0) return { score: bestTypo, typo: true };
  return { score: 0, typo: false };
}

function scoreWordList(
  token: string,
  words: readonly string[],
  exactScore: number,
  prefixScore: number,
  typoScore: number,
): TokenHit {
  let best = 0;
  let bestTypo = 0;
  const fuzzyAllowed = !PURE_DIGITS.test(token);
  for (const word of words) {
    if (word === token) return { score: exactScore, typo: false };
    if (word.startsWith(token) || isPluralMatch(token, word)) {
      best = Math.max(best, prefixScore);
    } else if (
      fuzzyAllowed &&
      best === 0 &&
      token.length >= 4 &&
      word.length >= 4 &&
      withinOneEdit(token, word)
    ) {
      bestTypo = Math.max(bestTypo, typoScore);
    }
  }
  if (best > 0) return { score: best, typo: false };
  if (bestTypo > 0) return { score: bestTypo, typo: true };
  return { score: 0, typo: false };
}

export function scorePluginSearch(
  item: PluginSearchable,
  query: string,
): {
  score: number;
  strong: boolean;
  exactTitle: boolean;
  typos: number;
} | null {
  const allWords = splitWords(query);
  if (allWords.length === 0) return null;
  const meaningful = allWords.filter((word) => !STOP_WORDS.has(word));
  const queryWords = meaningful.length > 0 ? meaningful : allWords;
  const rawCompactQuery = allWords.join("");
  const compactQuery = queryWords.join("");

  const names = buildNameFields(item);
  let fullBonus = 0;
  let exactTitle = false;
  for (const { compact } of names) {
    if (compact === rawCompactQuery || compact === compactQuery) {
      fullBonus = Math.max(fullBonus, 400);
      exactTitle = true;
    } else if (
      compact.startsWith(rawCompactQuery) ||
      compact.startsWith(compactQuery)
    ) {
      fullBonus = Math.max(fullBonus, 200);
    }
  }

  let metaWords: string[] | null = null;
  let descWords: string[] | null = null;
  let total = fullBonus;
  let typos = 0;
  let allNameClean = true;

  for (const token of queryWords) {
    const nameHit = scoreNameToken(token, names);
    if (nameHit.score > 0) {
      total += nameHit.score;
      if (nameHit.typo) {
        typos += 1;
        allNameClean = false;
      }
      continue;
    }
    allNameClean = false;
    metaWords ??= [
      ...(item.tags ?? []),
      item.category,
      item.author,
      item.publisherLabel,
    ].flatMap((part) => (part ? splitWords(part) : []));
    const metaHit = scoreWordList(token, metaWords, 200, 150, 80);
    if (metaHit.score > 0) {
      total += metaHit.score;
      if (metaHit.typo) typos += 1;
      continue;
    }
    descWords ??= item.description ? splitWords(item.description) : [];
    const descHit = scoreWordList(token, descWords, 100, 40, 25);
    if (descHit.score === 0) return null;
    total += descHit.score;
    if (descHit.typo) typos += 1;
  }

  return {
    score: total,
    strong: allNameClean,
    exactTitle,
    typos,
  };
}

export function rankPluginSearch<T>(
  items: readonly T[],
  query: string,
  toSearchable: (item: T) => PluginSearchable,
): PluginSearchMatch<T>[] {
  const matches: Array<
    PluginSearchMatch<T> & { typos: number; installs: number; title: string }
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
      exactTitle: hit.exactTitle,
      typos: hit.typos,
      installs: searchable.installs ?? -1,
      title: searchable.title,
    });
  }
  if (matches.length === 0) return [];
  let minCloudroomTypos = Number.POSITIVE_INFINITY;
  let minThirdPartyTypos = Number.POSITIVE_INFINITY;
  for (const match of matches) {
    if (match.tier < 2) {
      minCloudroomTypos = Math.min(minCloudroomTypos, match.typos);
    } else {
      minThirdPartyTypos = Math.min(minThirdPartyTypos, match.typos);
    }
  }
  const thirdPartyTypoLimit = Math.min(minCloudroomTypos, minThirdPartyTypos);
  return matches
    .filter(
      (match) =>
        match.typos ===
        (match.tier < 2 ? minCloudroomTypos : thirdPartyTypoLimit),
    )
    .sort(
      (a, b) =>
        (a.tier === 2 ? 1 : 0) - (b.tier === 2 ? 1 : 0) ||
        Number(b.exactTitle) - Number(a.exactTitle) ||
        Number(b.strong) - Number(a.strong) ||
        a.tier - b.tier ||
        b.score - a.score ||
        b.installs - a.installs ||
        a.title.localeCompare(b.title),
    );
}
