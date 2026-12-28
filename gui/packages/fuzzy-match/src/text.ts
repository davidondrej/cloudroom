import {
  matchPreparedInto,
  prepareQuery,
  prepareText,
  type MatchOutput,
  type PreparedQuery,
  type PreparedText,
} from "./fzf.js";
import { bestPerKey, isSubsequence, sorted } from "./match.js";

interface Candidate<T> {
  item: T;
  itemIndex: number;
  text: string;
  textIndex: number;
  prepared: PreparedText;
}

export interface TextMatch<T> extends Omit<Candidate<T>, "prepared"> {
  score: number;
  start: number;
  positions: number[];
}

const SCORE = {
  primaryText: 1_000_000,
  exact: 20_000,
  prefix: 15_000,
  contains: 10_000,
  subsequence: 5_000,
};

function textRelevance(text: string, query: string): number {
  const value = text.toLowerCase();
  const needle = query.toLowerCase();
  if (value === needle) return SCORE.exact;
  if (value.startsWith(needle)) return SCORE.prefix;
  if (value.includes(needle)) return SCORE.contains;
  if (isSubsequence(needle, value)) return SCORE.subsequence;
  return 0;
}

interface PendingTextMatch<T> {
  candidate: Candidate<T>;
  score: number;
  start: number;
}

function comparePendingText<T>(
  left: PendingTextMatch<T>,
  right: PendingTextMatch<T>,
): number {
  return (
    right.score - left.score ||
    left.start - right.start ||
    left.candidate.textIndex - right.candidate.textIndex ||
    left.candidate.text.length - right.candidate.text.length ||
    (left.candidate.text < right.candidate.text
      ? -1
      : left.candidate.text > right.candidate.text
        ? 1
        : 0) ||
    left.candidate.itemIndex - right.candidate.itemIndex
  );
}

export function rankText<T>(
  items: readonly T[],
  query: string,
  getText: (item: T) => string,
  getAliases?: (item: T) => readonly string[],
): TextMatch<T>[] {
  const candidates: Candidate<T>[] = [];
  items.forEach((item, itemIndex) => {
    const text = getText(item);
    if (text) {
      candidates.push({
        item,
        itemIndex,
        text,
        textIndex: 0,
        prepared: prepareText(text),
      });
    }
    getAliases?.(item).forEach((alias, aliasIndex) => {
      if (alias) {
        candidates.push({
          item,
          itemIndex,
          text: alias,
          textIndex: aliasIndex + 1,
          prepared: prepareText(alias),
        });
      }
    });
  });

  const [firstWord = "", ...otherWords] = query.split(/\s+/);
  const wordQueries: PreparedQuery[] = [
    prepareQuery(firstWord, "case-insensitive"),
    ...otherWords.map((word) => prepareQuery(word, "case-insensitive")),
  ];
  const out: MatchOutput = { score: 0, start: 0, positions: null };

  const pendingMatches: PendingTextMatch<T>[] = [];
  const wordCount = wordQueries.length;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    let totalScore = 0;
    let minStart = -1;
    let allMatched = true;
    for (let w = 0; w < wordCount; w++) {
      const wordQuery = wordQueries[w]!;
      if (wordQuery.pattern.length === 0) {
        if (minStart < 0 || -1 < minStart) minStart = -1;
        continue;
      }
      if (!matchPreparedInto(candidate.prepared, wordQuery, out, false)) {
        allMatched = false;
        break;
      }
      totalScore += out.score;
      if (w === 0 || out.start < minStart) minStart = out.start;
    }
    if (!allMatched) continue;
    pendingMatches.push({
      candidate,
      score:
        totalScore +
        textRelevance(candidate.text, query) +
        (candidate.textIndex === 0 ? SCORE.primaryText : 0),
      start: minStart,
    });
  }

  const best = bestPerKey(
    pendingMatches,
    (match) => match.candidate.itemIndex,
    comparePendingText,
  );
  const result = new Array<TextMatch<T>>(best.length);
  for (let i = 0; i < best.length; i++) {
    const { candidate, score, start } = best[i]!;
    const allPositions: number[] = [];
    for (let w = 0; w < wordCount; w++) {
      const wordQuery = wordQueries[w]!;
      if (wordQuery.pattern.length === 0) continue;
      matchPreparedInto(candidate.prepared, wordQuery, out, true);
      const pos = out.positions!;
      for (let k = 0; k < pos.length; k++) allPositions.push(pos[k]!);
    }
    result[i] = {
      item: candidate.item,
      itemIndex: candidate.itemIndex,
      text: candidate.text,
      textIndex: candidate.textIndex,
      score,
      start,
      positions: sorted(allPositions),
    };
  }
  return result;
}
